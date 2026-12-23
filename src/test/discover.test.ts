import { describe, expect, it, vi } from 'vitest';

import { IdentityResolver } from '../core/identity.js';
import type { SwarmPolicyConfig } from '../core/types.js';
import { SwarmDiscoveryService } from '../sessions/discover.js';
import { buildStandardFixture, IDS } from './fixture.js';

const BASE_POLICY: SwarmPolicyConfig = { enableBoards: false };

describe('SwarmDiscoveryService (unrestricted discovery + accurate canMessage)', () => {
  it('distinguishes shared and owned Home rows even when the owned page is incomplete', async () => {
    const gw = buildStandardFixture();
    const home = gw.homeWorkstreams.get(IDS.wsB)!;
    gw.sessions.delete(IDS.wsB);
    gw.homeWorkstreams.set(IDS.wsB, { ...home, access: 'member' });
    vi.spyOn(gw, 'listWorkstreams').mockResolvedValue({ sessions: [], hasMore: true });
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);

    const result = await svc.discover({ callerId: IDS.plainIdle, scope: 'workstreams' });
    expect(result.peers).toMatchObject([
      { sessionId: IDS.wsA, access: 'owner', canMessage: true },
      { sessionId: IDS.wsB, access: 'member', canMessage: false, preview: home.preview },
    ]);
    const filtered = await svc.discover({ callerId: IDS.plainIdle, query: 'stripe' });
    expect(filtered.peers).toMatchObject([{ sessionId: IDS.wsB, canMessage: false }]);
  });

  it('does not resurrect an archived workstream from its Home preview', async () => {
    const gw = buildStandardFixture();
    gw.sessions.get(IDS.wsB)!.archived = true;
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.wsA, scope: 'workstreams' });
    expect(out.peers).toEqual([]);
  });

  it('Plain regular session discovers owned workstream orchestrators and running sessions with canMessage=true', async () => {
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
    expect(treeById.get(IDS.wsA)).toMatchObject({ access: 'owner', canMessage: true });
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
    gw.sessions.get(IDS.wsB)!.artifacts = Array.from({ length: 25 }, (_, i) => ({
      id: `art-${i}`,
      url: i === 20 ? 'https://github.com/org/repo/pull/999' : `https://example.com/${i}`,
      kind: i === 20 ? 'pull_request' : 'link',
    }));

    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);
    const out = await svc.discover({ callerId: IDS.wsA });
    const byId = new Map(out.peers.map((p) => [p.sessionId, p]));
    expect(byId.get(IDS.agentA1)?.relationship).toBe('own_agent');
    expect(byId.get(IDS.wsB)).toMatchObject({ relationship: 'workstream_orchestrator', access: 'owner' });
    expect(byId.get(IDS.wsB)?.preview).toBe('Migrating Stripe webhooks');
    expect(byId.get(IDS.wsB)?.artifactCount).toBe(25);
    expect(byId.get(IDS.wsB)?.artifacts).toHaveLength(8);
    expect(byId.get(IDS.wsB)?.artifacts[0]?.kind).toBe('pull_request');
    expect(byId.get(IDS.plainRunning)?.relationship).toBe('running_session');
    expect(byId.get(IDS.plainRunning)?.canMessage).toBe(true);
  });
});
