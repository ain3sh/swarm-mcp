import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { MemoryBoardStore } from './board.js';
import { createSwarmMcpServer } from './server.js';
import { buildStandardFixture, IDS } from './test-helpers.js';
import { workstreamChannelId } from './types.js';

async function connectTestClient(enableBoards: boolean) {
  const gw = buildStandardFixture();
  const runtime = createSwarmMcpServer({
    config: {
      apiKey: 'fk-test',
      allowRunningSessions: false,
      allowPlainSessions: false,
      enableBoards,
      boardSpaceName: 'swarm-boards',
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

describe('MCP protocol end-to-end (InMemoryTransport + _meta.assemblySessionId)', () => {
  it('registers 5 core tools when SWARM_BOARDS=0 with readOnlyHint annotations', async () => {
    const { client, close } = await connectTestClient(false);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'discover',
        'read_messages',
        'read_session',
        'search_sessions',
        'send_message',
      ]);
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      expect(byName.get('discover')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('search_sessions')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('read_session')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('read_messages')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('send_message')?.annotations?.readOnlyHint).toBe(false);
    } finally {
      await close();
    }
  });

  it('enforces Rule 0 / Rule 1 / Rule 2 from _meta.assemblySessionId over MCP', async () => {
    const { client, close } = await connectTestClient(false);
    try {
      const okTask = await callWithCaller(
        client,
        'send_message',
        { to: IDS.agentA1, body: 'Found the failing spec.' },
        IDS.taskOfA1
      );
      expect(okTask.isError).toBeFalsy();

      const badTask = await callWithCaller(
        client,
        'send_message',
        { to: IDS.wsA, body: 'Bypassing owner' },
        IDS.taskOfA1
      );
      expect(badTask.isError).toBe(true);
      expect((badTask.content as Array<{ text: string }>)[0]?.text).toContain('Rule 0');

      const disc = await callWithCaller(client, 'discover', {}, IDS.agentA1);
      expect(disc.isError).toBeFalsy();
      const discJson = JSON.parse((disc.content as Array<{ text: string }>)[0]!.text);
      expect(discJson.peers.map((p: { sessionId: string }) => p.sessionId)).toEqual([
        IDS.wsA,
        IDS.agentA2,
        IDS.taskOfA1,
      ]);

      const wsSend = await callWithCaller(
        client,
        'send_message',
        { to: IDS.wsB, body: 'Coordinating release order.' },
        IDS.wsA
      );
      expect(wsSend.isError).toBeFalsy();
    } finally {
      await close();
    }
  });

  it('registers board tools when SWARM_BOARDS=1 and runs subscribe -> post -> read -> list -> unsubscribe', async () => {
    const { client, close } = await connectTestClient(true);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(['subscribe_channel', 'unsubscribe_channel', 'list_channels'])
      );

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
      const readJson = JSON.parse((readRes.content as Array<{ text: string }>)[0]!.text);
      expect(readJson.messages).toHaveLength(1);
      expect(readJson.messages[0].body).toBe('API contract frozen.');

      const listRes = await callWithCaller(client, 'list_channels', {}, IDS.agentA1);
      const listJson = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text);
      expect(listJson.channels.map((c: { id: string }) => c.id)).toContain(wsBoard);

      const unsubRes = await callWithCaller(
        client,
        'unsubscribe_channel',
        { channel: wsBoard },
        IDS.agentA2
      );
      const unsubJson = JSON.parse((unsubRes.content as Array<{ text: string }>)[0]!.text);
      expect(unsubJson.removed).toBe(true);
    } finally {
      await close();
    }
  });
});
