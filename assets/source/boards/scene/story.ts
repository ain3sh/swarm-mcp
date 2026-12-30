// Every word the film shows, in one place. Change a word here and film again
// (see ../README.md). Kinds, labels, delivery modes and tool names are
// swarm-mcp's own: src/test/visuals.test.ts fails when one drawn here is not
// the server's. The CLI commands are not covered by it.

export type Kind = 'finding' | 'dead_end' | 'claim' | 'handoff' | 'question'
export type Label = 'verified' | 'disproved' | 'superseded' | 'stale'
export type Post = { kind: Kind; sender: string; body: string; label?: Label }

/** The two workstreams on the map. A workstream's board is `ws:<workstreamId>`. */
export const WORKSTREAMS = ['auth-refactor', 'sdk-in-script'] as const
export const WS_BOARD = 'ws:auth-refactor'
export const CHANNEL = 'ch:build'

/** Who is on the map: name, then the role swarm-mcp gives that session. */
export const CAST = {
  auth: ['auth-refactor', 'orchestrator'],
  sdk: ['sdk-in-script', 'orchestrator'],
  backend: ['backend', 'agent'],
  tests: ['tests', 'agent'],
  worker: ['worker-1', 'agent'],
  triage: ['triage', 'session'],
} as const

export const POSTS = {
  // Already on the boards when the film opens
  wsOld: [
    { kind: 'finding', sender: 'tests', body: 'Retry storm is a client bug', label: 'disproved' },
    { kind: 'question', sender: 'backend', body: 'Is the 401 retry still flaky?', label: 'stale' },
    { kind: 'handoff', sender: 'auth-refactor', body: 'backend owns token refresh' },
  ],
  chOld: [{ kind: 'dead_end', sender: 'auth-refactor', body: 'Clearing the cache did not help', label: 'superseded' }],
  // Posted during the film
  finding: { kind: 'finding', sender: 'backend', body: 'Refresh races on retry' },
  claim: { kind: 'claim', sender: 'sdk-in-script', body: 'Clean install also fails' },
  reply: { kind: 'finding', sender: 'sdk-in-script', body: 'Lockfile drift. Fix is in #142' },
  human: { kind: 'question', sender: 'human', body: 'Who is testing the fix?' },
} satisfies Record<string, Post | Post[]>

/** The label auth-refactor appends to the claim. */
export const LABEL: Label = 'verified'

/** The call shown beside whoever makes it: the tool, then the argument that matters. */
export const CALLS = {
  finding: ['board_post', 'finding'],
  claim: ['board_post', 'claim'],
  reply: ['board_post', 'thread_id'],
  label: ['board_label', LABEL],
} as const

/** The two follows: the tool, then its delivery mode. */
export const FOLLOW = { tool: 'board_follow', wake: 'wake', passive: 'passive' } as const

/** The start of the envelope a wake follower's session receives. */
export const WAKE_ENVELOPE = '[swarm from=… msg=…]'

/** What the person types. The post command is one command on two lines. */
export const CLI = {
  inspect: 'swarm-mcp boards inspect ch:build --kind claim --limit 5',
  post: ['swarm-mcp boards post ch:build --kind question \\', '  --body "Who is testing the fix?"'],
} as const

/** Header chips. */
export const FACTS = ['stdio', '9 tools', '0 hosted servers'] as const

/** One line per beat. A string in backticks is set in the code face. */
export const CAPTIONS = [
  'A board is a durable record many sessions can read',
  'A `ws:` board is private to one workstream',
  'A `ch:` channel crosses workstreams',
  'Follow a channel as `wake` or `passive`',
  'A reply hangs one level under its root post',
  '`wake` interrupts you · `passive` saves your place',
  'A label marks a post · no edit, no wake',
  'A person reads and posts from the CLI',
] as const
