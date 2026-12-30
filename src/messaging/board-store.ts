import type { FactoryGateway } from '../core/gateway.js';
import { classifySession } from '../core/identity.js';
import { authorize } from '../core/policy.js';
import { DeliverySink, failedDelivery, type BoardSender } from './envelope.js';
import {
  UUID_RE,
  HUMAN_WRITER_RE,
  LABELS,
  POST_KINDS,
  workstreamChannelId,
  type ParsedChannel,
  type PostKind,
  type DeliveryReceipt,
  parseChannelId,
  type BoardCursor,
  type BoardRecord,
  type ChannelId,
  type ChannelRecord,
  type Follow,
  type Subscription,
} from '../core/types.js';

export type BoardGateway = Pick<FactoryGateway,
  | 'getWhoami' | 'getSession' | 'postMessage'
  | 'listContextSpaces' | 'listContextDocuments' | 'getContextDocumentByPath'
  | 'createContextDocument' | 'updateContextDocument'
>;

export function requireChannel(address: string, expected = 'a board channel ID: ws:<workstreamId> or ch:<topic>') {
  const channel = parseChannelId(address.trim());
  if (!channel) throw new Error(`Invalid target "${address}". Provide ${expected}.`);
  return channel;
}

interface Board {
  channelId: ChannelId;
  spaceId: string;
}

type AppendInput = Board & Pick<BoardRecord, 'senderId' | 'senderLabel'> & (
  | Pick<Extract<BoardRecord, { kind: 'label' }>, 'kind' | 'label' | 'targetId'>
  | Pick<Exclude<BoardRecord, { kind: 'label' }>, 'kind' | 'body' | 'threadId' | 'expectReply' | 'topic'>
);

interface Reader extends Board {
  sessionId: string;
  threadId?: string;
}

interface ReadInput extends Reader {
  cursor?: BoardCursor;
  kind?: BoardRecord['kind'];
  limit?: number;
}

type SubscriptionState = Follow & Pick<Subscription, 'cursors' | 'updatedAt'>;
interface SubscriberState {
  topic?: string;
  current: SubscriptionState | null;
}

export interface BoardPage {
  channel: string;
  threadId?: string;
  kind?: BoardRecord['kind'];
  cursor?: BoardCursor;
  limit?: number;
}

export interface AgentWindow {
  snapshot?: { through?: BoardCursor };
  take(rows: BoardRecord[], limit: number): number;
}

interface HumanPost {
  channel: string;
  body: string;
  kind?: PostKind;
  threadId?: string;
  wake?: boolean;
  topic?: string;
}

/**
 * The sessions whose `wake` follows match a post: its channel or thread and its kind, never its sender.
 * Takes one channel's subscriptions.
 */
export function wakeFollowers(
  subscriptions: readonly Subscription[],
  post: Pick<BoardRecord, 'senderId' | 'threadId'> & { kind: PostKind }
): string[] {
  return [...new Set(subscriptions.filter(sub =>
    sub.delivery === 'wake' && sub.sessionId !== post.senderId &&
    (sub.threadId === '' || sub.threadId === post.threadId) &&
    (!sub.kinds || sub.kinds.includes(post.kind))
  ).map(sub => sub.sessionId))];
}

interface Mutation<T> { value: T; write: boolean }

const BOARD_SPACE_NAME = 'swarm-boards';
const CHANNEL_PREFIX = 'swarm/channels/';
// Rotate based on the committed prefix, never the incoming row: two concurrent
// appends by one writer must agree on which segment to CAS. Reserve 192 KiB
// for a fully escaped 32k message in a 256 KiB Context document.
const ROTATE_AT = 64 * 1024;

function pathFor(channel: ChannelId) {
  return `${CHANNEL_PREFIX}${channel.replace(':', '__').replace(/\.$/, '%2E')}/`;
}

// Context checks paths case-insensitively. Hex keeps the case of each base64url byte reversible.
function writerFolder(id: string) {
  if (!id.startsWith('human:')) return id;
  return 'human__' + id.slice(6).replace(/./g, char => char.charCodeAt(0).toString(16));
}

const writersPath = (channel: ChannelId, writer?: string) =>
  `${pathFor(channel)}writers/${writer ? writerFolder(writer) + '/' : ''}`;

const subsPath = (channel: ChannelId, threadId?: string) => `${pathFor(channel)}subs/${threadId || 'channel'}/`;

function decode(path: string) {
  const [folder, type, scope, file, ...rest] = path.slice(CHANNEL_PREFIX.length).split('/');
  if (!folder || !scope || !file || rest.length) return;
  const channel = parseChannelId(folder.replace('__', ':').replace(/%2E$/, '.'));
  if (!channel) return;
  const channelId = channel.id;
  const writer = /^human__(?:[0-9a-f]{2})+$/.test(scope)
    ? 'human:' + scope.slice(7).replace(/../g, pair => String.fromCharCode(parseInt(pair, 16)))
    : scope;
  if (type === 'writers' && (UUID_RE.test(writer) || HUMAN_WRITER_RE.test(writer)) && /^[1-9]\d*\.jsonl$/.test(file)) {
    return { type, channelId, path, sessionId: writer, start: parseInt(file, 10) } as const;
  }
  const sessionId = file.slice(0, -5);
  if (type === 'subs' && (scope === 'channel' || UUID_RE.test(scope)) && file.endsWith('.json') && UUID_RE.test(sessionId)) {
    return { type, channelId, path, sessionId, threadId: scope === 'channel' ? '' : scope } as const;
  }
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function utf8Bytes(text: string) {
  return encodeURIComponent(text).replace(/%([A-F0-9]{2})/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

export function humanWriterId(userId: string): `human:${string}` {
  if (!userId) throw new Error('Missing authenticated user ID.');
  let encoded = '';
  let bits = 0;
  let value = 0;
  for (const byte of utf8Bytes(userId)) {
    value = (value << 8) | byte.charCodeAt(0);
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      encoded += alphabet[(value >>> bits) & 63];
    }
  }
  if (bits) encoded += alphabet[(value << (6 - bits)) & 63];
  return `human:${encoded}`;
}

function parseRow(line: string): BoardRecord {
  const row: BoardRecord = JSON.parse(line);
  if (!UUID_RE.test(row.id) || !Number.isSafeInteger(row.localSeq) || row.localSeq < 1 ||
      !Number.isFinite(Date.parse(row.createdAt)) || typeof row.senderLabel !== 'string' ||
      (row.threadId !== undefined && !UUID_RE.test(row.threadId)) ||
      (row.kind === 'label'
        ? !UUID_RE.test(row.targetId) || !LABELS.includes(row.label)
        : !POST_KINDS.includes(row.kind) || typeof row.body !== 'string' || typeof row.expectReply !== 'boolean')) {
    throw new Error('Invalid board record.');
  }
  return row;
}

function parseState(body: string): SubscriberState {
  const state: SubscriberState = JSON.parse(body);
  const { current } = state;
  if (current === null) return state;
  if (!Number.isFinite(current.updatedAt) || !current.cursors) throw new Error('Invalid board subscription.');
  state.current = { ...canonicalFollow(current), cursors: current.cursors, updatedAt: current.updatedAt };
  return state;
}

/**
 * The one form of a follow, checked where it is written and where it is read: kinds in `POST_KINDS` order,
 * no list when it names every kind, `passive` when it names none. Space members can edit the stored
 * document, so `kinds` may hold anything.
 */
function canonicalFollow(follow: Follow): Follow {
  if (follow.delivery === 'passive') return { delivery: 'passive' };
  if (follow.delivery !== 'wake') throw new Error('Invalid follow: delivery must be passive or wake.');
  if (follow.kinds === undefined) return { delivery: 'wake' };
  const named: unknown = follow.kinds;
  const kinds = Array.isArray(named) ? POST_KINDS.filter(kind => named.includes(kind)) : [];
  if (!kinds.length) return { delivery: 'passive' };
  return kinds.length === POST_KINDS.length ? { delivery: 'wake' } : { delivery: 'wake', kinds };
}

function compare(a: BoardRecord, b: BoardRecord) {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.senderId !== b.senderId) return a.senderId < b.senderId ? -1 : 1;
  return a.localSeq - b.localSeq;
}

async function retryConflict<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (err) {
      if (!(err && typeof err === 'object' && 'status' in err && err.status === 409) || attempt === 6) throw err;
    }
  }
}

/** One call's view of a gateway: each document listing and document is read once and shared. */
function readOnce(gateway: BoardGateway): BoardGateway {
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(key: unknown[], read: () => Promise<T>) => {
    const id = JSON.stringify(key);
    const shared = (reads.get(id) ?? read()) as Promise<T>;
    reads.set(id, shared);
    return shared;
  };
  return {
    getWhoami: () => gateway.getWhoami(),
    getSession: id => gateway.getSession(id),
    postMessage: (...args) => gateway.postMessage(...args),
    listContextSpaces: () => gateway.listContextSpaces(),
    createContextDocument: (...args) => gateway.createContextDocument(...args),
    updateContextDocument: (...args) => gateway.updateContextDocument(...args),
    listContextDocuments: (...args) => once(['list', ...args], () => gateway.listContextDocuments(...args)),
    getContextDocumentByPath: (...args) => once(['get', ...args], () => gateway.getContextDocumentByPath(...args)),
  };
}

export class ContextSpaceBoardStore {
  constructor(private readonly gateway: BoardGateway, private readonly idFactory: () => string) {}

  private async workstreamSpace(workstreamId: string) {
    const raw = await this.gateway.getSession(workstreamId);
    const lead = raw && classifySession(raw);
    return lead?.kind === 'orchestrator' && lead.workstreamId === workstreamId ? lead.spaceId : undefined;
  }

  async resolve(channel: ParsedChannel): Promise<Board | undefined> {
    const spaceId = channel.kind === 'ch'
      ? await this.topicSpace()
      : await this.workstreamSpace(channel.workstreamId);
    if (!spaceId && channel.kind === 'ws') throw new Error('Workstream has no accessible board space.');
    return spaceId ? { channelId: channel.id, spaceId } : undefined;
  }

  async writable(channel: ParsedChannel) {
    const board = await this.resolve(channel);
    if (!board) throw new Error(`Create an organization space named "${BOARD_SPACE_NAME}" before using topic channels.`);
    return board;
  }

  async requireHuman() {
    const actor = await this.gateway.getWhoami();
    if (actor.principalKind !== 'human' || !actor.userId?.trim()) {
      throw new Error('Human credentials required for this board operation.');
    }
    return actor.userId;
  }

  async postHuman(input: HumanPost) {
    const writerId = humanWriterId(await this.requireHuman());
    const channel = requireChannel(input.channel);
    const board = await this.writable(channel);
    const message = await this.appendMessage({
      ...board, senderId: writerId, senderLabel: 'human',
      kind: input.kind ?? 'finding', body: input.body, expectReply: false,
      ...(input.threadId !== undefined && { threadId: input.threadId }),
      ...(input.topic !== undefined && { topic: input.topic }),
    });
    if (input.wake !== true) return { message, deliveries: [] };
    return { message, ...await this.dispatch(board, channel, message, { kind: 'human', writerId }) };
  }

  async dispatch(
    board: Board, channel: ParsedChannel, message: BoardRecord, sender: BoardSender
  ): Promise<{ deliveries: DeliveryReceipt[]; wakeError?: string }> {
    try {
      return { deliveries: await this.notify(board, channel, message, sender) };
    } catch (err) {
      // The append already committed. A caller retrying the post would duplicate it.
      return { deliveries: [], wakeError: err instanceof Error ? err.message : String(err) };
    }
  }

  private async notify(board: Board, channel: ParsedChannel, message: BoardRecord, sender: BoardSender) {
    if (message.kind === 'label') return [];
    const subs = await this.listSubscribers(board, message.threadId);
    const sink = new DeliverySink(this.gateway);
    const results = await Promise.all(wakeFollowers(subs, message).map(async sessionId => {
      try {
        const raw = await this.gateway.getSession(sessionId);
        const recipient = raw && classifySession(raw);
        if (!recipient || recipient.sessionId !== sessionId || recipient.archived ||
            !authorize(recipient, 'read', channel).allowed) return null;
        return sink.deliver({
          messageId: message.id, channelId: channel.id, threadId: message.threadId ?? message.id,
          sender, recipient, body: message.body,
        });
      } catch (err) {
        return failedDelivery(message.id, sessionId, err);
      }
    }));
    return results.filter((r): r is DeliveryReceipt => r !== null);
  }

  async inspect(input: BoardPage) {
    const channel = requireChannel(input.channel);
    const board = await this.resolve(channel);
    const cursor = input.cursor ?? {};
    if (!board) return { channelId: channel.id, channel: undefined, messages: [], cursor, subscribers: [] };
    // The page, the subscribers and the channel record overlap in what they read.
    const view = new ContextSpaceBoardStore(readOnce(this.gateway), this.idFactory);
    const [page, subscribers, channels] = await Promise.all([
      view.page(board, input, cursor),
      view.subscribers(board, `${pathFor(channel.id)}subs/`),
      view.channels(board.spaceId, pathFor(channel.id)),
    ]);
    return { channelId: channel.id, channel: channels[0], subscribers, ...page };
  }

  private async topicSpace() {
    const matches = (await this.gateway.listContextSpaces())
      .filter(s => s.accessScope === 'organization' && s.name === BOARD_SPACE_NAME);
    if (matches.length > 1) {
      throw new Error(`Multiple organization spaces named "${BOARD_SPACE_NAME}". Rename all but one.`);
    }
    return matches[0]?.id;
  }

  private async document(spaceId: string, path: string) {
    const doc = await this.gateway.getContextDocumentByPath(spaceId, path);
    if (!doc) throw new Error(`Missing board document: ${path}`);
    return doc;
  }

  private async segments(board: Board, writer?: string) {
    const prefix = writersPath(board.channelId, writer);
    const docs = await this.gateway.listContextDocuments(board.spaceId, prefix);
    const logs = new Map<string, { path: string; start: number }[]>();
    for (const doc of docs) {
      const segment = decode(doc.path);
      if (segment?.type !== 'writers') continue;
      const entries = logs.get(segment.sessionId) ?? [];
      entries.push(segment);
      logs.set(segment.sessionId, entries);
    }
    for (const entries of logs.values()) entries.sort((a, b) => a.start - b.start);
    return logs;
  }

  private async records(board: Board, cursor: BoardCursor, limit: number, matches: (row: BoardRecord) => boolean, snapshot?: AgentWindow['snapshot']) {
    const writers = await this.segments(board);
    // Pin each writer at its last record, even when the first page fills before
    // reaching that segment. Reuse the tail on single-segment logs.
    const pin: BoardCursor | undefined = snapshot && !snapshot.through ? {} : undefined;
    if (snapshot && pin) snapshot.through = pin;
    const logs = await Promise.all(Array.from(writers, async ([writer, segments]) => {
      const tail = segments.at(-1)!;
      const pinned = pin ? await this.document(board.spaceId, tail.path) : undefined;
      if (pin && pinned) {
        const text = pinned.body.trimEnd();
        const row = parseRow(text.slice(text.lastIndexOf('\n') + 1));
        if (row.senderId !== writer) throw new Error('Invalid board writer.');
        pin[writer] = row.localSeq;
      }
      let next = (cursor[writer] ?? 0) + 1;
      const end = snapshot?.through ? snapshot.through[writer] ?? 0 : Infinity;
      if (next > end) return [];
      const entries: BoardRecord[] = [];
      for (const [i, segment] of segments.entries()) {
        if ((segments[i + 1]?.start ?? Infinity) <= next) continue;
        const { body } = segment === tail && pinned ? pinned : await this.document(board.spaceId, segment.path);
        const lines = body.trimEnd().split('\n');
        for (let j = Math.max(0, next - segment.start); j < lines.length; j++) {
          const row = parseRow(lines[j]!);
          if (row.senderId !== writer || row.localSeq !== next) {
            throw new Error('Non-contiguous board log.');
          }
          next++;
          if (matches(row)) entries.push(row);
          if (entries.length === limit || next > end) return entries;
        }
      }
      return entries;
    }));
    return logs.flat().sort(compare).slice(0, limit);
  }

  async appendMessage(input: AppendInput): Promise<BoardRecord> {
    const { senderId, senderLabel, channelId, spaceId } = input;
    if (input.kind !== 'label' && (typeof input.body !== 'string' || !input.body || input.body.length > 32_000)) {
      throw new Error('Board messages require 1 to 32000 characters.');
    }
    if (input.kind !== 'label' && input.topic !== undefined && (typeof input.topic !== 'string' || input.topic.length > 200)) {
      throw new Error('Board topics must be at most 200 characters.');
    }
    const targetId = input.kind === 'label' ? input.targetId : input.threadId;
    let target: BoardRecord | undefined;
    let afterThread = 0;
    if (targetId !== undefined) {
      // Causally later replies must sort after prior turns even on tied or skewed clocks.
      [target] = await this.records(input, {}, Infinity, row => {
        if (row.id === targetId || row.threadId === targetId) {
          afterThread = Math.max(afterThread, Date.parse(row.createdAt) + 1);
        }
        return row.id === targetId;
      });
      if (!target || target.kind === 'label') {
        throw new Error(`Target message "${targetId}" not found in ${channelId}.`);
      }
      if (input.kind !== 'label' && target.threadId) {
        throw new Error(`Cannot nest thread replies; reply to root message "${target.threadId}".`);
      }
    }
    const prefix = writersPath(channelId, senderId);
    return retryConflict(async () => {
      const tail = (await this.segments(input, senderId)).get(senderId)?.at(-1);
      const doc = tail && await this.document(spaceId, tail.path);
      const body = doc?.body.trimEnd() ?? '';
      const last = doc && parseRow(body.slice(body.lastIndexOf('\n') + 1));
      const localSeq = (last?.localSeq ?? 0) + 1;
      const createdAt = new Date(Math.max(
        Date.now(),
        last ? Date.parse(last.createdAt) : 0,
        afterThread
      )).toISOString();
      const message: BoardRecord = {
        id: this.idFactory(), localSeq, senderId, senderLabel, createdAt,
        ...(target ? { threadId: target.threadId ?? target.id } : {}),
        ...(input.kind === 'label'
          ? { kind: input.kind, targetId: input.targetId, label: input.label }
          : { kind: input.kind, body: input.body, expectReply: input.expectReply, ...(input.topic && { topic: input.topic }) }),
      };
      const line = JSON.stringify(message) + '\n';
      parseRow(line);
      if (doc && utf8Bytes(doc.body).length < ROTATE_AT) {
        await this.gateway.updateContextDocument(spaceId, doc.id, doc.version, body + '\n' + line);
      } else {
        await this.gateway.createContextDocument(spaceId, `${prefix}${localSeq}.jsonl`, line);
      }
      return message;
    });
  }

  private async subscriber<T>(
    input: Reader & { topic?: string },
    change: (state: SubscriberState) => Mutation<T> | Promise<Mutation<T>>
  ): Promise<T> {
    const { spaceId, channelId, threadId, sessionId } = input;
    const path = `${subsPath(channelId, threadId)}${sessionId}.json`;
    return retryConflict(async () => {
      const doc = await this.gateway.getContextDocumentByPath(spaceId, path);
      const state = doc ? parseState(doc.body) : { current: null, ...(input.topic && { topic: input.topic }) };
      const { value, write } = await change(state);
      if (write) {
        const body = JSON.stringify(state);
        if (doc) await this.gateway.updateContextDocument(spaceId, doc.id, doc.version, body);
        else await this.gateway.createContextDocument(spaceId, path, body);
      }
      return value;
    });
  }

  private async page(board: Board, input: Pick<BoardPage, 'kind' | 'threadId' | 'limit'>, from: BoardCursor,
    window?: AgentWindow) {
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
    const rows = await this.records(board, from, limit + (window ? 1 : 0), row =>
      (!input.threadId || input.threadId === row.id || input.threadId === row.threadId) &&
      (!input.kind || input.kind === row.kind), window?.snapshot
    );
    const messages = window ? rows.slice(0, window.take(rows, limit)) : rows;
    const cursor = { ...from };
    for (const row of messages) cursor[row.senderId] = row.localSeq;
    return { messages, cursor, ...(messages.length < rows.length && { more: true }) };
  }

  async readMessages(input: ReadInput, window?: AgentWindow) {
    const view = input.kind ?? 'all';
    const read = (from: BoardCursor) => this.page(input, input, from, window);
    if (input.cursor) return read(input.cursor);

    return this.subscriber(input, async ({ current }) => {
      if (window && !current) throw new Error('Follow this channel or thread first, or use board_read to preview.');
      const value = await read(current?.cursors[view] ?? {});
      if (!current || !value.messages.length) return { value, write: false };
      current.cursors[view] = value.cursor;
      current.updatedAt = Date.now();
      return { value, write: true };
    });
  }

  async upsertSubscription(reader: Reader & { topic?: string }, follow: Follow): Promise<Subscription> {
    const next = canonicalFollow(follow);
    return this.subscriber(reader, state => {
      const write = !state.current || JSON.stringify(canonicalFollow(state.current)) !== JSON.stringify(next);
      if (write) state.current = { ...next, cursors: state.current?.cursors ?? {}, updatedAt: Date.now() };
      const { sessionId, channelId, threadId = '' } = reader;
      return { value: { ...state.current!, sessionId, channelId, threadId }, write };
    });
  }

  removeSubscription(input: Reader) {
    return this.subscriber(input, state => {
      const removed = !!state.current;
      state.current = null;
      return { value: removed, write: removed };
    });
  }

  private async subscriptionDocs(spaceId: string, prefix: string) {
    const docs = await this.gateway.listContextDocuments(spaceId, prefix, 'body');
    return docs.flatMap(({ path, body, createdAt }) => {
      const owner = decode(path);
      if (owner?.type !== 'subs') return [];
      if (body === undefined) throw new Error(`Missing subscription body: ${path}`);
      return [{ ...parseState(body), ...owner, createdAt: Date.parse(createdAt) }];
    });
  }

  private async subscribers(board: Board, prefix: string) {
    const docs = await this.subscriptionDocs(board.spaceId, prefix);
    return docs.flatMap(({ current, sessionId, channelId, threadId }) =>
      current ? [{ ...current, sessionId, channelId, threadId }] : []
    );
  }

  async listSubscribers(board: Board, threadId?: string) {
    const scopes = threadId ? ['', threadId] : [''];
    const results = await Promise.all(scopes.map(scope => this.subscribers(board, subsPath(board.channelId, scope))));
    return results.flat();
  }

  /** Every listed channel with the space it was read from, in `list` order. */
  async index(workstreamIds: string[] = [], includeTopics = true) {
    const read = async (spaceId: string | undefined, prefix: string) =>
      spaceId ? (await this.channels(spaceId, prefix)).map(channel => ({ channel, spaceId })) : [];
    const results = await Promise.all([
      ...workstreamIds.map(async id => {
        const channel = requireChannel(workstreamChannelId(id));
        return read(await this.workstreamSpace(id), pathFor(channel.id));
      }),
      includeTopics ? this.topicSpace().then(org => read(org, CHANNEL_PREFIX)) : [],
    ]);
    return results.flat().sort((a, b) =>
      b.channel.createdAt - a.channel.createdAt || a.channel.id.localeCompare(b.channel.id)
    );
  }

  async list(workstreamIds?: string[], includeTopics?: boolean) {
    return (await this.index(workstreamIds, includeTopics)).map(entry => entry.channel);
  }

  private async channels(spaceId: string, prefix: string): Promise<ChannelRecord[]> {
    const channels = new Map<ChannelId, ChannelRecord>();
    const docs = await this.gateway.listContextDocuments(spaceId, prefix);
    const subPrefixes = new Set<string>();
    const roots: Promise<ChannelRecord>[] = [];
    for (const { path, createdAt } of docs) {
      const key = decode(path);
      if (!key || (prefix === CHANNEL_PREFIX && !key.channelId.startsWith('ch:'))) continue;
      const { channelId: id, sessionId: createdBy } = key;
      if (key.type === 'subs') subPrefixes.add(`${pathFor(id)}subs/`);
      else if (key.start === 1) {
        roots.push(this.document(spaceId, path).then(({ body }) => {
          const first = parseRow(body.split('\n', 1)[0]!);
          const topic = first.kind !== 'label' && first.topic;
          return { id, createdBy, createdAt: Date.parse(createdAt), ...(topic && { topic }) };
        }));
      }
    }
    const [writers, readers] = await Promise.all([
      Promise.all(roots),
      Promise.all(Array.from(subPrefixes, path => this.subscriptionDocs(spaceId, path))),
    ]);
    const origins = writers.concat(readers.flat().map(({ channelId: id, sessionId: createdBy, createdAt, topic }) =>
      ({ id, createdBy, createdAt, ...(topic && { topic }) })
    ));
    for (const origin of origins.sort((a, b) =>
      a.createdAt - b.createdAt || a.createdBy.localeCompare(b.createdBy)
    )) {
      const existing = channels.get(origin.id);
      if (!existing) channels.set(origin.id, origin);
      else if (origin.topic) existing.topic ??= origin.topic;
    }
    return [...channels.values()];
  }
}
