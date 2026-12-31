import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { DocsSnapshot, PublishedDocs } from '../../docs/published.js';
import { MAX_WAIT_SECONDS } from '../../runs/runs.js';
import { structuredResult } from '../schemas.js';

const FIRST_RUN = `## First run

1. **Choose a target.** Call \`list_targets\` with a name or repository and pass the returned \`target\` unchanged. An environment target starts a fresh computer and session, a computer target starts a session on a machine you own, and a session target continues a session you own. If two targets match, ask which one.
2. **Delegate.** Call \`start_run\` with the target and a prompt; the \`delegate\` prompt drafts one. It returns a \`runId\` before the computer is ready.
3. **Check.** Call \`get_run\` with the \`runId\`, and pass \`waitSeconds\` (up to ${MAX_WAIT_SECONDS}) to wait for an answer, a question or a stop. \`needs_input\` carries \`requests[]\`: relay the user's answer with \`answer_request\`. \`complete\` carries the answer, with artifacts and credits when Factory reports them. \`unknown\` means Factory's data cannot settle the outcome: show the user its \`check\`, the session link in it, and any \`progress\` text instead of guessing.
4. **Follow up.** Call \`start_run\` with \`{kind: "session", sessionId}\` from the result. If the \`runId\` is lost, try \`find_sessions\` with a phrase from the prompt (it can miss), then \`read_session\` for \`latestRunId\`. Never start the request again before checking.

\`stop_session\` interrupts the current work; it does not undo edits.`;

function renderSnapshot(title: string, lead: string, snapshot: DocsSnapshot): string {
  return [
    `# ${title}`,
    '',
    lead,
    '',
    `Read live from Factory's published site at ${snapshot.fetchedAt}. Sources:`,
    ...snapshot.pages.map((page) => `- ${page.url}`),
    ...snapshot.pages.map((page) => `\n---\n\nSource: ${page.url}\n\n${page.text}`),
  ].join('\n');
}

function markdown(uri: URL, text: string) {
  return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
}

function userMessage(text: string) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
}

export function registerDocsSurface(server: McpServer, docs: PublishedDocs): void {
  server.registerTool(
    'search_docs',
    {
      title: 'Search Factory Docs and Pricing',
      description:
        "Search Factory's published docs and pricing page, read live from docs.factory.com and factory.com/pricing. Pages are found by their title and summary, so name the topic the way the docs do: a plan name with `pricing`, a product or feature name, or `support`. Each match is the best passage of one page with its URL: answer from the excerpt and cite the URL.",
      inputSchema: z
        .object({
          query: z.string().trim().min(1).describe('Question or keywords, e.g. "Teams pricing" or "environment prerequisites".'),
        })
        .strict(),
      outputSchema: z.object({
        matches: z.array(z.object({ title: z.string(), excerpt: z.string(), url: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) => {
      const matches = await docs.search(query);
      const text = matches.length
        ? matches.map((m) => `## ${m.title}\n${m.url}\n\n${m.excerpt}`).join('\n\n')
        : `No published page matches "${query}". Try a plan, product or feature name.`;
      return structuredResult({ matches }, text);
    }
  );

  server.registerResource(
    'start',
    'factory://start',
    {
      title: 'Start with Factory',
      description: 'What Droid does, what an account needs before a run, and a first run with these tools.',
      mimeType: 'text/markdown',
    },
    async (uri) =>
      markdown(
        uri,
        renderSnapshot(
          'Start with Factory',
          `${FIRST_RUN}\n\nThe pages below cover what Droid does, how a run reaches a computer, and what an account needs first.`,
          await docs.read('start')
        )
      )
  );

  server.registerResource(
    'pricing',
    'factory://pricing',
    {
      title: 'Factory pricing',
      description: 'Current self-serve prices, plan limits and custom terms, with their source URLs and read time.',
      mimeType: 'text/markdown',
    },
    async (uri) =>
      markdown(
        uri,
        renderSnapshot(
          'Factory pricing',
          'Prices come from https://factory.com/pricing; plan limits and custom terms come from the two docs pages. Compute totals from these figures and cite the source URL and read time.',
          await docs.read('pricing')
        )
      )
  );

  server.registerPrompt(
    'delegate',
    {
      title: 'Draft a Droid brief',
      description:
        'Draft a brief for `start_run` with scope, verification and the deliverable to return. Grants no permission to publish.',
      argsSchema: {
        goal: z.string().trim().min(1).describe('What the work should achieve.'),
        constraints: z.string().trim().min(1).optional().describe('Limits on the work: files, approach, budget, what not to touch.'),
      },
    },
    ({ goal, constraints }) =>
      userMessage(
        [
          'Draft a brief for Droid from the goal below and show it to me to edit. Do not call `start_run` until I approve it.',
          '',
          `Goal: ${goal}`,
          ...(constraints ? [`Constraints: ${constraints}`] : []),
          '',
          'Write the brief in three parts:',
          `- Scope: what Droid should change and what it must leave alone${constraints ? ', including the constraints above' : ''}.`,
          '- Verification: the commands, tests or checks Droid must run, what passing looks like, and that failures are reported, not hidden.',
          '- Deliverable: what Droid returns when done, such as a summary of the change, the test output or a branch name.',
          '',
          'End the brief with: "Do not push, open or merge a pull request, deploy, or post anywhere unless this brief asks for it." Ask for any of those only if my goal or constraints do.',
        ].join('\n')
      )
  );

  server.registerPrompt(
    'draft_feedback',
    {
      title: 'Draft feedback for Factory',
      description:
        "Draft an editable bug report or feature request with the support channel Factory's docs name for it. Sends nothing.",
      argsSchema: {
        kind: z.enum(['bug', 'feature']).describe('`bug` or `feature`.'),
        text: z.string().trim().min(1).describe('What happened or what is wanted, in the user’s words.'),
      },
    },
    async ({ kind, text }) => {
      const report = kind === 'bug' ? 'bug report' : 'feature request';
      return userMessage(
        [
          `Draft a ${report} for Factory from my notes below and show it to me to edit. Do not send it, post it or open an issue.`,
          '',
          'My notes:',
          text,
          '',
          `Include what Factory's support page below asks a report to have, and list anything my notes leave out as a question for me. End with where to send it: the channel the page names for a ${report}, with its link.`,
          '',
          renderSnapshot('Factory support', 'The support channels as Factory publishes them.', await docs.read('support')),
        ].join('\n')
      );
    }
  );
}
