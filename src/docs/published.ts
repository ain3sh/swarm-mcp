import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5';

const DOCS = 'https://docs.factory.com';
const INDEX_URL = `${DOCS}/llms.txt`;
const TIMEOUT_MS = 8_000;
// About twice the largest published page (api-reference/automations-ci.md, 776 KiB).
const MAX_BYTES = 1.5 * 1024 * 1024;
const CANDIDATES = 5;
const EXCERPT_CHARS = 500;

interface IndexEntry {
  title: string;
  url: string;
  description: string;
}

// The docs pricing pages defer every price to this page, which llms.txt does not list.
const PRICES: IndexEntry = {
  title: 'Factory pricing',
  url: 'https://factory.com/pricing',
  description: 'Current prices and what each Factory plan costs, per individual and per team.',
};

const TOPICS = {
  start: [`${DOCS}/welcome/index.md`, `${DOCS}/droid-exec/execute-api.md`, `${DOCS}/environments/prerequisites.md`],
  pricing: [PRICES.url, `${DOCS}/pricing/individuals.md`, `${DOCS}/pricing/organizations.md`],
  support: [`${DOCS}/support.md`],
} as const;

export type DocsTopic = keyof typeof TOPICS;

export interface DocMatch {
  title: string;
  excerpt: string;
  url: string;
}

export interface DocsSnapshot {
  fetchedAt: string;
  pages: Array<{ url: string; text: string }>;
}

/** Factory's published documentation and pricing, read live on every call. */
export class PublishedDocs {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => Date;

  constructor(deps: { fetch?: typeof globalThis.fetch; now?: () => Date } = {}) {
    this.fetch = deps.fetch ?? globalThis.fetch;
    this.now = deps.now ?? (() => new Date());
  }

  async search(query: string): Promise<DocMatch[]> {
    const terms = [...new Set(words(query).filter((w) => !STOPWORDS.has(w)).map(stem))];
    if (terms.length === 0) return [];
    const candidates = (await this.index())
      .map((entry) => ({ entry, score: entryScore(entry, terms) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, CANDIDATES);
    const scored = await Promise.all(
      candidates.map(async ({ entry, score }) => {
        const titleStems = new Set(stems(entry.title));
        const passage = bestPassage(
          await this.text(entry.url),
          new Set(terms.filter((t) => !titleStems.has(t)))
        );
        return {
          match: { title: entry.title, excerpt: passage.excerpt, url: entry.url },
          score: score + 2 * passage.distinct,
        };
      })
    );
    return scored.sort((a, b) => b.score - a.score).map((s) => s.match);
  }

  async read(topic: DocsTopic): Promise<DocsSnapshot> {
    const fetchedAt = this.now().toISOString();
    const pages = await Promise.all(
      TOPICS[topic].map(async (url) => ({ url, text: await this.text(url) }))
    );
    return { fetchedAt, pages };
  }

  private async index(): Promise<IndexEntry[]> {
    const entries = [PRICES];
    for (const [, title, url, description] of (await this.text(INDEX_URL)).matchAll(INDEX_LINE)) {
      if (url!.startsWith(`${DOCS}/`)) entries.push({ title: title!, url: url!, description: description! });
    }
    return entries;
  }

  private async text(url: string): Promise<string> {
    try {
      return await this.readable(url);
    } catch (err) {
      throw new Error(
        `Factory's published docs could not be read: ${url} ${reason(err)}. Nothing is cached, so retry later or open ${url} directly.`,
        { cause: err }
      );
    }
  }

  private async readable(url: string): Promise<string> {
    const res = await this.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      await res.body?.cancel();
      const location = res.headers.get('location');
      throw new Refusal(
        location
          ? `redirected to ${new URL(location, url).href}, and redirects are not followed`
          : `answered HTTP ${res.status}`
      );
    }
    const body = await boundedText(res);
    const type = res.headers.get('content-type') ?? '';
    const text = type.includes('text/html') ? htmlText(body) : type.includes('text/markdown') ? mdxText(body) : body;
    if (!/[\p{L}\p{N}]/u.test(text)) throw new Refusal('has no readable text');
    if (url === PRICES.url && !/\$\d/.test(text)) throw new Refusal('shows no prices');
    return text;
  }
}

/** A page that answered, but with nothing this reader can pass on. */
class Refusal extends Error {}

function reason(err: unknown): string {
  if (err instanceof Refusal) return err.message;
  if (err instanceof Error && err.name === 'TimeoutError') return `did not answer within ${TIMEOUT_MS / 1000} s`;
  return `could not be reached (${err instanceof Error ? err.message : String(err)})`;
}

async function boundedText(res: Response): Promise<string> {
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for await (const chunk of res.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Refusal(`is larger than ${MAX_BYTES / 1024 / 1024} MiB`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

const INDEX_LINE = /^- \[([^\]]+)\]\((https:\/\/\S+?\.md)\): (.+)$/gm;

const STOPWORDS = new Set(
  'a an and are as at be by can do does for from how i in is it me my of on or our that the their this to us we what when where which who why will with would you your'.split(' ')
);

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function stem(word: string): string {
  const root = word.replace(/(?:ing|es|s|e)$/, '');
  return root.length >= 3 ? root : word;
}

function stems(text: string): string[] {
  return words(text).map(stem);
}

function entryScore(entry: IndexEntry, terms: string[]): number {
  const title = new Set(stems(entry.title));
  const description = new Set(stems(entry.description));
  return terms.reduce((sum, t) => sum + (title.has(t) ? 3 : 0) + (description.has(t) ? 1 : 0), 0);
}

/** The excerpt that shows the most query terms, starting at the paragraph that matches the most. */
function bestPassage(text: string, terms: Set<string>): { excerpt: string; distinct: number } {
  const blocks = text.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  let best = { excerpt: excerptFrom(blocks, 0), distinct: 0, lead: 0 };
  blocks.forEach((block, start) => {
    const lead = distinctTerms(block, terms);
    if (lead === 0) return;
    const excerpt = excerptFrom(blocks, start);
    const distinct = distinctTerms(excerpt, terms);
    if (distinct > best.distinct || (distinct === best.distinct && lead > best.lead)) {
      best = { excerpt, distinct, lead };
    }
  });
  return best;
}

function distinctTerms(text: string, terms: Set<string>): number {
  return new Set(stems(text).filter((t) => terms.has(t))).size;
}

/** Up to `EXCERPT_CHARS` of the page from paragraph `start`, cut at a word boundary. */
function excerptFrom(blocks: string[], start: number): string {
  let text = '';
  for (let i = start; i < blocks.length && text.length <= EXCERPT_CHARS; i++) {
    text += (text ? '\n' : '') + blocks[i];
  }
  return text.length <= EXCERPT_CHARS ? text : `${text.slice(0, EXCERPT_CHARS).replace(/\s+\S*$/, '')}…`;
}

/** MDX as readable Markdown: each component becomes its label and link, and code stays as written. */
function mdxText(markdown: string): string {
  return markdown
    .split(/(^[ \t]*```[\s\S]*?^[ \t]*```|`[^`\n]*`)/m)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
            .replace(/<\/[A-Z][\w.]*\s*>/g, '')
            .replace(/<[A-Z][\w.]*\b([^>]*?)(\/?)>(\n?)/g, (_, attrs: string, selfClosing: string, newline: string) => {
              const label = componentLabel(attrs);
              if (selfClosing) return label + newline;
              return label ? `${label}\n` : '';
            })
    )
    .join('');
}

/** `title="GitHub Issues" href="https://…"` reads as `GitHub Issues (https://…)`. */
function componentLabel(attrs: string): string {
  const value = (name: string) =>
    new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`).exec(attrs)?.slice(1).find((v) => v !== undefined);
  const label = ['title', 'name', 'label', 'keys'].map(value).find(Boolean);
  const href = value('href');
  return [label, href && `(${href})`].filter(Boolean).join(' ');
}

const UNRENDERED = new Set(['script', 'style', 'template', 'noscript', 'svg']);
const BLOCKS = new Set(['p', 'div', 'li', 'ul', 'ol', 'tr', 'td', 'th', 'table', 'section', 'article', 'header', 'footer', 'nav', 'br', 'dt', 'dd', 'a', 'button']);

/** The text a reader sees in a page's `<main>`: one paragraph per heading section, one line per block. */
function htmlText(html: string): string {
  const main = findElement(parse(html), 'main');
  if (!main) throw new Refusal('has no <main> content');
  const sections: string[][] = [[]];
  let line = '';
  const endLine = () => {
    const text = line.replace(/\s+/g, ' ').trim();
    if (/[\p{L}\p{N}]/u.test(text)) sections.at(-1)!.push(text);
    line = '';
  };
  const visit = (node: DefaultTreeAdapterTypes.ChildNode): void => {
    if (defaultTreeAdapter.isTextNode(node)) {
      line += node.value;
      return;
    }
    // `hidden` is never rendered; `aria-hidden` is, and the live page keeps the Plus and Max prices in aria-hidden tab panels.
    if (!defaultTreeAdapter.isElementNode(node) || UNRENDERED.has(node.tagName) || node.attrs.some((a) => a.name === 'hidden')) return;
    const heading = /^h[1-6]$/.test(node.tagName);
    const breaks = heading || BLOCKS.has(node.tagName);
    if (breaks) endLine();
    if (heading) sections.push([]);
    node.childNodes.forEach(visit);
    if (breaks) endLine();
  };
  main.childNodes.forEach(visit);
  endLine();
  return sections.map((lines) => lines.join('\n')).filter(Boolean).join('\n\n');
}

function findElement(node: DefaultTreeAdapterTypes.ParentNode, tagName: string): DefaultTreeAdapterTypes.Element | undefined {
  for (const child of node.childNodes) {
    if (!defaultTreeAdapter.isElementNode(child)) continue;
    if (child.tagName === tagName) return child;
    const found = findElement(child, tagName);
    if (found) return found;
  }
  return undefined;
}
