import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { SdkFactoryGateway, type FactoryGateway } from '../core/gateway.js';
import { IdentityResolver } from '../core/identity.js';
import type { SwarmConfig } from '../core/types.js';
import { ContextSpaceBoardStore } from '../messaging/board-store.js';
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
}

export interface SwarmRuntime {
  server: McpServer;
  gateway: FactoryGateway;
  identity: IdentityResolver;
  boardStore: ContextSpaceBoardStore;
  messaging: SwarmMessagingService;
  discovery: SwarmDiscoveryService;
  search: SwarmSearchService;
  transcripts: SwarmTranscriptService;
}

export function createSwarmMcpServer(deps: SwarmServerDependencies): SwarmRuntime {
  const { config } = deps;
  const gateway = deps.gateway ?? new SdkFactoryGateway({ apiKey: config.apiKey });
  const identity = new IdentityResolver(gateway);
  const boardStore = new ContextSpaceBoardStore(gateway, randomUUID);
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
      instructions: 'Check discover or session history before waking a peer. DMs cost a turn. Replies arrive later; use send_message to reply. Plain text stays here.' +
        (config.enableBoards ? ' Channels: ws:<workstreamId> or ch:<slug>. thread_id is the root post ID. Pages default to 10 records.' : ''),
    }
  );

  registerDiscoverTool(server, discovery, config.enableBoards);
  registerSendMessageTool(server, messaging);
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
