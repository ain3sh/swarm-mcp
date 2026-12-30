#!/usr/bin/env node
// Renders each <name>.html in this directory to assets/<name>.png at 2x (900 CSS px wide -> 1800 px).
//
//   node render.mjs                 # every view
//   node render.mjs architecture    # one view
//
// Needs Node 22+ and Chrome (set CHROME_PATH to its path if it is not /usr/bin/google-chrome).
// The render fails if a font is missing or any label overflows its box.
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const names = process.argv.length > 2
  ? process.argv.slice(2)
  : (await readdir(here)).filter((file) => file.endsWith('.html')).map((file) => file.slice(0, -5));

const WIDTH = 900;
const SCALE = 2;

// Runs in the page: loads the fonts, then reports the view's size and every layout fault.
const inspect = async () => {
  const view = document.querySelector('#view');
  const frame = view.getBoundingClientRect();
  const faults = [];
  for (const family of ['Geist', 'Geist Mono']) {
    const faces = await document.fonts.load(`13px "${family}"`).catch(() => []);
    if (!faces.some((face) => face.status === 'loaded')) faults.push(`font not loaded: ${family}`);
  }
  const name = (el) => `<${el.localName}> "${el.textContent.trim().slice(0, 40)}"`;
  for (const el of view.querySelectorAll('*')) {
    const box = el.getBoundingClientRect();
    if (box.left < frame.left - 0.5 || box.right > frame.right + 0.5) faults.push(`outside the view: ${name(el)}`);
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1) faults.push(`clipped text: ${name(el)}`);
  }
  // An SVG label declares the box it must fit in: data-fit="<left> <right>" in SVG units.
  for (const text of view.querySelectorAll('svg text[data-fit]')) {
    const [left, right] = text.dataset.fit.split(' ').map(Number);
    const box = text.getBBox();
    if (box.x < left || box.x + box.width > right) faults.push(`label wider than its box: ${name(text)}`);
  }
  return { height: Math.ceil(frame.height), faults };
};

const profile = await mkdtemp(join(here, '.chrome-'));
const chrome = spawn(process.env.CHROME_PATH ?? '/usr/bin/google-chrome', [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--hide-scrollbars', '--disable-gpu', '--force-color-profile=srgb', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

try {
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', (chunk) => {
      log += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (match) resolve(match[1]);
    });
    chrome.once('error', (error) => reject(new Error(`Chrome did not start: ${error.message}`)));
    chrome.once('exit', (code) => reject(new Error(`Chrome exited (${code}) before opening DevTools:\n${log}`)));
  });

  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  const waiting = new Map();
  let nextId = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id !== undefined) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else {
      waiting.get(message.method)?.();
      waiting.delete(message.method);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
  });
  const event = (method) => new Promise((resolve) => waiting.set(method, resolve));

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 1200, deviceScaleFactor: SCALE, mobile: false });

  let failed = false;
  for (const name of names) {
    const loaded = event('Page.loadEventFired');
    await page('Page.navigate', { url: pathToFileURL(join(here, `${name}.html`)).href });
    await loaded;
    const { result, exceptionDetails } = await page('Runtime.evaluate', {
      expression: `(${inspect})()`, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`${name}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    const { height, faults } = result.value;
    if (faults.length) {
      failed = true;
      console.error(`${name}: not rendered\n  ${faults.join('\n  ')}`);
      continue;
    }
    const { data } = await page('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: WIDTH, height, scale: 1 },
    });
    const out = join(here, '..', '..', `${name}.png`);
    await writeFile(out, Buffer.from(data, 'base64'));
    console.log(`${name}.png ${WIDTH * SCALE}x${height * SCALE}`);
  }
  socket.close();
  if (failed) process.exitCode = 1;
} finally {
  // 'exit' fires once: waiting for it after Chrome is gone, or never started, would hang
  if (chrome.pid !== undefined && chrome.exitCode === null && chrome.signalCode === null) {
    chrome.kill();
    await new Promise((resolve) => chrome.once('exit', resolve));
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
