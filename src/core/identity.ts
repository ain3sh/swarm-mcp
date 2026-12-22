import type {
  FactoryGateway,
  RawChildSession,
  RawSession,
  RawSessionTag,
} from './gateway.js';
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
 *
 * Factory returned the session's own metadata, so its role is known: the result is always `verified`.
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
    verified: true,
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

/** A child's role comes from its own tags, but whether those were readable is its workstream's `verified`. */
export function classifyChildSession(
  raw: RawChildSession,
  parentWorkstreamId: string,
  verified: boolean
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
    verified,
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

/**
 * Identity for a session the caller does not own: only what a listing revealed about it
 * (`known`) is filled in, and every post or read is left for Factory to admit or refuse.
 */
export function unverifiedIdentity(
  sessionId: string,
  known?: Partial<
    Pick<SessionIdentity, 'kind' | 'title' | 'status' | 'workstreamId' | 'createdAt' | 'updatedAt'>
  >
): SessionIdentity {
  return {
    kind: 'session',
    title: 'Untitled session',
    status: 'idle',
    archived: false,
    artifacts: [],
    messageCount: 0,
    createdAt: 0,
    updatedAt: 0,
    ...known,
    sessionId,
    verified: false,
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

  /** `null` only when the session does not exist; a session whose metadata Factory withholds (403) resolves unverified. */
  async resolve(sessionId: string, opts?: { fresh?: boolean }): Promise<SessionIdentity | null> {
    const now = Date.now();
    if (!opts?.fresh) {
      const cached = this.sessionCache.get(sessionId);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
    }
    const raw = await this.gateway.getSession(sessionId);
    const identity =
      raw === null ? null : raw === 'forbidden' ? unverifiedIdentity(sessionId) : classifySession(raw);
    this.sessionCache.set(sessionId, { value: identity, expiresAt: now + this.ttlMs });
    return identity;
  }

  /**
   * Resolves a session already known to lead a workstream, so an unverified one keeps its
   * `orchestrator` role and whatever a listing revealed (`known`).
   */
  async resolveWorkstream(
    workstreamId: string,
    known?: Partial<Pick<SessionIdentity, 'title' | 'status' | 'createdAt' | 'updatedAt'>>
  ): Promise<SessionIdentity | null> {
    const identity = await this.resolve(workstreamId);
    if (!identity || identity.verified) return identity;
    return unverifiedIdentity(workstreamId, { ...known, kind: 'orchestrator', workstreamId });
  }

  async resolveRequired(sessionId: string, label: string): Promise<SessionIdentity> {
    const identity = await this.resolve(sessionId);
    if (!identity) {
      throw new Error(`${label} session "${sessionId}" was not found.`);
    }
    return identity;
  }

  /** The caller's role gates every policy decision, so a caller whose role is unreadable is refused. */
  async resolveCaller(sessionId: string): Promise<SessionIdentity> {
    const caller = await this.resolveRequired(sessionId, 'Caller');
    if (!caller.verified) {
      throw new Error(
        `Caller session "${sessionId}" is not readable with this FACTORY_API_KEY, so its swarm role cannot be checked.`
      );
    }
    return caller;
  }
}
