import { randomUUID } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { FactoryApiError, type ExecuteDroidTurnParams } from '../core/gateway.js';
import { RunService } from '../runs/runs.js';
import { deferred, FakeClock, FakeFactoryGateway } from './fixture.js';

const TARGET = { kind: 'environment', environmentId: 'env-1' } as const;
const ANSWER = 'Done.';

type Receipt = { sessionId: string; messageId: string };
type Verdict = 'accept' | 'refuse' | 'outage' | 'drop';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function answer(gw: FakeFactoryGateway, sessionId: string): void {
  gw.addMessage(sessionId, { id: `a_${randomUUID().slice(0, 8)}`, role: 'assistant', content: [{ type: 'text', text: ANSWER }] });
  gw.sessions.get(sessionId)!.status = 'idle';
}

/** The real service over a gateway whose launches wait for the test's verdict, as a launch waits on provisioning. */
class Desk {
  readonly gw = new FakeFactoryGateway();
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
  | ({ outcome: 'accepted'; answered: boolean } & Receipt)
  | { outcome: 'rejected' }
  | { outcome: 'unclear' };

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
    model.runs.set(
      runId,
      receipt ? { outcome: 'accepted', answered: false, ...receipt } : { outcome: this.verdict === 'refuse' ? 'rejected' : 'unclear' }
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

/** `held` asks by the handle start returned, `durable` by the one any process can read, `foreign` by one nobody issued. */
type Handle = 'held' | 'durable' | 'foreign';

class Get implements Step {
  constructor(readonly pick: number, readonly waitSeconds: number, readonly handle: Handle) {}
  check = () => true;
  async run(model: Model, desk: Desk) {
    const issued = [...model.runs];
    const [held, expected] = this.handle === 'foreign' || issued.length === 0 ? [randomUUID(), undefined] : issued[this.pick % issued.length]!;
    const durable = expected?.outcome === 'accepted' ? `${expected.sessionId}:${expected.messageId}` : held;
    const before = desk.clock.now();
    const run = await desk.runs.get(this.handle === 'durable' ? durable : held, this.waitSeconds);
    const waited = desk.clock.now() - before;
    const full = this.waitSeconds * 1000;

    switch (expected?.outcome) {
      case undefined:
        expect([run, waited]).toEqual([{ runId: held, state: 'unknown', check: expect.any(String) }, 0]);
        break;
      case 'starting':
        expect([run, waited]).toEqual([{ runId: held, state: 'starting' }, full]);
        break;
      case 'rejected':
        expect([run, waited]).toEqual([{ runId: held, state: 'failed', reason: expect.stringContaining('Out of credits.') }, 0]);
        break;
      case 'unclear':
        expect([run, waited]).toEqual([{ runId: held, state: 'unknown', check: expect.any(String) }, 0]);
        break;
      case 'accepted':
        expect(run).toMatchObject({
          runId: durable,
          sessionId: expected.sessionId,
          ...(expected.answered ? { state: 'complete', answer: ANSWER } : { state: 'running' }),
        });
        expect(waited).toBe(expected.answered ? 0 : full);
    }
    expect(desk.gw.launched.map((launch) => launch.prompt)).toEqual([...desk.prompts.values()]);
  }
  toString = () => `get(${this.pick}, ${this.waitSeconds}s, ${this.handle})`;
}

describe('RunService launches', () => {
  it('sends each launch once and reports every handle by what Factory said about it, over any history', async () => {
    const steps = fc.commands(
      [
        fc.constant(new Start()),
        fc.tuple(fc.nat(), fc.constantFrom<Verdict>('accept', 'refuse', 'outage', 'drop')).map(([pick, verdict]) => new Settle(pick, verdict)),
        fc.nat().map((pick) => new Answer(pick)),
        fc
          .tuple(fc.nat(), fc.integer({ min: 0, max: 20 }), fc.constantFrom<Handle>('held', 'durable', 'foreign'))
          .map(([pick, waitSeconds, handle]) => new Get(pick, waitSeconds, handle)),
      ],
      { maxCommands: 40 }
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

  it('gives two watchers of one launch one launch, one session, and no answer before it exists', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 6 }), async (s, waitA, waitB) => {
        const gw = new FakeFactoryGateway();
        const clock = new FakeClock();
        gw.launch = s.scheduleFunction(async (params: ExecuteDroidTurnParams) => gw.accept(params));
        gw.getSession = s.scheduleFunction(gw.getSession.bind(gw));
        gw.getMessages = s.scheduleFunction(gw.getMessages.bind(gw));
        gw.listSessionElicitations = s.scheduleFunction(gw.listSessionElicitations.bind(gw));
        clock.sleep = s.scheduleFunction(clock.sleep);
        const runs = new RunService(gw, clock);

        const { runId } = runs.start(TARGET, 'Fix it.');
        let answered = false;
        void s.schedule(Promise.resolve()).then(() => {
          const [sessionId] = [...gw.sessions.keys()];
          if (!sessionId) return;
          answer(gw, sessionId);
          answered = true;
        });
        const seen = await s.waitFor(Promise.all([runs.get(runId, waitA), runs.get(runId, waitB)]));

        expect(gw.launched).toHaveLength(1);
        const [sessionId] = [...gw.sessions.keys()];
        for (const run of seen) {
          if (run.state === 'starting') {
            expect(run).toEqual({ runId, state: 'starting' });
            continue;
          }
          expect(['running', 'complete']).toContain(run.state);
          expect(run).toMatchObject({ runId: `${sessionId}:${gw.transcripts.get(sessionId!)![0]!.id}`, sessionId });
          if (run.state === 'complete') expect([answered, run.answer]).toEqual([true, ANSWER]);
        }
        expect(clock.slept.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual((waitA + waitB) * 1000);
      })
    );
  });
});

describe('RunService wait', () => {
  it('returns at the first look that finds the answer, and otherwise exactly when its time is up', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 20 }),
        fc.option(fc.integer({ min: 0, max: 25_000 }), { nil: undefined }),
        async (waitSeconds, answeredAfterMs) => {
          const gw = new FakeFactoryGateway();
          const clock = new FakeClock();
          const runs = new RunService(gw, clock);
          const { sessionId, messageId } = gw.accept({ target: TARGET, prompt: 'Fix it.' });
          const start = clock.now();
          const answerWhenDue = () => {
            const due = answeredAfterMs !== undefined && clock.now() - start >= answeredAfterMs;
            if (due && gw.sessions.get(sessionId)!.status !== 'idle') answer(gw, sessionId);
          };
          answerWhenDue();
          clock.onSleep = answerWhenDue;

          const run = await runs.get(`${sessionId}:${messageId}`, waitSeconds);
          const waited = clock.now() - start;
          const budget = waitSeconds * 1000;

          if (answeredAfterMs !== undefined && answeredAfterMs <= budget) {
            expect(run).toMatchObject({ state: 'complete', answer: ANSWER });
            expect(waited).toBeGreaterThanOrEqual(answeredAfterMs);
            expect(waited - answeredAfterMs).toBeLessThan(clock.slept.at(-1) ?? 1);
          } else {
            expect(run).toMatchObject({ state: 'running' });
            expect(waited).toBe(budget);
          }
        }
      )
    );
  });
});
