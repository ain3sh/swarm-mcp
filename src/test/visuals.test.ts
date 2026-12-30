import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';

import { CALLS, FACTS, FOLLOW, LABEL, POSTS } from '../../assets/source/boards/scene/story.js';
import { LABELS, POST_KINDS } from '../core/types.js';
import { createSwarmMcpServer } from '../mcp/server.js';
import { buildStandardFixture } from './fixture.js';

it('the boards walkthrough draws only tools, kinds, labels and delivery modes the server has', async ({ onTestFinished }) => {
  const runtime = createSwarmMcpServer({ config: { apiKey: 'fk-test' }, gateway: buildStandardFixture() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-droid', version: '1.0.0' });
  await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
  onTestFinished(async () => { await Promise.all([client.close(), runtime.server.close()]); });
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);

  expect(FACTS).toContain(`${tools.length} tools`);
  expect(names).toEqual(expect.arrayContaining([...Object.values(CALLS).map(([tool]) => tool), FOLLOW.tool]));

  const drawn = Object.values(POSTS).flat();
  expect(POST_KINDS).toEqual(expect.arrayContaining(drawn.map((post) => post.kind)));
  expect(LABELS).toEqual(expect.arrayContaining([LABEL, ...drawn.flatMap((post) => ('label' in post ? [post.label] : []))]));

  const follow = tools.find((tool) => tool.name === FOLLOW.tool)?.inputSchema.properties?.delivery;
  expect(follow).toMatchObject({ enum: expect.arrayContaining([FOLLOW.wake, FOLLOW.passive]) });
});
