import { describe, expect, it } from 'vitest';

import { SwarmDiscoveryService } from './discovery.js';
import { IdentityResolver } from './identity.js';
import { planSearchQuery, SwarmSearchService } from './search.js';
import { buildStandardFixture, IDS } from './test-helpers.js';
import type { SwarmPolicyConfig } from './types.js';

const BASE_POLICY: SwarmPolicyConfig = {
  allowRunningSessions: false,
  allowPlainSessions: false,
  enableBoards: false,
};

describe('SwarmDiscoveryService', () => {
  it('Rule 0: Task discovers only its owner', async () => {
    const gw = buildStandardFixture();
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.taskOfA1 });
    expect(out.peers.map((p) => [p.sessionId, p.relationship, p.canMessage])).toEqual([
      [IDS.agentA1, 'owner', true],
    ]);
  });

  it('Rule 1: SpawnAgent discovers own orchestrator, non-archived sibling agents, and own tasks', async () => {
    const gw = buildStandardFixture();
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.agentA1 });
    const ids = out.peers.map((p) => p.sessionId);
    expect(ids).toEqual([IDS.wsA, IDS.agentA2, IDS.taskOfA1]);
    expect(ids).not.toContain(IDS.agentAArchived);
    expect(ids).not.toContain(IDS.wsB);
    expect(out.peers.every((p) => p.canMessage)).toBe(true);

    const withArchived = await svc.discover({ callerId: IDS.agentA1, includeArchived: true });
    const archivedPeer = withArchived.peers.find((p) => p.sessionId === IDS.agentAArchived);
    expect(archivedPeer?.canMessage).toBe(false);
  });

  it('Rule 2: Orchestrator discovers own agents, other workstream orchestrators (with preview), and running sessions when enabled', async () => {
    const gw = buildStandardFixture();
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), {
      ...BASE_POLICY,
      allowRunningSessions: true,
    });
    const out = await svc.discover({ callerId: IDS.wsA });
    const byId = new Map(out.peers.map((p) => [p.sessionId, p]));
    expect(byId.get(IDS.agentA1)?.relationship).toBe('own_agent');
    expect(byId.get(IDS.agentA1)?.artifacts).toHaveLength(1);
    expect(byId.get(IDS.wsB)?.relationship).toBe('other_orchestrator');
    expect(byId.get(IDS.wsB)?.preview).toBe('Migrating Stripe webhooks');
    expect(byId.get(IDS.plainRunning)?.relationship).toBe('running_session');
    expect(byId.get(IDS.plainRunning)?.canMessage).toBe(true);
    expect(byId.has(IDS.plainIdle)).toBe(false);

    const filtered = await svc.discover({ callerId: IDS.wsA, query: 'stripe' });
    expect(filtered.peers.map((p) => p.sessionId)).toEqual([IDS.wsB]);
  });
});

describe('SwarmSearchService (rewritten SessionSearch + anchored read_session)', () => {
  it('planSearchQuery handles multi-term, quoted phrases, and OR branches cleanly', () => {
    const p1 = planSearchQuery('"postgres lock" timeout');
    expect(p1.terms).toEqual(['postgres lock', 'timeout']);
    expect(p1.subQueries).toContain('postgres lock');
    expect(p1.subQueries).toContain('timeout');

    const p2 = planSearchQuery('oauth OR stripe');
    expect(p2.terms).toEqual(['oauth', 'stripe']);
    expect(p2.subQueries).toEqual(['oauth', 'stripe']);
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

    const res = await svc.searchSessions({
      callerId: IDS.wsA,
      query: 'oauth timeout',
    });
    expect(res.results[0]?.sessionId).toBe(IDS.agentA1);
    expect(res.results[0]?.matchedTerms).toEqual(['oauth', 'timeout']);
    expect(res.results[0]?.hits[0]?.messageId).toBe('m-a1-1');

    const prOnly = await svc.searchSessions({
      callerId: IDS.wsA,
      workstreamId: 'current',
      hasPr: true,
    });
    expect(prOnly.results.map((r) => r.sessionId)).toEqual([IDS.agentA1]);

    const gpt5Only = await svc.searchSessions({
      query: 'timeout',
      model: 'gpt-5',
    });
    expect(gpt5Only.results.map((r) => r.sessionId)).toEqual([IDS.agentA2]);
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
