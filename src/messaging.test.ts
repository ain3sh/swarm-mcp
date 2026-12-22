import { describe, expect, it } from 'vitest';

import { MemoryBoardStore } from './board.js';
import { buildApiSender, DeliverySink, formatSwarmEnvelope, parseSwarmEnvelope } from './delivery.js';
import { classifySession, IdentityResolver } from './identity.js';
import { SwarmMessagingService } from './messaging.js';
import { buildStandardFixture, IDS } from './test-helpers.js';
import { dmChannelId, workstreamChannelId, type SwarmPolicyConfig } from './types.js';

describe('Delivery envelope and sender attribution', () => {
  it('round-trips swarm envelope with and without expectReply/threadId', () => {
    const ch = dmChannelId(IDS.agentA1, IDS.agentA2);
    const text1 = formatSwarmEnvelope({
      channelId: ch,
      threadId: 't-1',
      senderId: IDS.agentA1,
      messageId: 'm-1',
      body: 'Need the login route path.',
      expectReply: true,
    });
    expect(parseSwarmEnvelope(text1)).toEqual({
      channelId: ch,
      threadId: 't-1',
      fromSessionId: IDS.agentA1,
      messageId: 'm-1',
      expectReply: true,
      body: 'Need the login route path.',
    });

    const text2 = formatSwarmEnvelope({
      channelId: ch,
      senderId: IDS.agentA1,
      messageId: 'm-2',
      body: 'FYI tests are green.',
      expectReply: false,
    });
    expect(parseSwarmEnvelope(text2)).toEqual({
      channelId: ch,
      fromSessionId: IDS.agentA1,
      messageId: 'm-2',
      expectReply: false,
      body: 'FYI tests are green.',
    });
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
    const delivery = new DeliverySink(gw, identity);
    const cfg: SwarmPolicyConfig = {
      allowRunningSessions: false,
      allowPlainSessions: false,
      enableBoards: true,
      ...policyOverrides,
    };
    const svc = new SwarmMessagingService(gw, identity, boardStore, delivery, cfg);
    return { gw, svc, boardStore };
  }

  it('delivers 1:1 DM between sibling SpawnAgents and reads the exchange back cleanly', async () => {
    const { svc } = setup();
    const sent1 = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: IDS.agentA2,
      body: 'Exported /api/oauth/callback.',
    });
    expect(sent1.deliveries[0]?.status).toBe('delivered');

    const sent2 = await svc.sendMessage({
      callerId: IDS.agentA2,
      to: IDS.agentA1,
      threadId: sent1.threadId!,
      body: 'Wired frontend to /api/oauth/callback.',
      expectReply: false,
    });
    expect(sent2.deliveries[0]?.status).toBe('delivered');

    const history = await svc.readMessages({
      callerId: IDS.agentA1,
      target: IDS.agentA2,
    });
    expect(history.messages).toHaveLength(2);
    expect(history.messages[0]?.senderId).toBe(IDS.agentA1);
    expect(history.messages[0]?.body).toBe('Exported /api/oauth/callback.');
    expect(history.messages[1]?.senderId).toBe(IDS.agentA2);
    expect(history.messages[1]?.body).toBe('Wired frontend to /api/oauth/callback.');
  });

  it('protects human-driven cross-workstream targets unless force=true, but allows same-workstream', async () => {
    const { gw, svc } = setup();
    gw.addMessage(IDS.wsB, {
      id: 'human-1',
      role: 'user',
      content: [{ type: 'text', text: 'Hold off on Stripe deploy for a sec' }],
    });
    gw.addMessage(IDS.wsA, {
      id: 'human-2',
      role: 'user',
      content: [{ type: 'text', text: 'Status?' }],
    });

    const guarded = await svc.sendMessage({
      callerId: IDS.wsA,
      to: IDS.wsB,
      body: 'Can we sync on webhook auth?',
    });
    expect(guarded.deliveries[0]?.status).toBe('skipped_driven_directly');

    const forced = await svc.sendMessage({
      callerId: IDS.wsA,
      to: IDS.wsB,
      body: 'User asked me to coordinate webhook auth.',
      force: true,
    });
    expect(forced.deliveries[0]?.status).toBe('delivered');

    const ownLead = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: IDS.wsA,
      body: 'PR #101 ready for review.',
    });
    expect(ownLead.deliveries[0]?.status).toBe('delivered');
  });

  it('rejects dm:* channel if caller is not a participant', async () => {
    const { svc } = setup();
    const foreignDm = dmChannelId(IDS.wsB, IDS.agentB1);
    await expect(
      svc.sendMessage({ callerId: IDS.agentA1, to: foreignDm, body: 'sneak' })
    ).rejects.toThrow(/not a participant/);
    await expect(
      svc.readMessages({ callerId: IDS.agentA1, target: foreignDm })
    ).rejects.toThrow(/not a participant/);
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
