# Working in swarm-mcp

Keep each layer cleanly separated:

- `src/types.ts`: canonical vocabulary for `SessionIdentity`, channel IDs (`dm:<a>:<b>`, `ws:<workstreamId>`, `ch:<slug>`), board/subscription records, and env config.
- `src/factory-client.ts`: sole boundary to `@factory/droid-sdk` (`/api/v0/` and Context Spaces). Keep SDK calls behind `FactoryGateway` so every service stays testable without network I/O.
- `src/identity.ts` and `src/policy.ts`: session classification (`task`, `agent`, `orchestrator`, `session`) and pure messaging authorization (`authorize`): no messaging for `task`, intra-workstream only for `agent`, and orchestrator/`session` parity (workstream orchestrators + regular sessions, never foreign `agent`s or `task`s). Discovery is unrestricted.
- `src/board.ts`, `src/delivery.ts`, `src/messaging.ts`: zero-hosting Context Spaces CAS board store, `[swarm ...]` envelope + `drivenDirectly` human-steering guard, and unified DM/board messaging.
- `src/discovery.ts` and `src/search.ts`: role-scoped peer `discover`, multi-term/`"phrase"`/`OR` `search_sessions` with structured facets, and anchored `read_session`.
- `src/server.ts` and `src/index.ts`: MCP tool registration (`_meta.assemblySessionId` caller extraction, `readOnlyHint` annotations) wired to stdio.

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
