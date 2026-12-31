import { randomUUID } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { FactoryApiError, type ExecuteDroidTurnParams } from '../core/gateway.js';
import type { SessionRequest } from '../core/types.js';
import { MAX_WAIT_SECONDS, RunService, SETTLED_LAUNCH_TTL_MS, type Clock, type Run } from '../runs/runs.js';
import { deferred, FakeClock, FakeFactoryGateway, makeSession } from './fixture.js';

const TARGET = { kind: 'environment', environmentId: 'env-1' } as const;
const ANSWER = 'Done.';
const QUESTION: SessionRequest = {
  type: 'ask-user',
  requestId: 'req-1',
  questions: [{ index: 0, topic: 'Currency', question: 'Which currency?', options: ['JPY', 'USD'] }],
};
/** A waiting `get` looks again every five seconds, and keeps the end of its wait for a last look: two seconds, or half of a shorter wait. */
const POLL_MS = 5_000;
const LAST_LOOK_MS = 2_000;

type Receipt = { sessionId: string; messageId: string };
type Verdict = 'accept' | 'refuse' | 'outage' | 'drop';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A gateway that pages as Factory does. */
function factory(): FakeFactoryGateway {
  const gw = new FakeFactoryGateway();
  gw.newestFirst = true;
  return gw;
}

/** Factory moves a session's `updatedAt` with every status write. */
function setStatus(gw: FakeFactoryGateway, sessionId: string, status: 'idle' | 'running'): void {
  const session = gw.sessions.get(sessionId)!;
  session.status = status;
  session.updatedAt += 1;
}

function answer(gw: FakeFactoryGateway, sessionId: string): void {
  gw.addMessage(sessionId, { id: `a_${randomUUID().slice(0, 8)}`, role: 'assistant', content: [{ type: 'text', text: ANSWER }] });
  setStatus(gw, sessionId, 'idle');
}

/** The real service over a gateway whose launches wait for the test's verdict, as a launch waits on provisioning. */
class Desk {
  readonly gw = factory();
  readonly clock = new FakeClock();
  readonly runs = new RunService(this.gw, this.clock);
  /** The prompt each handle was started with: every start sends a distinct one, so it names the launch. */
  readonly prompts = new Map<string, string>();
  private readonly held = new Map<string, { params: ExecuteDroidTurnParams } & ReturnType<typeof deferred<Receipt>>>();

  constructor() {
    this.gw.launch = (params) => {
      const launch = deferred<Receipt>();
      this.held.set(params.prompt, { params, ...launch });
      return launch.promise;
    };
  }

  start(prompt: string): string {
    const { runId } = this.runs.start(TARGET, prompt);
    this.prompts.set(runId, prompt);
    return runId;
  }

  async settle(runId: string, verdict: Verdict): Promise<Receipt | undefined> {
    const prompt = this.prompts.get(runId)!;
    const launch = this.held.get(prompt)!;
    this.held.delete(prompt);
    const receipt = verdict === 'accept' ? this.gw.accept(launch.params) : undefined;
    if (receipt) launch.resolve(receipt);
    else if (verdict === 'refuse') launch.reject(new FactoryApiError('executeDroidTurn', 402, { detail: 'Out of credits.' }));
    else if (verdict === 'outage') launch.reject(new FactoryApiError('executeDroidTurn', 503, { detail: 'Unavailable.' }));
    else launch.reject(new TypeError('fetch failed'));
    await flush();
    return receipt;
  }
}

type Expected =
  | { outcome: 'starting' }
  | ({ settledAt: number } & (({ outcome: 'accepted'; answered: boolean } & Receipt) | { outcome: 'rejected' } | { outcome: 'unclear' }));

interface Model {
  runs: Map<string, Expected>;
}

type Step = fc.AsyncCommand<Model, Desk>;

class Start implements Step {
  check = () => true;
  async run(model: Model, desk: Desk) {
    model.runs.set(desk.start(`request ${model.runs.size}`), { outcome: 'starting' });
  }
  toString = () => 'start';
}

class Settle implements Step {
  constructor(readonly pick: number, readonly verdict: Verdict) {}
  check = (model: Readonly<Model>) => [...model.runs.values()].some((run) => run.outcome === 'starting');
  async run(model: Model, desk: Desk) {
    const starting = [...model.runs].filter(([, run]) => run.outcome === 'starting');
    const [runId] = starting[this.pick % starting.length]!;
    const receipt = await desk.settle(runId, this.verdict);
    const settledAt = desk.clock.now();
    model.runs.set(
      runId,
      receipt
        ? { outcome: 'accepted', answered: false, settledAt, ...receipt }
        : { outcome: this.verdict === 'refuse' ? 'rejected' : 'unclear', settledAt }
    );
  }
  toString = () => `settle(${this.pick}, ${this.verdict})`;
}

class Answer implements Step {
  constructor(readonly pick: number) {}
  private working = (model: Readonly<Model>) =>
    [...model.runs.values()].flatMap((run) => (run.outcome === 'accepted' && !run.answered ? [run] : []));
  check = (model: Readonly<Model>) => this.working(model).length > 0;
  async run(model: Model, desk: Desk) {
    const working = this.working(model);
    const run = working[this.pick % working.length]!;
    answer(desk.gw, run.sessionId);
    run.answered = true;
  }
  toString = () => `answer(${this.pick})`;
}

class Pass implements Step {
  constructor(readonly ms: number) {}
  check = () => true;
  async run(_model: Model, desk: Desk) {
    desk.clock.advance(this.ms);
  }
  toString = () => `pass(${this.ms}ms)`;
}

/** `held` asks by the handle start returned, `durable` by the one any process can read, `foreign` by one nobody issued. */
type Handle = 'held' | 'durable' | 'foreign';

class Get implements Step {
  constructor(readonly pick: number, readonly waitSeconds: number, readonly handle: Handle) {}
  check = () => true;
  async run(model: Model, desk: Desk) {
    const issued = [...model.runs];
    const [held, expected] = this.handle === 'foreign' || issued.length === 0 ? [randomUUID(), undefined] : issued[this.pick % issued.length]!;
    const durable = this.handle === 'durable' && expected?.outcome === 'accepted';
    const before = desk.clock.now();
    const run = await desk.runs.get(durable ? `${expected.sessionId}:${expected.messageId}` : held, this.waitSeconds);
    const waited = desk.clock.now() - before;
    // With instant reads, a wait that finds nothing new ends at its last look.
    const full = this.waitSeconds * 1000;
    const lastLook = full - Math.min(LAST_LOOK_MS, full / 2);
    const neverHeld = { runId: held, state: 'unknown', check: expect.any(String) };
    // A held handle answers until an hour after Factory settled its launch; a durable one answers from Factory, always.
    const forgottenIn = durable || !expected || expected.outcome === 'starting' ? Infinity : expected.settledAt + SETTLED_LAUNCH_TTL_MS - before;

    if (!expected || forgottenIn <= 0) {
      expect([run, waited]).toEqual([neverHeld, 0]);
    } else if (expected.outcome === 'starting') {
      expect([run, waited]).toEqual([{ runId: held, state: 'starting' }, lastLook]);
    } else if (expected.outcome === 'rejected') {
      expect([run, waited]).toEqual([{ runId: held, state: 'failed', reason: expect.stringContaining('Out of credits.') }, 0]);
    } else if (expected.outcome === 'unclear') {
      expect([run, waited]).toEqual([neverHeld, 0]);
    } else if (expected.answered) {
      expect(run).toMatchObject({ runId: `${expected.sessionId}:${expected.messageId}`, sessionId: expected.sessionId, state: 'complete', answer: ANSWER });
      expect(waited).toBe(0);
    } else {
      // Still working: the wait runs out, unless one of its looks comes after the handle was forgotten.
      if (forgottenIn <= lastLook) {
        expect([run, waited]).toEqual([neverHeld, Math.min(Math.ceil(forgottenIn / POLL_MS) * POLL_MS, lastLook)]);
      } else {
        expect(run).toMatchObject({ runId: `${expected.sessionId}:${expected.messageId}`, sessionId: expected.sessionId, state: 'running' });
        expect(waited).toBe(lastLook);
      }
    }
    expect(desk.gw.launched.map((launch) => launch.prompt)).toEqual([...desk.prompts.values()]);
  }
  toString = () => `get(${this.pick}, ${this.waitSeconds}s, ${this.handle})`;
}

describe('RunService launches', () => {
  it('sends each launch once, reports every handle by what Factory said about it, and holds a settled launch for an hour and a starting one for good, over any history', async () => {
    const steps = fc.commands(
      [
        fc.constant(new Start()),
        fc.tuple(fc.nat(), fc.constantFrom<Verdict>('accept', 'accept', 'accept', 'refuse', 'outage', 'drop')).map(([pick, verdict]) => new Settle(pick, verdict)),
        fc.nat().map((pick) => new Answer(pick)),
        fc
          .oneof(
            fc.integer({ min: 0, max: 2 * SETTLED_LAUNCH_TTL_MS }),
            fc.constantFrom(SETTLED_LAUNCH_TTL_MS, SETTLED_LAUNCH_TTL_MS - 1, SETTLED_LAUNCH_TTL_MS - 7_000)
          )
          .map((ms) => new Pass(ms)),
        fc
          .tuple(fc.nat(), fc.integer({ min: 0, max: MAX_WAIT_SECONDS }), fc.constantFrom<Handle>('held', 'held', 'held', 'durable', 'durable', 'foreign'))
          .map(([pick, waitSeconds, handle]) => new Get(pick, waitSeconds, handle)),
      ],
      { maxCommands: 40, size: 'max' }
    );
    await fc.assert(
      fc.asyncProperty(steps, async (history) => {
        const desk = new Desk();
        const model: Model = { runs: new Map() };
        await fc.asyncModelRun(() => ({ model, real: desk }), history);
        expect(desk.gw.launched).toHaveLength(model.runs.size);
      })
    );
  });

  it('gives two watchers of one follow-up one launch, and an answer only once the request has its own, whatever order they and the session move in', async () => {
    const SESSION = '66666666-6666-4666-8666-666666666661';
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 5 }), async (s, looksA, looksB) => {
        const gw = factory();
        gw.addSession(makeSession({ sessionId: SESSION, status: 'idle' }));
        gw.addMessage(SESSION, { id: 'm0', role: 'user', content: [{ type: 'text', text: 'An earlier request.' }] });
        gw.addMessage(SESSION, { id: 'a0', role: 'assistant', content: [{ type: 'text', text: 'Its answer.' }] });
        const session = gw.sessions.get(SESSION)!;
        let finished = false;
        gw.launch = s.scheduleFunction(async (params: ExecuteDroidTurnParams) => {
          const receipt = gw.accept(params);
          // Factory accepts a follow-up before the computer picks it up, so the session still reads idle from the turn before.
          session.status = 'idle';
          s.scheduleSequence([
            async () => {
              setStatus(gw, SESSION, 'running');
              // No label marks this note as progress: a look that reads it must not take it for the answer.
              gw.addMessage(SESSION, { id: 'w1', role: 'assistant', content: [{ type: 'text', text: 'Looking.' }] });
            },
            async () => {
              answer(gw, SESSION);
              finished = true;
            },
          ]);
          return receipt;
        });
        gw.getRunSession = s.scheduleFunction(gw.getRunSession.bind(gw));
        gw.getMessages = s.scheduleFunction(gw.getMessages.bind(gw));
        gw.listSessionElicitations = s.scheduleFunction(gw.listSessionElicitations.bind(gw));
        const runs = new RunService(gw, new FakeClock());

        const { runId } = runs.start({ kind: 'session', sessionId: SESSION }, 'Fix it.');
        const watch = async (looks: number) => {
          const seen: Run[] = [];
          for (let look = 0; look < looks; look++) {
            // The scheduler decides how far the launch and the session move before each look.
            await s.schedule(Promise.resolve(), 'look');
            seen.push(await runs.get(runId));
          }
          return seen;
        };
        const watchers = await s.waitFor(Promise.all([watch(looksA), watch(looksB)]));

        expect(gw.launched).toHaveLength(1);
        for (const seen of watchers) {
          for (const run of seen) {
            if (run.state === 'starting') {
              expect(run).toEqual({ runId, state: 'starting' });
              continue;
            }
            expect(run).toMatchObject({ runId: `${SESSION}:${gw.transcripts.get(SESSION)![2]!.id}`, sessionId: SESSION });
            // `unknown` is the honest reading of a look whose two idle reads have the turn between them.
            expect(['running', 'complete', 'unknown']).toContain(run.state);
            if (run.state === 'complete') expect(run.answer).toBe(ANSWER);
          }
          const answeredAt = seen.findIndex((run) => run.state === 'complete');
          if (answeredAt >= 0) expect(seen.slice(answeredAt).map((run) => run.state)).toEqual(seen.slice(answeredAt).map(() => 'complete'));
          if (!finished) expect(answeredAt).toBe(-1);
        }
      })
    );
  });
});

describe('RunService wait', () => {
  it('bounds every read by a positive wait, the first included, never pauses without looking again, and returns as soon as a look finds the request settled or asking', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: MAX_WAIT_SECONDS }),
        fc.integer({ min: 0, max: 4_000 }),
        fc.option(fc.record({ at: fc.integer({ min: 0, max: 30_000 }), kind: fc.constantFrom('answer' as const, 'ask' as const) }), { nil: undefined }),
        async (waitSeconds, latency, turn) => {
          const gw = factory();
          const clock = new FakeClock();
          const { sessionId, messageId } = gw.accept({ target: TARGET, prompt: 'Fix it.' });
          const start = clock.now();
          const budget = waitSeconds * 1000;
          const reads: number[] = [];
          let pauseEnd = 0;
          gw.onRead = () => {
            reads.push(clock.now() - start);
            return clock.sleep(latency);
          };
          const paced: Clock = {
            now: clock.now,
            deadline: clock.deadline,
            sleep: (ms) => {
              pauseEnd = clock.now() - start + ms;
              return clock.sleep(ms);
            },
          };
          if (turn) clock.after(turn.at, () => (turn.kind === 'answer' ? answer(gw, sessionId) : void gw.elicitations.set(sessionId, [QUESTION])));

          const run = await new RunService(gw, paced).get(`${sessionId}:${messageId}`, waitSeconds);
          const waited = clock.now() - start;
          // A look makes four reads at most, one after another: this transcript fits one page.
          const slowest = 4 * latency;
          // After the turn, a look that began before it ends, one pause passes, and the next look sees it.
          const seenBy = turn && turn.at + slowest + POLL_MS + slowest;

          expect(reads.at(-1)).toBeGreaterThanOrEqual(pauseEnd);
          if (budget === 0) {
            // No wait: one look, which runs to its end.
            expect([pauseEnd, waited]).toEqual([0, reads.length * latency]);
            expect(run.state).not.toBe('unknown');
          } else {
            expect(reads.filter((at) => at >= budget)).toEqual([]);
            expect(waited).toBeLessThanOrEqual(budget);
          }
          if (run.state === 'unknown') {
            // No look finished inside the wait: the handle and the link, when the wait is up.
            expect(run).toMatchObject({ runId: `${sessionId}:${messageId}`, sessionId, sessionUrl: expect.any(String) });
            expect([pauseEnd, waited]).toEqual([0, budget]);
          } else if (run.state === 'running') {
            expect(waited).toBeGreaterThanOrEqual(budget - Math.min(LAST_LOOK_MS, budget / 2));
            if (seenBy !== undefined && budget > 0) expect(seenBy).toBeGreaterThanOrEqual(budget);
          } else {
            expect(run).toMatchObject(turn?.kind === 'answer' ? { state: 'complete', answer: ANSWER } : { state: 'needs_input', requests: [QUESTION] });
            expect(waited).toBeGreaterThanOrEqual(turn!.at);
            expect(waited).toBeLessThanOrEqual(seenBy!);
          }
        }
      ),
      // One second over reads too slow for a look to finish in it; a wait too short to keep two seconds; a wait that once slept to its end.
      { examples: [[1, 500, undefined], [2, 0, undefined], [5, 0, undefined]] }
    );
  });
});
