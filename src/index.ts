#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { runBoards } from './boards.js';
import { loadConfigFromEnv } from './core/types.js';
import { createExternalMcpServer } from './mcp/external.js';
import { createSwarmMcpServer } from './mcp/server.js';

const boards = process.argv[2] === 'boards';
const external = process.argv.includes('--external');

async function main(): Promise<void> {
  if (boards) {
    const result = await runBoards(process.argv.slice(3), process.env);
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    return;
  }
  const config = loadConfigFromEnv(process.env);
  const { server } = external ? createExternalMcpServer({ config }) : createSwarmMcpServer({ config });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (boards) {
    process.stderr.write(`swarm-mcp boards: ${message}\n`);
  } else {
    process.stderr.write(`[swarm-mcp] fatal: ${err instanceof Error ? err.stack ?? message : message}\n`);
  }
  process.exit(1);
});
