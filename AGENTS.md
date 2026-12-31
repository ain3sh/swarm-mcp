# Working in swarm-mcp

Keep the strict one-way dependency DAG across `src/` (`core/` ← `sessions/`, `messaging/` & `docs/` ← `runs/` ← `mcp/` ← `index.ts`):

- `src/core/`: shared vocabulary and trust rules (imports nothing above it).
  - `types.ts`: canonical `SessionIdentity`, board channel IDs (`ws:<workstreamId>`, `ch:<slug>`), URL/UUID normalization, ISO timestamp formatting, board/subscription records, and env config.
  - `gateway.ts`: sole boundary to `@factory/droid-sdk` (`/api/v0/` and Context Spaces). Keep SDK calls behind `FactoryGateway` so every service stays testable without network I/O. What only the `--external` server needs sits on `RunGateway`, a second interface the same adapter implements, so a host that implements `FactoryGateway` owes none of it.
  - `identity.ts` and `policy.ts`: session classification (`task`, `agent`, `orchestrator`, `session`) and pure messaging authorization (`authorize`): no messaging for `task`, intra-workstream only for `agent`, and orchestrator/`session` parity (workstream orchestrators + regular sessions, never foreign `agent`s or `task`s). Discovery is unrestricted.
- `src/sessions/`: read-only swarm & transcript intelligence.
  - `discover.ts`: role-scoped live peer roster & workstream tree.
  - `search.ts`: multi-term/`"phrase"`/`OR` query planner, 503 resilience, and faceted ranking with `canMessage`.
  - `transcript.ts`: anchored `read_session`, dynamic page-order detection, cursor paging, and transcript formatting. `collectPages` is the one page walker; both servers read messages through it.
- `src/messaging/`: active coordination.
  - `envelope.ts`: self-contained `[swarm ...]` wake envelopes, sender attribution, and `DeliverySink`.
  - `service.ts`: unified DM + board messaging orchestration (failed 1:1 DMs throw loudly).
  - `board-store.ts`: per-writer Context Spaces logs, subscriber state, replay, and wake resolution.
- `src/runs/` and `src/docs/`: what the `--external` server (`droid-mcp`) adds for agents outside Factory. Its user docs are `EXTERNAL.md`; the README only points there.
  - `runs/targets.ts`: environments and computers a run can start on.
  - `runs/conversation.ts`: which rows a person sees, which of them start a turn, and how a turn's newest assistant row says the turn ended.
  - `runs/runs.ts`: the launch a process has sent, the `runId` grammar, one request's state and one page of a session, each computed from Factory on every call.
  - `docs/published.ts`: the only reader of Factory's published docs and pricing; nothing is bundled or cached, and it reads Factory's two hosts only.
- `src/mcp/`: MCP protocol surface (`server.ts` for the swarm tools, `external.ts` for `--external`, `schemas.ts`, and one file per tool group in `tools/`). The two servers register separate tools, even where a name repeats (`read_session`); a change to one must leave the other's `tools/list` as it was. Keep each tool's registration, Zod schema, annotations, and agent-facing description together in `src/mcp/tools/`.
- `src/index.ts`: runs the swarm server over stdio by default, and the external server with `--external`. `src/boards.ts` handles the `boards` command using the same schemas and store.
- `src/test/`: shared `FakeFactoryGateway` fixture and per-layer Vitest suites (excluded from `dist/` via `tsconfig.json`).
- `assets/source/`: what the README's diagrams (`diagrams/`) and walkthrough films (`films/`, one scene folder each: `boards/` and `p2p/`) are rendered from. Change a drawn fact there and render again; never edit the image. A film's words live in its `story.ts`, and its `story.test.ts` runs under `npm test`.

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
