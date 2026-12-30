import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { FactoryApiError } from '../core/gateway.js';
import { workstreamChannelId } from '../core/types.js';
import { createSwarmMcpServer } from '../mcp/server.js';
import { buildStandardFixture, IDS } from './fixture.js';

async function connectTestClient(enableBoards: boolean) {
  const gw = buildStandardFixture();
  const runtime = createSwarmMcpServer({
    config: {
      apiKey: 'fk-test',
      enableBoards,
    },
    gateway: gw,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-droid', version: '1.0.0' });
  await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, gw, boardStore: runtime.boardStore, close: async () => Promise.all([client.close(), runtime.server.close()]) };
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
  it.each([false, true])('distinguishes waking DMs from board posts in both MCP surfaces (boards=%s)', async (boards) => {
    const { client, close } = await connectTestClient(boards);
    try {
      const { tools } = await client.listTools();
      const send = tools.find(tool => tool.name === 'send_message')!;
      const instructions = client.getInstructions()!;
      const dm = instructions.split('\n').find(line => line.includes('GitHub'));
      expect(dm).toMatch(/DM.*discover.*read_session.*GitHub.*send_message.*status checks.*FYIs/);
      expect(send.description).toContain(dm?.slice(2));

      if (boards) {
        const board = instructions.split('\n').find(line => line.includes('dead-end hypotheses'));
        expect(board).toMatch(/ws:<workstreamId>.*ch:<slug>.*traces.*cross-file findings.*turn boundaries.*passive/);
        expect(send.description).toContain(board?.slice(2));
        expect(send.inputSchema.properties?.expect_reply).toMatchObject({
          description: expect.stringMatching(/default false.*thread replies/i),
        });
      } else {
        expect(instructions).not.toContain('ws:');
        expect(send.description).not.toContain('ws:');
      }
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
      expect(sendProps).toEqual(['attachments', 'body', 'to']);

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

  it.each([false, true])('sends mixed local attachments in one DM (boards=%s)', async (boards) => {
    const { client, gw, close } = await connectTestClient(boards);
    const dir = await mkdtemp(join(tmpdir(), 'swarm-'));
    try {
      const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer();
      const doc = await PDFDocument.create();
      doc.addPage();
      const pdf = Buffer.from(await doc.save());
      const note = 'Updated café hours 東京\n';
      const files = { 'note.txt': note, 'pixel.PNG': png, 'page.pdf': pdf };
      const attachments = Object.keys(files).map(name => join(dir, name));
      await Promise.all(Object.entries(files).map(([name, data]) => writeFile(join(dir, name), data)));

      const result = await callWithCaller(client, 'send_message', {
        to: IDS.agentA2, body: 'Review these files.', attachments,
      }, IDS.agentA1);
      expect(result.isError).toBeFalsy();
      expect(gw.postedMessages).toHaveLength(1);
      const [post] = gw.postedMessages;
      expect(post?.text).not.toContain(dir);
      expect(post?.images).toEqual([{ type: 'base64', mediaType: 'image/png', data: png.toString('base64') }]);
      expect(post?.files).toEqual([
        { type: 'text', mediaType: 'text/plain', mime: 'text/plain', name: 'note.txt', data: note },
        { type: 'base64', mediaType: 'application/pdf', name: 'page.pdf', data: pdf.toString('base64') },
      ]);
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks policy and board targets before reading files, and never posts a partial DM', async () => {
    const { client, gw, boardStore, close } = await connectTestClient(true);
    const dir = await mkdtemp(join(tmpdir(), 'swarm-'));
    try {
      const send = (to: string, attachments: string[]) =>
        callWithCaller(client, 'send_message', { to, body: 'Review', attachments }, IDS.wsA);
      const missing = join(dir, 'missing.txt');
      for (const [to, why] of [
        [IDS.agentB1, 'Policy denied'],
        [workstreamChannelId(IDS.wsA), 'Board channels'],
        ['ch:updates', 'Board channels'],
      ] as const) {
        const result = await send(to, [missing]);
        expect(result.isError).toBe(true);
        expect(result.content).toMatchObject([{ text: expect.stringContaining(why) }]);
      }
      expect(await boardStore.list()).toEqual([]);

      const good = join(dir, 'ok.txt');
      const bad = join(dir, 'binary');
      const alias = join(dir, 'alias');
      await writeFile(good, 'safe');
      await writeFile(bad, Buffer.from([0xc3, 0x28]));
      await writeFile(join(dir, '.env'), 'private');
      await symlink(join(dir, '.env'), alias);
      for (const path of [missing, 'relative.txt', dir, bad, alias]) {
        expect((await send(IDS.agentA1, [good, path])).isError).toBe(true);
      }
      expect(gw.postedMessages).toEqual([]);
      expect((await send(IDS.agentA1, [good])).isError).toBeFalsy();
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces text and aggregate byte limits without a separate file-count cap', async () => {
    const { client, gw, close } = await connectTestClient(false);
    const dir = await mkdtemp(join(tmpdir(), 'swarm-'));
    try {
      const path = join(dir, 'report.txt');
      const send = (count: number) => callWithCaller(client, 'send_message', {
        to: IDS.agentA2, body: 'Review', attachments: Array(count).fill(path),
      }, IDS.agentA1);
      await writeFile(path, 'é'.repeat(256 * 1024));
      expect((await send(12)).isError).toBeFalsy();
      expect(gw.postedMessages[0]?.files).toHaveLength(12);
      expect((await send(31)).isError).toBe(true);
      await writeFile(path, 'é'.repeat(256 * 1024) + 'x');
      expect((await send(1)).isError).toBe(true);
      expect(gw.postedMessages).toHaveLength(1);
    } finally {
      await close();
      await rm(dir, { recursive: true, force: true });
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

  it('filters records without consuming other views and appends labels without editing or waking the author', async () => {
    const { client, gw, close } = await connectTestClient(true);
    const channel = workstreamChannelId(IDS.wsA);
    const call = async (id: string, name: string, args: Record<string, unknown>) => {
      const result = await callWithCaller(client, name, args, id);
      expect(result.isError).toBeFalsy();
      return result.structuredContent as Record<string, unknown>;
    };
    const read = (args: Record<string, unknown>) => call(IDS.agentA2, 'read_messages', { target: channel, ...args });
    try {
      await call(IDS.agentA2, 'subscribe_channel', { channel, topic: 'Investigation' });
      const kinds = ['finding', 'dead_end', 'claim', 'handoff', 'question'];
      const ids: unknown[] = [];
      for (const kind of kinds) {
        const { messageId } = await call(IDS.agentA1, 'send_message', { to: channel, kind, body: 'Same text' });
        ids.push(messageId);
      }
      const writer = (await gw.listContextDocuments('space_ws_a')).find(d => d.path.includes('/writers/'))!;
      const original = await gw.getContextDocumentByPath('space_ws_a', writer.path);
      const labels = ['verified', 'disproved', 'superseded', 'stale'];
      for (const label of labels) {
        await call(IDS.wsA, 'label_message', { channel, message_id: ids[0], label });
      }
      expect(await gw.getContextDocumentByPath('space_ws_a', writer.path)).toEqual(original);
      expect(gw.postedMessages).toHaveLength(0);
      for (const [i, kind] of kinds.entries()) {
        expect((await read({ kind })).messages).toMatchObject([{ id: ids[i], kind }]);
        expect((await read({ kind })).messages).toEqual([]);
      }
      const snapshot = structuredClone([...gw.docs.values()]);
      const inspect = (args: Record<string, unknown>) => call(IDS.agentA2, 'inspect_channel', { channel, ...args });
      const first = await inspect({ thread_id: ids[0], limit: 1 });
      expect(first.messages).toMatchObject([{ id: ids[0], kind: 'finding' }]);
      expect(first.channel).toMatchObject({ id: channel, topic: 'Investigation' });
      expect(first.subscribers).toContainEqual(expect.objectContaining({
        sessionId: IDS.agentA2, delivery: 'passive', cursors: expect.objectContaining({ finding: { [IDS.agentA1]: 1 } }),
      }));
      const page = await inspect({ thread_id: ids[0], limit: 1, cursor: first.cursor });
      expect(page.messages).toMatchObject([{ kind: 'label', label: 'verified', targetId: ids[0] }]);
      expect((await inspect({ kind: 'label' })).messages).toHaveLength(labels.length);
      for (const caller of [IDS.wsB, IDS.taskOfA1]) {
        expect((await callWithCaller(client, 'inspect_channel', { channel }, caller)).isError).toBe(true);
      }
      expect([...gw.docs.values()]).toEqual(snapshot);
      const annotations = (await read({ kind: 'label' })).messages;
      expect(annotations).toMatchObject(labels.map(label => ({ label, targetId: ids[0], senderId: IDS.wsA })));
      expect((await read({})).messages).toHaveLength(9);
      expect((await read({ cursor: {} })).messages).toHaveLength(9);
      expect((await read({})).messages).toEqual([]);
      const label = { channel, message_id: ids[0], label: 'verified' };
      for (const [id, args] of [
        [IDS.wsB, label],
        [IDS.wsA, { ...label, channel: IDS.agentA1 }],
        [IDS.wsA, { ...label, channel: 'ch:unrelated' }],
        [IDS.wsA, { ...label, label: 'unknown' }],
        [IDS.wsA, { ...label, message_id: (annotations as { id: string }[])[0]!.id }],
      ] as const) {
        expect((await callWithCaller(client, 'label_message', args, id)).isError).toBe(true);
      }
      expect((await read({})).messages).toEqual([]);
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
      expect(listed.tools.find(t => t.name === 'inspect_channel')?.annotations?.readOnlyHint).toBe(true);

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
