import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { FactoryApiError, type FactoryGateway, type RawMessage, type RawSession } from '../core/gateway.js';
import {
  rankArtifacts,
  sessionUrl,
  UUID_RE,
  type RunTarget,
  type SessionArtifact,
  type SessionRequest,
  type SessionStatus,
} from '../core/types.js';
import { detectPageOrder, sortChronological } from '../sessions/transcript.js';

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = { now: Date.now, sleep: (ms) => sleep(ms) };

/** Longest one `get` keeps its caller waiting: a call is never held open for the job. */
export const MAX_WAIT_SECONDS = 20;
/** Factory's own polling example looks every five seconds; each look costs two or three requests. */
const POLL_MS = 5_000;
/**
 * How long after acceptance an idle session with no reply still counts as running: the first `idle`
 * can be the previous turn's, and the transcript shows the accepted message and its reply seconds later.
 */
const ACCEPTANCE_GRACE_MS = 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_ARTIFACTS = 8;

type SessionRef = { sessionId: string; sessionUrl: string };
type SessionOutcome = { artifacts: SessionArtifact[]; artifactCount: number; factoryCredits?: number };

export type Run = { runId: string } & (
  | { state: 'starting' }
  | ({ state: 'running'; progress?: string } & SessionRef)
  | ({ state: 'needs_input'; requests: SessionRequest[] } & SessionRef)
  | ({ state: 'complete'; answer: string } & SessionRef & SessionOutcome)
  | ({ state: 'stopped'; reason: string; progress?: string } & SessionRef & SessionOutcome)
  | { state: 'failed'; reason: string }
  | ({ state: 'failed'; reason: string } & SessionRef & SessionOutcome)
  | { state: 'unknown'; check: string }
  | ({ state: 'unknown'; check: string } & SessionRef)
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

export type SessionState = SessionOutcome & {
  status: SessionStatus;
  /** Handle of the newest request in the session, for `get`. */
  latestRunId?: string;
  requests: SessionRequest[];
};

/** What this process knows of a launch it sent. Only `starting` ever changes, once, when Factory answers or the request dies. */
type Launch =
  | { outcome: 'starting' }
  | { outcome: 'accepted'; sessionId: string; messageId: string }
  | { outcome: 'rejected'; reason: string }
  | { outcome: 'unclear'; reason: string };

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

/**
 * A request the model answers. The user role also stores tool results, reminders only the model
 * sees (`llm_only`) and notices only the person sees (`user_only`); none of those starts a turn.
 */
function isPrompt(message: RawMessage): boolean {
  return (
    message.role === 'user' &&
    (message.visibility === undefined || message.visibility === 'both') &&
    message.content.some((block) => block.type === 'text')
  );
}

/**
 * The session's messages from the newest one `isStart` accepts through the latest, oldest first.
 * Empty when the whole transcript holds no such message; undefined when the pages read stop short of deciding.
 */
async function readTail(
  gateway: FactoryGateway,
  sessionId: string,
  isStart: (message: RawMessage) => boolean
): Promise<RawMessage[] | undefined> {
  const seen: RawMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await gateway.getMessages(sessionId, { limit: PAGE_SIZE, ...(cursor && { cursor }) });
    seen.push(...res.messages);
    cursor = res.nextCursor;
    // Factory does not say which way it pages. Newest first, everything after a start is already here.
    if (!res.hasMore || !cursor || (detectPageOrder(seen) === 'desc' && seen.some(isStart))) {
      const ordered = sortChronological(seen);
      const start = ordered.findLastIndex(isStart);
      return start < 0 ? [] : ordered.slice(start);
    }
  }
  return undefined;
}

function textOf(message: RawMessage): string {
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text?.trim() ? [block.text.trim()] : []))
    .join('\n');
}

function outcomeOf(session: RawSession): SessionOutcome {
  const ranked = rankArtifacts(session.artifacts ?? []);
  return {
    artifacts: ranked.slice(0, MAX_ARTIFACTS),
    artifactCount: ranked.length,
    ...(session.factoryCredits !== undefined && { factoryCredits: session.factoryCredits }),
  };
}

export class RunService {
  private readonly launches = new Map<string, Launch>();

  constructor(
    private readonly gateway: FactoryGateway,
    private readonly clock: Clock
  ) {}

  /** Sends one launch and returns its handle without waiting for Factory, which answers only after provisioning. */
  start(target: RunTarget, prompt: string): { runId: string } {
    const runId = randomUUID();
    this.launches.set(runId, { outcome: 'starting' });
    void this.gateway.executeDroidTurn({ target, prompt }).then(
      ({ sessionId, messageId }) => this.launches.set(runId, { outcome: 'accepted', sessionId, messageId }),
      (err: unknown) =>
        this.launches.set(
          runId,
          // A 5xx or a dead connection says nothing about whether the launch started.
          err instanceof FactoryApiError && err.status < 500
            ? { outcome: 'rejected', reason: err.message }
            : { outcome: 'unclear', reason: err instanceof Error ? err.message : String(err) }
        )
    );
    return { runId };
  }

  /** The run's state now, or once it stops being `starting` or `running`, whichever comes first within `waitSeconds`. */
  async get(runId: string, waitSeconds = 0): Promise<Run> {
    const deadline = this.clock.now() + waitSeconds * 1000;
    for (;;) {
      const run = await this.snapshot(runId);
      const remaining = deadline - this.clock.now();
      if ((run.state !== 'starting' && run.state !== 'running') || remaining <= 0) return run;
      await this.clock.sleep(Math.min(POLL_MS, remaining));
    }
  }

  async session(sessionId: string): Promise<SessionState> {
    const session = await this.gateway.getSession(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" was not found or is inaccessible.`);
    const [requests, tail] = await Promise.all([this.pending(session), readTail(this.gateway, sessionId, isPrompt)]);
    const [prompt] = tail ?? [];
    return {
      status: session.status,
      ...(prompt && { latestRunId: formatRunId(sessionId, prompt.id) }),
      requests,
      ...outcomeOf(session),
    };
  }

  /**
   * The prompts a session is blocked on. A prompt holds a tool call of a running loop, and Factory reads
   * it from the session's computer, which a run on an environment gives up once it goes idle.
   */
  private async pending(session: RawSession): Promise<SessionRequest[]> {
    return session.status === 'idle' ? [] : this.gateway.listSessionElicitations(session.sessionId);
  }

  private fresh(at: number): boolean {
    return this.clock.now() - at < ACCEPTANCE_GRACE_MS;
  }

  private async snapshot(runId: string): Promise<Run> {
    const accepted = parseRunId(runId);
    if (accepted) return this.evaluate(accepted.sessionId, accepted.messageId);
    const launch = this.launches.get(runId);
    switch (launch?.outcome) {
      case undefined:
        return {
          runId,
          state: 'unknown',
          check:
            'This process did not start that run, or has restarted since. Nothing was started again. If Factory accepted it, find_sessions with a phrase from the prompt finds its session.',
        };
      case 'starting':
        return { runId, state: 'starting' };
      case 'rejected':
        return { runId, state: 'failed', reason: launch.reason };
      case 'unclear':
        return {
          runId,
          state: 'unknown',
          check: `Factory gave no verdict on this launch (${launch.reason}), and it was not sent again. find_sessions with a phrase from the prompt shows whether a session started.`,
        };
      case 'accepted':
        return this.evaluate(launch.sessionId, launch.messageId);
    }
  }

  /** The accepted request's state, read from Factory alone so any process reaches the same answer. */
  private async evaluate(sessionId: string, messageId: string): Promise<Run> {
    const ref = { runId: formatRunId(sessionId, messageId), sessionId, sessionUrl: sessionUrl(sessionId) };
    const session = await this.gateway.getSession(sessionId);
    if (!session) {
      return {
        ...ref,
        state: 'unknown',
        check: `Factory accepted this request, but session ${sessionId} cannot be read with this key yet. Call get_run again or open ${ref.sessionUrl}.`,
      };
    }
    const [tail, requests] = await Promise.all([
      readTail(this.gateway, sessionId, (message) => message.id === messageId),
      this.pending(session),
    ]);
    if (!tail) {
      return {
        ...ref,
        state: 'unknown',
        check: `Message ${messageId} could not be located in session ${sessionId} within ${PAGE_SIZE * MAX_PAGES} messages. read_session shows what the session holds.`,
      };
    }

    const [accepted, ...later] = tail;
    if (!accepted) {
      if (session.status !== 'idle' || this.fresh(session.updatedAt)) return { ...ref, state: 'running' };
      return {
        ...ref,
        state: 'unknown',
        check: `Session ${sessionId} does not hold message ${messageId}. read_session shows what the session holds.`,
      };
    }
    const next = later.findIndex(isPrompt);
    const superseded = next >= 0;
    const replies = (superseded ? later.slice(0, next) : later).filter((message) => message.role === 'assistant');
    const last = replies.at(-1);
    const progress = replies.map(textOf).findLast(Boolean);

    if (superseded && !last) {
      return {
        ...ref,
        ...outcomeOf(session),
        state: 'stopped',
        reason: 'A later request took over before Droid replied to this one.',
      };
    }
    if (!superseded && requests.length > 0) return { ...ref, state: 'needs_input', requests };
    if ((superseded || session.status === 'idle') && last) {
      if (last.isError) {
        return {
          ...ref,
          ...outcomeOf(session),
          state: 'failed',
          reason: textOf(last) || 'Droid ended this reply with an error.',
        };
      }
      if (last.endedEarly) {
        return {
          ...ref,
          ...outcomeOf(session),
          state: 'stopped',
          reason: 'Droid was stopped before it finished this reply.',
          ...(progress && { progress }),
        };
      }
      return { ...ref, ...outcomeOf(session), state: 'complete', answer: textOf(last) };
    }
    if (session.status !== 'idle' || this.fresh(accepted.createdAt ?? 0)) {
      return { ...ref, state: 'running', ...(progress && { progress }) };
    }
    return {
      ...ref,
      ...outcomeOf(session),
      state: 'stopped',
      reason: 'The session went idle without replying to this request.',
    };
  }
}
