#!/usr/bin/env node
// Screenshots for the markdown editor (card 06): basic / source / preview modes,
// the conflict panel, revision history, draft recovery, and the phone layout
// including keyboard-open emulation, at 1440x900 and 390x844, against
// scripts/files-stack.mjs.
//
//   node scripts/editor-screens.mjs --out <dir>
//   node scripts/editor-screens.mjs --base http://127.0.0.1:4425 --out <dir>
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
const OUT = arg('out', join(ROOT, 'screenshots', 'editor'));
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
async function createMd(filename, content) {
  const r = await api('/files', { method: 'POST', body: { folder_id: seeded.folders.timely, filename, content, mime: 'text/markdown' } });
  return r.file.id;
}
async function waitIdle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 8000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
}
async function open(page, path, waitFor) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 12000 });
  await waitIdle(page);
}
async function shot(page, file) {
  const full = join(OUT, file);
  await new Promise((r) => setTimeout(r, 150));
  await page.screenshot({ path: full });
  console.log('shot', full);
}

/* ── fixture documents ── */

const CONSTRUCTS = `# Close-out notes

Draft notes for the Timely Rain sprint, kept in markdown so they stay portable.

## Checklist

- [x] Files frontend shipped behind the release chain
- [ ] Staging smoke + clean-room run
- [ ] Production smoke

## Commands

\`\`\`bash
node scripts/files-stack.mjs --port 4425
node --test tests/browser/files-frontend.test.mjs
\`\`\`

## Timing

| Step | Owner | Status |
| --- | --- | ---: |
| Build | Felix | done |
| Review | Ken | today |
| Deploy | Felix | Friday |

![Work mock](mobile-work-mock.png)

See the [proposed plan](proposed-plan.md) for the original scope.
`;

const ROUNDTRIP = `# Round trip

Intro with **bold**, *italic*, \`code\` and a [link](https://example.com).

## Lists

- First bullet
- Second bullet

1. One
2. Two

- [ ] Todo open
- [x] Todo done

> A quoted line

\`\`\`js
const x = 1;
\`\`\`

![Work mock](mobile-work-mock.png)
`;

const instructionsId = seeded.files.instructions;
const constructsId = await createMd('close-out-scratch.md', CONSTRUCTS);
const roundtripId = await createMd('round-trip.md', ROUNDTRIP);

/* ── desktop 1440x900 ── */

const desktop = await browser.newPage();
await desktop.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await desktop.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36');

await open(desktop, `/files/${instructionsId}/edit`, '.ed-block textarea');
await desktop.$eval('.ed-block--paragraph:nth-of-type(2) textarea', (el) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
await new Promise((r) => setTimeout(r, 200));
await shot(desktop, 'editor-basic-1440.png');

await open(desktop, `/files/${constructsId}/edit`, '.ed-source-input');
await shot(desktop, 'editor-source-1440.png');

await desktop.click('[data-mode-tab="preview"]');
await desktop.waitForSelector('.ed-preview .ed-table', { timeout: 8000 });
await new Promise((r) => setTimeout(r, 250));
await shot(desktop, 'editor-preview-1440.png');

await open(desktop, `/files/${roundtripId}/edit`, '.ed-block textarea');
await new Promise((r) => setTimeout(r, 200));
await shot(desktop, 'editor-roundtrip-1440.png');

// Conflict: type, external write, blur → conflict panel.
const conflictId = await createMd('conflict-demo.md', '# Conflict demo\n\nBase text for the conflict screenshot.\n');
await open(desktop, `/files/${conflictId}/edit`, '.ed-block textarea');
const cv = (await api(`/files/${conflictId}`)).file.current_version_id;
await desktop.focus('.ed-block--paragraph textarea');
await desktop.$eval('.ed-block--paragraph textarea', (el) => el.setSelectionRange(el.value.length, el.value.length));
await desktop.keyboard.type(' My local edit.', { delay: 4 });
await api(`/files/${conflictId}/markdown`, {
  method: 'PUT',
  body: { content: '# Conflict demo\n\nBase text for the conflict screenshot.\n\nA change from the agent while the editor was open.\n', base_version_id: cv, source: 'agent' },
});
await desktop.evaluate(() => document.activeElement?.blur());
await desktop.waitForSelector('[data-testid="conflict-panel"]', { timeout: 12000 });
await new Promise((r) => setTimeout(r, 250));
await shot(desktop, 'editor-conflict-1440.png');

// Revision history: a doc with three versions, dialog open on version 1.
const historyId = await createMd('history-demo.md', '# History demo\n\nFirst version of the notes.\n');
let hv = (await api(`/files/${historyId}`)).file.current_version_id;
for (const [text, src] of [['Second version with an added paragraph.', 'agent'], ['Third version, tightened for review.', 'edit']]) {
  const r = await api(`/files/${historyId}/markdown`, { method: 'PUT', body: { content: `# History demo\n\n${text}\n`, base_version_id: hv, source: src } });
  hv = r.version.id;
}
await open(desktop, `/files/${historyId}/edit`, '.ed-block textarea');
await desktop.click('button[aria-label="Revision history"]');
await desktop.waitForSelector('.editor-rev-list', { timeout: 8000 });
await desktop.evaluate(() => Array.from(document.querySelectorAll('.editor-rev-row')).find((b) => /Version 1(?!\d)/.test(b.textContent)).click());
await desktop.waitForFunction(() => (document.querySelector('.editor-rev-content')?.textContent || '').includes('First version'), { timeout: 8000 });
await new Promise((r) => setTimeout(r, 200));
await shot(desktop, 'editor-history-1440.png');

/* ── phone 390x844 ── */

const phone = await browser.newPage();
await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await phone.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');

await open(phone, `/files/${instructionsId}/edit`, '.ed-block textarea');
await phone.$eval('.ed-block--paragraph:nth-of-type(2) textarea', (el) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); });
await new Promise((r) => setTimeout(r, 250));
await shot(phone, 'editor-basic-390.png');

await open(phone, `/files/${constructsId}/edit`, '.ed-source-input');
await shot(phone, 'editor-source-390.png');

await phone.click('[data-mode-tab="preview"]');
await phone.waitForSelector('.ed-preview .ed-table', { timeout: 8000 });
await new Promise((r) => setTimeout(r, 250));
await shot(phone, 'editor-preview-390.png');

// Keyboard-open emulation: the visual viewport shrinks to 500px (≈344px of iOS
// keyboard) while a paragraph is focused; the toolbar rides above it.
await open(phone, `/files/${instructionsId}/edit`, '.ed-block textarea');
await phone.$eval('.ed-block--paragraph textarea', (el) => { el.focus(); el.setSelectionRange(8, 8); });
await new Promise((r) => setTimeout(r, 200));
await phone.setViewport({ width: 390, height: 500, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await phone.evaluate(() => window.dispatchEvent(new Event('resize')));
await new Promise((r) => setTimeout(r, 300));
await shot(phone, 'editor-keyboard-390.png');
await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await phone.evaluate(() => window.dispatchEvent(new Event('resize')));

// Conflict on a phone.
const phoneConflictId = await createMd('phone-conflict.md', '# Phone conflict\n\nBase text.\n');
await open(phone, `/files/${phoneConflictId}/edit`, '.ed-block textarea');
const pcv = (await api(`/files/${phoneConflictId}`)).file.current_version_id;
await phone.focus('.ed-block--paragraph textarea');
await phone.$eval('.ed-block--paragraph textarea', (el) => el.setSelectionRange(el.value.length, el.value.length));
await phone.keyboard.type(' My edit.', { delay: 4 });
await api(`/files/${phoneConflictId}/markdown`, {
  method: 'PUT',
  body: { content: '# Phone conflict\n\nBase text.\n\nTheir edit arrived first.\n', base_version_id: pcv, source: 'agent' },
});
await phone.evaluate(() => document.activeElement?.blur());
await phone.waitForSelector('[data-testid="conflict-panel"]', { timeout: 12000 });
await new Promise((r) => setTimeout(r, 250));
await shot(phone, 'editor-conflict-390.png');

/* ── draft recovery (desktop): a failed save, a refresh, the recovered banner ── */

const recovery = await browser.newPage();
await recovery.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await recovery.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36');
const recoveryId = await createMd('recovery-demo.md', '# Recovery demo\n\nOriginal paragraph that has not been edited yet.\n');
await recovery.setRequestInterception(true);
recovery.on('request', (req) => {
  if (req.method() === 'PUT') req.abort('failed').catch(() => {});
  else req.continue().catch(() => {});
});
await open(recovery, `/files/${recoveryId}/edit`, '.ed-block textarea');
await recovery.focus('.ed-block--paragraph textarea');
await recovery.$eval('.ed-block--paragraph textarea', (el) => el.setSelectionRange(el.value.length, el.value.length));
await recovery.keyboard.type(' Unsaved sentence typed before the connection dropped.', { delay: 3 });
await recovery.evaluate(() => document.activeElement?.blur());
await recovery.waitForFunction(() => document.querySelector('[data-testid="save-status"]')?.getAttribute('data-status') === 'error', { timeout: 12000 });
await recovery.reload({ waitUntil: 'networkidle2' });
await recovery.waitForSelector('.editor-banner--recover', { timeout: 12000 });
await waitIdle(recovery);
await shot(recovery, 'editor-recovery-1440.png');

await browser.close();
if (stack) stack.kill('SIGTERM');
