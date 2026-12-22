export type SessionKind = 'task' | 'agent' | 'orchestrator' | 'session';
export type SessionStatus = 'idle' | 'pending' | 'running';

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
 * Canonical channel address grammar:
 * - `dm:<minSessionId>:<maxSessionId>` (1:1 DM between two sessions)
 * - `ws:<workstreamId>` (workstream-scoped message board / blackboard)
 * - `ch:<slug>` (named topic / pub-sub channel)
 */
export type ChannelId = `dm:${string}:${string}` | `ws:${string}` | `ch:${string}`;

export type ParsedChannel =
  | { kind: 'dm'; id: `dm:${string}:${string}`; participants: readonly [string, string] }
  | { kind: 'ws'; id: `ws:${string}`; workstreamId: string }
  | { kind: 'ch'; id: `ch:${string}`; slug: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function dmChannelId(a: string, b: string): `dm:${string}:${string}` {
  const [first, second] = a.toLowerCase() <= b.toLowerCase()
    ? [a.toLowerCase(), b.toLowerCase()]
    : [b.toLowerCase(), a.toLowerCase()];
  return `dm:${first}:${second}`;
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
  if (raw.startsWith('dm:')) {
    const parts = raw.slice(3).split(':');
    if (parts.length !== 2 || !parts[0] || !parts[1] || !isUuid(parts[0]) || !isUuid(parts[1])) {
      return null;
    }
    const id = dmChannelId(parts[0], parts[1]);
    const [a, b] = id.slice(3).split(':') as [string, string];
    return { kind: 'dm', id, participants: [a, b] };
  }
  if (raw.startsWith('ws:')) {
    const wsId = raw.slice(3).toLowerCase();
    if (!isUuid(wsId)) return null;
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

export interface BoardMessage {
  id: string;
  channelId: ChannelId;
  seq: number;
  /** Root message ID for a reply in a thread, or undefined for top-level posts. */
  threadId?: string;
  senderId: string;
  senderLabel: string;
  body: string;
  expectReply: boolean;
  createdAt: number;
}

export interface Subscription {
  channelId: ChannelId;
  /** Empty string '' for whole-channel subscription; root message ID for a thread subscription. */
  threadId: string;
  sessionId: string;
  delivery: DeliveryMode;
  cursorSeq: number;
  updatedAt: number;
}

export type DeliveryReceipt =
  | {
      messageId: string;
      recipientId: string;
      status: 'delivered';
      droidMessageId: string;
      recipientStatus?: SessionStatus;
      attemptedAt: number;
    }
  | {
      messageId: string;
      recipientId: string;
      status: 'skipped_driven_directly';
      reason: string;
      attemptedAt: number;
    }
  | {
      messageId: string;
      recipientId: string;
      status: 'failed';
      error: string;
      attemptedAt: number;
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
  baseUrl?: string;
  /** Name of the Factory Context Space used for org/cross-workstream message boards. */
  boardSpaceName: string;
  /** Optional fallback caller session ID when _meta.assemblySessionId is unavailable. */
  fallbackSessionId?: string;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SwarmConfig {
  const apiKey = env.FACTORY_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'FACTORY_API_KEY is required. Set it in your MCP server env or shell environment.'
    );
  }
  const baseUrl = env.FACTORY_API_BASE_URL?.trim();
  const fallbackSessionId = env.SWARM_SESSION_ID?.trim();
  return {
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    enableBoards: env.SWARM_BOARDS === '1' || env.SWARM_BOARDS === 'true',
    boardSpaceName: env.SWARM_BOARD_SPACE_NAME?.trim() || 'swarm-boards',
    ...(fallbackSessionId ? { fallbackSessionId } : {}),
  };
}
