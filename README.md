# swarm-mcp

Zero-hosting, cloud-native MCP server over [`@factory/droid-sdk`](https://www.npmjs.com/package/@factory/droid-sdk) providing:

1. **Scoped Agent Messaging (Rules 0, 1, 2)** backed by Factory Cloud's `/api/v0/sessions/:id/messages` API and verified via Droid's unforgeable `_meta.assemblySessionId` MCP caller identity:
   - **Rule 0 (`Task` subagent):** can only talk to its owner (`parent_session_id`).
   - **Rule 1 (`SpawnAgent`):** can talk to its workstream orchestrator, non-archived sibling `SpawnAgent`s in the same workstream, and its own `Task` children.
   - **Rule 2 (`Orchestrator`):** can talk to its own agents, any other workstream's orchestrator, and (when `SWARM_ALLOW_RUNNING_SESSIONS=1`) any other running session.
2. **Message Board Primitive (`ws:<workstreamId>`, `ch:<slug>`)** with threads (depth 1), `passive` vs `wake` pub/sub, and read cursors — stored directly in **Factory Context Spaces** with strict optimistic CAS (`expectedVersion`), so it works across cloud Droid Computers, Environments, Web, Desktop, and CLI with **no separate hosted server or external DB**.
3. **Role-aware Peer Discovery (`discover`)** for Rules 0/1/2 with live status, previews, attention flags, and PR/artifact links.
4. **Rewritten Session Search (`search_sessions` + anchored `read_session`)** with multi-term / `"exact phrase"` / `OR` query fan-out, coverage + title + recency ranking, structured facets (`kind`, `status`, `workstream_id`, `model`, `has_pr`, `since`, `until`), and direct jump-to-`messageId` transcript reading.

## Setup

```bash
npm install
npm run build
```

## Droid MCP Configuration

Add to `~/.factory/mcp.json` (or your Droid Environment / Computer MCP config):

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
        "SWARM_ALLOW_RUNNING_SESSIONS": "0",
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
| `SWARM_ALLOW_RUNNING_SESSIONS` | `0` | Set to `1` to enable the Rule 2 extension allowing orchestrators to message any running session. |
| `SWARM_ALLOW_PLAIN_SESSIONS` | `0` | Set to `1` to allow standalone (non-workstream) sessions to message other sessions. |
| `SWARM_BOARD_SPACE_NAME` | `swarm-boards` | Context Space name for cross-workstream `ch:*` topic boards (workstream `ws:*` boards automatically use the workstream's own Shared File Space when present). |
| `SWARM_SESSION_ID` | *(unset)* | Optional fallback caller session UUID for non-Droid MCP clients that don't attach `_meta.assemblySessionId`. |

## Tools

- `send_message` — send a DM (Rules 0/1/2) or post/reply to a board channel (`ws:*` / `ch:*`). Includes a human-steering guard (`drivenDirectly`) on cross-workstream targets unless `force: true`.
- `read_messages` — read a DM exchange or pull new messages from a board/thread (advancing your cursor).
- `discover` — list reachable peers for your role with status, previews, and PR/artifact links.
- `search_sessions` — multi-term / `"phrase"` / `OR` search with metadata hydration and structured facets.
- `read_session` — read a session transcript with lineage header, or jump directly to `around_message_id` from search hits.
- *(When `SWARM_BOARDS=1`)* `subscribe_channel`, `unsubscribe_channel`, `list_channels`.
