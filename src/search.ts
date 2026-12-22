import type {
  FactoryGateway,
  RawMessage,
  RawSearchHit,
  RawSession,
} from './factory-client.js';
import { classifySession, type IdentityResolver } from './identity.js';
import { authorize } from './policy.js';
import {
  compactArtifacts,
  formatIsoTimestamp,
  normalizeSessionId,
  type SessionArtifact,
  type SessionIdentity,
  type SessionKind,
  type SessionStatus,
  type SwarmPolicyConfig,
} from './types.js';

export interface SearchSessionsInput {
  callerId?: string;
  /** Supports multi-term queries, exact "quoted phrases", and uppercase `OR` clauses. Omit for facet-only browsing. */
  query?: string;
  kind?: SessionKind;
  status?: SessionStatus;
  /** Workstream session UUID, or `"current"` to filter to the caller's workstream. */
  workstreamId?: string;
  model?: string;
  hasPr?: boolean;
  includeArchived?: boolean;
  /** ISO-8601 timestamp/date or epoch ms. */
  since?: string | number;
  /** ISO-8601 timestamp/date or epoch ms. */
  until?: string | number;
  limit?: number;
}

export interface SearchSessionMatch {
  sessionId: string;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  workstreamId?: string;
  canMessage?: boolean;
  archived: boolean;
  model?: string;
  artifacts: SessionArtifact[];
  artifactCount: number;
  updatedAt: string;
  score: number;
  matchedTerms: string[];
  hits: Array<{ messageId: string; snippet: string }>;
}

export interface SearchSessionsOutput {
  query?: string;
  warnings?: string[];
  results: SearchSessionMatch[];
}

export interface ReadSessionInput {
  sessionId: string;
  /** Jump directly to a specific messageId (e.g., from search_sessions hits) with surrounding context. */
  aroundMessageId?: string;
  /** Messages to include before aroundMessageId (default 5). */
  before?: number;
  /** Messages to include after aroundMessageId (default 10). */
  after?: number;
  /** Pagination cursor returned by a previous read_session call. */
  cursor?: string;
  /** Max messages to return when reading chronologically without aroundMessageId (default 20, max 100). */
  limit?: number;
  /** Read from start ('head') or most recent ('tail', default) when aroundMessageId and cursor are omitted. */
  from?: 'head' | 'tail';
  /** Filter by message role when not anchoring around a messageId. */
  role?: 'user' | 'assistant' | 'tool';
  includeToolInputs?: boolean;
  maxCharsPerMessage?: number;
}

export interface FormattedSessionMessage {
  id: string;
  index: number;
  role: string;
  sender?: string;
  createdAt?: string;
  text: string;
  isAnchor?: boolean;
}

export interface ReadSessionOutput {
  session: {
    sessionId: string;
    kind: SessionKind;
    title: string;
    status: SessionStatus;
    workstreamId?: string;
    parentSessionId?: string;
    model?: string;
    archived: boolean;
    messageCount: number;
    artifacts: SessionArtifact[];
    artifactCount: number;
    updatedAt: string;
  };
  totalFetched: number;
  hasMore: boolean;
  nextCursor?: string;
  note?: string;
  messages: FormattedSessionMessage[];
}

export interface QueryPlan {
  rawQuery: string;
  /** All distinct meaningful terms/phrases for coverage scoring. */
  terms: string[];
  /** Deduplicated backend search queries to execute in parallel (bounded to 3). */
  subQueries: string[];
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'with',
]);

const MAX_SUB_QUERIES = 3;
const TIMEOUT_FALLBACK_WINDOW_MS = 24 * 3_600_000;

function isSearchTimeoutError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'status' in err && (err as { status: unknown }).status === 503) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b503\b|did not finish in its time|timeout/i.test(msg);
}

/**
 * Parses a user search query into structured terms and bounded backend sub-queries:
 * - Supports `"exact phrase"` literals and uppercase `OR` branches.
 * - Fans out individual high-signal terms when a multi-word query might miss sessions
 *   where the words appear in different messages.
 */
export function planSearchQuery(raw: string): QueryPlan {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { rawQuery: '', terms: [], subQueries: [] };
  }

  const branches = trimmed
    .split(/\s+OR\s+/)
    .map((b) => b.trim())
    .filter(Boolean);

  const termSet = new Set<string>();
  const subQueries: string[] = [];
  const addSubQuery = (q: string) => {
    const clean = q.trim();
    if (!clean) return;
    if (subQueries.some((existing) => existing.toLowerCase() === clean.toLowerCase())) return;
    if (subQueries.length < MAX_SUB_QUERIES) subQueries.push(clean);
  };

  for (const branch of branches) {
    const branchClean = branch.replace(/^"+|"+$/g, '').trim();
    addSubQuery(branchClean || branch);

    const phrases: string[] = [];
    const withoutPhrases = branch.replace(/"([^"]+)"/g, (_m, phrase: string) => {
      const p = phrase.trim();
      if (p) {
        phrases.push(p);
        termSet.add(p.toLowerCase());
      }
      return ' ';
    });

    const words = withoutPhrases
      .split(/\s+/)
      .map((w) => w.replace(/^[,;:()[\]{}]+|[,;:()[\]{}]+$/g, ''))
      .filter(Boolean);

    const significant = words.filter(
      (w) => w.length >= 2 && !STOPWORDS.has(w.toLowerCase())
    );
    const chosenWords = significant.length > 0 ? significant : words;
    for (const w of chosenWords) {
      termSet.add(w.toLowerCase());
    }

    const candidates = [...phrases, ...[...chosenWords].sort((a, b) => b.length - a.length)];
    for (const cand of candidates) {
      if (subQueries.length >= MAX_SUB_QUERIES) break;
      addSubQuery(cand);
    }
  }

  return {
    rawQuery: trimmed,
    terms: [...termSet],
    subQueries,
  };
}

const RELATIVE_TIME_RE = /^(\d+)\s*([mhdw])$/i;
const UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * Parses relative durations (`30m`, `24h`, `7d`, `2w`), ISO-8601 dates/times,
 * or epoch seconds/ms into epoch milliseconds.
 */
export function parseTimestamp(
  value: string | number | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return value < 1e12 ? value * 1000 : value;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const rel = RELATIVE_TIME_RE.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unitMs = UNIT_MS[rel[2]!.toLowerCase()]!;
    return nowMs - amount * unitMs;
  }
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    return asNum < 1e12 ? asNum * 1000 : asNum;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `Invalid timestamp "${value}". Use relative time ("30m", "24h", "7d", "2w"), ISO-8601 date/time, or epoch ms.`
    );
  }
  return parsed;
}

export function hasPullRequestArtifact(artifacts: readonly SessionArtifact[]): boolean {
  return artifacts.some((a) => {
    const k = a.kind.toLowerCase();
    const u = a.url.toLowerCase();
    return (
      k.includes('pr') ||
      k.includes('pull_request') ||
      k.includes('merge_request') ||
      u.includes('/pull/') ||
      u.includes('/merge_requests/')
    );
  });
}

function matchesMetadataLocally(raw: RawSession, terms: readonly string[]): boolean {
  if (terms.length === 0) return false;
  const haystack = [
    raw.sessionId,
    raw.title ?? '',
    ...(raw.artifacts ?? []).flatMap((a) => [a.title ?? '', a.url]),
  ]
    .join(' ')
    .toLowerCase();
  return terms.some((t) => haystack.includes(t));
}

function scoreCandidate(params: {
  session: SessionIdentity;
  hits: readonly RawSearchHit[];
  matchedFullBranch: boolean;
  terms: readonly string[];
  callerWorkstreamId?: string;
  nowMs: number;
}): { score: number; matchedTerms: string[] } {
  const { session, hits, matchedFullBranch, terms, callerWorkstreamId, nowMs } = params;
  const titleLower = session.title.toLowerCase();
  const corpusLower = [
    titleLower,
    ...hits.map((h) => h.snippet.toLowerCase()),
    ...session.artifacts.map((a) => `${a.title ?? ''} ${a.url}`.toLowerCase()),
  ].join('\n');

  const matchedTerms: string[] = [];
  let titleMatches = 0;
  for (const term of terms) {
    if (corpusLower.includes(term)) {
      matchedTerms.push(term);
    }
    if (titleLower.includes(term)) {
      titleMatches += 1;
    }
  }

  let score = 0;
  if (matchedFullBranch) score += 40;
  if (terms.length > 0) {
    score += 35 * (matchedTerms.length / terms.length);
    score += 15 * (titleMatches / terms.length);
  }
  score += Math.min(hits.length, 5) * 4;

  const ageDays = Math.max(0, (nowMs - session.updatedAt) / 86_400_000);
  score += 15 / (1 + ageDays / 7);

  if (
    callerWorkstreamId &&
    (session.workstreamId === callerWorkstreamId || session.sessionId === callerWorkstreamId)
  ) {
    score += 8;
  }

  return { score: Math.round(score * 100) / 100, matchedTerms };
}

function formatMessageBlocks(
  msg: RawMessage,
  includeToolInputs: boolean,
  maxChars: number
): string {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === 'tool_use') {
      const name = block.name ?? 'tool';
      if (includeToolInputs && block.input !== undefined) {
        const serialized = JSON.stringify(block.input);
        parts.push(`[tool_use:${name}] ${serialized.slice(0, 400)}`);
      } else {
        parts.push(`[tool_use:${name}]`);
      }
    } else if (block.type === 'tool_result') {
      const status = block.is_error ? 'error' : 'ok';
      if (includeToolInputs && block.content !== undefined) {
        const raw = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
        parts.push(`[tool_result:${status}] ${raw.slice(0, 400)}`);
      } else {
        parts.push(`[tool_result:${status}]`);
      }
    }
  }
  const combined = parts.join('\n').trim();
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars)}… [truncated ${combined.length - maxChars} chars]`;
}

function formatSender(msg: RawMessage): string | undefined {
  if (msg.sender) {
    const label = msg.sender.title ? `${msg.sender.kind}:${msg.sender.title}` : msg.sender.kind;
    return msg.sender.sessionId ? `${label} (${msg.sender.sessionId})` : label;
  }
  if (msg.author?.name || msg.author?.email) {
    return msg.author.name ?? msg.author.email;
  }
  return undefined;
}

function detectPageOrder(messages: readonly RawMessage[]): 'asc' | 'desc' {
  if (messages.length < 2) return 'asc';
  const first = messages[0]!;
  const last = messages[messages.length - 1]!;
  if (first.seq !== undefined && last.seq !== undefined && first.seq !== last.seq) {
    return first.seq < last.seq ? 'asc' : 'desc';
  }
  if (
    first.createdAt !== undefined &&
    last.createdAt !== undefined &&
    first.createdAt !== last.createdAt
  ) {
    return first.createdAt < last.createdAt ? 'asc' : 'desc';
  }
  return 'asc';
}

function sortChronological(messages: readonly RawMessage[]): RawMessage[] {
  return [...messages].sort((a, b) => {
    if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  });
}

export class SwarmSearchService {
  constructor(
    private readonly gateway: FactoryGateway,
    private readonly identity: IdentityResolver,
    private readonly policyConfig: SwarmPolicyConfig = { enableBoards: false }
  ) {}

  private async hydrateSessions(
    sessionIds: string[],
    preloaded?: Map<string, SessionIdentity>
  ): Promise<Map<string, SessionIdentity>> {
    const result = new Map<string, SessionIdentity>(preloaded);
    const toFetch = sessionIds.filter((id) => !result.has(id));
    if (toFetch.length === 0) return result;

    const chunks: string[][] = [];
    for (let i = 0; i < toFetch.length; i += 50) {
      chunks.push(toFetch.slice(i, i + 50));
    }
    const pages = await Promise.all(
      chunks.map((ids) =>
        this.gateway.listSessions({ sessionIds: ids, limit: ids.length }).catch(() => ({
          sessions: [] as RawSession[],
          hasMore: false,
        }))
      )
    );
    for (const page of pages) {
      for (const raw of page.sessions) {
        result.set(raw.sessionId, classifySession(raw));
      }
    }

    const missing = toFetch.filter((id) => !result.has(id));
    if (missing.length > 0) {
      const resolved = await Promise.all(
        missing.slice(0, 20).map((id) => this.identity.resolve(id).catch(() => null))
      );
      for (const id of resolved) {
        if (id) result.set(id.sessionId, id);
      }
    }
    return result;
  }

  private async executeSearchSubQuery(
    query: string,
    limit: number,
    updatedAfter: number | undefined,
    updatedBefore: number | undefined,
    nowMs: number
  ): Promise<{ sessions: Awaited<ReturnType<FactoryGateway['searchSessions']>>['sessions']; warning?: string }> {
    try {
      const res = await this.gateway.searchSessions({
        query,
        limit,
        ...(updatedAfter !== undefined ? { updatedAfter } : {}),
        ...(updatedBefore !== undefined ? { updatedBefore } : {}),
      });
      return { sessions: res.sessions };
    } catch (err) {
      // Factory Cloud /api/v0/sessions/search can return 503 when scanning wide history.
      // Automatically narrow to the last 3 days once before falling back to fast metadata matches.
      const narrowAfter = nowMs - TIMEOUT_FALLBACK_WINDOW_MS;
      if (isSearchTimeoutError(err) && (updatedAfter === undefined || updatedAfter < narrowAfter)) {
        try {
          const retry = await this.gateway.searchSessions({
            query,
            limit,
            updatedAfter: narrowAfter,
            ...(updatedBefore !== undefined ? { updatedBefore } : {}),
          });
          return {
            sessions: retry.sessions,
            warning: `Full-history search for "${query}" timed out (503); narrowed automatically to the last 24h.`,
          };
        } catch (retryErr) {
          if (isSearchTimeoutError(retryErr)) {
            return {
              sessions: [],
              warning: `Full-text search for "${query}" timed out (503); showing fast title/metadata matches only. Pass a narrower since/until window to search transcripts.`,
            };
          }
          throw retryErr;
        }
      }
      if (isSearchTimeoutError(err)) {
        return {
          sessions: [],
          warning: `Full-text search for "${query}" timed out (503); showing fast title/metadata matches only.`,
        };
      }
      throw err;
    }
  }

  async searchSessions(input: SearchSessionsInput): Promise<SearchSessionsOutput> {
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 30);
    const updatedAfter = parseTimestamp(input.since);
    const updatedBefore = parseTimestamp(input.until);
    const includeArchived = input.includeArchived ?? true;

    const caller = input.callerId ? await this.identity.resolve(input.callerId).catch(() => null) : null;
    const callerWorkstreamId = caller?.workstreamId ?? (caller?.kind === 'orchestrator' ? caller.sessionId : undefined);

    let targetWorkstreamId = input.workstreamId?.trim();
    if (targetWorkstreamId === 'current') {
      if (!input.callerId) {
        throw new Error(
          'workstream_id="current" requires caller session identity (_meta.assemblySessionId was not provided by the MCP client).'
        );
      }
      if (!callerWorkstreamId) {
        throw new Error(
          'workstream_id="current" requires the calling session to belong to a workstream.'
        );
      }
      targetWorkstreamId = callerWorkstreamId;
    } else if (targetWorkstreamId) {
      targetWorkstreamId = normalizeSessionId(targetWorkstreamId);
    }

    const plan = planSearchQuery(input.query ?? '');
    const nowMs = Date.now();
    const warnings: string[] = [];
    const preloaded = new Map<string, SessionIdentity>();

    const candidates = new Map<
      string,
      {
        hits: Map<string, RawSearchHit>;
        matchedFullBranch: boolean;
        fallbackTitle?: string;
        fallbackUpdatedAt: number;
      }
    >();

    const upsertCandidate = (
      sessionId: string,
      opts: {
        matchedFullBranch?: boolean;
        title?: string;
        updatedAt: number;
        hits?: readonly RawSearchHit[];
      }
    ) => {
      let entry = candidates.get(sessionId);
      if (!entry) {
        entry = {
          hits: new Map(),
          matchedFullBranch: false,
          ...(opts.title ? { fallbackTitle: opts.title } : {}),
          fallbackUpdatedAt: opts.updatedAt,
        };
        candidates.set(sessionId, entry);
      }
      if (opts.matchedFullBranch) entry.matchedFullBranch = true;
      if (opts.updatedAt > entry.fallbackUpdatedAt) entry.fallbackUpdatedAt = opts.updatedAt;
      for (const h of opts.hits ?? []) {
        if (!entry.hits.has(h.messageId)) {
          entry.hits.set(h.messageId, h);
        }
      }
    };

    if (plan.subQueries.length > 0) {
      const fullBranches = new Set(
        plan.rawQuery
          .split(/\s+OR\s+/)
          .map((b) => b.replace(/^"+|"+$/g, '').trim().toLowerCase())
          .filter(Boolean)
      );

      // Run fast workstream + recent-session title scan alongside backend full-text search so
      // title/workstream lookups succeed instantaneously even if full-text search hits 503.
      const [searchSettled, wsPage, recentPage] = await Promise.all([
        Promise.allSettled(
          plan.subQueries.map(async (sq) => ({
            subQuery: sq,
            ...(await this.executeSearchSubQuery(
              sq,
              Math.max(limit * 2, 20),
              updatedAfter,
              updatedBefore,
              nowMs
            )),
          }))
        ),
        this.gateway.listWorkstreams({ limit: 50 }).catch(() => ({ sessions: [] as RawSession[], hasMore: false })),
        this.gateway
          .listSessions({
            limit: 50,
            ...(updatedAfter !== undefined ? { updatedAfter } : {}),
            ...(updatedBefore !== undefined ? { updatedBefore } : {}),
          })
          .catch(() => ({ sessions: [] as RawSession[], hasMore: false })),
      ]);

      for (const settled of searchSettled) {
        if (settled.status === 'rejected') {
          warnings.push(
            settled.reason instanceof Error ? settled.reason.message : String(settled.reason)
          );
          continue;
        }
        const { subQuery, sessions, warning } = settled.value;
        if (warning) warnings.push(warning);
        const isFullBranch = fullBranches.has(subQuery.toLowerCase());
        for (const s of sessions) {
          upsertCandidate(s.sessionId, {
            matchedFullBranch: isFullBranch,
            ...(s.title ? { title: s.title } : {}),
            updatedAt: s.updatedAt,
            hits: s.hits,
          });
        }
      }

      // Merge fast title/artifact matches from workstreams and recent sessions.
      for (const raw of [...wsPage.sessions, ...recentPage.sessions]) {
        const id = classifySession(raw);
        preloaded.set(raw.sessionId, id);
        if (matchesMetadataLocally(raw, plan.terms)) {
          const titleLower = (raw.title ?? '').toLowerCase();
          const exactTitle = [...fullBranches].some((b) => titleLower.includes(b));
          upsertCandidate(raw.sessionId, {
            matchedFullBranch: exactTitle,
            ...(raw.title ? { title: raw.title } : {}),
            updatedAt: raw.updatedAt,
          });
        }
      }
    } else {
      // Facet-only browse mode when no query string is supplied.
      const browseSessions: RawSession[] = [];
      if (targetWorkstreamId) {
        const [wsSession, children] = await Promise.all([
          this.gateway.getSession(targetWorkstreamId),
          this.gateway.listChildSessions(targetWorkstreamId, {
            includeArtifacts: true,
            includeArchived,
          }),
        ]);
        if (wsSession) browseSessions.push(wsSession);
        for (const ch of children) {
          browseSessions.push({
            sessionId: ch.sessionId,
            ...(ch.title ? { title: ch.title } : {}),
            status: ch.status,
            messageCount: 0,
            createdAt: ch.createdAt,
            updatedAt: ch.updatedAt,
            ...(ch.tags ? { tags: ch.tags } : {}),
            ...(ch.artifacts ? { artifacts: ch.artifacts } : {}),
            ...(typeof ch.archivedAt === 'number'
              ? { archived: true, archivedAt: ch.archivedAt }
              : { archived: ch.computerDeleted === true }),
          });
        }
      } else if (input.kind === 'orchestrator') {
        const wsPage = await this.gateway.listWorkstreams({ limit: 50 });
        browseSessions.push(...wsPage.sessions);
      } else {
        const listPage = await this.gateway.listSessions({
          limit: 50,
          ...(updatedAfter !== undefined ? { updatedAfter } : {}),
          ...(updatedBefore !== undefined ? { updatedBefore } : {}),
        });
        browseSessions.push(...listPage.sessions);
      }

      for (const raw of browseSessions) {
        preloaded.set(raw.sessionId, classifySession(raw));
        upsertCandidate(raw.sessionId, {
          ...(raw.title ? { title: raw.title } : {}),
          updatedAt: raw.updatedAt,
        });
      }
    }

    const hydrated = await this.hydrateSessions([...candidates.keys()], preloaded);

    const ranked: SearchSessionMatch[] = [];
    for (const [sessionId, cand] of candidates) {
      const session: SessionIdentity = hydrated.get(sessionId) ?? {
        sessionId,
        kind: 'session',
        title: cand.fallbackTitle?.trim() || 'Untitled session',
        status: 'idle',
        archived: false,
        artifacts: [],
        messageCount: 0,
        createdAt: 0,
        updatedAt: cand.fallbackUpdatedAt,
      };

      if (!includeArchived && session.archived) continue;
      if (input.kind && session.kind !== input.kind) continue;
      if (input.status && session.status !== input.status) continue;
      if (
        targetWorkstreamId &&
        session.workstreamId?.toLowerCase() !== targetWorkstreamId.toLowerCase() &&
        session.sessionId.toLowerCase() !== targetWorkstreamId.toLowerCase()
      ) {
        continue;
      }
      if (input.model) {
        if (!session.model || !session.model.toLowerCase().includes(input.model.toLowerCase())) {
          continue;
        }
      }
      if (input.hasPr !== undefined) {
        const hasPr = hasPullRequestArtifact(session.artifacts);
        if (hasPr !== input.hasPr) continue;
      }
      if (updatedAfter !== undefined && session.updatedAt < updatedAfter) continue;
      if (updatedBefore !== undefined && session.updatedAt > updatedBefore) continue;

      const hitList = [...cand.hits.values()];
      const { score, matchedTerms } = scoreCandidate({
        session,
        hits: hitList,
        matchedFullBranch: cand.matchedFullBranch,
        terms: plan.terms,
        ...(callerWorkstreamId ? { callerWorkstreamId } : {}),
        nowMs,
      });

      const { artifacts, artifactCount } = compactArtifacts(session.artifacts, 8);
      const canMessage = caller
        ? authorize(caller, 'post', { kind: 'dm', peer: session }, this.policyConfig).allowed
        : undefined;
      ranked.push({
        sessionId: session.sessionId,
        kind: session.kind,
        title: session.title,
        status: session.status,
        ...(session.workstreamId ? { workstreamId: session.workstreamId } : {}),
        ...(canMessage !== undefined ? { canMessage } : {}),
        archived: session.archived,
        ...(session.model ? { model: session.model } : {}),
        artifacts,
        artifactCount,
        updatedAt: formatIsoTimestamp(session.updatedAt),
        score,
        matchedTerms,
        hits: hitList.slice(0, 3).map((h) => ({
          messageId: h.messageId,
          snippet: h.snippet.length > 320 ? `${h.snippet.slice(0, 320)}…` : h.snippet,
        })),
      });
    }

    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const uniqueWarnings = [...new Set(warnings)];
    return {
      ...(plan.rawQuery ? { query: plan.rawQuery } : {}),
      ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
      results: ranked.slice(0, limit),
    };
  }

  async readSession(input: ReadSessionInput): Promise<ReadSessionOutput> {
    const normalizedId = normalizeSessionId(input.sessionId);
    const session = await this.identity.resolveRequired(normalizedId, 'Target');
    const includeToolInputs = input.includeToolInputs ?? false;
    const maxChars = Math.min(Math.max(input.maxCharsPerMessage ?? 2000, 100), 20_000);
    const { artifacts, artifactCount } = compactArtifacts(session.artifacts, 15);

    const sessionSummary = {
      sessionId: session.sessionId,
      kind: session.kind,
      title: session.title,
      status: session.status,
      ...(session.workstreamId ? { workstreamId: session.workstreamId } : {}),
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      ...(session.model ? { model: session.model } : {}),
      archived: session.archived,
      messageCount: session.messageCount,
      artifacts,
      artifactCount,
      updatedAt: formatIsoTimestamp(session.updatedAt),
    };

    const formatWindow = (
      msgs: readonly RawMessage[],
      baseOffset: number,
      anchorId?: string
    ): FormattedSessionMessage[] =>
      msgs.map((m, i) => {
        const sender = formatSender(m);
        return {
          id: m.id,
          index: m.seq ?? baseOffset + i,
          role: m.role,
          ...(sender ? { sender } : {}),
          ...(m.createdAt !== undefined ? { createdAt: formatIsoTimestamp(m.createdAt) } : {}),
          text: formatMessageBlocks(m, includeToolInputs, maxChars),
          ...(anchorId && m.id === anchorId ? { isAnchor: true } : {}),
        };
      });

    if (input.aroundMessageId) {
      const before = Math.min(Math.max(input.before ?? 5, 0), 50);
      const after = Math.min(Math.max(input.after ?? 10, 0), 50);
      const anchor = await this.gateway.getMessage(session.sessionId, input.aroundMessageId);
      if (!anchor) {
        throw new Error(
          `Message "${input.aroundMessageId}" was not found in session "${session.sessionId}".`
        );
      }

      const collected: RawMessage[] = [];
      let cursor: string | undefined;
      let hasMore = false;
      let anchorIdx = -1;
      for (let page = 0; page < 10; page++) {
        const res = await this.gateway.getMessages(session.sessionId, {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        collected.push(...res.messages);
        hasMore = res.hasMore;
        cursor = res.nextCursor;
        anchorIdx = collected.findIndex((m) => m.id === input.aroundMessageId);
        if (anchorIdx >= 0 && anchorIdx >= before && collected.length - 1 - anchorIdx >= after) {
          break;
        }
        if (!hasMore || !cursor) break;
      }

      if (anchorIdx < 0) {
        return {
          session: sessionSummary,
          totalFetched: collected.length,
          hasMore,
          ...(cursor ? { nextCursor: cursor } : {}),
          note: `Anchor message "${input.aroundMessageId}" was outside the first ${collected.length} messages; returning the anchor message directly.`,
          messages: formatWindow([anchor], anchor.seq ?? 0, input.aroundMessageId),
        };
      }

      const chronological = sortChronological(collected);
      const chronoAnchorIdx = chronological.findIndex((m) => m.id === input.aroundMessageId);
      const start = Math.max(0, chronoAnchorIdx - before);
      const end = Math.min(chronological.length, chronoAnchorIdx + after + 1);
      const windowMsgs = chronological.slice(start, end);

      return {
        session: sessionSummary,
        totalFetched: chronological.length,
        hasMore,
        ...(cursor ? { nextCursor: cursor } : {}),
        messages: formatWindow(windowMsgs, start, input.aroundMessageId),
      };
    }

    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);

    // Explicit cursor pagination: fetch that exact page without walking.
    if (input.cursor?.trim()) {
      const page = await this.gateway.getMessages(session.sessionId, {
        limit,
        cursor: input.cursor.trim(),
        ...(input.role ? { role: input.role } : {}),
      });
      const chronological = sortChronological(page.messages);
      return {
        session: sessionSummary,
        totalFetched: chronological.length,
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        messages: formatWindow(chronological, 0),
      };
    }

    const from = input.from ?? 'tail';
    const firstPage = await this.gateway.getMessages(session.sessionId, {
      limit,
      ...(input.role ? { role: input.role } : {}),
    });
    const order = detectPageOrder(firstPage.messages);
    const startsAtDesiredEdge =
      (from === 'head' && order === 'asc') || (from === 'tail' && order === 'desc');

    if (startsAtDesiredEdge || !firstPage.hasMore || !firstPage.nextCursor) {
      const chronological = sortChronological(firstPage.messages);
      const slice = from === 'head' ? chronological.slice(0, limit) : chronological.slice(-limit);
      const baseOffset = from === 'head' ? 0 : Math.max(0, chronological.length - slice.length);
      return {
        session: sessionSummary,
        totalFetched: chronological.length,
        hasMore: firstPage.hasMore,
        ...(firstPage.nextCursor ? { nextCursor: firstPage.nextCursor } : {}),
        messages: formatWindow(slice, baseOffset),
      };
    }

    // Desired edge is at the opposite end of pagination; walk forward up to 10 pages to reach it.
    const collected: RawMessage[] = [...firstPage.messages];
    let cursor: string | undefined = firstPage.nextCursor;
    let hasMore: boolean = firstPage.hasMore;
    for (let page = 0; page < 10 && hasMore && cursor; page++) {
      const res = await this.gateway.getMessages(session.sessionId, {
        limit: 100,
        cursor,
        ...(input.role ? { role: input.role } : {}),
      });
      collected.push(...res.messages);
      hasMore = res.hasMore;
      cursor = res.nextCursor;
    }

    const chronological = sortChronological(collected);
    const slice = from === 'head' ? chronological.slice(0, limit) : chronological.slice(-limit);
    const baseOffset = from === 'head' ? 0 : Math.max(0, chronological.length - slice.length);
    const note = hasMore
      ? `Reached the 10-page walk cap (${chronological.length} messages fetched); pass cursor="${cursor}" to continue.`
      : undefined;

    return {
      session: sessionSummary,
      totalFetched: chronological.length,
      hasMore,
      ...(cursor ? { nextCursor: cursor } : {}),
      ...(note ? { note } : {}),
      messages: formatWindow(slice, baseOffset),
    };
  }
}
