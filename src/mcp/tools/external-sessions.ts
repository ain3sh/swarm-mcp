import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { FactoryGateway } from '../../core/gateway.js';
import type { RunService } from '../../runs/runs.js';
import type { SwarmSearchService } from '../../sessions/search.js';
import type { SwarmTranscriptService } from '../../sessions/transcript.js';
import { requestSchema, sessionIdInput, sessionOutcomeShape, sessionStatusSchema, structuredResult } from '../schemas.js';

export function registerExternalSessionTools(
  server: McpServer,
  deps: {
    gateway: FactoryGateway;
    runs: RunService;
    search: SwarmSearchService;
    transcripts: SwarmTranscriptService;
  }
): void {
  const { gateway, runs, search, transcripts } = deps;

  server.registerTool(
    'find_sessions',
    {
      title: 'Find Droid Sessions',
      description:
        'Recover work started anywhere: search your Factory sessions by multi-term, "quoted phrase" or uppercase OR queries, or omit `query` for the most recent. `hits` name the matching messages. Continue a session with `start_run` on `{kind:"session", sessionId}`, or read it with `read_session`.',
      inputSchema: z
        .object({
          query: z.string().trim().min(1).max(1000).optional().describe('A phrase from the request or its answer.'),
        })
        .strict(),
      outputSchema: z.object({
        sessions: z.array(
          z.object({
            sessionId: z.string(),
            title: z.string(),
            updatedAt: z.string(),
            hits: z.array(z.object({ messageId: z.string(), snippet: z.string() })).optional(),
          })
        ),
        warnings: z.array(z.string()).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) => {
      const { results, warnings } = await search.searchSessions({ ...(query && { query }) });
      return structuredResult({
        sessions: results.map(({ sessionId, title, updatedAt, hits }) => ({
          sessionId,
          title,
          updatedAt,
          ...(hits.length > 0 && { hits }),
        })),
        ...(warnings && { warnings }),
      });
    }
  );

  server.registerTool(
    'read_session',
    {
      title: 'Read a Droid Session',
      description:
        "Read a session's newest messages, or an older page with `cursor`. `status` says what its computer is doing (`pending`, `running`, `idle`), not whether a request succeeded: pass `latestRunId` to `get_run` for the newest request's outcome. `requests` are prompts it is blocked on; answer them with `answer_request`.",
      inputSchema: z
        .object({
          sessionId: sessionIdInput,
          cursor: z.string().trim().min(1).optional().describe('`nextCursor` from a previous call.'),
        })
        .strict(),
      outputSchema: z.object({
        status: sessionStatusSchema,
        latestRunId: z.string().optional(),
        messages: z.array(
          z.object({
            id: z.string(),
            index: z.number(),
            role: z.string(),
            sender: z.string().optional(),
            createdAt: z.string().optional(),
            text: z.string(),
          })
        ),
        nextCursor: z.string().optional(),
        requests: z.array(requestSchema),
        ...sessionOutcomeShape,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ sessionId, cursor }) => {
      // In order, so a session that cannot be read fails once, with the transcript reader's error.
      const page = await transcripts.readSession({ sessionId, ...(cursor && { cursor }) });
      const state = await runs.session(page.session.sessionId);
      return structuredResult({
        ...state,
        messages: page.messages,
        ...(page.nextCursor && { nextCursor: page.nextCursor }),
      });
    }
  );

  server.registerTool(
    'answer_request',
    {
      title: 'Answer a Droid Request',
      description:
        "Answer one prompt a session is blocked on, relaying the user's own choice. For an `ask-user` request send `{answers}` with one entry per question, or `{cancelled:true}`; for a `permission` request send `{selectedOption}` with one of its `options[].value`. A 409 `prompt_not_pending` means it was already answered or its turn ended: read the session again. This starts no new run.",
      inputSchema: z
        .object({
          sessionId: sessionIdInput,
          requestId: z.string().trim().min(1),
          response: z.union([
            z
              .object({
                answers: z
                  .array(z.object({ index: z.number().int(), question: z.string(), answer: z.string() }).strict())
                  .min(1),
              })
              .strict(),
            z.object({ cancelled: z.literal(true) }).strict(),
            z.object({ selectedOption: z.string().min(1) }).strict(),
          ]),
        })
        .strict(),
      outputSchema: z.object({ requestId: z.string(), selectedOption: z.string().optional() }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ sessionId, requestId, response }) =>
      structuredResult(await gateway.answerSessionElicitation(sessionId, requestId, response))
  );

  server.registerTool(
    'stop_session',
    {
      title: 'Stop a Droid Session',
      description:
        "Interrupt what a session is doing now and return its `status`. Stopping an idle session is fine. Edits it already made stay; nothing is undone.",
      inputSchema: z.object({ sessionId: sessionIdInput }).strict(),
      outputSchema: z.object({ status: sessionStatusSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ sessionId }) => structuredResult(await gateway.interruptSession(sessionId))
  );
}
