# Working in swarm-mcp

Keep the strict one-way dependency DAG across `src/` (`core/` ← `sessions/` & `messaging/` ← `mcp/` ← `index.ts`):

- `src/core/`: shared vocabulary and trust rules (imports nothing above it).
  - `types.ts`: canonical `SessionIdentity`, board channel IDs (`ws:<workstreamId>`, `ch:<slug>`), URL/UUID normalization, ISO timestamp formatting, board/subscription records, and env config.
  - `gateway.ts`: sole boundary to `@factory/droid-sdk` (`/api/v0/` and Context Spaces). Keep SDK calls behind `FactoryGateway` so every service stays testable without network I/O.
  - `identity.ts` and `policy.ts`: session classification (`task`, `agent`, `orchestrator`, `session`) and pure messaging authorization (`authorize`): no messaging for `task`, intra-workstream only for `agent`, and orchestrator/`session` parity (workstream orchestrators + regular sessions, never foreign `agent`s or `task`s). Discovery is unrestricted. A session whose metadata Factory withholds (`getSession` 403) resolves with `verified: false` and is never pre-refused: Factory's answer to the post decides, and `messageReach` reports it as `canMessage: "unverified"`.
- `src/sessions/`: read-only swarm & transcript intelligence.
  - `discover.ts`: role-scoped live peer roster & workstream tree.
  - `search.ts`: multi-term/`"phrase"`/`OR` query planner, 503 resilience, and faceted ranking with `canMessage`.
  - `transcript.ts`: anchored `read_session`, dynamic page-order detection, cursor paging, and transcript formatting.
- `src/messaging/`: active coordination.
  - `envelope.ts`: self-contained `[swarm ...]` wake envelopes, sender attribution, and `DeliverySink`.
  - `service.ts`: unified DM + board messaging orchestration (failed 1:1 DMs throw loudly).
  - `board-store.ts`: zero-hosting Context Spaces CAS `BoardStore`, `MemoryBoardStore`, and subscriber resolution.
- `src/mcp/`: MCP protocol surface (`server.ts`, `schemas.ts`, and one file per tool group in `tools/`). Keep each tool's registration, Zod schema, annotations, and agent-facing description together in `src/mcp/tools/`.
- `src/index.ts`: stdio entrypoint wiring `loadConfigFromEnv` to `createSwarmMcpServer`.
- `src/test/`: shared `FakeFactoryGateway` fixture and per-layer Vitest suites (excluded from `dist/` via `tsconfig.json`).

Run `npm run typecheck`, `npm run build`, and `npm test` before shipping code.
Keep `FACTORY_API_KEY`, local MCP configs, and `.agents/` ledgers out of the repository.

## Pushing

`origin` is the public personal HTTPS repository `ain3sh/swarm-mcp` (with
`factory-ain3sh` added as a `write` collaborator, mirroring `ain3sh/.agents`).
When a push is authorized, keep the HTTPS remote and the configured Git commit
identity unchanged. To push or manage repo settings as `ain3sh`, switch GitHub
CLI in a subshell and restore `factory-ain3sh` even if the command fails:

```sh
(
  gh auth switch --hostname github.com --user ain3sh || exit 1
  trap 'gh auth switch --hostname github.com --user factory-ain3sh' EXIT
  git push origin main
)
```
