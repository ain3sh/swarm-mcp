import { appendFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import type { PostMessageParams } from '../core/gateway.js';
import { FakeFactoryGateway, IDS, makeOrchestrator } from './fixture.js';

const [, , root, trace] = process.argv;
if (!root || !trace) throw new Error('Expected server checkout and trace path');
const { createSwarmMcpServer } = await import(`${root}/src/mcp/server.ts`);
const record = (event: object) => appendFileSync(trace, JSON.stringify(event) + '\n');
const gateway = new class extends FakeFactoryGateway {
  override async postMessage(params: PostMessageParams) {
    const receipt = await super.postMessage(params);
    record({ name: 'delivered', to: params.sessionId, body: params.text });
    return receipt;
  }
}();
gateway.addSession(makeOrchestrator(IDS.wsA, 'Build'));
gateway.addSession(makeOrchestrator(IDS.wsB, 'Release', { status: 'idle' }), {
  preview: 'Release owns rollout and coordinates review with Casey.',
});
gateway.addMessage(IDS.wsB, {
  id: 'handoff',
  role: 'assistant',
  content: [{ type: 'text', text: 'Rowan owns rollout. Canary 739 is green. Next: deploy build 81.' }],
});

const { server } = createSwarmMcpServer({
  config: { apiKey: 'fixture', enableBoards: false },
  gateway,
});
const transport = new StdioServerTransport();
transport.onmessage = (message) => {
  if ('method' in message && message.method === 'tools/call' && message.params) {
    // Both revisions see the same fictional caller, never the replay session's real ID.
    message.params._meta = { assemblySessionId: IDS.wsA };
    record({ name: message.params.name });
  }
};
await server.connect(transport);
