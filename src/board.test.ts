import { describe, expect, it } from 'vitest';

import {
  ContextSpaceBoardStore,
  MemoryBoardStore,
  resolveEffectiveSubscribers,
  type BoardStore,
} from './board.js';
import { FakeFactoryGateway, IDS } from './test-helpers.js';
import { topicChannelId, workstreamChannelId } from './types.js';

function runBoardStoreSuite(name: string, makeStore: () => { store: BoardStore; gw?: FakeFactoryGateway }) {
  describe(name, () => {
    it('appends messages with monotonic seq, supports threads of depth 1, and rejects nested threads', async () => {
      const { store } = makeStore();
      const ch = workstreamChannelId(IDS.wsA);

      const root = await store.appendMessage({
        channelId: ch,
        senderId: IDS.wsA,
        senderLabel: 'orchestrator:Lead',
        body: 'Kickoff: who owns OAuth?',
        expectReply: true,
        topic: 'Workstream A coordination',
        spaceIdHint: 'space_ws_a',
      });
      expect(root.seq).toBe(1);

      const reply = await store.appendMessage({
        channelId: ch,
        senderId: IDS.agentA1,
        senderLabel: 'agent:Backend',
        body: 'Taking OAuth backend.',
        threadId: root.id,
        expectReply: false,
        spaceIdHint: 'space_ws_a',
      });
      expect(reply.seq).toBe(2);
      expect(reply.threadId).toBe(root.id);

      await expect(
        store.appendMessage({
          channelId: ch,
          senderId: IDS.agentA2,
          senderLabel: 'agent:Frontend',
          body: 'Nested reply',
          threadId: reply.id,
          expectReply: false,
          spaceIdHint: 'space_ws_a',
        })
      ).rejects.toThrow(/Cannot nest thread replies/);

      const other = await store.appendMessage({
        channelId: ch,
        senderId: IDS.agentA2,
        senderLabel: 'agent:Frontend',
        body: 'Unrelated post',
        expectReply: false,
        spaceIdHint: 'space_ws_a',
      });
      expect(other.seq).toBe(3);

      const threadMsgs = await store.readMessages({
        channelId: ch,
        threadId: root.id,
        spaceIdHint: 'space_ws_a',
      });
      expect(threadMsgs.map((m) => m.id)).toEqual([root.id, reply.id]);

      const afterFirst = await store.readMessages({
        channelId: ch,
        afterSeq: 1,
        spaceIdHint: 'space_ws_a',
      });
      expect(afterFirst.map((m) => m.seq)).toEqual([2, 3]);
    });

    it('manages subscriptions, cursor advancement, and channel listing', async () => {
      const { store } = makeStore();
      const ch = topicChannelId('releases');

      const sub = await store.upsertSubscription({
        channelId: ch,
        sessionId: IDS.wsA,
        delivery: 'passive',
        topic: 'Release coordination',
      });
      expect(sub.cursorSeq).toBe(0);

      await store.advanceCursor(ch, IDS.wsA, 5);
      await store.advanceCursor(ch, IDS.wsA, 3);
      const updated = await store.getSubscription(ch, IDS.wsA);
      expect(updated?.cursorSeq).toBe(5);

      const channels = await store.listChannels();
      expect(channels.some((c) => c.id === ch && c.topic === 'Release coordination')).toBe(true);

      const removed = await store.removeSubscription(ch, IDS.wsA);
      expect(removed).toBe(true);
      expect(await store.getSubscription(ch, IDS.wsA)).toBeNull();
    });
  });
}

runBoardStoreSuite('MemoryBoardStore', () => ({ store: new MemoryBoardStore() }));
runBoardStoreSuite('ContextSpaceBoardStore', () => {
  const gw = new FakeFactoryGateway();
  gw.spaces.set('space_ws_a', { id: 'space_ws_a', name: 'Workstream A Space' });
  return { store: new ContextSpaceBoardStore(gw, 'swarm-boards'), gw };
});

describe('ContextSpaceBoardStore specifics', () => {
  it('stores ws:* boards in workstream spaceIdHint and ch:* boards in org swarm-boards space', async () => {
    const gw = new FakeFactoryGateway();
    gw.spaces.set('space_ws_a', { id: 'space_ws_a', name: 'Workstream A Space' });
    const store = new ContextSpaceBoardStore(gw, 'swarm-boards');

    await store.ensureChannel(workstreamChannelId(IDS.wsA), IDS.wsA, { spaceIdHint: 'space_ws_a' });
    await store.ensureChannel(topicChannelId('ops'), IDS.wsA);

    const wsDocs = await gw.listContextDocuments('space_ws_a');
    expect(wsDocs.some((d) => d.path.includes(`ws__${IDS.wsA}`))).toBe(true);

    const orgSpace = [...gw.spaces.values()].find((s) => s.name === 'swarm-boards');
    expect(orgSpace).toBeDefined();
    const orgDocs = await gw.listContextDocuments(orgSpace!.id);
    expect(orgDocs.some((d) => d.path.includes('ch__ops'))).toBe(true);
  });

  it('retries cleanly on 409 CAS version conflicts', async () => {
    const gw = new FakeFactoryGateway();
    const store = new ContextSpaceBoardStore(gw, 'swarm-boards');
    const ch = topicChannelId('cas-test');
    await store.ensureChannel(ch, IDS.wsA);

    gw.injectNextUpdateConflicts = 2;
    const msg = await store.appendMessage({
      channelId: ch,
      senderId: IDS.wsA,
      senderLabel: 'orchestrator:A',
      body: 'Survived CAS retry',
      expectReply: false,
    });
    expect(msg.seq).toBe(1);
    const readBack = await store.readMessages({ channelId: ch });
    expect(readBack).toHaveLength(1);
    expect(readBack[0]!.body).toBe('Survived CAS retry');
  });
});

describe('resolveEffectiveSubscribers', () => {
  it('applies wake > passive precedence across channel + thread subs and excludes sender', () => {
    const ch = workstreamChannelId(IDS.wsA);
    const subs = [
      { channelId: ch, threadId: '', sessionId: IDS.agentA1, delivery: 'passive' as const, cursorSeq: 0, updatedAt: 1 },
      { channelId: ch, threadId: 'root-1', sessionId: IDS.agentA1, delivery: 'wake' as const, cursorSeq: 0, updatedAt: 2 },
      { channelId: ch, threadId: '', sessionId: IDS.agentA2, delivery: 'passive' as const, cursorSeq: 0, updatedAt: 1 },
      { channelId: ch, threadId: 'root-1', sessionId: IDS.wsA, delivery: 'wake' as const, cursorSeq: 0, updatedAt: 2 },
      { channelId: ch, threadId: 'other-thread', sessionId: IDS.wsB, delivery: 'wake' as const, cursorSeq: 0, updatedAt: 2 },
    ];

    const effective = resolveEffectiveSubscribers(subs, 'root-1', IDS.wsA);
    expect(effective).toEqual([
      { sessionId: IDS.agentA1, delivery: 'wake' },
      { sessionId: IDS.agentA2, delivery: 'passive' },
    ]);
  });
});
