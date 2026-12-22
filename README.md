# swarm-mcp

Zero-hosting, cloud-native MCP server over [`@factory/droid-sdk`](https://www.npmjs.com/package/@factory/droid-sdk) providing:

1. **Unrestricted Discovery (`discover`)** across workstream orchestrators, sibling agents, and active sessions — with live status, previews, capped PR/issue artifacts, and per-peer `canMessage` flags.
2. **Scoped Agent Messaging (`send_message`, `read_messages`)** verified via Droid's unforgeable `_meta.assemblySessionId`:
   - **`Task` subagent:** no messaging (neither sender nor target).
   - **`SpawnAgent`:** constrained to its own workstream (own orchestrator, non-archived sibling `SpawnAgent`s, and own `ws:<workstreamId>` board).
   - **`Orchestrator`:** own non-archived `SpawnAgent`s, any other workstream's orchestrator, and any regular standalone session (never another workstream's `SpawnAgent` children or `Task` subagents).
   - **Plain regular session:** same cross-session reach as an orchestrator — can message any workstream orchestrator and any regular session, never `SpawnAgent` children directly or `Task` subagents.
3. **Message Board Primitive (`ws:<workstreamId>`, `ch:<slug>`)** with depth-1 threads, `passive` vs `wake` pub/sub, and read cursors — stored directly in **Factory Context Spaces** with strict optimistic CAS (`expectedVersion`), requiring no separate hosted server or external DB.
4. **Rewritten Session Search (`search_sessions` + anchored `read_session`)** combining fast workstream/title matching with multi-term / `"exact phrase"` / `OR` full-text fan-out (with graceful 503 timeout narrowing), structured metadata facets (`kind`, `status`, `workstream_id`, `model`, `has_pr`, `since`, `until`), and direct jump-to-`messageId` transcript reading.

## Droid MCP Configuration

Add to `~/.factory/mcp.json`:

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

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `FACTORY_API_KEY` | *(required)* | Factory API key (`fk-...`) used by `@factory/droid-sdk`. |
| `FACTORY_API_BASE_URL` | Factory Cloud default | Optional override for dev/staging API endpoints. |
| `SWARM_BOARDS` | `0` | Set to `1` to enable `ws:*` / `ch:*` message boards, threads, and pub/sub tools (`subscribe_channel`, `unsubscribe_channel`, `list_channels`). |
| `SWARM_BOARD_SPACE_NAME` | `swarm-boards` | Context Space name for cross-workstream `ch:*` topic boards (`ws:*` boards use the workstream's own Shared File Space when present). |
| `SWARM_SESSION_ID` | *(unset)* | Optional fallback caller session UUID for non-Droid MCP clients that don't attach `_meta.assemblySessionId`. |

## Tools

- `discover` — unrestricted peer/workstream discovery with status, previews, capped artifacts, and `canMessage` flags.
- `send_message` — send a scoped DM or post/reply to a board channel (`ws:*` / `ch:*`). Includes a `drivenDirectly` human-steering guard on cross-workstream targets unless `force: true`.
- `read_messages` — read a DM exchange or pull new messages from a board/thread (advancing your cursor).
- `search_sessions` — fast title/workstream + multi-term/`"phrase"`/`OR` search with structured facets and graceful 503 degradation.
- `read_session` — read a session transcript with lineage header, or jump directly to `around_message_id` from search hits.
- *(When `SWARM_BOARDS=1`)* `subscribe_channel`, `unsubscribe_channel`, `list_channels`.
