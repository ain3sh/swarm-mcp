# swarm-boards film

The source of `swarm-boards.mp4` and `swarm-boards.gif`, the walkthrough of swarm-mcp's message boards. It is one React scene, played on a virtual clock and captured one frame at a time, so every run produces the same frames.

## Film it

```sh
npm install
npm run kit
npm run film
```

This needs Node 20.19 or newer, `git`, `ffmpeg` on `PATH`, and Chrome. When Chrome is not installed system-wide, point `CHROME_PATH` at its binary.

`npm run kit` clones [Stageshow](https://github.com/benjitaylor/skills) into `skills/` at the commit this film was made with. The scene is built from its kit and filmed with its scripts. It is not on npm, so it is fetched once and kept out of the repository.

`npm run film` writes the two files the README embeds into `assets/`, two folders up, and two review sheets into `.review/` here. Send the films elsewhere with `npm run film -- --out <dir>`.

| File | What it is |
|---|---|
| `assets/swarm-boards.mp4` | H.264, 1800x1012, 30 fps, one loop |
| `assets/swarm-boards.gif` | 900x506, 25 fps, held under 1.6 MB (the run fails if it is over) |
| `.review/poster.png` | The frame that tells the story alone, 1800x1012 |
| `.review/contact-sheet.png` | One frame every half second, timestamped |

The run also prints each beat's start time and whether the loop closes: the frame after the last one has to match the first one byte for byte.

## Change what it says

Every word on screen is in `scene/story.ts`: the workstream and channel names, the posts, the labels, the tool calls, the CLI commands, the header chips and the captions. Change it there and film again.

Kinds, labels, delivery modes, tool names and CLI flags are swarm-mcp's own vocabulary. `scene/story.test.ts` fails when a tool, kind, label or delivery mode drawn here is not one the server has, or when the `9 tools` chip is not the number of tools it lists. The repository's `npm test` runs it. The CLI commands are not covered: check them against `swarm-mcp boards --help`. The film writes a workstream's board as `ws:` plus its name so it can be read; a real one is `ws:<workstreamId>`.

The rest of the scene:

| File | What it holds |
|---|---|
| `scene/index.tsx` | The stage, the script (one block per beat) and the caption and loop meter in the footer |
| `scene/Map.tsx` | The left side: the channel rail, the two workstreams, the sessions and everything that travels between them |
| `scene/Board.tsx` | The right side: the board pane with its two tabs, and the terminal |
| `scene/boards.css` | All of the scene's styling and motion |

If you change a wait in the script, change that beat's entry in `BEAT_MS` to match, so its meter segment fills in step with it.

`npm run dev` plays the scene live at the address Vite prints.

## Check it

```sh
npm run gate
npm run typecheck
```

`npm run gate` runs Stageshow's rehearsal gate on the live scene twice, once across two loops and once at every state the script marks, and writes `rehearsal-film.png` and `rehearsal-states.png` into `.review/`. Each pass ends with `rehearsal passed` or `rehearsal failed`. Exit code 1 means a pass failed. Exit code 2 means both passed but the browser dropped animation frames while it was being filmed, which leaves the motion checks incomplete; a software-rendered headless Chrome drops some at every screenshot.

## What it runs on

- `skills/stageshow/` is Stageshow (MIT), cloned by `npm run kit` at commit `802057409787133703c56001080169e347305572` and ignored by git. The scene imports its `kit/`; `scripts/render.mjs` and `scripts/record.mjs`, which belong to this film, call its `scripts/film.mjs` and `scripts/browser.mjs`.
- `../fonts/` holds Geist and Geist Mono under the SIL Open Font License (`../fonts/OFL.txt`). The diagrams use the same files.
