import { describe, expect, it } from 'vitest';

import { IdentityResolver } from '../core/identity.js';
import type { SwarmPolicyConfig } from '../core/types.js';
import { SwarmDiscoveryService } from '../sessions/discover.js';
import { addSharedSessions, buildStandardFixture, IDS } from './fixture.js';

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
    expect(byId.get(IDS.wsB)?.artifacts[0]?.kind).toBe('pull_request');
    expect(byId.get(IDS.plainRunning)?.relationship).toBe('running_session');
    expect(byId.get(IDS.plainRunning)?.canMessage).toBe(true);
  });

  it('reports canMessage="unverified" for workstreams shared with the caller and trusts getSession over listing pages', async () => {
    const gw = buildStandardFixture();
    addSharedSessions(gw);
    const svc = new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY);

    const out = await svc.discover({ callerId: IDS.plainIdle, scope: 'workstreams' });
    const shared = out.peers.find((p) => p.sessionId === IDS.sharedWs);
    expect(shared).toMatchObject({
      kind: 'orchestrator',
      title: 'Brain Homepage',
      preview: 'Shared homepage redesign',
      relationship: 'workstream_orchestrator',
      canMessage: 'unverified',
    });
    expect(out.peers.at(-1)?.sessionId).toBe(IDS.sharedWs);
    expect(out.hint).toContain('canMessage="unverified"');

    const tree = await svc.discover({ callerId: IDS.plainIdle, workstreamId: IDS.sharedWs });
    expect(tree.peers.map((p) => [p.sessionId, p.kind, p.canMessage])).toEqual([
      [IDS.sharedWs, 'orchestrator', 'unverified'],
      [IDS.sharedWsAgent, 'agent', false],
    ]);

    // A workstream of the caller's that only the home page lists is still verified.
    gw.listWorkstreams = async () => ({ sessions: [], hasMore: false });
    const paged = await new SwarmDiscoveryService(gw, new IdentityResolver(gw), BASE_POLICY).discover({
      callerId: IDS.plainIdle,
      scope: 'workstreams',
    });
    expect(paged.peers.find((p) => p.sessionId === IDS.wsB)?.canMessage).toBe(true);
  });
});
