import { expect, it } from 'vitest';

import { runBoards } from '../boards.js';
import { workstreamChannelId } from '../core/types.js';
import { buildStandardFixture, IDS } from './fixture.js';

it('gates board commands, posts as the authenticated human and pages a thread without subscribing', async () => {
  const gw = buildStandardFixture();
  const channel = workstreamChannelId(IDS.wsA);
  const env = { FACTORY_API_KEY: 'test' };
  const run = (...args: string[]) => runBoards(args, env, gw);
  const post = ['post', channel, '--body', 'Status?'];
  for (const off of ['0', 'false', 'off']) {
    await expect(runBoards(post, { ...env, SWARM_BOARDS: off }, gw)).rejects.toThrow(/disabled/);
  }
  await expect(run(...post, '--sender', IDS.wsA)).rejects.toThrow();
  await expect(run(...post, '--kind', 'label')).rejects.toThrow();
  await expect(run('inspect', channel, '--wake')).rejects.toThrow();
  await expect(run('inspect', channel, '--limit', '0x10')).rejects.toThrow(/limit/);
  expect(gw.docs.size).toBe(0);

  const root = await run(...post, '--kind', 'question');
  if (typeof root === 'string' || !('message' in root)) throw Error('Expected a post');
  expect(root.message.senderId).toMatch(/^human:/);
  const thread = ['--thread', root.message.id];
  await run('post', channel, ...thread, '--body', 'Ready');
  const before = structuredClone([...gw.docs.values()]);
  const first = await run('inspect', channel, ...thread, '--limit', '1');
  if (typeof first === 'string' || !('cursor' in first)) throw Error('Expected a page');
  expect(first.messages).toEqual([root.message]);
  const page = await run('inspect', channel, ...thread, '--cursor', JSON.stringify(first.cursor));
  expect(page).toMatchObject({ messages: [{ body: 'Ready', threadId: root.message.id }], subscribers: [] });
  gw.getWhoami = async () => ({ userId: 'service', principalKind: 'service' });
  await expect(run('inspect', channel)).rejects.toThrow(/Human credentials/);
  await expect(run(...post)).rejects.toThrow(/Human credentials/);
  expect([...gw.docs.values()]).toEqual(before);
  expect(gw.postedMessages).toEqual([]);
});
