import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { POST_KINDS } from '../../core/types.js';
import type { SwarmMessagingService } from '../../messaging/service.js';
import {
  deliveryReceiptSchema,
  errorResult,
  extractCallerSessionId,
  sessionKindSchema,
  sessionStatusSchema,
  structuredResult,
} from '../schemas.js';

export const dmGuidance =
  'Before a DM, check `discover`, `read_session`, or GitHub first. Use `send_message` to DM a peer only when they need to change course or answer a question those sources cannot. Skip status checks and push or merge FYIs. A DM costs the peer a turn: it queues if they are running and wakes them if idle.';

export const boardGuidance =
  'On boards (`ws:<workstreamId>` or `ch:<slug>`), use `send_message` to share dead-end hypotheses, traces, and cross-file findings for teammates to read at turn boundaries. Posts notify `wake` subscribers without waking passive readers.';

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
  const description = [
    dmGuidance,
    'Send a DM to a session UUID or Factory session URL. DM replies arrive later as `[swarm ...]` turns, never inline.',
    ...(enableBoards ? [boardGuidance] : []),
    'SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message owned workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents). Task subagents cannot send messages.',
  ].join(' ');

  if (enableBoards) {
    server.registerTool(
      'send_message',
      {
        title: 'Send Swarm Message',
        description,
        inputSchema: z
          .object({
            to: z
              .string()
              .trim()
              .min(1)
              .describe('Target session UUID/URL, `ws:<workstreamId>`, or `ch:<slug>`.'),
            ...messageFields,
            kind: z.enum(POST_KINDS).optional().describe('Board posts only: defaults to finding.'),
            thread_id: z
              .string()
              .trim()
              .uuid()
              .optional()
              .describe('Board channels only: root message ID to reply inside an existing thread.'),
            expect_reply: z
              .boolean()
              .optional()
              .describe('Board posts only: default false. Omit for a passive thread cursor, set true to wake on replies, or set false to skip subscribing. Thread replies always subscribe you to follow-ups.'),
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
          localSeq: z.number().optional(),
          deliveries: z.array(deliveryReceiptSchema),
          wakeError: z.string().optional(),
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
            ...(args.kind && { kind: args.kind }),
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
      description,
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
