import { randomUUID } from 'node:crypto';

import type { IdentityResolver } from '../core/identity.js';
import { authorize, canUseTopics } from '../core/policy.js';
import {
  UUID_RE,
  normalizeSessionId,
  type BoardCursor,
  type BoardRecord,
  type BoardLabel,
  type PostKind,
  type PolicyAction,
  type ParsedChannel,
  type ChannelId,
  type ChannelRecord,
  type DeliveryMode,
  type DeliveryReceipt,
  type SessionIdentity,
  type SessionKind,
  type SessionStatus,
  type Subscription,
  type SwarmPolicyConfig,
} from '../core/types.js';
import { prepareAttachments } from './attachments.js';
import { requireChannel, type BoardPage, type ContextSpaceBoardStore } from './board-store.js';
import type { DeliverySink } from './envelope.js';

export interface SendMessageInput {
  callerId: string;
  /** Target session UUID (1:1 DM) or board channel ID (`ws:<id>` / `ch:<slug>`). */
  to: string;
  body: string;
  attachments?: string[];
  kind?: PostKind;
  threadId?: string;
  expectReply?: boolean;
  topic?: string;
}

export interface SendMessageOutput {
  messageId: string;
  droidMessageId?: string;
  recipientId?: string;
  recipientTitle?: string;
  recipientKind?: SessionKind;
  recipientStatus?: SessionStatus;
  channelId?: ChannelId;
  threadId?: string;
  localSeq?: number;
  deliveries: DeliveryReceipt[];
  wakeError?: string;
}

export interface ReadMessagesInput {
  callerId: string;
  /** Board channel ID (`ws:<id>` or `ch:<slug>`). */
  target: string;
  threadId?: string;
  cursor?: BoardCursor;
  kind?: BoardRecord['kind'];
  limit?: number;
}

export interface SubscribeChannelInput {
  callerId: string;
  channel: string;
  threadId?: string;
  delivery: DeliveryMode;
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

  private authorizeBoard(caller: SessionIdentity, channel: ParsedChannel, action: PolicyAction) {
    const decision = authorize(caller, action, channel, this.policyConfig);
    if (!decision.allowed) throw new Error(`Policy denied: ${decision.reason}`);
    return channel;
  }

  private writableBoard(caller: SessionIdentity, channel: ParsedChannel, action: 'post' | 'subscribe') {
    return this.boardStore.writable(this.authorizeBoard(caller, channel, action));
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageOutput> {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const rawTarget = normalizeSessionId(input.to);

    // Case 1: Session UUID (or Factory session URL) -> 1:1 DM.
    if (UUID_RE.test(rawTarget)) {
      if (input.kind) throw new Error('Record kinds apply only to board posts.');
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
        messageId,
        droidMessageId: receipt.droidMessageId,
        recipientId: peer.sessionId,
        recipientTitle: peer.title,
        recipientKind: peer.kind,
        ...(receipt.recipientStatus ? { recipientStatus: receipt.recipientStatus } : {}),
        deliveries: [receipt],
      };
    }

    const channel = requireChannel(rawTarget, this.policyConfig.enableBoards
      ? 'a recipient session UUID, ws:<workstreamId>, or ch:<topic>'
      : 'a recipient session UUID');
    if (input.attachments) {
      throw new Error('Board channels do not support attachments. Send a direct message instead.');
    }

    const board = await this.writableBoard(caller, channel, 'post');
    const stored = await this.boardStore.appendMessage({
      ...board,
      kind: input.kind ?? 'finding',
      senderId: caller.sessionId,
      senderLabel: senderLabelFor(caller),
      body: input.body,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      expectReply: input.expectReply ?? false,
      ...(input.topic ? { topic: input.topic } : {}),
    });

    // Replies always wake. Explicit false on a root opts out of the passive cursor.
    const subscribe = stored.threadId || input.expectReply ? 'wake' : input.expectReply === false ? undefined : 'passive';
    return {
      messageId: stored.id,
      channelId: board.channelId,
      threadId: stored.threadId ?? stored.id,
      localSeq: stored.localSeq,
      ...await this.boardStore.dispatch(board, channel, stored, caller, subscribe),
    };
  }

  async inspectChannel(callerId: string, input: BoardPage) {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    this.authorizeBoard(caller, requireChannel(input.channel), 'read');
    return this.boardStore.inspect(input);
  }

  async readMessages({ callerId, target, ...options }: ReadMessagesInput) {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const channel = this.authorizeBoard(caller, requireChannel(target), 'read');
    const board = await this.boardStore.resolve(channel);
    if (!board) return { channelId: channel.id, messages: [], cursor: options.cursor ?? {} };
    const page = await this.boardStore.readMessages({ ...board, sessionId: caller.sessionId, ...options });
    return { channelId: channel.id, ...page };
  }

  async labelMessage(callerId: string, channel: string, targetId: string, label: BoardLabel) {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const board = await this.writableBoard(caller, requireChannel(channel), 'post');
    return this.boardStore.appendMessage({
      ...board, senderId: caller.sessionId, senderLabel: senderLabelFor(caller), kind: 'label', targetId, label,
    });
  }

  async subscribeChannel({ callerId, channel, ...options }: SubscribeChannelInput): Promise<Subscription> {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const board = await this.writableBoard(caller, requireChannel(channel), 'subscribe');
    return this.boardStore.upsertSubscription({ ...board, sessionId: caller.sessionId, ...options });
  }

  async unsubscribeChannel(callerId: string, channel: string, threadId?: string): Promise<boolean> {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const board = await this.writableBoard(caller, requireChannel(channel), 'subscribe');
    return this.boardStore.removeSubscription({ ...board, sessionId: caller.sessionId, ...(threadId ? { threadId } : {}) });
  }

  async listChannels(callerId: string): Promise<ChannelRecord[]> {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const includeTopics = canUseTopics(caller, this.policyConfig);
    const { workstreamId } = caller;
    const workstreams = workstreamId && authorize(caller, 'read', { kind: 'ws', workstreamId }, this.policyConfig).allowed
      ? [workstreamId] : [];
    return this.boardStore.list(workstreams, includeTopics);
  }
}
