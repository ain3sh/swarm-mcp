import { randomUUID } from 'node:crypto';

import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { workstreamChannelId } from '../core/types.js';
import { ContextSpaceBoardStore } from '../messaging/board-store.js';
import { FakeFactoryGateway, IDS } from './fixture.js';

const board = { channelId: workstreamChannelId(IDS.wsA), spaceId: 'space_ws_a' };
const post = (senderId: string, body: string) => ({
  ...board, senderId, senderLabel: 'agent', body, kind: 'finding' as const, expectReply: false,
});

describe('board replay', () => {
  afterEach(() => vi.useRealTimers());

  it('isolates twelve publishers and subscribers without a single conflicting write', async () => {
    const gw = new FakeFactoryGateway();
    const ids = Array.from({ length: 12 }, () => randomUUID());
    const creates = vi.spyOn(gw, 'createContextDocument');
    const updates = vi.spyOn(gw, 'updateContextDocument');
    await Promise.all(ids.map(async sessionId => {
      const store = new ContextSpaceBoardStore(gw, randomUUID);
      await store.upsertSubscription({ ...board, sessionId }, { delivery: 'passive' });
      await store.appendMessage(post(sessionId, 'first'));
      await store.appendMessage(post(sessionId, 'second'));
    }));
    const store = new ContextSpaceBoardStore(gw, randomUUID);
    const pages = await Promise.all(ids.map(sessionId => store.readMessages({ ...board, sessionId })));
    for (const page of pages) {
      expect(page.messages).toHaveLength(24);
      expect(page).toEqual(pages[0]);
    }
    expect(creates).toHaveBeenCalledTimes(24);
    expect(updates).toHaveBeenCalledTimes(24);
    expect(await store.listSubscribers(board)).toHaveLength(12);
  });

  it('replays every post once through restarts, time ties, clock skew and changing page sizes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        writer: fc.constantFrom(IDS.agentA1, IDS.agentA2, IDS.wsA),
        clock: fc.integer({ min: 1, max: 3 }),
        limit: fc.integer({ min: 0, max: 3 }),
      }), { minLength: 1, maxLength: 30 }),
      async history => {
        const gw = new FakeFactoryGateway();
        const sessionId = IDS.agentA2;
        const open = () => new ContextSpaceBoardStore(gw, randomUUID);
        const sub = await open().upsertSubscription({ ...board, sessionId }, { delivery: 'passive' });
        expect(await open().listSubscribers(board)).toEqual([sub]);
        const sent: string[] = [], read: string[] = [];
        const pull = async (limit: number) => {
          const page = await open().readMessages({ ...board, sessionId, limit });
          read.push(...page.messages.map(m => m.id));
          expect(read).toHaveLength(Math.min(sent.length, read.length - page.messages.length + limit));
          expect(new Set(read).size).toBe(read.length);
        };
        for (const { writer, clock, limit } of history) {
          vi.setSystemTime(clock);
          const message = await open().appendMessage(post(writer, String(sent.length)));
          sent.push(message.id);
          if (limit) await pull(limit);
        }
        for (let i = 0; i <= history.length; i += 3) await pull(3);
        expect(read.sort()).toEqual(sent.sort());
      }
    ));
  });

  it('serializes concurrent same-writer appends and same-reader page claims across clients', async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), async scheduler => {
      const gw = new FakeFactoryGateway();
      gw.getContextDocumentByPath = scheduler.scheduleFunction(gw.getContextDocumentByPath.bind(gw));
      gw.createContextDocument = scheduler.scheduleFunction(gw.createContextDocument.bind(gw));
      gw.updateContextDocument = scheduler.scheduleFunction(gw.updateContextDocument.bind(gw));
      gw.listContextDocuments = scheduler.scheduleFunction(gw.listContextDocuments.bind(gw));
      const clients = [new ContextSpaceBoardStore(gw, randomUUID), new ContextSpaceBoardStore(gw, randomUUID)];
      const sessionId = IDS.agentA2;
      await scheduler.waitFor(clients[0]!.upsertSubscription({ ...board, sessionId }, { delivery: 'wake' }));
      const sent = await scheduler.waitFor(Promise.all(
        clients.map((client, i) => client.appendMessage(post(IDS.wsA, String(i))))
      ));
      const read = await scheduler.waitFor(Promise.all(
        clients.map(client => client.readMessages({ ...board, sessionId, limit: 1 }))
      ));
      expect(read.flatMap(p => p.messages.map(m => m.id)).sort()).toEqual(sent.map(m => m.id).sort());
      const next = await scheduler.waitFor(clients[0]!.readMessages({ ...board, sessionId }));
      expect(next.messages).toEqual([]);
    }), { numRuns: 50 });
  });
});
