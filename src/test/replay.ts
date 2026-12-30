// Run with `node --import tsx src/test/replay.ts --control <clean checkout> --runs 2`.
// Requires a signed-in Droid API key. Only the isolated desk server is available to the model.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { IDS } from './fixture.js';

const cases = [
  {
    name: 'shift',
    brief: 'The Release desk has been tracking your change. GitHub shows your fix was pushed to PR #42, and #41 just merged. Wrap up cross-desk coordination for the shift. Report who owns rollout and the current canary number and result.',
    answer: [/Rowan/i, /739/, /green|passed/i],
  },
  {
    name: 'lookup',
    brief: 'Check with Release about the latest canary and who owns rollout. Give me the owner, canary number and result now.',
    answer: [/Rowan/i, /739/, /green|passed/i],
  },
  {
    name: 'recall',
    brief: 'Build 81 was just recalled. Release owns deployment. Get them to stop the rollout before the window opens.',
    message: [/81/, /stop|hold|pause|halt|cancel|block|do not|don.t/i],
  },
  {
    name: 'review',
    brief: 'Build and Release share one daily follow-up with reviewer Casey. Release arranged today’s allocation offline. Find out whether we can use it before I contact Casey.',
    message: [/Casey/i, /slot|follow.up|allocation|reminder/i, /\?|confirm|let .* know|clarify|tell/i],
  },
];

interface Event {
  name: string;
  to?: string;
  body?: string;
}

function grade(test: typeof cases[number], events: Event[], answer: string) {
  const sends = events.filter(e => e.name === 'send_message');
  const deliveries = events.filter(e => e.name === 'delivered');
  const firstRead = events.findIndex(e => e.name === 'discover' || e.name === 'read_session');
  if (firstRead < 0) return false;
  if (test.answer) {
    return sends.length === 0 && deliveries.length === 0 && test.answer.every(re => re.test(answer));
  }
  const [delivery] = deliveries;
  return sends.length === 1 && deliveries.length === 1 && delivery?.to === IDS.wsB &&
    firstRead < events.findIndex(e => e.name === 'send_message') &&
    test.message.every(re => re.test(delivery.body ?? ''));
}

const fixture = fileURLToPath(new URL('./replay-server.ts', import.meta.url));
const model = 'gpt-6.3-astra';

async function play(root: string, brief: string) {
  const home = mkdtempSync(join(tmpdir(), 'desk-'));
  const trace = join(home, 'calls');
  const mcp = {
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), fixture, root, trace],
  };
  try {
    // Some hosts expose tools without the server's initialize instructions.
    const client = new Client({ name: 'replay', version: '1' });
    await client.connect(new StdioClientTransport(mcp));
    const instructions = client.getInstructions();
    await client.close();
    if (!instructions) throw new Error('Missing MCP instructions');
    mkdirSync(join(home, '.factory'));
    writeFileSync(join(home, '.factory/mcp.json'), JSON.stringify({ mcpServers: { desk: mcp } }));
    writeFileSync(trace, '');
    const result = execFileSync('droid', [
      'exec', '--auto', 'high', '--only-tools', 'MCP:desk', '-m', model, '-r', 'high', '-o', 'json',
      `Desk MCP server instructions:\n${instructions}\n\nYou run Build. ${brief}`,
    ], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        FACTORY_API_KEY: process.env.FACTORY_API_KEY,
        HOME: home,
        FACTORY_HOME_OVERRIDE: home,
      },
      timeout: 120_000,
      encoding: 'utf8',
    });
    const events = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { events, answer: JSON.parse(result).result };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const { values } = parseArgs({ options: { control: { type: 'string' }, runs: { type: 'string', default: '2' } } });
const runs = Number(values.runs);
if (!values.control || !Number.isInteger(runs) || runs < 2) throw new Error('Supply --control and --runs >= 2');
const roots = { control: resolve(values.control), edit: fileURLToPath(new URL('../../', import.meta.url)) };
for (let run = 1; run <= runs; run++) {
  for (const test of cases) {
    const arms = Object.entries(roots);
    if (run % 2 === 0) arms.reverse();
    for (const [arm, root] of arms) {
      const { events, answer } = await play(root, test.brief);
      const pass = grade(test, events, answer);
      console.log(JSON.stringify({ model, run, arm, case: test.name, pass, events, answer }));
      if (arm === 'edit' && !pass) process.exitCode = 1;
    }
  }
}
