// Record one whole loop of a stage, frame by frame, on the kit's virtual
// clock: time only moves when this script steps it, so every run gives the
// same frames and nothing drops or doubles. Writes PNG frames and loop.json
// (length, marks, poster frame, seam check); render.mjs turns them into the
// video and the GIF.
//
//   node scripts/record.mjs <url> --out <dir> [--fps 30] [--scale 2]
//        [--width 900] [--height 506] [--start open] [--poster poster]
//
// <url> must mount the scene with the virtual clock installed (main.tsx
// does on ?record=1&fps=<fps>). --start names the act.mark() that opens a
// loop; the second loop is the one recorded, so first-paint work (fonts,
// measuring) is over. --poster names the mark whose frame, taken 0.5s after
// it is reached, loop.json names as the poster.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { launch } from '../skills/stageshow/scripts/browser.mjs'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}
const url = args.find((a) => /^https?:/.test(a))
if (!url) {
  console.error('record: pass the scene URL, e.g. http://127.0.0.1:5173/?record=1&fps=30')
  process.exit(2)
}
const out = resolve(opt('out', 'frames'))
const fps = Number(opt('fps', 30))
const scale = Number(opt('scale', 2))
const width = Number(opt('width', 900))
const height = Number(opt('height', 506))
const startMark = opt('start', 'open')
const posterMark = opt('poster', 'poster')
const MAX_FRAMES = fps * 60

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

const browser = await launch()
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale })
const problems = []
page.on('console', (m) => ['warning', 'error'].includes(m.type()) && !/favicon/.test(m.text()) && problems.push(`${m.type()}: ${m.text()}`))
page.on('pageerror', (e) => problems.push(`exception: ${e.message}`))

await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 })
await page.waitForSelector('.ss-stage', { timeout: 30000 })
await page.evaluate(() => document.fonts.ready)
if (!(await page.evaluate(() => !!window.__stageshow?.clock))) {
  console.error('record: the page has no virtual clock; add ?record=1 to the URL')
  await browser.close()
  process.exit(2)
}

const step = () => page.evaluate(() => window.__stageshow.clock.step(1))
const mark = () => page.evaluate(() => document.querySelector('.ss-stage')?.getAttribute('data-mark'))

// Run the first loop unrecorded, up to the start of the second
let seen = await mark()
let opens = 0
for (let i = 0; opens < 2; i++) {
  if (i > MAX_FRAMES) {
    console.error(`record: never reached mark "${startMark}" twice; does the script call act.mark('${startMark}') at the top of each loop?`)
    await browser.close()
    process.exit(2)
  }
  await step()
  const now = await mark()
  if (now !== seen && now === startMark) opens++
  seen = now
}

const clip = { x: 0, y: 0, width, height }
const marks = [[0, startMark]]
let frames = 0
let posterAt = -1
for (;;) {
  await page.screenshot({ path: resolve(out, `f-${String(frames).padStart(4, '0')}.png`), clip })
  frames++
  await step()
  const now = await mark()
  if (now !== seen) {
    if (now === startMark) break
    marks.push([frames, now])
    if (now === posterMark) posterAt = frames + Math.round(fps * 0.5)
  }
  seen = now
  if (frames > MAX_FRAMES) {
    console.error('record: the loop never returned to its start mark')
    await browser.close()
    process.exit(2)
  }
}
// The page now shows the next loop's first frame. A loop that closes shows
// the recorded loop's first frame again, pixel for pixel
const next = await page.screenshot({ clip })
const seam = next.equals(readFileSync(resolve(out, 'f-0000.png'))) ? 'the next loop opens on the same frame as this one' : 'the next loop opens on a different frame from this one'
await browser.close()

const info = { fps, scale, width, height, frames, seconds: frames / fps, poster: posterAt, seam, marks: marks.map(([f, name]) => ({ mark: name, frame: f, at: +(f / fps).toFixed(2) })) }
writeFileSync(resolve(out, 'loop.json'), JSON.stringify(info, null, 2) + '\n')
console.log(`recorded ${frames} frames (${info.seconds.toFixed(2)}s at ${fps}fps, ${width * scale}x${height * scale}) -> ${out}`)
for (const m of info.marks) console.log(`  ${String(m.at.toFixed(2)).padStart(6)}s  ${m.mark}`)
console.log(`seam: ${seam}`)
for (const p of problems) console.log(`page ${p}`)
