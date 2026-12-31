# Droid for other agents: `--external`

Agents outside Factory (Claude Code, Cursor, opencode, Pi) cannot spawn a Droid session natively. Started with `--external`, [`swarm-mcp`](README.md) is a different server for them, `droid-mcp`: hand a request to Droid on a Factory computer, keep working, and come back for the answer. It serves none of the swarm tools, and without the flag nothing changes.

## Setup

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

## Tools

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

## Limits

No call waits for the job. One launch per call. Do not repeat an uncertain launch: nothing is retried for you, and two calls start two runs. Until Factory accepts a run, its `runId` exists only in the process that issued it, and is lost if that process restarts while a computer is still booting; `find_sessions` with a phrase from the prompt may find the session, and can miss. From acceptance on, `get_run` returns a `runId` any client can use, and `read_session` returns the newest one as `latestRunId`.

`get_run` says `complete` only when the session is idle and its newest reply to that request reads as an answer. Factory's API has no end-of-turn field, so when its data cannot settle that (a later request followed, the reply is a tool call, the session could not be read) the state is `unknown`, with the latest visible text and the session link. One case it cannot tell apart: Factory's API returns a progress note of a model without phase labels as plain text, so a turn that ends on such a note reads `complete`.
