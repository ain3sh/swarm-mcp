import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ContextSpaceBoardStore, type BoardStore } from './board.js';
import { DeliverySink } from './delivery.js';
import { SwarmDiscoveryService } from './discovery.js';
import { SdkFactoryGateway, type FactoryGateway } from './factory-client.js';
import { IdentityResolver } from './identity.js';
import { SwarmMessagingService } from './messaging.js';
import { SwarmSearchService } from './search.js';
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

function jsonResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: message }],
  };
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

  // 1. send_message (Rule 0 / 1 / 2 DMs + optional ws:* / ch:* boards & threads)
  server.registerTool(
    'send_message',
    {
      title: 'Send Swarm Message',
      description: config.enableBoards
        ? 'Send a scoped message to a peer session UUID (enforcing Rules 0/1/2) or post to a message board channel (ws:<workstreamId> or ch:<topic>) with optional threading.'
        : 'Send a scoped direct message to a reachable peer session UUID (Rule 0: Task -> owner; Rule 1: SpawnAgent -> orchestrator & non-archived sibling SpawnAgents; Rule 2: Orchestrator -> own agents & other workstream orchestrators).',
      inputSchema: {
        to: z
          .string()
          .min(1)
          .describe(
            config.enableBoards
              ? 'Target session UUID, workstream board ws:<workstreamId>, or topic channel ch:<slug>.'
              : 'Target session UUID (use `discover` to find reachable peers).'
          ),
        body: z.string().min(1).describe('Message body text.'),
        thread_id: z
          .string()
          .optional()
          .describe('Optional root message ID to reply inside an existing thread.'),
        expect_reply: z
          .boolean()
          .optional()
          .describe('Whether you expect a reply (default true). Set false for FYI/status updates.'),
        force: z
          .boolean()
          .optional()
          .describe(
            'Override the human-steering guard on cross-workstream targets ONLY when explicitly asked by the user.'
          ),
        topic: z
          .string()
          .optional()
          .describe('Optional short topic description when creating a board channel.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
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
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 2. read_messages (read DM exchange or board/thread messages with cursor tracking)
  server.registerTool(
    'read_messages',
    {
      title: 'Read Swarm Messages',
      description: config.enableBoards
        ? 'Read recent direct messages with a peer session UUID, or pull new messages from a message board channel/thread (advancing your read cursor).'
        : 'Read recent direct messages exchanged with a reachable peer session UUID.',
      inputSchema: {
        target: z
          .string()
          .min(1)
          .describe(
            config.enableBoards
              ? 'Peer session UUID, dm:<a>:<b>, ws:<workstreamId>, or ch:<slug>.'
              : 'Peer session UUID.'
          ),
        thread_id: z.string().optional().describe('Optional thread root message ID to filter to.'),
        after_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('For board channels, return messages with seq > after_seq (defaults to your subscription cursor).'),
        limit: z.number().int().min(1).max(100).optional().describe('Max messages to return (default 30).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. discover (Rule 0 / 1 / 2 peer discovery)
  server.registerTool(
    'discover',
    {
      title: 'Discover Swarm Peers',
      description:
        'Discover sessions you are allowed to message under your role (Rule 0: Task owner; Rule 1: workstream orchestrator + non-archived sibling SpawnAgents; Rule 2: own agents + other workstream orchestrators + optional running sessions), with status, previews, and PR/artifact links.',
      inputSchema: {
        scope: z
          .enum(['auto', 'workstream', 'workstreams', 'running', 'all'])
          .optional()
          .describe('Discovery scope (default "auto" tailored to your role).'),
        query: z
          .string()
          .optional()
          .describe('Optional keyword filter matching title, preview, relationship, or artifact URLs.'),
        status: z.enum(['idle', 'pending', 'running']).optional().describe('Filter by live status.'),
        include_archived: z
          .boolean()
          .optional()
          .describe('Include archived peers (default false; archived peers cannot be messaged).'),
        limit: z.number().int().min(1).max(100).optional().describe('Max peers to return (default 30).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.include_archived !== undefined ? { includeArchived: args.include_archived } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 4. search_sessions (rewritten multi-term / OR / phrase + structured faceting SessionSearch)
  server.registerTool(
    'search_sessions',
    {
      title: 'Search Sessions',
      description:
        'Search Factory sessions with multi-term fan-out, "exact phrases", uppercase OR clauses, coverage+recency ranking, and structured metadata facets (kind, status, workstream_id, model, has_pr, since/until). Returns messageIds you can jump directly into with `read_session`.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Search query supporting multiple terms, "quoted phrases", and OR. Omit for facet-only browsing.'),
        kind: z
          .enum(['orchestrator', 'agent', 'task', 'session'])
          .optional()
          .describe('Filter by session kind.'),
        status: z.enum(['idle', 'pending', 'running']).optional().describe('Filter by status.'),
        workstream_id: z
          .string()
          .optional()
          .describe('Filter to a specific workstream UUID, or "current" for your own workstream.'),
        model: z.string().optional().describe('Filter by model substring (case-insensitive).'),
        has_pr: z.boolean().optional().describe('Filter to sessions with/without PR artifacts.'),
        include_archived: z.boolean().optional().describe('Include archived sessions (default false).'),
        since: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Only sessions updated on or after this ISO date/time or epoch ms.'),
        until: z
          .union([z.string(), z.number()])
          .optional()
          .describe('Only sessions updated on or before this ISO date/time or epoch ms.'),
        limit: z.number().int().min(1).max(30).optional().describe('Max sessions to return (default 10).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 5. read_session (anchored transcript reader with lineage header & clean condensation)
  server.registerTool(
    'read_session',
    {
      title: 'Read Session Transcript',
      description:
        'Read a Factory session transcript with lineage/artifact metadata and compact formatting. Pass `around_message_id` from `search_sessions` hits to jump directly to the matching exchange.',
      inputSchema: {
        session_id: z.string().min(1).describe('Session UUID to read.'),
        around_message_id: z
          .string()
          .optional()
          .describe('Message ID to center the context window around.'),
        before: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe('Messages to include before around_message_id (default 5).'),
        after: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe('Messages to include after around_message_id (default 10).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max messages to return when not anchoring (default 20).'),
        from: z
          .enum(['head', 'tail'])
          .optional()
          .describe('Read earliest ("head") or latest ("tail", default) messages.'),
        role: z.enum(['user', 'assistant', 'tool']).optional().describe('Optional role filter.'),
        include_tool_inputs: z
          .boolean()
          .optional()
          .describe('Include truncated tool_use inputs and tool_result payloads (default false).'),
        max_chars_per_message: z
          .number()
          .int()
          .min(100)
          .max(20000)
          .optional()
          .describe('Truncation cap per message (default 2000).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // Board / pub-sub tools registered only when SWARM_BOARDS=1 (zero extra tool clutter in v1 DM mode).
  if (config.enableBoards) {
    server.registerTool(
      'subscribe_channel',
      {
        title: 'Subscribe to Channel',
        description:
          'Subscribe to a message board channel (ws:<workstreamId> or ch:<topic>) or a specific thread. Choose delivery="passive" to poll via read_messages or delivery="wake" to receive push wake-ups.',
        inputSchema: {
          channel: z.string().min(1).describe('Channel ID: ws:<workstreamId> or ch:<slug>.'),
          thread_id: z.string().optional().describe('Optional thread root message ID.'),
          delivery: z
            .enum(['passive', 'wake'])
            .default('passive')
            .describe('"passive" (pull via read_messages) or "wake" (push via postMessage).'),
          topic: z.string().optional().describe('Optional topic label if creating the channel.'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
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
          return jsonResult(result);
        } catch (err) {
          return errorResult(err);
        }
      }
    );

    server.registerTool(
      'unsubscribe_channel',
      {
        title: 'Unsubscribe from Channel',
        description: 'Remove your subscription from a message board channel or thread.',
        inputSchema: {
          channel: z.string().min(1).describe('Channel ID: ws:<workstreamId> or ch:<slug>.'),
          thread_id: z.string().optional().describe('Optional thread root message ID.'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (args, extra) => {
        try {
          const callerId = extractCallerSessionId(
            extra as { _meta?: Record<string, unknown> },
            config.fallbackSessionId
          );
          const removed = await messaging.unsubscribeChannel(
            callerId,
            args.channel,
            args.thread_id
          );
          return jsonResult({ channel: args.channel, removed });
        } catch (err) {
          return errorResult(err);
        }
      }
    );

    server.registerTool(
      'list_channels',
      {
        title: 'List Channels',
        description: 'List message board channels (ws:* and ch:*) accessible to your session.',
        inputSchema: {},
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (_args, extra) => {
        try {
          const callerId = extractCallerSessionId(
            extra as { _meta?: Record<string, unknown> },
            config.fallbackSessionId
          );
          const channels = await messaging.listChannels(callerId);
          return jsonResult({ channels });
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
