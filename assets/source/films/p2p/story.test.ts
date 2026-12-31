import { expect, it } from 'vitest';

import type { PostMessageOutput, PostMessageParams } from '../../../../src/core/gateway.js';
import { loadConfigFromEnv } from '../../../../src/core/types.js';
import { createSwarmMcpServer } from '../../../../src/mcp/server.js';
import { connectInMemory, FakeFactoryGateway, makeAgent, makeOrchestrator, makeSession, makeTask } from '../../../../src/test/fixture.js';
import { FACTS } from '../shared/facts.js';
import { CALLS, CAST, ENV, RECEIVED, type Call, type Who } from './story.js';

const calls: Call[] = Object.values(CALLS);

/** Factory with the film's cast in it. It issues the message ids the film draws, in the order the DMs land. */
class FilmFactory extends FakeFactoryGateway {
  private readonly messageIds = calls.flatMap((call) => ('sent' in call ? [call.sent.droidMessageId] : []));

  constructor() {
    super();
    const cast = Object.values(CAST);
    for (const m of cast) if (m.kind === 'orchestrator') this.addSession(makeOrchestrator(m.id, m.title, { status: m.status }));
    for (const m of cast) if (m.kind === 'agent') this.addSession(makeAgent(m.id, CAST[m.in].id, m.title, { status: m.status }));
    for (const m of cast) if (m.kind === 'task') this.addSession(makeTask(m.id, CAST[m.under].id, m.title, { status: m.status }));
    for (const m of cast) if (m.kind === 'session') this.addSession(makeSession({ sessionId: m.id, title: m.title, status: m.status }));
  }

  override async postMessage(params: PostMessageParams): Promise<PostMessageOutput> {
    return { ...(await super.postMessage(params)), messageId: this.messageIds.shift()! };
  }
}

it('the P2P film draws what the server answers: peers, send_message results, refusals and the DM a recipient reads', async ({ onTestFinished }) => {
  const factory = new FilmFactory();
  const { client, close } = await connectInMemory(createSwarmMcpServer({ config: { apiKey: 'fk-film' }, gateway: factory }).server, 'p2p-film');
  onTestFinished(async () => { await close(); });

  const { tools } = await client.listTools();
  expect(FACTS).toContain(`${tools.length} tools`);
  expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(calls.map((call) => call.tool)));

  for (const call of calls) {
    const caller: Who = call.caller;
    const answer = await client.callTool({ name: call.tool, arguments: call.args, _meta: { assemblySessionId: CAST[caller].id } });
    if ('refused' in call) {
      expect(answer).toMatchObject({ isError: true, content: [{ type: 'text', text: call.refused }] });
    } else if ('sent' in call) {
      expect(answer.isError).toBeFalsy();
      expect(answer.structuredContent).toEqual(call.sent);
    } else {
      expect(answer.isError).toBeFalsy();
      expect((answer.structuredContent as { peers: unknown[] }).peers).toEqual(call.peers.map((peer) => expect.objectContaining(peer)));
    }
  }

  // Two DMs landed, each on the session its call named; the refused ones reached nobody
  expect(factory.postedMessages.map((m) => m.sessionId)).toEqual([CALLS.dm.args.to, CALLS.sibling.args.to]);
  expect(factory.postedMessages[0]?.text).toBe(RECEIVED);
});

it('the P2P film names the only setting the server reads', () => {
  expect(loadConfigFromEnv({ [ENV]: 'fk-film' })).toEqual({ apiKey: 'fk-film' });
  expect(() => loadConfigFromEnv({})).toThrow(ENV);
});
