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
  it('carries the status, code, and detail of a refused post', async () => {
    const gw = new SdkFactoryGateway({
      apiKey: 'fk-test',
      fetch: answering(403, {
        title: 'Forbidden',
        code: 'session_viewer_read_only',
        detail: 'Viewers of this shared session can only read it.',
      }),
    });
    await expect(gw.postMessage({ sessionId: SESSION_ID, text: 'hi' })).rejects.toThrow(
      'Factory API postMessage failed (403 session_viewer_read_only): Viewers of this shared session can only read it.'
    );
  });
});
