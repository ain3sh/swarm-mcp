import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';

import { FactoryApiError, type RawMessage, type RawSession, type RunArtifact } from '../core/gateway.js';
import type { SessionRequest } from '../core/types.js';
import { MAX_WAIT_SECONDS } from '../runs/runs.js';
import { connectExternalClient, deferred, FakeClock, FakeFactoryGateway, makeSession, type RunRead } from './fixture.js';

const SESSION = '55555555-5555-4555-8555-555555555551';
const SESSION_URL = `https://app.factory.ai/sessions/${SESSION}`;
const ENVIRONMENT = { kind: 'environment', environmentId: 'env-payments' } as const;
const EXTERNAL_TOOLS = ['list_targets', 'start_run', 'get_run', 'find_sessions', 'read_session', 'answer_request', 'stop_session', 'search_docs'];
const EXTERNAL_RESOURCES = ['factory://start', 'factory://pricing'];
const EXTERNAL_PROMPTS = ['delegate', 'draft_feedback'];
const SWARM_TOOLS = ['discover', 'send_message', 'search_sessions', 'read_session', 'board_read', 'board_inbox', 'board_post', 'board_follow', 'board_label'];

/** Seeded rows are an hour old unless a test dates them, so nothing reads as "not started yet" by accident. */
const HOUR_AGO = Date.now() - 3_600_000;
const PR: RunArtifact = { id: 'pr', url: 'https://github.com/example/payments/pull/42', kind: 'pull_request', action: 'create' };
const DOC: RunArtifact = { id: 'doc', url: 'https://example.com/notes', kind: 'document', action: 'view' };
/** One prompt of each kind, with everything Factory gives a person to decide it. */
const REQUESTS: SessionRequest[] = [
  {
    type: 'permission',
    requestId: 'req-1',
    actions: [
      {
        tool: 'Execute',
        input: { command: 'git push --force origin main' },
        details: { type: 'exec', fullCommand: 'git push --force origin main', command: 'git', impactLevel: 'high', riskLevelReason: 'Rewrites published history.' },
      },
    ],
    options: [
      { label: 'Allow once', value: 'proceed_once' },
      { label: 'Deny', value: 'cancel' },
    ],
  },
  {
    type: 'ask-user',
    requestId: 'req-2',
    questions: [
      {
        index: 0,
        topic: 'Database',
        question: 'Which database?',
        context: 'Production or scratch?',
        options: ['prod', 'scratch'],
        optionDescriptions: ['Live customer data.', 'Wiped nightly.'],
        multiSelect: false,
      },
    ],
  },
];
const HIDDEN: Array<Partial<RawMessage>> = [{ visibility: 'llm_only' }, { hiddenFromUserViews: true }, { isUserVisible: false }];

type Line = Partial<RawMessage> & { id: string; role: string };

const user = (id: string, extra: Partial<RawMessage> = {}): Line => ({ id, role: 'user', ...extra });
const droid = (text: string, extra: Partial<RawMessage> = {}): Line => ({
  id: `a_${randomUUID().slice(0, 8)}`,
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...extra,
});
const toolCall = (text?: string): Line => ({
  id: `a_${randomUUID().slice(0, 8)}`,
  role: 'assistant',
  content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id: 'tu-1', name: 'Execute', input: { command: 'npm test' } }],
});

/** One session whose transcript is `lines`, oldest first. */
function seed(gw: FakeFactoryGateway, status: RawSession['status'], lines: Line[], session: Partial<RawSession> = {}): void {
  gw.addSession(makeSession({ sessionId: SESSION, title: 'Double charge fix', status, ...session }));
  lines.forEach((line, i) =>
    gw.addMessage(SESSION, { content: [{ type: 'text', text: `request ${line.id}` }], createdAt: HOUR_AGO + i, ...line })
  );
}

/** Every read of Factory the server makes from here on, in order. */
function readsOf(gw: FakeFactoryGateway): RunRead[] {
  const reads: RunRead[] = [];
  gw.onRead = (read) => void reads.push(read);
  return reads;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError, content: result.content, data: result.structuredContent as Record<string, unknown> };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A launch the test settles by hand, as Factory would after provisioning. */
function stalledLaunch(gw: FakeFactoryGateway) {
  const { promise, resolve, reject } = deferred<{ sessionId: string; messageId: string }>();
  gw.launch = () => promise;
  return { accept: () => resolve(gw.accept(gw.launched[0]!)), fail: reject };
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
      { id: 'env-empty', name: 'Scratch', status: 'unavailable', repositories: [] }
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

  it('lists environments, the default first, each with its status and repositories, then computers with what Factory knows of them', async () => {
    expect(await targets()).toEqual({
      total: 5,
      targets: [
        { name: 'Payments', target: ENVIRONMENT, status: 'ready', repositories: ['https://github.com/example/billing'] },
        { name: 'Web', target: { kind: 'environment', environmentId: 'env-web' }, status: 'building', repositories: ['https://github.com/example/storefront'] },
        { name: 'Scratch', target: { kind: 'environment', environmentId: 'env-empty' }, status: 'unavailable', repositories: [] },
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

  it('tells the caller which statuses can start a run', async () => {
    const { client, close } = await connectExternalClient();
    try {
      const { description } = (await client.listTools()).tools.find((tool) => tool.name === 'list_targets')!;
      expect(description).toContain('`ready`');
      expect(description).toContain('`active`');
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

  it('starts one launch per call, also when the same request is sent twice', async () => {
    const { client, gw, close } = await connectExternalClient();
    stalledLaunch(gw);
    try {
      const request = { target: ENVIRONMENT, prompt: 'Fix double charges.' };
      const first = (await call(client, 'start_run', request)).data;
      const second = (await call(client, 'start_run', request)).data;
      expect(first.runId).not.toBe(second.runId);
      expect(gw.launched).toEqual([request, request]);
    } finally {
      await close();
    }
  });

  it('once accepted, names the session and a handle any other process can read', async () => {
    const { client, gw, close } = await connectExternalClient();
    const launch = stalledLaunch(gw);
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Fix double charges.' })).data;
      launch.accept();
      await flush();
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
        expect((await call(elsewhere.client, 'get_run', { runId })).data).toEqual({ runId, state: 'unknown', check: expect.any(String) });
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
      launch.fail(new FactoryApiError('executeDroidTurn', 402, { detail: 'Out of credits.', code: 'insufficient_credits' }));
      await flush();
      expect((await call(client, 'get_run', { runId })).data).toEqual({ runId, state: 'failed', reason: expect.stringContaining('Out of credits.') });
    } finally {
      await close();
    }
  });

  it.each([
    ['the connection died', new TypeError('fetch failed')],
    ['Factory answered 504', new FactoryApiError('executeDroidTurn', 504, { detail: 'Gateway timeout.' })],
  ])('reports unknown when %s, and never sends the launch again', async (_case, failure) => {
    const { client, gw, close } = await connectExternalClient({ clock: new FakeClock() });
    const launch = stalledLaunch(gw);
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Go.' })).data;
      launch.fail(failure);
      await flush();
      for (const waitSeconds of [0, MAX_WAIT_SECONDS]) {
        expect((await call(client, 'get_run', { runId, waitSeconds })).data).toEqual({ runId, state: 'unknown', check: expect.any(String) });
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
      expect((await call(client, 'get_run', { runId })).data).toEqual({ runId, state: 'unknown', check: expect.any(String) });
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
  const ref = { runId: `${SESSION}:m1`, sessionId: SESSION, sessionUrl: SESSION_URL };
  const none = { artifacts: [], artifactCount: 0 };
  const unknown = { state: 'unknown', check: expect.stringContaining(SESSION_URL) };

  it.each<[string, RawSession['status'], Line[], Record<string, unknown>]>([
    [
      'complete with the newest reply once the session is idle',
      'idle',
      [user('m0'), droid('Answer to the previous request.'), user('m1'), droid('Looking.', { openaiPhase: 'commentary' }), droid('Fixed. Opened PR #42.', { openaiPhase: 'final_answer' })],
      { state: 'complete', answer: 'Fixed. Opened PR #42.', ...none },
    ],
    [
      'complete with the newest reply of a model that labels no phase, which a progress note it ended on would be too',
      'idle',
      [user('m1'), droid('Checking the logs.')],
      { state: 'complete', answer: 'Checking the logs.', ...none },
    ],
    [
      'complete with its own answer when a later request has settled too',
      'idle',
      [user('m1'), droid('Answer to m1.'), user('m2'), droid('Answer to m2.')],
      { state: 'complete', answer: 'Answer to m1.', ...none },
    ],
    [
      'complete across the user rows that start no turn: tool results, reminders, notices and hidden rows',
      'idle',
      [
        user('m1', { visibility: 'both' }),
        toolCall('Let me look.'),
        user('r1', { content: [{ type: 'tool_result', content: 'ok' }] }),
        user('r2', { visibility: 'llm_only' }),
        user('r3', { visibility: 'user_only' }),
        user('r4', { systemNotice: true }),
        user('r5', { hiddenFromUserViews: true }),
        droid('Done: three findings.'),
      ],
      { state: 'complete', answer: 'Done: three findings.', ...none },
    ],
    [
      'failed with the reply when the newest reply is an error',
      'idle',
      [user('m1'), droid('Looking.'), droid('The model is overloaded.', { isError: true })],
      { state: 'failed', reason: 'The model is overloaded.', ...none },
    ],
    [
      'stopped when the newest reply ended early',
      'idle',
      [user('m1'), droid('Halfway through the'), droid('', { endedEarly: true })],
      { state: 'stopped', reason: expect.any(String), progress: 'Halfway through the', ...none },
    ],
    [
      'unknown while a later request runs, though its own reply reads as an answer',
      'running',
      [user('m1'), droid('Answer to m1.'), user('m2'), droid('Working on m2.')],
      { ...unknown, progress: 'Answer to m1.' },
    ],
    [
      'unknown when a later request followed a reply that was commentary',
      'idle',
      [user('m1'), droid('I am starting.', { openaiPhase: 'commentary' }), user('m2'), droid('Done.', { openaiPhase: 'final_answer' })],
      { ...unknown, progress: 'I am starting.' },
    ],
    ['unknown, not stopped, when a later request followed before any reply', 'idle', [user('m1'), user('m2'), droid('Answer to m2.')], unknown],
    ['running while the session works', 'running', [user('m1')], { state: 'running' }],
    [
      'running with the newest visible text as progress, past tool calls and hidden rows',
      'running',
      [user('m1'), droid('Reproduced the double charge.'), toolCall(), { id: 't1', role: 'tool', content: [{ type: 'tool_result', content: 'ok' }] }, droid('INTERNAL NOTE', HIDDEN[0])],
      { state: 'running', progress: 'Reproduced the double charge.' },
    ],
    ['unknown when the session is idle and the newest reply is only a tool call', 'idle', [user('m1'), toolCall()], unknown],
    ['unknown when the newest reply calls a tool after its text', 'idle', [user('m1'), toolCall('Running the tests.')], { ...unknown, progress: 'Running the tests.' }],
    ['unknown when the newest reply is commentary', 'idle', [user('m1'), droid('I am starting.', { openaiPhase: 'commentary' })], { ...unknown, progress: 'I am starting.' }],
    ['unknown when the newest reply is blank', 'idle', [user('m1'), droid('Halfway.'), droid('  ')], { ...unknown, progress: 'Halfway.' }],
    ['unknown when the newest reply is still streaming', 'idle', [user('m1'), droid('Partial', { isStreaming: true })], { ...unknown, progress: 'Partial' }],
    [
      'unknown when a block of the newest reply is still streaming',
      'idle',
      [user('m1'), droid('', { content: [{ type: 'text', text: 'Partial', isStreaming: true }] })],
      { ...unknown, progress: 'Partial' },
    ],
    ['unknown, showing none of it, when the only reply is for the model alone', 'idle', [user('m1'), droid('INTERNAL ANSWER', HIDDEN[0])], unknown],
    [
      "unknown when the newest reply is hidden from Factory's own views, though a visible one came before",
      'idle',
      [user('m1'), droid('Visible so far.'), droid('INTERNAL ANSWER', HIDDEN[1])],
      { ...unknown, progress: 'Visible so far.' },
    ],
    ['unknown when the only reply is marked not visible to the user', 'idle', [user('m1'), droid('INTERNAL ANSWER', HIDDEN[2])], unknown],
    ['unknown when the session has sat idle without any reply', 'idle', [user('m1')], unknown],
    [
      'unknown, showing none of it, when a reply for the model alone is marked as an error',
      'idle',
      [user('m1'), droid('INTERNAL ERROR', { ...HIDDEN[0], isError: true })],
      unknown,
    ],
    [
      "unknown, showing none of it, when a reply hidden from Factory's own views is marked as ended early",
      'idle',
      [user('m1'), droid('INTERNAL ANSWER', { ...HIDDEN[1], endedEarly: true })],
      unknown,
    ],
    [
      'unknown when a notice under the assistant role follows the reply, and never shows the notice',
      'idle',
      [user('m1'), droid('Done.'), droid('INTERNAL NOTICE', { systemNotice: true })],
      { ...unknown, progress: 'Done.' },
    ],
    [
      'complete with its own answer, not the next one, when an image alone is the next request',
      'idle',
      [user('m1'), droid('Checking.'), user('m2', { content: [{ type: 'image' }] }), droid('Next answer.')],
      { ...none, state: 'complete', answer: 'Checking.' },
    ],
  ])('is %s', async (_rule, status, lines, expected) => {
    const { client, gw, close } = await connectExternalClient({ clock: new FakeClock() });
    seed(gw, status, lines);
    try {
      const run = (await call(client, 'get_run', { runId: ref.runId })).data;
      expect(run).toEqual({ ...ref, ...expected });
      expect(JSON.stringify(run)).not.toContain('INTERNAL');
    } finally {
      await close();
    }
  });

  it.each<[string, Line]>([
    ['a reply', droid('I am starting.', { id: 'x' })],
    ['a tool result', user('x', { content: [{ type: 'tool_result', content: 'ok' }] })],
    ['a reminder only the model sees', user('x', { visibility: 'llm_only' })],
    ['a note only the person sees', user('x', { visibility: 'user_only' })],
    ['a system notice', user('x', { systemNotice: true })],
    ["a row hidden from Factory's own views", user('x', { hiddenFromUserViews: true })],
    ['a row marked not visible to the user', user('x', { isUserVisible: false })],
    ['a user row with neither text nor an image', user('x', { content: [{ type: 'document' }] })],
  ])('is unknown for a handle that names %s instead of a request', async (_kind, anchor) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), anchor, droid('Done.')]);
    try {
      const runId = `${SESSION}:x`;
      expect((await call(client, 'get_run', { runId })).data).toEqual({ ...ref, runId, ...unknown });
    } finally {
      await close();
    }
  });

  it('is running while an idle session has had under a minute to pick the request up, and unknown after that', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'idle', [user('m0'), droid('Answer to the previous request.'), user('m1', { createdAt: clock.now() })]);
    try {
      clock.advance(59_999);
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'running' });
      clock.advance(1);
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...unknown });
    } finally {
      await close();
    }
  });

  it('is running while the transcript does not hold the accepted message yet, and unknown once an idle session has sat a minute without it', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'idle', [user('m0'), droid('Answer to the previous request.')], { updatedAt: clock.now() });
    const get = async () => (await call(client, 'get_run', { runId: ref.runId })).data;
    try {
      clock.advance(59_999);
      expect(await get()).toEqual({ ...ref, state: 'running' });
      clock.advance(1);
      expect(await get()).toEqual({ ...ref, ...unknown });
      gw.sessions.get(SESSION)!.status = 'pending';
      expect(await get()).toEqual({ ...ref, state: 'running' });
    } finally {
      await close();
    }
  });

  /** `during` moves the session as the transcript read begins; `after` moves it once that read has been served. */
  it.each<[string, (now: number) => Line[], 'during' | 'after', (gw: FakeFactoryGateway) => void, Record<string, unknown>]>([
    [
      'running, never complete with a progress note, when the session starts working as the transcript is read',
      () => [user('m0'), droid('Answer to the previous request.'), user('m1')],
      'during',
      (gw) => gw.addMessage(SESSION, droid('In progress.') as RawMessage),
      { state: 'running', progress: 'In progress.' },
    ],
    [
      'unknown, neither complete with a progress note nor running, when a whole turn starts and ends around the transcript read',
      () => [user('m0'), droid('Answer to the previous request.'), user('m1')],
      'during',
      (gw) => {
        gw.addMessage(SESSION, droid('In progress.') as RawMessage);
        // Factory moves `updatedAt` with every status write, so the session ends idle but changed.
        const session = gw.sessions.get(SESSION)!;
        session.status = 'idle';
        session.updatedAt += 1;
      },
      { ...unknown, progress: 'In progress.' },
    ],
    [
      'running, not needs_input yet, when an idle session goes to work and asks as its prompts are read',
      () => [user('m1'), droid('Which database should I use?')],
      'after',
      (gw) => void gw.elicitations.set(SESSION, REQUESTS),
      { state: 'running', progress: 'Which database should I use?' },
    ],
    [
      'running when a request not yet picked up is picked up and asks as its prompts are read',
      (now) => [user('m1', { createdAt: now })],
      'after',
      (gw) => void gw.elicitations.set(SESSION, REQUESTS),
      { state: 'running' },
    ],  ])('is %s: a session that moves during the look is not settled', async (_rule, lines, when, move, expected) => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'idle', lines(clock.now()));
    let served = false;
    let moved = false;
    gw.onRead = (read) => {
      if (!moved && (when === 'during' ? read === 'getMessages' : served)) {
        moved = true;
        gw.sessions.get(SESSION)!.status = 'running';
        move(gw);
      }
      served ||= read === 'getMessages';
    };
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...expected });
    } finally {
      await close();
    }
  });

  it.each<[string, RawSession['status'], Line[], RunRead[]]>([
    [
      'reads the pending prompts of an idle session between two samples of it, before calling its reply an answer',
      'idle',
      [user('m1'), droid('Done.')],
      ['getRunSession', 'getMessages', 'listSessionElicitations', 'getRunSession'],
    ],
    [
      'reads the pending prompts of an idle session between two samples of it, before calling a reply that is no answer unknown',
      'idle',
      [user('m1'), toolCall()],
      ['getRunSession', 'getMessages', 'listSessionElicitations', 'getRunSession'],
    ],    [
      'samples an idle session again for a request a later one has closed, and reads no pending prompts for it',
      'idle',
      [user('m1'), droid('Answer to m1.'), user('m2'), droid('Answer to m2.')],
      ['getRunSession', 'getMessages', 'getRunSession'],
    ],
    ['reads pending prompts of a working session, which it samples once', 'running', [user('m1'), droid('Looking.')], ['getRunSession', 'getMessages', 'listSessionElicitations']],
    [
      'reads no pending prompts for a request a later one has closed, whose computer may be gone',
      'running',
      [user('m1'), droid('Answer to m1.'), user('m2')],
      ['getRunSession', 'getMessages'],
    ],
    [
      'takes no second sample when a later request followed a reply that is no answer',
      'idle',
      [user('m1'), droid('I am starting.', { openaiPhase: 'commentary' }), user('m2'), droid('Done.')],
      ['getRunSession', 'getMessages'],
    ],
    ['takes no second sample when the transcript does not hold the message', 'idle', [user('m0')], ['getRunSession', 'getMessages']],
  ])('%s', async (_rule, status, lines, expected) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, status, lines);
    const reads = readsOf(gw);
    try {
      await call(client, 'get_run', { runId: ref.runId });
      expect(reads).toEqual(expected);
    } finally {
      await close();
    }
  });

  it.each<[string, RawSession['status'], RunRead, number]>([
    ['the session', 'idle', 'getRunSession', 0],
    ['the transcript', 'idle', 'getMessages', 0],
    ['the session a second time', 'idle', 'getRunSession', 1],
    ['the pending prompts', 'running', 'listSessionElicitations', 0],
  ])('is unknown, naming the failure and the session, when Factory fails to return %s', async (_what, status, failing, after) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, status, [user('m1'), droid('Done.')]);
    let before = after;
    gw.onRead = (read) => {
      if (read === failing && before-- === 0) throw new FactoryApiError(read, 503, { detail: 'Failed to connect to session daemon' });
    };
    try {
      const run = (await call(client, 'get_run', { runId: ref.runId })).data;
      expect(run).toEqual({ ...ref, ...unknown });
      expect(run.check).toContain('Failed to connect to session daemon');
    } finally {
      await close();
    }
  });

  it.each<[string, (gw: FakeFactoryGateway) => void, Record<string, unknown>]>([
    [
      'the prompt it was blocked on is answered and it resumes',
      (gw) => void gw.elicitations.delete(SESSION),
      { state: 'running', progress: 'Checking.' },
    ],
    [
      'a later request arrives with a prompt of its own',
      (gw) => {
        gw.addMessage(SESSION, user('m2') as RawMessage);
        gw.elicitations.set(SESSION, [REQUESTS[1]!]);
      },
      { state: 'running', progress: 'Checking.' },
    ],
  ])('is running, neither complete nor asking with a prompt that may not be its own, when %s just as the prompts are read', async (_what, move, expected) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Checking.')]);
    gw.elicitations.set(SESSION, [REQUESTS[0]!]);
    gw.onRead = (read) => {
      if (read !== 'listSessionElicitations') return;
      move(gw);
      const session = gw.sessions.get(SESSION)!;
      session.status = 'running';
      session.updatedAt += 1;
    };
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...expected });
    } finally {
      await close();
    }
  });

  it('reads rows in the order Factory pages them, whatever their timestamps: a hidden row that shares its time with the reply before it is still the newest', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [
      user('m1'),
      droid('Checking.', { createdAt: HOUR_AGO + 1 }),
      droid('INTERNAL ANSWER', { ...HIDDEN[0], createdAt: HOUR_AGO + 1 }),
    ]);
    for (const row of gw.transcripts.get(SESSION)!) delete row.seq;
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...unknown, progress: 'Checking.' });
    } finally {
      await close();
    }
  });

  it('is unknown with the latest text, never running, when the session cannot be read a second time', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Done.')]);
    const reads: RunRead[] = [];
    gw.onRead = (read) => {
      // Factory answers the second session read with a 404.
      if (read === 'getRunSession' && reads.includes(read)) gw.sessions.delete(SESSION);
      reads.push(read);
    };
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...unknown, progress: 'Done.' });
      expect(reads).toEqual(['getRunSession', 'getMessages', 'listSessionElicitations', 'getRunSession']);
    } finally {
      await close();
    }
  });

  it('needs input, not complete, when a prompt is pending on a session that reads idle twice with a reply that reads as an answer', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Done.')]);
    gw.elicitations.set(SESSION, REQUESTS);
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'needs_input', requests: REQUESTS });
    } finally {
      await close();
    }
  });

  it("is complete when an idle session's computer is not connected and Factory answers 503 for its prompts, and unknown when that read times out or never reaches Factory", async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Done.')]);
    let failure: Error = new FactoryApiError('listSessionElicitations', 503, { detail: 'Session computer is offline or paused' });
    gw.onRead = (read) => {
      if (read === 'listSessionElicitations') throw failure;
    };
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...none, state: 'complete', answer: 'Done.' });
      for (const [later, reason] of [
        [new FactoryApiError('listSessionElicitations', 504, { detail: 'RPC timeout' }), 'RPC timeout'],
        [new TypeError('fetch failed'), 'fetch failed'],
      ] as const) {
        failure = later;
        const run = (await call(client, 'get_run', { runId: ref.runId })).data;
        expect(run).toEqual({ ...ref, ...unknown });
        expect(run.check).toContain(reason);
      }
    } finally {
      await close();
    }
  });
  it('is unknown, naming the session, while Factory cannot read the session back with this key', async () => {
    const { client, close } = await connectExternalClient();
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...unknown });
    } finally {
      await close();
    }
  });

  it('needs input while a prompt is pending, though Droid has already said something, and passes on all a person decides with', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1'), droid('I need a decision.')]);
    gw.elicitations.set(SESSION, REQUESTS);
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, state: 'needs_input', requests: REQUESTS });
    } finally {
      await close();
    }
  });

  it('leads the outcome with pull requests, eight links at most, each with what was done to it, and reports credits only when Factory does', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Fixed.')]);
    const docs = Array.from({ length: 9 }, (_, i) => ({ ...DOC, id: `doc-${i}`, url: `https://example.com/notes/${i}` }));
    gw.outcomes.set(SESSION, { artifacts: [...docs, PR], factoryCredits: 3.2 });
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'complete',
        answer: 'Fixed.',
        artifacts: [PR, ...docs.slice(0, 7)],
        artifactCount: 10,
        factoryCredits: 3.2,
      });
      gw.outcomes.set(SESSION, { artifacts: [{ id: 'bare', url: 'https://example.com/bare', kind: 'link' }] });
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({
        ...ref,
        state: 'complete',
        answer: 'Fixed.',
        artifacts: [{ id: 'bare', url: 'https://example.com/bare', kind: 'link' }],
        artifactCount: 1,
      });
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

  it('finds the answer of a long turn, reading back no further than the page that holds the request', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', longTurn(900, 130));
    const reads = readsOf(gw);
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toMatchObject({ state: 'complete', answer: 'Finished the long turn.' });
      expect(reads.filter((read) => read === 'getMessages')).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it('is unknown, not complete, when ten pages of a hundred do not reach back to the request', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', longTurn(10, 1_000));
    const reads = readsOf(gw);
    try {
      expect((await call(client, 'get_run', { runId: ref.runId })).data).toEqual({ ...ref, ...unknown });
      expect(reads.filter((read) => read === 'getMessages')).toHaveLength(10);
    } finally {
      await close();
    }
  });

  it.each([['not-a-run'], [`${SESSION}:`]])('reports the malformed handle %j as unknown', async (runId) => {
    const { client, close } = await connectExternalClient();
    try {
      expect((await call(client, 'get_run', { runId })).data).toEqual({ runId, state: 'unknown', check: expect.any(String) });
    } finally {
      await close();
    }
  });
});

describe('get_run waitSeconds', () => {
  it('waits through starting and running and returns at the look that finds the answer', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    const launch = stalledLaunch(gw);
    const start = clock.now();
    clock.after(7_000, launch.accept);
    clock.after(12_000, () => {
      const [sessionId] = [...gw.sessions.keys()];
      gw.addMessage(sessionId!, droid('Fixed.') as RawMessage);
      gw.sessions.get(sessionId!)!.status = 'idle';
    });
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Fix double charges.' })).data;
      expect((await call(client, 'get_run', { runId, waitSeconds: MAX_WAIT_SECONDS })).data).toMatchObject({ state: 'complete', answer: 'Fixed.' });
      expect(clock.now() - start).toBe(15_000);
    } finally {
      await close();
    }
  });

  it('answers unknown with the handle and the session when no read finishes inside the wait', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'running', [user('m1')]);
    const runId = `${SESSION}:m1`;
    const start = clock.now();
    gw.onRead = () => clock.sleep(1_500);
    try {
      expect((await call(client, 'get_run', { runId, waitSeconds: 1 })).data).toEqual({
        runId,
        sessionId: SESSION,
        sessionUrl: SESSION_URL,
        state: 'unknown',
        check: expect.stringContaining(SESSION_URL),
      });
      expect(clock.now() - start).toBe(1_000);
    } finally {
      await close();
    }
  });

  it('looks a second time inside a two-second wait', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    seed(gw, 'running', [user('m1')]);
    const reads = readsOf(gw);
    const start = clock.now();
    try {
      expect((await call(client, 'get_run', { runId: `${SESSION}:m1`, waitSeconds: 2 })).data).toMatchObject({ state: 'running' });
      expect(reads.filter((read) => read === 'getMessages')).toHaveLength(2);
      expect(clock.now() - start).toBe(1_000);
    } finally {
      await close();
    }
  });

  it('refuses to wait longer than its limit, without waiting at all', async () => {
    const clock = new FakeClock();
    const { client, gw, close } = await connectExternalClient({ clock });
    stalledLaunch(gw);
    const start = clock.now();
    try {
      const { runId } = (await call(client, 'start_run', { target: ENVIRONMENT, prompt: 'Fix double charges.' })).data;
      expect((await call(client, 'get_run', { runId, waitSeconds: MAX_WAIT_SECONDS + 1 })).isError).toBe(true);
      expect(clock.now()).toBe(start);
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
  const texts = (page: Record<string, unknown>) => (page.messages as Array<{ text: string }>).map((message) => message.text);

  it('reads the newest page as a person sees it, in one session read and one walk, with pending requests, links, credits and the handle of the newest request', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [
      user('m1'),
      droid('Fixed.'),
      user('m2'),
      user('r1', HIDDEN[0]),
      droid('INTERNAL NOTE', HIDDEN[1]),
      droid('INTERNAL ANSWER', HIDDEN[2]),
      droid('Running the tests.'),
    ]);
    gw.outcomes.set(SESSION, { artifacts: [DOC, PR], factoryCredits: 1.5 });
    gw.elicitations.set(SESSION, REQUESTS);
    const reads = readsOf(gw);
    try {
      const read = (await call(client, 'read_session', { sessionId: SESSION_URL })).data;
      expect(read).toEqual({
        status: 'running',
        latestRunId: `${SESSION}:m2`,
        requests: REQUESTS,
        artifacts: [PR, DOC],
        artifactCount: 2,
        factoryCredits: 1.5,
        messages: [
          { id: 'm1', index: expect.any(Number), role: 'user', createdAt: new Date(HOUR_AGO).toISOString(), text: 'request m1' },
          expect.objectContaining({ role: 'assistant', text: 'Fixed.' }),
          expect.objectContaining({ id: 'm2', role: 'user', text: 'request m2' }),
          expect.objectContaining({ role: 'assistant', text: 'Running the tests.' }),
        ],
      });
      expect(reads).toEqual(['getRunSession', 'getMessages', 'listSessionElicitations']);
      expect((await call(client, 'get_run', { runId: read.latestRunId })).data).toMatchObject({ state: 'needs_input' });
    } finally {
      await close();
    }
  });

  it('asks an idle session for no pending prompts, and omits what the session does not report', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), droid('Done.')]);
    const reads = readsOf(gw);
    try {
      expect((await call(client, 'read_session', { sessionId: SESSION })).data).toEqual({
        status: 'idle',
        latestRunId: `${SESSION}:m1`,
        artifacts: [],
        artifactCount: 0,
        messages: [expect.objectContaining({ id: 'm1' }), expect.objectContaining({ text: 'Done.' })],
      });
      expect(reads).toEqual(['getRunSession', 'getMessages']);
    } finally {
      await close();
    }
  });

  it('returns the rest with a note when the pending prompts cannot be read', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1'), droid('Working.')]);
    gw.onRead = (read) => {
      if (read === 'listSessionElicitations') throw new FactoryApiError(read, 503, { detail: 'Failed to connect to session daemon' });
    };
    try {
      expect((await call(client, 'read_session', { sessionId: SESSION })).data).toEqual({
        status: 'running',
        latestRunId: `${SESSION}:m1`,
        note: expect.any(String),
        artifacts: [],
        artifactCount: 0,
        messages: [expect.objectContaining({ id: 'm1' }), expect.objectContaining({ text: 'Working.' })],
      });
    } finally {
      await close();
    }
  });

  it('pages back through older visible messages with nextCursor, and names the newest request and the pending prompts on the newest page only', async () => {
    const { client, gw, close } = await connectExternalClient();
    const line = (i: number): Line => (i === 7 ? user('p7') : droid(`line ${i}`, i === 10 || i === 30 ? HIDDEN[0] : {}));
    const shown = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => from + i).flatMap((i) => (i === 10 || i === 30 ? [] : [i === 7 ? 'request p7' : `line ${i}`]));
    seed(gw, 'running', Array.from({ length: 45 }, (_, i) => line(i)));
    gw.elicitations.set(SESSION, REQUESTS);
    const reads = readsOf(gw);
    try {
      const newest = (await call(client, 'read_session', { sessionId: SESSION })).data;
      expect(texts(newest)).toEqual(shown(25, 45));
      expect(newest).toMatchObject({ latestRunId: `${SESSION}:p7`, requests: REQUESTS, nextCursor: expect.any(String) });
      expect(reads.splice(0)).toEqual(['getRunSession', 'getMessages', 'getMessages', 'listSessionElicitations']);

      const older = (await call(client, 'read_session', { sessionId: SESSION, cursor: newest.nextCursor })).data;
      expect(texts(older)).toEqual(shown(5, 25));
      expect(older).not.toHaveProperty('latestRunId');
      expect(older).not.toHaveProperty('requests');
      expect(reads.splice(0)).toEqual(['getRunSession', 'getMessages']);

      const oldest = (await call(client, 'read_session', { sessionId: SESSION, cursor: older.nextCursor })).data;
      expect(texts(oldest)).toEqual(shown(0, 5));
      expect(oldest).not.toHaveProperty('nextCursor');
    } finally {
      await close();
    }
  });

  it('names no request when ten pages hold none', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'idle', [user('m1'), ...Array.from({ length: 1_000 }, (_, i) => droid(`step ${i}`))]);
    const reads = readsOf(gw);
    try {
      const read = (await call(client, 'read_session', { sessionId: SESSION })).data;
      expect(texts(read)).toEqual(Array.from({ length: 20 }, (_, i) => `step ${980 + i}`));
      expect(read).not.toHaveProperty('latestRunId');
      expect(reads.filter((page) => page === 'getMessages')).toHaveLength(10);
    } finally {
      await close();
    }
  });

  it('shows a request that arrives during the call in neither the messages nor latestRunId', async () => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('q'), droid('Working.')]);
    let served = false;
    gw.onRead = (read) => {
      if (served && !gw.transcripts.get(SESSION)!.some((message) => message.id === 'next')) gw.addMessage(SESSION, user('next', { content: [{ type: 'text', text: 'One more thing.' }] }) as RawMessage);
      served ||= read === 'getMessages';
    };
    try {
      const read = (await call(client, 'read_session', { sessionId: SESSION })).data;
      expect(texts(read)).toEqual(['request q', 'Working.']);
      expect(read.latestRunId).toBe(`${SESSION}:q`);
    } finally {
      await close();
    }
  });

  it('answers with a tool error when the session cannot be read', async () => {
    const { client, close } = await connectExternalClient();
    try {
      expect((await call(client, 'read_session', { sessionId: SESSION })).isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('answer_request', () => {
  it.each([
    [{ answers: [{ index: 0, question: 'Which database?', answer: 'scratch' }] }, 'req-2', {}],
    [{ cancelled: true }, 'req-2', {}],
    [{ selectedOption: 'proceed_once' }, 'req-1', { selectedOption: 'proceed_once' }],
  ])('relays %j and returns what Factory applied', async (response, requestId, applied) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1')]);
    gw.elicitations.set(SESSION, REQUESTS);
    try {
      expect((await call(client, 'answer_request', { sessionId: SESSION, requestId, response })).data).toEqual({ requestId, ...applied });
      expect(gw.answered).toEqual([{ sessionId: SESSION, requestId, response }]);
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
    [{ answers: [{ index: 0, question: 'Which database?', answer: 'scratch' }], selectedOption: 'proceed_once' }],
    [{ cancelled: false }],
    [{}],
  ])('refuses the response %j without calling Factory', async (response) => {
    const { client, gw, close } = await connectExternalClient();
    seed(gw, 'running', [user('m1')]);
    gw.elicitations.set(SESSION, REQUESTS);
    try {
      expect((await call(client, 'answer_request', { sessionId: SESSION, requestId: 'req-2', response })).isError).toBe(true);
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
