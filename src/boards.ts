import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { SdkFactoryGateway, type FactoryGateway } from './core/gateway.js';
import { loadConfigFromEnv, POST_KINDS } from './core/types.js';
import { formatInspection, inspectInput, pageOptions } from './mcp/tools/boards.js';
import { ContextSpaceBoardStore } from './messaging/board-store.js';

const help = `Usage:
  swarm-mcp boards inspect CHANNEL [--thread ID] [--kind KIND] [--limit 1..100] [--cursor JSON]
  swarm-mcp boards post CHANNEL --body TEXT [--thread ID] [--kind KIND] [--topic TEXT] [--wake]

Use a human FACTORY_API_KEY and SWARM_BOARDS=1. CHANNEL is ws:<workstreamId> or ch:<slug>.
Post kinds: ${POST_KINDS.join(', ')}. Inspect also accepts label.
Inspect returns JSON without moving read cursors. Reuse the cursor with the same filters.
Posts are quiet by default. --wake notifies eligible wake subscribers.`;

const text = { type: 'string' } as const;
const postInput = z.object({
  channel: inspectInput.shape.channel,
  thread: inspectInput.shape.thread_id,
  body: z.string().min(1).max(32_000),
  topic: z.string().trim().min(1).max(200).optional(),
  kind: z.enum(POST_KINDS).optional(),
  wake: z.boolean().optional(),
});

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new Error(`${issue.path.join('.')}: ${issue.message}`);
}

export async function runBoards(args: string[], env: NodeJS.ProcessEnv, gateway?: FactoryGateway) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h') return help;
  if (command !== 'inspect' && command !== 'post') throw new Error(help);

  const config = loadConfigFromEnv(env);
  if (!config.enableBoards) throw new Error('Boards are disabled. Set SWARM_BOARDS=1 to enable them.');
  const store = new ContextSpaceBoardStore(gateway ?? new SdkFactoryGateway(config), randomUUID);
  const common = { args: rest, allowPositionals: true } as const;
  const filters = { thread: text, kind: text };
  if (command === 'inspect') {
    const { values, positionals } = parseArgs({ ...common, options: { ...filters, limit: text, cursor: text } });
    if (positionals.length !== 1) throw new Error(help);
    if (values.limit !== undefined && !/^\d+$/.test(values.limit)) throw new Error('--limit must be 1 to 100.');
    const page = parse(inspectInput, {
      channel: positionals[0], thread_id: values.thread, kind: values.kind,
      limit: values.limit === undefined ? undefined : Number(values.limit),
      cursor: values.cursor === undefined ? undefined : JSON.parse(values.cursor),
    });
    await store.requireHuman();
    return formatInspection(await store.inspect({ channel: page.channel, ...pageOptions(page) }));
  }

  const { values, positionals } = parseArgs({
    ...common, options: { ...filters, body: text, topic: text, wake: { type: 'boolean' } },
  });
  if (positionals.length !== 1) throw new Error(help);
  const post = parse(postInput, { ...values, channel: positionals[0] });
  return store.postHuman({
    channel: post.channel,
    body: post.body,
    ...(post.kind && { kind: post.kind }),
    ...(post.thread && { threadId: post.thread }),
    ...(post.topic && { topic: post.topic }),
    ...(post.wake && { wake: true }),
  });
}
