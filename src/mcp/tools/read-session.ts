import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  formatTranscriptText,
  type SwarmTranscriptService,
} from '../../sessions/transcript.js';
import {
  artifactSchema,
  errorResult,
  sessionKindSchema,
  sessionStatusSchema,
  structuredResult,
} from '../schemas.js';

export function registerReadSessionTool(
  server: McpServer,
  transcripts: SwarmTranscriptService
): void {
  server.registerTool(
    'read_session',
    {
      title: 'Read Factory Cloud Session Transcript',
      description:
        'Read a Factory Cloud session transcript with lineage (`workstreamId`, `parentSessionId`) and artifact metadata. Prefer over native `ReadSession` when jumping to `around_message_id` from `search_sessions`, filtering by `role`, reading from `head`, or inspecting tool inputs. Accepts a session UUID or Factory session URL; pass returned `nextCursor` to `cursor` to page further.',
      inputSchema: z
        .object({
          session_id: z
            .string()
            .trim()
            .min(1)
            .describe('Session UUID or Factory session URL (e.g. https://app.factory.ai/sessions/<id>).'),
          around_message_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Anchor message ID (from `search_sessions` hits) to center the window around.'),
          before: z.number().int().min(0).max(50).optional().describe('Messages before anchor (default 5).'),
          after: z.number().int().min(0).max(50).optional().describe('Messages after anchor (default 10).'),
          cursor: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Pagination cursor returned by a previous `read_session` call.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('Max messages when not anchoring (default 20).'),
          from: z
            .enum(['head', 'tail'])
            .optional()
            .describe('Start ("head") or latest ("tail", default) when `around_message_id` and `cursor` are omitted.'),
          role: z.enum(['user', 'assistant', 'tool']).optional().describe('Optional role filter.'),
          include_tool_inputs: z
            .boolean()
            .optional()
            .describe('Include truncated tool inputs/results (default false).'),
          max_chars_per_message: z
            .number()
            .int()
            .min(100)
            .max(20_000)
            .optional()
            .describe('Per-message truncation cap (default 2000).'),
        })
        .strict(),
      outputSchema: z.object({
        session: z.object({
          sessionId: z.string(),
          kind: sessionKindSchema,
          verified: z
            .boolean()
            .describe('False for a session you can read only through shared membership: its metadata is unavailable.'),
          title: z.string(),
          status: sessionStatusSchema,
          workstreamId: z.string().optional(),
          parentSessionId: z.string().optional(),
          model: z.string().optional(),
          archived: z.boolean(),
          messageCount: z.number(),
          artifacts: z.array(artifactSchema),
          artifactCount: z.number(),
          updatedAt: z.string(),
        }),
        totalFetched: z.number(),
        hasMore: z.boolean(),
        nextCursor: z.string().optional(),
        note: z.string().optional(),
        messages: z.array(
          z.object({
            id: z.string(),
            index: z.number(),
            role: z.string(),
            sender: z.string().optional(),
            createdAt: z.string().optional(),
            text: z.string(),
            isAnchor: z.boolean().optional(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await transcripts.readSession({
          sessionId: args.session_id,
          ...(args.around_message_id !== undefined ? { aroundMessageId: args.around_message_id } : {}),
          ...(args.before !== undefined ? { before: args.before } : {}),
          ...(args.after !== undefined ? { after: args.after } : {}),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.from !== undefined ? { from: args.from } : {}),
          ...(args.role !== undefined ? { role: args.role } : {}),
          ...(args.include_tool_inputs !== undefined
            ? { includeToolInputs: args.include_tool_inputs }
            : {}),
          ...(args.max_chars_per_message !== undefined
            ? { maxCharsPerMessage: args.max_chars_per_message }
            : {}),
        });
        return structuredResult(
          result as unknown as Record<string, unknown>,
          formatTranscriptText(result)
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
