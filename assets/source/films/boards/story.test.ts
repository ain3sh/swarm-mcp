import { expect, it } from 'vitest';

import { LABELS, POST_KINDS } from '../../../../src/core/types.js';
import { connectTestClient } from '../../../../src/test/fixture.js';
import { FACTS } from '../shared/facts.js';
import { CALLS, FOLLOW, LABEL, POSTS } from './story.js';

it('the boards walkthrough draws only tools, kinds, labels and delivery modes the server has', async ({ onTestFinished }) => {
  const { client, close } = await connectTestClient();
  onTestFinished(async () => { await close(); });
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
