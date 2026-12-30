import { afterEach, describe, expect, it, vi } from 'vitest';

import { FactoryApiError, SdkFactoryGateway } from '../core/gateway.js';

const SESSION_ID = '44444444-4444-4444-8444-444444444441';

const CONTEXT_HOST = 'context.example.com';

/** Stubs Factory: whoami names the Context Spaces host, and `answer` handles every other request. */
function factory(answer: (url: URL) => Response, whoami: object = { premBaseHostV2: `https://${CONTEXT_HOST}/` }): void {
  vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => {
    const url = new URL(new Request(...request).url);
    return url.pathname === '/api/cli/whoami' ? Response.json({ userId: 'user', orgId: 'org', ...whoami }) : answer(url);
  });
}

/** Makes Factory answer every request but whoami with a problem-details body. */
function factoryAnswers(status: number, problem: { title: string; detail: string; code?: string }): void {
  factory(() =>
    Response.json({ status, ...problem }, { status, headers: { 'Content-Type': 'application/problem+json' } })
  );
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

  it('sends Context Spaces calls to the host whoami names, asking once', async () => {
    const seen: string[] = [];
    factory((url) => {
      seen.push(url.host);
      return Response.json({ items: [] });
    });
    const gateway = new SdkFactoryGateway({ apiKey: 'fk-test' });
    await gateway.listContextSpaces();
    await gateway.listContextDocuments('space-1');
    expect(seen).toEqual([CONTEXT_HOST, CONTEXT_HOST]);

    const asked = vi.fn(() => Response.json({ items: [] }));
    factory(asked, {});
    await expect(new SdkFactoryGateway({ apiKey: 'fk-test' }).listContextSpaces()).rejects.toThrow(/no Context Spaces host/);
    expect(asked).not.toHaveBeenCalled();
    await gateway.listContextSpaces();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('reads a missing context document as null', async () => {
    factoryAnswers(404, { title: 'Not Found', detail: 'No document at that path.' });
    await expect(
      new SdkFactoryGateway({ apiKey: 'fk-test' }).getContextDocumentByPath('space-1', 'boards/x.jsonl')
    ).resolves.toBeNull();
  });
});
