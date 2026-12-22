import { describe, expect, it } from 'vitest';

import { classifySession, IdentityResolver } from '../core/identity.js';
import { workstreamChannelId, type SwarmPolicyConfig } from '../core/types.js';
import { MemoryBoardStore } from '../messaging/board-store.js';
import { buildApiSender, DeliverySink, formatSwarmEnvelope } from '../messaging/envelope.js';
import { SwarmMessagingService } from '../messaging/service.js';
import { addSharedSessions, buildStandardFixture, IDS, NOT_AUTHORIZED_POST } from './fixture.js';

describe('Delivery envelope and sender attribution', () => {
  it('formats self-contained DM and board swarm envelopes without phantom DM msg handles', () => {
    const dm = formatSwarmEnvelope({
      senderId: IDS.agentA1,
      body: 'Need the login route path.',
    });
    expect(dm).toBe(
      `[swarm from=${IDS.agentA1} — reply via swarm send_message(to="${IDS.agentA1}") only if needed; plain text here does not reach sender]\nNeed the login route path.`
    );
    expect(dm).not.toContain('msg=');

    const ch = workstreamChannelId(IDS.wsA);
    expect(
      formatSwarmEnvelope({
        channelId: ch,
        threadId: 't-1',
        senderId: IDS.agentA1,
        messageId: 'm-2',
        body: 'API contract frozen.',
      })
    ).toBe(
      `[swarm channel=${ch} thread=t-1 from=${IDS.agentA1} msg=m-2 — reply via swarm send_message(to="${ch}", thread_id="t-1") only if needed]\nAPI contract frozen.`
    );
  });

  it('uses kind=orchestrator ONLY when orchestrator messages its own workstream agent', () => {
    const gw = buildStandardFixture();
    const wsA = classifySession(gw.sessions.get(IDS.wsA)!);
    const agentA1 = classifySession(gw.sessions.get(IDS.agentA1)!);
    const wsB = classifySession(gw.sessions.get(IDS.wsB)!);

    expect(buildApiSender(wsA, agentA1)).toEqual({ kind: 'orchestrator', sessionId: IDS.wsA });
    expect(buildApiSender(wsA, wsB)).toEqual({
      kind: 'agent',
      title: 'workstream: Auth Refactor Workstream',
      sessionId: IDS.wsA,
    });
    expect(buildApiSender(agentA1, wsA)).toEqual({
      kind: 'agent',
      title: 'peer: Backend OAuth Worker',
      sessionId: IDS.agentA1,
    });
  });
});

describe('SwarmMessagingService', () => {
  function setup(policyOverrides?: Partial<SwarmPolicyConfig>) {
    const gw = buildStandardFixture();
    const identity = new IdentityResolver(gw);
    const boardStore = new MemoryBoardStore();
    const delivery = new DeliverySink(gw);
    const cfg: SwarmPolicyConfig = {
      enableBoards: true,
      ...policyOverrides,
    };
    const svc = new SwarmMessagingService(identity, boardStore, delivery, cfg);
    return { gw, svc, boardStore };
  }

  it('delivers 1:1 DMs between sibling SpawnAgents (accepting UUID or session URL) with clean envelope and attribution', async () => {
    const { gw, svc } = setup({ enableBoards: false });
    const sent = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: `https://app.factory.ai/sessions/${IDS.agentA2}`,
      body: 'Exported /api/oauth/callback.',
    });
    expect(sent.channelId).toBeUndefined();
    expect(sent.recipientId).toBe(IDS.agentA2);
    expect(sent.recipientTitle).toBe('Frontend Login Worker');
    expect(sent.recipientKind).toBe('agent');
    expect(sent.droidMessageId).toBeTruthy();
    expect(sent.deliveries[0]?.status).toBe('delivered');
    expect(gw.postedMessages).toHaveLength(1);
    expect(gw.postedMessages[0]?.sessionId).toBe(IDS.agentA2);
    expect(gw.postedMessages[0]?.text).toContain(`[swarm from=${IDS.agentA1} — reply via swarm send_message(to="${IDS.agentA1}")`);
    expect(gw.postedMessages[0]?.text).toContain('\nExported /api/oauth/callback.');
  });

  it('throws on failed 1:1 DM delivery instead of silently succeeding', async () => {
    const { gw, svc } = setup({ enableBoards: false });
    gw.postMessage = async () => {
      throw new Error('Factory API postMessage failed (409): session_not_running');
    };
    await expect(
      svc.sendMessage({
        callerId: IDS.agentA1,
        to: IDS.agentA2,
        body: 'Ping',
      })
    ).rejects.toThrow(/Failed to deliver message to "Frontend Login Worker".*409/);
  });

  it('delivers cross-workstream and intra-workstream DMs directly in one hop', async () => {
    const { gw, svc } = setup({ enableBoards: false });
    gw.addMessage(IDS.wsB, {
      id: 'human-1',
      role: 'user',
      content: [{ type: 'text', text: 'Hold off on Stripe deploy for a sec' }],
    });

    const crossWs = await svc.sendMessage({
      callerId: IDS.wsA,
      to: IDS.wsB,
      body: 'Can we sync on webhook auth?',
    });
    expect(crossWs.deliveries[0]?.status).toBe('delivered');

    const ownLead = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: IDS.wsA,
      body: 'PR #101 ready for review.',
    });
    expect(ownLead.deliveries[0]?.status).toBe('delivered');
  });

  it('posts to sessions the caller does not own and returns Factory refusals verbatim', async () => {
    const { gw, svc } = setup({ enableBoards: false });
    addSharedSessions(gw);

    const admitted = await svc.sendMessage({
      callerId: IDS.plainIdle,
      to: IDS.sharedSlack,
      body: 'Status on the rollout?',
    });
    expect(admitted.deliveries[0]?.status).toBe('delivered');
    expect(gw.postedMessages.map((p) => p.sessionId)).toEqual([IDS.sharedSlack]);

    await expect(
      svc.sendMessage({ callerId: IDS.wsA, to: IDS.sharedWs, body: 'Sync on homepage?' })
    ).rejects.toThrow(
      `Failed to deliver message to "Untitled session" (${IDS.sharedWs}): ${NOT_AUTHORIZED_POST}`
    );

    await expect(
      svc.sendMessage({ callerId: IDS.agentA1, to: IDS.sharedSlack, body: 'Escaping my workstream' })
    ).rejects.toThrow(/Policy denied: SpawnAgent messaging is constrained/);
    await expect(
      svc.sendMessage({ callerId: IDS.sharedSlack, to: IDS.plainIdle, body: 'Role unknown' })
    ).rejects.toThrow(/its swarm role cannot be checked/);
    expect(gw.postedMessages).toHaveLength(1);
  });

  it('rejects non-board targets on readMessages and invalid targets on sendMessage', async () => {
    const { svc } = setup({ enableBoards: true });
    await expect(
      svc.sendMessage({ callerId: IDS.agentA1, to: `dm:${IDS.wsB}:${IDS.agentB1}`, body: 'nope' })
    ).rejects.toThrow(/Invalid target/);
    await expect(
      svc.readMessages({ callerId: IDS.agentA1, target: IDS.agentA2 })
    ).rejects.toThrow(/Invalid target/);
  });

  it('board pub/sub wakes only wake subscribers, keeps passive readers quiet, and auto-subscribes thread participants', async () => {
    const { gw, svc } = setup({ enableBoards: true });
    const wsBoard = workstreamChannelId(IDS.wsA);

    await svc.subscribeChannel({ callerId: IDS.agentA2, channel: wsBoard, delivery: 'passive' });
    await svc.subscribeChannel({ callerId: IDS.wsA, channel: wsBoard, delivery: 'wake' });

    const post = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: wsBoard,
      body: 'Question: keep refresh tokens in Redis?',
      expectReply: true,
    });
    expect(post.deliveries.map((d) => d.recipientId)).toEqual([IDS.wsA]);

    gw.postedMessages.length = 0;
    const reply = await svc.sendMessage({
      callerId: IDS.wsA,
      to: wsBoard,
      threadId: post.messageId,
      body: 'Yes, Redis with 7d TTL.',
      expectReply: false,
    });
    expect(reply.deliveries.map((d) => d.recipientId)).toEqual([IDS.agentA1]);

    const pull1 = await svc.readMessages({ callerId: IDS.agentA2, target: wsBoard });
    expect(pull1.messages).toHaveLength(2);
    expect(pull1.cursorSeq).toBe(2);

    const pull2 = await svc.readMessages({ callerId: IDS.agentA2, target: wsBoard });
    expect(pull2.messages).toHaveLength(0);
  });
});
