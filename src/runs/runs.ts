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
import { collectPages, sortChronological } from '../sessions/transcript.js';
import { isFinalAnswer, isPrompt, isVisible, textOf } from './conversation.js';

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
/** Kept at the end of a wait for its last look: a pause that leaves no time to look again only delays the answer. */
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
   * within `waitSeconds`. The first look always completes; no later look starts at the deadline or
   * outlives it.
   */
  async get(runId: string, waitSeconds = 0): Promise<Run> {
    const deadline = this.clock.now() + waitSeconds * 1000;
    let run = await this.look(runId);
    while (run.state === 'starting' || run.state === 'running') {
      const pause = Math.min(POLL_MS, deadline - this.clock.now() - LAST_LOOK_MS);
      if (pause <= 0) break;
      await this.clock.sleep(pause);
      const remaining = deadline - this.clock.now();
      if (remaining <= 0) break;
      const expiry = this.clock.deadline(remaining);
      const next = await this.look(runId, expiry);
      // A look the deadline cut short reports the cut, not the run: the last whole look stands.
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
    const rows = sortChronological(page.messages);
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
    const prompt = sortChronological([...older, ...rows]).findLast(isPrompt);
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
      const rows = sortChronological(walk.messages);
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
      const progress = window
        .filter((message) => message.role === 'assistant' && isVisible(message))
        .map(textOf)
        .findLast(Boolean);

      // What the newest reply says of the turn, once the turn is known to be over.
      const ended = !last
        ? undefined
        : last.isError
          ? { state: 'failed' as const, reason: textOf(last) || 'Droid ended this reply with an error.' }
          : last.endedEarly
            ? {
                state: 'stopped' as const,
                reason: 'Droid was stopped before it finished this reply.',
                ...(progress && { progress }),
              }
            : isFinalAnswer(last)
              ? { state: 'complete' as const, answer: textOf(last) }
              : undefined;

      // An `idle` read before the transcript can be the previous turn's, and a turn can start and end
      // around the transcript read. The turn is over only when a second read is idle too and the
      // session did not change in between. A closed window whose reply says nothing needs no second read.
      const after =
        session.status === 'idle' && (ended || !closed) ? await this.gateway.getRunSession(sessionId, signal) : undefined;
      const settled = after?.status === 'idle' && after.updatedAt === session.updatedAt;
      if (settled && ended) return { ...ref, ...outcomeOf(after), ...ended };
      if (closed) {
        return unknown(
          'A later request follows this one in the session, and Factory does not say whether this one finished with a final answer.',
          progress
        );
      }
      if (settled) {
        if (!last && this.fresh(prompt.createdAt ?? 0)) return { ...ref, state: 'running' };
        return unknown(
          'The session is idle, and nothing Factory reports marks a final answer to this request: it may have been stopped, or may have ended without one.',
          progress
        );
      }
      const requests = await this.gateway.listSessionElicitations(sessionId, signal);
      if (requests.length > 0) return { ...ref, state: 'needs_input', requests };
      return { ...ref, state: 'running', ...(progress && { progress }) };
    } catch (err) {
      return unknown(
        `Factory accepted this request, but its state could not be read (${reasonOf(err)}). Nothing was started again; call get_run again.`
      );
    }
  }
}
