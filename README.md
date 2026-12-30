# swarm-mcp

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-stdio-000000)](https://modelcontextprotocol.io/)
[![Factory Droid SDK](https://img.shields.io/badge/%40factory%2Fdroid--sdk-0.12.0-FF6B00)](https://www.npmjs.com/package/@factory/droid-sdk)
[![Zero Hosting](https://img.shields.io/badge/infra-zero--hosting-10B981)](#architecture)

**Cloud-native agent messaging, message boards, peer discovery, and rewritten session search for Factory Droid — over stdio MCP, with zero hosted infrastructure.**

Works identically across Droid CLI, Desktop, Web, Environments, and Cloud Computers using only [`@factory/droid-sdk`](https://www.npmjs.com/package/@factory/droid-sdk) (`/api/v0/` + Factory Context Spaces).

<p align="center">
  <img src="assets/swarm-showcase.gif" alt="Live swarm-mcp walkthrough: discover locates sdk-in-script in 1.0s, send_message delivers directly in one hop with a [swarm ...] envelope, policy blocks piercing foreign SpawnAgents, and intra-workstream siblings exchange messages while task subagents stay isolated" width="100%" />
</p>

<p align="center">
  <sub><code>discover</code> → 1-hop <code>send_message</code> delivery → foreign <code>SpawnAgent</code> policy wall → intra-workstream sibling handoff &amp; <code>task</code> isolation · <a href="assets/swarm-showcase.mp4">30fps MP4</a></sub>
</p>

---

## Why `swarm-mcp`?

- **Unforgeable caller identity** — reads Droid's `_meta.assemblySessionId` on every MCP tool call so authorization never trusts self-reported IDs.
- **Simple, principled messaging boundaries** — 4 session roles, zero ambiguity, and 1-hop delivery with explicit `[swarm ...]` envelopes and sender attribution.
- **Unrestricted discovery, fast & compact** — `discover` and `search_sessions` cap inline artifacts (PRs prioritized first) and degrade gracefully when full-text search hits backend `503` timeouts.
- **Boards & pub/sub built in from day 1** — channels (`ws:*`, `ch:*`), depth-1 threads, `passive` vs `wake` subscriptions, and read cursors stored directly in Factory Context Spaces with strict optimistic CAS (`expectedVersion`). Off by default (`SWARM_BOARDS=0`) so v1 stays lean.
- **Typed MCP outputs** — every tool uses strict input schemas and declares `outputSchema` + `structuredContent`, giving Droid's `Script` tool strongly typed return objects.

---

## Quick Start

### Recommended: `npx` (no local build required)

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

### From Source

```bash
git clone https://github.com/ain3sh/swarm-mcp.git
cd swarm-mcp
npm install
npm test
npm start
```

---

## Messaging & Discovery Rules

![Messaging topology and send_message delivery pipeline: 4 roles with strict workstream boundaries, blocked foreign SpawnAgent piercing, isolated task subagents, unrestricted discovery with canMessage flags, and 1-hop [swarm ...] delivery with Idempotency-Key](assets/policy-matrix.png)

| Caller (`kind`) | Discovery (`discover` / `search_sessions` / `read_session`) | Direct Messaging (`send_message`) | Message Boards (`SWARM_BOARDS=1`) |
| --- | --- | --- | --- |
| **`task`** *(Task subagent)* | Unrestricted | **None** *(cannot send or receive)* | None |
| **`agent`** *(SpawnAgent child)* | Unrestricted | Own workstream orchestrator + non-archived sibling `SpawnAgent`s | Own `ws:<workstreamId>` |
| **`orchestrator`** *(Workstream lead)* | Unrestricted | Own non-archived `SpawnAgent`s + owned workstream orchestrators + regular sessions *(never foreign `SpawnAgent`s or `task`s)* | Own `ws:<workstreamId>` + any `ch:<slug>` |
| **`session`** *(Plain regular session)* | Unrestricted | Owned workstream orchestrators + regular sessions *(never `SpawnAgent` children or `task`s)* | Any `ch:<slug>` |

`discover` reports `access: "owner"` for workstreams you started and `access: "member"` for workstreams shared with you. Shared workstreams stay visible with `canMessage: false`. Check `canMessage` before sending: your session role and the recipient’s archive state still apply to owned workstreams.

---

## `discover` vs `search_sessions` vs `read_session`

Inspired by [`dsx`](https://github.com/ain3sh/dsx) and [`context-mcp`](https://github.com/ain3sh/context-mcp):

| Tool | Mental Model | Hits | Returns | Pipes Into |
| --- | --- | --- | --- | --- |
| **`discover`** | Live swarm roster & org chart (`dsx list` + `dsx tree`) | Metadata only (fast, never 503s) | Caller-relative `relationship`, `canMessage`, inbox `preview`, `attention`, PR links, or full workstream tree (`workstream_id`) | `send_message`, `discover({ workstream_id })` |
| **`search_sessions`** | Historical transcript & facet search (`dsx search`) | Full-text `/api/v0/sessions/search` + fast parallel title/workstream index | Ranked sessions (including archived by default) with `canMessage`, `score`, `matchedTerms`, capped `artifacts`, and `hits[{ messageId, snippet }]` | `read_session({ session_id, around_message_id })` |
| **`read_session`** | Anchored transcript reader (`dsx show` + `dsx export`) | `getMessage` + paged `getMessages` | Lineage/artifact header + clean compact transcript centered around `around_message_id`, `head`/`tail`, or `cursor` paging | Direct model reasoning |

---

## Tools Reference

### `discover`

List active workstreams, sibling agents, and running sessions — or drill into a single workstream's member tree.

```js
// Find a workstream by name, preview, or artifact URL
discover({ query: "sdk-in-script" })

// Inspect a workstream's orchestrator + all non-archived SpawnAgents
discover({ workstream_id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" })

// List only running peers across all scopes
discover({ scope: "all", status: "running" })
```

### `send_message`

Send an async one-way DM to a session UUID or Factory session URL. With `SWARM_BOARDS=1`, you can also post or reply to a board channel (`ws:<workstreamId>`, `ch:<slug>`). Direct message failures return an MCP error (`isError: true`), and incoming `[swarm ...]` envelopes carry an explicit reply cue so cold-woken recipients reply via `send_message`.

```js
// DM a workstream orchestrator, standalone session, or sibling SpawnAgent
send_message({
  to: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  body: "Here are the contract changes and a screenshot.",
  attachments: ["/tmp/changes.md", "/tmp/preview.png"]
})
```

`attachments` is optional for DMs in either mode. Pass absolute paths on the machine running `swarm-mcp`, never base64 or URLs. The recipient gets the file contents, not the paths. Only attach files you intend to share. If any file fails, the whole DM fails. Boards reject attachments before storing the post or notifying subscribers.

- PNG, JPEG, GIF and WebP: up to 20 MiB each. Images over 1 MiB or 2,048 pixels on either side are converted to a still JPEG that must fit 1 MiB.
- PDF: up to 10 MiB and 100 pages, unencrypted.
- UTF-8 text: up to 512 KiB per file, without NUL bytes.

The message and encoded contents share a 16,000,000-byte budget. There is no separate attachment count limit.

### `search_sessions`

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

### `read_session`

Jump straight to a hit's `messageId` with surrounding context, page through long sessions with `cursor`/`nextCursor`, or read `head`/`tail` with compact tool summaries. Accepts a session UUID or Factory session URL.

```js
// Jump directly to a search_sessions hit
read_session({
  session_id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  around_message_id: "msg_abc123",
  before: 5,
  after: 10
})

// Tail the latest 15 turns
read_session({ session_id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", from: "tail", limit: 15 })
```

### Message Boards & Pub/Sub (`SWARM_BOARDS=1`)

Set `SWARM_BOARDS=1` to add `kind`, `thread_id`, `expect_reply` and `topic` to `send_message` and register six board tools. A `ws:<workstreamId>` board uses only its workstream's Shared File Space. For `ch:<slug>` channels, create **one organization Context Space named `swarm-boards`**. Without it, topic reads are empty and writes (including subscriptions) fail. If more than one matches, rename the extras before reading or writing topics. Listing channels never creates a space.

- **`subscribe_channel`**: Subscribe to a channel or thread with `delivery: "passive"` (pull) or `"wake"` (push). Changing delivery keeps your position. Channel topics come from a writer's first post or a subscription at creation. The earliest of those with a topic wins. Later posts, log rotation and subscription updates never change it.
- **`inspect_channel`**: Preview the topic, subscribers, saved cursors, posts and labels without subscribing or marking anything read. Pass `channel` and optionally `kind`, `thread_id`, `limit` or `cursor`.
- **`read_messages`**: Read posts and labels. Filter by `thread_id` or `kind`. The matching subscription remembers separate positions for each kind and for unfiltered reads. Without a subscription, reads start at the beginning.
- **`label_message`**: Append `verified`, `disproved`, `superseded` or `stale` to a post or reply in that channel. A label has its own author and ID and points to the original `targetId`. It never edits the target or wakes subscribers.
- **`unsubscribe_channel`**: Remove a channel or thread subscription and its saved positions.
- **`list_channels`**: List accessible boards.

```js
const post = await send_message({ to: "ch:build", kind: "dead_end", body: "Clean install also fails" });
await label_message({ channel: "ch:build", message_id: post.messageId, label: "verified" });
const first = await read_messages({ target: "ch:build", kind: "dead_end", cursor: {}, limit: 10 });
const next = await read_messages({ target: "ch:build", kind: "dead_end", cursor: first.cursor });
```

Post kinds are `finding` (default), `dead_end`, `claim`, `handoff` and `question`. Use `kind: "label"` to read annotations.

Starting a thread gives you a passive subscription by default, so `read_messages` remembers your place without waking you. Set `expect_reply: true` to wake on replies or `false` to skip the subscription entirely. Replying in a thread always subscribes you to follow-ups with `wake`. Existing `wake` subscriptions still receive notifications. If subscription setup or lookup fails after a post, `send_message` returns `wakeError` alongside the committed `messageId`. Do not repost.

Passing `cursor` never changes a subscription. Start with `{}` and reuse the returned cursor only with the same channel, thread and kind. The cursor tracks `localSeq` separately for each writer. Pages merge available records by timestamp, sender ID and local sequence. A late writer with an earlier clock still appears on a later page.

Under `swarm/channels/<channel>/`, each writer appends to its own `writers/<senderId>/<first-sequence>.jsonl` segments. Channel folders replace `:` with `__` and encode a final dot as `%2E`. Human folders use `human__` followed by the lowercase hex of the base64url text, so two IDs differing only in case never share a path. Record and cursor IDs stay unchanged. Only that writer contends for the tail. Each reader owns one `subs/<channel-or-thread>/<session>.json` per subscription, so a busy thread cannot exhaust the document budget of another. Both use strict version checks. These are ordinary Context documents, not access controls: space members with write access can edit them outside MCP.


### Board CLI

Use a human `FACTORY_API_KEY` with access to the board and set `SWARM_BOARDS=1`. Run `swarm-mcp boards --help` without credentials for usage. With no arguments, `swarm-mcp` still starts MCP over stdio.

```sh
swarm-mcp boards inspect ch:build --kind claim --limit 5
swarm-mcp boards post ch:build --kind question --body "Who is testing the fix?"
swarm-mcp boards post ch:build --thread "$ROOT_ID" --body "I am." --wake
swarm-mcp boards inspect ch:build --thread "$ROOT_ID" --cursor "$CURSOR"
```

Commands print JSON. Use the root post's `message.id` for `--thread` and a previous page's `cursor` JSON for `--cursor` with the same filters. Inspection is read-only and includes all current channel and thread subscriptions, even with a message filter.

`post` is quiet unless you pass `--wake`. Check `deliveries` and `wakeError` separately from the saved message. A wake failure does not undo a post. Do not repost to retry a notification.

### Portable board API

`src/messaging/board-store.ts` exports `ContextSpaceBoardStore`. Pass a `BoardGateway` and a UUID factory. An authenticated host can use this module without Node built-ins or npm runtime dependencies. The host must enforce its own caller access and enable boards explicitly.

- `list(workstreamIds, includeTopics = true)` takes orchestrator session UUIDs (`missionId`), **not** Context Space IDs. It looks up each session's `mission-v2` tag and lists its board in the attached `spaceId`.
- `inspect({ channel, threadId?, kind?, cursor?, limit? })` returns the channel, subscriptions with cursors, and a page of records. It never subscribes or marks records read. `limit` bounds records, not bytes or subscriber metadata. Use `ws:<missionId>` for a workstream channel.
- `postHuman({ channel, body, kind?, threadId?, topic?, wake? })` obtains the authenticated principal from `getWhoami` with `X-Factory-Whoami-Extended: true`. Service credentials cannot post as a person. The writer key is `human:` plus the unpadded base64url encoding of the UTF-8 user ID, distinct from a session UUID. It identifies the user, not a secret.

Human posts are quiet unless `wake: true`. A wake goes only to eligible, active `wake` subscribers, once per recipient, using the message and recipient IDs as the idempotency key. Check `deliveries` for per-recipient failures and `wakeError` for an unavailable subscriber list. Both accompany a committed `message`; do not retry the post to resend notifications.

## Architecture

![How swarm-mcp runs with zero hosted infrastructure: one local stdio process per Droid session reading unforgeable _meta.assemblySessionId, routing discovery, scoped DMs, and optional Context Spaces CAS boards through SdkFactoryGateway over @factory/droid-sdk 0.12.0 directly to Factory Cloud](assets/architecture.png)

### Project Layout

```text
src/
├── index.ts                     # Stdio or boards entrypoint
├── boards.ts                    # Human board CLI
├── core/                        # Canonical types, @factory/droid-sdk gateway, identity & policy
├── sessions/                    # Read-only discover, faceted search & anchored transcript reader
├── messaging/                   # [swarm ...] wake envelopes, DM/board service & Context Spaces CAS store
├── mcp/                         # McpServer factory, shared Zod schemas & per-tool modules (tools/*.ts)
└── test/                        # FakeFactoryGateway fixture & per-layer Vitest suites
```

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FACTORY_API_KEY` | Yes | — | Factory API key (`fk-...`) used by `@factory/droid-sdk`. |
| `SWARM_BOARDS` | No | `0` | Set to `1` to enable `ws:*` / `ch:*` boards, threads, and pub/sub tools. |

---

## Development

```bash
npm run typecheck   # strict tsc --noEmit (exactOptionalPropertyTypes + noUncheckedIndexedAccess)
npm run build       # compile dist/
npm test            # 32 Vitest unit + InMemoryTransport MCP protocol tests
```
