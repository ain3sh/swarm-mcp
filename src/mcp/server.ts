import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { SdkFactoryGateway, type FactoryGateway } from '../core/gateway.js';
import { IdentityResolver } from '../core/identity.js';
import type { SwarmConfig } from '../core/types.js';
import { ContextSpaceBoardStore, type BoardStore } from '../messaging/board-store.js';
import { DeliverySink } from '../messaging/envelope.js';
import { SwarmMessagingService } from '../messaging/service.js';
import { SwarmDiscoveryService } from '../sessions/discover.js';
import { SwarmSearchService } from '../sessions/search.js';
import { SwarmTranscriptService } from '../sessions/transcript.js';
import { registerBoardTools } from './tools/boards.js';
import { registerDiscoverTool } from './tools/discover.js';
import { registerReadSessionTool } from './tools/read-session.js';
import { registerSearchSessionsTool } from './tools/search-sessions.js';
import { registerSendMessageTool } from './tools/send-message.js';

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
  transcripts: SwarmTranscriptService;
}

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

export function createSwarmMcpServer(deps: SwarmServerDependencies): SwarmRuntime {
  const { config } = deps;
  const gateway = deps.gateway ?? new SdkFactoryGateway({ apiKey: config.apiKey });
  const identity = new IdentityResolver(gateway);
  const boardStore = deps.boardStore ?? new ContextSpaceBoardStore(gateway);
  const delivery = new DeliverySink(gateway);
  const messaging = new SwarmMessagingService(identity, boardStore, delivery, config);
  const discovery = new SwarmDiscoveryService(gateway, identity, config);
  const search = new SwarmSearchService(gateway, identity, config);
  const transcripts = new SwarmTranscriptService(gateway, identity);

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

  registerDiscoverTool(server, discovery, config.enableBoards);
  registerSendMessageTool(server, messaging, config.enableBoards);
  registerSearchSessionsTool(server, search);
  registerReadSessionTool(server, transcripts);

  if (config.enableBoards) {
    registerBoardTools(server, messaging);
  }

  return {
    server,
    gateway,
    identity,
    boardStore,
    messaging,
    discovery,
    search,
    transcripts,
  };
}
