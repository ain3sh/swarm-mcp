import type { FactoryGateway, RawChildSession, RawHomeWorkstream } from './factory-client.js';
import { classifyChildSession, classifySession, type IdentityResolver } from './identity.js';
import { authorize } from './policy.js';
import {
  workstreamChannelId,
  type ChannelId,
  type SessionArtifact,
  type SessionIdentity,
  type SessionKind,
  type SessionStatus,
  type SwarmPolicyConfig,
} from './types.js';

export type DiscoverScope = 'auto' | 'workstream' | 'workstreams' | 'running' | 'all';

export type PeerRelationship =
  | 'owner'
  | 'orchestrator'
  | 'sibling_agent'
  | 'own_agent'
  | 'own_task'
  | 'other_orchestrator'
  | 'running_session'
  | 'session';

export interface DiscoverInput {
  callerId: string;
  scope?: DiscoverScope;
  query?: string;
  status?: SessionStatus;
  includeArchived?: boolean;
  limit?: number;
}

export interface DiscoveredPeer {
  sessionId: string;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  workstreamId?: string;
  relationship: PeerRelationship;
  canMessage: boolean;
  archived: boolean;
  preview?: string;
  attention?: string;
  needsActionCount?: number;
  artifacts: SessionArtifact[];
  updatedAt: number;
}

export interface DiscoverOutput {
  caller: {
    sessionId: string;
    kind: SessionKind;
    title: string;
    workstreamId?: string;
    boardChannel?: ChannelId;
  };
  peers: DiscoveredPeer[];
  hint?: string;
}

const RELATIONSHIP_PRIORITY: Record<PeerRelationship, number> = {
  owner: 0,
  orchestrator: 0,
  own_agent: 1,
  sibling_agent: 1,
  own_task: 2,
  other_orchestrator: 3,
  running_session: 4,
  session: 5,
};

function matchesQuery(peer: DiscoveredPeer, query: string): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = [
    peer.sessionId,
    peer.title,
    peer.kind,
    peer.relationship,
    peer.workstreamId ?? '',
    peer.preview ?? '',
    peer.attention ?? '',
    ...peer.artifacts.flatMap((a) => [a.title ?? '', a.url, a.kind]),
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

function toPeer(
  identity: SessionIdentity,
  caller: SessionIdentity,
  relationship: PeerRelationship,
  policyConfig: SwarmPolicyConfig,
  extra?: { preview?: string; attention?: string; needsActionCount?: number }
): DiscoveredPeer {
  const decision = authorize(caller, 'post', { kind: 'dm', peer: identity }, policyConfig);
  return {
    sessionId: identity.sessionId,
    kind: identity.kind,
    title: identity.title,
    status: identity.status,
    ...(identity.workstreamId ? { workstreamId: identity.workstreamId } : {}),
    relationship,
    canMessage: decision.allowed,
    archived: identity.archived,
    ...(extra?.preview ? { preview: extra.preview } : {}),
    ...(extra?.attention ? { attention: extra.attention } : {}),
    ...(extra?.needsActionCount !== undefined ? { needsActionCount: extra.needsActionCount } : {}),
    artifacts: identity.artifacts,
    updatedAt: identity.updatedAt,
  };
}

export class SwarmDiscoveryService {
  constructor(
    private readonly gateway: FactoryGateway,
    private readonly identity: IdentityResolver,
    private readonly policyConfig: SwarmPolicyConfig
  ) {}

  private async listOwnChildren(
    parentId: string,
    includeArchived: boolean
  ): Promise<RawChildSession[]> {
    return this.gateway.listChildSessions(parentId, {
      includeArtifacts: true,
      includeAttention: true,
      includeArchived,
    });
  }

  private async collectOtherWorkstreams(
    caller: SessionIdentity,
    ownWorkstreamId: string | undefined,
    includeArchived: boolean
  ): Promise<DiscoveredPeer[]> {
    const [homeRes, wsRes] = await Promise.all([
      this.gateway.listHomeWorkstreams({ limit: 50 }).catch(() => ({
        workstreams: [] as RawHomeWorkstream[],
        hasMore: false,
      })),
      this.gateway.listWorkstreams({ limit: 50 }).catch(() => ({
        sessions: [],
        hasMore: false,
      })),
    ]);

    const homeById = new Map<string, RawHomeWorkstream>();
    for (const hw of homeRes.workstreams) {
      homeById.set(hw.sessionId, hw);
    }

    const seen = new Set<string>();
    const peers: DiscoveredPeer[] = [];

    for (const raw of wsRes.sessions) {
      const id = classifySession(raw);
      if (id.sessionId === caller.sessionId) continue;
      if (ownWorkstreamId && id.sessionId === ownWorkstreamId) continue;
      if (!includeArchived && id.archived) continue;
      seen.add(id.sessionId);
      const hw = homeById.get(id.sessionId);
      peers.push(
        toPeer(id, caller, 'other_orchestrator', this.policyConfig, {
          ...(hw?.preview ? { preview: hw.preview } : {}),
          ...(hw?.attention?.kind ? { attention: hw.attention.kind } : {}),
          ...(hw?.needsActionCount !== undefined ? { needsActionCount: hw.needsActionCount } : {}),
        })
      );
    }

    // Include any workstream returned by home endpoint that wasn't in the first page of listWorkstreams.
    for (const hw of homeRes.workstreams) {
      if (seen.has(hw.sessionId)) continue;
      if (hw.sessionId === caller.sessionId) continue;
      if (ownWorkstreamId && hw.sessionId === ownWorkstreamId) continue;
      const synthetic: SessionIdentity = {
        sessionId: hw.sessionId,
        kind: 'orchestrator',
        title: hw.title?.trim() || 'Untitled workstream',
        status: hw.status,
        workstreamId: hw.sessionId,
        archived: false,
        artifacts: [],
        messageCount: 0,
        createdAt: hw.createdAt,
        updatedAt: hw.updatedAt,
      };
      peers.push(
        toPeer(synthetic, caller, 'other_orchestrator', this.policyConfig, {
          ...(hw.preview ? { preview: hw.preview } : {}),
          ...(hw.attention?.kind ? { attention: hw.attention.kind } : {}),
          ...(hw.needsActionCount !== undefined ? { needsActionCount: hw.needsActionCount } : {}),
        })
      );
    }

    return peers;
  }

  private async collectRunningSessions(
    caller: SessionIdentity,
    alreadySeen: Set<string>,
    includeArchived: boolean
  ): Promise<DiscoveredPeer[]> {
    const res = await this.gateway.listSessions({
      limit: 50,
      excludeSubagents: true,
    });
    const peers: DiscoveredPeer[] = [];
    for (const raw of res.sessions) {
      if (raw.sessionId === caller.sessionId || alreadySeen.has(raw.sessionId)) continue;
      const id = classifySession(raw);
      if (!includeArchived && id.archived) continue;
      if (id.kind !== 'session' || id.status !== 'running') continue;
      peers.push(toPeer(id, caller, 'running_session', this.policyConfig));
    }
    return peers;
  }

  async discover(input: DiscoverInput): Promise<DiscoverOutput> {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const scope: DiscoverScope = input.scope ?? 'auto';
    const includeArchived = input.includeArchived ?? false;
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);

    const byId = new Map<string, DiscoveredPeer>();
    const addPeer = (peer: DiscoveredPeer) => {
      if (peer.sessionId === caller.sessionId) return;
      const existing = byId.get(peer.sessionId);
      if (
        !existing ||
        RELATIONSHIP_PRIORITY[peer.relationship] < RELATIONSHIP_PRIORITY[existing.relationship]
      ) {
        byId.set(peer.sessionId, peer);
      }
    };

    let hint: string | undefined;

    // Rule 0: Task subagent -> owner only.
    if (caller.kind === 'task') {
      if (caller.parentSessionId) {
        const owner = await this.identity.resolve(caller.parentSessionId);
        if (owner && (includeArchived || !owner.archived)) {
          addPeer(toPeer(owner, caller, 'owner', this.policyConfig));
        }
      }
      hint = 'Rule 0: Task subagents can only message their owner session.';
    }

    // Rule 1: SpawnAgent -> own orchestrator, sibling SpawnAgents in same workstream, and own Task children.
    if (caller.kind === 'agent') {
      const wsId = caller.workstreamId;
      if (wsId) {
        const [lead, siblings, ownTasks] = await Promise.all([
          this.identity.resolve(wsId),
          this.listOwnChildren(wsId, includeArchived),
          this.listOwnChildren(caller.sessionId, includeArchived).catch(() => []),
        ]);

        if (lead && (includeArchived || !lead.archived)) {
          addPeer(toPeer(lead, caller, 'orchestrator', this.policyConfig));
        }

        for (const child of siblings) {
          if (child.sessionId === caller.sessionId) continue;
          const id = classifyChildSession(child, wsId);
          if (id.kind !== 'agent') continue;
          if (!includeArchived && id.archived) continue;
          addPeer(
            toPeer(id, caller, 'sibling_agent', this.policyConfig, {
              ...(child.attention?.kind ? { attention: child.attention.kind } : {}),
            })
          );
        }

        for (const task of ownTasks) {
          const id = classifyChildSession(task, caller.sessionId);
          if (id.kind !== 'task') continue;
          if (!includeArchived && id.archived) continue;
          addPeer(toPeer(id, caller, 'own_task', this.policyConfig));
        }
      }
      hint = this.policyConfig.enableBoards && caller.workstreamId
        ? `Rule 1: Message your orchestrator, sibling agents, or post to ws:${caller.workstreamId}.`
        : 'Rule 1: Message your orchestrator or any non-archived sibling SpawnAgent in this workstream.';
    }

    // Rule 2: Orchestrator -> own agents, other workstream orchestrators, and optionally running sessions.
    if (caller.kind === 'orchestrator') {
      const ownWsId = caller.workstreamId ?? caller.sessionId;
      const wantOwn = scope === 'auto' || scope === 'workstream' || scope === 'all';
      const wantOtherWs = scope === 'auto' || scope === 'workstreams' || scope === 'all';
      const wantRunning =
        scope === 'running' ||
        scope === 'all' ||
        (scope === 'auto' && this.policyConfig.allowRunningSessions);

      const [ownChildren, otherWs] = await Promise.all([
        wantOwn ? this.listOwnChildren(ownWsId, includeArchived) : Promise.resolve([]),
        wantOtherWs
          ? this.collectOtherWorkstreams(caller, ownWsId, includeArchived)
          : Promise.resolve([]),
      ]);

      for (const child of ownChildren) {
        const id = classifyChildSession(child, ownWsId);
        if (!includeArchived && id.archived) continue;
        const rel: PeerRelationship = id.kind === 'agent' ? 'own_agent' : 'own_task';
        addPeer(
          toPeer(id, caller, rel, this.policyConfig, {
            ...(child.attention?.kind ? { attention: child.attention.kind } : {}),
          })
        );
      }

      for (const peer of otherWs) {
        addPeer(peer);
      }

      if (wantRunning) {
        const running = await this.collectRunningSessions(
          caller,
          new Set(byId.keys()),
          includeArchived
        );
        for (const peer of running) {
          addPeer(peer);
        }
      }

      hint = this.policyConfig.allowRunningSessions
        ? 'Rule 2: You can message your own agents, other workstream orchestrators, and running sessions.'
        : 'Rule 2: You can message your own agents and other workstream orchestrators.';
    }

    // Standalone plain session.
    if (caller.kind === 'session') {
      const ownTasks = await this.listOwnChildren(caller.sessionId, includeArchived).catch(() => []);
      for (const task of ownTasks) {
        const id = classifyChildSession(task, caller.sessionId);
        if (!includeArchived && id.archived) continue;
        addPeer(toPeer(id, caller, 'own_task', this.policyConfig));
      }
      if (this.policyConfig.allowPlainSessions && scope !== 'workstream') {
        const [otherWs, recent] = await Promise.all([
          this.collectOtherWorkstreams(caller, undefined, includeArchived),
          this.gateway.listSessions({ limit: 30, excludeSubagents: true }),
        ]);
        for (const ws of otherWs) addPeer(ws);
        for (const raw of recent.sessions) {
          if (raw.sessionId === caller.sessionId || byId.has(raw.sessionId)) continue;
          const id = classifySession(raw);
          if (!includeArchived && id.archived) continue;
          addPeer(toPeer(id, caller, 'session', this.policyConfig));
        }
      } else {
        hint =
          'Standalone sessions can message their own Task children (set SWARM_ALLOW_PLAIN_SESSIONS=1 to message other sessions).';
      }
    }

    let peers = [...byId.values()];
    if (input.status) {
      peers = peers.filter((p) => p.status === input.status);
    }
    if (input.query?.trim()) {
      peers = peers.filter((p) => matchesQuery(p, input.query!));
    }

    peers.sort((a, b) => {
      if (a.canMessage !== b.canMessage) return a.canMessage ? -1 : 1;
      const prioDiff = RELATIONSHIP_PRIORITY[a.relationship] - RELATIONSHIP_PRIORITY[b.relationship];
      if (prioDiff !== 0) return prioDiff;
      return b.updatedAt - a.updatedAt;
    });

    const boardChannel =
      this.policyConfig.enableBoards && caller.workstreamId
        ? workstreamChannelId(caller.workstreamId)
        : undefined;

    return {
      caller: {
        sessionId: caller.sessionId,
        kind: caller.kind,
        title: caller.title,
        ...(caller.workstreamId ? { workstreamId: caller.workstreamId } : {}),
        ...(boardChannel ? { boardChannel } : {}),
      },
      peers: peers.slice(0, limit),
      ...(hint ? { hint } : {}),
    };
  }
}
