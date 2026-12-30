import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { ContextSpaceBoardStore } from '../../messaging/board-store.js';
import { formatIsoTimestamp, LABELS, RECORD_KINDS, type ChannelRecord, type Subscription } from '../../core/types.js';
import type { SwarmMessagingService } from '../../messaging/service.js';
import {
  boardCursor,
  boardRecord,
  errorResult,
  extractCallerSessionId,
  structuredResult,
  subscriptionSchema,
} from '../schemas.js';

export const inspectInput = z.object({
  channel: z.string().trim().min(1).describe('Board channel ID: `ws:<workstreamId>` or `ch:<slug>`.'),
  thread_id: z.string().trim().uuid().optional().describe('Filter to a specific thread root ID.'),
  kind: z.enum(RECORD_KINDS).optional().describe('Filter posts and labels by record kind.'),
  cursor: boardCursor.optional().describe('Start with {} or pass the cursor returned for the same channel, thread and kind.'),
  limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
}).strict();

const channelSchema = z.object({
  id: z.string(),
  topic: z.string().optional(),
  createdBy: z.string(),
  createdAt: z.string(),
});

const pageSchema = z.object({
  channelId: z.string(),
  messages: z.array(boardRecord),
  cursor: boardCursor,
});

export function pageOptions({ thread_id, cursor, kind, limit }: Omit<z.infer<typeof inspectInput>, 'channel'>) {
  return {
    ...(thread_id && { threadId: thread_id }),
    ...(cursor && { cursor }),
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

export function registerBoardTools(
  server: McpServer,
  messaging: SwarmMessagingService
): void {
  server.registerTool(
    'inspect_channel',
    {
      title: 'Inspect Board Channel',
      description: 'Show the topic, subscribers, saved cursors and a page of posts and labels. Never subscribe or mark messages read.',
      inputSchema: inspectInput,
      outputSchema: pageSchema.extend({
        channel: channelSchema.optional(),
        subscribers: z.array(subscriptionSchema),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const view = await messaging.inspectChannel(extractCallerSessionId(extra), {
          channel: args.channel,
          ...pageOptions(args),
        });
        return structuredResult(formatInspection(view));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'read_messages',
    {
      title: 'Read Board Messages',
      description:
        'Read board posts and labels from a channel or thread. Without an explicit cursor, advance the matching subscription if present.',
      inputSchema: inspectInput.omit({ channel: true }).extend({
        target: inspectInput.shape.channel,
        kind: inspectInput.shape.kind.describe('Read just this record kind, with its own subscription cursor.'),
        cursor: inspectInput.shape.cursor.describe('Replay without moving your subscription. Start with {} or pass the cursor returned for the same channel, thread and kind.'),
      }),
      outputSchema: pageSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const result = await messaging.readMessages({
          callerId,
          target: args.target,
          ...pageOptions(args),
        });
        return structuredResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'label_message',
    {
      title: 'Label Board Message',
      description: 'Append a label to a post or reply in this channel without editing it or waking subscribers.',
      inputSchema: z.object({
        channel: z.string().trim().min(1),
        message_id: z.string().uuid(),
        label: z.enum(LABELS),
      }).strict(),
      outputSchema: z.object({ messageId: z.string().uuid() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const caller = extractCallerSessionId(extra);
        const record = await messaging.labelMessage(caller, args.channel, args.message_id, args.label);
        return structuredResult({ messageId: record.id });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'subscribe_channel',
    {
      title: 'Subscribe to Channel',
      description:
        'Subscribe to a board channel (`ws:<workstreamId>` or `ch:<slug>`) or thread with `"passive"` (pull via `read_messages`) or `"wake"` (push wake-ups).',
      inputSchema: z
        .object({
          channel: z.string().trim().min(1).describe('Channel ID: `ws:<workstreamId>` or `ch:<slug>`.'),
          thread_id: z.string().trim().uuid().optional().describe('Optional thread root message ID.'),
          delivery: z.enum(['passive', 'wake']).default('passive'),
          topic: z.string().trim().min(1).max(200).optional().describe('Optional topic if creating channel.'),
        })
        .strict(),
      outputSchema: subscriptionSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const result = await messaging.subscribeChannel({
          callerId,
          channel: args.channel,
          ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
          delivery: args.delivery,
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
        });
        return structuredResult(formatSubscription(result));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'unsubscribe_channel',
    {
      title: 'Unsubscribe from Channel',
      description: 'Remove your subscription from a board channel or thread.',
      inputSchema: z
        .object({
          channel: z.string().trim().min(1).describe('Channel ID: `ws:<workstreamId>` or `ch:<slug>`.'),
          thread_id: z.string().trim().uuid().optional().describe('Optional thread root message ID.'),
        })
        .strict(),
      outputSchema: z.object({ channel: z.string(), removed: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const removed = await messaging.unsubscribeChannel(callerId, args.channel, args.thread_id);
        return structuredResult({ channel: args.channel, removed });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'list_channels',
    {
      title: 'List Channels',
      description: 'List message board channels (`ws:*` and `ch:*`) accessible to your session.',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        channels: z.array(channelSchema),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (_args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const channels = await messaging.listChannels(callerId);
        return structuredResult({
          channels: channels.map(formatChannel),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
