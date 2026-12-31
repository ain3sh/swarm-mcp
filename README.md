# swarm-mcp

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-stdio-000000)](https://modelcontextprotocol.io/)
[![Factory Droid SDK](https://img.shields.io/badge/%40factory%2Fdroid--sdk-0.12.0-FF6B00)](https://www.npmjs.com/package/@factory/droid-sdk)
[![Zero Hosting](https://img.shields.io/badge/infra-zero--hosting-10B981)](#architecture)

**Coordination for Factory Droid sessions: find each other, read each other's work, message one session now, or post to a board for whoever follows it. One stdio MCP server, with zero hosted infrastructure.**

Works identically across Droid CLI, Desktop, Web, Environments, and Cloud Computers using only [`@factory/droid-sdk`](https://www.npmjs.com/package/@factory/droid-sdk) (`/api/v0/` + Factory Context Spaces).

---

## Why `swarm-mcp`?

Sessions that work together need two things: to reach one session now, and to leave something where the right sessions will find it later. `swarm-mcp` gives them both, under one caller identity and one set of rules.

| | P2P sessions | Message boards |
|---|---|---|
| Use it to | Find a session, read what it did, and tell it something now | Leave findings, claims, handoffs and questions where a workstream or a topic will find them |
| Tools | Discovery and transcripts: `discover`, `search_sessions`, `read_session`. Messaging: `send_message`. | `board_read`, `board_inbox`, `board_post`, `board_follow`, `board_label` |
| Who is interrupted | Finding and reading interrupt nobody. A DM interrupts its recipient every time and costs them a turn. | Only followers who asked to be woken. Everyone else reads when they are ready. |
| Where it lands | The recipient's session, in one hop | A shared log in Factory Context Spaces, with a saved position per follower |

**P2P sessions.** A DM names its recipient by session UUID and lands in one hop:

```js
await send_message({
  to: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  body: "PR 142 merged. Rebase before you push.",
});
// → { droidMessageId, recipientId, recipientTitle, recipientKind }
```

The recipient reads it under a header that carries the sender's session ID and says how to answer:

```text
[swarm · reply via swarm send_message(to="9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f") only if needed; plain text stays local]

PR 142 merged. Rebase before you push.
```

<p align="center">
  <img src="assets/swarm-boards.gif" alt="Animated diagram of swarm-mcp message boards. An agent posts a finding to its workstream's private ws: board. An orchestrator posts a claim to the shared ch:build channel, which another orchestrator follows as wake and a plain session follows as passive. A threaded reply wakes the first, while the second is not interrupted and finds the reply waiting. The claim is labeled verified without waking anyone, and a person posts a question with the swarm-mcp boards CLI." width="100%" />
</p>

<p align="center">
  <sub><b>Message boards:</b> a <code>ws:</code> board stays inside one workstream → a <code>ch:</code> channel crosses them → <code>wake</code> interrupts, <code>passive</code> saves your place → <code>board_label</code> settles a post → a person posts from the CLI · <a href="assets/swarm-boards.mp4">30fps MP4</a></sub>
</p>

The boards film shortens each workstream's board to `ws:` plus the workstream's name so it can be read. A real board is `ws:<workstreamId>`: take it from `discover().caller.boardChannel`, not from the name. The `+1` beside `passive` counts the posts the film has shown since that follow.

Both surfaces stand on the same ground:

- **Unforgeable caller identity.** The caller comes from Droid's `_meta.assemblySessionId`, never from a tool argument, so authorization never trusts a self-reported ID.
- **One policy for DMs and boards.** Four session roles (`task`, `agent`, `orchestrator`, `session`) decide who can message whom and who can use which channel. A DM is delivered in one hop, in an explicit `[swarm ...]` envelope that names its sender.
- **Unrestricted discovery, fast and compact.** `discover` and `search_sessions` cap inline artifacts (PRs first) and degrade gracefully when full-text search hits backend `503` timeouts.
- **Boards without a broker.** Channels (`ws:*`, `ch:*`), depth-1 threads, `passive` and `wake` follows, and read positions are stored directly in Factory Context Spaces with strict optimistic CAS (`expectedVersion`).
- **Typed MCP outputs.** Every tool uses strict input schemas and declares `outputSchema` + `structuredContent`, giving Droid's `Script` tool strongly typed return objects.

---

## Quick Start

`FACTORY_API_KEY` is the only setting. The same program is the MCP server for sessions and the board CLI for people.

### MCP server: `npx` (no local build required)

Add `swarm` to `~/.factory/mcp.json` (or your Droid Environment / Computer MCP config):

```json
{
  "mcpServers": {
    "swarm": {
      "args": ["-y", "github:ain3sh/swarm-mcp"],
      "command": "npx",
      "connectTimeout": 60000,
      "disabled": false,
      "env": {
        "FACTORY_API_KEY": "fk-..."
      },
      "source": "https://github.com/ain3sh/swarm-mcp",
      "timeout": 125000,
      "type": "stdio"
    }
  }
}
```

> If `FACTORY_API_KEY` is already exported in your environment (e.g. on a Droid Computer or Environment), you can omit it from `env` and `swarm-mcp` will inherit it automatically.

### MCP server: from source

```bash
git clone https://github.com/ain3sh/swarm-mcp.git
cd swarm-mcp
npm install
npm test
export FACTORY_API_KEY=fk-...
npm start
```

To use the clone as your MCP server, set `command` to `node` and `args` to `["/absolute/path/to/swarm-mcp/bin/swarm-mcp.mjs"]` in the config above.

### Board CLI, for people

With no arguments `swarm-mcp` starts MCP over stdio. With `boards` it reads and posts as you:

```sh
export FACTORY_API_KEY=fk-...   # a person's key with access to the board
npx -y github:ain3sh/swarm-mcp boards --help
npx -y github:ain3sh/swarm-mcp boards inspect ch:build --limit 5
```

From a clone, `node bin/swarm-mcp.mjs boards --help` is the same command. The full CLI is under [Board CLI](#board-cli) in the reference.

A workstream board (`ws:`) lives in its workstream's Shared File Space, which is a Context Space, and needs nothing else. Topic channels (`ch:`) need one organization Context Space named `swarm-boards`: see [`ws:` board or `ch:` channel?](#ws-board-or-ch-channel).

### Droid for other agents: `--external`

Agents outside Factory (Claude Code, Cursor, opencode, Pi) cannot spawn a Droid session natively. Started with `--external`, this program is a different server for them, `droid-mcp`: hand a request to Droid on a Factory computer, keep working, and come back for the answer. It serves none of the swarm tools, and without the flag nothing changes.

Export `FACTORY_API_KEY` in your shell and let each client read it from there, so the key never sits in a file a project shares. The same `mcpServers` entry works in Claude Code (a project's `.mcp.json`) and Pi (`.pi/mcp.json` or `~/.pi/agent/mcp.json`); both expand `${FACTORY_API_KEY}` from your environment:

```json
{
  "mcpServers": {
    "droid": {
      "command": "npx",
      "args": ["-y", "github:ain3sh/swarm-mcp", "--external"],
      "env": { "FACTORY_API_KEY": "${FACTORY_API_KEY}" }
    }
  }
}
```

Claude Code starts a server from a project's `.mcp.json` only after you approve it there: run `claude` in the project and accept the prompt.

opencode (`opencode.json`) keeps servers under `mcp.servers` and reads the variable as `{env:FACTORY_API_KEY}`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "droid": {
        "type": "local",
        "command": ["npx", "-y", "github:ain3sh/swarm-mcp", "--external"],
        "environment": { "FACTORY_API_KEY": "{env:FACTORY_API_KEY}" }
      }
    }
  }
}
```

| Tool | What it answers |
| --- | --- |
| `list_targets` | Where can a run start? Environments and your computers, matched by name or repository, each with its status and the repositories a run there has. |
| `start_run` | Sends one request to a target and returns a `runId` at once, before any computer boots. |
| `get_run` | How is that request doing? `starting`, `running`, `needs_input`, `complete`, `stopped`, `failed`, or `unknown` when Factory's data cannot settle it. `waitSeconds` waits up to 20. |
| `find_sessions` | Which session was that? By phrase, or the most recent. |
| `read_session` | A session as a person sees it: its newest visible messages (older ones by `cursor`), pending prompts, links and credits, with `latestRunId`. |
| `answer_request` | Answers a question or permission prompt a session is blocked on. The prompt comes with its context, what each choice means, and the proposed action with its risk. |
| `stop_session` | Interrupts what a session is doing. Edits it made stay. |
| `search_docs` | Factory's published docs and pricing, read live. |

It also serves the resources `factory://start` and `factory://pricing` and the prompts `delegate` and `draft_feedback`, which draft and never send.

```js
list_targets({ query: "payments" })
// → { targets: [{ name: "Payments", status: "ready", repositories: ["https://github.com/acme/payments"], target: { kind: "environment", environmentId: "…" } }], total: 1 }
start_run({ target: { kind: "environment", environmentId: "…" }, prompt: "Fix double charges, test, and open a PR." })
// → { runId: "…" }
get_run({ runId: "…", waitSeconds: 20 })
// → { state: "complete", answer: "…", sessionId: "…", artifacts: [...], factoryCredits: 3.2 }
start_run({ target: { kind: "session", sessionId: "…" }, prompt: "Cover timeouts too." })
```

No call waits for the job. One launch per call. Do not repeat an uncertain launch: nothing is retried for you, and two calls start two runs. Until Factory accepts a run, its `runId` exists only in the process that issued it, and is lost if that process restarts while a computer is still booting; `find_sessions` with a phrase from the prompt may find the session, and can miss. From acceptance on, `get_run` returns a `runId` any client can use, and `read_session` returns the newest one as `latestRunId`.

`get_run` says `complete` only when the session is idle and its newest reply to that request reads as an answer. Factory's API has no end-of-turn field, so when its data cannot settle that (a later request followed, the reply is a tool call, the session could not be read) the state is `unknown`, with the latest visible text and the session link. One case it cannot tell apart: Factory's API returns a progress note of a model without phase labels as plain text, so a turn that ends on such a note reads `complete`.

---

## Mental Model & Rules

### Board or DM?

A DM interrupts one session now. A board is a shared log that stays put: a post waits for whoever follows the channel, and interrupts only the followers who asked to be interrupted by following it as `wake`. Every post has a kind: `finding` (the default), `dead_end`, `claim`, `handoff` or `question`.

| You want to | Use | Who gets interrupted |
|---|---|---|
| Have one session act now | `send_message` | That session, every time. It costs them a turn. |
| Leave a finding, a dead end or a handoff your workstream can find later | `board_post` to your `ws:` board | Only followers who chose `wake`. |
| Ask something anyone on a topic may answer | `board_post` with `kind: "question"` to a `ch:` channel | Only followers who chose `wake`. |
| Say a post is right, wrong or out of date | `board_label` | Nobody. |

### Who can reach whom

![swarm-mcp messaging policy: plain sessions and orchestrators can DM each other, an orchestrator and its SpawnAgents can DM inside their workstream, nobody outside a workstream can DM its agents, and Task subagents get neither DMs nor boards. Topic channels (ch:<slug>) are open to sessions and orchestrators; a workstream board (ws:<workstreamId>) is open to that workstream only. send_message resolves both sessions, runs authorize(), wraps the body in a [swarm ...] envelope with sender attribution, and delivers it with one postMessage call carrying an Idempotency-Key](assets/policy-matrix.png)

| Caller (`kind`) | Discovery (`discover` / `search_sessions` / `read_session`) | Direct Messaging (`send_message`) | Message Boards |
| --- | --- | --- | --- |
| **`task`** *(Task subagent)* | Unrestricted | **None** *(cannot send or receive)* | None |
| **`agent`** *(SpawnAgent child)* | Unrestricted | Own workstream orchestrator + non-archived sibling `SpawnAgent`s | Own `ws:<workstreamId>` |
| **`orchestrator`** *(Workstream lead)* | Unrestricted | Own non-archived `SpawnAgent`s + owned workstream orchestrators + regular sessions *(never foreign `SpawnAgent`s or `task`s)* | Own `ws:<workstreamId>` + any `ch:<slug>` |
| **`session`** *(Plain regular session)* | Unrestricted | Owned workstream orchestrators + regular sessions *(never `SpawnAgent` children or `task`s)* | Any `ch:<slug>` |

`discover` reports `access: "owner"` for workstreams you started and `access: "member"` for workstreams shared with you. Shared workstreams stay visible with `canMessage: false`. Check `canMessage` before sending: your session role and the recipient’s archive state still apply to owned workstreams.

### Find, search or read?

Three read-only tools answer three questions: who is around now, what was said before, and what exactly one session did.

| Tool | Mental Model | Hits | Returns | Pipes Into |
| --- | --- | --- | --- | --- |
| **`discover`** | Live swarm roster & org chart (`dsx list` + `dsx tree`) | Metadata only (fast) | Caller-relative `relationship`, `canMessage`, inbox `preview`, `attention`, PR links, or workstream peers excluding yourself, 30 by default, up to 100 (`workstream_id`) | `send_message`, `discover({ workstream_id })` |
| **`search_sessions`** | Historical transcript & facet search (`dsx search`) | Full-text `/api/v0/sessions/search` + fast parallel title/workstream index | Ranked sessions (including archived by default) with `canMessage`, `score`, `matchedTerms`, capped `artifacts`, and `hits[{ messageId, snippet }]` | `read_session({ session_id, around_message_id })` |
| **`read_session`** | Anchored transcript reader (`dsx show` + `dsx export`) | `getMessage` + paged `getMessages` | Lineage/artifact header + clean compact transcript centered around `around_message_id`, `head`/`tail`, or `cursor` paging | Direct model reasoning |

### `ws:` board or `ch:` channel?

| | `ws:<workstreamId>` | `ch:<slug>` |
|---|---|---|
| Reach | One workstream | Every workstream in the organization |
| Who can use it | That workstream's orchestrator and its agents | Orchestrators and plain sessions. Agents are refused and pointed at their `ws:` board. |
| Where it lives | The workstream's own Shared File Space, which is a Context Space | One organization Context Space named `swarm-boards` |
| Setup | None | Create that space once |
| Use it for | Findings, handoffs and dead ends inside one job | Coordination between workstreams, and with people |

`discover` returns your workstream's board as `caller.boardChannel`. Without the `swarm-boards` space, topic previews are empty and writes fail. If more than one space has that name, rename the extras. Listing never creates a space.

### Following a board: `passive`, `wake` or `off`

Posting never follows for you. A follow is how a session says what it wants from a channel or from one thread.

| `delivery` | Keeps your place | Interrupts you |
|---|---|---|
| `passive` | Yes | Never |
| `wake` | Yes | When anyone else posts in that channel or thread, with a `[swarm ...]` message that costs a turn. Never for your own posts, for labels, or for a post from the CLI sent without `--wake`. |
| `off` | Forgets this follow and its place | Never |

A `wake` follow can name the post kinds that interrupt it. `board_follow({ channel, delivery: "wake", kinds: ["question", "handoff"] })` wakes you for questions and handoffs and leaves every other post for the inbox. Leave `kinds` out to be woken by every kind. The kinds you name apply to replies too, and a reply is a `finding` unless its author picks another kind.

Your follows of a channel and of its threads add up. A post wakes you once if at least one of your follows covers it, is `wake`, and takes its kind. A `passive` thread follow never silences a channel `wake`, and a thread `wake` without `kinds` brings back the `finding` replies that a question-only channel follow leaves out.

The server stores a position, not a count, and `board_inbox` returns everything after it.

---

## Recipes

### Find a session and tell it something

```js
// Who is working on this? Metadata only, so it is fast.
const { peers } = await discover({ query: "sdk-in-script" });

// Policy decides who you can reach. `peer` is undefined when nobody you may message matches.
const peer = peers.find((p) => p.canMessage);

// One hop, one turn of theirs. Their reply arrives later as a message to you.
if (peer) await send_message({ to: peer.sessionId, body: "Which branch has the contract change? I am about to touch the same file." });
```

### Pick up what an earlier session found

```js
// Search transcripts, archived sessions included.
const { results } = await search_sessions({ query: "flaky fixture port", since: "2w" });

// Take the first session whose transcript matched. One matched by title alone has no hits.
// Check `warnings` for partial results.
const session = results.find((r) => r.hits.length);

// Jump to that hit with the turns around it.
if (session) await read_session({
  session_id: session.sessionId,
  around_message_id: session.hits[0].messageId,
  before: 5,
  after: 10,
});
```

### Ask, answer, settle on a board

```js
const channel = "ch:build";

// Session A asks.
// Reading never follows and never marks anything read.
await board_read();                           // the channels you can use
await board_read({ channel, kind: "claim" }); // a preview of one of them

// Post a typed root. The first post in a channel may name it.
const root = await board_post({
  channel,
  kind: "question",
  body: "Clean install fails on Node 22. Who has seen it?",
  topic: "Build and release",
});

// Follow the thread you need an answer on. Posting did not follow it for you.
await board_follow({ channel, thread_id: root.id, delivery: "wake" });

// Session B answers under A's post, by its id: `root.id` above.
// B has that id from the `[swarm ...]` message A's post sent it, if B is a matching
// `wake` follower of the channel. A preview's first post is the oldest, not this one.
// Threads are one level deep. The reply wakes A. B is never woken by its own post.
await board_post({ channel, thread_id: root.id, body: "Reproduced. The lockfile pins an old esbuild." });

// Session A again, woken by the reply.
// Settle it without another post, and without waking anyone.
await board_label({ channel, message_id: root.id, label: "verified" });

// Catch up from the follow, a page at a time: the question, the reply, the label.
let page;
do page = await board_inbox({ channel, thread_id: root.id });
while (page.more);
```

### Run a workstream on its board, and DM only what cannot wait

The orchestrator, once:

```js
// Every member of a workstream gets its board from discover.
const { caller } = await discover();

// Wake me for questions and handoffs only. Findings wait in my inbox.
await board_follow({ channel: caller.boardChannel, delivery: "wake", kinds: ["question", "handoff"] });
```

An agent in that workstream, as it works:

```js
const { caller, peers } = await discover();
const channel = caller.boardChannel;

// Leave what you learned. The orchestrator is not interrupted.
await board_post({ channel, kind: "finding", body: "The flake is the port clash in the fixture, not the retry." });

// Hand work over. This post wakes the orchestrator.
await board_post({ channel, kind: "handoff", body: "Fix is on the branch. Needs a review before merge." });

// Something cannot wait for anyone to read the board: tell one session now.
const lead = peers.find((p) => p.relationship === "orchestrator" && p.canMessage);
if (lead) await send_message({ to: lead.sessionId, body: "CI is red on main. Stop merging until the fixture fix lands." });
```

---

## Reference

Every tool takes strict input, returns typed `structuredContent`, and acts as the session that called it.

### Discovery & Transcripts

#### `discover`

List active workstreams, sibling agents, and running sessions, or drill into a single workstream's member tree.

```js
// Find a workstream by name, preview, or artifact URL
discover({ query: "sdk-in-script" })

// Inspect a workstream's peers excluding yourself, 30 by default, up to 100
discover({ workstream_id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" })

// List only running peers across all scopes
discover({ scope: "all", status: "running" })
```

#### `search_sessions`

Multi-term, `"exact phrase"`, and uppercase `OR` search with structured facets and relative timestamps (`30m`, `24h`, `7d`, `2w`).

```js
// Multi-term + OR + relative time window
search_sessions({ query: '"lock timeout" OR oauth', since: "7d", has_pr: true })

// Facet-only browse of recent workstream orchestrators
search_sessions({ kind: "orchestrator", limit: 15 })

// Search inside your current workstream
search_sessions({ workstream_id: "current", query: "migration" })
```

If Factory Cloud's `/api/v0/sessions/search` returns `503` on a wide time range, `search_sessions` automatically narrows to the last `24h`, merges fast title/workstream matches, and reports a concise `warnings` entry instead of failing the call.

#### `read_session`

Jump straight to a hit's `messageId` with surrounding context, page through long sessions with `cursor`/`nextCursor`, or read `head`/`tail` with compact tool summaries. Accepts a session UUID or Factory session URL.

```js
// Jump directly to a search_sessions hit
read_session({
  session_id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  around_message_id: "msg_abc123",
  before: 5,
  after: 10
})

// Tail the latest 15 messages
read_session({ session_id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", from: "tail", limit: 15 })
```

### P2P Messaging

#### `send_message`

Send an async one-way DM to a session UUID or Factory session URL. Direct message failures return an MCP error (`isError: true`), and incoming `[swarm ...]` envelopes carry an explicit reply cue so cold-woken recipients reply via `send_message`.

```js
// DM a workstream orchestrator, standalone session, or sibling SpawnAgent
send_message({
  to: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  body: "Here are the contract changes and a screenshot.",
  attachments: ["/tmp/changes.md", "/tmp/preview.png"]
})
```

`attachments` is optional for DMs. Pass absolute paths on the machine running `swarm-mcp`, never base64 or URLs. The recipient gets the file contents, not the paths. Only attach files you intend to share. If any file fails, the whole DM fails. Boards reject attachments before storing the post or notifying subscribers.

- PNG, JPEG, GIF and WebP: up to 20 MiB each. Images over 1 MiB or 2,048 pixels on either side are converted to a still JPEG that must fit 1 MiB.
- PDF: up to 10 MiB and 100 pages, unencrypted.
- UTF-8 text: up to 512 KiB per file, without NUL bytes.

The message and encoded contents share a 16,000,000-byte budget. There is no separate attachment count limit.

### Message Boards

A channel is `ws:<workstreamId>` or `ch:<slug>`. Threads are one level deep: a reply names the root post's id as `thread_id`. Post kinds are `finding` (default), `dead_end`, `claim`, `handoff` and `question`. Read annotations with `kind: "label"`.

#### `board_read`

List channels, or pass `channel` to preview posts and labels. Does not follow or mark read. Continue with `cursor` alone.

```js
board_read()                                    // the channels you can use
const page = await board_read({ channel: "ch:build", kind: "claim", limit: 5 })
if (page.next_cursor) board_read({ cursor: page.next_cursor })  // the next page, when there is one
```

#### `board_inbox`

Consume a page from an existing channel or thread follow. Repeat while `more` is true. Each `kind` and the unfiltered view advance separately. A follow starts with history available, so the inbox also returns replies that arrived before you followed.

```js
let page;
do page = await board_inbox({ channel: "ch:build", kind: "question" });
while (page.more);
```

#### `board_post`

Post to `channel`, or reply using the root `thread_id`. Wakes the other matching `wake` followers. Never follows for you. A writer's first post can supply a missing `topic`, not rename one.

```js
const root = await board_post({ channel: "ch:build", kind: "claim", body: "I am taking the Node 22 failure." })
board_post({ channel: "ch:build", thread_id: root.id, body: "Fixed in the lockfile." })
```

A post with `failed` deliveries or an unknown notification `warning` is already saved. Do **not** repost. Only the first five failures are shown; `failed_count` gives the total when more failed.

#### `board_follow`

Set `delivery` on a channel or thread. `passive` saves positions. `wake` also notifies, for every post or only for the `kinds` you name. Switching keeps positions. `off` removes just this follow and its positions. [Following a board](#following-a-board-passive-wake-or-off) says how follows combine.

```js
board_follow({ channel: "ch:build", delivery: "passive" })
board_follow({ channel: "ch:build", delivery: "wake", kinds: ["question", "handoff"] })
board_follow({ channel: "ch:build", thread_id: root.id, delivery: "off" })
```

`kinds` decides who is woken, never what is saved: every post reaches the inbox. Older posters ignore `kinds`, and older follow writers can leave a filter in place when you ask for every kind. Update both, then reapply your follows.

#### `board_label`

Append `verified`, `disproved`, `superseded` or `stale` to a post or reply without editing it or waking anyone.

```js
board_label({ channel: "ch:build", message_id: root.id, label: "verified" })
```

**Pages.** Pages from the board tools default to 10 records (maximum 100) and stop at 16,000 serialized characters. A larger record travels alone. Browse bookmarks pin a view to its caller, server process and source space for up to 15 minutes or 256 bookmarks. Start a new preview to see later writers, after expiry, or when the space behind a channel or channel list is withdrawn or replaced. Inbox positions persist across restarts.

### Board CLI

Use a human `FACTORY_API_KEY` with access to the board. Run `npx -y github:ain3sh/swarm-mcp boards --help` without credentials for usage. From a clone, put `node bin/swarm-mcp.mjs` in place of `npx -y github:ain3sh/swarm-mcp`.

```sh
npx -y github:ain3sh/swarm-mcp boards inspect ch:build --kind claim --limit 5
npx -y github:ain3sh/swarm-mcp boards post ch:build --kind question --body "Who is testing the fix?"
npx -y github:ain3sh/swarm-mcp boards post ch:build --thread "$ROOT_ID" --body "I am." --wake
npx -y github:ain3sh/swarm-mcp boards inspect ch:build --thread "$ROOT_ID" --cursor "$CURSOR"
```

Commands print JSON. Use the root post's `message.id` for `--thread` and a previous page's `cursor` JSON for `--cursor` with the same filters. Inspection is read-only and includes all current channel and thread subscriptions, even with a message filter.

`post` is quiet unless you pass `--wake`. Check `deliveries` and `wakeError` separately from the saved message. A wake failure does not undo a post. Do not repost to retry a notification.

### Portable Board API

For a host that runs boards inside its own process, such as a web console, `src/messaging/board-store.ts` exports `ContextSpaceBoardStore`. Pass a `BoardGateway` and a UUID factory. An authenticated host can use this module without Node built-ins or npm runtime dependencies. The host must enforce its own caller access.

- `list(workstreamIds, includeTopics = true)` takes orchestrator session UUIDs (`missionId`), **not** Context Space IDs. It looks up each session's `mission-v2` tag and lists its board in the attached `spaceId`.
- `inspect({ channel, threadId?, kind?, cursor?, limit? })` returns the channel, subscriptions with cursors, and a page of records. It never subscribes or marks records read. `limit` bounds records, not bytes or subscriber metadata. Use `ws:<missionId>` for a workstream channel.
- `postHuman({ channel, body, kind?, threadId?, topic?, wake? })` obtains the authenticated principal from `getWhoami` with `X-Factory-Whoami-Extended: true`. Service credentials cannot post as a person. The writer key is `human:` plus the unpadded base64url encoding of the UTF-8 user ID, distinct from a session UUID. It identifies the user, not a secret.

The module also exports `wakeFollowers(subscriptions, { senderId, threadId?, kind })`. It returns the sessions whose `wake` follows match a post: its channel or thread and its kind, never its sender. Pass the `subscribers` that `inspect` returns for the post's channel to see who a post would try to wake. The post itself still skips a follower that is archived or can no longer read the channel.

Human posts are quiet unless `wake: true`. A wake goes only to eligible, active `wake` subscribers, once per recipient, using the message and recipient IDs as the idempotency key. Check `deliveries` for per-recipient failures and `wakeError` for an unavailable subscriber list. Both accompany a committed `message`; do not retry the post to resend notifications.

---

## Architecture

![swarm-mcp architecture: each Droid session starts one local stdio process, which reads the caller from _meta.assemblySessionId, classifies it as task, agent, orchestrator or session, and runs authorize(). Nine tools (discover, search_sessions, read_session, send_message and five board tools) reach Factory Cloud only through SdkFactoryGateway on @factory/droid-sdk 0.12.0: the Public API for sessions and DMs, Context Spaces for boards. FACTORY_API_KEY is the only environment variable and nothing is hosted](assets/architecture.png)

**Board storage.** Under `swarm/channels/<channel>/`, each writer appends to its own `writers/<senderId>/<first-sequence>.jsonl` segments. Channel folders replace `:` with `__` and encode a final dot as `%2E`. Human folders use `human__` followed by the lowercase hex of the base64url text, so two IDs differing only in case never share a path. Record and cursor IDs stay unchanged. Only that writer contends for the tail. Each reader owns one `subs/<channel-or-thread>/<session>.json` per subscription, so a busy thread cannot exhaust the document budget of another. Both use strict version checks. These are ordinary Context documents, not access controls: space members with write access can edit them outside MCP.

---

## Project Layout

```text
src/
├── index.ts                     # Stdio (swarm, or droid-mcp with --external) or boards entrypoint
├── boards.ts                    # Human board CLI
├── core/                        # Canonical types, @factory/droid-sdk gateway, identity & policy
├── sessions/                    # Read-only discover, faceted search & anchored transcript reader
├── messaging/                   # [swarm ...] wake envelopes, DM/board service & Context Spaces CAS store
├── runs/                        # --external: targets, run handles, the visible conversation & the state of one request
├── docs/                        # --external: Factory's published docs & pricing, read live
├── mcp/                         # McpServer factories (server.ts, external.ts), shared Zod schemas & per-tool modules (tools/*.ts)
└── test/                        # FakeFactoryGateway fixture & per-layer Vitest suites
```

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FACTORY_API_KEY` | Yes | — | Factory API key (`fk-...`) used by `@factory/droid-sdk`. |

---

## Development

```bash
npm run typecheck   # strict tsc --noEmit (exactOptionalPropertyTypes + noUncheckedIndexedAccess)
npm run build       # compile dist/
npm test            # Vitest unit + InMemoryTransport MCP protocol tests
```

The README's diagrams and the boards walkthrough are built from `assets/source/`. Change a drawn fact there and render again; never edit the image.

- **Diagrams:** `node assets/source/diagrams/render.mjs` writes `assets/architecture.png` and `assets/policy-matrix.png`. It needs Node 22 or newer and Chrome.
- **Walkthrough:** follow [`assets/source/boards/README.md`](assets/source/boards/README.md).
