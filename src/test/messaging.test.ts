import { randomUUID } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { FactoryApiError } from '../core/gateway.js';
import { classifySession, IdentityResolver } from '../core/identity.js';
import { workstreamChannelId, type PostKind } from '../core/types.js';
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
      `[swarm from=${IDS.agentA1} msg=m-2 · reply via swarm board_post(channel="${ch}", thread_id="t-1", body="…") only if needed; plain text stays local]\n\nAPI contract frozen.`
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
  function setup() {
    const gw = buildStandardFixture();
    const identity = new IdentityResolver(gw);
    const boardStore = new ContextSpaceBoardStore(gw, randomUUID);
    const delivery = new DeliverySink(gw);
    const svc = new SwarmMessagingService(identity, boardStore, delivery);
    return { gw, svc, boardStore };
  }

  it('delivers 1:1 DMs between sibling SpawnAgents (accepting UUID or session URL) with clean envelope and attribution', async () => {
    const { gw, svc } = setup();
    const sent = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: `https://app.factory.ai/sessions/${IDS.agentA2}`,
      body: 'Exported /api/oauth/callback.',
    });
    expect(sent.recipientId).toBe(IDS.agentA2);
    expect(sent.recipientTitle).toBe('Frontend Login Worker');
    expect(sent.recipientKind).toBe('agent');
    expect(sent.droidMessageId).toBeTruthy();
    expect(gw.postedMessages).toHaveLength(1);
    expect(gw.postedMessages[0]?.sessionId).toBe(IDS.agentA2);
    expect(gw.postedMessages[0]?.text).toContain(`[swarm · reply via swarm send_message(to="${IDS.agentA1}")`);
    expect(gw.postedMessages[0]?.text).toContain('\n\nExported /api/oauth/callback.');
  });

  it('throws on failed 1:1 DM delivery instead of silently succeeding', async () => {
    const { gw, svc } = setup();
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
    const { gw, svc } = setup();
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
    expect(crossWs.droidMessageId).toBeTruthy();

    const ownLead = await svc.sendMessage({
      callerId: IDS.agentA1,
      to: IDS.wsA,
      body: 'PR #101 ready for review.',
    });
    expect(ownLead.droidMessageId).toBeTruthy();
  });

  it('rejects non-board targets on browse and invalid targets on sendMessage', async () => {
    const { svc } = setup();
    await expect(
      svc.sendMessage({ callerId: IDS.agentA1, to: `dm:${IDS.wsB}:${IDS.agentB1}`, body: 'nope' })
    ).rejects.toThrow(/Invalid target.*recipient session UUID/);
    await expect(
      svc.browse(IDS.agentA1, { channel: IDS.agentA2 })
    ).rejects.toThrow(/Invalid target.*Provide a board channel ID: ws:<workstreamId> or ch:<topic>/);
  });

  it('lists topics even for a workstream without a space, never routing its own posts there', async () => {
    const { gw, svc } = setup();
    gw.spaces.set('org', { id: 'org', name: 'swarm-boards', accessScope: 'organization' });
    await svc.post({ callerId: IDS.wsA, channel: 'ch:deploy', body: 'Now' });
    expect(await svc.browse(IDS.wsB, {})).toMatchObject({ channels: [{ channel: 'ch:deploy' }] });
    await expect(svc.post({ callerId: IDS.wsB, channel: workstreamChannelId(IDS.wsB), body: 'No' }))
      .rejects.toThrow(/no accessible board space/);
    expect([...gw.docs.values()].every(d => d.path.includes('/ch__deploy/'))).toBe(true);
  });

  it('resolves topics once per send and never creates or guesses an organization space', async () => {
    const { svc, gw } = setup();
    const callerId = IDS.wsA;
    const target = 'ch:deploy';
    const send = () => svc.post({ callerId, channel: target, body: 'Ready' });
    gw.spaces.set('private', { id: 'private', name: 'swarm-boards', accessScope: 'members' });
    expect(await svc.browse(callerId, { channel: target })).toEqual({ messages: [] });
    expect(await svc.browse(callerId, {})).toEqual({ channels: [] });
    await expect(send()).rejects.toThrow(/Create.*swarm-boards/);
    await expect(svc.follow(callerId, target, { delivery: 'wake' })).rejects.toThrow(/Create/);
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
    expect([...gw.docs.values()].map(d => d.spaceId)).toEqual(['one']);
    await expect(send()).rejects.toThrow(/Multiple.*swarm-boards/);
    await expect(svc.browse(callerId, { channel: target })).rejects.toThrow(/Multiple/);
    await expect(svc.browse(callerId, {})).rejects.toThrow(/Multiple/);
    expect(await svc.browse(IDS.agentA1, {})).toEqual({ channels: [] });
  });

  it('uses the lead’s space even when a writer has stale metadata', async () => {
    const { svc, gw } = setup();
    gw.addSession(makeAgent(IDS.agentA1, IDS.wsA, 'Worker', { spaceId: 'outdated' }));
    const target = workstreamChannelId(IDS.wsA);
    await svc.post({ callerId: IDS.agentA1, channel: target, body: 'Ready' });
    expect(await svc.browse(IDS.wsA, { channel: target })).toMatchObject({ messages: [{ body: 'Ready' }] });
    expect(await svc.browse(IDS.agentA1, {})).toMatchObject({ channels: [{ channel: target }] });
    expect(await gw.listContextDocuments('outdated')).toEqual([]);
  });

  it('neither follows authors nor changes an existing follow on root posts and replies', async () => {
    const { svc, gw } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const callerId = IDS.agentA1;
    const root = await svc.post({ callerId, channel, body: 'Root' });
    const threadId = root.messageId;
    expect([...gw.docs.values()].filter(d => d.path.includes('/subs/'))).toHaveLength(0);
    await svc.follow(callerId, channel, { delivery: 'passive' }, threadId);
    const follows = () => structuredClone([...gw.docs.values()].filter(d => d.path.includes('/subs/')));
    const before = follows();
    await svc.post({ callerId, channel, threadId, body: 'Still passive.' });
    await svc.post({ callerId: IDS.wsA, channel, threadId, body: 'No wake.' });
    expect(follows()).toEqual(before);
    expect(gw.postedMessages).toHaveLength(0);
    const page = { channel, threadId, limit: 1 };
    expect((await svc.inbox(callerId, page)).messages.map(m => m.id)).toEqual([threadId]);
    await svc.follow(callerId, channel, { delivery: 'wake' }, threadId);
    expect(await svc.inbox(callerId, page)).toMatchObject({ messages: [{ body: 'Still passive.' }] });
  });

  it('partitions arbitrary escaped histories without losing the first record past the page budget', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.tuple(fc.constantFrom('a', '"', '\n', '🧩'), fc.integer({ min: 1, max: 12_000 })), { minLength: 1, maxLength: 8 }),
      fc.integer({ min: 1, max: 5 }),
      async (history, limit) => {
        const { svc } = setup();
        const callerId = IDS.agentA1;
        const channel = workstreamChannelId(IDS.wsA);
        const ids: string[] = [];
        await svc.follow(callerId, channel, { delivery: 'passive' });
        for (const [symbol, size] of history) {
          ids.push((await svc.post({ callerId, channel, body: symbol.repeat(size) })).messageId);
        }
        const received: string[] = [];
        for (let i = 0; i <= ids.length; i++) {
          const page = await svc.inbox(callerId, { channel, limit });
          expect(page.messages.length).toBeLessThanOrEqual(limit);
          if (page.messages.length !== 1) expect(JSON.stringify(page).length).toBeLessThanOrEqual(16_000);
          received.push(...page.messages.map(m => m.id));
          expect(Boolean(page.more)).toBe(received.length < ids.length);
          if (!page.more) break;
        }
        expect(received).toEqual(ids);
      }
    ), { numRuns: 30 });
  });

  it('pins replay, rejects foreign and expired cursors, and rechecks live membership without writes', async ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    onTestFinished(() => clock.mockRestore());
    const { svc, gw } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const callerId = IDS.agentA1;
    for (const body of ['A', 'B']) await svc.post({ callerId, channel, body });
    const first = await svc.browse(callerId, { channel, limit: 1 });
    if (!first.next_cursor) throw new Error('Missing bookmark');
    const cursor = first.next_cursor;
    await svc.post({ callerId, channel, body: 'C' });
    await svc.post({ callerId: IDS.wsA, channel, body: 'D' });
    const snapshot = structuredClone([...gw.docs.values()]);
    const resume = () => svc.browse(callerId, { cursor });
    await expect(svc.browse(IDS.agentA2, { cursor })).rejects.toThrow(/without cursor/);
    await expect(svc.browse(callerId, { cursor: randomUUID() })).rejects.toThrow(/without cursor/);
    for (let i = 0; i < 2; i++) {
      const page = await resume();
      expect(page).toMatchObject({ messages: [{ body: 'B' }] });
      expect(page).not.toHaveProperty('next_cursor');
    }
    gw.addSession(makeAgent(callerId, IDS.wsB, 'Moved'));
    await expect(resume()).rejects.toThrow(/members/);
    gw.addSession(makeAgent(callerId, IDS.wsA, 'Back'));
    clock.mockReturnValue(1_000_000);
    await expect(resume()).rejects.toThrow(/without cursor/);
    expect([...gw.docs.values()]).toEqual(snapshot);
  });

  it.each(['withdrawn', 'replaced', 'ambiguous'] as const)(
    'rejects a channel-list bookmark while its organization space is %s, then resumes the same page in order',
    async change => {
      const { svc, gw } = setup();
      const callerId = IDS.wsA;
      const org = { id: 'org', name: 'swarm-boards', accessScope: 'organization' } as const;
      gw.spaces.set(org.id, org);
      for (const channel of ['ch:alpha', 'ch:beta', workstreamChannelId(callerId), 'ch:gamma']) {
        await svc.post({ callerId, channel, body: 'Ready', topic: `About ${channel}` });
      }
      const list = async (args: Parameters<typeof svc.browse>[1]) => {
        const page = await svc.browse(callerId, args);
        if (!('channels' in page)) throw new Error('Expected a channel list');
        return page;
      };
      const all = (await list({})).channels;
      expect(all).toHaveLength(4);
      const first = await list({ limit: 1 });
      expect(first.channels).toEqual(all.slice(0, 1));
      const cursor = first.next_cursor;
      if (!cursor) throw new Error('Missing bookmark');

      if (change !== 'ambiguous') gw.spaces.delete(org.id);
      if (change !== 'withdrawn') gw.spaces.set('other', { ...org, id: 'other' });
      const docs = structuredClone([...gw.docs.values()]);
      await expect(list({ cursor })).rejects.toThrow(
        change === 'ambiguous' ? /Multiple organization spaces/ : /without cursor/
      );
      if (change !== 'ambiguous') {
        expect((await list({})).channels).toEqual(all.filter(item => item.channel.startsWith('ws:')));
      }
      expect([...gw.docs.values()]).toEqual(docs);

      gw.spaces.delete('other');
      gw.spaces.set(org.id, org);
      const rest: typeof all = [];
      for (let next: string | undefined = cursor; next;) {
        const page = await list({ cursor: next });
        rest.push(...page.channels);
        next = page.next_cursor;
      }
      expect(rest).toEqual(all.slice(1));
    }
  );
  it('keeps human writers separate, verifies wake recipients and reports failures after persistence', async () => {
    const { gw, svc, boardStore } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const root = await svc.post({ callerId: IDS.wsA, channel, body: 'Root' });
    for (const callerId of [IDS.wsA, IDS.agentA1, IDS.agentA2]) {
      await svc.follow(callerId, channel, { delivery: 'wake' });
    }
    const board = { channelId: channel, spaceId: 'space_ws_a' };
    await boardStore.upsertSubscription({ ...board, sessionId: IDS.agentB1 }, { delivery: 'wake' });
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
    const { boardStore, gw, svc } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const list = gw.listContextDocuments.bind(gw);
    gw.listContextDocuments = async (spaceId, prefix, include) => {
      if (prefix?.includes('/subs/')) throw new Error('Subscription lookup failed');
      return list(spaceId, prefix, include);
    };
    const result = await boardStore.postHuman({ channel, body: 'Persist once', wake: true });
    const agent = await svc.post({ callerId: IDS.agentA1, channel, body: 'Reply', threadId: result.message.id });
    for (const post of [result, agent]) {
      expect(post).toMatchObject({ deliveries: [], wakeError: 'Subscription lookup failed' });
    }
    gw.listContextDocuments = list;
    expect((await boardStore.inspect({ channel })).messages.map(row => row.id)).toEqual([result.message.id, agent.messageId]);
  });

  it('board pub/sub wakes only wake subscribers, keeps passive readers quiet, and respects explicit thread follows', async () => {
    const { gw, svc } = setup();
    const wsBoard = workstreamChannelId(IDS.wsA);

    await svc.follow(IDS.agentA2, wsBoard, { delivery: 'passive' });
    await svc.follow(IDS.wsA, wsBoard, { delivery: 'wake' });

    const post = await svc.post({
      callerId: IDS.agentA1,
      channel: wsBoard,
      body: 'Question: keep refresh tokens in Redis?',
    });
    expect(post.deliveries.map((d) => d.recipientId)).toEqual([IDS.wsA]);

    await svc.follow(IDS.agentA1, wsBoard, { delivery: 'wake' }, post.messageId);
    gw.postedMessages.length = 0;
    const reply = await svc.post({
      callerId: IDS.wsA,
      channel: wsBoard,
      threadId: post.messageId,
      body: 'Yes, Redis with 7d TTL.',
    });
    expect(reply.deliveries.map((d) => d.recipientId)).toEqual([IDS.agentA1]);

    const pull1 = await svc.inbox(IDS.agentA2, { channel: wsBoard });
    expect(pull1.messages).toHaveLength(2);
    expect(pull1).not.toHaveProperty('cursor');

    const pull2 = await svc.inbox(IDS.agentA2, { channel: wsBoard });
    expect(pull2.messages).toHaveLength(0);
  });

  it('wakes a follow that names kinds only for those kinds, whether a session or a person posts', async () => {
    const { svc, boardStore } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const woken = async (post: Promise<{ deliveries: Array<{ recipientId: string }> }>) =>
      (await post).deliveries.map(delivery => delivery.recipientId);
    expect(await svc.follow(IDS.wsA, channel, { delivery: 'wake', kinds: ['question', 'handoff'] }))
      .toEqual({ delivery: 'wake', kinds: ['handoff', 'question'] });

    const post = (kind: PostKind) => svc.post({ callerId: IDS.agentA1, channel, kind, body: kind });
    expect(await woken(post('finding'))).toEqual([]);
    const question = await post('question');
    expect(question.deliveries.map(delivery => delivery.recipientId)).toEqual([IDS.wsA]);

    // A reply is a finding unless it says otherwise, so this follow misses it until the thread is followed too.
    const reply = () => svc.post({ callerId: IDS.agentA1, channel, threadId: question.messageId, body: 'More' });
    expect(await woken(reply())).toEqual([]);
    await svc.follow(IDS.wsA, channel, { delivery: 'wake' }, question.messageId);
    expect(await woken(reply())).toEqual([IDS.wsA]);

    const person = (kind: PostKind) => boardStore.postHuman({ channel, kind, body: kind, wake: true });
    expect(await woken(person('claim'))).toEqual([]);
    expect(await woken(person('handoff'))).toEqual([IDS.wsA]);

    expect(await svc.follow(IDS.wsA, channel, { delivery: 'wake' })).toEqual({ delivery: 'wake' });
    expect(await woken(post('finding'))).toEqual([IDS.wsA]);
  });

  it('takes only the delivery settings from a follow, so one copied from another session lands on the caller', async () => {
    const { svc, boardStore } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    const board = { channelId: channel, spaceId: 'space_ws_a' };
    const root = await svc.post({ callerId: IDS.wsA, channel, body: 'Root' });
    await svc.follow(IDS.agentA1, channel, { delivery: 'wake', kinds: ['question'] }, root.messageId);
    const [saved] = await boardStore.listSubscribers(board, root.messageId);
    const follows = async () => (await boardStore.listSubscribers(board, root.messageId))
      .map(sub => `${sub.sessionId} ${sub.threadId}`).sort();

    expect(await svc.follow(IDS.agentA2, channel, saved!)).toEqual({ delivery: 'wake', kinds: ['question'] });
    expect(await follows()).toEqual([`${IDS.agentA1} ${root.messageId}`, `${IDS.agentA2} `].sort());
    expect(await svc.follow(IDS.agentA2, channel, { ...saved!, delivery: 'off' })).toEqual({ delivery: 'off' });
    expect(await follows()).toEqual([`${IDS.agentA1} ${root.messageId}`]);
  });

  it('refuses a follow without a delivery it knows before saving anything', async () => {
    const { gw, svc } = setup();
    const channel = workstreamChannelId(IDS.wsA);
    await svc.follow(IDS.wsA, channel, { delivery: 'wake' });
    for (const follow of ['wake', {}, { delivery: 'loud' }]) {
      await expect(svc.follow(IDS.agentA2, channel, follow as never)).rejects.toThrow(/delivery must be/);
    }
    expect([...gw.docs.values()].filter(doc => doc.path.includes('/subs/'))).toHaveLength(1);
    const post = await svc.post({ callerId: IDS.agentA1, channel, body: 'Still heard' });
    expect(post.deliveries.map(delivery => delivery.recipientId)).toEqual([IDS.wsA]);
  });
});
