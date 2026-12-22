#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadConfigFromEnv } from './core/types.js';
import { createSwarmMcpServer } from './mcp/server.js';

async function main(): Promise<void> {
  const config = loadConfigFromEnv(process.env);
  const { server } = createSwarmMcpServer({ config });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[swarm-mcp] fatal: ${message}\n`);
  process.exit(1);
});
