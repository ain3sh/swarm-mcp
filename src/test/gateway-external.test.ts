import { afterEach, describe, expect, it, vi } from 'vitest';

import { FactoryApiError, SdkFactoryGateway } from '../core/gateway.js';

const SESSION_ID = '44444444-4444-4444-8444-444444444441';

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

/** Stubs Factory with one answer and records what each request carried, never its credentials. */
function factory(answer: () => Response): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
    const req = new Request(...request);
    const text = await req.text();
    sent.push({
      method: req.method,
      path: new URL(req.url).pathname,
      body: text ? JSON.parse(text) : undefined,
    });
    return answer();
  });
  return sent;
}

const problem = (status: number, detail: string, code?: string) =>
  Response.json({ status, title: 'Problem', detail, ...(code && { code }) }, { status, headers: { 'Content-Type': 'application/problem+json' } });

const gateway = () => new SdkFactoryGateway({ apiKey: 'fk-test' });

describe('SdkFactoryGateway as the RunGateway of the external server', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('launches with the target and prompt alone and returns the accepted session and message', async () => {
    const sent = factory(() =>
      Response.json({ sessionId: SESSION_ID, computerId: 'computer-1', messageId: 'msg-1' }, { status: 202 })
    );
    const target = { kind: 'environment', environmentId: 'env-1' } as const;
    await expect(
      gateway().executeDroidTurn({ target, prompt: 'Fix the double charge.' })
    ).resolves.toEqual({ sessionId: SESSION_ID, messageId: 'msg-1' });
    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/api/v0/droid/execute',
        body: { target, prompt: 'Fix the double charge.' },
      },
    ]);
  });

  it("throws Factory's refusal of a launch as a FactoryApiError, and a request that never got an answer as something else", async () => {
    const launch = { target: { kind: 'computer', computerId: 'c-1' }, prompt: 'Go.' } as const;
    factory(() => problem(402, 'Out of credits.', 'insufficient_credits'));
    await expect(gateway().executeDroidTurn(launch)).rejects.toMatchObject({
      name: 'FactoryApiError',
      status: 402,
      code: 'insufficient_credits',
    });

    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const dropped = await gateway().executeDroidTurn(launch).catch((err: unknown) => err);
    expect(dropped).toBeInstanceOf(Error);
    expect(dropped).not.toBeInstanceOf(FactoryApiError);
  });

  describe('listEnvironments', () => {
    const source = (unavailable?: true) => ({
      id: 's',
      name: 'base',
      supportsRepositories: true,
      supportsSetupScripts: true,
      provider: { id: 'p', name: 'P' },
      ...(unavailable && { unavailable }),
    });
    const repo = (name: string) => ({ url: `https://github.com/example/${name}`, script: 'npm ci' });
    const wanted = { repositories: [repo('wanted')], source: source() };

    it.each([
      ['what the active build checked out, not what the next build is configured with', { ...wanted, status: 'ready', activeRepositories: [repo('built')] }, { status: 'ready', repositories: ['https://github.com/example/built'] }],
      ['no repositories when the active build has none', { ...wanted, status: 'ready', activeRepositories: [] }, { status: 'ready', repositories: [] }],
      ['the configured repositories while nothing has been built', { ...wanted, status: 'building' }, { status: 'building', repositories: ['https://github.com/example/wanted'] }],
      ["Factory's own status when it is not ready", { ...wanted, status: 'failed', source: source(true) }, { status: 'failed', repositories: ['https://github.com/example/wanted'] }],
      ['unavailable when it is ready on a source that is gone', { ...wanted, status: 'ready', source: source(true) }, { status: 'unavailable', repositories: ['https://github.com/example/wanted'] }],
      ['unavailable when the source of its active build is gone', { ...wanted, status: 'ready', activeSource: source(true) }, { status: 'unavailable', repositories: ['https://github.com/example/wanted'] }],
      ['ready when only the source of its next build is gone', { ...wanted, status: 'ready', source: source(true), activeSource: source() }, { status: 'ready', repositories: ['https://github.com/example/wanted'] }],
    ])('reports %s', async (_rule, environment, launchable) => {
      factory(() =>
        Response.json({ environments: [{ id: 'env-1', name: 'Payments', scope: 'organization', isDefault: true, createdAt: 1, updatedAt: 2, ...environment }] })
      );
      await expect(gateway().listEnvironments()).resolves.toEqual([{ id: 'env-1', name: 'Payments', isDefault: true, ...launchable }]);
    });
  });

  it('lists computers with their status and cloned directories when Factory knows them', async () => {
    factory(() =>
      Response.json({
        computers: [
          { id: 'c-1', name: 'laptop', providerType: 'byom', status: 'active', clonedRepoDirectories: ['/home/me/payments'], createdAt: 1 },
          { id: 'c-2', name: 'bare', providerType: 'e2b', createdAt: 2 },
        ],
      })
    );
    await expect(gateway().listComputers()).resolves.toEqual([
      { id: 'c-1', name: 'laptop', status: 'active', clonedRepoDirectories: ['/home/me/payments'] },
      { id: 'c-2', name: 'bare' },
    ]);
  });

  it('reads pending elicitations as requests with everything a person decides on, and the ID to answer with', async () => {
    const details = {
      type: 'exec',
      fullCommand: 'git push --force origin main',
      command: 'git',
      impactLevel: 'high',
      riskLevelReason: 'Rewrites published history.',
    };
    const sent = factory(() =>
      Response.json({
        elicitations: [
          {
            type: 'permission',
            requestId: 'req-1',
            toolUses: [
              {
                toolUse: { type: 'tool_use', id: 'tu-1', name: 'Execute', input: { command: 'git push --force origin main' } },
                confirmationType: 'exec',
                details,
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
            toolCallId: 'tc-1',
            blocking: true,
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
              { index: 1, topic: 'Currency', question: 'Which currency?', options: ['JPY', 'USD'] },
            ],
          },
        ],
      })
    );
    await expect(gateway().listSessionElicitations(SESSION_ID)).resolves.toEqual([
      {
        type: 'permission',
        requestId: 'req-1',
        actions: [{ tool: 'Execute', input: { command: 'git push --force origin main' }, details }],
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
          { index: 1, topic: 'Currency', question: 'Which currency?', options: ['JPY', 'USD'] },
        ],
      },
    ]);
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET /api/v0/sessions/${SESSION_ID}/elicitations`]);
  });

  it('answers one elicitation and interrupts a session on their own routes', async () => {
    const answers = factory(() => Response.json({ requestId: 'req-1', selectedOption: 'proceed_once' }));
    await expect(
      gateway().answerSessionElicitation(SESSION_ID, 'req-1', { selectedOption: 'proceed_once' })
    ).resolves.toEqual({ requestId: 'req-1', selectedOption: 'proceed_once' });
    expect(answers).toMatchObject([
      { method: 'POST', path: `/api/v0/sessions/${SESSION_ID}/elicitations/req-1`, body: { selectedOption: 'proceed_once' } },
    ]);

    const stops = factory(() => Response.json({ status: 'idle' }));
    await expect(gateway().interruptSession(SESSION_ID)).resolves.toEqual({ status: 'idle' });
    expect(stops).toMatchObject([{ method: 'POST', path: `/api/v0/sessions/${SESSION_ID}/interrupt` }]);
  });

  describe('getRunSession', () => {
    const session = { sessionId: SESSION_ID, title: 'Double charge fix', status: 'running', messageCount: 2, createdAt: 1, updatedAt: 2 };
    const link = { provider: 'github', source: 'tool', createdAt: 3 };

    it('reads in one request whether the session is working, when that changed, its credits, and each link with what was done to it', async () => {
      const sent = factory(() =>
        Response.json({
          ...session,
          factoryCredits: 3.2,
          artifacts: [
            { id: 'pr', url: 'https://github.com/example/payments/pull/42', kind: 'pull_request', title: 'Fix double charge', action: 'create', ...link },
            { id: 'issue', url: 'https://github.com/example/payments/issues/7', kind: 'issue', action: 'view', ...link },
          ],
        })
      );
      await expect(gateway().getRunSession(SESSION_ID)).resolves.toEqual({
        sessionId: SESSION_ID,
        status: 'running',
        updatedAt: 2,
        factoryCredits: 3.2,
        artifacts: [
          { id: 'pr', url: 'https://github.com/example/payments/pull/42', kind: 'pull_request', title: 'Fix double charge', provider: 'github', action: 'create' },
          { id: 'issue', url: 'https://github.com/example/payments/issues/7', kind: 'issue', provider: 'github', action: 'view' },
        ],
      });
      expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([`GET /api/v0/sessions/${SESSION_ID}`]);
    });

    it('reports neither credits nor an action Factory did not send', async () => {
      factory(() => Response.json({ ...session, artifacts: [{ id: 'doc', url: 'https://example.com/notes', kind: 'document' }] }));
      await expect(gateway().getRunSession(SESSION_ID)).resolves.toEqual({
        sessionId: SESSION_ID,
        status: 'running',
        updatedAt: 2,
        artifacts: [{ id: 'doc', url: 'https://example.com/notes', kind: 'document' }],
      });
    });

    it('answers null for a session Factory does not show this key, and throws any other refusal', async () => {
      factory(() => problem(404, 'Session does not exist.'));
      await expect(gateway().getRunSession(SESSION_ID)).resolves.toBeNull();
      factory(() => problem(503, 'Unavailable.'));
      await expect(gateway().getRunSession(SESSION_ID)).rejects.toMatchObject({ name: 'FactoryApiError', status: 503 });
    });
  });
});
