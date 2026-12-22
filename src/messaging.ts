import { randomUUID } from 'node:crypto';

import { resolveEffectiveSubscribers, type BoardStore } from './board.js';
import { parseSwarmEnvelope, type DeliverySink } from './delivery.js';
import type { FactoryGateway, RawMessage } from './factory-client.js';
import type { IdentityResolver } from './identity.js';
import { authorize } from './policy.js';
import {
  dmChannelId,
  isUuid,
  parseChannelId,
  type BoardMessage,
  type ChannelId,
  type ChannelRecord,
  type DeliveryMode,
  type DeliveryReceipt,
  type SessionIdentity,
  type Subscription,
  type SwarmPolicyConfig,
} from './types.js';

export interface SendMessageInput {
  callerId: string;
  /** Target session UUID (DM under Rules 0/1/2) or channel ID (`ws:<id>` / `ch:<slug>`). */
  to: string;
  body: string;
  threadId?: string;
  expectReply?: boolean;
  force?: boolean;
  topic?: string;
}

export interface SendMessageOutput {
  messageId: string;
  channelId: ChannelId;
  threadId?: string;
  seq?: number;
  deliveries: DeliveryReceipt[];
}

export interface ReadMessagesInput {
  callerId: string;
  /** Peer session UUID or channel ID (`ws:<id>` / `ch:<slug>` / `dm:<a>:<b>`). */
  target: string;
  threadId?: string;
  afterSeq?: number;
  limit?: number;
}

export interface ReadMessagesOutput {
  channelId: ChannelId;
  messages: Array<{
    id: string;
    seq?: number;
    threadId?: string;
    senderId: string;
    senderLabel: string;
    body: string;
    createdAt: number;
  }>;
  cursorSeq?: number;
}

export interface SubscribeChannelInput {
  callerId: string;
  channel: string;
  threadId?: string;
  delivery: DeliveryMode;
  topic?: string;
}

function extractMessageText(msg: RawMessage): string {
  return msg.content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('\n')
    .trim();
}

function senderLabelFor(session: SessionIdentity): string {
  return `${session.kind}:${session.title}`;
}

export class SwarmMessagingService {
  constructor(
    private readonly gateway: FactoryGateway,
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
    const expectReply = input.expectReply ?? true;
    const rawTarget = input.to.trim();

    // Case 1: Session UUID -> 1:1 DM channel governed by Rules 0 / 1 / 2.
    if (isUuid(rawTarget)) {
      const peer = await this.identity.resolveRequired(rawTarget, 'Recipient');
      const decision = authorize(caller, 'post', { kind: 'dm', peer }, this.policyConfig);
      if (!decision.allowed) {
        throw new Error(`Policy denied: ${decision.reason}`);
      }
      const channelId = dmChannelId(caller.sessionId, peer.sessionId);
      const messageId = randomUUID();
      const threadId = input.threadId ?? messageId;
      const receipt = await this.delivery.deliver({
        messageId,
        channelId,
        threadId,
        sender: caller,
        recipient: peer,
        body: input.body,
        expectReply,
        ...(input.force !== undefined ? { force: input.force } : {}),
      });
      return {
        messageId,
        channelId,
        threadId,
        deliveries: [receipt],
      };
    }

    // Case 2: Canonical channel ID (`ws:<id>` or `ch:<slug>`).
    const parsed = parseChannelId(rawTarget);
    if (!parsed) {
      throw new Error(
        `Invalid target "${input.to}". Provide a recipient session UUID, ws:<workstreamId>, or ch:<topic>.`
      );
    }

    if (parsed.kind === 'dm') {
      const callerLower = caller.sessionId.toLowerCase();
      if (!parsed.participants.includes(callerLower)) {
        throw new Error(`Policy denied: caller ${caller.sessionId} is not a participant of ${parsed.id}.`);
      }
      const other = parsed.participants.find((id) => id !== callerLower);
      if (!other) {
        throw new Error('Cannot send to a DM channel with yourself.');
      }
      return this.sendMessage({ ...input, to: other });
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
            expectReply,
            ...(input.force !== undefined ? { force: input.force } : {}),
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

    // Peer session UUID or dm:* channel -> read DM exchange from cloud transcripts.
    let dmPeerId: string | undefined;
    if (isUuid(rawTarget)) {
      dmPeerId = rawTarget;
    } else {
      const parsed = parseChannelId(rawTarget);
      if (parsed?.kind === 'dm') {
        const callerLower = caller.sessionId.toLowerCase();
        if (!parsed.participants.includes(callerLower)) {
          throw new Error(`Policy denied: caller ${caller.sessionId} is not a participant of ${parsed.id}.`);
        }
        dmPeerId = parsed.participants.find((id) => id !== callerLower);
      }
    }

    if (dmPeerId) {
      const peer = await this.identity.resolveRequired(dmPeerId, 'Peer');
      const decision = authorize(caller, 'read', { kind: 'dm', peer }, this.policyConfig);
      if (!decision.allowed) {
        throw new Error(`Policy denied: ${decision.reason}`);
      }
      const channelId = dmChannelId(caller.sessionId, peer.sessionId);
      const [callerPage, peerPage] = await Promise.all([
        this.gateway.getMessages(caller.sessionId, { role: 'user', limit: 100 }),
        this.gateway.getMessages(peer.sessionId, { role: 'user', limit: 100 }),
      ]);

      const collected: ReadMessagesOutput['messages'] = [];
      const seen = new Set<string>();
      const ingest = (msgs: RawMessage[], expectedSender: SessionIdentity) => {
        for (const msg of msgs) {
          const text = extractMessageText(msg);
          const env = parseSwarmEnvelope(text);
          const fromMatches =
            env?.fromSessionId.toLowerCase() === expectedSender.sessionId.toLowerCase() ||
            msg.sender?.sessionId?.toLowerCase() === expectedSender.sessionId.toLowerCase();
          if (!fromMatches) continue;
          if (env && env.channelId.toLowerCase() !== channelId.toLowerCase()) continue;
          if (input.threadId && env?.threadId !== input.threadId) continue;
          const dedupeKey = env?.messageId ?? msg.id;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          collected.push({
            id: dedupeKey,
            ...(env?.threadId ? { threadId: env.threadId } : {}),
            senderId: expectedSender.sessionId,
            senderLabel: senderLabelFor(expectedSender),
            body: env ? env.body : text,
            createdAt: msg.createdAt ?? 0,
          });
        }
      };

      ingest(callerPage.messages, peer);
      ingest(peerPage.messages, caller);
      collected.sort((a, b) => a.createdAt - b.createdAt);
      return {
        channelId,
        messages: collected.slice(-limit),
      };
    }

    // Channel board read (`ws:*` or `ch:*`).
    const parsed = parseChannelId(rawTarget);
    if (!parsed || parsed.kind === 'dm') {
      throw new Error(
        `Invalid target "${input.target}". Provide a peer session UUID, ws:<workstreamId>, or ch:<topic>.`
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
        createdAt: m.createdAt,
      })),
      cursorSeq: maxSeq ?? afterSeq,
    };
  }

  async subscribeChannel(input: SubscribeChannelInput): Promise<Subscription> {
    const caller = await this.identity.resolveRequired(input.callerId, 'Caller');
    const parsed = parseChannelId(input.channel.trim());
    if (!parsed || parsed.kind === 'dm') {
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
    if (!parsed || parsed.kind === 'dm') {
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
      if (!parsed || parsed.kind === 'dm') return false;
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
