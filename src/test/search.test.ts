import { describe, expect, it } from 'vitest';

import { IdentityResolver } from '../core/identity.js';
import { parseTimestamp, planSearchQuery, SwarmSearchService } from '../sessions/search.js';
import { addSharedSessions, buildStandardFixture, IDS } from './fixture.js';

describe('SwarmSearchService (query planner, faceted ranking & 503 resilience)', () => {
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

    const withArchived = await svc.searchSessions({ query: 'Archived' });
    expect(withArchived.results.map((r) => r.sessionId)).toContain(IDS.agentAArchived);
    const activeOnly = await svc.searchSessions({ query: 'Archived', includeArchived: false });
    expect(activeOnly.results.map((r) => r.sessionId)).not.toContain(IDS.agentAArchived);
    expect(activeOnly.results).toHaveLength(0);

    await expect(svc.searchSessions({ workstreamId: 'current' })).rejects.toThrow(
      /workstream_id="current" requires caller session identity/
    );
    await expect(svc.searchSessions({ callerId: IDS.plainRunning, workstreamId: 'current' })).rejects.toThrow(
      /workstream_id="current" requires the calling session to belong to a workstream/
    );
  });

  it('reports canMessage="unverified" with the hit title for a match the caller does not own', async () => {
    const gw = buildStandardFixture();
    addSharedSessions(gw);
    const updatedAt = Date.now() - 5_000;
    gw.searchSessions = async () => ({
      sessions: [
        {
          sessionId: IDS.sharedSlack,
          title: 'Slack: rollout plan',
          updatedAt,
          hits: [{ messageId: 'm-shared-1', snippet: 'rollout plan for the shared channel' }],
        },
      ],
    });

    const svc = new SwarmSearchService(gw, new IdentityResolver(gw));
    const res = await svc.searchSessions({ callerId: IDS.plainIdle, query: 'rollout' });
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({
      sessionId: IDS.sharedSlack,
      kind: 'session',
      title: 'Slack: rollout plan',
      canMessage: 'unverified',
    });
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
});
