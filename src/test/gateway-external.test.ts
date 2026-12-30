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

const gateway = () => new SdkFactoryGateway({ apiKey: 'fk-test' });

describe('SdkFactoryGateway operations of the external server', () => {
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
    factory(() =>
      Response.json(
        { status: 402, title: 'Payment Required', detail: 'Out of credits.', code: 'insufficient_credits' },
        { status: 402, headers: { 'Content-Type': 'application/problem+json' } }
      )
    );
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

  it('lists environments and computers in the fields a target needs', async () => {
    factory(() =>
      Response.json({
        environments: [
          {
            id: 'env-1',
            name: 'Payments',
            scope: 'organization',
            status: 'ready',
            isDefault: true,
            repositories: [{ url: 'https://github.com/example/payments', script: 'npm ci' }],
            source: { id: 's', name: 'base', supportsRepositories: true, supportsSetupScripts: true, provider: { id: 'p', name: 'P' } },
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      })
    );
    await expect(gateway().listEnvironments()).resolves.toEqual([
      { id: 'env-1', name: 'Payments', status: 'ready', isDefault: true, repositories: ['https://github.com/example/payments'] },
    ]);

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

  it('reads pending elicitations as requests: what is asked, the choices, and the ID to answer with', async () => {
    const sent = factory(() =>
      Response.json({
        elicitations: [
          {
            type: 'permission',
            requestId: 'req-1',
            toolUses: [
              {
                toolUse: { type: 'tool_use', id: 'tu-1', name: 'Execute', input: { command: 'git push' } },
                confirmationType: 'exec',
                details: { type: 'exec', fullCommand: 'git push', command: 'git' },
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
            questions: [{ index: 0, topic: 'Currency', question: 'Which currency?', options: ['JPY', 'USD'], context: 'ignored' }],
          },
        ],
      })
    );
    await expect(gateway().listSessionElicitations(SESSION_ID)).resolves.toEqual([
      {
        type: 'permission',
        requestId: 'req-1',
        actions: [{ tool: 'Execute', confirmationType: 'exec', input: { command: 'git push' } }],
        options: [
          { label: 'Allow once', value: 'proceed_once' },
          { label: 'Deny', value: 'cancel' },
        ],
      },
      {
        type: 'ask-user',
        requestId: 'req-2',
        questions: [{ index: 0, topic: 'Currency', question: 'Which currency?', options: ['JPY', 'USD'] }],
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

  it("reports a session's credits only when Factory does", async () => {
    const session = { sessionId: SESSION_ID, status: 'idle', messageCount: 2, createdAt: 1, updatedAt: 2 };
    factory(() => Response.json({ ...session, factoryCredits: 3.2 }));
    await expect(gateway().getSession(SESSION_ID)).resolves.toMatchObject({ factoryCredits: 3.2 });
    factory(() => Response.json(session));
    expect(await gateway().getSession(SESSION_ID)).not.toHaveProperty('factoryCredits');
  });
});
