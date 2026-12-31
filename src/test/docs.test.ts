import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';

import { PublishedDocs } from '../docs/published.js';
import { registerDocsSurface } from '../mcp/tools/docs.js';
import { connectInMemory } from './fixture.js';

const DOCS = 'https://docs.factory.com';
const FETCHED_AT = '2026-12-30T12:00:00.000Z';

const LLMS_TXT = `# Factory Documentation

> Every page below links to its raw Markdown.

## Developer resources

- [Factory OpenAPI specification](${DOCS}/openapi.json): Machine-readable Factory Public API operations.

## Documentation

- [Welcome to Factory](${DOCS}/welcome/index.md): Install Droid, delegate your first task, and scale to an automated SDLC.
- [Individual Plans](${DOCS}/pricing/individuals.md): Compare Factory Free, Pro, Plus, and Max plans for individual developers.
- [Organization Plans](${DOCS}/pricing/organizations.md): Compare Factory Teams, Business, and Enterprise plans for shared usage.
- [Contact Support](${DOCS}/support.md): Find the right channel to get help with Factory.
- [Microsoft Teams](${DOCS}/delegations/microsoft-teams.md): Connect Microsoft Teams to Factory and delegate work from channels.
- [Run Droid with the Execute API](${DOCS}/droid-exec/execute-api.md): Start a headless Droid turn on a fresh computer from an Environment.
- [Environment prerequisites](${DOCS}/environments/prerequisites.md): Check access, connect source control, and configure runtime secrets.
`;

// Mirrors the live page's layout: the blocks before Teams total just under the excerpt length.
const PRICING_HTML = `<!DOCTYPE html><html><head><title>Factory Pricing</title><script>window.x = "$999";</script></head>
<body><nav><a href="/">Home</a></nav><main><p>Plans</p><h1>Pricing Plans</h1>
<div><h2>Free</h2><p><number-flow-react><template shadowrootmode="open"><style>:host{display:inline-block}</style
><span aria-label="$0">$0</span></template><span>$0</span></number-flow-react></p><p>/<!-- -->mo</p><p>per individual</p>
<ul><li>Bring your own inference</li><li>Sign in with ChatGPT, GitHub Copilot, OpenRouter, or Vercel AI Gateway</li>
<li>Connect your own API keys or custom endpoint</li></ul><a href="/download">Download</a></div>
<div><h2>Pro</h2><button>Pro</button><button>Plus</button><button>Max</button><p>$20</p><p>/<!-- -->mo</p><p>per individual</p>
<p>Complete software development agents for individuals.</p><ul><li>Desktop / CLI / SDK</li><li>Full model availability</li></ul>
<a href="/pro">Get Pro</a><div aria-hidden="true"><p>$100/mo per individual</p><p>Everything in Pro, and:</p><ul><li>~5x the usage of Pro</li></ul>
<a href="/plus">Get Plus</a></div><p hidden>Old rate $10/mo</p><p>$200/mo per individual</p><p>Everything in Pro, and:</p><ul><li>~10x the usage of Pro</li></ul><a href="/max">Get Max</a></div>
<div><h2>Teams</h2><p><span>$60</span></p><p>/<!-- -->mo</p><p>per team, plus $40/mo per individual</p>
<ul><li>\u2022</li><li>Everything in Pro, for your whole team</li><li>Up to 10 seats with centralized billing</li></ul>
<svg viewBox="0 0 1 1"><path d="M0"/></svg><a href="/signup">Get Teams</a></div>
<div><h2>Business</h2><p>For growing teams that need tailored plans.</p><p>Custom usage limits &amp; Factory&#x27;s support</p></div></main><footer>&copy; Factory</footer></body></html>`;

const PAGES: Record<string, string> = {
  [`${DOCS}/welcome/index.md`]: '# Welcome to Factory\n\nInstall Droid, delegate your first task, and review the diff.',
  [`${DOCS}/pricing/individuals.md`]: [
    '# Individual Plans',
    '{/* sweep-allow: term-bullets */}',
    '- **Free:** bring your own inference.\n- **Pro, Plus, and Max:** Factory Managed Inference, with usage governed by rolling Rate Limits.',
    'See current plans and prices on the <a href="https://factory.com/pricing">pricing page</a>.',
    '- **Rate Limits:** three rolling windows, 5-hour, 7-day, and 30-day.',
    '<FAQ>\n  <FAQItem title="Does enabling Droid Core cost extra?">\n    No. It uses the same Standard Usage billing.\n  </FAQItem>\n</FAQ>',
    '<RelatedLinks>\n  <RelatedLink href="/pricing/organizations" title="Organization Plans">\n    Compare Teams, Business, and Enterprise plans.\n  </RelatedLink>\n</RelatedLinks>',
  ].join('\n\n'),
  [`${DOCS}/pricing/organizations.md`]:
    '# Organization Plans\n\nBusiness and Enterprise use custom limits and contract terms.\n\nTeams includes everything in Pro for your whole team, with up to 10 seats. Its price is listed with the other self-serve plans.',
  [`${DOCS}/support.md`]: [
    '# Contact Support',
    '<CardGroup cols={3}>\n  <Card title="GitHub Issues" icon="github" href="https://github.com/Factory-AI/factory/issues">\n    Reproducible bugs and feature requests, tracked in the open.\n  </Card>\n</CardGroup>',
    '## Write a report we can act on\n\n- **Steps to reproduce**',
  ].join('\n\n'),
  [`${DOCS}/delegations/microsoft-teams.md`]: '# Microsoft Teams\n\nMention Droid in a channel to delegate work.',
  [`${DOCS}/droid-exec/execute-api.md`]:
    '# Run Droid with the Execute API\n\nYou send a prompt and a target, and Factory finds or provisions the computer.\n\n```ts\n<Promise<Result>>\n  <Turn id="1">\n```',
  [`${DOCS}/environments/prerequisites.md`]: `# Environment prerequisites\n\n${'Runtime secrets become environment variables when the computer starts. '.repeat(12)}`,
};

type Fetch = typeof globalThis.fetch;

function site(overrides: Record<string, () => Promise<Response>> = {}) {
  const requests: Array<{ url: string; signal: unknown }> = [];
  const fetch: Fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, signal: init?.signal });
    const override = overrides[url];
    if (override) return override();
    if (url === `${DOCS}/llms.txt`) return new Response(LLMS_TXT, { headers: { 'content-type': 'text/plain' } });
    if (url === 'https://factory.com/pricing') {
      return new Response(PRICING_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    const page = PAGES[url];
    return page === undefined
      ? new Response('Not found', { status: 404 })
      : new Response(page, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  };
  return { fetch, requests };
}

async function connect(fetch: Fetch) {
  const server = new McpServer({ name: 'docs-test', version: '0.0.0' });
  registerDocsSurface(server, new PublishedDocs({ fetch, now: () => new Date(FETCHED_AT) }));
  return connectInMemory(server, 'docs-client');
}

async function withClient(fetch: Fetch, run: (client: Client) => Promise<void>) {
  const { client, close } = await connect(fetch);
  try {
    await run(client);
  } finally {
    await close();
  }
}

async function readText(client: Client, uri: string): Promise<string> {
  const [content] = (await client.readResource({ uri })).contents;
  if (!content || !('text' in content)) throw new Error(`${uri} returned no text`);
  return content.text;
}

async function promptText(client: Client, name: string, args: Record<string, string>): Promise<string> {
  const [message] = (await client.getPrompt({ name, arguments: args })).messages;
  if (message?.content.type !== 'text') throw new Error(`${name} returned no text`);
  return message.content.text;
}

function timeout(): Promise<Response> {
  return Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
}

describe('search_docs', () => {
  it('ranks the price page first for a price question and excerpts the matching plan with its price', async () => {
    const { fetch, requests } = site();
    await withClient(fetch, async (client) => {
      const result = await client.callTool({ name: 'search_docs', arguments: { query: 'What do Teams cost? Teams pricing' } });
      const { matches } = result.structuredContent as { matches: Array<{ title: string; excerpt: string; url: string }> };
      expect(matches.map((m) => m.url)).toEqual([
        'https://factory.com/pricing',
        `${DOCS}/pricing/organizations.md`,
        `${DOCS}/delegations/microsoft-teams.md`,
      ]);
      expect(matches[0]).toEqual({
        title: 'Factory pricing',
        url: 'https://factory.com/pricing',
        excerpt:
          "Teams\n$60\n/mo\nper team, plus $40/mo per individual\nEverything in Pro, for your whole team\nUp to 10 seats with centralized billing\nGet Teams\nBusiness\nFor growing teams that need tailored plans.\nCustom usage limits & Factory's support",
      });
      expect(matches[1]?.excerpt).toBe(
        'Teams includes everything in Pro for your whole team, with up to 10 seats. Its price is listed with the other self-serve plans.'
      );
      expect(JSON.stringify(result.content)).toContain('https://factory.com/pricing');
      expect(requests.every((r) => r.signal instanceof AbortSignal)).toBe(true);
    });
  });

  it('answers a plain-language price question with the named plan and its published price', async () => {
    await withClient(site().fetch, async (client) => {
      const result = await client.callTool({ name: 'search_docs', arguments: { query: 'What does the Team plan cost per seat?' } });
      const [first] = (result.structuredContent as { matches: Array<{ excerpt: string; url: string }> }).matches;
      expect(first?.url).toBe('https://factory.com/pricing');
      expect(first?.excerpt).toMatch(/^Teams\n\$60\n\/mo\nper team, plus \$40\/mo per individual\n/);
    });
  });

  it('excerpts the prose inside MDX components, never the component markup', async () => {
    await withClient(site().fetch, async (client) => {
      for (const query of ['individual plans Droid Core cost', 'What does the Team plan cost per seat?']) {
        const result = await client.callTool({ name: 'search_docs', arguments: { query } });
        const { matches } = result.structuredContent as { matches: Array<{ excerpt: string; url: string }> };
        expect(matches.length).toBeGreaterThan(0);
        for (const { excerpt } of matches) expect(excerpt.replace(/```[\s\S]*?```/g, '')).not.toMatch(/<\/?[A-Z]|\{\/\*/);
      }
      const core = await client.callTool({ name: 'search_docs', arguments: { query: 'individual plans Droid Core cost' } });
      const [match] = (core.structuredContent as { matches: Array<{ excerpt: string; url: string }> }).matches;
      expect(match?.url).toBe(`${DOCS}/pricing/individuals.md`);
      expect(match?.excerpt).toMatch(/^Does enabling Droid Core cost extra\?\n\s*No\. It uses the same Standard Usage billing\./);
    });
  });

  it('reads nothing for a query that names nothing to search for', async () => {
    const { fetch, requests } = site();
    await withClient(fetch, async (client) => {
      const result = await client.callTool({ name: 'search_docs', arguments: { query: 'What is it?' } });
      expect(result.structuredContent).toEqual({ matches: [] });
      expect(requests).toEqual([]);
    });
  });

  it('clips a long passage at a word boundary and reads only linked Markdown pages', async () => {
    await withClient(site().fetch, async (client) => {
      const secrets = await client.callTool({ name: 'search_docs', arguments: { query: 'runtime secrets' } });
      const [match] = (secrets.structuredContent as { matches: Array<{ excerpt: string; url: string }> }).matches;
      expect(match?.url).toBe(`${DOCS}/environments/prerequisites.md`);
      expect(match?.excerpt.length).toBeLessThanOrEqual(501);
      expect(match?.excerpt).toMatch(/^Runtime secrets become .* starts\.…$/s);

      const none = await client.callTool({ name: 'search_docs', arguments: { query: 'OpenAPI specification' } });
      expect(none.structuredContent).toEqual({ matches: [] });
      expect(JSON.stringify(none.content)).toContain('No published page matches');
    });
  });

  it('reports which URL failed and how, instead of answering from a copy', async () => {
    const unavailable = site({ [`${DOCS}/llms.txt`]: async () => new Response('down', { status: 503 }) });
    await withClient(unavailable.fetch, async (client) => {
      const result = await client.callTool({ name: 'search_docs', arguments: { query: 'pricing' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(`${DOCS}/llms.txt answered HTTP 503`);
    });
    const offline = site({ 'https://factory.com/pricing': () => Promise.reject(new TypeError('fetch failed')) });
    await withClient(offline.fetch, async (client) => {
      const result = await client.callTool({ name: 'search_docs', arguments: { query: 'pricing' } });
      expect(JSON.stringify(result.content)).toContain('https://factory.com/pricing could not be reached (fetch failed)');
    });
  });
});

describe('factory:// resources', () => {
  it('lists factory://start and factory://pricing as Markdown', async () => {
    await withClient(site().fetch, async (client) => {
      const { resources } = await client.listResources();
      expect(resources.map((r) => [r.uri, r.mimeType])).toEqual([
        ['factory://start', 'text/markdown'],
        ['factory://pricing', 'text/markdown'],
      ]);
    });
  });

  it('factory://pricing carries the published prices, plan terms, every source URL and the read time', async () => {
    await withClient(site().fetch, async (client) => {
      const text = await readText(client, 'factory://pricing');
      expect(text).toContain(`Read live from Factory's published site at ${FETCHED_AT}. Sources:\n- https://factory.com/pricing\n- ${DOCS}/pricing/individuals.md\n- ${DOCS}/pricing/organizations.md`);
      expect(text).toContain('Teams\n$60\n/mo\nper team, plus $40/mo per individual');
      expect(text).toContain('three rolling windows, 5-hour, 7-day, and 30-day');
      expect(text).toContain('custom limits and contract terms');
      expect(text).toContain('$100/mo per individual');
      expect(text).not.toMatch(/\$999|:host|Home|©|Old rate/);
    });
  });

  it('factory://start pairs the first-run steps with the published pages', async () => {
    await withClient(site().fetch, async (client) => {
      const text = await readText(client, 'factory://start');
      for (const step of ['list_targets', 'start_run', 'get_run', 'answer_request', 'find_sessions', 'read_session', 'stop_session']) {
        expect(text).toContain(`\`${step}\``);
      }
      expect(text).toContain(`Source: ${DOCS}/droid-exec/execute-api.md\n\n# Run Droid with the Execute API`);
      expect(text).toContain(`Source: ${DOCS}/environments/prerequisites.md`);
      expect(text).toContain('```ts\n<Promise<Result>>\n  <Turn id="1">\n```');
      expect(text).toContain(FETCHED_AT);
    });
  });

  it('fails a read with the URL that failed and how', async () => {
    await withClient(site({ 'https://factory.com/pricing': timeout }).fetch, async (client) => {
      await expect(readText(client, 'factory://pricing')).rejects.toThrow(
        "Factory's published docs could not be read: https://factory.com/pricing did not answer within 8 s."
      );
    });
    await withClient(site({ [`${DOCS}/welcome/index.md`]: async () => new Response('gone', { status: 404 }) }).fetch, async (client) => {
      await expect(readText(client, 'factory://start')).rejects.toThrow(`${DOCS}/welcome/index.md answered HTTP 404`);
    });
    const redesigned = site({
      'https://factory.com/pricing': async () => new Response('<body>$60</body>', { headers: { 'content-type': 'text/html' } }),
    });
    await withClient(redesigned.fetch, async (client) => {
      await expect(readText(client, 'factory://pricing')).rejects.toThrow('https://factory.com/pricing has no <main> content');
    });
  });
});

function html(body: string): Response {
  return new Response(body, { headers: { 'content-type': 'text/html' } });
}

/** A body of `total` bytes that records how much of it was read. */
function streamed(total: number) {
  const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
  const pulled = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled.bytes >= total) return controller.close();
      pulled.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return { body, pulled };
}

describe('what PublishedDocs refuses to pass on', () => {
  const PRICING = 'https://factory.com/pricing';
  it.each([
    ['a loading shell whose only price is hidden', () => html('<main><span hidden>Old rate $10</span><script>$20</script><strong>Loading...</strong></main>'), `${PRICING} shows no prices`],
    ['an empty <main>', () => html('<main></main>'), `${PRICING} has no readable text`],
    ['a page without <main>', () => html('<html>none</html>'), `${PRICING} has no <main> content`],
    ['a body over the byte cap', () => html(`<main>${'x'.repeat(2_000_000)}</main>`), `${PRICING} is larger than 1.5 MiB`],
    [
      'a redirect to another origin',
      () => new Response(null, { status: 302, headers: { location: 'https://not-factory.example/pricing' } }),
      `${PRICING} redirected to https://not-factory.example/pricing, and redirects are not followed`,
    ],
  ])('fails factory://pricing on %s, naming the URL and the cause', async (_case, response, message) => {
    const { fetch, requests } = site({ [PRICING]: async () => response() });
    await withClient(fetch, async (client) => {
      await expect(readText(client, 'factory://pricing')).rejects.toThrow(`Factory's published docs could not be read: ${message}.`);
    });
    expect(requests.map((r) => new URL(r.url).origin)).not.toContain('https://not-factory.example');
  });

  it('asks fetch not to follow redirects', async () => {
    const inits: Array<RequestInit | undefined> = [];
    const { fetch } = site();
    const recording: Fetch = (input, init) => {
      inits.push(init);
      return fetch(input, init);
    };
    await withClient(recording, async (client) => {
      await readText(client, 'factory://pricing');
    });
    expect(inits.map((init) => init?.redirect)).toEqual(['manual', 'manual', 'manual']);
  });

  it('stops reading at the byte cap, and reads no body of a failed answer', async () => {
    const big = streamed(8 * 1024 * 1024);
    const oversized = site({
      'https://factory.com/pricing': async () => new Response(big.body, { headers: { 'content-type': 'text/html' } }),
    });
    await expect(new PublishedDocs({ fetch: oversized.fetch }).read('pricing')).rejects.toThrow('is larger than 1.5 MiB');
    expect(big.pulled.bytes).toBeLessThanOrEqual(1.5 * 1024 * 1024 + 2 * 64 * 1024);

    const failed = streamed(1024 * 1024);
    const unavailable = site({ [`${DOCS}/pricing/individuals.md`]: async () => new Response(failed.body, { status: 503 }) });
    await expect(new PublishedDocs({ fetch: unavailable.fetch }).read('pricing')).rejects.toThrow('answered HTTP 503');
    expect(failed.pulled.bytes).toBeLessThanOrEqual(64 * 1024);
  });

  it('never reads an index entry hosted outside docs.factory.com', async () => {
    const { fetch, requests } = site({
      [`${DOCS}/llms.txt`]: async () => new Response('- [Feature](https://not-factory.example/feature.md): Match a feature.\n'),
    });
    await withClient(fetch, async (client) => {
      const result = await client.callTool({ name: 'search_docs', arguments: { query: 'feature' } });
      expect(result.structuredContent).toEqual({ matches: [] });
    });
    expect(requests.map((r) => r.url)).toEqual([`${DOCS}/llms.txt`]);
  });
});

describe('prompts', () => {
  it('delegate drafts scope, verification and deliverable, and withholds permission to publish', async () => {
    const { fetch, requests } = site();
    await withClient(fetch, async (client) => {
      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => [p.name, p.arguments?.map((a) => [a.name, a.required])])).toEqual([
        ['delegate', [['goal', true], ['constraints', false]]],
        ['draft_feedback', [['kind', true], ['text', true]]],
      ]);

      const brief = await promptText(client, 'delegate', {
        goal: 'Fix the double charge in Payments.',
        constraints: 'Touch only services/billing.',
      });
      expect(brief).toContain('Goal: Fix the double charge in Payments.\nConstraints: Touch only services/billing.');
      expect(brief).toMatch(/- Scope: .*including the constraints above\.\n- Verification: .*\n- Deliverable: /);
      expect(brief).toContain('Do not push, open or merge a pull request, deploy, or post anywhere unless this brief asks for it.');
      expect(brief).toContain('Do not call `start_run` until I approve it.');

      const bare = await promptText(client, 'delegate', { goal: 'Summarize open TODOs.' });
      expect(bare).not.toContain('Constraints:');
      expect(bare).not.toContain('including the constraints above');
      expect(requests).toEqual([]);
    });
  });

  it('draft_feedback drafts from the notes, names the published support page, and sends nothing', async () => {
    const { fetch, requests } = site();
    await withClient(fetch, async (client) => {
      const draft = await promptText(client, 'draft_feedback', { kind: 'feature', text: 'Let me set a spending cap.' });
      expect(draft).toContain('Draft a feature request for Factory from my notes below');
      expect(draft).toContain('Do not send it, post it or open an issue.');
      expect(draft).toContain('My notes:\nLet me set a spending cap.');
      expect(draft).toContain(`Source: ${DOCS}/support.md`);
      expect(draft).toContain('GitHub Issues (https://github.com/Factory-AI/factory/issues)');
      expect(draft).toContain('Reproducible bugs and feature requests, tracked in the open.');
      expect(draft).not.toMatch(/<\/?Card/);
      expect(requests.map((r) => r.url)).toEqual([`${DOCS}/support.md`]);

      await expect(client.getPrompt({ name: 'draft_feedback', arguments: { kind: 'praise', text: 'Nice.' } })).rejects.toThrow();
    });
  });
});
