import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';

import { FactoryApiError, type RawMessage, type RawSession } from '../core/gateway.js';
import { connectExternalClient, deferred, FakeClock, FakeFactoryGateway, makeSession } from './fixture.js';

const SESSION = '55555555-5555-4555-8555-555555555551';
const SESSION_URL = `https://app.factory.ai/sessions/${SESSION}`;
const ENVIRONMENT = { kind: 'environment', environmentId: 'env-payments' } as const;
const EXTERNAL_TOOLS = ['list_targets', 'start_run', 'get_run', 'find_sessions', 'read_session', 'answer_request', 'stop_session', 'search_docs'];
const EXTERNAL_RESOURCES = ['factory://start', 'factory://pricing'];
const EXTERNAL_PROMPTS = ['delegate', 'draft_feedback'];
const SWARM_TOOLS = ['discover', 'send_message', 'search_sessions', 'read_session', 'board_read', 'board_inbox', 'board_post', 'board_follow', 'board_label'];

type Line = Partial<RawMessage> & { id: string; role: string };

const user = (id: string, extra: Partial<RawMessage> = {}): Line => ({ id, role: 'user', ...extra });
const droid = (text: string, extra: Partial<RawMessage> = {}): Line => ({
  id: `a_${randomUUID().slice(0, 8)}`,
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...extra,
});

/** One session whose transcript is `lines`, oldest first. */
function seed(gw: FakeFactoryGateway, status: RawSession['status'], lines: Line[], session: Partial<RawSession> = {}): void {
  gw.addSession(makeSession({ sessionId: SESSION, title: 'Double charge fix', status, ...session }));
  for (const line of lines) gw.addMessage(SESSION, { content: [{ type: 'text', text: `request ${line.id}` }], ...line });
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError, content: result.content, data: result.structuredContent as Record<string, unknown> };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Pages newest first, as a transcript API may, and counts the pages it serves. */
class NewestFirstGateway extends FakeFactoryGateway {
  pages = 0;
  override async getMessages(sessionId: string, params?: { limit?: number; cursor?: string }) {
    this.pages += 1;
    const all = [...(this.transcripts.get(sessionId) ?? [])].reverse();
    const from = Number(params?.cursor ?? 0);
    const to = from + (params?.limit ?? 50);
    return { messages: all.slice(from, to), hasMore: to < all.length, ...(to < all.length && { nextCursor: String(to) }) };
  }
}

/** A launch the test settles by hand, as Factory would after provisioning. */
function stalledLaunch(gw: FakeFactoryGateway) {
  const { promise, resolve, reject } = deferred<{ sessionId: string; messageId: string }>();
  gw.launch = () => promise;
  return {
    accept: async () => {
      resolve(gw.accept(gw.launched[0]!));
      await flush();
    },
    fail: async (err: unknown) => {
      reject(err);
      await flush();
    },
  };
}

describe('the --external server', () => {
  it('registers exactly its eight tools, two resources and two prompts, each tool with an output schema, and marks which ones only read', async () => {
    const { client, close } = await connectExternalClient();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(EXTERNAL_TOOLS);
      expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual(EXTERNAL_RESOURCES);
      expect((await client.listPrompts()).prompts.map((prompt) => prompt.name)).toEqual(EXTERNAL_PROMPTS);
      for (const tool of tools) expect(tool.outputSchema).toBeDefined();
      const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name);
      expect(readOnly).toEqual(['list_targets', 'get_run', 'find_sessions', 'read_session', 'search_docs']);
      const harmless = tools.filter((tool) => tool.annotations?.destructiveHint === false).map((tool) => tool.name);
      expect(harmless).toEqual(['stop_session']);
    } finally {
      await close();
    }
  });

  it.each([
    [[], { capabilities: ['tools'], tools: SWARM_TOOLS }],
    [['--external'], { capabilities: ['prompts', 'resources', 'tools'], tools: EXTERNAL_TOOLS, resources: EXTERNAL_RESOURCES, prompts: EXTERNAL_PROMPTS }],
  ])('started over stdio with %j, offers %j', async (flags, offered) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../../bin/swarm-mcp.mjs', import.meta.url)), ...flags],
      env: { PATH: process.env.PATH ?? '', FACTORY_API_KEY: 'fixture' },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'test-host', version: '1.0.0' });
    try {
      await client.connect(transport);
      const capabilities = Object.keys(client.getServerCapabilities() ?? {}).sort();
      expect({
        capabilities,
        tools: (await client.listTools()).tools.map((tool) => tool.name),
        ...(capabilities.includes('resources') && { resources: (await client.listResources()).resources.map((resource) => resource.uri) }),
        ...(capabilities.includes('prompts') && { prompts: (await client.listPrompts()).prompts.map((prompt) => prompt.name) }),
      }).toEqual(offered);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('list_targets', () => {
  async function targets(query?: string) {
    const { client, gw, close } = await connectExternalClient();
    gw.environments.push(
      { id: 'env-web', name: 'Web', status: 'building', repositories: ['https://github.com/example/storefront'] },
      { id: 'env-payments', name: 'Payments', status: 'ready', isDefault: true, repositories: ['https://github.com/example/billing'] },
      { id: 'env-empty', name: 'Scratch', status: 'ready', repositories: [] }
    );
    gw.computers.push(
      { id: 'c-laptop', name: 'factory-laptop', status: 'active', clonedRepoDirectories: ['/home/me/storefront'] },
      { id: 'c-agent', name: 'mission-agent-1' }
    );
    try {
      return (await call(client, 'list_targets', query === undefined ? {} : { query })).data;
    } finally {
      await close();
    }
  }

  it('lists environments, the default first, before computers, with where each runs code', async () => {
    expect(await targets()).toEqual({
      total: 5,
      targets: [
        { name: 'Payments', target: ENVIRONMENT, status: 'ready', repositories: ['https://github.com/example/billing'] },
        { name: 'Web', target: { kind: 'environment', environmentId: 'env-web' }, status: 'building', repositories: ['https://github.com/example/storefront'] },
        { name: 'Scratch', target: { kind: 'environment', environmentId: 'env-empty' }, status: 'ready' },
        { name: 'factory-laptop', target: { kind: 'computer', computerId: 'c-laptop' }, status: 'active', repositories: ['/home/me/storefront'] },
        { name: 'mission-agent-1', target: { kind: 'computer', computerId: 'c-agent' } },
      ],
    });
  });

  it.each([
    ['payments', ['Payments']],
    ['STOREFRONT', ['Web', 'factory-laptop']],
    ['example billing', ['Payments']],
    ['storefront laptop', ['factory-laptop']],
    ['nowhere', []],
  ])('matches every word of %j against names and repositories', async (query, names) => {
    const { targets: found, total } = (await targets(query)) as { targets: Array<{ name: string }>; total: number };
    expect(found.map((target) => target.name)).toEqual(names);
    expect(total).toBe(names.length);
  });

  it('returns at most 20 targets and says how many matched', async () => {
    const { client, gw, close } = await connectExternalClient();
    gw.environments.push({ id: 'env-1', name: 'Payments', status: 'ready', repositories: [] });
    for (let i = 0; i < 323; i++) gw.computers.push({ id: `c-${i}`, name: `execution-${i}` });
    try {
      const all = (await call(client, 'list_targets')).data as { targets: Array<{ name: string }>; total: number };
      expect(all.total).toBe(324);
      expect(all.targets.map((target) => target.name)).toEqual(['Payments', ...Array.from({ length: 19 }, (_, i) => `execution-${i}`)]);
      expect((await call(client, 'list_targets', { query: 'execution-32' })).data).toMatchObject({ total: 4 });
    } finally {
      await close();
    }
  });

  it("returns Factory's refusal as a tool error", async () => {
    const { client, gw, close } = await connectExternalClient();
    gw.listComputers = async () => {
      throw new FactoryApiError('listComputers', 403, { detail: 'This feature is not enabled.', code: 'feature_disabled' });
    };
    try {
      const refused = await call(client, 'list_targets');
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([
        { type: 'text', text: 'Factory API listComputers failed (403 feature_disabled): This feature is not enabled.' },
      ]);
    } finally {
      await close();
    }
  });
});

describe('start_run', () => {
  it('returns a handle before Factory answers, and get_run reports it as starting', async () => {
    const { client, gw, close } = await connectExternalClient();
    stalledLaunch(gw);
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Fix double charges.' })).data;
      expect(gw.launched).toEqual([{ target: ENVIRONMENT, prompt: 'Fix double charges.' }]);
      expect((await call(client, 'get_run', { runId })).data).toEqual({ runId, state: 'starting' });
    } finally {
      await close();
    }
  });

  it('once accepted, names the session and a handle any other process can read', async () => {
    const { client, gw, close } = await connectExternalClient();
    const launch = stalledLaunch(gw);
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Fix double charges.' })).data;
      await launch.accept();
      const [sessionId] = [...gw.sessions.keys()];
      const accepted = (await call(client, 'get_run', { runId })).data;
      expect(accepted).toEqual({
        runId: `${sessionId}:${gw.transcripts.get(sessionId!)![0]!.id}`,
        state: 'running',
        sessionId,
        sessionUrl: `https://app.factory.ai/sessions/${sessionId}`,
      });

      const elsewhere = await connectExternalClient({ gateway: gw });
      try {
        expect((await call(elsewhere.client, 'get_run', { runId: accepted.runId })).data).toEqual(accepted);
        expect((await call(elsewhere.client, 'get_run', { runId })).data).toMatchObject({ runId, state: 'unknown' });
      } finally {
        await elsewhere.close();
      }
    } finally {
      await close();
    }
  });

  it('follows up in a session, and the handle tracks the new request, not the old answer', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Fixed. Opened PR #42.')]);
    try {
      const { runId } = (await call(client, 'start_run', { target: { kind: 'session', sessionId: SESSION_URL }, prompt: 'Cover timeouts too.' })).data;
      await flush();
      expect(gw.launched[0]?.target).toEqual({ kind: 'session', sessionId: SESSION });
      const followUp = gw.transcripts.get(SESSION)!.at(-1)!;
      expect((await call(client, 'get_run', { runId })).data).toEqual({
        runId: `${SESSION}:${followUp.id}`,
        state: 'running',
        sessionId: SESSION,
        sessionUrl: SESSION_URL,
      });
    } finally {
      await close();
    }
  });

  it("reports Factory's refusal as failed with its reason", async () => {
    const { client, gw, close } = await connectExternalClient();
    const launch = stalledLaunch(gw);
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Go.' })).data;
      await launch.fail(new FactoryApiError('executeDroidTurn', 402, { detail: 'Out of credits.', code: 'insufficient_credits' }));
      expect((await call(client, 'get_run', { runId })).data).toEqual({
        runId,
        state: 'failed',
        reason: 'Factory API executeDroidTurn failed (402 insufficient_credits): Out of credits.',
      });
    } finally {
      await close();
    }
  });

  it.each([
    ['the connection died', new TypeError('fetch failed')],
    ['Factory answered 504', new FactoryApiError('executeDroidTurn', 504, { detail: 'Gateway timeout.' })],
  ])('reports unknown when %s, and never sends the launch again', async (_case, failure) => {
    const { client, gw, close } = await connectExternalClient();
    const launch = stalledLaunch(gw);
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Go.' })).data;
      await launch.fail(failure);
      for (const waitSeconds of [0, 20]) {
        const run = (await call(client, 'get_run', { runId, waitSeconds })).data;
        expect(run).toMatchObject({ runId, state: 'unknown', check: expect.stringContaining('find_sessions') });
        expect(run.check).toContain(failure.message);
      }
      expect(gw.launched).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('reports a handle this process never issued as unknown, and starts nothing', async () => {
    const { client, gw, close } = await connectExternalClient();
    try {
      const runId = randomUUID();
      expect((await call(client, 'get_run', { runId })).data).toEqual({
        runId,
        state: 'unknown',
        check: expect.stringContaining('find_sessions'),
      });
      expect(gw.launched).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it.each([
    [{ target: { kind: 'template', templateId: 't-1' }, prompt: 'Go.' }],
    [{ target: { kind: 'environment', environmentId: 'env-1', computerId: 'c-1' }, prompt: 'Go.' }],
    [{ target: ENVIRONMENT, prompt: 'Go.', model: 'opus' }],
  ])('refuses %j without launching', async (args) => {
    const { client, gw, close } = await connectExternalClient();
    try {
      expect((await call(client, 'start_run', args)).isError).toBe(true);
      expect(gw.launched).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe('get_run on an accepted request', () => {
  const PR = { id: 'pr', url: 'https://github.com/example/payments/pull/42', kind: 'pull_request' };
  const DOC = { id: 'doc', url: 'https://example.com/notes', kind: 'document' };
  const ref = { runId: `${SESSION}:m1`, sessionId: SESSION, sessionUrl: SESSION_URL };
  const none = { artifacts: [], artifactCount: 0 };

  it.each<[string, RawSession['status'], Line[], Record<string, unknown>]>([
    ['is running while the session works', 'running', [user('m1')], { state: 'running' }],
    [
      'is running with the latest reply as progress',
      'running',
      [user('m1'), droid('Reproduced the double charge.'), { id: 't1', role: 'tool', content: [{ type: 'tool_result', content: 'ok' }] }],
      { state: 'running', progress: 'Reproduced the double charge.' },
    ],
    [
      "is running, not complete, on the idle left over from the previous turn",
      'idle',
      [user('m0'), droid('Answer to the previous request.'), user('m1')],
      { state: 'running' },
    ],
    [
      'is complete with the last reply after the accepted message once idle',
      'idle',
      [user('m0'), droid('Answer to the previous request.'), user('m1'), droid('Looking.'), droid('Fixed. Opened PR #42.')],
      { state: 'complete', answer: 'Fixed. Opened PR #42.', ...none },
    ],
    [
      "is stopped, never complete with the next request's answer",
      'idle',
      [user('m1'), user('m2'), droid('Answer to m2.')],
      { state: 'stopped', reason: 'A later request took over before Droid replied to this one.', ...none },
    ],
    [
      'keeps its own reply when a later request followed',
      'idle',
      [user('m1'), droid('Answer to m1.'), user('m2'), droid('Answer to m2.')],
      { state: 'complete', answer: 'Answer to m1.', ...none },
    ],
    [
      'keeps its own reply while a later request is still running',
      'running',
      [user('m1'), droid('Answer to m1.'), user('m2'), droid('Working on m2.')],
      { state: 'complete', answer: 'Answer to m1.', ...none },
    ],
    [
      'reads through tool results and reminders stored under the user role',
      'idle',
      [
        user('m1'),
        droid('Let me look.'),
        user('r1', { content: [{ type: 'tool_result', content: 'ok' }] }),
        user('r2', { visibility: 'llm_only' }),
        user('r3', { visibility: 'user_only' }),
        droid('Done: three findings.'),
      ],
      { state: 'complete', answer: 'Done: three findings.', ...none },
    ],
    [
      'is stopped when the reply ended early',
      'idle',
      [user('m1'), droid('Halfway through the'), droid('', { endedEarly: true })],
      { state: 'stopped', reason: 'Droid was stopped before it finished this reply.', progress: 'Halfway through the', ...none },
    ],
    [
      'is failed with the reply when the reply is an error',
      'idle',
      [user('m1'), droid('The model is overloaded.', { isError: true })],
      { state: 'failed', reason: 'The model is overloaded.', ...none },
    ],
  ])('%s', async (_rule, status, lines, expected) => {
    const { client, gw, close } = await connectExternalClient({ clock: new FakeClock() });
    seed(gw, status, lines);
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...expected });
    } finally {
      await close();
    }
  });

  it('is stopped once an idle session has gone a minute without replying', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'idle', [user('m1', { createdAt: clock.now() })]);
    try {
      clock.advance(59_999);
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'running' });
      clock.advance(1);
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'stopped',
        reason: 'The session went idle without replying to this request.',
        ...none,
      });
    } finally {
      await close();
    }
  });

  it('is running while the transcript does not hold the accepted message yet, and unknown once the session has sat a minute without it', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'idle', [user('m0'), droid('Answer to the previous request.')], { updatedAt: clock.now() });
    try {
      clock.advance(59_999);
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'running' });
      clock.advance(1);
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'unknown',
        check: expect.stringContaining('read_session'),
      });
    } finally {
      await close();
    }
  });

  it('reads an idle session from its transcript alone: its computer, which holds any pending prompt, may be gone', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Done.')]);
    gw.listSessionElicitations = async () => {
      throw new FactoryApiError('listSessionElicitations', 503, { detail: 'Failed to connect to session daemon' });
    };
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'complete', answer: 'Done.', ...none });
      expect((await call(client, 'read_session', { sessionId: SESSION })).data).toMatchObject({
        status: 'idle',
        latestRunId: ref.runId,
        requests: [],
      });
    } finally {
      await close();
    }
  });

  it('needs input while a prompt is pending, though Droid has already said something', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1'), droid('I need a decision.')]);
    const requests = [
      {
        type: 'ask-user' as const,
        requestId: 'req-1',
        questions: [{ index: 0, topic: 'Currency', question: 'Which currency?', options: ['JPY', 'USD'] }],
      },
    ];
    gw.elicitations.set(SESSION, requests);
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'needs_input', requests });
    } finally {
      await close();
    }
  });

  it('is unknown, naming the session, while Factory cannot read the session back yet', async () => {
    const { client, close } = await connectExternalClient();
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'unknown',
        check: expect.stringContaining(SESSION_URL),
      });
    } finally {
      await close();
    }
  });

  it('leads the result with PRs and reports credits only when the session does', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Fixed.')], { artifacts: [DOC, PR], factoryCredits: 3.2 });
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'complete',
        answer: 'Fixed.',
        artifacts: [PR, DOC],
        artifactCount: 2,
        factoryCredits: 3.2,
      });
      delete gw.sessions.get(SESSION)!.factoryCredits;
      expect((await call(client, 'get_run', { runId: ref.runId })).data).not.toHaveProperty('factoryCredits');
    } finally {
      await close();
    }
  });

  const longTurn = (before: number, after: number): Line[] => [
    ...Array.from({ length: before }, (_, i) => droid(`history ${i}`)),
    user('m1'),
    ...Array.from({ length: after }, (_, i) => droid(`step ${i}`)),
    droid('Finished the long turn.'),
  ];

  it.each([
    ['oldest first', () => new FakeFactoryGateway(), 250, 60, undefined],
    ['newest first, stopping at the accepted message', () => new NewestFirstGateway(), 900, 130, 2],
    ['newest first on one short page', () => new NewestFirstGateway(), 0, 3, 1],
  ])('finds the answer of a long turn when Factory pages %s', async (_order, make, before, after, pages) => {
    const gateway = make();
    const { client, gw, close } = await connectExternalClient({ gateway });
    seed(gw, 'idle', longTurn(before, after));
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toMatchObject({ state: 'complete', answer: 'Finished the long turn.' });
      if (gateway instanceof NewestFirstGateway) expect(gateway.pages).toBe(pages);
    } finally {
      await close();
    }
  });

  it('is unknown, not complete, when it cannot read as far as the latest message', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', longTurn(10, 1_000));
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'unknown',
        check: expect.stringContaining('1000 messages'),
      });
    } finally {
      await close();
    }
  });

  it.each([['not-a-run'], [`${SESSION}:`]])('reports the malformed handle %j as unknown', async (runId) => {
    const { client, close } = await connectExternalClient();
    try {
      expect((await call(client, 'get_run', { runId })).data).toMatchObject({ runId, state: 'unknown' });
    } finally {
      await close();
    }
  });
});

describe('get_run waitSeconds', () => {
  async function started(clock: FakeClock) {
    const connection = await connectExternalClient({ clock });
    const launch = stalledLaunch(connection.gw);
    const { runId } = (await call(connection.client, 'start_run', { target: ENVIRONMENT, prompt: 'Fix double charges.' })).data;
    return { ...connection, launch, runId };
  }

  const finish = (gw: FakeFactoryGateway) => {
    const [sessionId] = [...gw.sessions.keys()];
    gw.addMessage(sessionId!, droid('Fixed.') as RawMessage);
    gw.sessions.get(sessionId!)!.status = 'idle';
  };

  it('waits through starting and running and returns as soon as the answer is there', async () => {
    const clock = new FakeClock();
    const { client, gw, launch, runId, close } = await started(clock);
    const steps = [launch.accept, () => {}, () => finish(gw), () => expect.unreachable('slept after the answer')];
    clock.onSleep = () => steps.shift()!();
    try {
      const run = (await call(client, 'get_run', { runId, waitSeconds: 20 })).data;
      expect(run).toMatchObject({ state: 'complete', answer: 'Fixed.' });
      expect(clock.slept).toEqual([5_000, 5_000, 5_000]);
    } finally {
      await close();
    }
  });

  it.each([
    [12, [5_000, 5_000, 2_000]],
    [undefined, []],
  ])('given waitSeconds %j on work that keeps running, sleeps %j and returns the current state', async (waitSeconds, slept) => {
    const clock = new FakeClock();
    const { client, launch, runId, close } = await started(clock);
    await launch.accept();
    try {
      const run = (await call(client, 'get_run', { runId, ...(waitSeconds !== undefined && { waitSeconds }) })).data;
      expect(run).toMatchObject({ state: 'running' });
      expect(clock.slept).toEqual(slept);
    } finally {
      await close();
    }
  });

  it('stops waiting when Droid asks a question', async () => {
    const clock = new FakeClock();
    const { client, gw, launch, runId, close } = await started(clock);
    await launch.accept();
    const requests = [{ type: 'permission' as const, requestId: 'req-1', actions: [{ tool: 'Execute', confirmationType: 'exec', input: { command: 'git push' } }], options: [{ label: 'Allow once', value: 'proceed_once' }] }];
    clock.onSleep = () => void gw.elicitations.set([...gw.sessions.keys()][0]!, requests);
    try {
      expect((await call(client, 'get_run', { runId, waitSeconds: 20 })).data).toMatchObject({ state: 'needs_input', requests });
      expect(clock.slept).toEqual([5_000]);
    } finally {
      await close();
    }
  });

  it('refuses to wait longer than 20 seconds', async () => {
    const waitSeconds = 21;
    const clock = new FakeClock();
    const { client, runId, close } = await started(clock);
    try {
      expect((await call(client, 'get_run', { runId, waitSeconds })).isError).toBe(true);
      expect(clock.slept).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe('find_sessions', () => {
  it('finds a session by a phrase from its messages and returns the matching message', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1', { content: [{ type: 'text', text: 'Fix the double charge in Payments.' }] }), droid('Fixed.')]);
    gw.addSession(makeSession({ sessionId: '55555555-5555-4555-8555-555555555552', title: 'Unrelated', updatedAt: Date.now() - 5_000 }));
    try {
      expect((await call(client, 'find_sessions', { query: '"double charge"' })).data).toEqual({
        sessions: [
          {
            sessionId: SESSION,
            title: 'Double charge fix',
            updatedAt: expect.any(String),
            hits: [{ messageId: 'm1', snippet: 'Fix the double charge in Payments.' }],
          },
        ],
      });
    } finally {
      await close();
    }
  });

  it('lists recent sessions, newest first, when no phrase is given', async () => {
    const { client, gw, close } = await connectExternalClient();
    const now = Date.now();
    gw.addSession(makeSession({ sessionId: SESSION, title: 'Older', updatedAt: now - 86_400_000 }));
    gw.addSession(makeSession({ sessionId: '55555555-5555-4555-8555-555555555552', title: 'Newer', updatedAt: now }));
    try {
      expect((await call(client, 'find_sessions')).data).toEqual({
        sessions: [
          { sessionId: '55555555-5555-4555-8555-555555555552', title: 'Newer', updatedAt: new Date(now).toISOString() },
          { sessionId: SESSION, title: 'Older', updatedAt: new Date(now - 86_400_000).toISOString() },
        ],
      });
    } finally {
      await close();
    }
  });
});

describe('read_session', () => {
  it('reads the newest page with status, pending requests, links and credits, and the handle of the latest request', async () => {
    const { client, gw, close } = await connectExternalClient();
    const PR = { id: 'pr', url: 'https://github.com/example/payments/pull/42', kind: 'pull_request' };
    seed(gw, 'running', [user('m1'), droid('Fixed.'), user('m2'), user('r1', { visibility: 'llm_only' }), droid('Running the tests.')], {
      artifacts: [PR],
      factoryCredits: 1.5,
    });
    const requests = [{ type: 'ask-user' as const, requestId: 'req-1', questions: [{ index: 0, topic: 'Currency', question: 'Which currency?', options: ['JPY'] }] }];
    gw.elicitations.set(SESSION, requests);
    try {
      const read = (await call(client, 'read_session', { sessionId: SESSION_URL })).data;
      expect(read).toEqual({
        status: 'running',
        latestRunId: `${SESSION}:m2`,
        requests,
        artifacts: [PR],
        artifactCount: 1,
        factoryCredits: 1.5,
        messages: [
          expect.objectContaining({ id: 'm1', role: 'user', text: 'request m1' }),
          expect.objectContaining({ role: 'assistant', text: 'Fixed.' }),
          expect.objectContaining({ id: 'm2', role: 'user' }),
          expect.objectContaining({ id: 'r1', role: 'user' }),
          expect.objectContaining({ role: 'assistant', text: 'Running the tests.' }),
        ],
      });
      expect((await call(client, 'get_run', { runId: read.latestRunId })).data).toMatchObject({ state: 'needs_input', requests });
    } finally {
      await close();
    }
  });

  it('pages back with nextCursor, and omits what the session does not report', async () => {
    const { client, gw, close } = await connectExternalClient({ gateway: new NewestFirstGateway() });
    seed(gw, 'idle', Array.from({ length: 45 }, (_, i) => droid(`line ${i}`)));
    const texts = (page: Record<string, unknown>) => (page.messages as Array<{ text: string }>).map((message) => message.text);
    const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}`);
    try {
      const newest = (await call(client, 'read_session', { sessionId: SESSION })).data;
      expect(texts(newest)).toEqual(lines(25, 45));
      expect(newest).toMatchObject({ status: 'idle', requests: [], artifacts: [] });
      expect(newest).not.toHaveProperty('latestRunId');
      expect(newest).not.toHaveProperty('factoryCredits');
      const older = (await call(client, 'read_session', { sessionId: SESSION, cursor: newest.nextCursor })).data;
      expect(texts(older)).toEqual(lines(5, 25));
      const oldest = (await call(client, 'read_session', { sessionId: SESSION, cursor: older.nextCursor })).data;
      expect(texts(oldest)).toEqual(lines(0, 5));
      expect(oldest).not.toHaveProperty('nextCursor');
    } finally {
      await close();
    }
  });

  it('says so when the session cannot be read', async () => {
    const { client, close } = await connectExternalClient();
    try {
      const missing = await call(client, 'read_session', { sessionId: SESSION });
      expect(missing.isError).toBe(true);
      expect(missing.content).toEqual([{ type: 'text', text: `Target session "${SESSION}" was not found or is inaccessible.` }]);
    } finally {
      await close();
    }
  });
});

describe('answer_request', () => {
  const pending = (requestId: string) => ({ type: 'ask-user' as const, requestId, questions: [{ index: 0, topic: 'Currency', question: 'Which currency?', options: ['JPY'] }] });

  it.each([
    [{ answers: [{ index: 0, question: 'Which currency?', answer: 'JPY' }] }, {}],
    [{ cancelled: true }, {}],
    [{ selectedOption: 'proceed_once' }, { selectedOption: 'proceed_once' }],
  ])('relays %j and returns what Factory applied', async (response, applied) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1')]);
    gw.elicitations.set(SESSION, [pending('req-1')]);
    try {
      expect((await call(client, 'answer_request', { sessionId: SESSION, requestId: 'req-1', response })).data).toEqual({ requestId: 'req-1', ...applied });
      expect(gw.answered).toEqual([{ sessionId: SESSION, requestId: 'req-1', response }]);
      expect(gw.launched).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('reports an answer to a prompt that is no longer pending as the 409 Factory gave', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1')]);
    try {
      const late = await call(client, 'answer_request', { sessionId: SESSION, requestId: 'req-1', response: { cancelled: true } });
      expect(late.isError).toBe(true);
      expect(late.content).toEqual([
        { type: 'text', text: 'Factory API answerSessionElicitation failed (409 prompt_not_pending): This prompt is not pending.' },
      ]);
    } finally {
      await close();
    }
  });

  it.each([
    [{ answers: [{ index: 0, question: 'Which currency?', answer: 'JPY' }], selectedOption: 'proceed_once' }],
    [{ cancelled: false }],
    [{}],
  ])('refuses the response %j without calling Factory', async (response) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1')]);
    gw.elicitations.set(SESSION, [pending('req-1')]);
    try {
      expect((await call(client, 'answer_request', { sessionId: SESSION, requestId: 'req-1', response })).isError).toBe(true);
      expect(gw.answered).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe('stop_session', () => {
  it('interrupts the session and returns its status, whether it was running or already idle', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1')]);
    try {
      expect((await call(client, 'stop_session', { sessionId: SESSION_URL })).data).toEqual({ status: 'idle' });
      expect((await call(client, 'stop_session', { sessionId: SESSION })).data).toEqual({ status: 'idle' });
      expect(gw.interrupted).toEqual([SESSION, SESSION]);
    } finally {
      await close();
    }
  });

  it("returns Factory's 404 for a session it cannot see", async () => {
    const { client, close } = await connectExternalClient();
    try {
      const missing = await call(client, 'stop_session', { sessionId: SESSION });
      expect(missing.isError).toBe(true);
      expect(missing.content).toEqual([{ type: 'text', text: 'Factory API interruptSession failed (404): Session does not exist.' }]);
    } finally {
      await close();
    }
  });
});
