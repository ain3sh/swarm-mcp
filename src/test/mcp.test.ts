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
  it('advertises and returns an identical DM contract with boards on and off', async () => {
    const off = await connectTestClient(false);
    const on = await connectTestClient(true);
    try {
      const send = async (client: Client) => (await client.listTools()).tools.find(t => t.name === 'send_message');
      expect(await send(on.client)).toEqual(await send(off.client));
      for (const { client, gw } of [on, off]) {
        const dm = { to: IDS.agentA2, body: 'Check this.' };
        for (const extra of [{ topic: 'Ignored?' }, { thread_id: IDS.wsA }, { expect_reply: true }, { kind: 'claim' }]) {
          expect((await callWithCaller(client, 'send_message', { ...dm, ...extra }, IDS.agentA1)).isError).toBe(true);
        }
        expect(gw.postedMessages).toHaveLength(0);
        const receipt = await callWithCaller(client, 'send_message', dm, IDS.agentA1);
        expect(receipt.structuredContent).toMatchObject({ recipientId: dm.to, droidMessageId: expect.any(String) });
        expect(receipt.structuredContent).not.toHaveProperty('deliveries');
      }
    } finally {
      await Promise.all([off.close(), on.close()]);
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
      expect(client.getInstructions()).toContain('Plain text stays here');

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
        [workstreamChannelId(IDS.wsA), 'recipient session UUID'],
        ['ch:updates', 'recipient session UUID'],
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
    const read = (args: Record<string, unknown>) => call(IDS.agentA2, 'board_inbox', { channel, ...args });
    try {
      await call(IDS.agentA2, 'board_follow', { channel, delivery: 'passive' });
      const kinds = ['finding', 'dead_end', 'claim', 'handoff', 'question'];
      const ids: unknown[] = [];
      for (const kind of kinds) {
        const { id: messageId } = await call(IDS.agentA1, 'board_post', { channel, kind, body: 'Same text' });
        ids.push(messageId);
      }
      const writer = (await gw.listContextDocuments('space_ws_a')).find(d => d.path.includes('/writers/'))!;
      const original = await gw.getContextDocumentByPath('space_ws_a', writer.path);
      const labels = ['verified', 'disproved', 'superseded', 'stale'];
      for (const label of labels) {
        await call(IDS.wsA, 'board_label', { channel, message_id: ids[0], label });
      }
      expect(await gw.getContextDocumentByPath('space_ws_a', writer.path)).toEqual(original);
      expect(gw.postedMessages).toHaveLength(0);
      for (const [i, kind] of kinds.entries()) {
        expect((await read({ kind })).messages).toMatchObject([{ id: ids[i], kind }]);
        expect((await read({ kind })).messages).toEqual([]);
      }
      const snapshot = structuredClone([...gw.docs.values()]);
      const inspect = (args: Record<string, unknown>) => call(IDS.agentA2, 'board_read', { channel, ...args });
      const first = await inspect({ thread_id: ids[0], limit: 1 });
      expect(first.messages).toMatchObject([{ id: ids[0], kind: 'finding' }]);
      expect(Object.keys(first).sort()).toEqual(['messages', 'next_cursor']);
      const page = await call(IDS.agentA2, 'board_read', { cursor: first.next_cursor });
      expect(page.messages).toMatchObject([{ kind: 'label', label: 'verified', target: ids[0] }]);
      expect((await inspect({ kind: 'label' })).messages).toHaveLength(labels.length);
      for (const caller of [IDS.wsB, IDS.taskOfA1]) {
        expect((await callWithCaller(client, 'board_read', { channel }, caller)).isError).toBe(true);
      }
      expect([...gw.docs.values()]).toEqual(snapshot);
      const annotations = (await read({ kind: 'label' })).messages;
      expect(annotations).toMatchObject(labels.map(label => ({ label, target: ids[0], sender: IDS.wsA })));
      expect((await read({})).messages).toHaveLength(9);
      expect((await inspect({})).messages).toHaveLength(9);
      expect((await read({})).messages).toEqual([]);
      const label = { channel, message_id: ids[0], label: 'verified' };
      for (const [id, args] of [
        [IDS.wsB, label],
        [IDS.wsA, { ...label, channel: IDS.agentA1 }],
        [IDS.wsA, { ...label, channel: 'ch:unrelated' }],
        [IDS.wsA, { ...label, label: 'unknown' }],
        [IDS.wsA, { ...label, message_id: (annotations as { id: string }[])[0]!.id }],
      ] as const) {
        expect((await callWithCaller(client, 'board_label', args, id)).isError).toBe(true);
      }
      expect((await read({})).messages).toEqual([]);
    } finally {
      await close();
    }
  });

  it('pages a stable channel index, rejects mixed selectors and preserves the saved inbox on invalid calls', async () => {
    const { client, gw, close } = await connectTestClient(true);
    gw.spaces.set('org', { id: 'org', name: 'swarm-boards', accessScope: 'organization' });
    const call = (name: string, args: Record<string, unknown>) => callWithCaller(client, name, args, IDS.wsA);
    try {
      const post = (channel: string) => call('board_post', { channel, body: 'Ready' });
      for (const id of ['ch:one', 'ch:two']) await post(id);
      expect((await callWithCaller(client, 'board_read', {}, IDS.taskOfA1)).isError).toBe(true);
      const start = await call('board_read', { limit: 1 });
      const cursor = (start.structuredContent as { next_cursor: string }).next_cursor;
      expect(cursor).toEqual(expect.any(String));
      await post('ch:three');
      const docs = structuredClone([...gw.docs.values()]);
      for (const args of [{ cursor, limit: 3 }, { cursor, channel: 'ch:one' }, { kind: 'claim' }, { cursor: {} }]) {
        expect((await call('board_read', args)).isError).toBe(true);
      }
      const end = await call('board_read', { cursor });
      expect(end.structuredContent).not.toHaveProperty('next_cursor');
      expect((end.structuredContent as { channels: unknown[] }).channels).toHaveLength(1);
      expect(JSON.stringify(end.structuredContent)).not.toContain('ch:three');
      expect([...gw.docs.values()]).toEqual(docs);
    } finally {
      await close();
    }
  });

  it('accounts for escaped text and cursor overhead before committing only the returned inbox records', async () => {
    const { client, boardStore, close } = await connectTestClient(true);
    const channel = workstreamChannelId(IDS.wsA);
    const run = async (name: string, args: Record<string, unknown>) => {
      const res = await callWithCaller(client, name, args, IDS.agentA1);
      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ text: string }>)[0]!.text;
      expect(text).toEqual(JSON.stringify(res.structuredContent));
      expect(text).not.toMatch(/human:|localSeq|cursors|subscribers|expectReply/);
      const data = res.structuredContent as { messages?: { body: string }[]; next_cursor?: string; more?: boolean };
      if (text.length > 16_000) {
        expect(data.messages).toHaveLength(1);
        expect(data.messages![0]!.body.length).toBe(32_000);
      }
      return data;
    };
    try {
      const bodies = ['start', '"'.repeat(4_000), '\n'.repeat(4_000), '🚀'.repeat(16_000), 'end'];
      for (const body of bodies) await boardStore.postHuman({ channel, body });
      expect((await callWithCaller(client, 'board_inbox', { channel }, IDS.agentA1)).isError).toBe(true);
      await run('board_follow', { channel, delivery: 'passive' });
      let read = await run('board_read', { channel });
      const preview = [...read.messages!];
      while (read.next_cursor) {
        read = await run('board_read', { cursor: read.next_cursor });
        preview.push(...read.messages!);
      }
      expect(preview.map(m => m.body)).toEqual(bodies);
      for (const [i, expected] of [bodies.slice(0, 2), [bodies[2]], [bodies[3]], [bodies[4]]].entries()) {
        const result = await run('board_inbox', { channel });
        expect(result.messages!.map(m => m.body)).toEqual(expected);
        expect(result.more).toBe(i < 3 ? true : undefined);
      }
      expect(await run('board_inbox', { channel })).toEqual({ messages: [] });
    } finally {
      await close();
    }
  });

  it('registers board tools when SWARM_BOARDS=1 and runs subscribe -> post -> read -> list -> unsubscribe', async () => {
    const { client, gw, close } = await connectTestClient(true);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(
        ['discover', 'send_message', 'search_sessions', 'read_session', 'board_read', 'board_inbox', 'board_post', 'board_follow', 'board_label']
      );
      const readMessagesTool = listed.tools.find((t) => t.name === 'board_inbox');
      expect(readMessagesTool?.annotations?.readOnlyHint).toBe(false);
      expect(listed.tools.find(t => t.name === 'board_read')?.annotations?.readOnlyHint).toBe(true);

      const wsBoard = workstreamChannelId(IDS.wsA);
      const subRes = await callWithCaller(
        client,
        'board_follow',
        { channel: wsBoard, delivery: 'passive' },
        IDS.agentA2
      );
      expect(subRes.isError).toBeFalsy();

      const postRes = await callWithCaller(
        client,
        'board_post',
        { channel: wsBoard, body: 'API contract frozen.' },
        IDS.agentA1
      );
      expect(postRes.isError).toBeFalsy();

      const readRes = await callWithCaller(
        client,
        'board_inbox',
        { channel: wsBoard },
        IDS.agentA2
      );
      const readData = readRes.structuredContent as { messages: Array<{ body: string }> };
      expect(readData.messages).toHaveLength(1);
      expect(readData.messages[0]?.body).toBe('API contract frozen.');

      const listRes = await callWithCaller(client, 'board_read', {}, IDS.agentA1);
      const listData = listRes.structuredContent as { channels: Array<{ channel: string }> };
      expect(listData.channels.map((c) => c.channel)).toContain(wsBoard);

      const unsubRes = await callWithCaller(
        client,
        'board_follow',
        { channel: wsBoard, delivery: 'off' },
        IDS.agentA2
      );
      expect(unsubRes.structuredContent).toEqual({ delivery: 'off' });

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
