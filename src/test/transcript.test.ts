import { describe, expect, it } from 'vitest';

import { IdentityResolver } from '../core/identity.js';
import { SwarmTranscriptService } from '../sessions/transcript.js';
import { buildStandardFixture, IDS } from './fixture.js';

describe('SwarmTranscriptService (anchored reading, order detection & cursor paging)', () => {
  it('anchors cleanly around aroundMessageId with before/after context and compact tool formatting', async () => {
    const gw = buildStandardFixture();
    for (let i = 0; i < 12; i++) {
      gw.addMessage(IDS.agentA1, {
        id: `msg-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content:
          i === 6
            ? [
                { type: 'text', text: 'Found the root cause: lock contention.' },
                { type: 'tool_use', name: 'Edit', input: { file: 'oauth.ts', secret: 'hidden' } },
              ]
            : [{ type: 'text', text: `Turn ${i}` }],
        createdAt: 1_700_000_000_000 + i * 1000,
      });
    }

    const svc = new SwarmTranscriptService(gw, new IdentityResolver(gw));
    const read = await svc.readSession({
      sessionId: `https://app.factory.ai/sessions/${IDS.agentA1}`,
      aroundMessageId: 'msg-6',
      before: 2,
      after: 2,
    });

    expect(read.session.kind).toBe('agent');
    expect(read.session.workstreamId).toBe(IDS.wsA);
    expect(read.session.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(read.messages.map((m) => m.id)).toEqual(['msg-4', 'msg-5', 'msg-6', 'msg-7', 'msg-8']);
    const anchor = read.messages.find((m) => m.id === 'msg-6');
    expect(anchor?.isAnchor).toBe(true);
    expect(anchor?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(anchor?.text).toContain('Found the root cause: lock contention.');
    expect(anchor?.text).toContain('[tool_use:Edit]');
    expect(anchor?.text).not.toContain('hidden');
  });

  it('walks accurately to true tail/head on >100-message sessions and supports gap-free cursor paging', async () => {
    const gw = buildStandardFixture();
    for (let i = 0; i < 120; i++) {
      gw.addMessage(IDS.agentA1, {
        id: `m-${i}`,
        seq: i,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `Message ${i}` }],
        createdAt: 1_700_000_000_000 + i * 1000,
      });
    }

    const svc = new SwarmTranscriptService(gw, new IdentityResolver(gw));

    // Ascending API: from="tail" walks to 110..119, not stopping at 40..49
    const tail = await svc.readSession({ sessionId: IDS.agentA1, from: 'tail', limit: 10 });
    expect(tail.messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${110 + i}`));
    expect(tail.hasMore).toBe(false);

    // Ascending API: from="head" + cursor paging has zero gaps
    const page1 = await svc.readSession({ sessionId: IDS.agentA1, from: 'head', limit: 10 });
    expect(page1.messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${i}`));
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe('10');

    const page2 = await svc.readSession({ sessionId: IDS.agentA1, cursor: page1.nextCursor!, limit: 10 });
    expect(page2.messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${10 + i}`));
    expect(page2.nextCursor).toBe('20');

    // Descending API: from="tail" returns 110..119 on page 1 with cursor, and from="head" walks to 0..9
    const origGetMessages = gw.getMessages.bind(gw);
    gw.getMessages = async (sessionId, params) => {
      const all = [...(gw.transcripts.get(sessionId) ?? [])].reverse();
      const offset = params?.cursor ? Number(params.cursor) : 0;
      const lim = params?.limit ?? 50;
      const slice = all.slice(offset, offset + lim);
      const next = offset + slice.length;
      return {
        messages: slice,
        ...(next < all.length ? { nextCursor: String(next) } : {}),
        hasMore: next < all.length,
      };
    };
    const descTail = await svc.readSession({ sessionId: IDS.agentA1, from: 'tail', limit: 10 });
    expect(descTail.messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${110 + i}`));
    expect(descTail.hasMore).toBe(true);
    expect(descTail.nextCursor).toBe('10');

    const descHead = await svc.readSession({ sessionId: IDS.agentA1, from: 'head', limit: 10 });
    expect(descHead.messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${i}`));
    expect(descHead.hasMore).toBe(false);
    gw.getMessages = origGetMessages;
  });
});
