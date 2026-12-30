import { afterEach, describe, expect, it, vi } from 'vitest';

import { runBoards } from '../boards.js';
import { FactoryApiError, SdkFactoryGateway } from '../core/gateway.js';
import { workstreamChannelId } from '../core/types.js';
import { IDS, makeOrchestrator } from './fixture.js';

const SESSION_ID = '44444444-4444-4444-8444-444444444441';

const CONTEXT_URL = 'https://context.example.com';

const problem = (status: number, body: { title: string; detail: string; code?: string }) =>
  Response.json({ status, ...body }, { status, headers: { 'Content-Type': 'application/problem+json' } });

const principal = (premBaseHostV2?: string) =>
  Response.json({ userId: 'user', orgId: 'org', principalKind: 'human', premBaseHostV2 });

const emptyList = () => Response.json({ items: [] });

/** Stubs Factory and returns the whoami handler, so a test can count the lookups. */
function factory(answer: (url: URL) => Response, whoami: () => Response = () => principal(`${CONTEXT_URL}/`)) {
  const asked = vi.fn(whoami);
  vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
    const url = new URL(new Request(...request).url);
    return url.pathname === '/api/cli/whoami' ? asked() : answer(url);
  });
  return asked;
}

/** Makes Factory answer every request but whoami with a problem-details body. */
function factoryAnswers(status: number, body: { title: string; detail: string; code?: string }): void {
  factory(() => problem(status, body));
}

describe('SdkFactoryGateway', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('recognizes only explicit Home owners, treating unfamiliar access as membership', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        workstreams: ['owner', 'member', 'future', undefined].map((access, i) => ({
          sessionId: String(i),
          access,
          title: 'Project',
          status: 'idle',
          createdAt: 1,
          updatedAt: 2,
          needsActionCount: null,
          preview: null,
        })),
        pagination: { hasMore: false, nextCursor: null },
      })
    );
    const { workstreams } = await new SdkFactoryGateway({ apiKey: 'fk-test' }).listHomeWorkstreams();
    expect(workstreams.map((row) => row.access)).toEqual(['owner', 'member', 'member', 'member']);
  });

  it('throws a v0 refusal as a FactoryApiError carrying its status and code', async () => {
    factoryAnswers(403, {
      title: 'Forbidden',
      code: 'session_viewer_read_only',
      detail: 'Viewers of this shared session can only read it.',
    });
    const refusal = await new SdkFactoryGateway({ apiKey: 'fk-test' })
      .postMessage({ sessionId: SESSION_ID, text: 'hi' })
      .catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(FactoryApiError);
    expect(refusal).toMatchObject({
      status: 403,
      code: 'session_viewer_read_only',
      message:
        'Factory API postMessage failed (403 session_viewer_read_only): Viewers of this shared session can only read it.',
    });
  });

  it('throws a Context Spaces refusal as a FactoryApiError carrying its status and code', async () => {
    factoryAnswers(409, { title: 'Conflict', code: 'version_conflict', detail: 'The document changed.' });
    const refusal = await new SdkFactoryGateway({ apiKey: 'fk-test' })
      .updateContextDocument('space-1', 'doc-1', '1', 'body')
      .catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(FactoryApiError);
    expect(refusal).toMatchObject({ status: 409, code: 'version_conflict' });
  });

  it.each([
    [`${CONTEXT_URL}/`, CONTEXT_URL],
    [` ${CONTEXT_URL}// `, CONTEXT_URL],
    ['http://localhost:4000/prefix/', 'http://localhost:4000/prefix'],
  ])('sends Context Spaces calls to the host whoami names: %j', async (named, base) => {
    const seen: string[] = [];
    factory((url) => {
      seen.push(url.origin + url.pathname);
      return emptyList();
    }, () => principal(named));
    const gateway = new SdkFactoryGateway({ apiKey: 'fk-test' });
    await gateway.listContextSpaces();
    await gateway.listContextDocuments('space-1');
    expect(seen).toEqual([`${base}/api/context/spaces`, `${base}/api/context/spaces/space-1/documents`]);
  });

  it.each([
    undefined,
    '',
    'context.example.com',
    'context.example.com:443',
    'ftp://context.example.com',
    'https://user@context.example.com',
    `${CONTEXT_URL}/?region=eu`,
    `${CONTEXT_URL}?`,
    `${CONTEXT_URL}/#spaces`,
  ])('refuses the host %j before any Context Spaces call, then asks again', async (named) => {
    let host = named;
    const context = vi.fn(emptyList);
    const whoami = factory(context, () => principal(host));
    const gateway = new SdkFactoryGateway({ apiKey: 'fk-test' });
    await expect(gateway.getContextDocumentByPath('space-1', 'boards/x.jsonl')).rejects.toThrow(/no usable Context Spaces host/);
    expect(context).not.toHaveBeenCalled();

    host = CONTEXT_URL;
    await expect(gateway.listContextSpaces()).resolves.toEqual([]);
    expect(whoami).toHaveBeenCalledTimes(2);
  });

  it('asks whoami once for parallel cold reads, the human check and later calls', async () => {
    const whoami = factory(emptyList);
    const gateway = new SdkFactoryGateway({ apiKey: 'fk-test' });
    await Promise.all(Array.from({ length: 12 }, () => gateway.listContextDocuments('space-1')));
    await expect(gateway.getWhoami()).resolves.toMatchObject({ principalKind: 'human', userId: 'user' });
    await gateway.listContextSpaces();
    expect(whoami).toHaveBeenCalledTimes(1);
  });

  it('forgets a failed whoami lookup, so the next call asks again', async () => {
    let up = false;
    const whoami = factory(emptyList, () =>
      up ? principal(CONTEXT_URL) : problem(503, { title: 'Unavailable', detail: 'Try again.' })
    );
    const gateway = new SdkFactoryGateway({ apiKey: 'fk-test' });
    const cold = await Promise.allSettled(Array.from({ length: 12 }, () => gateway.listContextSpaces()));
    expect(cold.map((read) => read.status === 'rejected' && read.reason.status)).toEqual(Array(12).fill(503));
    expect(whoami).toHaveBeenCalledTimes(1);

    up = true;
    await expect(gateway.listContextSpaces()).resolves.toEqual([]);
    await gateway.listContextSpaces();
    expect(whoami).toHaveBeenCalledTimes(2);
  });

  it.each(['ch:general', workstreamChannelId(IDS.wsA)])('asks whoami once for a board CLI inspection of %s', async (channel) => {
    const at = '2026-01-01T00:00:00.000Z';
    const by = { createdByPrincipalKind: 'human', createdByPrincipalId: 'user', updatedByPrincipalKind: 'human', updatedByPrincipalId: 'user' };
    const space = { id: IDS.plainRunning, name: 'swarm-boards', accessScope: 'organization', createdAt: at, updatedAt: at, ...by };
    const whoami = factory((url) => {
      if (url.pathname === `/api/v0/sessions/${IDS.wsA}`) return Response.json(makeOrchestrator(IDS.wsA, 'Lead', { spaceId: IDS.plainIdle }));
      if (url.pathname === '/api/context/spaces') return Response.json({ items: [space] });
      return url.pathname.endsWith('/documents') ? emptyList() : problem(404, { title: 'Not Found', detail: 'Nothing there.' });
    });
    await expect(runBoards(['inspect', channel], { FACTORY_API_KEY: 'fk-test' })).resolves.toMatchObject({ channelId: channel, messages: [] });
    expect(whoami).toHaveBeenCalledTimes(1);
  });

  it('reads a missing context document as null', async () => {
    factoryAnswers(404, { title: 'Not Found', detail: 'No document at that path.' });
    await expect(
      new SdkFactoryGateway({ apiKey: 'fk-test' }).getContextDocumentByPath('space-1', 'boards/x.jsonl')
    ).resolves.toBeNull();
  });
});
