import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { SdkFactoryGateway, type FactoryGateway } from '../core/gateway.js';
import { PublishedDocs } from '../docs/published.js';
import { IdentityResolver } from '../core/identity.js';
import { SERVER_VERSION, type SwarmConfig } from '../core/types.js';
import { RunService, systemClock, type Clock } from '../runs/runs.js';
import { SwarmSearchService } from '../sessions/search.js';
import { SwarmTranscriptService } from '../sessions/transcript.js';
import { registerDocsSurface } from './tools/docs.js';
import { registerExternalSessionTools } from './tools/external-sessions.js';
import { registerRunTools } from './tools/runs.js';

export interface ExternalServerDependencies {
  config: SwarmConfig;
  gateway?: FactoryGateway;
  clock?: Clock;
}

/** The server for clients outside Factory: it delegates work to Droid on Factory computers and holds no swarm or board tool. */
export function createExternalMcpServer(deps: ExternalServerDependencies): { server: McpServer } {
  const gateway = deps.gateway ?? new SdkFactoryGateway({ apiKey: deps.config.apiKey });
  const identity = new IdentityResolver(gateway);

  const server = new McpServer(
    {
      name: 'droid-mcp',
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'Droid works on Factory computers, not this machine. list_targets finds where, start_run sends one request and returns a runId at once, get_run reports that request. A session is the conversation: follow up with start_run on {kind:"session"}. On unknown, check before starting again; nothing is retried for you.',
    }
  );

  const runs = new RunService(gateway, deps.clock ?? systemClock);
  registerRunTools(server, gateway, runs);
  registerExternalSessionTools(server, {
    gateway,
    runs,
    search: new SwarmSearchService(gateway, identity),
    transcripts: new SwarmTranscriptService(gateway, identity),
  });
  registerDocsSurface(server, new PublishedDocs());

  return { server };
}
