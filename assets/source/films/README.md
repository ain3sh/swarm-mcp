# swarm-mcp films

The source of the two walkthroughs the repository's README embeds:

| Film | What it shows | Scene |
|---|---|---|
| `swarm-boards` | Message boards: a `ws:` board, a `ch:` channel, follows, replies, labels and the CLI | `boards/` |
| `swarm-p2p` | P2P sessions: `discover` finds a session, `send_message` reaches it, and who can reach whom | `p2p/` |

Each film is one React scene, played on a virtual clock and captured one frame at a time, so the result does not depend on how fast the machine that records it is.

## Film one

```sh
npm install
npm run kit
npm run film boards
npm run film p2p
```

This needs Node 20.19 or newer, `git`, `ffmpeg` on `PATH`, and Chrome. When Chrome is not installed system-wide, point `CHROME_PATH` at its binary.

`npm run kit` clones [Stageshow](https://github.com/benjitaylor/skills) into `skills/` at the commit the films were made with. The scenes are built from its kit and filmed with its scripts. It is not on npm, so it is fetched once and kept out of the repository.

`npm run film <film>` writes the two files the README embeds into `assets/`, two folders up, and two review sheets into `.review/<film>/` here. Send the films elsewhere with `npm run film <film> -- --out <dir>`.

| File | What it is |
|---|---|
| `assets/swarm-<film>.mp4` | H.264, 1800x1012, 30 fps, one loop |
| `assets/swarm-<film>.gif` | 900x506, 25 fps, held under 1.6 MiB (the run fails if it is over) |
| `.review/<film>/poster.png` | The frame that tells the story alone, 1800x1012 |
| `.review/<film>/contact-sheet.png` | One frame every half second, timestamped |

The run also prints each beat's start time and whether the loop closes. The frame after the last one has to match the first one byte for byte, and the run fails if it does not.

`npm run dev` serves the scenes live at the address Vite prints. That page lists the films, and `?film=<film>` plays one.

## Change what a film says

Every word a film shows is in its `story.ts`, apart from the three header chips, which both films take from `shared/facts.ts`. Change a word there and film again. Each film has a `story.test.ts` beside it that the repository's `npm test` runs. Both fail when the `9 tools` chip is not the number of tools the server lists.

### boards

`boards/story.ts` holds the workstream and channel names, the posts, the labels, the tool calls, the CLI commands and the captions.

Kinds, labels, delivery modes, tool names and CLI flags are swarm-mcp's own vocabulary. `boards/story.test.ts` fails when a tool, kind, label or delivery mode drawn in the film is not one the server has. The CLI commands are not covered: check them against `swarm-mcp boards --help`. The film writes a workstream's board as `ws:` plus its name so it can be read; a real one is `ws:<workstreamId>`.

| File | What it holds |
|---|---|
| `boards/index.tsx` | The scene's state and its script, one block per beat |
| `boards/Map.tsx` | The left side: the channel rail, the two workstreams, the sessions and everything that travels between them |
| `boards/Board.tsx` | The right side: what each board holds, and the terminal |
| `boards/boards.css` | What only this film draws: rails, beads, pulses, follows, posts |

If you change a wait in the script, change that beat's entry in `BEAT_MS` to match, so its meter segment fills in step with it.

### p2p

`p2p/story.ts` holds the cast (each session's UUID, title, kind and status), the six calls the film makes in the order it makes them, each with its caller, its arguments and the server's answer, the text the recipient of the first DM reads, the one environment variable the server reads, and the captions.

`p2p/story.test.ts` puts that cast into a fake Factory, makes every call against the real server as its caller, and fails when an answer is not the one in the story:

- the peers each `discover` lists, in order, with their title, kind, status, relationship and `canMessage`
- every field `send_message` returns, and no others
- the whole text of both refusals
- which sessions the two DMs reached, and that the refused ones reached nobody
- the text the first recipient reads, header and body
- that `FACTORY_API_KEY` is the setting the server reads, and that it refuses to start without it

It does not cover the captions or where the map puts each session, and it checks each `discover` answer only for the peers and fields the film draws: the server returns more of both. The session UUIDs are made up, and so are the two message ids: the test's fake Factory issues the ids in the story, where a real one issues its own.

The scene draws the server's words only from those constants: a session ID is always whole, a result shows exactly the fields the story holds, and the refusals are broken into lines at spaces only. The map places a call by the session IDs in it: its line runs from the caller to the session the call names, and what a `discover` said about a peer shows only while its caller is the one calling. A call between two sessions the map has no line for fails the typecheck, which `npm run film` and `npm run gate` run first.

| File | What it holds |
|---|---|
| `p2p/index.tsx` | The scene's state and its script, one block per beat |
| `p2p/Map.tsx` | The left side: the plain session, the two workstreams with their walls and ports, and the looks and DMs that travel between sessions |
| `p2p/Calls.tsx` | The right side: one card per call, with its arguments and the server's answer, and the recipient's terminal |
| `p2p/p2p.css` | What only this film draws: lines, the answer's placeholder, the refusal marks |

Each meter segment's length is computed from the waits the script uses, so a changed wait keeps the meter in step.

### What both films share

| File | What it holds |
|---|---|
| `shared/Film.tsx` | The stage, the panel, the header with its chips, the caption and the loop meter |
| `shared/Map.tsx` | The map's parts: workstream walls, a session's dot and label, the spark that travels, the ring where it lands |
| `shared/Pane.tsx` | The pane with its tabs, its feeds, and the terminal window |
| `shared/film.css` | The palette, the type and the styling of all of the above |
| `shared/facts.ts` | The header chips |

A new film is a folder with an `index.tsx` that exports its scene. `npm run film <folder>` films it, and `?film=<folder>` plays it.

## Check it

```sh
npm run gate boards
npm run gate p2p
npm run typecheck
```

`npm run gate <film>` runs Stageshow's rehearsal gate on the live scene twice, once for thirty seconds, which crosses the loop's seam, and once at every state the script marks, and writes `rehearsal-film.png` and `rehearsal-states.png` into `.review/<film>/`. Each pass ends with `rehearsal passed` or `rehearsal failed`. Exit code 1 means a pass failed or could not film at all. Exit code 2 means both passed but the browser dropped animation frames while it was being filmed, which leaves the motion checks incomplete; a software-rendered headless Chrome drops some at every screenshot.

## What it runs on

- `skills/stageshow/` is Stageshow (MIT), cloned by `npm run kit` at commit `802057409787133703c56001080169e347305572` and ignored by git. The scenes import its `kit/`; `scripts/render.mjs` and `scripts/record.mjs`, which belong to these films, call its `scripts/film.mjs` and `scripts/browser.mjs`.
- `../fonts/` holds Geist and Geist Mono under the SIL Open Font License (`../fonts/OFL.txt`). The diagrams use the same files.
