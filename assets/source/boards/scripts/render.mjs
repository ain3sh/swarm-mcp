#!/usr/bin/env node
// Film the scene, start to finish. Serves it with Vite, records one loop on
// the virtual clock, and writes the video and the GIF, plus a poster and a
// contact sheet for review. `--gate` runs Stageshow's rehearsal gate on the
// live scene instead: once over two loops and once over every marked state.
//
//   node scripts/render.mjs [--out <dir>] [--frames <dir>] [--gif-fps 25] [--gate]
//
//   --out      where the video and the GIF go (default: assets/, two folders up)
//   --frames   where the PNG frames go (default: .frames here; about 60 MB)
//   --gif-fps  frames per second in the GIF (a GIF frame lasts a whole number
//              of 10 ms steps, so 25 and 20 play at true speed; 30 would not)
//
// Needs ffmpeg on PATH and Chrome (set CHROME_PATH when it is not installed
// system-wide).

import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const out = resolve(opt('out', resolve(root, '..', '..')))
/** The poster, the contact sheet and the gate's sheets: for whoever checks the film, not for the README. */
const review = resolve(root, '.review')
const frames = resolve(opt('frames', resolve(root, '.frames')))
const gifFps = Number(opt('gif-fps', 25))
const NAME = 'swarm-boards'
const FPS = 30
/** The GIF's size. The video is twice this. */
const SIZE = { width: 900, height: 506 }
const GIF_BUDGET = 1.6 * 1024 * 1024

// Never spawnSync: Vite serves from this process, and a blocked event loop
// answers no requests
const run = (command, argv) =>
  new Promise((done, fail) => {
    const child = spawn(command, argv, { cwd: root, stdio: 'inherit' })
    child.once('error', (error) => fail(new Error(`${command}: ${error.message}`)))
    child.once('close', (code) => done(code ?? 1))
  })
const must = async (command, argv) => {
  const status = await run(command, argv)
  if (status !== 0) throw new Error(`${command} exited ${status}`)
}
const ffmpeg = (...argv) => must('ffmpeg', ['-v', 'error', '-y', ...argv])
const size = (path) => `${statSync(path).size.toLocaleString('en-US')} bytes`

const server = await createServer({ root, configFile: resolve(root, 'vite.config.ts'), server: { host: '127.0.0.1' }, logLevel: 'warn' })
await server.listen()
const url = server.resolvedUrls?.local[0]
let status = 0
try {
  if (!url) throw new Error('Vite gave no local URL')
  for (const dir of [out, review]) mkdirSync(dir, { recursive: true })
  if (args.includes('--gate')) {
    // The live scene at real speed: the gate judges framing and layout on
    // every shot, and its sheets are the record of the run
    const film = (sheet, ...argv) => run(process.execPath, ['skills/stageshow/scripts/film.mjs', url, '--gate', '--pad', '0', ...argv, '--out', resolve(review, sheet)])
    // Two loops, so the seam is filmed and the last shot lands on the held
    // final state, where nothing is still moving
    const loop = await film('rehearsal-film.png', '--every', '1000', '--count', '30', '--cols', '5')
    // Then every state the script marks, as the scene reaches it
    const states = await film('rehearsal-states.png', '--states')
    // 1 is a failed gate; 2 is a film with sampling gaps, which passes
    status = loop === 1 || states === 1 ? 1 : loop || states
  } else {
    await must(process.execPath, ['scripts/record.mjs', `${url}?record=1&fps=${FPS}`, '--out', frames, '--fps', String(FPS), '--width', String(SIZE.width), '--height', String(SIZE.height), '--scale', '2'])
    const loop = JSON.parse(readFileSync(resolve(frames, 'loop.json'), 'utf8'))
    const input = ['-framerate', String(FPS), '-start_number', '0', '-i', resolve(frames, 'f-%04d.png')]

    const mp4 = resolve(out, `${NAME}.mp4`)
    await ffmpeg(...input, '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', mp4)

    // One palette for the whole loop, no dither: flat UI colors stay flat,
    // and frame-to-frame differences stay small
    const gif = resolve(out, `${NAME}.gif`)
    await ffmpeg(...input, '-filter_complex', `fps=${gifFps},scale=${SIZE.width}:${SIZE.height}:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=diff:reserve_transparent=0[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`, '-loop', '0', gif)

    const poster = resolve(review, 'poster.png')
    copyFileSync(resolve(frames, `f-${String(loop.poster).padStart(4, '0')}.png`), poster)

    // Every half second of the loop, in order, at two thirds of GIF size
    const every = FPS / 2
    const shots = Math.ceil(loop.frames / every)
    const sheet = resolve(review, 'contact-sheet.png')
    const stamp = `pad=iw:ih+24:0:24:color=0x2a2523,drawtext=fontfile=${resolve(root, 'scene/fonts/GeistMono.ttf')}:text='%{eif\\:floor(t)\\:d}.%{eif\\:mod(floor(t*10)\\,10)\\:d}s':x=4:y=5:fontsize=14:fontcolor=0xece8e3`
    await ffmpeg(...input, '-vf', `select='not(mod(n\\,${every}))',scale=600:-1:flags=lanczos,${stamp},tile=4x${Math.ceil(shots / 4)}:padding=8:margin=8:color=0x2a2523`, '-frames:v', '1', '-update', '1', sheet)

    console.log(`\n${loop.frames} frames, ${loop.seconds.toFixed(2)}s`)
    for (const m of loop.marks) console.log(`  ${m.at.toFixed(2).padStart(6)}s  ${m.mark}`)
    console.log(`seam: ${loop.seam}`)
    for (const file of [mp4, gif, poster, sheet]) console.log(`${size(file).padStart(16)}  ${file}`)
    if (statSync(gif).size > GIF_BUDGET) {
      console.error(`The GIF is over its ${GIF_BUDGET.toLocaleString('en-US')} byte budget; film again with --gif-fps 20.`)
      status = 1
    }
  }
} finally {
  await server.close()
}
process.exit(status)
