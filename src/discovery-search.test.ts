import { describe, expect, it } from 'vitest';

import { SwarmDiscoveryService } from './discovery.js';
import { IdentityResolver } from './identity.js';
import { parseTimestamp, planSearchQuery, SwarmSearchService } from './search.js';
import { buildStandardFixture, IDS } from './test-helpers.js';
import type { SwarmPolicyConfig } from './types.js';

const BASE_POLICY: SwarmPolicyConfig = { enableBoards: false };

describe('SwarmDiscoveryService (unrestricted discovery + accurate canMessage)', () => {
  it('Plain regular session discovers all workstream orchestrators and running sessions with canMessage=true', async () => {
    const gw = buildStandardFixture();
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.plainIdle });
    const ids = out.peers.map((p) => p.sessionId);
    expect(ids).toContain(IDS.wsA);
    expect(ids).toContain(IDS.wsB);
    expect(ids).toContain(IDS.plainRunning);
    expect(out.peers.every((p) => p.canMessage)).toBe(true);

    const byQuery = await svc.discover({ callerId: IDS.plainIdle, query: 'stripe' });
    expect(byQuery.peers.map((p) => p.sessionId)).toEqual([IDS.wsB]);

    // Drill down into a specific workstream's tree (accepts Factory URL): orchestrator (canMessage=true) + foreign_agent children (canMessage=false)
    const tree = await svc.discover({
      callerId: IDS.plainIdle,
      workstreamId: `https://app.factory.ai/sessions/${IDS.wsA}`,
    });
    const treeById = new Map(tree.peers.map((p) => [p.sessionId, p]));
    expect(treeById.get(IDS.wsA)?.canMessage).toBe(true);
    expect(treeById.get(IDS.agentA1)?.canMessage).toBe(false);
    expect(treeById.get(IDS.agentA1)?.relationship).toBe('foreign_agent');
    expect(treeById.get(IDS.agentA2)?.canMessage).toBe(false);
    expect(treeById.get(IDS.agentA2)?.relationship).toBe('foreign_agent');
    expect(treeById.get(IDS.wsA)?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Explicit status="idle" under scope="auto" surfaces idle plain sessions instead of hiding them
    const idleOnly = await svc.discover({ callerId: IDS.plainRunning, status: 'idle' });
    expect(idleOnly.peers.map((p) => p.sessionId)).toContain(IDS.plainIdle);
  });

  it('Task subagent can discover workstreams and owner, with canMessage=false on every peer', async () => {
    const gw = buildStandardFixture();
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.taskOfA1 });
    expect(out.peers.map((p) => p.sessionId)).toContain(IDS.agentA1);
    expect(out.peers.map((p) => p.sessionId)).toContain(IDS.wsA);
    expect(out.peers.every((p) => p.canMessage === false)).toBe(true);
  });

  it('SpawnAgent discovers own orchestrator and non-archived siblings by default, and can discover other workstreams via query/scope with canMessage=false', async () => {
    const gw = buildStandardFixture();
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.agentA1 });
    expect(out.peers.map((p) => p.sessionId)).toEqual([IDS.wsA, IDS.agentA2]);
    expect(out.peers.every((p) => p.canMessage)).toBe(true);

    const cross = await svc.discover({ callerId: IDS.agentA1, query: 'billing' });
    expect(cross.peers.map((p) => [p.sessionId, p.canMessage])).toEqual([[IDS.wsB, false]]);

    const withArchived = await svc.discover({ callerId: IDS.agentA1, includeArchived: true });
    const archivedPeer = withArchived.peers.find((p) => p.sessionId === IDS.agentAArchived);
    expect(archivedPeer?.canMessage).toBe(false);
  });

  it('Orchestrator discovers own agents, other workstream orchestrators, and running sessions, capping bulky artifacts', async () => {
    const gw = buildStandardFixture();
    // Attach 25 artifacts to wsB to verify compact artifact capping
    gw.sessions.get(IDS.wsB)!.artifacts = Array.from({ length: 25 }, (_, i) => ({
      id: `art-${i}`,
      url: i === 20 ? 'https://github.com/org/repo/pull/999' : `https://example.com/${i}`,
      kind: i === 20 ? 'pull_request' : 'link',
    }));

    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.wsA });
    const byId = new Map(out.peers.map((p) => [p.sessionId, p]));
    expect(byId.get(IDS.agentA1)?.relationship).toBe('own_agent');
    expect(byId.get(IDS.wsB)?.relationship).toBe('workstream_orchestrator');
    expect(byId.get(IDS.wsB)?.preview).toBe('Migrating Stripe webhooks');
    expect(byId.get(IDS.wsB)?.artifactCount).toBe(25);
    expect(byId.get(IDS.wsB)?.artifacts).toHaveLength(8);
    // PR artifact is prioritized first
    expect(byId.get(IDS.wsB)?.artifacts[0]?.kind).toBe('pull_request');
    expect(byId.get(IDS.plainRunning)?.relationship).toBe('running_session');
    expect(byId.get(IDS.plainRunning)?.canMessage).toBe(true);
  });
});

describe('SwarmSearchService (rewritten SessionSearch + 503 resilience + anchored read_session)', () => {
  it('planSearchQuery handles multi-term, quoted phrases, and OR branches cleanly', () => {
    const p1 = planSearchQuery('"postgres lock" timeout');
    expect(p1.terms).toEqual(['postgres lock', 'timeout']);
    expect(p1.subQueries).toContain('postgres lock');
    expect(p1.subQueries).toContain('timeout');

    const p2 = planSearchQuery('oauth OR stripe');
    expect(p2.terms).toEqual(['oauth', 'stripe']);
    expect(p2.subQueries).toEqual(['oauth', 'stripe']);

    const fixedNow = 1_700_000_000_000;
    expect(parseTimestamp('30m', fixedNow)).toBe(fixedNow - 30 * 60_000);
    expect(parseTimestamp('24h', fixedNow)).toBe(fixedNow - 24 * 3_600_000);
    expect(parseTimestamp('7d', fixedNow)).toBe(fixedNow - 7 * 86_400_000);
    expect(parseTimestamp('2w', fixedNow)).toBe(fixedNow - 14 * 86_400_000);
  });

  it('ranks multi-term hits by coverage + title boost + workstream affinity and applies structured facets', async () => {
    const gw = buildStandardFixture();
    gw.addMessage(IDS.agentA1, {
      id: 'm-a1-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Fixed the oauth lock timeout in token store.' }],
    });
    gw.addMessage(IDS.agentA2, {
      id: 'm-a2-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Handled frontend timeout retry.' }],
    });
    gw.addMessage(IDS.agentB1, {
      id: 'm-b1-1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Stripe webhook timeout fixed.' }],
    });

    const svc = new SwarmSearchService(gw, new IdentityResolver(gw));

    const res = await svc.searchSessions({ callerId: IDS.wsA, query: 'oauth timeout' });
    expect(res.results[0]?.sessionId).toBe(IDS.agentA1);
    expect(res.results[0]?.matchedTerms).toEqual(['oauth', 'timeout']);
    expect(res.results[0]?.hits[0]?.messageId).toBe('m-a1-1');
    expect(res.results[0]?.canMessage).toBe(true);
    expect(res.results[0]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // Foreign SpawnAgent shows canMessage=false right in search results
    const foreignMatch = res.results.find((r) => r.sessionId === IDS.agentB1);
    expect(foreignMatch?.canMessage).toBe(false);

    const prOnly = await svc.searchSessions({
      callerId: IDS.wsA,
      workstreamId: 'current',
      hasPr: true,
    });
    expect(prOnly.results.map((r) => r.sessionId)).toEqual([IDS.agentA1]);

    const gpt5Only = await svc.searchSessions({ query: 'timeout', model: 'gpt-5' });
    expect(gpt5Only.results.map((r) => r.sessionId)).toEqual([IDS.agentA2]);
    expect(gpt5Only.results[0]?.canMessage).toBeUndefined();

    // Archived sessions are included by default in historical search, and excluded when includeArchived=false
    const withArchived = await svc.searchSessions({ query: 'Archived' });
    expect(withArchived.results.map((r) => r.sessionId)).toContain(IDS.agentAArchived);
    const activeOnly = await svc.searchSessions({ query: 'Archived', includeArchived: false });
    expect(activeOnly.results.map((r) => r.sessionId)).not.toContain(IDS.agentAArchived);
    expect(activeOnly.results).toHaveLength(0);

    // workstream_id="current" gives distinct, snake_case errors for missing caller vs standalone caller
    await expect(svc.searchSessions({ workstreamId: 'current' })).rejects.toThrow(
      /workstream_id="current" requires caller session identity/
    );
    await expect(svc.searchSessions({ callerId: IDS.plainRunning, workstreamId: 'current' })).rejects.toThrow(
      /workstream_id="current" requires the calling session to belong to a workstream/
    );
  });

  it('degrades gracefully when backend /api/v0/sessions/search returns 503 timeout, still returning fast title/workstream hits', async () => {
    const gw = buildStandardFixture();
    gw.searchSessions = async () => {
      const err = new Error('Factory API searchSessions failed (503): The search did not finish in its time.');
      (err as Error & { status: number }).status = 503;
      throw err;
    };

    const svc = new SwarmSearchService(gw, new IdentityResolver(gw));
    const res = await svc.searchSessions({ query: 'Billing Pipeline', kind: 'orchestrator' });
    expect(res.results.map((r) => r.sessionId)).toEqual([IDS.wsB]);
    expect(res.warnings?.length).toBeGreaterThan(0);
    expect(res.warnings?.[0]).toContain('503');
  });

  it('readSession anchors cleanly around aroundMessageId with before/after context and compact tool formatting', async () => {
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

    const svc = new SwarmSearchService(gw, new IdentityResolver(gw));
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

  it('readSession walks accurately to true tail/head on >100-message sessions and supports gap-free cursor paging', async () => {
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

    const svc = new SwarmSearchService(gw, new IdentityResolver(gw));

    // Ascending API: from="tail" must walk to 110..119, not stop at 40..49
    const tail = await svc.readSession({ sessionId: IDS.agentA1, from: 'tail', limit: 10 });
    expect(tail.messages.map((m) => m.id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${110 + i}`));
    expect(tail.hasMore).toBe(false);

    // Ascending API: from="head" + cursor paging must have zero gaps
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
