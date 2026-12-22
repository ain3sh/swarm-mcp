import type {
  FactoryGateway,
  RawChildSession,
  RawSession,
  RawSessionTag,
} from './factory-client.js';
import type { SessionIdentity, SessionKind } from './types.js';

const MISSION_V2_TAG = 'mission-v2';

function findMissionTag(tags: RawSessionTag[] | undefined): Record<string, string> | undefined {
  if (!tags) return undefined;
  const tag = tags.find((t) => t.name === MISSION_V2_TAG);
  return tag?.metadata;
}

/**
 * Single source of truth for classifying a Factory session into swarm-mcp's role hierarchy:
 * - `orchestrator`: mission-v2 tag with kind === 'orchestrator'
 * - `agent`: mission-v2 tag with kind === 'agent' (a SpawnAgent inside a workstream)
 * - `task`: non-workstream child session with parent_session_id set (a Task subagent)
 * - `session`: standalone top-level session (or Personal Partner)
 */
export function classifySession(raw: RawSession): SessionIdentity {
  const tags = raw.tags ?? raw.sessionSettings?.tags;
  const missionMeta = findMissionTag(tags);
  const missionKind = missionMeta?.kind;
  const missionId = missionMeta?.missionId;
  const spaceId = missionMeta?.spaceId;

  let kind: SessionKind;
  let workstreamId: string | undefined;

  if (missionKind === 'orchestrator') {
    kind = 'orchestrator';
    workstreamId = missionId ?? raw.sessionId;
  } else if (missionKind === 'agent') {
    kind = 'agent';
    workstreamId = missionId;
  } else if (raw.parent_session_id) {
    kind = 'task';
  } else {
    kind = 'session';
  }

  const archivedAt =
    raw.archivedAt ??
    (typeof raw.sessionSettings?.archivedAt === 'number'
      ? raw.sessionSettings.archivedAt
      : undefined);
  const archived = Boolean(raw.archived || archivedAt !== undefined);

  return {
    sessionId: raw.sessionId,
    kind,
    title: raw.title?.trim() || 'Untitled session',
    status: raw.status,
    ...(workstreamId ? { workstreamId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(raw.parent_session_id ? { parentSessionId: raw.parent_session_id } : {}),
    archived,
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(raw.computerId ? { computerId: raw.computerId } : {}),
    ...(raw.sessionSettings?.model ? { model: raw.sessionSettings.model } : {}),
    artifacts: raw.artifacts ?? [],
    messageCount: raw.messageCount,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function classifyChildSession(
  raw: RawChildSession,
  parentWorkstreamId: string
): SessionIdentity {
  const missionMeta = findMissionTag(raw.tags);
  const missionKind = missionMeta?.kind;
  const kind: SessionKind =
    missionKind === 'agent'
      ? 'agent'
      : missionKind === 'orchestrator'
        ? 'orchestrator'
        : 'task';
  const workstreamId =
    kind === 'agent' || kind === 'orchestrator'
      ? (missionMeta?.missionId ?? parentWorkstreamId)
      : undefined;
  const archivedAt = typeof raw.archivedAt === 'number' ? raw.archivedAt : undefined;
  return {
    sessionId: raw.sessionId,
    kind,
    title: raw.title?.trim() || 'Untitled agent',
    status: raw.status,
    ...(workstreamId ? { workstreamId } : {}),
    ...(missionMeta?.spaceId ? { spaceId: missionMeta.spaceId } : {}),
    ...(kind === 'task' ? { parentSessionId: parentWorkstreamId } : {}),
    archived: archivedAt !== undefined || raw.computerDeleted === true,
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(raw.computerId ? { computerId: raw.computerId } : {}),
    artifacts: raw.artifacts ?? [],
    messageCount: 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_CACHE_TTL_MS = 10_000;

export class IdentityResolver {
  private readonly sessionCache = new Map<string, CacheEntry<SessionIdentity | null>>();
  private readonly ttlMs: number;

  constructor(
    private readonly gateway: FactoryGateway,
    options?: { ttlMs?: number }
  ) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  invalidate(sessionId: string): void {
    this.sessionCache.delete(sessionId);
  }

  async resolve(sessionId: string, opts?: { fresh?: boolean }): Promise<SessionIdentity | null> {
    const now = Date.now();
    if (!opts?.fresh) {
      const cached = this.sessionCache.get(sessionId);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
    }
    const raw = await this.gateway.getSession(sessionId);
    const identity = raw ? classifySession(raw) : null;
    this.sessionCache.set(sessionId, { value: identity, expiresAt: now + this.ttlMs });
    return identity;
  }

  async resolveRequired(sessionId: string, label: string): Promise<SessionIdentity> {
    const identity = await this.resolve(sessionId);
    if (!identity) {
      throw new Error(`${label} session "${sessionId}" was not found or is inaccessible.`);
    }
    return identity;
  }

  async resolveWorkstreamAgents(
    workstreamId: string,
    opts?: { includeArchived?: boolean }
  ): Promise<SessionIdentity[]> {
    const children = await this.gateway.listChildSessions(workstreamId, {
      includeArtifacts: true,
      includeAttention: true,
      includeArchived: opts?.includeArchived ?? false,
    });
    const out: SessionIdentity[] = [];
    const now = Date.now();
    for (const child of children) {
      const id = classifyChildSession(child, workstreamId);
      if (id.kind !== 'agent') continue;
      if (!opts?.includeArchived && id.archived) continue;
      // Preserve spaceId/model if a fuller getSession entry is already warm.
      const existing = this.sessionCache.get(id.sessionId);
      if (!existing || existing.expiresAt <= now) {
        this.sessionCache.set(id.sessionId, { value: id, expiresAt: now + this.ttlMs });
      }
      out.push(id);
    }
    return out;
  }

  /**
   * Matches Droid's ViewSession rule: a session is driven directly by a person
   * when its latest user message carries no mission/agent `sender` attribution.
   */
  async isDrivenDirectly(sessionId: string): Promise<boolean> {
    const page = await this.gateway.getMessages(sessionId, {
      role: 'user',
      limit: 1,
    });
    const latest = page.messages[0];
    if (!latest) return false;
    return latest.sender === undefined;
  }
}
