import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ContextSpaceBoardStore, type BoardStore } from './board.js';
import { DeliverySink } from './delivery.js';
import { SwarmDiscoveryService } from './discovery.js';
import { SdkFactoryGateway, type FactoryGateway } from './factory-client.js';
import { IdentityResolver } from './identity.js';
import { SwarmMessagingService } from './messaging.js';
import { SwarmSearchService, type ReadSessionOutput } from './search.js';
import type { SwarmConfig } from './types.js';

export interface SwarmServerDependencies {
  config: SwarmConfig;
  gateway?: FactoryGateway;
  boardStore?: BoardStore;
}

export interface SwarmRuntime {
  server: McpServer;
  gateway: FactoryGateway;
  identity: IdentityResolver;
  boardStore: BoardStore;
  messaging: SwarmMessagingService;
  discovery: SwarmDiscoveryService;
  search: SwarmSearchService;
}

const sessionKindSchema = z.enum(['task', 'agent', 'orchestrator', 'session']);
const sessionStatusSchema = z.enum(['idle', 'pending', 'running']);

const artifactSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string().optional(),
  kind: z.string(),
  provider: z.string().optional(),
});

const deliveryReceiptSchema = z.union([
  z.object({
    messageId: z.string(),
    recipientId: z.string(),
    status: z.literal('delivered'),
    droidMessageId: z.string(),
    recipientStatus: sessionStatusSchema.optional(),
    attemptedAt: z.number(),
  }),
  z.object({
    messageId: z.string(),
    recipientId: z.string(),
    status: z.literal('skipped_driven_directly'),
    reason: z.string(),
    attemptedAt: z.number(),
  }),
  z.object({
    messageId: z.string(),
    recipientId: z.string(),
    status: z.literal('failed'),
    error: z.string(),
    attemptedAt: z.number(),
  }),
]);

const discoveredPeerSchema = z.object({
  sessionId: z.string(),
  kind: sessionKindSchema,
  title: z.string(),
  status: sessionStatusSchema,
  workstreamId: z.string().optional(),
  relationship: z.enum([
    'owner',
    'orchestrator',
    'sibling_agent',
    'own_agent',
    'own_task',
    'workstream_orchestrator',
    'running_session',
    'session',
  ]),
  canMessage: z.boolean(),
  archived: z.boolean(),
  preview: z.string().optional(),
  attention: z.string().optional(),
  needsActionCount: z.number().optional(),
  artifacts: z.array(artifactSchema),
  artifactCount: z.number(),
  updatedAt: z.number(),
});

const subscriptionSchema = z.object({
  channelId: z.string(),
  threadId: z.string(),
  sessionId: z.string(),
  delivery: z.enum(['passive', 'wake']),
  cursorSeq: z.number(),
  updatedAt: z.number(),
});

function extractCallerSessionId(
  extra: { _meta?: Record<string, unknown> } | undefined,
  fallbackSessionId?: string
): string {
  const meta = extra?._meta;
  const fromMeta =
    meta && typeof meta.assemblySessionId === 'string' && meta.assemblySessionId.trim()
      ? meta.assemblySessionId.trim()
      : undefined;
  const resolved = fromMeta ?? fallbackSessionId?.trim();
  if (!resolved) {
    throw new Error(
      'Unable to identify calling session: MCP request did not include _meta.assemblySessionId and SWARM_SESSION_ID is not set.'
    );
  }
  return resolved;
}

function structuredResult<T extends Record<string, unknown>>(data: T, text?: string) {
  return {
    structuredContent: data,
    content: [{ type: 'text' as const, text: text ?? JSON.stringify(data) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: message }],
  };
}

function formatTranscriptText(out: ReadSessionOutput): string {
  const header = {
    ...out.session,
    totalFetched: out.totalFetched,
    ...(out.note ? { note: out.note } : {}),
  };
  const body = out.messages
    .map((m) => {
      const marker = m.isAnchor ? ' [ANCHOR]' : '';
      const who = m.sender ? `${m.role} (${m.sender})` : m.role;
      return `--- #${m.index} ${who} id=${m.id}${marker} ---\n${m.text}`;
    })
    .join('\n\n');
  return body ? `${JSON.stringify(header)}\n\n${body}` : JSON.stringify(header);
}

export function createSwarmMcpServer(deps: SwarmServerDependencies): SwarmRuntime {
  const { config } = deps;
  const gateway =
    deps.gateway ??
    new SdkFactoryGateway({
      apiKey: config.apiKey,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    });
  const identity = new IdentityResolver(gateway);
  const boardStore = deps.boardStore ?? new ContextSpaceBoardStore(gateway, config.boardSpaceName);
  const delivery = new DeliverySink(gateway, identity);
  const messaging = new SwarmMessagingService(gateway, identity, boardStore, delivery, config);
  const discovery = new SwarmDiscoveryService(gateway, identity, config);
  const search = new SwarmSearchService(gateway, identity);

  const server = new McpServer(
    {
      name: 'swarm-mcp',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // 1. discover
  server.registerTool(
    'discover',
    {
      title: 'Discover Sessions & Workstreams',
      description:
        'List workstreams, sibling agents, and active sessions with status, previews, PR links, and `canMessage` flags. Pass a result `sessionId` to `send_message` or `read_session`.',
      inputSchema: z
        .object({
          scope: z
            .enum(['auto', 'workstream', 'workstreams', 'running', 'all'])
            .optional()
            .describe('Scope to browse; default "auto" tailored to your role.'),
          workstream_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Inspect a specific workstream UUID (orchestrator + non-archived SpawnAgents).'),
          query: z
            .string()
            .trim()
            .min(1)
            .max(500)
            .optional()
            .describe('Filter by title, preview, relationship, or artifact URL.'),
          status: sessionStatusSchema.optional().describe('Filter by live status.'),
          include_archived: z
            .boolean()
            .optional()
            .describe('Include archived peers (default false; archived peers cannot be messaged).'),
          limit: z.number().int().min(1).max(100).optional().describe('Max peers to return (default 30).'),
        })
        .strict(),
      outputSchema: z.object({
        caller: z.object({
          sessionId: z.string(),
          kind: sessionKindSchema,
          title: z.string(),
          workstreamId: z.string().optional(),
          boardChannel: z.string().optional(),
        }),
        peers: z.array(discoveredPeerSchema),
        hint: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(
          extra as { _meta?: Record<string, unknown> },
          config.fallbackSessionId
        );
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

  // 2. send_message
  server.registerTool(
    'send_message',
    {
      title: 'Send Swarm Message',
      description: config.enableBoards
        ? 'Send a direct message to a session UUID or post to a board channel (`ws:<workstreamId>` or `ch:<slug>`). SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents).'
        : 'Send a direct message to a session UUID. SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents). Task subagents cannot send messages.',
      inputSchema: z
        .object({
          to: z
            .string()
            .trim()
            .min(1)
            .describe(
              config.enableBoards
                ? 'Target session UUID, `ws:<workstreamId>`, or `ch:<slug>`.'
                : 'Target session UUID (find via `discover` or `search_sessions`).'
            ),
          body: z.string().min(1).max(32_000).describe('Message body.'),
          thread_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Root message ID to reply inside an existing thread.'),
          expect_reply: z
            .boolean()
            .optional()
            .describe('Default true. Set false for FYI/status updates.'),
          force: z
            .boolean()
            .optional()
            .describe('Override the human-steering guard ONLY when explicitly requested by the user.'),
          topic: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe('Short topic description when creating a board channel.'),
        })
        .strict(),
      outputSchema: z.object({
        messageId: z.string(),
        channelId: z.string(),
        threadId: z.string().optional(),
        seq: z.number().optional(),
        deliveries: z.array(deliveryReceiptSchema),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(
          extra as { _meta?: Record<string, unknown> },
          config.fallbackSessionId
        );
        const result = await messaging.sendMessage({
          callerId,
          to: args.to,
          body: args.body,
          ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
          ...(args.expect_reply !== undefined ? { expectReply: args.expect_reply } : {}),
          ...(args.force !== undefined ? { force: args.force } : {}),
          ...(args.topic !== undefined ? { topic: args.topic } : {}),
        });
        return structuredResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. read_messages
  server.registerTool(
    'read_messages',
    {
      title: 'Read Swarm Messages',
      description: config.enableBoards
        ? 'Read recent direct messages with a peer session UUID, or pull new messages from a board channel/thread (advancing your cursor).'
        : 'Read recent direct messages exchanged with a peer session UUID.',
      inputSchema: z
        .object({
          target: z
            .string()
            .trim()
            .min(1)
            .describe(
              config.enableBoards
                ? 'Peer session UUID, `dm:<a>:<b>`, `ws:<workstreamId>`, or `ch:<slug>`.'
                : 'Peer session UUID.'
            ),
          thread_id: z.string().trim().min(1).optional().describe('Filter to a specific thread root ID.'),
          after_seq: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Board channels only: return messages with seq > after_seq (defaults to your cursor).'),
          limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
        })
        .strict(),
      outputSchema: z.object({
        channelId: z.string(),
        messages: z.array(
          z.object({
            id: z.string(),
            seq: z.number().optional(),
            threadId: z.string().optional(),
            senderId: z.string(),
            senderLabel: z.string(),
            body: z.string(),
            createdAt: z.number(),
          })
        ),
        cursorSeq: z.number().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const callerId = extractCallerSessionId(
          extra as { _meta?: Record<string, unknown> },
          config.fallbackSessionId
        );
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

  // 4. search_sessions
  server.registerTool(
    'search_sessions',
    {
      title: 'Search Sessions',
      description:
        'Find Factory sessions by multi-term / "phrase" / OR queries and structured facets. Pass a result `sessionId` (and hit `messageId`) directly to `read_session`.',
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
            .describe('Workstream UUID, or "current" for your own workstream.'),
          model: z.string().trim().min(1).optional().describe('Model substring filter (case-insensitive).'),
          has_pr: z.boolean().optional().describe('Filter by presence of PR artifacts.'),
          include_archived: z.boolean().optional().describe('Include archived sessions (default false).'),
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
        subQueriesExecuted: z.array(z.string()),
        totalCandidates: z.number(),
        warnings: z.array(z.string()).optional(),
        results: z.array(
          z.object({
            sessionId: z.string(),
            kind: sessionKindSchema,
            title: z.string(),
            status: sessionStatusSchema,
            workstreamId: z.string().optional(),
            archived: z.boolean(),
            model: z.string().optional(),
            artifacts: z.array(artifactSchema),
            artifactCount: z.number(),
            updatedAt: z.number(),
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
        const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
        const callerId =
          (meta && typeof meta.assemblySessionId === 'string' && meta.assemblySessionId.trim()) ||
          config.fallbackSessionId;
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

  // 5. read_session
  server.registerTool(
    'read_session',
    {
      title: 'Read Session Transcript',
      description:
        'Read a Factory session transcript with lineage and artifact metadata. Pass `around_message_id` from `search_sessions` hits to jump straight to that exchange.',
      inputSchema: z
        .object({
          session_id: z.string().trim().min(1).describe('Session UUID to read.'),
          around_message_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Anchor message ID to center the window around.'),
          before: z.number().int().min(0).max(50).optional().describe('Messages before anchor (default 5).'),
          after: z.number().int().min(0).max(50).optional().describe('Messages after anchor (default 10).'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('Max messages when not anchoring (default 20).'),
          from: z.enum(['head', 'tail']).optional().describe('Start ("head") or latest ("tail", default).'),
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
          title: z.string(),
          status: sessionStatusSchema,
          workstreamId: z.string().optional(),
          parentSessionId: z.string().optional(),
          model: z.string().optional(),
          archived: z.boolean(),
          messageCount: z.number(),
          artifacts: z.array(artifactSchema),
          artifactCount: z.number(),
          updatedAt: z.number(),
        }),
        totalFetched: z.number(),
        note: z.string().optional(),
        messages: z.array(
          z.object({
            id: z.string(),
            index: z.number(),
            role: z.string(),
            sender: z.string().optional(),
            createdAt: z.number().optional(),
            text: z.string(),
            isAnchor: z.boolean().optional(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const result = await search.readSession({
          sessionId: args.session_id,
          ...(args.around_message_id !== undefined ? { aroundMessageId: args.around_message_id } : {}),
          ...(args.before !== undefined ? { before: args.before } : {}),
          ...(args.after !== undefined ? { after: args.after } : {}),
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

  // Board / pub-sub tools registered only when SWARM_BOARDS=1.
  if (config.enableBoards) {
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
          const callerId = extractCallerSessionId(
            extra as { _meta?: Record<string, unknown> },
            config.fallbackSessionId
          );
          const result = await messaging.subscribeChannel({
            callerId,
            channel: args.channel,
            ...(args.thread_id !== undefined ? { threadId: args.thread_id } : {}),
            delivery: args.delivery,
            ...(args.topic !== undefined ? { topic: args.topic } : {}),
          });
          return structuredResult(result as unknown as Record<string, unknown>);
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
          const callerId = extractCallerSessionId(
            extra as { _meta?: Record<string, unknown> },
            config.fallbackSessionId
          );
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
              createdAt: z.number(),
            })
          ),
        }),
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async (_args, extra) => {
        try {
          const callerId = extractCallerSessionId(
            extra as { _meta?: Record<string, unknown> },
            config.fallbackSessionId
          );
          const channels = await messaging.listChannels(callerId);
          return structuredResult({ channels });
        } catch (err) {
          return errorResult(err);
        }
      }
    );
  }

  return {
    server,
    gateway,
    identity,
    boardStore,
    messaging,
    discovery,
    search,
  };
}
