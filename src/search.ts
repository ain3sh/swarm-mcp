import type {
  FactoryGateway,
  RawMessage,
  RawSearchHit,
  RawSession,
} from './factory-client.js';
import { classifySession, type IdentityResolver } from './identity.js';
import type {
  SessionArtifact,
  SessionIdentity,
  SessionKind,
  SessionStatus,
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
  archived: boolean;
  model?: string;
  artifacts: SessionArtifact[];
  updatedAt: number;
  score: number;
  matchedTerms: string[];
  hits: Array<{ messageId: string; snippet: string }>;
}

export interface SearchSessionsOutput {
  query?: string;
  subQueriesExecuted: string[];
  totalCandidates: number;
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
  /** Max messages to return when reading chronologically without aroundMessageId (default 20, max 100). */
  limit?: number;
  /** Read from start ('head') or most recent ('tail', default) when aroundMessageId is omitted. */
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
  createdAt?: number;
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
    updatedAt: number;
  };
  totalFetched: number;
  note?: string;
  messages: FormattedSessionMessage[];
}

export interface QueryPlan {
  rawQuery: string;
  /** All distinct meaningful terms/phrases for coverage scoring. */
  terms: string[];
  /** Deduplicated backend search queries to execute in parallel (bounded to 4). */
  subQueries: string[];
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'with',
]);

const MAX_SUB_QUERIES = 4;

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
    // Strip outer quotes for full-branch backend call while preserving internal phrases.
    const branchClean = branch.replace(/^"+|"+$/g, '').trim();
    addSubQuery(branchClean || branch);

    // Extract quoted phrases first.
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

    // Fan out phrases and strongest individual tokens (longest first = highest specificity).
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

export function parseTimestamp(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    // Accept epoch seconds or epoch ms.
    return value < 1e12 ? value * 1000 : value;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    return asNum < 1e12 ? asNum * 1000 : asNum;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid timestamp "${value}". Use ISO-8601 date/time or epoch ms.`);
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

export class SwarmSearchService {
  constructor(
    private readonly gateway: FactoryGateway,
    private readonly identity: IdentityResolver
  ) {}

  private async hydrateSessions(sessionIds: string[]): Promise<Map<string, SessionIdentity>> {
    const result = new Map<string, SessionIdentity>();
    if (sessionIds.length === 0) return result;

    // Batch in chunks of 50 via listSessions({ sessionIds }).
    const chunks: string[][] = [];
    for (let i = 0; i < sessionIds.length; i += 50) {
      chunks.push(sessionIds.slice(i, i + 50));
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

    // Fallback to getSession for any missing IDs (e.g., subagents filtered out by default list).
    const missing = sessionIds.filter((id) => !result.has(id));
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

  async searchSessions(input: SearchSessionsInput): Promise<SearchSessionsOutput> {
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 30);
    const updatedAfter = parseTimestamp(input.since);
    const updatedBefore = parseTimestamp(input.until);
    const includeArchived = input.includeArchived ?? false;

    const caller = input.callerId ? await this.identity.resolve(input.callerId).catch(() => null) : null;
    const callerWorkstreamId = caller?.workstreamId ?? (caller?.kind === 'orchestrator' ? caller.sessionId : undefined);

    let targetWorkstreamId = input.workstreamId?.trim();
    if (targetWorkstreamId === 'current') {
      if (!callerWorkstreamId) {
        throw new Error('workstreamId="current" requires the caller to belong to a workstream.');
      }
      targetWorkstreamId = callerWorkstreamId;
    }

    const plan = planSearchQuery(input.query ?? '');
    const nowMs = Date.now();

    // Candidate map: sessionId -> { hitsByMessageId, matchedFullBranch, fallbackTitle, fallbackUpdatedAt }
    const candidates = new Map<
      string,
      {
        hits: Map<string, RawSearchHit>;
        matchedFullBranch: boolean;
        fallbackTitle?: string;
        fallbackUpdatedAt: number;
      }
    >();

    if (plan.subQueries.length > 0) {
      // Determine which subQueries represent full OR-branches (for exact-branch boost).
      const fullBranches = new Set(
        plan.rawQuery
          .split(/\s+OR\s+/)
          .map((b) => b.replace(/^"+|"+$/g, '').trim().toLowerCase())
          .filter(Boolean)
      );

      const responses = await Promise.all(
        plan.subQueries.map(async (sq) => ({
          subQuery: sq,
          res: await this.gateway.searchSessions({
            query: sq,
            limit: Math.max(limit * 3, 25),
            ...(updatedAfter !== undefined ? { updatedAfter } : {}),
            ...(updatedBefore !== undefined ? { updatedBefore } : {}),
          }),
        }))
      );

      for (const { subQuery, res } of responses) {
        const isFullBranch = fullBranches.has(subQuery.toLowerCase());
        for (const s of res.sessions) {
          let entry = candidates.get(s.sessionId);
          if (!entry) {
            entry = {
              hits: new Map(),
              matchedFullBranch: false,
              ...(s.title ? { fallbackTitle: s.title } : {}),
              fallbackUpdatedAt: s.updatedAt,
            };
            candidates.set(s.sessionId, entry);
          }
          if (isFullBranch) entry.matchedFullBranch = true;
          if (s.updatedAt > entry.fallbackUpdatedAt) entry.fallbackUpdatedAt = s.updatedAt;
          for (const h of s.hits) {
            if (!entry.hits.has(h.messageId)) {
              entry.hits.set(h.messageId, h);
            }
          }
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
        candidates.set(raw.sessionId, {
          hits: new Map(),
          matchedFullBranch: false,
          ...(raw.title ? { fallbackTitle: raw.title } : {}),
          fallbackUpdatedAt: raw.updatedAt,
        });
      }
    }

    // Hydrate full metadata for all candidate sessions so structured facets are accurate.
    const hydrated = await this.hydrateSessions([...candidates.keys()]);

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

      // Apply structured facets.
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

      ranked.push({
        sessionId: session.sessionId,
        kind: session.kind,
        title: session.title,
        status: session.status,
        ...(session.workstreamId ? { workstreamId: session.workstreamId } : {}),
        archived: session.archived,
        ...(session.model ? { model: session.model } : {}),
        artifacts: session.artifacts,
        updatedAt: session.updatedAt,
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
      return b.updatedAt - a.updatedAt;
    });

    return {
      ...(plan.rawQuery ? { query: plan.rawQuery } : {}),
      subQueriesExecuted: plan.subQueries,
      totalCandidates: candidates.size,
      results: ranked.slice(0, limit),
    };
  }

  async readSession(input: ReadSessionInput): Promise<ReadSessionOutput> {
    const session = await this.identity.resolveRequired(input.sessionId, 'Target');
    const includeToolInputs = input.includeToolInputs ?? false;
    const maxChars = Math.min(Math.max(input.maxCharsPerMessage ?? 2000, 100), 20_000);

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
      artifacts: session.artifacts,
      updatedAt: session.updatedAt,
    };

    // Anchored read around a specific messageId.
    if (input.aroundMessageId) {
      const before = Math.min(Math.max(input.before ?? 5, 0), 50);
      const after = Math.min(Math.max(input.after ?? 10, 0), 50);
      const anchor = await this.gateway.getMessage(session.sessionId, input.aroundMessageId);
      if (!anchor) {
        throw new Error(
          `Message "${input.aroundMessageId}" was not found in session "${session.sessionId}".`
        );
      }

      // Page through transcript (bounded to 10 pages = 1000 messages) to locate anchor context.
      const collected: RawMessage[] = [];
      let cursor: string | undefined;
      let anchorIdx = -1;
      for (let page = 0; page < 10; page++) {
        const res = await this.gateway.getMessages(session.sessionId, {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        collected.push(...res.messages);
        anchorIdx = collected.findIndex((m) => m.id === input.aroundMessageId);
        // Stop once we have the anchor plus enough surrounding messages (whether API returns newest-first or oldest-first).
        if (anchorIdx >= 0 && anchorIdx >= before && collected.length - 1 - anchorIdx >= after) {
          break;
        }
        if (!res.hasMore || !res.nextCursor) break;
        cursor = res.nextCursor;
      }

      if (anchorIdx < 0) {
        const sender = formatSender(anchor);
        return {
          session: sessionSummary,
          totalFetched: collected.length,
          note: `Anchor message "${input.aroundMessageId}" was outside the first ${collected.length} messages; returning the anchor message directly.`,
          messages: [
            {
              id: anchor.id,
              index: anchor.seq ?? 0,
              role: anchor.role,
              ...(sender ? { sender } : {}),
              ...(anchor.createdAt !== undefined ? { createdAt: anchor.createdAt } : {}),
              text: formatMessageBlocks(anchor, includeToolInputs, maxChars),
              isAnchor: true,
            },
          ],
        };
      }

      // Normalize to chronological order (oldest -> newest) before slicing window.
      const chronological = [...collected].sort((a, b) => {
        if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
        return (a.createdAt ?? 0) - (b.createdAt ?? 0);
      });
      const chronoAnchorIdx = chronological.findIndex((m) => m.id === input.aroundMessageId);
      const start = Math.max(0, chronoAnchorIdx - before);
      const end = Math.min(chronological.length, chronoAnchorIdx + after + 1);
      const windowMsgs = chronological.slice(start, end);

      return {
        session: sessionSummary,
        totalFetched: chronological.length,
        messages: windowMsgs.map((m, i) => {
          const sender = formatSender(m);
          return {
            id: m.id,
            index: m.seq ?? start + i,
            role: m.role,
            ...(sender ? { sender } : {}),
            ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
            text: formatMessageBlocks(m, includeToolInputs, maxChars),
            ...(m.id === input.aroundMessageId ? { isAnchor: true } : {}),
          };
        }),
      };
    }

    // Chronological head/tail read.
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const from = input.from ?? 'tail';
    const page = await this.gateway.getMessages(session.sessionId, {
      limit: Math.max(limit, 50),
      ...(input.role ? { role: input.role } : {}),
    });

    const chronological = [...page.messages].sort((a, b) => {
      if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
      return (a.createdAt ?? 0) - (b.createdAt ?? 0);
    });
    const slice = from === 'head' ? chronological.slice(0, limit) : chronological.slice(-limit);
    const baseOffset = from === 'head' ? 0 : Math.max(0, chronological.length - slice.length);

    return {
      session: sessionSummary,
      totalFetched: chronological.length,
      messages: slice.map((m, i) => {
        const sender = formatSender(m);
        return {
          id: m.id,
          index: m.seq ?? baseOffset + i,
          role: m.role,
          ...(sender ? { sender } : {}),
          ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
          text: formatMessageBlocks(m, includeToolInputs, maxChars),
        };
      }),
    };
  }
}
