import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { SwarmMessagingService } from '../../messaging/service.js';
import {
  deliveryReceiptSchema,
  errorResult,
  extractCallerSessionId,
  sessionKindSchema,
  sessionStatusSchema,
  structuredResult,
} from '../schemas.js';

const messageFields = {
  body: z.string().min(1).max(32_000).describe('Message body.'),
  attachments: z
    .array(z.string())
    .min(1)
    .optional()
    .describe('Direct messages only: absolute local paths to images, PDFs or UTF-8 text files. Never pass base64 data.'),
};

export function registerSendMessageTool(
  server: McpServer,
  messaging: SwarmMessagingService,
  enableBoards: boolean
): void {
  if (enableBoards) {
    server.registerTool(
      'send_message',
      {
        title: 'Send Swarm Message',
        description:
          'Send an async one-way direct message to a session UUID/URL or post to a board channel (`ws:<workstreamId>` or `ch:<slug>`). Queues if the recipient is running, wakes if idle; replies arrive later as `[swarm ...]` turns, never inline. SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message owned workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents). Task subagents cannot send messages.',
        inputSchema: z
          .object({
            to: z
              .string()
              .trim()
              .min(1)
              .describe('Target session UUID/URL, `ws:<workstreamId>`, or `ch:<slug>`.'),
            ...messageFields,
            thread_id: z
              .string()
              .trim()
              .min(1)
              .optional()
              .describe('Board channels only: root message ID to reply inside an existing thread.'),
            expect_reply: z
              .boolean()
              .optional()
              .describe('Board channels only: default true (auto-subscribes you to thread replies).'),
            topic: z
              .string()
              .trim()
              .min(1)
              .max(200)
              .optional()
              .describe('Board channels only: short topic description when creating a channel.'),
          })
          .strict(),
        outputSchema: z.object({
          messageId: z.string(),
          droidMessageId: z.string().optional(),
          recipientId: z.string().optional(),
          recipientTitle: z.string().optional(),
          recipientKind: sessionKindSchema.optional(),
          recipientStatus: sessionStatusSchema.optional(),
          channelId: z.string().optional(),
          threadId: z.string().optional(),
          seq: z.number().optional(),
          deliveries: z.array(deliveryReceiptSchema),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      async (args, extra) => {
        try {
          const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
          const result = await messaging.sendMessage({
            callerId,
            to: args.to,
            body: args.body,
            ...(args.attachments && { attachments: args.attachments }),
            ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
            ...(args.expect_reply !== undefined ? { expectReply: args.expect_reply } : {}),
            ...(args.topic !== undefined ? { topic: args.topic } : {}),
          });
          return structuredResult(result as unknown as Record<string, unknown>);
        } catch (err) {
          return errorResult(err);
        }
      }
    );
    return;
  }

  server.registerTool(
    'send_message',
    {
      title: 'Send Swarm Message',
      description:
        'Send an async one-way direct message to a session UUID or Factory session URL. Queues if the recipient is running, wakes if idle; replies arrive later as `[swarm ...]` turns, never inline. SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message owned workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents). Task subagents cannot send messages.',
      inputSchema: z
        .object({
          to: z
            .string()
            .trim()
            .min(1)
            .describe('Target session UUID or Factory session URL (find via `discover` or `search_sessions`).'),
          ...messageFields,
        })
        .strict(),
      outputSchema: z.object({
        droidMessageId: z.string(),
        recipientId: z.string(),
        recipientTitle: z.string(),
        recipientKind: sessionKindSchema,
        recipientStatus: sessionStatusSchema.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const result = await messaging.sendMessage({
          callerId,
          to: args.to,
          body: args.body,
          ...(args.attachments && { attachments: args.attachments }),
        });
        return structuredResult({
          droidMessageId: result.droidMessageId!,
          recipientId: result.recipientId!,
          recipientTitle: result.recipientTitle!,
          recipientKind: result.recipientKind!,
          ...(result.recipientStatus ? { recipientStatus: result.recipientStatus } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
