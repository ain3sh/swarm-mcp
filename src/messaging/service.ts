import { randomUUID } from 'node:crypto';

import type { IdentityResolver } from '../core/identity.js';
import { authorize, canUseTopics } from '../core/policy.js';
import {
  UUID_RE,
  normalizeSessionId,
  type BoardLabel,
  type PostKind,
  type PolicyAction,
  type ParsedChannel,
  type DeliveryMode,
  type SessionIdentity,
  type SwarmPolicyConfig,
} from '../core/types.js';
import {
  Bookmarks, pageSize, project, projectChannel, type BrowsePage, type ListedChannel,
} from './board-pages.js';
import { prepareAttachments } from './attachments.js';
import { requireChannel, type BoardPage, type ContextSpaceBoardStore } from './board-store.js';
import type { DeliverySink } from './envelope.js';

export interface SendMessageInput {
  callerId: string;
  to: string;
  body: string;
  attachments?: string[];
}

interface PostInput {
  callerId: string;
  channel: string;
  body: string;
  kind?: PostKind;
  threadId?: string;
  topic?: string;
}

function senderLabelFor(session: SessionIdentity): string {
  return `${session.kind}:${session.title}`;
}

export class SwarmMessagingService {
  constructor(
    private readonly identity: IdentityResolver,
    private readonly boardStore: ContextSpaceBoardStore,
    private readonly delivery: DeliverySink,
    private readonly policyConfig: SwarmPolicyConfig
  ) {}

  private async boardCaller(callerId: string) {
    const caller = await this.identity.resolve(callerId, { fresh: true });
    if (!caller || caller.archived) throw new Error('Boards require an active session.');
    return caller;
  }

  private authorizeBoard(caller: SessionIdentity, channel: ParsedChannel, action: PolicyAction) {
    const decision = authorize(caller, action, channel, this.policyConfig);
    if (!decision.allowed) throw new Error(`Policy denied: ${decision.reason}`);
    return channel;
  }

  private writableBoard(caller: SessionIdentity, channel: ParsedChannel, action: 'post' | 'subscribe') {
    return this.boardStore.writable(this.authorizeBoard(caller, channel, action));
  }

  async sendMessage(input: SendMessageInput) {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const rawTarget = normalizeSessionId(input.to);

    if (!UUID_RE.test(rawTarget)) throw new Error('Invalid target. Provide a recipient session UUID.');
    const peer = await this.identity.resolveRequired(rawTarget, 'Recipient');
    const decision = authorize(caller, 'post', { kind: 'dm', peer }, this.policyConfig);
    if (!decision.allowed) {
      throw new Error(`Policy denied: ${decision.reason}`);
    }
    const messageId = randomUUID();
    const receipt = await this.delivery.deliver({
      messageId,
      sender: caller,
      recipient: peer,
      body: input.body,
      ...(input.attachments && { attachments: (text: string) => prepareAttachments(input.attachments!, text) }),
    });
    if (receipt.status === 'failed') {
      throw new Error(
        `Failed to deliver message to "${peer.title}" (${peer.sessionId}): ${receipt.error}`
      );
    }
    return {
      droidMessageId: receipt.droidMessageId,
      recipientId: peer.sessionId,
      recipientTitle: peer.title,
      recipientKind: peer.kind,
      ...(receipt.recipientStatus ? { recipientStatus: receipt.recipientStatus } : {}),
    };
  }

  async post(input: PostInput) {
    const caller = await this.boardCaller(input.callerId);
    const channel = requireChannel(input.channel);
    const board = await this.writableBoard(caller, channel, 'post');
    const stored = await this.boardStore.appendMessage({
      ...board,
      kind: input.kind ?? 'finding',
      senderId: caller.sessionId,
      senderLabel: senderLabelFor(caller),
      body: input.body,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      expectReply: false,
      ...(input.topic ? { topic: input.topic } : {}),
    });

    return {
      messageId: stored.id,
      ...await this.boardStore.dispatch(board, channel, stored, caller),
    };
  }

  private readonly bookmarks = new Bookmarks();

  /** A bookmark resumes only against the space it was read from. */
  private async sameSource(channel: ParsedChannel, spaceId: string) {
    const board = await this.boardStore.resolve(channel);
    if (board?.spaceId !== spaceId) throw new Error('Board changed. Start this view again without cursor.');
    return board;
  }

  async browse(callerId: string, input: Omit<BoardPage, 'channel' | 'cursor'> & { channel?: string; cursor?: string }) {
    const view = input.cursor ? this.bookmarks.get(callerId, input.cursor) : input;
    const caller = await this.boardCaller(callerId);
    const next = randomUUID();
    if (!('channel' in view) || !view.channel) {
      const resumed = 'channels' in view;
      const channels = resumed ? view.channels : await this.listChannels(caller);
      // Every topic is read from one space; a workstream channel from its own.
      const sources = new Map(channels.map(item => {
        const channel = this.authorizeBoard(caller, requireChannel(item.channel), 'read');
        return [channel.kind === 'ch' ? 'ch' : channel.id, [channel, item.spaceId]] as const;
      }));
      if (resumed) await Promise.all(Array.from(sources.values(), source => this.sameSource(...source)));
      const limit = view.limit ?? 10;
      const count = pageSize(channels, limit, 'channels', next, projectChannel);
      return {
        channels: channels.slice(0, count).map(projectChannel),
        ...(count < channels.length && this.bookmarks.save(callerId, { channels: channels.slice(count), limit }, next)),
      };
    }

    const channel = this.authorizeBoard(caller, requireChannel(view.channel), 'read');
    const board = 'snapshot' in view
      ? await this.sameSource(channel, view.spaceId)
      : await this.boardStore.resolve(channel);
    if (!board) return { messages: [] };
    const page: BrowsePage = 'snapshot' in view ? view : {
      ...input, spaceId: board.spaceId, channel: view.channel, limit: input.limit ?? 10, cursor: {}, snapshot: {},
    };
    const result = await this.boardStore.readMessages({ ...board, sessionId: callerId, ...page }, {
      snapshot: page.snapshot,
      take: (rows, limit) => pageSize(rows, limit, 'messages', next, project),
    });
    return {
      messages: result.messages.map(project),
      ...(result.more && this.bookmarks.save(callerId, { ...page, cursor: result.cursor }, next)),
    };
  }

  async inbox(callerId: string, input: Omit<BoardPage, 'cursor'>) {
    const caller = await this.boardCaller(callerId);
    const channel = this.authorizeBoard(caller, requireChannel(input.channel), 'read');
    const board = await this.boardStore.resolve(channel);
    if (!board) throw new Error('Follow this channel or thread first, or use board_read to preview.');
    const result = await this.boardStore.readMessages({
      ...board, sessionId: callerId, ...input, limit: input.limit ?? 10,
    }, { take: (rows, limit) => pageSize(rows, limit, 'messages', undefined, project) });
    return { messages: result.messages.map(project), ...(result.more && { more: true }) };
  }

  async labelMessage(callerId: string, channel: string, targetId: string, label: BoardLabel) {
    const caller = await this.boardCaller(callerId);
    const board = await this.writableBoard(caller, requireChannel(channel), 'post');
    return this.boardStore.appendMessage({
      ...board, senderId: caller.sessionId, senderLabel: senderLabelFor(caller), kind: 'label', targetId, label,
    });
  }

  async follow(callerId: string, channel: string, delivery: DeliveryMode | 'off', threadId?: string) {
    const caller = await this.boardCaller(callerId);
    const board = await this.writableBoard(caller, requireChannel(channel), 'subscribe');
    const reader = { ...board, sessionId: callerId, ...(threadId && { threadId }) };
    if (delivery === 'off') await this.boardStore.removeSubscription(reader);
    else await this.boardStore.upsertSubscription({ ...reader, delivery });
    return { delivery };
  }

  private async listChannels(caller: SessionIdentity): Promise<ListedChannel[]> {
    const includeTopics = canUseTopics(caller, this.policyConfig);
    const { workstreamId } = caller;
    const workstreams = workstreamId && authorize(caller, 'read', { kind: 'ws', workstreamId }, this.policyConfig).allowed
      ? [workstreamId] : [];
    if (!workstreams.length && !includeTopics) throw new Error('No board access for this session.');
    return (await this.boardStore.index(workstreams, includeTopics))
      .map(({ channel: { id, topic }, spaceId }) => ({ channel: id, spaceId, ...(topic && { topic }) }));
  }
}
