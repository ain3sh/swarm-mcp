import { randomUUID } from 'node:crypto';

import type { FactoryGateway } from './factory-client.js';
import type {
  BoardMessage,
  ChannelId,
  ChannelRecord,
  DeliveryMode,
  Subscription,
} from './types.js';
import { parseChannelId } from './types.js';

export interface AppendMessageInput {
  channelId: ChannelId;
  senderId: string;
  senderLabel: string;
  body: string;
  threadId?: string;
  expectReply: boolean;
  topic?: string;
  spaceIdHint?: string;
}

export interface ReadBoardMessagesInput {
  channelId: ChannelId;
  threadId?: string;
  afterSeq?: number;
  limit?: number;
  spaceIdHint?: string;
}

export interface UpsertSubscriptionInput {
  channelId: ChannelId;
  threadId?: string;
  sessionId: string;
  delivery: DeliveryMode;
  topic?: string;
  spaceIdHint?: string;
}

export interface BoardStore {
  ensureChannel(
    channelId: ChannelId,
    createdBy: string,
    opts?: { topic?: string; spaceIdHint?: string }
  ): Promise<ChannelRecord>;
  listChannels(opts?: { spaceIds?: string[] }): Promise<ChannelRecord[]>;
  appendMessage(input: AppendMessageInput): Promise<BoardMessage>;
  readMessages(input: ReadBoardMessagesInput): Promise<BoardMessage[]>;
  upsertSubscription(input: UpsertSubscriptionInput): Promise<Subscription>;
  removeSubscription(
    channelId: ChannelId,
    sessionId: string,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<boolean>;
  getSubscription(
    channelId: ChannelId,
    sessionId: string,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<Subscription | null>;
  listSubscribers(
    channelId: ChannelId,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<Subscription[]>;
  advanceCursor(
    channelId: ChannelId,
    sessionId: string,
    seq: number,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<void>;
}

const DELIVERY_RANK: Record<DeliveryMode, number> = {
  passive: 0,
  wake: 1,
};

/**
 * Given all subscriptions matching channel (`threadId === ''`) and thread
 * (`threadId === rootMsgId`), returns deduplicated recipients with their
 * strongest effective delivery mode, excluding the sender.
 */
export function resolveEffectiveSubscribers(
  subscriptions: readonly Subscription[],
  threadId: string | undefined,
  senderId: string
): Array<{ sessionId: string; delivery: DeliveryMode }> {
  const best = new Map<string, DeliveryMode>();
  for (const sub of subscriptions) {
    if (sub.sessionId === senderId) continue;
    const matches =
      sub.threadId === '' || (threadId !== undefined && sub.threadId === threadId);
    if (!matches) continue;
    const prev = best.get(sub.sessionId);
    if (!prev || DELIVERY_RANK[sub.delivery] > DELIVERY_RANK[prev]) {
      best.set(sub.sessionId, sub.delivery);
    }
  }
  return [...best.entries()].map(([sessionId, delivery]) => ({ sessionId, delivery }));
}

function subKey(threadId: string, sessionId: string): string {
  return `${threadId}\0${sessionId}`;
}

/**
 * Reference in-memory BoardStore (used in tests and single-process runs).
 */
export class MemoryBoardStore implements BoardStore {
  private readonly channels = new Map<ChannelId, ChannelRecord>();
  private readonly messages = new Map<ChannelId, BoardMessage[]>();
  private readonly subs = new Map<ChannelId, Map<string, Subscription>>();

  async ensureChannel(
    channelId: ChannelId,
    createdBy: string,
    opts?: { topic?: string }
  ): Promise<ChannelRecord> {
    const existing = this.channels.get(channelId);
    if (existing) {
      if (opts?.topic && !existing.topic) {
        existing.topic = opts.topic;
      }
      return existing;
    }
    const record: ChannelRecord = {
      id: channelId,
      ...(opts?.topic ? { topic: opts.topic } : {}),
      createdBy,
      createdAt: Date.now(),
    };
    this.channels.set(channelId, record);
    this.messages.set(channelId, []);
    this.subs.set(channelId, new Map());
    return record;
  }

  async listChannels(): Promise<ChannelRecord[]> {
    return [...this.channels.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async appendMessage(input: AppendMessageInput): Promise<BoardMessage> {
    await this.ensureChannel(input.channelId, input.senderId, {
      ...(input.topic ? { topic: input.topic } : {}),
    });
    const list = this.messages.get(input.channelId)!;
    if (input.threadId) {
      const root = list.find((m) => m.id === input.threadId);
      if (!root) {
        throw new Error(`Thread root message "${input.threadId}" not found in ${input.channelId}.`);
      }
      if (root.threadId) {
        throw new Error(`Cannot nest thread replies; reply to root message "${root.threadId}".`);
      }
    }
    const seq = list.length + 1;
    const message: BoardMessage = {
      id: randomUUID(),
      channelId: input.channelId,
      seq,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      senderId: input.senderId,
      senderLabel: input.senderLabel,
      body: input.body,
      expectReply: input.expectReply,
      createdAt: Date.now(),
    };
    list.push(message);
    return message;
  }

  async readMessages(input: ReadBoardMessagesInput): Promise<BoardMessage[]> {
    const list = this.messages.get(input.channelId) ?? [];
    const afterSeq = input.afterSeq ?? 0;
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const filtered = list.filter((m) => {
      if (m.seq <= afterSeq) return false;
      if (input.threadId) {
        return m.id === input.threadId || m.threadId === input.threadId;
      }
      return true;
    });
    return filtered.slice(0, limit);
  }

  async upsertSubscription(input: UpsertSubscriptionInput): Promise<Subscription> {
    await this.ensureChannel(input.channelId, input.sessionId, {
      ...(input.topic ? { topic: input.topic } : {}),
    });
    const channelSubs = this.subs.get(input.channelId)!;
    const threadId = input.threadId ?? '';
    const key = subKey(threadId, input.sessionId);
    const existing = channelSubs.get(key);
    const next: Subscription = {
      channelId: input.channelId,
      threadId,
      sessionId: input.sessionId,
      delivery: input.delivery,
      cursorSeq: existing?.cursorSeq ?? 0,
      updatedAt: Date.now(),
    };
    channelSubs.set(key, next);
    return next;
  }

  async removeSubscription(
    channelId: ChannelId,
    sessionId: string,
    opts?: { threadId?: string }
  ): Promise<boolean> {
    const channelSubs = this.subs.get(channelId);
    if (!channelSubs) return false;
    return channelSubs.delete(subKey(opts?.threadId ?? '', sessionId));
  }

  async getSubscription(
    channelId: ChannelId,
    sessionId: string,
    opts?: { threadId?: string }
  ): Promise<Subscription | null> {
    return this.subs.get(channelId)?.get(subKey(opts?.threadId ?? '', sessionId)) ?? null;
  }

  async listSubscribers(
    channelId: ChannelId,
    opts?: { threadId?: string }
  ): Promise<Subscription[]> {
    const channelSubs = this.subs.get(channelId);
    if (!channelSubs) return [];
    const all = [...channelSubs.values()];
    if (opts?.threadId === undefined) return all;
    return all.filter((s) => s.threadId === '' || s.threadId === opts.threadId);
  }

  async advanceCursor(
    channelId: ChannelId,
    sessionId: string,
    seq: number,
    opts?: { threadId?: string }
  ): Promise<void> {
    const channelSubs = this.subs.get(channelId);
    if (!channelSubs) return;
    const key = subKey(opts?.threadId ?? '', sessionId);
    const existing = channelSubs.get(key);
    if (existing && seq > existing.cursorSeq) {
      existing.cursorSeq = seq;
      existing.updatedAt = Date.now();
    }
  }
}

interface PersistedChannelState {
  channel: ChannelRecord;
  nextSeq: number;
  subscriptions: Subscription[];
}

const CHANNEL_PREFIX = 'swarm/channels/';
const CAS_MAX_RETRIES = 6;

function safeChannelSegment(channelId: ChannelId): string {
  // Context Space paths cannot contain ':' on portable targets, so replace ':' with '__'.
  return channelId.replaceAll(':', '__');
}

function stateDocPath(channelId: ChannelId): string {
  return `${CHANNEL_PREFIX}${safeChannelSegment(channelId)}/state.json`;
}

function logDocPath(channelId: ChannelId): string {
  return `${CHANNEL_PREFIX}${safeChannelSegment(channelId)}/messages.jsonl`;
}

function isConflictError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ('status' in err && (err as { status: unknown }).status === 409) return true;
  if ('message' in err && typeof (err as { message: unknown }).message === 'string') {
    return /\b409\b|conflict|version/i.test((err as { message: string }).message);
  }
  return false;
}

function parseJsonlMessages(body: string): BoardMessage[] {
  const out: BoardMessage[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as BoardMessage);
    } catch {
      // Skip corrupted partial lines defensively.
    }
  }
  return out;
}

/**
 * Zero-hosting cloud BoardStore backed by Factory Context Spaces (@factory/droid-sdk).
 * - `ws:<workstreamId>` boards live in the workstream's own Shared File Space when available.
 * - `ch:<slug>` topic boards (and fallback) live in a shared org Context Space (`boardSpaceName`).
 * - Concurrent writes use strict optimistic CAS (`expectedVersion`) with bounded retries on 409.
 */
export class ContextSpaceBoardStore implements BoardStore {
  private defaultSpaceIdPromise: Promise<string> | null = null;

  constructor(
    private readonly gateway: FactoryGateway,
    private readonly boardSpaceName: string
  ) {}

  private async resolveDefaultSpaceId(): Promise<string> {
    if (!this.defaultSpaceIdPromise) {
      this.defaultSpaceIdPromise = (async () => {
        const spaces = await this.gateway.listContextSpaces();
        const existing = spaces.find((s) => s.name === this.boardSpaceName);
        if (existing) return existing.id;
        const created = await this.gateway.createContextSpace(
          this.boardSpaceName,
          'organization'
        );
        return created.id;
      })().catch((err) => {
        this.defaultSpaceIdPromise = null;
        throw err;
      });
    }
    return this.defaultSpaceIdPromise;
  }

  private async resolveSpaceId(channelId: ChannelId, spaceIdHint?: string): Promise<string> {
    const parsed = parseChannelId(channelId);
    if (parsed?.kind === 'ws' && spaceIdHint) {
      return spaceIdHint;
    }
    return this.resolveDefaultSpaceId();
  }

  private async mutateState<T>(
    spaceId: string,
    channelId: ChannelId,
    createdBy: string,
    topic: string | undefined,
    mutator: (state: PersistedChannelState) => T
  ): Promise<{ state: PersistedChannelState; result: T }> {
    const docPath = stateDocPath(channelId);
    for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
      const existing = await this.gateway.getContextDocumentByPath(spaceId, docPath);
      if (!existing) {
        const initial: PersistedChannelState = {
          channel: {
            id: channelId,
            ...(topic ? { topic } : {}),
            createdBy,
            createdAt: Date.now(),
          },
          nextSeq: 1,
          subscriptions: [],
        };
        const result = mutator(initial);
        try {
          await this.gateway.createContextDocument(
            spaceId,
            docPath,
            JSON.stringify(initial, null, 2)
          );
          return { state: initial, result };
        } catch (err) {
          if (isConflictError(err)) continue;
          throw err;
        }
      }

      const state = JSON.parse(existing.body) as PersistedChannelState;
      if (topic && !state.channel.topic) {
        state.channel.topic = topic;
      }
      const result = mutator(state);
      try {
        await this.gateway.updateContextDocument(
          spaceId,
          existing.id,
          existing.version,
          JSON.stringify(state, null, 2)
        );
        return { state, result };
      } catch (err) {
        if (isConflictError(err)) continue;
        throw err;
      }
    }
    throw new Error(`CAS conflict updating channel state for ${channelId} after ${CAS_MAX_RETRIES} retries.`);
  }

  private async appendLogLine(
    spaceId: string,
    channelId: ChannelId,
    message: BoardMessage
  ): Promise<void> {
    const docPath = logDocPath(channelId);
    const line = JSON.stringify(message) + '\n';
    for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
      const existing = await this.gateway.getContextDocumentByPath(spaceId, docPath);
      if (!existing) {
        try {
          await this.gateway.createContextDocument(spaceId, docPath, line);
          return;
        } catch (err) {
          if (isConflictError(err)) continue;
          throw err;
        }
      }
      const nextBody = existing.body.endsWith('\n') || existing.body === ''
        ? existing.body + line
        : existing.body + '\n' + line;
      try {
        await this.gateway.updateContextDocument(spaceId, existing.id, existing.version, nextBody);
        return;
      } catch (err) {
        if (isConflictError(err)) continue;
        throw err;
      }
    }
    throw new Error(`CAS conflict appending message to ${channelId} after ${CAS_MAX_RETRIES} retries.`);
  }

  async ensureChannel(
    channelId: ChannelId,
    createdBy: string,
    opts?: { topic?: string; spaceIdHint?: string }
  ): Promise<ChannelRecord> {
    const spaceId = await this.resolveSpaceId(channelId, opts?.spaceIdHint);
    const { state } = await this.mutateState(
      spaceId,
      channelId,
      createdBy,
      opts?.topic,
      () => undefined
    );
    return state.channel;
  }

  async listChannels(opts?: { spaceIds?: string[] }): Promise<ChannelRecord[]> {
    const spaceSet = new Set<string>(opts?.spaceIds ?? []);
    spaceSet.add(await this.resolveDefaultSpaceId());

    const records: ChannelRecord[] = [];
    const seen = new Set<string>();
    for (const spaceId of spaceSet) {
      const docs = await this.gateway.listContextDocuments(spaceId, CHANNEL_PREFIX);
      const stateDocs = docs.filter((d) => d.path.endsWith('/state.json'));
      const fetched = await Promise.all(
        stateDocs.map((d) => this.gateway.getContextDocumentByPath(spaceId, d.path))
      );
      for (const doc of fetched) {
        if (!doc) continue;
        try {
          const state = JSON.parse(doc.body) as PersistedChannelState;
          if (!seen.has(state.channel.id)) {
            seen.add(state.channel.id);
            records.push(state.channel);
          }
        } catch {
          // Ignore malformed docs.
        }
      }
    }
    return records.sort((a, b) => b.createdAt - a.createdAt);
  }

  async appendMessage(input: AppendMessageInput): Promise<BoardMessage> {
    const spaceId = await this.resolveSpaceId(input.channelId, input.spaceIdHint);
    if (input.threadId) {
      const existing = await this.readMessages({
        channelId: input.channelId,
        limit: 200,
        ...(input.spaceIdHint ? { spaceIdHint: input.spaceIdHint } : {}),
      });
      const root = existing.find((m) => m.id === input.threadId);
      if (!root) {
        throw new Error(`Thread root message "${input.threadId}" not found in ${input.channelId}.`);
      }
      if (root.threadId) {
        throw new Error(`Cannot nest thread replies; reply to root message "${root.threadId}".`);
      }
    }
    const { result: seq } = await this.mutateState(
      spaceId,
      input.channelId,
      input.senderId,
      input.topic,
      (state) => {
        const allocated = state.nextSeq;
        state.nextSeq += 1;
        return allocated;
      }
    );
    const message: BoardMessage = {
      id: randomUUID(),
      channelId: input.channelId,
      seq,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      senderId: input.senderId,
      senderLabel: input.senderLabel,
      body: input.body,
      expectReply: input.expectReply,
      createdAt: Date.now(),
    };
    await this.appendLogLine(spaceId, input.channelId, message);
    return message;
  }

  async readMessages(input: ReadBoardMessagesInput): Promise<BoardMessage[]> {
    const spaceId = await this.resolveSpaceId(input.channelId, input.spaceIdHint);
    const doc = await this.gateway.getContextDocumentByPath(spaceId, logDocPath(input.channelId));
    if (!doc) return [];
    const all = parseJsonlMessages(doc.body).sort((a, b) => a.seq - b.seq);
    const afterSeq = input.afterSeq ?? 0;
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    return all
      .filter((m) => {
        if (m.seq <= afterSeq) return false;
        if (input.threadId) {
          return m.id === input.threadId || m.threadId === input.threadId;
        }
        return true;
      })
      .slice(0, limit);
  }

  async upsertSubscription(input: UpsertSubscriptionInput): Promise<Subscription> {
    const spaceId = await this.resolveSpaceId(input.channelId, input.spaceIdHint);
    const threadId = input.threadId ?? '';
    const { result } = await this.mutateState(
      spaceId,
      input.channelId,
      input.sessionId,
      input.topic,
      (state) => {
        const idx = state.subscriptions.findIndex(
          (s) => s.sessionId === input.sessionId && s.threadId === threadId
        );
        const prev = idx >= 0 ? state.subscriptions[idx] : undefined;
        const sub: Subscription = {
          channelId: input.channelId,
          threadId,
          sessionId: input.sessionId,
          delivery: input.delivery,
          cursorSeq: prev?.cursorSeq ?? 0,
          updatedAt: Date.now(),
        };
        if (idx >= 0) state.subscriptions[idx] = sub;
        else state.subscriptions.push(sub);
        return sub;
      }
    );
    return result;
  }

  async removeSubscription(
    channelId: ChannelId,
    sessionId: string,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<boolean> {
    const spaceId = await this.resolveSpaceId(channelId, opts?.spaceIdHint);
    const threadId = opts?.threadId ?? '';
    const existing = await this.gateway.getContextDocumentByPath(spaceId, stateDocPath(channelId));
    if (!existing) return false;
    const { result } = await this.mutateState(spaceId, channelId, sessionId, undefined, (state) => {
      const before = state.subscriptions.length;
      state.subscriptions = state.subscriptions.filter(
        (s) => !(s.sessionId === sessionId && s.threadId === threadId)
      );
      return state.subscriptions.length < before;
    });
    return result;
  }

  async getSubscription(
    channelId: ChannelId,
    sessionId: string,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<Subscription | null> {
    const subs = await this.listSubscribers(channelId, {
      ...(opts?.spaceIdHint ? { spaceIdHint: opts.spaceIdHint } : {}),
    });
    const threadId = opts?.threadId ?? '';
    return subs.find((s) => s.sessionId === sessionId && s.threadId === threadId) ?? null;
  }

  async listSubscribers(
    channelId: ChannelId,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<Subscription[]> {
    const spaceId = await this.resolveSpaceId(channelId, opts?.spaceIdHint);
    const doc = await this.gateway.getContextDocumentByPath(spaceId, stateDocPath(channelId));
    if (!doc) return [];
    const state = JSON.parse(doc.body) as PersistedChannelState;
    if (opts?.threadId === undefined) return state.subscriptions;
    return state.subscriptions.filter((s) => s.threadId === '' || s.threadId === opts.threadId);
  }

  async advanceCursor(
    channelId: ChannelId,
    sessionId: string,
    seq: number,
    opts?: { threadId?: string; spaceIdHint?: string }
  ): Promise<void> {
    const spaceId = await this.resolveSpaceId(channelId, opts?.spaceIdHint);
    const threadId = opts?.threadId ?? '';
    const existing = await this.gateway.getContextDocumentByPath(spaceId, stateDocPath(channelId));
    if (!existing) return;
    await this.mutateState(spaceId, channelId, sessionId, undefined, (state) => {
      const sub = state.subscriptions.find(
        (s) => s.sessionId === sessionId && s.threadId === threadId
      );
      if (sub && seq > sub.cursorSeq) {
        sub.cursorSeq = seq;
        sub.updatedAt = Date.now();
      }
    });
  }
}
