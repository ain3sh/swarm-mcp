import { randomUUID } from 'node:crypto';

import type { IdentityResolver } from '../core/identity.js';
import { authorize } from '../core/policy.js';
import {
  formatIsoTimestamp,
  isUuid,
  normalizeSessionId,
  parseChannelId,
  type BoardMessage,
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
import { resolveEffectiveSubscribers, type BoardStore } from './board-store.js';
import type { DeliverySink } from './envelope.js';

export interface SendMessageInput {
  callerId: string;
  /** Target session UUID (1:1 DM) or board channel ID (`ws:<id>` / `ch:<slug>`). */
  to: string;
  body: string;
  attachments?: string[];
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
  seq?: number;
  deliveries: DeliveryReceipt[];
}

export interface ReadMessagesInput {
  callerId: string;
  /** Board channel ID (`ws:<id>` or `ch:<slug>`). */
  target: string;
  threadId?: string;
  afterSeq?: number;
  limit?: number;
}

export interface ReadMessagesOutput {
  channelId: ChannelId;
  messages: Array<{
    id: string;
    seq: number;
    threadId?: string;
    senderId: string;
    senderLabel: string;
    body: string;
    createdAt: string;
  }>;
  cursorSeq: number;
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
    private readonly boardStore: BoardStore,
    private readonly delivery: DeliverySink,
    private readonly policyConfig: SwarmPolicyConfig
  ) {}

  private async resolveSpaceHintForChannel(
    channelId: ChannelId,
    caller: SessionIdentity
  ): Promise<string | undefined> {
    const parsed = parseChannelId(channelId);
    if (parsed?.kind !== 'ws') return undefined;
    if (caller.spaceId && (caller.workstreamId ?? caller.sessionId).toLowerCase() === parsed.workstreamId) {
      return caller.spaceId;
    }
    const ws = await this.identity.resolve(parsed.workstreamId);
    return ws?.spaceId;
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageOutput> {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const rawTarget = normalizeSessionId(input.to);

    // Case 1: Session UUID (or Factory session URL) -> 1:1 DM.
    if (isUuid(rawTarget)) {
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
        ...(input.attachments && { attachments: input.attachments }),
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

    // Case 2: Board channel ID (`ws:<id>` or `ch:<slug>`).
    const parsed = parseChannelId(rawTarget);
    if (!parsed) {
      throw new Error(
        this.policyConfig.enableBoards
          ? `Invalid target "${input.to}". Provide a recipient session UUID, ws:<workstreamId>, or ch:<topic>.`
          : `Invalid target "${input.to}". Provide a recipient session UUID.`
      );
    }

    const decision = authorize(
      caller,
      'post',
      parsed.kind === 'ws'
        ? { kind: 'ws', workstreamId: parsed.workstreamId }
        : { kind: 'ch', slug: parsed.slug },
      this.policyConfig
    );
    if (!decision.allowed) {
      throw new Error(`Policy denied: ${decision.reason}`);
    }

    if (input.attachments) {
      throw new Error('Board channels do not support attachments. Send a direct message instead.');
    }

    const expectReply = input.expectReply ?? true;
    const spaceIdHint = await this.resolveSpaceHintForChannel(parsed.id, caller);
    const stored: BoardMessage = await this.boardStore.appendMessage({
      channelId: parsed.id,
      senderId: caller.sessionId,
      senderLabel: senderLabelFor(caller),
      body: input.body,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      expectReply,
      ...(input.topic ? { topic: input.topic } : {}),
      ...(spaceIdHint ? { spaceIdHint } : {}),
    });

    // Replying to a thread (or starting one with expectReply) auto-subscribes the
    // author to that thread with `wake` so follow-ups reach participants without
    // waking passive readers of the parent channel.
    const effectiveThreadId = stored.threadId ?? stored.id;
    if (stored.threadId || expectReply) {
      await this.boardStore.upsertSubscription({
        channelId: parsed.id,
        threadId: effectiveThreadId,
        sessionId: caller.sessionId,
        delivery: 'wake',
        ...(spaceIdHint ? { spaceIdHint } : {}),
      });
    }

    // Fan out wakes ONLY to subscribers whose effective delivery mode is 'wake'.
    const subs = await this.boardStore.listSubscribers(parsed.id, {
      ...(stored.threadId ? { threadId: stored.threadId } : {}),
      ...(spaceIdHint ? { spaceIdHint } : {}),
    });
    const targets = resolveEffectiveSubscribers(
      subs,
      stored.threadId,
      caller.sessionId
    ).filter((t) => t.delivery === 'wake');

    const deliveries = (
      await Promise.all(
        targets.map(async (target) => {
          const recipient = await this.identity.resolve(target.sessionId);
          if (!recipient || recipient.archived) return null;
          return this.delivery.deliver({
            messageId: stored.id,
            channelId: parsed.id,
            threadId: effectiveThreadId,
            sender: caller,
            recipient,
            body: stored.body,
          });
        })
      )
    ).filter((r): r is DeliveryReceipt => r !== null);

    return {
      messageId: stored.id,
      channelId: parsed.id,
      threadId: effectiveThreadId,
      seq: stored.seq,
      deliveries,
    };
  }

  async readMessages(input: ReadMessagesInput): Promise<ReadMessagesOutput> {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const rawTarget = input.target.trim();
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);

    const parsed = parseChannelId(rawTarget);
    if (!parsed) {
      throw new Error(
        `Invalid target "${input.target}". Provide a board channel ID: ws:<workstreamId> or ch:<topic>.`
      );
    }
    const decision = authorize(
      caller,
      'read',
      parsed.kind === 'ws'
        ? { kind: 'ws', workstreamId: parsed.workstreamId }
        : { kind: 'ch', slug: parsed.slug },
      this.policyConfig
    );
    if (!decision.allowed) {
      throw new Error(`Policy denied: ${decision.reason}`);
    }

    const spaceIdHint = await this.resolveSpaceHintForChannel(parsed.id, caller);
    let afterSeq = input.afterSeq;
    if (afterSeq === undefined) {
      const sub = await this.boardStore.getSubscription(parsed.id, caller.sessionId, {
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(spaceIdHint ? { spaceIdHint } : {}),
      });
      afterSeq = sub?.cursorSeq ?? 0;
    }

    const msgs = await this.boardStore.readMessages({
      channelId: parsed.id,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      afterSeq,
      limit,
      ...(spaceIdHint ? { spaceIdHint } : {}),
    });

    const maxSeq = msgs.at(-1)?.seq;
    if (maxSeq !== undefined) {
      await this.boardStore.advanceCursor(parsed.id, caller.sessionId, maxSeq, {
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(spaceIdHint ? { spaceIdHint } : {}),
      });
    }

    return {
      channelId: parsed.id,
      messages: msgs.map((m) => ({
        id: m.id,
        seq: m.seq,
        ...(m.threadId ? { threadId: m.threadId } : {}),
        senderId: m.senderId,
        senderLabel: m.senderLabel,
        body: m.body,
        createdAt: formatIsoTimestamp(m.createdAt),
      })),
      cursorSeq: maxSeq ?? afterSeq,
    };
  }

  async subscribeChannel(input: SubscribeChannelInput): Promise<Subscription> {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const parsed = parseChannelId(input.channel.trim());
    if (!parsed) {
      throw new Error(`Invalid channel "${input.channel}". Use ws:<workstreamId> or ch:<topic>.`);
    }
    const decision = authorize(
      caller,
      'subscribe',
      parsed.kind === 'ws'
        ? { kind: 'ws', workstreamId: parsed.workstreamId }
        : { kind: 'ch', slug: parsed.slug },
      this.policyConfig
    );
    if (!decision.allowed) {
      throw new Error(`Policy denied: ${decision.reason}`);
    }
    const spaceIdHint = await this.resolveSpaceHintForChannel(parsed.id, caller);
    return this.boardStore.upsertSubscription({
      channelId: parsed.id,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      sessionId: caller.sessionId,
      delivery: input.delivery,
      ...(input.topic ? { topic: input.topic } : {}),
      ...(spaceIdHint ? { spaceIdHint } : {}),
    });
  }

  async unsubscribeChannel(
    callerId: string,
    channel: string,
    threadId?: string
  ): Promise<boolean> {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const parsed = parseChannelId(channel.trim());
    if (!parsed) {
      throw new Error(`Invalid channel "${channel}". Use ws:<workstreamId> or ch:<topic>.`);
    }
    const spaceIdHint = await this.resolveSpaceHintForChannel(parsed.id, caller);
    return this.boardStore.removeSubscription(parsed.id, caller.sessionId, {
      ...(threadId ? { threadId } : {}),
      ...(spaceIdHint ? { spaceIdHint } : {}),
    });
  }

  async listChannels(callerId: string): Promise<ChannelRecord[]> {
    const caller = await this.identity.resolveRequired(callerId, 'Caller');
    const spaceIds: string[] = [];
    if (caller.spaceId) spaceIds.push(caller.spaceId);
    else if (caller.workstreamId) {
      const ws = await this.identity.resolve(caller.workstreamId);
      if (ws?.spaceId) spaceIds.push(ws.spaceId);
    }
    const all = await this.boardStore.listChannels({ spaceIds });
    return all.filter((ch) => {
      const parsed = parseChannelId(ch.id);
      if (!parsed) return false;
      const decision = authorize(
        caller,
        'read',
        parsed.kind === 'ws'
          ? { kind: 'ws', workstreamId: parsed.workstreamId }
          : { kind: 'ch', slug: parsed.slug },
        this.policyConfig
      );
      return decision.allowed;
    });
  }
}
