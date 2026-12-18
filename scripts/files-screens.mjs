#!/usr/bin/env node
// Screenshots for the Files frontend (card 05): the Files index, the folder
// detail (list + grid), the image preview and the editor placeholder, at
// 1440x900 and iPhone 390x844, against scripts/files-stack.mjs.
//
//   node scripts/files-stack.mjs --port 4425 &
//   node scripts/files-screens.mjs --base http://127.0.0.1:4425 --out <dir>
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
const OUT = arg('out', join(ROOT, 'screenshots', 'files'));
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

async function shoot(page, path, file, prep) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 8000 }).catch(() => {});
  if (prep) await prep(page);
  await new Promise((r) => setTimeout(r, 200));
  const full = join(OUT, file);
  await page.screenshot({ path: full });
  console.log('shot', full);
}

const desktop = await browser.newPage();
await desktop.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await desktop.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36');

const phone = await browser.newPage();
await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await phone.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');

await shoot(desktop, '/files', 'files-index-1440.png');
await shoot(phone, '/files', 'files-index-390.png');
await shoot(desktop, `/files/${seeded.folders.timely}`, 'folder-detail-1440.png');
await shoot(phone, `/files/${seeded.folders.timely}`, 'folder-detail-390.png');
await shoot(phone, `/files/${seeded.folders.timely}`, 'folder-grid-390.png', async (p) => {
  await p.evaluate(() => document.querySelector('button[aria-label="Grid view"]')?.click());
});
await shoot(desktop, `/files/${seeded.folders.timely}`, 'folder-grid-1440.png', async (p) => {
  await p.evaluate(() => document.querySelector('button[aria-label="Grid view"]')?.click());
});
await shoot(phone, `/files/${seeded.folders.timely}`, 'image-preview-390.png', async (p) => {
  await p.evaluate(() => { localStorage.setItem('orbit:files:view', 'list'); });
  await p.reload({ waitUntil: 'networkidle2' });
  await p.waitForSelector('.files-row-item');
  await p.evaluate(() => {
    const link = Array.from(document.querySelectorAll('a.files-row')).find((a) => (a.textContent || '').includes('mobile-work-mock'));
    link?.click();
  });
  await new Promise((r) => setTimeout(r, 500));
});
await shoot(desktop, `/files/${seeded.files.instructions}/edit`, 'file-editor-1440.png');
await shoot(phone, `/files/${seeded.folders.sprints}`, 'folder-nested-390.png');
await shoot(desktop, '/', 'feed-with-folder-icon-1440.png');
await shoot(phone, '/', 'feed-with-folder-icon-390.png');

await browser.close();
if (stack) stack.kill('SIGTERM');
