import { describe, expect, it } from 'vitest';

import { SdkFactoryGateway } from '../core/gateway.js';

const SESSION_ID = '44444444-4444-4444-8444-444444444441';

/** Answers every request with Factory's problem-details body for `status`. */
function answering(status: number, body: Record<string, unknown>): typeof fetch {
  return async () =>
    new Response(JSON.stringify({ status, ...body }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
}

describe('SdkFactoryGateway HTTP verdicts', () => {
  it('maps getSession 404 to null and 403 to "forbidden"', async () => {
    const missing = new SdkFactoryGateway({
      apiKey: 'fk-test',
      fetch: answering(404, { title: 'Not Found', detail: 'Session not found' }),
    });
    expect(await missing.getSession(SESSION_ID)).toBeNull();

    const notOwned = new SdkFactoryGateway({
      apiKey: 'fk-test',
      fetch: answering(403, { title: 'Forbidden', detail: 'User is not authorized to access session' }),
    });
    expect(await notOwned.getSession(SESSION_ID)).toBe('forbidden');
  });

  it('carries the status, code, and detail of a refused post', async () => {
    const gw = new SdkFactoryGateway({
      apiKey: 'fk-test',
      fetch: answering(403, {
        title: 'Forbidden',
        code: 'session_read_only',
        detail: 'This shared session is read-only and cannot receive messages',
      }),
    });
    await expect(gw.postMessage({ sessionId: SESSION_ID, text: 'hi' })).rejects.toThrow(
      'Factory API postMessage failed (403 session_read_only): This shared session is read-only and cannot receive messages'
    );
  });
});
