import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { RunGateway } from '../../core/gateway.js';
import { MAX_WAIT_SECONDS, RUN_STATES, type RunService } from '../../runs/runs.js';
import { listTargets } from '../../runs/targets.js';
import { requestSchema, sessionIdInput, sessionOutcomeShape, structuredResult } from '../schemas.js';

const environmentTarget = z.object({ kind: z.literal('environment'), environmentId: z.string().min(1) }).strict();
const computerTarget = z.object({ kind: z.literal('computer'), computerId: z.string().min(1) }).strict();
const sessionTarget = z.object({ kind: z.literal('session'), sessionId: sessionIdInput }).strict();

export function registerRunTools(server: McpServer, gateway: RunGateway, runs: RunService): void {
  server.registerTool(
    'list_targets',
    {
      title: 'List Where Droid Can Run',
      description:
        'Find where a run can start: environments (each run gets a fresh computer with the `repositories` listed, which are those of the build it launches from) and computers you own. Only a `ready` environment or an `active` computer can start a run; any other `status` is listed so you can say why not. `query` matches names and repositories. Pass a returned `target` to `start_run` unchanged. When `total` exceeds the targets returned, narrow `query`. If several match, show their repositories and ask which one.',
      inputSchema: z
        .object({
          query: z.string().trim().min(1).max(200).optional().describe('Words from a name or repository, e.g. "payments".'),
        })
        .strict(),
      outputSchema: z.object({
        targets: z.array(
          z.object({
            name: z.string(),
            target: z.discriminatedUnion('kind', [environmentTarget, computerTarget]),
            status: z.string().optional(),
            repositories: z.array(z.string()).optional(),
          })
        ),
        total: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) => structuredResult(await listTargets(gateway, query))
  );

  server.registerTool(
    'start_run',
    {
      title: 'Start a Droid Run',
      description:
        'Give Droid a request and return its `runId` at once, before any computer boots. An `environment` target starts a fresh computer and session, a `computer` target a new session on that machine, a `session` target a follow-up in that conversation. This spends Factory credits and can change code: confirm the target and the request with the user first. Check on it with `get_run`. One launch per call. Do not repeat an uncertain launch: two calls start two runs, so settle an `unknown` with `get_run` and `find_sessions` first.',
      inputSchema: z
        .object({
          target: z.discriminatedUnion('kind', [environmentTarget, computerTarget, sessionTarget]),
          prompt: z.string().min(1).describe('The request, with its scope, how to verify it and what to deliver.'),
        })
        .strict(),
      outputSchema: z.object({ runId: z.string() }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ target, prompt }) => structuredResult(runs.start(target, prompt))
  );

  server.registerTool(
    'get_run',
    {
      title: 'Check a Droid Run',
      description: `Report one request's state: \`starting\` (provisioning), \`running\` (with \`progress\`), \`needs_input\` (answer \`requests\` with \`answer_request\`), \`complete\` (with \`answer\`), \`stopped\` or \`failed\` (with \`reason\`), or \`unknown\` (with what to \`check\`; nothing is restarted). \`complete\` needs an idle session whose newest reply to this request reads as an answer. When Factory's data cannot settle that (a later request followed, the reply is a tool call or commentary, the session could not be read), the state is \`unknown\`, with the latest visible text as \`progress\` and the session link in \`check\`: show the user both instead of guessing. \`waitSeconds\` waits up to ${MAX_WAIT_SECONDS} seconds for it to leave \`starting\` and \`running\`; call again to keep watching. Once a session exists, keep the \`runId\` this returns: it works from any process. The one from \`start_run\` works only in the process that issued it, and for an hour after Factory answers the launch. \`artifacts\` are links the session touched and \`factoryCredits\` its cumulative total, not proof a PR was created nor the price of this request; absent credits are unknown, not zero.`,
      inputSchema: z
        .object({
          runId: z.string().trim().min(1).describe('From `start_run`, or `latestRunId` from `read_session`.'),
          waitSeconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('Default 0: answer now.'),
        })
        .strict(),
      outputSchema: z.object({
        runId: z.string(),
        state: z.enum(RUN_STATES),
        sessionId: z.string().optional(),
        sessionUrl: z.string().optional(),
        progress: z.string().optional(),
        requests: z.array(requestSchema).optional(),
        answer: z.string().optional(),
        reason: z.string().optional(),
        check: z.string().optional(),
        ...z.object(sessionOutcomeShape).partial().shape,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ runId, waitSeconds }) => structuredResult(await runs.get(runId, waitSeconds))
  );
}
