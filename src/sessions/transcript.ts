import type { FactoryGateway, RawMessage } from '../core/gateway.js';
import type { IdentityResolver } from '../core/identity.js';
import {
  compactArtifacts,
  formatIsoTimestamp,
  normalizeSessionId,
  type SessionArtifact,
  type SessionKind,
  type SessionStatus,
} from '../core/types.js';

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

export function sortChronological(messages: readonly RawMessage[]): RawMessage[] {
  return [...messages].sort((a, b) => {
    if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) return a.seq - b.seq;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  });
}

/**
 * Reads a session's messages page by page, in the order Factory returns them, until `done` accepts
 * what has been collected, Factory has no more, or `maxPages` pages were read.
 */
export async function collectPages(
  gateway: {
    getMessages(
      sessionId: string,
      params?: { limit?: number; cursor?: string; role?: 'user' | 'assistant' | 'tool'; signal?: AbortSignal }
    ): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }>;
  },
  sessionId: string,
  options: {
    limit: number;
    cursor?: string;
    role?: 'user' | 'assistant' | 'tool';
    maxPages: number;
    signal?: AbortSignal;
    done?: (collected: readonly RawMessage[]) => boolean;
  }
): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }> {
  const messages: RawMessage[] = [];
  let cursor = options.cursor;
  let hasMore = false;
  for (let page = 0; page < options.maxPages; page++) {
    const res = await gateway.getMessages(sessionId, {
      limit: options.limit,
      ...(cursor ? { cursor } : {}),
      ...(options.role ? { role: options.role } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    messages.push(...res.messages);
    hasMore = res.hasMore;
    cursor = res.nextCursor;
    if (options.done?.(messages) || !hasMore || !cursor) break;
  }
  return { messages, ...(cursor ? { nextCursor: cursor } : {}), hasMore };
}

/** Messages as a transcript reader shows them: one text per message, tool calls and results as markers. */
export function formatMessages(
  msgs: readonly RawMessage[],
  options: { baseOffset: number; anchorId?: string | undefined; includeToolInputs: boolean; maxChars: number }
): FormattedSessionMessage[] {
  return msgs.map((m, i) => {
    const sender = formatSender(m);
    return {
      id: m.id,
      index: m.seq ?? options.baseOffset + i,
      role: m.role,
      ...(sender ? { sender } : {}),
      ...(m.createdAt !== undefined ? { createdAt: formatIsoTimestamp(m.createdAt) } : {}),
      text: formatMessageBlocks(m, options.includeToolInputs, options.maxChars),
      ...(options.anchorId && m.id === options.anchorId ? { isAnchor: true } : {}),
    };
  });
}

export function formatTranscriptText(out: ReadSessionOutput): string {
  const header = {
    ...out.session,
    totalFetched: out.totalFetched,
    hasMore: out.hasMore,
    ...(out.nextCursor ? { nextCursor: out.nextCursor } : {}),
    ...(out.note ? { note: out.note } : {}),
  };
  const body = out.messages
    .map((m) => {
      const marker = m.isAnchor ? ' [ANCHOR]' : '';
      const who = m.sender ? `${m.role} (${m.sender})` : m.role;
      return `--- #${m.index} ${who} id=${m.id}${marker} ---\n${m.text}`;
    })
    .join('\n\n');
  return body ? `${JSON.stringify(header)}\n\n${body}` : JSON.stringify(header);
}

export class SwarmTranscriptService {
  constructor(
    private readonly gateway: FactoryGateway,
    private readonly identity: IdentityResolver
  ) {}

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
    ): FormattedSessionMessage[] => formatMessages(msgs, { baseOffset, anchorId, includeToolInputs, maxChars });

    if (input.aroundMessageId) {
      const before = Math.min(Math.max(input.before ?? 5, 0), 50);
      const after = Math.min(Math.max(input.after ?? 10, 0), 50);
      const anchor = await this.gateway.getMessage(session.sessionId, input.aroundMessageId);
      if (!anchor) {
        throw new Error(
          `Message "${input.aroundMessageId}" was not found in session "${session.sessionId}".`
        );
      }

      const anchorAt = (seen: readonly RawMessage[]) => seen.findIndex((m) => m.id === input.aroundMessageId);
      const {
        messages: collected,
        nextCursor: cursor,
        hasMore,
      } = await collectPages(this.gateway, session.sessionId, {
        limit: 100,
        maxPages: 10,
        done: (seen) => {
          const at = anchorAt(seen);
          return at >= 0 && at >= before && seen.length - 1 - at >= after;
        },
      });
      const anchorIdx = anchorAt(collected);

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

    const rest = await collectPages(this.gateway, session.sessionId, {
      limit: 100,
      cursor: firstPage.nextCursor,
      ...(input.role ? { role: input.role } : {}),
      maxPages: 10,
    });
    const { nextCursor: cursor, hasMore } = rest;

    const chronological = sortChronological([...firstPage.messages, ...rest.messages]);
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
