export type SessionKind = 'task' | 'agent' | 'orchestrator' | 'session';
export type SessionStatus = 'idle' | 'pending' | 'running';
export const WORKSTREAM_ACCESS = ['owner', 'member'] as const;
export type WorkstreamAccess = (typeof WORKSTREAM_ACCESS)[number];

export interface SessionArtifact {
  id: string;
  url: string;
  title?: string;
  kind: string;
  provider?: string;
}

export interface SessionIdentity {
  sessionId: string;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  /** Workstream orchestrator session ID (self for orchestrator, lead for SpawnAgent). */
  workstreamId?: string;
  /** Account access to this orchestrator, independent of the caller's session role. */
  access?: WorkstreamAccess;
  /** Factory Shared File Space ID attached to a workstream, if present. */
  spaceId?: string;
  /** Immediate parent session ID for a Task subagent. */
  parentSessionId?: string;
  archived: boolean;
  archivedAt?: number;
  computerId?: string;
  model?: string;
  artifacts: SessionArtifact[];
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Canonical board channel address grammar:
 * - `ws:<workstreamId>` (workstream-scoped message board / blackboard)
 * - `ch:<slug>` (named topic / pub-sub channel)
 */
export type ChannelId = `ws:${string}` | `ch:${string}`;

export type ParsedChannel =
  | { kind: 'ws'; id: `ws:${string}`; workstreamId: string }
  | { kind: 'ch'; id: `ch:${string}`; slug: string };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_URL_RE = /\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;
const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Extracts a bare session UUID from either a UUID string or a Factory session URL
 * (e.g. https://app.factory.ai/sessions/<uuid>). Returns the trimmed input unchanged otherwise.
 */
export function normalizeSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (UUID_RE.test(trimmed)) return trimmed;
  const match = SESSION_URL_RE.exec(trimmed);
  return match ? match[1]! : trimmed;
}

export function formatIsoTimestamp(ms: number): string {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : new Date(0).toISOString();
}

export function workstreamChannelId(workstreamId: string): `ws:${string}` {
  return `ws:${workstreamId.toLowerCase()}`;
}

export function topicChannelId(slug: string): `ch:${string}` {
  const normalized = slug.trim().toLowerCase();
  if (!TOPIC_SLUG_RE.test(normalized)) {
    throw new Error(
      `Invalid topic channel name "${slug}": use 1-64 lowercase letters, digits, '.', '_' or '-'.`
    );
  }
  return `ch:${normalized}`;
}

export function parseChannelId(raw: string): ParsedChannel | null {
  if (raw.startsWith('ws:')) {
    const wsId = raw.slice(3).toLowerCase();
    if (!UUID_RE.test(wsId)) return null;
    return { kind: 'ws', id: `ws:${wsId}`, workstreamId: wsId };
  }
  if (raw.startsWith('ch:')) {
    const slug = raw.slice(3).toLowerCase();
    if (!TOPIC_SLUG_RE.test(slug)) return null;
    return { kind: 'ch', id: `ch:${slug}`, slug };
  }
  return null;
}

const ARTIFACT_PRIORITY = (a: SessionArtifact): number => {
  const k = a.kind.toLowerCase();
  const u = a.url.toLowerCase();
  if (k.includes('pull_request') || k.includes('pr') || u.includes('/pull/')) return 0;
  if (k === 'issue') return 1;
  if (k === 'document') return 2;
  return 3;
};

/**
 * Returns at most `maxItems` highest-signal artifacts (PRs first, then issues, then docs/links)
 * so artifact-heavy workstreams don't bloat tool responses.
 */
export function compactArtifacts(
  artifacts: readonly SessionArtifact[],
  maxItems = 8
): { artifacts: SessionArtifact[]; artifactCount: number } {
  if (artifacts.length <= maxItems) {
    return { artifacts: [...artifacts], artifactCount: artifacts.length };
  }
  const sorted = [...artifacts].sort((a, b) => ARTIFACT_PRIORITY(a) - ARTIFACT_PRIORITY(b));
  return { artifacts: sorted.slice(0, maxItems), artifactCount: artifacts.length };
}

export type DeliveryMode = 'passive' | 'wake';

export interface ChannelRecord {
  id: ChannelId;
  topic?: string;
  createdBy: string;
  createdAt: number;
}

export const POST_KINDS = ['finding', 'dead_end', 'claim', 'handoff', 'question'] as const;
export const LABELS = ['verified', 'disproved', 'superseded', 'stale'] as const;
export const RECORD_KINDS = [...POST_KINDS, 'label'] as const;

export const HUMAN_WRITER_RE = /^human:[A-Za-z0-9_-]+$/;
export type BoardCursor = Record<string, number>;
export type PostKind = typeof POST_KINDS[number];
export type BoardLabel = typeof LABELS[number];

interface RecordFields {
  id: string;
  senderId: string;
  senderLabel: string;
  localSeq: number;
  createdAt: string;
  threadId?: string;
}

export type BoardRecord = RecordFields & (
  | { kind: PostKind; body: string; expectReply: boolean; topic?: string }
  | { kind: 'label'; targetId: string; label: BoardLabel }
);

export interface Subscription {
  threadId: string;
  channelId: ChannelId;
  sessionId: string;
  delivery: DeliveryMode;
  cursors: Partial<Record<BoardRecord['kind'] | 'all', BoardCursor>>;
  updatedAt: number;
}

export type DeliveryReceipt =
  | {
      messageId: string;
      recipientId: string;
      status: 'delivered';
      droidMessageId: string;
      recipientStatus?: SessionStatus;
      attemptedAt: string;
    }
  | {
      messageId: string;
      recipientId: string;
      status: 'failed';
      error: string;
      attemptedAt: string;
    };

export type PolicyAction = 'post' | 'read' | 'subscribe';

export type PolicyTarget =
  | { kind: 'dm'; peer: SessionIdentity }
  | { kind: 'ws'; workstreamId: string }
  | { kind: 'ch'; slug: string };

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

export interface SwarmPolicyConfig {
  /** Enable ws:* and ch:* message boards, threads, and pub/sub tools. */
  enableBoards: boolean;
}

export interface SwarmConfig extends SwarmPolicyConfig {
  apiKey: string;
}

/** `SWARM_BOARDS` values that turn boards off. Unset, or any other value, leaves them on. */
const BOARDS_OFF = ['0', 'false', 'off'];

export const BOARDS_DISABLED =
  'Message boards (ws:* / ch:*) are disabled by SWARM_BOARDS. Unset it to enable them.';

export function loadConfigFromEnv(env: Record<string, string | undefined>): SwarmConfig {
  const apiKey = env.FACTORY_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'FACTORY_API_KEY is required. Set it in your MCP server env or shell environment.'
    );
  }
  return {
    apiKey,
    enableBoards: !BOARDS_OFF.includes(env.SWARM_BOARDS ?? ''),
  };
}
