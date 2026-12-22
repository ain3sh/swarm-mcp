import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ContextSpaceBoardStore, type BoardStore } from './board.js';
import { DeliverySink } from './delivery.js';
import { SwarmDiscoveryService } from './discovery.js';
import { SdkFactoryGateway, type FactoryGateway } from './factory-client.js';
import { IdentityResolver } from './identity.js';
import { SwarmMessagingService } from './messaging.js';
import { SwarmSearchService, type ReadSessionOutput } from './search.js';
import { formatIsoTimestamp, type SwarmConfig } from './types.js';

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
    attemptedAt: z.string(),
  }),
  z.object({
    messageId: z.string(),
    recipientId: z.string(),
    status: z.literal('failed'),
    error: z.string(),
    attemptedAt: z.string(),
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
    'workstream_orchestrator',
    'foreign_agent',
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
  updatedAt: z.string(),
});

const subscriptionSchema = z.object({
  channelId: z.string(),
  threadId: z.string(),
  sessionId: z.string(),
  delivery: z.enum(['passive', 'wake']),
  cursorSeq: z.number(),
  updatedAt: z.string(),
});

function buildServerInstructions(enableBoards: boolean): string {
  const core = [
    'Factory Cloud swarm coordination and session-intelligence server.',
    '- Use `discover` to see live peer sessions/workstreams, previews, PR links, and `canMessage` flags right now.',
    '- Use `send_message` for async one-way delivery (queued if recipient is running, wakes if idle; replies arrive later as `[swarm ...]` turns, never inline). To reply to a `[swarm ...]` message, call `send_message` — plain assistant text stays in your own transcript and never reaches the sender. Reply only when a response is actually needed.',
    '- Use `search_sessions` for Factory Cloud multi-term / "phrase" / OR search and structured facets (`kind`, `status`, `workstream_id`, `has_pr`, `model`, `since`/`until`), including archived sessions by default and returning `canMessage` + `messageId` anchors (prefer over native regex `SearchSessions` when filtering by workstream, PR, kind, or status).',
    '- Use `read_session` for Factory Cloud transcripts with `around_message_id` jump, `cursor` paging, `role` filter, `include_tool_inputs`, and lineage/artifact metadata. All session ID inputs accept either a UUID or a Factory session URL.',
  ];
  if (enableBoards) {
    core.push(
      '- Message boards are enabled (`ws:<workstreamId>` and `ch:<slug>`): use `subscribe_channel` (`passive` or `wake`), `read_messages` (advances cursor), `list_channels`, and `unsubscribe_channel`.'
    );
  }
  return core.join('\n');
}

function extractOptionalCallerSessionId(
  extra: { _meta?: Record<string, unknown> } | undefined
): string | undefined {
  const meta = extra?._meta;
  return meta && typeof meta.assemblySessionId === 'string' && meta.assemblySessionId.trim()
    ? meta.assemblySessionId.trim()
    : undefined;
}

function extractCallerSessionId(
  extra: { _meta?: Record<string, unknown> } | undefined
): string {
  const resolved = extractOptionalCallerSessionId(extra);
  if (!resolved) {
    throw new Error(
      'Unable to identify calling session: MCP request did not include _meta.assemblySessionId.'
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
    hasMore: out.hasMore,
    ...(out.nextCursor ? { nextCursor: out.nextCursor } : {}),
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
  const gateway = deps.gateway ?? new SdkFactoryGateway({ apiKey: config.apiKey });
  const identity = new IdentityResolver(gateway);
  const boardStore = deps.boardStore ?? new ContextSpaceBoardStore(gateway);
  const delivery = new DeliverySink(gateway);
  const messaging = new SwarmMessagingService(identity, boardStore, delivery, config);
  const discovery = new SwarmDiscoveryService(gateway, identity, config);
  const search = new SwarmSearchService(gateway, identity, config);

  const server = new McpServer(
    {
      name: 'swarm-mcp',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: buildServerInstructions(config.enableBoards),
    }
  );

  // 1. discover
  const discoverCallerSchema = config.enableBoards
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
        caller: discoverCallerSchema,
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

  // 2. send_message
  if (config.enableBoards) {
    server.registerTool(
      'send_message',
      {
        title: 'Send Swarm Message',
        description:
          'Send an async one-way direct message to a session UUID/URL or post to a board channel (`ws:<workstreamId>` or `ch:<slug>`). Queues if the recipient is running, wakes if idle; replies arrive later as `[swarm ...]` turns, never inline. SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents). Task subagents cannot send messages.',
        inputSchema: z
          .object({
            to: z
              .string()
              .trim()
              .min(1)
              .describe('Target session UUID/URL, `ws:<workstreamId>`, or `ch:<slug>`.'),
            body: z.string().min(1).max(32_000).describe('Message body.'),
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
  } else {
    server.registerTool(
      'send_message',
      {
        title: 'Send Swarm Message',
        description:
          'Send an async one-way direct message to a session UUID or Factory session URL. Queues if the recipient is running, wakes if idle; replies arrive later as `[swarm ...]` turns, never inline. SpawnAgents are scoped to their workstream; orchestrators and regular sessions can message workstream orchestrators and regular sessions (never foreign SpawnAgents or Task subagents). Task subagents cannot send messages.',
        inputSchema: z
          .object({
            to: z
              .string()
              .trim()
              .min(1)
              .describe('Target session UUID or Factory session URL (find via `discover` or `search_sessions`).'),
            body: z.string().min(1).max(32_000).describe('Message body.'),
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

  // 3. search_sessions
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
            canMessage: z.boolean().optional(),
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

  // 4. read_session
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
        const result = await search.readSession({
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

  // Board / pub-sub tools registered only when SWARM_BOARDS=1.
  if (config.enableBoards) {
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
