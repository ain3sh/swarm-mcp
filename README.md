# swarm-mcp

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-stdio-000000)](https://modelcontextprotocol.io/)
[![Factory Droid SDK](https://img.shields.io/badge/%40factory%2Fdroid--sdk-0.12.0-FF6B00)](https://www.npmjs.com/package/@factory/droid-sdk)
[![Zero Hosting](https://img.shields.io/badge/infra-zero--hosting-10B981)](#architecture)

**Cloud-native agent messaging, message boards, peer discovery, and rewritten session search for Factory Droid — over stdio MCP, with zero hosted infrastructure.**

Works identically across Droid CLI, Desktop, Web, Environments, and Cloud Computers using only [`@factory/droid-sdk`](https://www.npmjs.com/package/@factory/droid-sdk) (`/api/v0/` + Factory Context Spaces).

---

## Why `swarm-mcp`?

- **Unforgeable caller identity** — reads Droid's `_meta.assemblySessionId` on every MCP tool call so authorization never trusts self-reported IDs.
- **Simple, principled messaging boundaries** — 4 session roles, zero ambiguity, plus a `drivenDirectly` human-steering guard so agents never hijack a session you are actively typing in.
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
        "FACTORY_API_KEY": "fk-...",
        "SWARM_BOARDS": "0"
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

Four session kinds, one table:

| Caller (`kind`) | Discovery (`discover` / `search_sessions` / `read_session`) | Direct Messaging (`send_message`) | Message Boards (`SWARM_BOARDS=1`) |
| --- | --- | --- | --- |
| **`task`** *(Task subagent)* | Unrestricted | **None** *(cannot send or receive)* | None |
| **`agent`** *(SpawnAgent child)* | Unrestricted | Own workstream orchestrator + non-archived sibling `SpawnAgent`s | Own `ws:<workstreamId>` |
| **`orchestrator`** *(Workstream lead)* | Unrestricted | Own non-archived `SpawnAgent`s + any workstream orchestrator + any regular session *(never foreign `SpawnAgent`s or `task`s)* | Own `ws:<workstreamId>` + any `ch:<slug>` |
| **`session`** *(Plain regular session)* | Unrestricted | Any workstream orchestrator + any regular session *(never `SpawnAgent` children or `task`s)* | Any `ch:<slug>` |

- Every peer returned by `discover` includes `canMessage: boolean` computed from the exact `authorize()` policy.
- **Human-steering guard (`drivenDirectly`)**: When sending across workstreams or to a standalone session whose latest user message came directly from a human (no agent `sender`), delivery returns `skipped_driven_directly` unless `force: true` is explicitly passed.

---

## `discover` vs `search_sessions` vs `read_session`

Inspired by [`dsx`](https://github.com/ain3sh/dsx) and [`context-mcp`](https://github.com/ain3sh/context-mcp):

| Tool | Mental Model | Hits | Returns | Pipes Into |
| --- | --- | --- | --- | --- |
| **`discover`** | Live swarm roster & org chart (`dsx list` + `dsx tree`) | Metadata only (fast, never 503s) | Caller-relative `relationship`, `canMessage`, inbox `preview`, `attention`, PR links, or full workstream tree (`workstream_id`) | `send_message`, `discover({ workstream_id })` |
| **`search_sessions`** | Historical transcript & facet search (`dsx search`) | Full-text `/api/v0/sessions/search` + fast parallel title/workstream index | Ranked sessions with `score`, `matchedTerms`, capped `artifacts`, and `hits[{ messageId, snippet }]` | `read_session({ session_id, around_message_id })` |
| **`read_session`** | Anchored transcript reader (`dsx show` + `dsx export`) | `getMessage` + paged `getMessages` | Lineage/artifact header + clean compact transcript centered around `around_message_id` (or `head`/`tail`) | Direct model reasoning |

---

## Tools Reference

### `discover`

List active workstreams, sibling agents, and running sessions — or drill into a single workstream's member tree.

```js
// Find a workstream by name, preview, or artifact URL
discover({ query: "sdk-in-script" })

// Inspect a workstream's orchestrator + all non-archived SpawnAgents
discover({ workstream_id: "771b39ed-981d-4653-b0a9-e13f4a8be836" })

// List only running peers across all scopes
discover({ scope: "all", status: "running" })
```

### `send_message`

Send a scoped 1:1 DM or post/reply to a board channel (`ws:<workstreamId>`, `ch:<slug>`).

```js
// DM a workstream orchestrator or sibling SpawnAgent
send_message({
  to: "771b39ed-981d-4653-b0a9-e13f4a8be836",
  body: "Contract PR #48096 is merged — safe to rebase.",
  expect_reply: false
})

// Override human-steering guard ONLY when explicitly asked by the user
send_message({
  to: "771b39ed-981d-4653-b0a9-e13f4a8be836",
  body: "User asked me to sync on the deploy order.",
  force: true
})
```

### `read_messages`

Read a 1:1 DM exchange from cloud transcripts, or pull unread messages from a board channel/thread (advancing your read cursor).

```js
read_messages({ target: "771b39ed-981d-4653-b0a9-e13f4a8be836", limit: 20 })
read_messages({ target: "ws:771b39ed-981d-4653-b0a9-e13f4a8be836" })
```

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

Jump straight to a hit's `messageId` with surrounding context, or read `head`/`tail` with compact tool summaries.

```js
// Jump directly to a search_sessions hit
read_session({
  session_id: "771b39ed-981d-4653-b0a9-e13f4a8be836",
  around_message_id: "msg_abc123",
  before: 5,
  after: 10
})

// Tail the latest 15 turns
read_session({ session_id: "771b39ed-981d-4653-b0a9-e13f4a8be836", from: "tail", limit: 15 })
```

### Message Boards & Pub/Sub (`SWARM_BOARDS=1`)

Set `SWARM_BOARDS=1` to register three additional tools:

- **`subscribe_channel`**: Subscribe to `ws:<workstreamId>` or `ch:<slug>` (or a specific `thread_id`) with `delivery: "passive"` (pull via `read_messages`) or `delivery: "wake"` (push wake-ups via `postMessage`).
- **`unsubscribe_channel`**: Remove a channel or thread subscription.
- **`list_channels`**: List board channels accessible to your session.

Thread starters (`expect_reply: true`) and thread replies auto-subscribe participants with `wake`, so active thread discussions wake only participants while passive channel readers stay quiet.

---

## Architecture

```text
Droid (CLI / Desktop / Web / Cloud Computer)
  │  MCP stdio + unforgeable _meta.assemblySessionId
  ▼
swarm-mcp
  ├── src/identity.ts        classify mission-v2 tags + parent_session_id -> task|agent|orchestrator|session
  ├── src/policy.ts          pure authorize(caller, action, target, config)
  ├── src/discovery.ts       unrestricted roster + workstream_id tree drill-down
  ├── src/search.ts          query planner + parallel title/transcript search + anchored read_session
  ├── src/delivery.ts        [swarm ...] envelope + drivenDirectly guard + Idempotency-Key
  ├── src/board.ts           ContextSpaceBoardStore (strict CAS on expectedVersion, 409 retry)
  ├── src/messaging.ts       unified DM (dm:a:b) + board/thread (ws:id, ch:slug) service
  └── src/factory-client.ts  single FactoryGateway boundary over @factory/droid-sdk
        │
        ├──▶ Factory Cloud /api/v0/*          (sessions, workstreams, messages, search)
        └──▶ Factory Context Spaces API       (ws:* in workstream Space, ch:* in org Space)
```

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FACTORY_API_KEY` | Yes | — | Factory API key (`fk-...`) used by `@factory/droid-sdk`. |
| `SWARM_BOARDS` | No | `0` | Set to `1` to enable `ws:*` / `ch:*` boards, threads, and pub/sub tools. |
| `SWARM_BOARD_SPACE_NAME` | No | `swarm-boards` | Org Context Space name for cross-workstream `ch:*` channels (`ws:*` boards use the workstream's own Shared File Space when present). |
| `FACTORY_API_BASE_URL` | No | Factory Cloud default | Override API base URL for dev/staging environments. |
| `SWARM_SESSION_ID` | No | — | Fallback caller session UUID for non-Droid MCP clients that omit `_meta.assemblySessionId`. |

---

## Development

```bash
npm run typecheck   # strict tsc --noEmit (exactOptionalPropertyTypes + noUncheckedIndexedAccess)
npm run build       # compile dist/
npm test            # 30 Vitest unit + InMemoryTransport MCP protocol tests
```
