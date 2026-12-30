import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { formatIsoTimestamp, LABELS, RECORD_KINDS } from '../../core/types.js';
import type { SwarmMessagingService } from '../../messaging/service.js';
import {
  boardCursor,
  boardRecord,
  errorResult,
  extractCallerSessionId,
  structuredResult,
  subscriptionSchema,
} from '../schemas.js';

export function registerBoardTools(
  server: McpServer,
  messaging: SwarmMessagingService
): void {
  server.registerTool(
    'read_messages',
    {
      title: 'Read Board Messages',
      description:
        'Read board posts and labels from a channel or thread. Without an explicit cursor, advance the matching subscription if present.',
      inputSchema: z
        .object({
          target: z
            .string()
            .trim()
            .min(1)
            .describe('Board channel ID: `ws:<workstreamId>` or `ch:<slug>`.'),
          thread_id: z.string().trim().uuid().optional().describe('Filter to a specific thread root ID.'),
          kind: z.enum(RECORD_KINDS).optional().describe('Read just this record kind, with its own subscription cursor.'),
          cursor: boardCursor.optional().describe('Replay without moving your subscription. Start with {} or pass the cursor returned for the same channel, thread and kind.'),
          limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
        })
        .strict(),
      outputSchema: z.object({
        channelId: z.string(),
        messages: z.array(boardRecord),
        cursor: boardCursor,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const result = await messaging.readMessages({
          callerId,
          target: args.target,
          ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
          ...(args.cursor && { cursor: args.cursor }),
          ...(args.kind && { kind: args.kind }),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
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
        return structuredResult({
          ...result,
          updatedAt: formatIsoTimestamp(result.updatedAt),
        });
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
        channels: z.array(
          z.object({
            id: z.string(),
            topic: z.string().optional(),
            createdBy: z.string(),
            createdAt: z.string(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (_args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const channels = await messaging.listChannels(callerId);
        return structuredResult({
          channels: channels.map((c) => ({
            ...c,
            createdAt: formatIsoTimestamp(c.createdAt),
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
