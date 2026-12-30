import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { ContextSpaceBoardStore } from '../../messaging/board-store.js';
import { formatIsoTimestamp, LABELS, POST_KINDS, RECORD_KINDS, type ChannelRecord, type Subscription } from '../../core/types.js';
import type { SwarmMessagingService } from '../../messaging/service.js';
import {
  boardCursor,
  errorResult,
  extractCallerSessionId,
  structuredResult,
} from '../schemas.js';

export const inspectInput = z.object({
  channel: z.string().trim().min(1),
  thread_id: z.string().trim().uuid().optional(),
  kind: z.enum(RECORD_KINDS).optional().describe('Filter posts and labels by record kind.'),
  cursor: boardCursor.optional().describe('Start with {} or pass the cursor returned for the same channel, thread and kind.'),
  limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
}).strict();

type Options = Omit<z.infer<typeof inspectInput>, 'channel'>;

export function pageOptions({ cursor, ...args }: Options) {
  return { ...filters(args), ...(cursor && { cursor }) };
}

function filters({ thread_id, kind, limit }: Omit<Options, 'cursor'>) {
  return {
    ...(thread_id && { threadId: thread_id }),
    ...(kind && { kind }),
    ...(limit !== undefined && { limit }),
  };
}

const formatChannel = (c: ChannelRecord) => ({ ...c, createdAt: formatIsoTimestamp(c.createdAt) });
const formatSubscription = (s: Subscription) => ({ ...s, updatedAt: formatIsoTimestamp(s.updatedAt) });

export function formatInspection(view: Awaited<ReturnType<ContextSpaceBoardStore['inspect']>>) {
  const { channel, subscribers, ...page } = view;
  return {
    ...page,
    ...(channel && { channel: formatChannel(channel) }),
    subscribers: subscribers.map(formatSubscription),
  };
}

const channel = inspectInput.shape.channel;
const thread_id = inspectInput.shape.thread_id;
const selectors = {
  thread_id,
  kind: z.enum(RECORD_KINDS).optional(),
  limit: z.number().int().min(1).max(100).optional(),
};
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const page = z.object({
  id: z.string(),
  from: z.string(),
  sender: z.string().optional(),
  at: z.string(),
  thread_id: z.string().optional(),
});
const messages = z.array(z.union([
  page.extend({ kind: z.enum(POST_KINDS), body: z.string() }),
  page.extend({ kind: z.literal('label'), target: z.string(), label: z.enum(LABELS) }),
]));
const delivery = z.enum(['passive', 'wake', 'off']);
const kinds = z.array(z.enum(POST_KINDS)).min(1);
const failure = z.object({ to: z.string(), reason: z.string() });

async function result(action: () => Promise<Record<string, unknown>>) {
  try {
    return structuredResult(await action());
  } catch (err) {
    return errorResult(err);
  }
}

export function registerBoardTools(server: McpServer, messaging: SwarmMessagingService): void {
  server.registerTool('board_read', {
    description: 'List channels or preview records. Continue with cursor alone.',
    inputSchema: z.object({
      channel: channel.optional(),
      ...selectors,
      cursor: z.string().min(1).max(100).optional(),
    }).strict(),
    outputSchema: z.object({
      channels: z.array(z.object({ channel: z.string(), topic: z.string().optional() })).optional(),
      messages: messages.optional(),
      next_cursor: z.string().optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ channel, cursor, ...args }, extra) => result(async () => {
    if (cursor && (channel || Object.keys(args).length)) throw new Error('Pass cursor alone.');
    if (!channel && (args.kind || args.thread_id)) throw new Error('Choose a channel before filtering.');
    return messaging.browse(extractCallerSessionId(extra), {
      ...(channel && { channel }), ...filters(args), ...(cursor && { cursor }),
    });
  }));

  server.registerTool('board_inbox', {
    description: 'Consume unread records per follow and kind. Repeat while more.',
    inputSchema: z.object({ channel, ...selectors }).strict(),
    outputSchema: z.object({ messages, more: z.literal(true).optional() }),
    annotations: write,
  }, ({ channel, ...args }, extra) => result(() =>
    messaging.inbox(extractCallerSessionId(extra), { channel, ...filters(args) })
  ));

  server.registerTool('board_post', {
    description: 'Post or reply. Notifies wake followers; never follows for you.',
    inputSchema: z.object({
      channel,
      body: z.string().min(1).max(32_000),
      kind: z.enum(POST_KINDS).default('finding'),
      thread_id,
      topic: z.string().trim().min(1).max(200).optional().describe('On creation only.'),
    }).strict(),
    outputSchema: z.object({
      id: z.string(),
      thread_id: z.string().optional(),
      delivered: z.number().optional(),
      failed: z.array(failure).optional(),
      failed_count: z.number().optional(),
      warning: z.string().optional(),
    }),
    annotations: write,
  }, ({ channel, body, kind, thread_id, topic }, extra) => result(async () => {
    const { messageId: id, deliveries, wakeError } = await messaging.post({
      callerId: extractCallerSessionId(extra), channel, body, kind,
      ...(thread_id && { threadId: thread_id }), ...(topic && { topic }),
    });
    const saved = { id, ...(thread_id && { thread_id }) };
    if (wakeError !== undefined) return { ...saved, warning: 'Posted; notification status unknown. Do not repost.' };
    const failed = deliveries.filter(d => d.status === 'failed');
    return {
      ...saved,
      delivered: deliveries.length - failed.length,
      ...(failed.length && {
        failed: failed.slice(0, 5).map(d => ({ to: d.recipientId, reason: d.error.slice(0, 120) })),
        ...(failed.length > 5 && { failed_count: failed.length }),
      }),
    };
  }));

  server.registerTool('board_follow', {
    description: 'Set delivery. Wake can name kinds. Off forgets this follow and its position.',
    inputSchema: z.object({
      channel, thread_id, delivery,
      kinds: kinds.optional().describe('Wake only for these post kinds. Omit for all.'),
    }).strict(),
    outputSchema: z.object({ delivery, kinds: kinds.optional() }),
    annotations: { ...write, idempotentHint: true, destructiveHint: true },
  }, ({ channel, thread_id, delivery, kinds }, extra) => result(async () => {
    if (kinds && delivery !== 'wake') throw new Error('kinds applies to a wake follow only.');
    return messaging.follow(
      extractCallerSessionId(extra), channel,
      delivery === 'wake' ? { delivery, ...(kinds && { kinds }) } : { delivery }, thread_id
    );
  }));

  server.registerTool('board_label', {
    description: 'Annotate silently. Never edits the target.',
    inputSchema: z.object({ channel, message_id: z.string().uuid(), label: z.enum(LABELS) }).strict(),
    outputSchema: z.object({ id: z.string() }),
    annotations: write,
  }, (args, extra) => result(async () => {
    const { id } = await messaging.labelMessage(extractCallerSessionId(extra), args.channel, args.message_id, args.label);
    return { id };
  }));
}
