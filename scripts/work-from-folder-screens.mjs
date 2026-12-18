#!/usr/bin/env node
// Screenshots for card 08 — work from a folder (input snapshot manifest):
// folder detail → Work composer with the folder as explicit input → the session
// thread with the input snapshot (open, frozen, and after the live folder
// changed). Desktop 1440x900 and iPhone 390x844 against scripts/files-stack.mjs.
//
//   node scripts/work-from-folder-screens.mjs --out <dir>
//
// Without --base it boots its own files-stack on a free port.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const OUT = arg('out', join(ROOT, 'screenshots', 'work-from-folder'));
const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter(Boolean).find((p) => existsSync(p));
if (!CHROME) { console.error('no Chrome/Chromium binary found'); process.exit(1); }

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

let base = arg('base', '');
let stack = null;
if (!base) {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  stack = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__files`); if (r.ok) break; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 120));
  }
}

const seeded = (await (await fetch(`${base}/__files`)).json()).seeded;
mkdirSync(OUT, { recursive: true });
const pup = await import('puppeteer-core');
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function newPage(width, height) {
  const mobile = width < 760;
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (mobile) await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 10000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
}

async function shot(page, file) {
  const full = join(OUT, file);
  await page.screenshot({ path: full });
  console.log('shot', full);
}

const folderId = seeded.folders.timely;

/* 1 — folder detail: the "Start work with this folder" action */
const desktop = await newPage(1440, 900);
await desktop.goto(`${base}/files/${folderId}`, { waitUntil: 'networkidle2', timeout: 25000 });
await desktop.waitForSelector('.files-startwork', { timeout: 12000 });
await settle(desktop);
await desktop.evaluate(() => document.querySelector('.files-startwork').scrollIntoView({ block: 'center' }));
await new Promise((r) => setTimeout(r, 200));
await shot(desktop, '01-folder-detail-start-work-1440.png');

/* 2 — the existing Work composer with the folder as an explicit input */
await desktop.click('.files-startwork');
await desktop.waitForFunction(() => location.pathname === '/work' && Boolean(new URLSearchParams(location.search).get('folder')), { timeout: 15000 });
await desktop.waitForSelector('.work-input-chip .work-input-name', { timeout: 8000 });
await settle(desktop);
await desktop.select('.work-wf-pick', 'working-draft');
await desktop.type('.work-new textarea', 'Read the sprint folder and propose the next step.');
await new Promise((r) => setTimeout(r, 200));
await shot(desktop, '02-work-composer-folder-1440.png');

/* start the session → the thread shows the recorded (not yet frozen) snapshot */
await desktop.evaluate(() => Array.from(document.querySelectorAll('.work-new-row button')).find((b) => /Start work/.test(b.textContent || '')).click());
await desktop.waitForFunction(() => /^\/work\/work_/.test(location.pathname), { timeout: 15000 });
await desktop.waitForSelector('.winputs', { timeout: 8000 });
await settle(desktop);
const workId = await desktop.evaluate(() => location.pathname.split('/').pop());
const open = await desktop.$eval('.winputs-list', (el) => el.hasAttribute('open'));
if (!open) await desktop.click('.winputs-list summary');
await new Promise((r) => setTimeout(r, 250));
await shot(desktop, '03-work-thread-input-open-1440.png');

/* 3 — execution starts (the bridge claims the action): the snapshot freezes */
const claimRes = await fetch(`${base}/__claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workId }) });
if (!claimRes.ok) throw new Error(`claim failed: ${claimRes.status}`);
await desktop.reload({ waitUntil: 'networkidle2', timeout: 25000 });
await desktop.waitForSelector('.winputs-state.frozen', { timeout: 8000 });
await settle(desktop);
const frozen = await api(`/work/${workId}`);
const pin = frozen.inputs.manifest.find((e) => e.path === 'sprint-instructions.md');
const liveListing = await api(`/files?folder_id=${folderId}&limit=100`);
const liveRow = liveListing.files.find((f) => f.id === pin.file_id);
const panelOpen = await desktop.$eval('.winputs-list', (el) => el.hasAttribute('open'));
if (!panelOpen) await desktop.click('.winputs-list summary');
await new Promise((r) => setTimeout(r, 250));
await shot(desktop, '04-work-thread-input-frozen-1440.png');

/* 4 — the live folder is edited while work is underway: the snapshot is unchanged */
await api(`/files/${pin.file_id}/markdown`, {
  method: 'PUT', body: { content: '# Timely Rain — edited live\n\nChanged while work is underway.\n', base_version_id: liveRow.current_version_id },
});
await api('/files', { method: 'POST', body: { folder_id: folderId, filename: 'added-mid-work.md', content: '# Added while work is underway\n', mime: 'text/markdown' } });
await desktop.reload({ waitUntil: 'networkidle2', timeout: 25000 });
await desktop.waitForSelector('.winputs-changed', { timeout: 8000 });
await settle(desktop);
const panelOpen2 = await desktop.$eval('.winputs-list', (el) => el.hasAttribute('open'));
if (!panelOpen2) await desktop.click('.winputs-list summary');
await new Promise((r) => setTimeout(r, 250));
await shot(desktop, '05-work-thread-live-changed-1440.png');
await desktop.close();

/* 5 — mobile 390: composer with the folder input, and the thread's snapshot panel */
const mobile = await newPage(390, 844);
await mobile.goto(`${base}/files/${folderId}`, { waitUntil: 'networkidle2', timeout: 25000 });
await mobile.waitForSelector('.files-startwork', { timeout: 12000 });
await settle(mobile);
// center the button above the fixed dock before the click
await mobile.evaluate(() => document.querySelector('.files-startwork').scrollIntoView({ block: 'center' }));
await new Promise((r) => setTimeout(r, 200));
await mobile.click('.files-startwork');
await mobile.waitForFunction(() => location.pathname === '/work' && Boolean(new URLSearchParams(location.search).get('folder')), { timeout: 15000 });
await mobile.waitForSelector('.work-input-chip .work-input-name', { timeout: 8000 });
await settle(mobile);
await mobile.type('.work-new textarea', 'Read the sprint folder and propose the next step.');
await new Promise((r) => setTimeout(r, 200));
await shot(mobile, '06-work-composer-folder-390.png');
await mobile.evaluate(() => Array.from(document.querySelectorAll('.work-new-row button')).find((b) => /Start work/.test(b.textContent || '')).click());
await mobile.waitForFunction(() => /^\/work\/work_/.test(location.pathname), { timeout: 15000 });
await mobile.waitForSelector('.winputs', { timeout: 8000 });
await settle(mobile);
await shot(mobile, '07-work-thread-input-390.png');
await mobile.close();

await browser.close();
if (stack) stack.kill('SIGTERM');
console.log('done →', OUT);
