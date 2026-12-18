#!/usr/bin/env node
// Screenshots for artifact attachment integration (card 07): the attachment
// picker (upload / this-artifact / orbit), the mixed tray, the artifact folder
// in Files, and the same image reused in a second artifact — at 1440x900 and
// iPhone 390x844, against scripts/files-stack.mjs.
//
//   node scripts/artifact-screens.mjs --out <dir>
//
// Without --base it boots its own files-stack on a free port.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const OUT = arg('out', join(ROOT, 'screenshots', 'artifacts'));
const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter(Boolean).find((p) => existsSync(p));
if (!CHROME) { console.error('no Chrome/Chromium binary found'); process.exit(1); }
const TMP = mkdtempSync(join(tmpdir(), 'orbit-artifact-shots-'));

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
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, protocolTimeout: 120000, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

const desktop = await browser.newPage();
await desktop.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await desktop.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36');
let phoneInstance = null;
async function phonePage() {
  if (phoneInstance) return phoneInstance;
  phoneInstance = await browser.newPage();
  await phoneInstance.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await phoneInstance.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return phoneInstance;
}

const settle = async (page) => {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 10000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 180));
};
async function shot(page, file) {
  await settle(page);
  const full = join(OUT, file);
  await page.screenshot({ path: full });
  console.log('shot', full);
}
const step = (name) => console.log('step', name);
async function openArtifactChat(page, id) {
  await page.goto(`${base}/artifacts/${id}`, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.convo-fab', { timeout: 12000 });
  await settle(page);
  await page.click('.convo-fab');
  await page.waitForSelector('.convo-compose .chat-plus', { timeout: 8000 });
  await settle(page);
}
async function openPicker(page) {
  await page.click('.convo-compose .chat-plus');
  await page.waitForSelector('.att-sheet', { timeout: 8000 });
  await settle(page);
}
const clickTab = async (page, label) => {
  await page.evaluate((t) => {
    const b = Array.from(document.querySelectorAll('.att-tabs button')).find((x) => (x.textContent || '').trim() === t);
    b?.click();
  }, label);
  await settle(page);
};
const clickRow = async (page, name) => {
  await page.evaluate((n) => {
    const row = Array.from(document.querySelectorAll('.att-row')).find((r) => (r.textContent || '').includes(n));
    row?.click();
  }, name);
  await new Promise((r) => setTimeout(r, 100));
};
async function submitPicker(page) {
  await page.evaluate(() => document.querySelector('.att-foot .att-btn--primary')?.click());
  await page.waitForSelector('.att-sheet', { hidden: true, timeout: 15000 });
  await settle(page);
}

/* 1 — the demo artifact, chat open, tray with the pre-migration legacy image. */
await openArtifactChat(desktop, seeded.artifacts.demo.id);
await desktop.click('.tray-toggle');
await desktop.waitForSelector('.att-item', { timeout: 6000 });
await shot(desktop, 'artifact-chat-tray-legacy-1440.png');

/* 2 — picker → Upload: PDF + markdown chosen from the device. */
await openPicker(desktop);
const pdfPath = join(TMP, 'engineering-report.pdf');
writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n% orbit fixture\n%%EOF\n', 'latin1'));
const mdPath = join(TMP, 'research-notes.md');
writeFileSync(mdPath, '# Research notes\n\n- Point one\n- Point two\n');
const input = await desktop.$('.att-sheet input[type=file]');
await input.uploadFile(pdfPath, mdPath);
await desktop.waitForSelector('.att-picked .att-row', { timeout: 5000 });
await shot(desktop, 'picker-upload-1440.png');
await submitPicker(desktop);

/* 3 — the mixed tray (PDF + markdown + legacy image). */
await desktop.waitForSelector('.att-item', { timeout: 6000 });
await shot(desktop, 'artifact-tray-mixed-1440.png');

/* 4 — "This artifact" tab now lists the uploaded files. */
await openPicker(desktop);
await clickTab(desktop, 'This artifact');
await desktop.waitForSelector('.att-row.att-file', { timeout: 6000 });
await shot(desktop, 'picker-this-artifact-1440.png');
await desktop.keyboard.press('Escape');
await desktop.waitForSelector('.att-sheet', { hidden: true, timeout: 5000 });

/* 5 — the artifact folder is discoverable in Files and from the artifact. */
const demoFiles = await (await fetch(`${base}/api/v1/artifacts/${seeded.artifacts.demo.id}/files`)).json();
await desktop.goto(`${base}/files`, { waitUntil: 'networkidle2' });
await desktop.waitForSelector('.files-sec', { timeout: 10000 });
await shot(desktop, 'artifact-folder-in-files-1440.png');
await desktop.goto(`${base}/files/${demoFiles.folder.id}`, { waitUntil: 'networkidle2' });
await desktop.waitForSelector('.files-rows, .files-grid', { timeout: 10000 });
await shot(desktop, 'artifact-folder-detail-1440.png');

/* 6 — reuse: pick the same sprint image + PDF for the second artifact. */
await openArtifactChat(desktop, seeded.artifacts.second.id);
await openPicker(desktop);
await clickTab(desktop, 'Orbit');
await desktop.waitForSelector('.att-row.att-folder', { timeout: 6000 });
await clickRow(desktop, 'Sprints');
await desktop.waitForSelector('.att-row.att-folder', { timeout: 6000 });
await clickRow(desktop, 'Timely Rain');
await desktop.waitForSelector('.att-row.att-file', { timeout: 6000 });
await clickRow(desktop, 'mobile-work-mock.png');
await clickRow(desktop, 'previous-test-report.pdf');
await shot(desktop, 'picker-reuse-orbit-1440.png');
await submitPicker(desktop);
await desktop.waitForSelector('.att-item', { timeout: 6000 });
await shot(desktop, 'artifact-tray-reused-second-1440.png');

/* 7 — mobile: picker sheet + mixed tray. */
await desktop.goto('about:blank').catch(() => {});
const phone = await phonePage();
await openArtifactChat(phone, seeded.artifacts.demo.id);
await phone.click('.tray-toggle');
await phone.waitForSelector('.att-item', { timeout: 6000 });
await shot(phone, 'artifact-tray-mixed-390.png');
await openPicker(phone);
await clickTab(phone, 'Upload');
await shot(phone, 'picker-upload-390.png');
await clickTab(phone, 'This artifact');
await phone.waitForSelector('.att-row.att-file', { timeout: 6000 });
await shot(phone, 'picker-this-artifact-390.png');
await phone.keyboard.press('Escape');
await phone.waitForSelector('.att-sheet', { hidden: true, timeout: 5000 });
await phone.goto(`${base}/files`, { waitUntil: 'networkidle2' });
await phone.waitForSelector('.files-sec', { timeout: 10000 });
await shot(phone, 'artifact-folder-in-files-390.png');

await browser.close();
if (stack) stack.kill('SIGTERM');
