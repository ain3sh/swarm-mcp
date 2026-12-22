import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { SwarmDiscoveryService } from '../../sessions/discover.js';
import {
  discoveredPeerSchema,
  errorResult,
  extractCallerSessionId,
  sessionKindSchema,
  sessionStatusSchema,
  structuredResult,
} from '../schemas.js';

export function registerDiscoverTool(
  server: McpServer,
  discovery: SwarmDiscoveryService,
  enableBoards: boolean
): void {
  const callerSchema = enableBoards
    ? z.object({
        sessionId: z.string(),
        kind: sessionKindSchema,
        title: z.string(),
        workstreamId: z.string().optional(),
        boardChannel: z.string().optional(),
      })
    : z.object({
        sessionId: z.string(),
        kind: sessionKindSchema,
        title: z.string(),
        workstreamId: z.string().optional(),
      });

  server.registerTool(
    'discover',
    {
      title: 'Discover Live Peers & Workstreams',
      description:
        'List live workstreams, sibling agents, and active sessions with status, previews, PR links, and `canMessage` flags. Use `discover` to see who is reachable now (use `search_sessions` for transcript/historical search). Pass a result `sessionId` to `send_message` or `read_session`.',
      inputSchema: z
        .object({
          scope: z
            .enum(['auto', 'workstream', 'workstreams', 'all'])
            .optional()
            .describe(
              'Topology to browse: "auto" (role-tailored default; plain sessions default to running unless query/status is set), "workstream" (yours), "workstreams" (all orchestrators), or "all".'
            ),
          workstream_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe(
              'Inspect one specific workstream UUID or Factory session URL (orchestrator + non-archived SpawnAgents; overrides `scope`).'
            ),
          query: z
            .string()
            .trim()
            .min(1)
            .max(500)
            .optional()
            .describe('Filter by title, preview, relationship, or artifact URL.'),
          status: sessionStatusSchema
            .optional()
            .describe('Filter by live status ("idle", "pending", "running").'),
          include_archived: z
            .boolean()
            .optional()
            .describe('Include archived peers (default false; archived peers cannot be messaged).'),
          limit: z.number().int().min(1).max(100).optional().describe('Max peers to return (default 30).'),
        })
        .strict(),
      outputSchema: z.object({
        caller: callerSchema,
        peers: z.array(discoveredPeerSchema),
        hint: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(extra as { _meta?: Record<string, unknown> });
        const result = await discovery.discover({
          callerId,
          ...(args.scope !== undefined ? { scope: args.scope } : {}),
          ...(args.workstream_id !== undefined ? { workstreamId: args.workstream_id } : {}),
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.include_archived !== undefined ? { includeArchived: args.include_archived } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return structuredResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
