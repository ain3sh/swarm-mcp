import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { formatIsoTimestamp } from '../../core/types.js';
import type { SwarmMessagingService } from '../../messaging/service.js';
import {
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
        'Pull new messages from a board channel (`ws:<workstreamId>` or `ch:<slug>`) or thread, advancing your durable read cursor.',
      inputSchema: z
        .object({
          target: z
            .string()
            .trim()
            .min(1)
            .describe('Board channel ID: `ws:<workstreamId>` or `ch:<slug>`.'),
          thread_id: z.string().trim().min(1).optional().describe('Filter to a specific thread root ID.'),
          after_seq: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Return messages with seq > after_seq (defaults to your subscription cursor).'),
          limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
        })
        .strict(),
      outputSchema: z.object({
        channelId: z.string(),
        messages: z.array(
          z.object({
            id: z.string(),
            seq: z.number(),
            threadId: z.string().optional(),
            senderId: z.string(),
            senderLabel: z.string(),
            body: z.string(),
            createdAt: z.string(),
          })
        ),
        cursorSeq: z.number(),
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
          ...(args.after_seq !== undefined ? { afterSeq: args.after_seq } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return structuredResult(result as unknown as Record<string, unknown>);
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
          thread_id: z.string().trim().min(1).optional().describe('Optional thread root message ID.'),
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
          thread_id: z.string().trim().min(1).optional().describe('Optional thread root message ID.'),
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
