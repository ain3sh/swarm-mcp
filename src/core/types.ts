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
  /**
   * The swarm role. A session whose metadata Factory withholds has no readable role unless a
   * listing revealed one, so it is addressed as a plain `session` and Factory decides on each post.
   */
  kind: SessionKind;
  /**
   * True when a Factory read (`getSession`, `listSessions`, `listWorkstreams`, or a child
   * listing under a verified workstream) returned the session's metadata, so `kind` is its real
   * role. False when `getSession` answered 403: the caller may still reach it through shared
   * membership, which only Factory's answer to a post can confirm.
   */
  verified: boolean;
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
 * Canonical board channel address grammar:
 * - `ws:<workstreamId>` (workstream-scoped message board / blackboard)
 * - `ch:<slug>` (named topic / pub-sub channel)
 */
export type ChannelId = `ws:${string}` | `ch:${string}`;

export type ParsedChannel =
  | { kind: 'ws'; id: `ws:${string}`; workstreamId: string }
  | { kind: 'ch'; id: `ch:${string}`; slug: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_URL_RE = /\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;
const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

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

/**
 * What `send_message` will do for a peer: `false` when swarm policy refuses it, `true` when
 * policy allows a peer the caller owns, and `'unverified'` when policy allows a peer the
 * caller does not own, so only Factory's answer to the post can tell.
 */
export type MessageReach = boolean | 'unverified';

export interface SwarmPolicyConfig {
  /** Enable ws:* and ch:* message boards, threads, and pub/sub tools. */
  enableBoards: boolean;
}

export interface SwarmConfig extends SwarmPolicyConfig {
  apiKey: string;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SwarmConfig {
  const apiKey = env.FACTORY_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'FACTORY_API_KEY is required. Set it in your MCP server env or shell environment.'
    );
  }
  return {
    apiKey,
    enableBoards: env.SWARM_BOARDS === '1' || env.SWARM_BOARDS === 'true',
  };
}
