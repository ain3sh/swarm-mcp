import type { FactoryGateway, RawChildSession, RawHomeWorkstream } from '../core/gateway.js';
import { classifyChildSession, classifySession, type IdentityResolver } from '../core/identity.js';
import { messageReach } from '../core/policy.js';
import {
  compactArtifacts,
  formatIsoTimestamp,
  normalizeSessionId,
  workstreamChannelId,
  type ChannelId,
  type MessageReach,
  type SessionArtifact,
  type SessionIdentity,
  type SessionKind,
  type SessionStatus,
  type SwarmPolicyConfig,
} from '../core/types.js';

export type DiscoverScope = 'auto' | 'workstream' | 'workstreams' | 'all';

export type PeerRelationship =
  | 'owner'
  | 'orchestrator'
  | 'sibling_agent'
  | 'own_agent'
  | 'workstream_orchestrator'
  | 'foreign_agent'
  | 'running_session'
  | 'session';

export interface DiscoverInput {
  callerId: string;
  scope?: DiscoverScope;
  /** Inspect a specific workstream's orchestrator and non-archived SpawnAgent children. */
  workstreamId?: string;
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
  canMessage: MessageReach;
  archived: boolean;
  preview?: string;
  attention?: string;
  needsActionCount?: number;
  artifacts: SessionArtifact[];
  artifactCount: number;
  updatedAt: string;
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
  workstream_orchestrator: 2,
  foreign_agent: 3,
  running_session: 4,
  session: 5,
};

function reachRank(reach: MessageReach): number {
  return reach === true ? 0 : reach === 'unverified' ? 1 : 2;
}

function matchesQuery(peer: DiscoveredPeer, fullArtifacts: readonly SessionArtifact[], query: string): boolean {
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
    ...fullArtifacts.flatMap((a) => [a.title ?? '', a.url, a.kind]),
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

interface InternalPeer {
  peer: DiscoveredPeer;
  fullArtifacts: SessionArtifact[];
  updatedAtMs: number;
}

function toPeer(
  identity: SessionIdentity,
  caller: SessionIdentity,
  relationship: PeerRelationship,
  policyConfig: SwarmPolicyConfig,
  extra?: { preview?: string; attention?: string; needsActionCount?: number }
): InternalPeer {
  const { artifacts, artifactCount } = compactArtifacts(identity.artifacts, 8);
  return {
    peer: {
      sessionId: identity.sessionId,
      kind: identity.kind,
      title: identity.title,
      status: identity.status,
      ...(identity.workstreamId ? { workstreamId: identity.workstreamId } : {}),
      relationship,
      canMessage: messageReach(caller, identity, policyConfig),
      archived: identity.archived,
      ...(extra?.preview ? { preview: extra.preview } : {}),
      ...(extra?.attention ? { attention: extra.attention } : {}),
      ...(extra?.needsActionCount !== undefined ? { needsActionCount: extra.needsActionCount } : {}),
      artifacts,
      artifactCount,
      updatedAt: formatIsoTimestamp(identity.updatedAt),
    },
    fullArtifacts: identity.artifacts,
    updatedAtMs: identity.updatedAt,
  };
}

export class SwarmDiscoveryService {
  constructor(
    private readonly gateway: FactoryGateway,
    private readonly identity: IdentityResolver,
    private readonly policyConfig: SwarmPolicyConfig
  ) {}

  private async listChildren(
    parentId: string,
    includeArchived: boolean
  ): Promise<RawChildSession[]> {
    return this.gateway.listChildSessions(parentId, {
      includeArtifacts: true,
      includeAttention: true,
      includeArchived,
    });
  }

  private async collectWorkstreams(
    caller: SessionIdentity,
    excludeWorkstreamId: string | undefined,
    includeArchived: boolean
  ): Promise<InternalPeer[]> {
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
    const peers: InternalPeer[] = [];

    for (const raw of wsRes.sessions) {
      const id = classifySession(raw);
      if (id.sessionId === caller.sessionId) continue;
      if (excludeWorkstreamId && id.sessionId === excludeWorkstreamId) continue;
      if (!includeArchived && id.archived) continue;
      seen.add(id.sessionId);
      const hw = homeById.get(id.sessionId);
      peers.push(
        toPeer(id, caller, 'workstream_orchestrator', this.policyConfig, {
          ...(hw?.preview ? { preview: hw.preview } : {}),
          ...(hw?.attention?.kind ? { attention: hw.attention.kind } : {}),
          ...(hw?.needsActionCount !== undefined ? { needsActionCount: hw.needsActionCount } : {}),
        })
      );
    }

    // Home also lists workstreams shared with the caller, which listWorkstreams omits; only
    // getSession can tell a shared one (403) from an owned one past listWorkstreams' page.
    const homeOnly = homeRes.workstreams.filter(
      (hw) =>
        !seen.has(hw.sessionId) &&
        hw.sessionId !== caller.sessionId &&
        hw.sessionId !== excludeWorkstreamId
    );
    const resolved = await Promise.all(
      homeOnly.map((hw) =>
        this.identity.resolveWorkstream(hw.sessionId, {
          title: hw.title?.trim() || 'Untitled workstream',
          status: hw.status,
          createdAt: hw.createdAt,
          updatedAt: hw.updatedAt,
        })
      )
    );
    homeOnly.forEach((hw, i) => {
      const identity = resolved[i];
      if (!identity || (!includeArchived && identity.archived)) return;
      peers.push(
        toPeer(identity, caller, 'workstream_orchestrator', this.policyConfig, {
          ...(hw.preview ? { preview: hw.preview } : {}),
          ...(hw.attention?.kind ? { attention: hw.attention.kind } : {}),
          ...(hw.needsActionCount !== undefined ? { needsActionCount: hw.needsActionCount } : {}),
        })
      );
    });

    return peers;
  }

  private async collectPlainSessions(
    caller: SessionIdentity,
    alreadySeen: Set<string>,
    opts: { runningOnly: boolean; includeArchived: boolean }
  ): Promise<InternalPeer[]> {
    const res = await this.gateway.listSessions({
      limit: 50,
      excludeSubagents: true,
    });
    const peers: InternalPeer[] = [];
    for (const raw of res.sessions) {
      if (raw.sessionId === caller.sessionId || alreadySeen.has(raw.sessionId)) continue;
      const id = classifySession(raw);
      if (!opts.includeArchived && id.archived) continue;
      if (id.kind !== 'session') continue;
      if (opts.runningOnly && id.status !== 'running') continue;
      const rel: PeerRelationship = id.status === 'running' ? 'running_session' : 'session';
      peers.push(toPeer(id, caller, rel, this.policyConfig));
    }
    return peers;
  }

  /**
   * Discovery is unrestricted for all callers (including plain sessions, SpawnAgents,
   * and Task subagents). Each returned peer carries `canMessage` reflecting the
   * caller's exact messaging policy.
   */
  async discover(input: DiscoverInput): Promise<DiscoverOutput> {
    const caller = await this.identity.resolveCaller(input.callerId);
    const scope: DiscoverScope = input.scope ?? 'auto';
    const includeArchived = input.includeArchived ?? false;
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);

    const byId = new Map<string, InternalPeer>();
    const addPeer = (entry: InternalPeer) => {
      if (entry.peer.sessionId === caller.sessionId) return;
      const existing = byId.get(entry.peer.sessionId);
      if (
        !existing ||
        RELATIONSHIP_PRIORITY[entry.peer.relationship] <
          RELATIONSHIP_PRIORITY[existing.peer.relationship]
      ) {
        byId.set(entry.peer.sessionId, entry);
      }
    };

    const callerWsId =
      caller.kind === 'orchestrator' ? (caller.workstreamId ?? caller.sessionId) : caller.workstreamId;

    // Targeted workstream drill-down (`discover({ workstreamId })`): show orchestrator + all children.
    if (input.workstreamId?.trim()) {
      const targetWsId = normalizeSessionId(input.workstreamId);
      const [lead, children] = await Promise.all([
        this.identity.resolveWorkstream(targetWsId),
        this.listChildren(targetWsId, includeArchived),
      ]);
      if (lead && (includeArchived || !lead.archived)) {
        const rel: PeerRelationship =
          callerWsId === targetWsId ? 'orchestrator' : 'workstream_orchestrator';
        addPeer(toPeer(lead, caller, rel, this.policyConfig));
      }
      for (const child of children) {
        if (child.sessionId === caller.sessionId) continue;
        const id = classifyChildSession(child, targetWsId, lead?.verified ?? false);
        if (id.kind !== 'agent') continue;
        if (!includeArchived && id.archived) continue;
        const rel: PeerRelationship =
          caller.kind === 'orchestrator' && callerWsId === targetWsId
            ? 'own_agent'
            : caller.kind === 'agent' && callerWsId === targetWsId
              ? 'sibling_agent'
              : 'foreign_agent';
        addPeer(
          toPeer(id, caller, rel, this.policyConfig, {
            ...(child.attention?.kind ? { attention: child.attention.kind } : {}),
          })
        );
      }
    } else {
    // 1. Own lineage / workstream peers when relevant to scope.
    const wantOwn = scope === 'auto' || scope === 'workstream' || scope === 'all';
    if (wantOwn) {
      if (caller.kind === 'task' && caller.parentSessionId) {
        const owner = await this.identity.resolve(caller.parentSessionId);
        if (owner && (includeArchived || !owner.archived)) {
          addPeer(toPeer(owner, caller, 'owner', this.policyConfig));
        }
      } else if (caller.kind === 'agent' && callerWsId) {
        const [lead, siblings] = await Promise.all([
          this.identity.resolve(callerWsId),
          this.listChildren(callerWsId, includeArchived),
        ]);
        if (lead && (includeArchived || !lead.archived)) {
          addPeer(toPeer(lead, caller, 'orchestrator', this.policyConfig));
        }
        for (const child of siblings) {
          if (child.sessionId === caller.sessionId) continue;
          const id = classifyChildSession(child, callerWsId, caller.verified);
          if (id.kind !== 'agent') continue;
          if (!includeArchived && id.archived) continue;
          addPeer(
            toPeer(id, caller, 'sibling_agent', this.policyConfig, {
              ...(child.attention?.kind ? { attention: child.attention.kind } : {}),
            })
          );
        }
      } else if (caller.kind === 'orchestrator' && callerWsId) {
        const ownChildren = await this.listChildren(callerWsId, includeArchived);
        for (const child of ownChildren) {
          const id = classifyChildSession(child, callerWsId, caller.verified);
          if (id.kind !== 'agent') continue;
          if (!includeArchived && id.archived) continue;
          addPeer(
            toPeer(id, caller, 'own_agent', this.policyConfig, {
              ...(child.attention?.kind ? { attention: child.attention.kind } : {}),
            })
          );
        }
      }
    }

    // 2. Workstream orchestrators (unrestricted discovery: included in 'auto' for orchestrators,
    //    plain sessions, and tasks, and whenever query/scope explicitly asks for workstreams/all).
    const wantWorkstreams =
      scope === 'workstreams' ||
      scope === 'all' ||
      (scope === 'auto' && caller.kind !== 'agent') ||
      (scope === 'auto' && Boolean(input.query?.trim()));

    const wantPlain =
      scope === 'all' ||
      (scope === 'auto' && (caller.kind === 'orchestrator' || caller.kind === 'session'));

    const runningOnly = scope === 'auto' && !input.query?.trim() && !input.status;
    const [workstreams, plains] = await Promise.all([
      wantWorkstreams
        ? this.collectWorkstreams(caller, callerWsId, includeArchived)
        : Promise.resolve([]),
      wantPlain
        ? this.collectPlainSessions(caller, new Set(byId.keys()), {
            runningOnly,
            includeArchived,
          })
        : Promise.resolve([]),
    ]);
    for (const ws of workstreams) addPeer(ws);
    for (const p of plains) addPeer(p);
    }

    let entries = [...byId.values()];
    if (input.status) {
      entries = entries.filter((e) => e.peer.status === input.status);
    }
    if (input.query?.trim()) {
      entries = entries.filter((e) => matchesQuery(e.peer, e.fullArtifacts, input.query!));
    }

    entries.sort((a, b) => {
      const reachDiff = reachRank(a.peer.canMessage) - reachRank(b.peer.canMessage);
      if (reachDiff !== 0) return reachDiff;
      const prioDiff =
        RELATIONSHIP_PRIORITY[a.peer.relationship] - RELATIONSHIP_PRIORITY[b.peer.relationship];
      if (prioDiff !== 0) return prioDiff;
      return b.updatedAtMs - a.updatedAtMs;
    });

    const boardChannel =
      this.policyConfig.enableBoards && callerWsId ? workstreamChannelId(callerWsId) : undefined;

    const peers = entries.slice(0, limit).map((e) => e.peer);
    const roleHint =
      caller.kind === 'task'
        ? 'Discovery is open, but Task subagents cannot send messages.'
        : caller.kind === 'agent'
          ? boardChannel
            ? `SpawnAgent messaging is scoped to your workstream (orchestrator, non-archived siblings, or ${boardChannel}).`
            : 'SpawnAgent messaging is scoped to your workstream (orchestrator and non-archived sibling SpawnAgents).'
          : caller.kind === 'orchestrator'
            ? 'You can message your own SpawnAgents, any workstream orchestrator, and any standalone session.'
            : 'You can message any workstream orchestrator and any standalone session (not SpawnAgent children directly).';
    const hint = peers.some((p) => p.canMessage === 'unverified')
      ? `${roleHint} canMessage="unverified" marks sessions you do not own: send_message posts anyway and returns Factory's verdict.`
      : roleHint;

    return {
      caller: {
        sessionId: caller.sessionId,
        kind: caller.kind,
        title: caller.title,
        ...(callerWsId ? { workstreamId: callerWsId } : {}),
        ...(boardChannel ? { boardChannel } : {}),
      },
      peers,
      hint,
    };
  }
}
