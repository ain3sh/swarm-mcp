import type { FactoryGateway, PostMessageParams } from '../core/gateway.js';
import { formatIsoTimestamp, type ChannelId, type DeliveryReceipt, type SessionIdentity } from '../core/types.js';
export type BoardSender = SessionIdentity | { kind: 'human'; writerId: string };

export interface DeliverInput {
  messageId: string;
  channelId?: ChannelId;
  threadId?: string;
  sender: BoardSender;
  recipient: SessionIdentity;
  body: string;
  attachments?: (text: string) => Promise<Pick<PostMessageParams, 'images' | 'files'>>;
}

/**
 * Formats a self-contained header so even a cold-woken recipient (whose deferred
 * swarm tools are not yet loaded) knows how to reply and avoids
 * dead-end plain-text replies or FYI ping-pong loops.
 */
export function formatSwarmEnvelope(input: {
  channelId?: ChannelId;
  threadId?: string;
  senderId: string;
  messageId?: string;
  body: string;
}): string {
  if (input.channelId) {
    const parts = [`from=${input.senderId}`];
    if (input.messageId) parts.push(`msg=${input.messageId}`);
    const replyTarget = input.threadId
      ? `board_post(channel="${input.channelId}", thread_id="${input.threadId}", body="…")`
      : `board_post(channel="${input.channelId}", body="…")`;
    return `[swarm ${parts.join(' ')} · reply via swarm ${replyTarget} only if needed; plain text stays local]\n\n${input.body}`;
  }
  return `[swarm · reply via swarm send_message(to="${input.senderId}") only if needed; plain text stays local]\n\n${input.body}`;
}

function sanitizeTitle(title: string): string {
  // OpenAPI requires pattern ^\P{Cc}+$ and maxLength 120.
  const cleaned = title.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  return (cleaned || 'agent').slice(0, 120);
}

/**
 * Maps a swarm sender onto Factory Public API's `PostMessageRequestBody.sender`.
 * Uses `kind: 'orchestrator'` ONLY when an orchestrator talks down to its own
 * workstream agent (since `[From orchestrator]` has no title field). All other
 * flows (peer SpawnAgent, cross-workstream orchestrator, plain session) use
 * `kind: 'agent'` with an explicit label so the recipient never confuses who spoke.
 */
export function buildApiSender(
  sender: SessionIdentity,
  recipient: SessionIdentity
): NonNullable<PostMessageParams['sender']> {
  if (
    sender.kind === 'orchestrator' &&
    recipient.kind === 'agent' &&
    recipient.workstreamId === (sender.workstreamId ?? sender.sessionId)
  ) {
    return { kind: 'orchestrator', sessionId: sender.sessionId };
  }
  const rolePrefix =
    sender.kind === 'orchestrator'
      ? 'workstream'
      : sender.kind === 'agent'
        ? 'peer'
        : 'session';
  return {
    kind: 'agent',
    title: sanitizeTitle(`${rolePrefix}: ${sender.title}`),
    sessionId: sender.sessionId,
  };
}

export function failedDelivery(messageId: string, recipientId: string, err: unknown): DeliveryReceipt {
  return {
    messageId, recipientId, status: 'failed', attemptedAt: formatIsoTimestamp(Date.now()),
    error: err instanceof Error ? err.message : String(err),
  };
}

export class DeliverySink {
  constructor(private readonly gateway: Pick<FactoryGateway, 'postMessage'>) {}

  async deliver(input: DeliverInput): Promise<DeliveryReceipt> {
    const attemptedAt = formatIsoTimestamp(Date.now());
    try {
      const text = formatSwarmEnvelope({
        ...(input.channelId ? { channelId: input.channelId, messageId: input.messageId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        senderId: input.sender.kind === 'human' ? input.sender.writerId : input.sender.sessionId,
        body: input.body,
      });

      const response = await this.gateway.postMessage({
        sessionId: input.recipient.sessionId,
        text,
        ...(input.attachments && await input.attachments(text)),
        ...(input.sender.kind !== 'human' && { sender: buildApiSender(input.sender, input.recipient) }),
        idempotencyKey: `${input.messageId}_${input.recipient.sessionId}`.slice(0, 128),
      });

      return {
        messageId: input.messageId,
        recipientId: input.recipient.sessionId,
        status: 'delivered',
        droidMessageId: response.messageId,
        ...(response.recipientDroidStatus
          ? { recipientStatus: response.recipientDroidStatus }
          : {}),
        attemptedAt,
      };
    } catch (err) {
      return failedDelivery(input.messageId, input.recipient.sessionId, err);
    }
  }
}
