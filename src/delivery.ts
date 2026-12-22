import type { FactoryGateway, PostMessageParams } from './factory-client.js';
import type { IdentityResolver } from './identity.js';
import type { ChannelId, DeliveryReceipt, SessionIdentity } from './types.js';

export interface DeliverInput {
  messageId: string;
  channelId: ChannelId;
  threadId?: string;
  sender: SessionIdentity;
  recipient: SessionIdentity;
  body: string;
  expectReply: boolean;
  force?: boolean;
}

export interface ParsedSwarmEnvelope {
  channelId: string;
  threadId?: string;
  fromSessionId: string;
  messageId?: string;
  expectReply: boolean;
  body: string;
}

const ENVELOPE_RE =
  /^\[swarm\s+channel=([^\s\]]+)(?:\s+thread=([^\s\]]+))?\s+from=([^\s\]]+)(?:\s+msg=([^\s\]]+))?\]\n/;
const NO_REPLY_PREFIX = '[No reply needed]\n';

/**
 * Formats a concise, unambiguous header so the recipient knows the exact sender,
 * channel, and thread ID needed to reply via `send_message`.
 */
export function formatSwarmEnvelope(input: {
  channelId: ChannelId;
  threadId?: string;
  senderId: string;
  messageId: string;
  body: string;
  expectReply: boolean;
}): string {
  const parts = [`channel=${input.channelId}`];
  if (input.threadId) parts.push(`thread=${input.threadId}`);
  parts.push(`from=${input.senderId}`);
  parts.push(`msg=${input.messageId}`);
  const header = `[swarm ${parts.join(' ')}]\n`;
  const hint = input.expectReply ? '' : NO_REPLY_PREFIX;
  return `${header}${hint}${input.body}`;
}

export function parseSwarmEnvelope(text: string): ParsedSwarmEnvelope | null {
  const match = ENVELOPE_RE.exec(text);
  if (!match) return null;
  let rest = text.slice(match[0].length);
  let expectReply = true;
  if (rest.startsWith(NO_REPLY_PREFIX)) {
    expectReply = false;
    rest = rest.slice(NO_REPLY_PREFIX.length);
  }
  return {
    channelId: match[1]!,
    ...(match[2] ? { threadId: match[2] } : {}),
    fromSessionId: match[3]!,
    ...(match[4] ? { messageId: match[4] } : {}),
    expectReply,
    body: rest,
  };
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
 * flows (peer SpawnAgent, cross-workstream orchestrator, Task -> owner) use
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
      : sender.kind === 'task'
        ? 'task'
        : sender.kind === 'agent'
          ? 'peer'
          : 'session';
  return {
    kind: 'agent',
    title: sanitizeTitle(`${rolePrefix}: ${sender.title}`),
    sessionId: sender.sessionId,
  };
}

export class DeliverySink {
  constructor(
    private readonly gateway: FactoryGateway,
    private readonly identity: IdentityResolver
  ) {}

  async deliver(input: DeliverInput): Promise<DeliveryReceipt> {
    const attemptedAt = Date.now();
    try {
      // Protect sessions a human is actively steering unless caller explicitly forced delivery.
      if (!input.force) {
        const drivenDirectly = await this.identity
          .isDrivenDirectly(input.recipient.sessionId)
          .catch(() => false);
        // Only apply the human-steering guard to cross-workstream / standalone targets;
        // an agent reporting to its own orchestrator or own sibling is expected to wake it.
        const isSameWorkstream =
          input.sender.workstreamId !== undefined &&
          (input.recipient.sessionId === input.sender.workstreamId ||
            input.recipient.workstreamId === input.sender.workstreamId);
        const isOwnOwner =
          input.sender.kind === 'task' &&
          input.sender.parentSessionId === input.recipient.sessionId;
        if (drivenDirectly && !isSameWorkstream && !isOwnOwner) {
          return {
            messageId: input.messageId,
            recipientId: input.recipient.sessionId,
            status: 'skipped_driven_directly',
            reason:
              'Recipient is being driven directly by a human (latest user message has no agent sender). Pass force: true only if the user explicitly asked to message it.',
            attemptedAt,
          };
        }
      }

      const text = formatSwarmEnvelope({
        channelId: input.channelId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        senderId: input.sender.sessionId,
        messageId: input.messageId,
        body: input.body,
        expectReply: input.expectReply,
      });

      const response = await this.gateway.postMessage({
        sessionId: input.recipient.sessionId,
        text,
        sender: buildApiSender(input.sender, input.recipient),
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
      return {
        messageId: input.messageId,
        recipientId: input.recipient.sessionId,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        attemptedAt,
      };
    }
  }
}
