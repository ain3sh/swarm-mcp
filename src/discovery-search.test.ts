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

    // Drill down into a specific workstream's tree: orchestrator (canMessage=true) + SpawnAgents (canMessage=false for plain session)
    const tree = await svc.discover({ callerId: IDS.plainIdle, workstreamId: IDS.wsA });
    const treeMap = new Map(tree.peers.map((p) => [p.sessionId, p.canMessage]));
    expect(treeMap.get(IDS.wsA)).toBe(true);
    expect(treeMap.get(IDS.agentA1)).toBe(false);
    expect(treeMap.get(IDS.agentA2)).toBe(false);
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

    const prOnly = await svc.searchSessions({
      callerId: IDS.wsA,
      workstreamId: 'current',
      hasPr: true,
    });
    expect(prOnly.results.map((r) => r.sessionId)).toEqual([IDS.agentA1]);

    const gpt5Only = await svc.searchSessions({ query: 'timeout', model: 'gpt-5' });
    expect(gpt5Only.results.map((r) => r.sessionId)).toEqual([IDS.agentA2]);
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
      sessionId: IDS.agentA1,
      aroundMessageId: 'msg-6',
      before: 2,
      after: 2,
    });

    expect(read.session.kind).toBe('agent');
    expect(read.session.workstreamId).toBe(IDS.wsA);
    expect(read.messages.map((m) => m.id)).toEqual(['msg-4', 'msg-5', 'msg-6', 'msg-7', 'msg-8']);
    const anchor = read.messages.find((m) => m.id === 'msg-6');
    expect(anchor?.isAnchor).toBe(true);
    expect(anchor?.text).toContain('Found the root cause: lock contention.');
    expect(anchor?.text).toContain('[tool_use:Edit]');
    expect(anchor?.text).not.toContain('hidden');
  });
});
