import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { FactoryApiError } from '../core/gateway.js';
import { classifySession, IdentityResolver } from '../core/identity.js';
import { workstreamChannelId, type SwarmPolicyConfig } from '../core/types.js';
import { ContextSpaceBoardStore } from '../messaging/board-store.js';
import { buildApiSender, DeliverySink, formatSwarmEnvelope } from '../messaging/envelope.js';
import { SwarmMessagingService } from '../messaging/service.js';
import { buildStandardFixture, IDS, makeAgent } from './fixture.js';

describe('Delivery envelope and sender attribution', () => {
  it('formats self-contained DM and board swarm envelopes without phantom DM msg handles', () => {
    const dm = formatSwarmEnvelope({
      senderId: IDS.agentA1,
      body: 'Need the login route path.',
    });
    expect(dm).toBe(
      `[swarm · reply via swarm send_message(to="${IDS.agentA1}") only if needed; plain text stays local]\n\nNeed the login route path.`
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
      `[swarm from=${IDS.agentA1} msg=m-2 · reply via swarm send_message(to="${ch}", thread_id="t-1") only if needed; plain text stays local]\n\nAPI contract frozen.`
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
    const boardStore = new ContextSpaceBoardStore(gw, randomUUID);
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
    expect(gw.postedMessages[0]?.text).toContain(`[swarm · reply via swarm send_message(to="${IDS.agentA1}")`);
    expect(gw.postedMessages[0]?.text).toContain('\n\nExported /api/oauth/callback.');
  });

  it('throws on failed 1:1 DM delivery instead of silently succeeding', async () => {
    const { gw, svc } = setup({ enableBoards: false });
    gw.postMessage = async () => {
      throw new FactoryApiError('postMessage', 409, {
        code: 'session_not_running',
        detail: 'The session is not running.',
      });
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

  it('rejects non-board targets on readMessages and invalid targets on sendMessage', async () => {
    const { svc } = setup({ enableBoards: true });
    await expect(
      svc.sendMessage({ callerId: IDS.agentA1, to: `dm:${IDS.wsB}:${IDS.agentB1}`, body: 'nope' })
    ).rejects.toThrow(/Invalid target.*recipient session UUID, ws:<workstreamId>, or ch:<topic>/);
    await expect(
      svc.readMessages({ callerId: IDS.agentA1, target: IDS.agentA2 })
    ).rejects.toThrow(/Invalid target.*Provide a board channel ID: ws:<workstreamId> or ch:<topic>/);
    const disabled = setup({ enableBoards: false });
    await expect(
      disabled.svc.sendMessage({ callerId: IDS.agentA1, to: 'invalid', body: 'nope' })
    ).rejects.toThrow(/Provide a recipient session UUID\.$/);
  });

  it('lists topics even for a workstream without a space, never routing its own posts there', async () => {
    const { gw, svc } = setup();
    gw.spaces.set('org', { id: 'org', name: 'swarm-boards', accessScope: 'organization' });
    await svc.sendMessage({ callerId: IDS.wsA, to: 'ch:deploy', body: 'Now' });
    expect(await svc.listChannels(IDS.wsB)).toMatchObject([{ id: 'ch:deploy' }]);
    await expect(svc.sendMessage({ callerId: IDS.wsB, to: workstreamChannelId(IDS.wsB), body: 'No' }))
      .rejects.toThrow(/no accessible board space/);
    expect([...gw.docs.values()].every(d => d.path.includes('/ch__deploy/'))).toBe(true);
  });

  it('resolves topics once per send and never creates or guesses an organization space', async () => {
    const { svc, gw } = setup({ enableBoards: true });
    const callerId = IDS.wsA;
    const target = 'ch:deploy';
    const send = () => svc.sendMessage({ callerId, to: target, body: 'Ready' });
    gw.spaces.set('private', { id: 'private', name: 'swarm-boards', accessScope: 'members' });
    expect((await svc.readMessages({ callerId, target })).messages).toEqual([]);
    expect(await svc.listChannels(callerId)).toEqual([]);
    await expect(send()).rejects.toThrow(/Create.*swarm-boards/);
    await expect(svc.subscribeChannel({ callerId, channel: target, delivery: 'wake' })).rejects.toThrow(/Create/);
    expect(gw.docs.size).toBe(0);
    const add = (id: string) => gw.spaces.set(id, { id, name: 'swarm-boards', accessScope: 'organization' });
    add('one');
    const list = gw.listContextSpaces.bind(gw);
    gw.listContextSpaces = async () => {
      const spaces = await list();
      add('two');
      return spaces;
    };
    await send();
    expect([...gw.docs.values()].map(d => d.spaceId)).toEqual(['one', 'one']);
    await expect(send()).rejects.toThrow(/Multiple.*swarm-boards/);
    await expect(svc.readMessages({ callerId, target })).rejects.toThrow(/Multiple/);
    await expect(svc.listChannels(callerId)).rejects.toThrow(/Multiple/);
    expect(await svc.listChannels(IDS.agentA1)).toEqual([]);
  });

  it('uses the lead’s space even when a writer has stale metadata', async () => {
    const { svc, gw } = setup({ enableBoards: true });
    gw.addSession(makeAgent(IDS.agentA1, IDS.wsA, 'Worker', { spaceId: 'outdated' }));
    const target = workstreamChannelId(IDS.wsA);
    await svc.sendMessage({ callerId: IDS.agentA1, to: target, body: 'Ready', expectReply: false });
    expect((await svc.readMessages({ callerId: IDS.wsA, target })).messages).toHaveLength(1);
    expect(await svc.listChannels(IDS.agentA1)).toMatchObject([{ id: target }]);
    expect(await gw.listContextDocuments('outdated')).toEqual([]);
  });

  it('leaves a new post quiet by default but wakes thread participants on follow-ups', async ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    onTestFinished(() => clock.mockRestore());
    const { svc } = setup();
    const to = workstreamChannelId(IDS.wsA);
    await svc.subscribeChannel({ callerId: IDS.wsA, channel: to, delivery: 'wake' });

    const post = await svc.sendMessage({ callerId: IDS.agentA1, to, body: 'Cache miss ruled out.' });
    expect(post.deliveries.map(d => d.recipientId)).toEqual([IDS.wsA]);

    const threadId = post.messageId;
    const reply = await svc.sendMessage({ callerId: IDS.agentA2, to, threadId, body: 'Check the lock.' });
    expect(reply.deliveries.map(d => d.recipientId)).toEqual([IDS.wsA]);

    const followUp = await svc.sendMessage({ callerId: IDS.wsA, to, threadId, body: 'Confirmed.' });
    expect(followUp.deliveries.map(d => d.recipientId)).toEqual([IDS.agentA2]);

    const page = { callerId: IDS.agentA1, target: to, threadId, limit: 1 };
    expect((await svc.readMessages(page)).messages.map(m => m.id)).toEqual([post.messageId]);
    expect((await svc.readMessages(page)).messages.map(m => m.id)).toEqual([reply.messageId]);
  });

  it('keeps human writers separate, verifies wake recipients and reports failures after persistence', async () => {
    const { gw, svc, boardStore } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const root = await svc.sendMessage({ callerId: IDS.wsA, to: channel, body: 'Root', expectReply: true });
    for (const callerId of [IDS.agentA1, IDS.agentA2]) {
      await svc.subscribeChannel({ callerId, channel, delivery: 'wake' });
    }
    const board = { channelId: channel, spaceId: 'space_ws_a' };
    await boardStore.upsertSubscription({ ...board, sessionId: IDS.agentB1, delivery: 'wake' });
    const post = (wake: boolean) => boardStore.postHuman({ channel, threadId: root.messageId, body: 'Reply', wake });
    const quiet = await post(false);
    const writerId = `human:${Buffer.from(IDS.wsA).toString('base64url')}`;
    expect(quiet.message).toMatchObject({ senderId: writerId, senderLabel: 'human', localSeq: 1 });
    expect(quiet.deliveries).toEqual([]);
    expect([...gw.docs.values()].some(d => d.path.includes('/writers/human__'))).toBe(true);
    expect(gw.postedMessages).toHaveLength(0);
    const send = gw.postMessage.bind(gw);
    gw.postMessage = async params => {
      if (params.sessionId === IDS.agentA2) throw new Error('unavailable');
      return send(params);
    };
    const loud = await post(true);
    expect(loud.deliveries).toHaveLength(3);
    expect(loud.deliveries).toContainEqual(expect.objectContaining({ recipientId: IDS.agentA2, status: 'failed' }));
    expect(gw.postedMessages.map(p => p.sessionId).sort()).toEqual([IDS.wsA, IDS.agentA1].sort());
    for (const p of gw.postedMessages) {
      expect(p.sender).toBeUndefined();
      expect(p.text).toContain(`from=${writerId} msg=${loud.message.id}`);
      expect(p.text).toContain(`thread_id="${root.messageId}"`);
      expect(p.idempotencyKey).toBe(`${loud.message.id}_${p.sessionId}`);
    }
    const snapshot = [...gw.docs.values()];
    const page = await boardStore.inspect({ channel, threadId: root.messageId });
    expect(page.messages.map(m => m.id)).toEqual([root.messageId, quiet.message.id, loud.message.id]);
    expect(page.cursor).toEqual({ [IDS.wsA]: 1, [writerId]: 2 });
    expect([...gw.docs.values()]).toEqual(snapshot);
    for (const actor of [{ principalKind: 'human', userId: '' }, { principalKind: 'service', userId: 'svc' }]) {
      gw.getWhoami = async () => actor;
      await expect(post(true)).rejects.toThrow(/Human credentials/);
      expect([...gw.docs.values()]).toEqual(snapshot);
    }
  });

  it('returns committed human and session IDs if the wake audience cannot be read', async () => {
    const { boardStore, gw, svc } = setup({ enableBoards: true });
    const channel = workstreamChannelId(IDS.wsA);
    const list = gw.listContextDocuments.bind(gw);
    gw.listContextDocuments = async (spaceId, prefix, include) => {
      if (prefix?.includes('/subs/')) throw new Error('Subscription lookup failed');
      return list(spaceId, prefix, include);
    };
    const result = await boardStore.postHuman({ channel, body: 'Persist once', wake: true });
    const agent = await svc.sendMessage({ callerId: IDS.agentA1, to: channel, body: 'Reply', threadId: result.message.id });
    for (const post of [result, agent]) {
      expect(post).toMatchObject({ deliveries: [], wakeError: 'Subscription lookup failed' });
    }
    gw.listContextDocuments = list;
    expect((await boardStore.inspect({ channel })).messages.map(row => row.id)).toEqual([result.message.id, agent.messageId]);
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
    expect(pull1.cursor).toEqual({ [IDS.agentA1]: 1, [IDS.wsA]: 1 });

    const pull2 = await svc.readMessages({ callerId: IDS.agentA2, target: wsBoard });
    expect(pull2.messages).toHaveLength(0);
  });
});
