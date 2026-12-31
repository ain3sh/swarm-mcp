import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  FactoryApiError,
  type RawMessage,
  type RunArtifact,
  type RunGateway,
  type RunSession,
} from '../core/gateway.js';
import {
  rankArtifacts,
  sessionUrl,
  UUID_RE,
  type RunTarget,
  type SessionRequest,
  type SessionStatus,
} from '../core/types.js';
import { collectPages } from '../sessions/transcript.js';
import { endingOf, isPrompt, isReply, isVisible, textOf, type Ending } from './conversation.js';

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A signal that aborts once `ms` have passed, for work that must not outlive a wait. */
  deadline(ms: number): AbortSignal;
}

export const systemClock: Clock = {
  now: Date.now,
  sleep: (ms) => sleep(ms),
  deadline: (ms) => AbortSignal.timeout(ms),
};

/** Longest one `get` keeps its caller waiting: a call is never held open for the job. */
export const MAX_WAIT_SECONDS = 20;
/** Factory's own polling example looks every five seconds; each look costs two to four requests. */
const POLL_MS = 5_000;
/** Kept at the end of a wait for its last look, at most: a pause that leaves no time to look again only delays the answer. */
const LAST_LOOK_MS = 2_000;
/**
 * How long after acceptance "nothing yet" still means "not started": the first `idle` can be the
 * previous turn's, and the transcript shows the accepted message seconds later. Nothing else is
 * inferred from time.
 */
const ACCEPTANCE_GRACE_MS = 60_000;
/** How long this process remembers a launch after Factory answered it, or failed to. */
export const SETTLED_LAUNCH_TTL_MS = 60 * 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const READ_PAGE_SIZE = 20;
const MAX_ARTIFACTS = 8;

type SessionRef = { sessionId: string; sessionUrl: string };
type SessionOutcome = { artifacts: RunArtifact[]; artifactCount: number; factoryCredits?: number };

export type Run = { runId: string } & (
  | { state: 'starting' }
  | ({ state: 'running'; progress?: string } & SessionRef)
  | ({ state: 'needs_input'; requests: SessionRequest[] } & SessionRef)
  | ({ state: 'complete'; answer: string } & SessionRef & SessionOutcome)
  | ({ state: 'stopped'; reason: string; progress?: string } & SessionRef & SessionOutcome)
  | { state: 'failed'; reason: string }
  | ({ state: 'failed'; reason: string } & SessionRef & SessionOutcome)
  | { state: 'unknown'; check: string }
  | ({ state: 'unknown'; check: string; progress?: string } & SessionRef)
);

export const RUN_STATES = [
  'starting',
  'running',
  'needs_input',
  'complete',
  'stopped',
  'failed',
  'unknown',
] as const satisfies readonly Run['state'][];

/** One page of a session as a person would see it, with what the session is doing and has produced. */
export type SessionView = SessionOutcome & {
  status: SessionStatus;
  /** Visible messages of the page, oldest first. */
  messages: RawMessage[];
  /** Continues toward older messages. */
  nextCursor?: string;
  /** Handle of the newest request among the rows read, for `get`. Newest page only. */
  latestRunId?: string;
  /** Prompts the session is blocked on. Newest page only, and only while the session is not idle. */
  requests?: SessionRequest[];
  /** Why `requests` is missing when it could not be read. */
  note?: string;
};

/** Whether a session's turn is over, as two reads of it around its transcript tell. */
type Turn = { is: 'working' } | { is: 'unclear' } | { is: 'over'; session: RunSession };

/** What this process knows of a launch it sent. Only `starting` ever changes, once, when Factory answers or the request dies. */
type Launch =
  | { outcome: 'starting' }
  | ({ settledAt: number } & (
      | { outcome: 'accepted'; sessionId: string; messageId: string }
      | { outcome: 'rejected'; reason: string }
      | { outcome: 'unclear'; reason: string }
    ));

/** The handle any process can read: the session and the user message Factory accepted into it. */
function formatRunId(sessionId: string, messageId: string): string {
  return `${sessionId}:${messageId}`;
}

function parseRunId(runId: string): { sessionId: string; messageId: string } | undefined {
  const at = runId.indexOf(':');
  const sessionId = runId.slice(0, at);
  return at > 0 && at < runId.length - 1 && UUID_RE.test(sessionId)
    ? { sessionId, messageId: runId.slice(at + 1) }
    : undefined;
}

function outcomeOf(session: RunSession): SessionOutcome {
  const ranked = rankArtifacts(session.artifacts);
  return {
    artifacts: ranked.slice(0, MAX_ARTIFACTS),
    artifactCount: ranked.length,
    ...(session.factoryCredits !== undefined && { factoryCredits: session.factoryCredits }),
  };
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class RunService {
  private readonly launches = new Map<string, Launch>();

  constructor(
    private readonly gateway: RunGateway,
    private readonly clock: Clock
  ) {}

  /** Sends one launch and returns its handle without waiting for Factory, which answers only after provisioning. */
  start(target: RunTarget, prompt: string): { runId: string } {
    this.forgetSettled();
    const runId = randomUUID();
    this.launches.set(runId, { outcome: 'starting' });
    const settle = (launch: { outcome: 'accepted'; sessionId: string; messageId: string } | { outcome: 'rejected' | 'unclear'; reason: string }) =>
      this.launches.set(runId, { ...launch, settledAt: this.clock.now() });
    void this.gateway.executeDroidTurn({ target, prompt }).then(
      ({ sessionId, messageId }) => settle({ outcome: 'accepted', sessionId, messageId }),
      // A 5xx or a dead connection says nothing about whether the launch started.
      (err: unknown) =>
        settle({
          outcome: err instanceof FactoryApiError && err.status < 500 ? 'rejected' : 'unclear',
          reason: reasonOf(err),
        })
    );
    return { runId };
  }

  /**
   * The run's state now, or once it stops being `starting` or `running`, whichever comes first
   * within `waitSeconds`. A wait bounds every read it makes, the first included: when no look
   * finishes inside it the answer is `unknown` with the handle, and a later look it cuts short is
   * dropped for the last whole one. Without a wait, the one look runs to its end.
   */
  async get(runId: string, waitSeconds = 0): Promise<Run> {
    const budget = waitSeconds * 1000;
    const deadline = this.clock.now() + budget;
    const expiry = budget > 0 ? this.clock.deadline(budget) : undefined;
    let run = await this.look(runId, expiry);
    while (expiry && (run.state === 'starting' || run.state === 'running')) {
      // The end of the wait is kept for a last look, half of a wait too short to keep two seconds.
      const pause = Math.min(POLL_MS, deadline - this.clock.now() - Math.min(LAST_LOOK_MS, budget / 2));
      if (pause <= 0) break;
      await this.clock.sleep(pause);
      const next = await this.look(runId, expiry);
      if (expiry.aborted) break;
      run = next;
    }
    return run;
  }

  /** One page of the session's visible conversation, with the newest request's handle read from the same rows. */
  async read(sessionId: string, cursor?: string): Promise<SessionView> {
    const session = await this.gateway.getRunSession(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" was not found or is inaccessible.`);
    const page = await collectPages(this.gateway, sessionId, {
      limit: READ_PAGE_SIZE,
      ...(cursor && { cursor }),
      maxPages: 1,
    });
    const rows = page.messages.toReversed();
    const view: SessionView = {
      status: session.status,
      messages: rows.filter(isVisible),
      ...(page.hasMore && page.nextCursor && { nextCursor: page.nextCursor }),
      ...outcomeOf(session),
    };
    if (cursor) return view;

    // A long tool loop can push the newest request off the first page; read on only until one shows.
    const older =
      rows.some(isPrompt) || !page.hasMore || !page.nextCursor
        ? []
        : (
            await collectPages(this.gateway, sessionId, {
              limit: PAGE_SIZE,
              cursor: page.nextCursor,
              maxPages: MAX_PAGES - 1,
              done: (seen) => seen.some(isPrompt),
            })
          ).messages;
    const prompt = [...page.messages, ...older].find(isPrompt);
    return {
      ...view,
      ...(prompt && { latestRunId: formatRunId(sessionId, prompt.id) }),
      ...(session.status !== 'idle' && (await this.pending(sessionId))),
    };
  }

  /** A prompt holds a tool call of a running loop, so only a session that is not idle is asked. */
  private async pending(sessionId: string): Promise<{ requests: SessionRequest[] } | { note: string }> {
    try {
      return { requests: await this.gateway.listSessionElicitations(sessionId) };
    } catch (err) {
      return { note: `Pending prompts could not be read (${reasonOf(err)}).` };
    }
  }

  private forgetSettled(): void {
    const now = this.clock.now();
    for (const [runId, launch] of this.launches) {
      if (launch.outcome !== 'starting' && now - launch.settledAt >= SETTLED_LAUNCH_TTL_MS) this.launches.delete(runId);
    }
  }

  private fresh(at: number): boolean {
    return this.clock.now() - at < ACCEPTANCE_GRACE_MS;
  }

  private async look(runId: string, signal?: AbortSignal): Promise<Run> {
    const accepted = parseRunId(runId);
    if (accepted) return this.evaluate(accepted.sessionId, accepted.messageId, signal);
    this.forgetSettled();
    const launch = this.launches.get(runId);
    switch (launch?.outcome) {
      case undefined:
        return {
          runId,
          state: 'unknown',
          check:
            'This process holds no launch with that id: another process started it, this one restarted, or Factory answered it over an hour ago. Nothing was started again. If Factory accepted it, find_sessions with a phrase from the prompt may find its session.',
        };
      case 'starting':
        return { runId, state: 'starting' };
      case 'rejected':
        return { runId, state: 'failed', reason: launch.reason };
      case 'unclear':
        return {
          runId,
          state: 'unknown',
          check: `Factory gave no verdict on this launch (${launch.reason}), and it was not sent again. find_sessions with a phrase from the prompt may show whether a session started. Do not repeat the launch before checking.`,
        };
      case 'accepted':
        return this.evaluate(launch.sessionId, launch.messageId, signal);
    }
  }

  /**
   * The prompts a session is blocked on, which live on its computer. A 503 says the computer is
   * not connected: nothing there can hold a prompt for a session that reads idle, and nothing is
   * known of one that is at work.
   */
  private async prompts(session: RunSession, signal?: AbortSignal): Promise<SessionRequest[]> {
    try {
      return await this.gateway.listSessionElicitations(session.sessionId, signal);
    } catch (err) {
      if (session.status === 'idle' && err instanceof FactoryApiError && err.status === 503) return [];
      throw err;
    }
  }

  /**
   * Whether the session's turn is over. An `idle` read before the transcript can be the previous
   * turn's, and a turn can start and end around the transcript read, so only a second idle read
   * with the same `updatedAt` says it is. A second read that is missing, or idle with another
   * `updatedAt`, contradicts the first and says nothing.
   */
  private async turnOf(before: RunSession, signal?: AbortSignal): Promise<Turn> {
    if (before.status !== 'idle') return { is: 'working' };
    const after = await this.gateway.getRunSession(before.sessionId, signal);
    if (after?.status !== 'idle') return { is: after ? 'working' : 'unclear' };
    return after.updatedAt === before.updatedAt ? { is: 'over', session: after } : { is: 'unclear' };
  }

  /** The accepted request's state, read from Factory alone so any process reaches the same answer. */
  private async evaluate(sessionId: string, messageId: string, signal?: AbortSignal): Promise<Run> {
    const ref = { runId: formatRunId(sessionId, messageId), sessionId, sessionUrl: sessionUrl(sessionId) };
    const unknown = (what: string, progress?: string): Run => ({
      ...ref,
      state: 'unknown',
      check: `${what} Open ${ref.sessionUrl} to see the session.`,
      ...(progress && { progress }),
    });
    try {
      const session = await this.gateway.getRunSession(sessionId, signal);
      if (!session) {
        return unknown(`Factory accepted this request, but session ${sessionId} cannot be read with this key yet. Call get_run again.`);
      }
      const walk = await collectPages(this.gateway, sessionId, {
        limit: PAGE_SIZE,
        maxPages: MAX_PAGES,
        ...(signal && { signal }),
        done: (seen) => seen.some((message) => message.id === messageId),
      });
      // Factory pages newest first; its own order, reversed, is the conversation.
      const rows = walk.messages.toReversed();
      const at = rows.findIndex((message) => message.id === messageId);
      if (at < 0) {
        if (walk.hasMore) {
          return unknown(`Message ${messageId} is not among the newest ${PAGE_SIZE * MAX_PAGES} messages of session ${sessionId}.`);
        }
        if (session.status !== 'idle' || this.fresh(session.updatedAt)) return { ...ref, state: 'running' };
        return unknown(`Session ${sessionId} does not hold message ${messageId}.`);
      }
      const prompt = rows[at]!;
      if (!isPrompt(prompt)) return unknown(`Message ${messageId} is not a request in session ${sessionId}.`);

      const later = rows.slice(at + 1);
      const next = later.findIndex(isPrompt);
      const closed = next >= 0;
      const window = closed ? later.slice(0, next) : later;
      const last = window.findLast((message) => message.role === 'assistant');
      const said = window.findLast((message) => isReply(message) && textOf(message) !== '');
      const progress = said && textOf(said);
      const ending = last && endingOf(last);
      const ended = (how: Ending, after: RunSession): Run => ({
        ...ref,
        ...outcomeOf(after),
        ...how,
        ...(how.state === 'stopped' && progress && { progress }),
      });

      if (closed) {
        // Only its own reply can settle a request a later one has closed, and no pending prompt is its to answer.
        if (ending) {
          const turn = await this.turnOf(session, signal);
          if (turn.is === 'over') return ended(ending, turn.session);
        }
        return unknown(
          'A later request follows this one in the session, and Factory does not say whether this one finished with a final answer.',
          progress
        );
      }
      // The prompts are read before the session is read again, so a turn is called over only when
      // nothing changed across the transcript and the prompts both.
      const requests = await this.prompts(session, signal);
      const turn = await this.turnOf(session, signal);
      if (turn.is === 'unclear') {
        return unknown(
          'The session changed, or could not be read a second time, while its state was being read, so nothing settles this request yet. Call get_run again.',
          progress
        );
      }
      // A prompt read while an idle session went to work may belong to a request that arrived in between; the next look tells.
      const wentToWork = turn.is === 'working' && session.status === 'idle';
      if (requests.length > 0 && !wentToWork) return { ...ref, state: 'needs_input', requests };
      if (turn.is === 'working') return { ...ref, state: 'running', ...(progress && { progress }) };
      if (ending) return ended(ending, turn.session);
      if (!last && this.fresh(prompt.createdAt ?? 0)) return { ...ref, state: 'running' };
      return unknown(
        'The session is idle, and nothing Factory reports marks a final answer to this request: it may have been stopped, or may have ended without one.',
        progress
      );
    } catch (err) {
      return unknown(
        `Factory accepted this request, but its state could not be read (${reasonOf(err)}). Nothing was started again; call get_run again.`
      );
    }
  }
}
