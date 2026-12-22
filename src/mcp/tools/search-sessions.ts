import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { SwarmSearchService } from '../../sessions/search.js';
import {
  artifactSchema,
  errorResult,
  extractOptionalCallerSessionId,
  messageReachSchema,
  sessionKindSchema,
  sessionStatusSchema,
  structuredResult,
} from '../schemas.js';

export function registerSearchSessionsTool(
  server: McpServer,
  search: SwarmSearchService
): void {
  server.registerTool(
    'search_sessions',
    {
      title: 'Search Factory Cloud Sessions',
      description:
        'Search Factory Cloud sessions (including archived by default) by multi-term / "phrase" / OR queries and structured facets (`kind`, `status`, `workstream_id`, `has_pr`, `model`, time window). Prefer over native regex `SearchSessions` when filtering by workstream, PR, kind, or status, or when you need `canMessage` + `messageId` anchors for `read_session`.',
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(1)
            .max(1000)
            .optional()
            .describe('Supports multi-term, "quoted phrases", and uppercase OR. Omit for facet-only browsing.'),
          kind: sessionKindSchema.optional().describe('Filter by session kind.'),
          status: sessionStatusSchema.optional().describe('Filter by live status.'),
          workstream_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Workstream UUID/URL, or "current" for your own workstream.'),
          model: z.string().trim().min(1).optional().describe('Model substring filter (case-insensitive).'),
          has_pr: z.boolean().optional().describe('Filter by presence of PR artifacts.'),
          include_archived: z
            .boolean()
            .optional()
            .describe('Include archived sessions (default true; pass false for active sessions only).'),
          since: z
            .union([z.string(), z.number()])
            .optional()
            .describe('Relative ("30m", "24h", "7d", "2w"), ISO date/time, or epoch ms.'),
          until: z
            .union([z.string(), z.number()])
            .optional()
            .describe('Relative ("30m", "24h", "7d", "2w"), ISO date/time, or epoch ms.'),
          limit: z.number().int().min(1).max(30).optional().describe('Max sessions to return (default 10).'),
        })
        .strict(),
      outputSchema: z.object({
        query: z.string().optional(),
        warnings: z.array(z.string()).optional(),
        results: z.array(
          z.object({
            sessionId: z.string(),
            kind: sessionKindSchema,
            title: z.string(),
            status: sessionStatusSchema,
            workstreamId: z.string().optional(),
            canMessage: messageReachSchema.optional(),
            archived: z.boolean(),
            model: z.string().optional(),
            artifacts: z.array(artifactSchema),
            artifactCount: z.number(),
            updatedAt: z.string(),
            score: z.number(),
            matchedTerms: z.array(z.string()),
            hits: z.array(z.object({ messageId: z.string(), snippet: z.string() })),
          })
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractOptionalCallerSessionId(
          extra as { _meta?: Record<string, unknown> }
        );
        const result = await search.searchSessions({
          ...(callerId ? { callerId } : {}),
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.workstream_id !== undefined ? { workstreamId: args.workstream_id } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.has_pr !== undefined ? { hasPr: args.has_pr } : {}),
          ...(args.include_archived !== undefined ? { includeArchived: args.include_archived } : {}),
          ...(args.since !== undefined ? { since: args.since } : {}),
          ...(args.until !== undefined ? { until: args.until } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return structuredResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
