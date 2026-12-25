import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { FactoryApiError } from '../core/gateway.js';
import { workstreamChannelId } from '../core/types.js';
import { createSwarmMcpServer } from '../mcp/server.js';
import { MemoryBoardStore } from '../messaging/board-store.js';
import { buildStandardFixture, IDS } from './fixture.js';

async function connectTestClient(enableBoards: boolean) {
  const gw = buildStandardFixture();
  const runtime = createSwarmMcpServer({
    config: {
      apiKey: 'fk-test',
      enableBoards,
    },
    gateway: gw,
    boardStore: new MemoryBoardStore(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-droid', version: '1.0.0' });
  await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, gw, close: async () => Promise.all([client.close(), runtime.server.close()]) };
}

function callWithCaller(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  assemblySessionId: string
) {
  return client.callTool({
    name,
    arguments: args,
    _meta: { assemblySessionId },
  });
}

describe('MCP protocol end-to-end (InMemoryTransport + structuredContent + _meta.assemblySessionId)', () => {
  it.each([false, true])('publishes the same pull-first rule at initialization and on send_message (boards=%s)', async (boards) => {
    const { client, close } = await connectTestClient(boards);
    try {
      const { tools } = await client.listTools();
      const rule = client.getInstructions()?.split('\n').find(line => line.includes('GitHub'));
      expect(rule).toMatch(/discover.*read_session.*send_message/);
      expect(tools.find(tool => tool.name === 'send_message')?.description).toContain(rule?.slice(2));
    } finally {
      await close();
    }
  });

  it('registers 4 core tools when SWARM_BOARDS=0 with tight DM schema, readOnlyHint annotations, and outputSchema', async () => {
    const { client, close } = await connectTestClient(false);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'discover',
        'read_session',
        'search_sessions',
        'send_message',
      ]);
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      expect(byName.get('discover')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('search_sessions')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('read_session')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('send_message')?.annotations?.readOnlyHint).toBe(false);
      expect(client.getInstructions()).toContain('send_message');
      expect(client.getInstructions()).toContain('plain assistant text');

      const sendProps = Object.keys(
        (byName.get('send_message')?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      ).sort();
      expect(sendProps).toEqual(['body', 'to']);

      // Default SWARM_BOARDS=0 schemas do not leak board fields or scope="running"
      const sendOutProps = Object.keys(
        (byName.get('send_message')?.outputSchema as { properties?: Record<string, unknown> })?.properties ?? {}
      ).sort();
      expect(sendOutProps).toEqual(['droidMessageId', 'recipientId', 'recipientKind', 'recipientStatus', 'recipientTitle']);

      const discoverScopeEnum = (
        byName.get('discover')?.inputSchema as { properties?: { scope?: { enum?: string[] } } }
      )?.properties?.scope?.enum;
      expect(discoverScopeEnum).toEqual(['auto', 'workstream', 'workstreams', 'all']);

      const callerOutProps = Object.keys(
        (byName.get('discover')?.outputSchema as { properties?: { caller?: { properties?: Record<string, unknown> } } })
          ?.properties?.caller?.properties ?? {}
      );
      expect(callerOutProps).not.toContain('boardChannel');

      // Every tool declares structured outputSchema for typed Script clients
      for (const tool of listed.tools) {
        expect(tool.outputSchema).toBeDefined();
      }
    } finally {
      await close();
    }
  });

  it('enforces messaging rules while keeping discovery unrestricted, returning typed structuredContent', async () => {
    const { client, close } = await connectTestClient(false);
    try {
      // Task subagent cannot send messages to anyone
      const taskDenied = await callWithCaller(
        client,
        'send_message',
        { to: IDS.agentA1, body: 'Trying to message owner' },
        IDS.taskOfA1
      );
      expect(taskDenied.isError).toBe(true);
      expect((taskDenied.content as Array<{ text: string }>)[0]?.text).toContain('Task subagents');

      // Plain regular session discovers workstreams and can message orchestrator, NOT SpawnAgent child
      const plainDisc = await callWithCaller(client, 'discover', { query: 'billing' }, IDS.plainIdle);
      expect(plainDisc.isError).toBeFalsy();
      const discStructured = plainDisc.structuredContent as { peers: Array<{ sessionId: string; canMessage: boolean }> };
      expect(discStructured.peers).toHaveLength(1);
      expect(discStructured.peers[0]?.sessionId).toBe(IDS.wsB);
      expect(discStructured.peers[0]?.canMessage).toBe(true);

      const plainToOrch = await callWithCaller(
        client,
        'send_message',
        { to: IDS.wsB, body: 'Ping from regular session.' },
        IDS.plainIdle
      );
      expect(plainToOrch.isError).toBeFalsy();
      const dmData = plainToOrch.structuredContent as {
        droidMessageId: string;
        recipientId: string;
        recipientTitle: string;
        recipientKind: string;
      };
      expect(dmData.recipientId).toBe(IDS.wsB);
      expect(dmData.recipientTitle).toBe('Billing Pipeline Workstream');
      expect(dmData.recipientKind).toBe('orchestrator');

      const plainToAgent = await callWithCaller(
        client,
        'send_message',
        { to: IDS.agentB1, body: 'Bypass orchestrator' },
        IDS.plainIdle
      );
      expect(plainToAgent.isError).toBe(true);
      expect((plainToAgent.content as Array<{ text: string }>)[0]?.text).toContain(`orchestrator (${IDS.wsB})`);

      // SpawnAgent discovers workstream siblings and can message sibling/orchestrator
      const agentDisc = await callWithCaller(client, 'discover', {}, IDS.agentA1);
      const agentPeers = (agentDisc.structuredContent as { peers: Array<{ sessionId: string }> }).peers;
      expect(agentPeers.map((p) => p.sessionId)).toEqual([IDS.wsA, IDS.agentA2]);
    } finally {
      await close();
    }
  });

  it('registers board tools when SWARM_BOARDS=1 and runs subscribe -> post -> read -> list -> unsubscribe', async () => {
    const { client, gw, close } = await connectTestClient(true);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(['read_messages', 'subscribe_channel', 'unsubscribe_channel', 'list_channels'])
      );
      const readMessagesTool = listed.tools.find((t) => t.name === 'read_messages');
      expect(readMessagesTool?.annotations?.readOnlyHint).toBe(false);

      const wsBoard = workstreamChannelId(IDS.wsA);
      const subRes = await callWithCaller(
        client,
        'subscribe_channel',
        { channel: wsBoard, delivery: 'passive', topic: 'Auth board' },
        IDS.agentA2
      );
      expect(subRes.isError).toBeFalsy();

      const postRes = await callWithCaller(
        client,
        'send_message',
        { to: wsBoard, body: 'API contract frozen.' },
        IDS.agentA1
      );
      expect(postRes.isError).toBeFalsy();

      const readRes = await callWithCaller(
        client,
        'read_messages',
        { target: wsBoard },
        IDS.agentA2
      );
      const readData = readRes.structuredContent as { messages: Array<{ body: string }> };
      expect(readData.messages).toHaveLength(1);
      expect(readData.messages[0]?.body).toBe('API contract frozen.');

      const listRes = await callWithCaller(client, 'list_channels', {}, IDS.agentA1);
      const listData = listRes.structuredContent as { channels: Array<{ id: string }> };
      expect(listData.channels.map((c) => c.id)).toContain(wsBoard);

      const unsubRes = await callWithCaller(
        client,
        'unsubscribe_channel',
        { channel: wsBoard },
        IDS.agentA2
      );
      const unsubData = unsubRes.structuredContent as { removed: boolean };
      expect(unsubData.removed).toBe(true);

      // Failed 1:1 DM returns isError: true over MCP
      gw.postMessage = async () => {
        throw new FactoryApiError('postMessage', 503, { detail: 'Service unavailable.' });
      };
      const failedDm = await callWithCaller(
        client,
        'send_message',
        { to: IDS.agentA2, body: 'Should fail loudly' },
        IDS.agentA1
      );
      expect(failedDm.isError).toBe(true);
      expect((failedDm.content as Array<{ text: string }>)[0]?.text).toContain('Failed to deliver message');
    } finally {
      await close();
    }
  });
});
