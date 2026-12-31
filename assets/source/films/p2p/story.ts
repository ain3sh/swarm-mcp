// Every word the film shows, in one place, but for the header chips, which
// both films share (../shared/facts.ts). Change a word here and film again
// (see ../README.md). What the server says is the server's own: the peers
// `discover` lists, what `send_message` returns or refuses with, and the text
// a recipient receives. story.test.ts, which the repository's `npm test`
// runs, makes each call below against the real server and fails when a value
// drawn here is not what it answers.

import type { SessionKind, SessionStatus } from '../../../../src/core/types.js'

type Member = { id: string; title: string; kind: SessionKind; status: SessionStatus; in?: string; under?: string }

/**
 * Who is on the map. An `id` is a session UUID, which is what `send_message`
 * takes: the film never shortens one inside a call. `in` is an agent's
 * workstream and `under` is a task's parent, both by cast name.
 */
export const CAST = {
  triage: { id: '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f', title: 'triage', kind: 'session', status: 'running' },
  auth: { id: '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a', title: 'auth-refactor', kind: 'orchestrator', status: 'running' },
  backend: { id: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b', title: 'backend', kind: 'agent', status: 'running', in: 'auth' },
  tests: { id: '6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c', title: 'tests', kind: 'agent', status: 'idle', in: 'auth' },
  explore: { id: '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d', title: 'explore', kind: 'task', status: 'running', under: 'backend' },
  sdk: { id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', title: 'sdk-in-script', kind: 'orchestrator', status: 'idle' },
  worker: { id: 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f', title: 'worker-1', kind: 'agent', status: 'running', in: 'sdk' },
} as const satisfies Record<string, Member>

export type Who = keyof typeof CAST

/** A peer as `discover` lists it, cut to the fields the film draws. */
export type Peer = { sessionId: string; title: string; kind: SessionKind; status: SessionStatus; relationship: string; canMessage: boolean }

/** Everything `send_message` returns. `droidMessageId` is Factory's id for the delivered message. */
export type Sent = { droidMessageId: string; recipientId: string; recipientTitle: string; recipientKind: SessionKind; recipientStatus: SessionStatus }

export type Call =
  | { caller: Who; tool: 'discover'; args: Record<string, string>; peers: Peer[] }
  | { caller: Who; tool: 'send_message'; args: { to: string; body: string }; sent: Sent }
  | { caller: Who; tool: 'send_message'; args: { to: string; body: string }; refused: string }

/**
 * The calls the film makes, in the order it makes them: who calls, the
 * arguments as typed, and the server's answer. `peers` is every peer the
 * call lists, in order. `refused` is the whole error text.
 */
export const CALLS = {
  // A plain session looks for a workstream by name
  find: {
    caller: 'triage',
    tool: 'discover',
    args: { query: 'sdk-in-script' },
    peers: [{ sessionId: CAST.sdk.id, title: 'sdk-in-script', kind: 'orchestrator', status: 'idle', relationship: 'workstream_orchestrator', canMessage: true }],
  },
  // and tells its orchestrator something now
  dm: {
    caller: 'triage',
    tool: 'send_message',
    args: { to: CAST.sdk.id, body: 'PR 142 merged. Rebase before you push.' },
    sent: { droidMessageId: 'edfe48f6-2c1b-4a7d-9e3f-5b6c7d8e9f0a', recipientId: CAST.sdk.id, recipientTitle: 'sdk-in-script', recipientKind: 'orchestrator', recipientStatus: 'idle' },
  },
  // It can see that workstream's agent, and that it cannot message it
  inside: {
    caller: 'triage',
    tool: 'discover',
    args: { workstream_id: CAST.sdk.id },
    peers: [
      { sessionId: CAST.sdk.id, title: 'sdk-in-script', kind: 'orchestrator', status: 'idle', relationship: 'workstream_orchestrator', canMessage: true },
      { sessionId: CAST.worker.id, title: 'worker-1', kind: 'agent', status: 'running', relationship: 'foreign_agent', canMessage: false },
    ],
  },
  // so a DM to the agent is refused
  wall: {
    caller: 'triage',
    tool: 'send_message',
    args: { to: CAST.worker.id, body: 'Rebase before you push.' },
    refused: `Policy denied: Plain sessions cannot message SpawnAgent "worker-1" directly; message its workstream orchestrator (${CAST.sdk.id}) instead.`,
  },
  // Inside a workstream, an agent reaches its sibling
  sibling: {
    caller: 'backend',
    tool: 'send_message',
    args: { to: CAST.tests.id, body: 'Token refresh is fixed. Rerun the suite.' },
    sent: { droidMessageId: '0b7c2d9e-4f1a-4e8b-a6c5-3d2e1f0a9b8c', recipientId: CAST.tests.id, recipientTitle: 'tests', recipientKind: 'agent', recipientStatus: 'idle' },
  },
  // and a task subagent reaches nobody
  task: {
    caller: 'explore',
    tool: 'send_message',
    args: { to: CAST.backend.id, body: 'Found the caller.' },
    refused: 'Policy denied: Task subagents cannot use swarm messaging.',
  },
} as const satisfies Record<string, Call>

/**
 * What the recipient of `CALLS.dm` reads: the DM header, a blank line, the
 * body. The header names the sender by session ID. A board post's header is a
 * different one (`[swarm from=… msg=…]`) and never appears on a DM.
 */
export const RECEIVED = `[swarm · reply via swarm send_message(to="${CAST.triage.id}") only if needed; plain text stays local]\n\n${CALLS.dm.args.body}`

/** The one setting the server reads. */
export const ENV = 'FACTORY_API_KEY'

/** The line the loop opens on, then one per beat. A string in backticks is set in the code face. */
export const CAPTIONS = [
  'Sessions find each other and message one session directly',
  '`discover` finds a live session by name and says if you can message it',
  '`send_message` takes that session ID and lands in one hop',
  'The recipient reads who sent it and how to reply, then the body',
  'You can see another workstream\'s agent, but not message it',
  'A DM to it is refused: message its orchestrator instead',
  'Inside a workstream, an agent messages its sibling',
  'A `task` subagent cannot use swarm messaging',
] as const
