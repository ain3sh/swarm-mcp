import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { POST_KINDS, topicChannelId, workstreamChannelId, type Follow } from '../core/types.js';
import { ContextSpaceBoardStore, wakeFollowers } from '../messaging/board-store.js';
import { FakeFactoryGateway, IDS, makeOrchestrator } from './fixture.js';

const board = { channelId: workstreamChannelId(IDS.wsA), spaceId: 'space_ws_a' };
const message = {
  ...board, senderId: IDS.wsA, senderLabel: 'Lead', body: 'Kickoff', expectReply: true, kind: 'question' as const,
};
const reader = { ...board, sessionId: IDS.agentA1 };

describe('ContextSpaceBoardStore', () => {
  it('resolves roots beyond the first page, rejects nested replies and keeps replay independent of subscriptions', async () => {
    const store = new ContextSpaceBoardStore(new FakeFactoryGateway(), randomUUID);
    for (let i = 0; i < 201; i++) await store.appendMessage(message);
    const root = await store.appendMessage(message);
    const reply = await store.appendMessage({ ...message, senderId: IDS.agentA1, threadId: root.id });
    expect(root.localSeq).toBe(202);
    expect(reply.localSeq).toBe(1);
    await expect(store.appendMessage({ ...message, threadId: reply.id })).rejects.toThrow(/Cannot nest/);
    const thread = { ...reader, threadId: root.id };
    await store.upsertSubscription(thread, { delivery: 'passive' });
    const first = await store.readMessages({ ...thread, limit: 1 });
    expect(first.messages).toEqual([root]);
    expect((await store.readMessages({ ...thread, cursor: first.cursor })).messages).toEqual([reply]);
    expect((await store.readMessages(thread)).messages).toEqual([reply]);
    await store.readMessages({ ...thread, cursor: {} });
    expect((await store.readMessages(thread)).messages).toEqual([]);
  });

  it('distinguishes human writers on case-insensitive storage without changing cursor IDs', async () => {
    const gw = new FakeFactoryGateway();
    gw.spaces.set('org', { id: 'org', name: 'swarm-boards', accessScope: 'organization' });
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const channel = 'ch:Case.';
    for (const userId of ['aaa', 'aaG', 'aaa']) {
      gw.getWhoami = async () => ({ principalKind: 'human', userId });
      await store.postHuman({ channel, body: userId });
    }
    const paths = [...gw.docs.values()].map(doc => doc.path.toLowerCase());
    expect(new Set(paths).size).toBe(2);
    const page = await store.inspect({ channel: 'ch:case.' });
    expect(page.cursor).toEqual({ 'human:YWFh': 2, 'human:YWFH': 1 });
    expect((await store.inspect({ channel, cursor: page.cursor })).messages).toEqual([]);
  });

  it('keeps thread progress independent even beyond a single subscriber document', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const roots = [];
    for (let i = 0; i < 70; i++) roots.push(await store.appendMessage(message));
    for (let i = 0; i < 100; i++) await store.appendMessage({ ...message, senderId: randomUUID() });
    for (const root of roots) {
      const thread = { ...reader, threadId: root.id };
      await store.upsertSubscription(thread, { delivery: 'passive' });
      const page = await store.readMessages(thread);
      expect(page.messages).toEqual([root]);
      expect(page.cursor).toEqual({ [IDS.wsA]: root.localSeq });
    }
    gw.addSession(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: board.spaceId }));
    const reads = vi.spyOn(gw, 'getContextDocumentByPath');
    await store.list([IDS.wsA]);
    expect(reads.mock.calls.some(([, path]) => path.includes('/subs/'))).toBe(false);
    expect(Math.max(...[...gw.docs.values()].map(d => Buffer.byteLength(d.body)))).toBeLessThan(262144);
  });

  it('orders tied clocks independently of discovery and replays a late writer behind the page', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const second = await store.appendMessage({ ...message, senderId: IDS.agentA2 });
      const first = await store.appendMessage({ ...message, senderId: IDS.agentA1 });
      const page = await store.readMessages(reader);
      expect(page.messages).toEqual([first, second]);
      clock.mockReturnValue(10);
      const late = await store.appendMessage(message);
      expect((await store.readMessages({ ...reader, cursor: page.cursor })).messages).toEqual([late]);
      expect((await store.readMessages(reader)).messages).toEqual([late, first, second]);
    } finally {
      clock.mockRestore();
    }
  });

  it('never backdates a new topic through an older subscription', async () => {
    const gw = new FakeFactoryGateway();
    gw.addSession(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: board.spaceId }));
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    await store.upsertSubscription(reader, { delivery: 'passive' });
    await store.appendMessage({ ...message, topic: 'Build' });
    const renamed = { ...reader, topic: 'Deploy' };
    await store.upsertSubscription(renamed, { delivery: 'wake' });
    expect(await store.list([IDS.wsA])).toMatchObject([{ topic: 'Build' }]);
    await store.removeSubscription(reader);
    await store.upsertSubscription(renamed, { delivery: 'wake' });
    expect(await store.inspect({ channel: board.channelId })).toMatchObject({ channel: { topic: 'Build' } });
  });

  it('preserves channel ownership when a later subscriber lists first with a slow clock', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      await store.appendMessage({ ...message, topic: 'Kickoff' });
      clock.mockReturnValue(10);
      await store.upsertSubscription({ ...reader, topic: 'Later' }, { delivery: 'passive' });
      const list = gw.listContextDocuments.bind(gw);
      gw.listContextDocuments = async (...args) => (await list(...args)).reverse();
      gw.addSession(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: board.spaceId }));
      expect(await store.list([IDS.wsA])).toMatchObject([{ topic: 'Kickoff', createdBy: IDS.wsA }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps workstream and topic subscriptions separate, preserving cursors across delivery changes', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    gw.spaces.set('org', { id: 'org', name: 'swarm-boards', accessScope: 'organization' });
    const topic = { ...reader, spaceId: 'org', channelId: topicChannelId('releases.') };
    await store.upsertSubscription({ ...topic, topic: 'Release coordination' }, { delivery: 'passive' });
    await store.upsertSubscription(reader, { delivery: 'passive' });
    await store.appendMessage(message);
    const { cursor } = await store.readMessages(reader);
    const updated = await store.upsertSubscription(reader, { delivery: 'wake' });
    expect(updated.cursors.all).toEqual(cursor);
    gw.addSession(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: board.spaceId }));
    const channels = await store.list([IDS.wsA]);
    expect(channels).toContainEqual(expect.objectContaining({ id: topic.channelId, topic: 'Release coordination' }));
    const org = [...gw.spaces.values()].find(s => s.name === 'swarm-boards')!;
    expect((await gw.listContextDocuments(org.id)).map(d => d.path)).toEqual([
      `swarm/channels/ch__releases%2E/subs/channel/${reader.sessionId}.json`,
    ]);
    expect((await gw.listContextDocuments(board.spaceId)).map(d => d.path)).toHaveLength(2);
    expect(await store.removeSubscription(reader)).toBe(true);
    expect(await store.removeSubscription(reader)).toBe(false);
    expect(await store.listSubscribers(board)).toEqual([]);
  });

  it('stores the kinds a wake follow names in one form and clears them without losing its place', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    await store.upsertSubscription(reader, { delivery: 'passive' });
    await store.appendMessage(message);
    const { cursor } = await store.readMessages(reader);
    const saved = () => [...gw.docs.values()].find(doc => doc.path.includes('/subs/'))!.version;

    const filtered = await store.upsertSubscription(reader, { delivery: 'wake', kinds: ['question', 'handoff', 'question'] });
    expect(filtered).toMatchObject({ delivery: 'wake', kinds: ['handoff', 'question'], cursors: { all: cursor } });
    const version = saved();
    await store.upsertSubscription(reader, { delivery: 'wake', kinds: ['question', 'handoff'] });
    expect(saved()).toBe(version);
    expect(await store.listSubscribers(board)).toEqual([filtered]);

    const every = await store.upsertSubscription(reader, { delivery: 'wake', kinds: [...POST_KINDS] });
    expect(every).not.toHaveProperty('kinds');
    expect(every.cursors.all).toEqual(cursor);
    const none = await store.upsertSubscription(reader, { delivery: 'wake', kinds: [] });
    expect(none).toMatchObject({ delivery: 'passive', cursors: { all: cursor } });
    expect(none).not.toHaveProperty('kinds');
    const kept = saved();
    await expect(store.upsertSubscription(reader, { delivery: 'loud' } as never)).rejects.toThrow(/delivery must be/);
    expect(saved()).toBe(kept);
  });

  it('reads a hand-edited follow in its one form, and one that names no post kind as passive', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    await store.upsertSubscription(reader, { delivery: 'wake' });
    await store.upsertSubscription({ ...board, sessionId: IDS.agentA2 }, { delivery: 'wake' });
    const doc = () => [...gw.docs.values()].find(d => d.path.endsWith(`${reader.sessionId}.json`))!;
    const edit = (kinds: unknown) => gw.updateContextDocument(
      board.spaceId, doc().id, doc().version,
      JSON.stringify({ current: { delivery: 'wake', kinds, cursors: {}, updatedAt: 1 } })
    );
    const question = { senderId: IDS.wsA, kind: 'question' as const };

    await edit(['question', 'handoff', 'question']);
    const { version } = doc();
    expect(await store.upsertSubscription(reader, { delivery: 'wake', kinds: ['handoff', 'question'] }))
      .toMatchObject({ kinds: ['handoff', 'question'] });
    expect(doc().version).toBe(version);

    for (const kinds of [[], ['not-a-kind'], 'question', null]) {
      await edit(kinds);
      const subs = await store.listSubscribers(board);
      expect(subs.find(sub => sub.sessionId === reader.sessionId)).toEqual({
        channelId: board.channelId, threadId: '', sessionId: reader.sessionId, delivery: 'passive', cursors: {}, updatedAt: 1,
      });
      expect(wakeFollowers(subs, question)).toEqual([IDS.agentA2]);
    }
    await store.upsertSubscription(reader, { delivery: 'wake' });
    expect(wakeFollowers(await store.listSubscribers(board), question)).toHaveLength(2);
  });

  it('retries a conflicted writer tail without losing or duplicating rows and rotates bounded segments', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const big = { ...message, body: '\0'.repeat(32_000) };
    await store.appendMessage(message);
    const [tail] = gw.docs.values();
    tail!.body = tail!.body.trimEnd();
    gw.injectNextUpdateConflicts = 2;
    const second = await store.appendMessage(big);
    expect(gw.injectNextUpdateConflicts).toBe(0);
    const third = await store.appendMessage(big);
    const docs = await gw.listContextDocuments(board.spaceId);
    expect(docs).toHaveLength(2);
    for (const doc of docs) {
      const stored = await gw.getContextDocumentByPath(board.spaceId, doc.path);
      expect(Buffer.byteLength(stored!.body)).toBeLessThanOrEqual(262_144);
    }
    const { messages, cursor } = await store.readMessages({ ...reader, limit: 2 });
    expect(messages.map(m => m.localSeq)).toEqual([1, 2]);
    expect(messages[1]).toEqual(second);
    const reads = vi.spyOn(gw, 'getContextDocumentByPath');
    expect((await store.readMessages({ ...reader, cursor })).messages).toEqual([third]);
    expect(reads).toHaveBeenCalledTimes(1);
  });
  it('reads each listing and document once per inspection', async () => {
    const gw = new FakeFactoryGateway();
    gw.addSession(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: board.spaceId }));
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    await store.appendMessage({ ...message, topic: 'Kickoff' });
    await store.appendMessage({ ...message, senderId: IDS.agentA1 });
    await store.upsertSubscription(reader, { delivery: 'wake' });
    const lists = vi.spyOn(gw, 'listContextDocuments');
    const reads = vi.spyOn(gw, 'getContextDocumentByPath');
    const view = await store.inspect({ channel: board.channelId });
    expect(view).toMatchObject({
      channel: { topic: 'Kickoff', createdBy: IDS.wsA },
      subscribers: [{ sessionId: IDS.agentA1, delivery: 'wake' }],
    });
    expect(view.messages).toHaveLength(2);
    const root = `swarm/channels/ws__${IDS.wsA}/`;
    expect(lists.mock.calls.map(([, prefix, include]) => `${prefix} ${include ?? 'paths'}`).sort()).toEqual([
      `${root} paths`, `${root}subs/ body`, `${root}writers/ paths`,
    ]);
    expect(reads.mock.calls.map(([, path]) => path).sort()).toEqual(
      [IDS.wsA, IDS.agentA1].map(writer => `${root}writers/${writer}/1.jsonl`).sort()
    );
  });

  it('looks up the organization space while workstream boards are still loading, in the same list order', async () => {
    const gw = new FakeFactoryGateway();
    gw.spaces.set('org', { id: 'org', name: 'swarm-boards', accessScope: 'organization' });
    gw.addSession(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: board.spaceId }));
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const topic = topicChannelId('releases');
    await store.appendMessage(message);
    await store.appendMessage({ ...message, spaceId: 'org', channelId: topic });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const session = gw.getSession.bind(gw);
    gw.getSession = async id => { await held; return session(id); };
    const spaces = vi.spyOn(gw, 'listContextSpaces');
    const listing = store.list([IDS.wsA]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(spaces).toHaveBeenCalledTimes(1);
    release();
    expect((await listing).map(channel => channel.id)).toEqual([topic, board.channelId]);
  });

  it('rejects a malformed workstream ID before any session lookup', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const lookups = vi.spyOn(gw, 'getSession');
    await expect(store.index(['bad-id'], false)).rejects.toThrow('Invalid target "ws:bad-id"');
    expect(lookups).not.toHaveBeenCalled();
  });
});

describe('wakeFollowers', () => {
  it('names each wake follower of the channel or thread that takes the kind, once, and never the sender', () => {
    const ch = workstreamChannelId(IDS.wsA);
    const sub = (sessionId: string, threadId: string, follow: Follow) =>
      ({ channelId: ch, threadId, sessionId, cursors: {}, updatedAt: 1, ...follow });
    const subs = [
      sub(IDS.agentA1, '', { delivery: 'passive' }),
      sub(IDS.agentA1, 'root-1', { delivery: 'wake' }),
      sub(IDS.agentA2, '', { delivery: 'wake', kinds: ['handoff', 'question'] }),
      sub(IDS.agentA2, 'root-1', { delivery: 'passive' }),
      sub(IDS.agentB1, '', { delivery: 'wake' }),
      sub(IDS.agentB1, 'root-1', { delivery: 'wake' }),
      sub(IDS.wsA, 'root-1', { delivery: 'wake' }),
      sub(IDS.wsB, 'other-thread', { delivery: 'wake' }),
    ];
    const reply = { senderId: IDS.wsA, threadId: 'root-1' };
    expect(wakeFollowers(subs, { ...reply, kind: 'finding' })).toEqual([IDS.agentA1, IDS.agentB1]);
    expect(wakeFollowers(subs, { ...reply, kind: 'question' })).toEqual([IDS.agentA1, IDS.agentA2, IDS.agentB1]);
    expect(wakeFollowers(subs, { senderId: IDS.agentB1, kind: 'handoff' })).toEqual([IDS.agentA2]);
  });
});
