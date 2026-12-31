// Record one whole loop of a stage, frame by frame, on the kit's virtual
// clock: time only moves when this script steps it, so every run gives the
// same frames and nothing drops or doubles. Writes PNG frames and loop.json
// (length, marks, poster frame, seam check) into --out, which must be new or
// empty; render.mjs turns them into the video and the GIF.
//
//   node scripts/record.mjs <url> --out <dir> [--fps 30] [--scale 2]
//        [--width 900] [--height 506] [--start open] [--poster poster]
//
// <url> must mount one film's scene with the virtual clock installed (main.tsx
// does on ?film=<name>&record=1&fps=<fps>). --start names the act.mark() that opens a
// loop; the second loop is the one recorded, so first-paint work (fonts,
// measuring) is over. --poster names the mark whose frame, taken 0.5s after
// it is reached, loop.json names as the poster.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { launch } from '../skills/stageshow/scripts/browser.mjs'

const text = (fallback) => ({ type: 'string', default: fallback })
const { values, positionals: [url] } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string' }, fps: text('30'), scale: text('2'), width: text('900'), height: text('506'), start: text('open'), poster: text('poster') },
})
if (!url || !values.out) {
  console.error('record: pass the scene URL and --out <new folder>, e.g. "http://127.0.0.1:5173/?film=boards&record=1&fps=30" --out frames')
  process.exit(2)
}
const out = resolve(values.out)
const fps = Number(values.fps)
const scale = Number(values.scale)
const width = Number(values.width)
const height = Number(values.height)
const { start: startMark, poster: posterMark } = values
const MAX_FRAMES = fps * 60

// Frames are numbered from zero, so anything already here would end up in the
// film. This script deletes nothing: give it a new folder
mkdirSync(out, { recursive: true })
if (readdirSync(out).length > 0) {
  console.error(`record: ${out} is not empty; pass --out a new folder`)
  process.exit(2)
}

async function record(page) {
  await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 })
  await page.waitForSelector('.ss-stage', { timeout: 30000 })
  await page.evaluate(() => document.fonts.ready)
  if (!(await page.evaluate(() => !!window.__stageshow?.clock))) throw new Error('the page has no virtual clock; add ?record=1 to the URL')

  const step = () => page.evaluate(() => window.__stageshow.clock.step(1))
  const mark = () => page.evaluate(() => document.querySelector('.ss-stage')?.getAttribute('data-mark'))

  // Run the first loop unrecorded, up to the start of the second
  let seen = await mark()
  let opens = 0
  for (let i = 0; opens < 2; i++) {
    if (i > MAX_FRAMES) throw new Error(`never reached mark "${startMark}" twice; does the script call act.mark('${startMark}') at the top of each loop?`)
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
    if (frames > MAX_FRAMES) throw new Error('the loop never returned to its start mark')
  }
  if (posterAt < 0 || posterAt >= frames) throw new Error(`no frame 0.5s after mark "${posterMark}"; does the script call act.mark('${posterMark}') and hold?`)

  // The page now shows the next loop's first frame. A loop that closes shows
  // the recorded loop's first frame again, pixel for pixel
  const next = await page.screenshot({ clip })
  const closes = next.equals(readFileSync(resolve(out, 'f-0000.png')))
  return { fps, scale, width, height, frames, seconds: frames / fps, poster: posterAt, closes, marks: marks.map(([f, name]) => ({ mark: name, frame: f, at: +(f / fps).toFixed(2) })) }
}

const browser = await launch()
const problems = []
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale })
  page.on('console', (m) => ['warning', 'error'].includes(m.type()) && !/favicon/.test(m.text()) && problems.push(`${m.type()}: ${m.text()}`))
  page.on('pageerror', (e) => problems.push(`exception: ${e.message}`))

  const info = await record(page)
  writeFileSync(resolve(out, 'loop.json'), JSON.stringify(info, null, 2) + '\n')
  console.log(`recorded ${info.frames} frames (${info.seconds.toFixed(2)}s at ${fps}fps, ${width * scale}x${height * scale}) -> ${out}`)
  for (const m of info.marks) console.log(`  ${String(m.at.toFixed(2)).padStart(6)}s  ${m.mark}`)
  console.log(`seam: the next loop opens on ${info.closes ? 'the same frame as' : 'a different frame from'} this one`)
} catch (error) {
  console.error(`record: ${error.message}`)
  process.exitCode = 2
} finally {
  for (const p of problems) console.log(`page ${p}`)
  await browser.close()
}
