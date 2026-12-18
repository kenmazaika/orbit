// 08 — Work from a folder, end to end in a real browser against the real API.
//
//   node --test tests/browser/work-from-folder.test.mjs
//
// Drives the built React bundle served by scripts/files-stack.mjs over the real
// /api/v1 object handler and a node:sqlite D1 shim:
//
//   folder detail → "Start work with this folder" → the existing Work composer
//   (folder as explicit input, instruction, workflow from the registry) →
//   Start → the session records the input snapshot → the agent claims the
//   action (execution start) → the snapshot freezes → the live folder is edited
//   → the snapshot is byte-identical and the pinned version stays readable.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

let server;
let browser;
let base;
let seeded;
const pageErrors = [];

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON */ }
  assert.ok(res.ok, `${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return parsed;
}

before(async () => {
  if (skip) return;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[files-stack] ${d}`));
  const until = Date.now() + 20_000;
  let up = false;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__files`); if (r.ok) { up = true; break; } } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(up, 'files stack did not start');
  seeded = (await (await fetch(`${base}/__files`)).json()).seeded;
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function newPage(width = 1440, height = 900) {
  const mobile = width < 760;
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (mobile) {
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  }
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

const textOf = (page, sel) => page.$eval(sel, (el) => (el.textContent || '').trim());

async function openComposerFromFolder(page, folderId) {
  await page.goto(`${base}/files/${folderId}`, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.files-startwork', { timeout: 12000 });
  await settle(page);
  await page.click('.files-startwork');
  await page.waitForFunction(() => location.pathname === '/work' && Boolean(new URLSearchParams(location.search).get('folder')), { timeout: 15000 });
  await page.waitForSelector('.work-input-chip .work-input-name', { timeout: 8000 });
  await settle(page);
}

async function expandManifest(page) {
  const open = await page.$eval('.winputs-list', (el) => el.hasAttribute('open'));
  if (!open) await page.click('.winputs-list summary');
  await page.waitForSelector('.winputs-list li', { timeout: 6000 });
  return page.$$eval('.winputs-list li', (els) => els.map((el) => ({
    path: (el.querySelector('.winputs-path')?.textContent || '').trim(),
    meta: (el.querySelector('.winputs-entry-meta')?.textContent || '').trim(),
  })));
}

test('start Work from a folder → snapshot recorded → edit the live folder → snapshot unchanged', { skip }, async () => {
  const folderId = seeded.folders.timely;
  const page = await newPage(1440, 900);

  // 1. Folder detail → the existing Work experience, folder as explicit input.
  await openComposerFromFolder(page, folderId);
  assert.equal(await textOf(page, '.work-input-chip .work-input-name'), 'Timely Rain');
  assert.match(await textOf(page, '.work-input-chip'), /live/);
  const listingBefore = await api(`/files?folder_id=${folderId}&limit=100`);
  const before = await api('/work');
  assert.ok(!(before.work || []).some((w) => w.genesis?.type === 'folder' && w.genesis?.ref === folderId),
    'opening the composer must not create (or start) a Work session');

  // instruction entry + workflow selection from the existing registry
  const wfOptions = await page.$$eval('.work-wf-pick option', (els) => els.map((o) => ({ value: o.value, label: o.textContent.trim() })));
  assert.ok(wfOptions.some((o) => o.value === 'working-draft'), `workflow registry not offered: ${JSON.stringify(wfOptions)}`);
  await page.select('.work-wf-pick', 'working-draft');
  await page.type('.work-new textarea', 'Read the sprint folder and propose the next step.');
  await page.evaluate(() => Array.from(document.querySelectorAll('.work-new-row button')).find((b) => /Start work/.test(b.textContent || '')).click());
  await page.waitForFunction(() => /^\/work\/work_/.test(location.pathname), { timeout: 15000 });
  const workId = await page.evaluate(() => location.pathname.split('/').pop());
  await settle(page);

  // 2. The session records the input snapshot.
  const started = await api(`/work/${workId}`);
  assert.equal(started.work.workflow, 'working-draft');
  assert.equal(started.work.genesis.type, 'folder');
  assert.equal(started.work.genesis.folder_id, folderId);
  assert.equal(started.inputs.folders[0].folder_id, folderId);
  assert.equal(started.inputs.frozen_at, null, 'not frozen until the agent picks it up');
  assert.equal(started.inputs.manifest.length, listingBefore.total, 'manifest lists every file in the folder');
  assert.deepEqual(started.inputs.manifest.map((e) => e.path).slice().sort(),
    started.inputs.manifest.map((e) => e.path), 'manifest is sorted by path');

  await page.waitForSelector('.winputs', { timeout: 8000 });
  assert.equal(await textOf(page, '.winputs-kicker'), 'Input snapshot');
  assert.match(await textOf(page, '.winputs-state'), /Recorded at start/);
  assert.equal(await textOf(page, '.winputs-folder-link'), '/Sprints/Timely Rain');
  const listedOpen = await expandManifest(page);
  assert.equal(listedOpen.length, started.inputs.manifest.length);
  assert.ok(listedOpen.some((e) => e.path === 'sprint-instructions.md'));

  // 3. Execution starts: the agent claims the action → the snapshot freezes.
  const claimRes = await fetch(`${base}/__claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workId }),
  });
  assert.equal(claimRes.status, 200, await claimRes.clone().text());
  await page.reload({ waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.winputs-state.frozen', { timeout: 8000 });
  assert.match(await textOf(page, '.winputs-state'), /Frozen/);
  const frozen = await api(`/work/${workId}`);
  assert.ok(frozen.inputs.frozen_at);
  assert.deepEqual(frozen.inputs.manifest, started.inputs.manifest, 'nothing changed before dispatch → same manifest');
  assert.equal(frozen.inputs.manifest_hash, started.inputs.manifest_hash);

  // 4. Edit the live folder: change a pinned file, add a new one.
  const pin = frozen.inputs.manifest.find((e) => e.path === 'sprint-instructions.md');
  const live = listingBefore.files.find((f) => f.id === pin.file_id);
  const edited = await api(`/files/${pin.file_id}/markdown`, {
    method: 'PUT', body: { content: '# Timely Rain — edited live\n\nChanged while work is underway.\n', base_version_id: live.current_version_id },
  });
  assert.notEqual(edited.version.id, pin.version_id);
  const added = await api('/files', {
    method: 'POST', body: { folder_id: folderId, filename: 'added-mid-work.md', content: '# Added while work is underway\n', mime: 'text/markdown' },
  });
  assert.ok(added.file.id);

  // 5. The snapshot is unchanged; the live folder has moved on and says so.
  await page.reload({ waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.winputs-changed', { timeout: 8000 });
  assert.match(await textOf(page, '.winputs-changed'), /live folder has changed/);
  const after = await api(`/work/${workId}`);
  assert.deepEqual(after.inputs.manifest, frozen.inputs.manifest, 'recorded manifest is byte-identical after live edits');
  assert.equal(after.inputs.manifest_hash, frozen.inputs.manifest_hash);
  assert.equal(after.inputs.frozen_at, frozen.inputs.frozen_at);
  assert.equal(after.inputs.live.changed, true);
  assert.equal(after.inputs.live.files, frozen.inputs.manifest.length + 1);
  // The pinned version is still readable at its recorded hash; the live file moved on.
  const pinnedContent = await (await fetch(`${base}/api/v1/files/${pin.file_id}/content?version=${pin.version_id}`)).text();
  assert.match(pinnedContent, /Ship the files experience|Timely Rain/);
  assert.notEqual(pinnedContent, edited.version.text ?? pinnedContent);
  assert.match(edited.file.content_hash, /^[0-9a-f]{64}$/);

  // 6. Creating/uploading a file never initiates agent execution.
  const evBefore = after.events.filter((e) => e.type === 'work.action').length;
  await api('/files', { method: 'POST', body: { folder_id: folderId, filename: 'another.md', content: '# Another\n', mime: 'text/markdown' } });
  const calm = await api(`/work/${workId}`);
  assert.equal(calm.events.filter((e) => e.type === 'work.action').length, evBefore, 'file activity created no work action');
  assert.equal(calm.activeAction?.id, after.activeAction?.id, 'no new dispatch was queued');
  assert.deepEqual(calm.inputs.manifest, frozen.inputs.manifest);

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('working from a folder from an existing session: add-input control, then frozen refuses', { skip }, async () => {
  const page = await newPage(1440, 900);
  // A session that started from a message (no folder): add a folder input in the thread.
  const created = await api('/work', { method: 'POST', body: { message: 'Summarize what is in this sprint folder.', idempotencyKey: 'browser-wff-add' } });
  const workId = created.work.id;
  await page.goto(`${base}/work/${workId}`, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.work-main', { timeout: 10000 });
  assert.equal(await page.$('.winputs'), null, 'a session with no inputs shows no snapshot panel yet');
  // no add control before any input exists: adding inputs mid-session is the API path
  await api(`/work/${workId}/inputs`, { method: 'POST', body: { folder_ids: [seeded.folders.timely] } });
  await page.reload({ waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.winputs-add', { timeout: 8000 });
  const inputs = (await api(`/work/${workId}`)).inputs;
  assert.equal(inputs.folders[0].folder_id, seeded.folders.timely);
  assert.ok(inputs.manifest.length >= 6);
  // the input added mid-session is visible in the thread as a system note too
  const note = await page.$$eval('.chat-note, .work-main', (els) => els.map((e) => e.textContent).join('\n'));
  assert.match(note, /Inputs updated for this session/);

  // once frozen the add control is gone and the API refuses new inputs
  const claimRes = await fetch(`${base}/__claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workId }) });
  assert.equal(claimRes.status, 200);
  await page.reload({ waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.winputs-state.frozen', { timeout: 8000 });
  assert.equal(await page.$('.winputs-add'), null, 'the add control is hidden once the snapshot is frozen');
  const refused = await fetch(`${base}/api/v1/work/${workId}/inputs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ folder_ids: [seeded.folders.reference] }),
  });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'inputs_frozen');
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('mobile 390: the folder composer and the input snapshot panel fit without sideways scroll', { skip }, async () => {
  const page = await newPage(390, 844);
  await openComposerFromFolder(page, seeded.folders.timely);
  const composer = await page.evaluate(() => {
    const chip = document.querySelector('.work-input-chip');
    const r = chip.getBoundingClientRect();
    const ta = document.querySelector('.work-new textarea');
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      chipRight: Math.round(r.right), vw: window.innerWidth,
      fontSize: parseFloat(getComputedStyle(ta).fontSize),
      clearSize: Math.round(document.querySelector('.work-input-clear').getBoundingClientRect().width),
    };
  });
  assert.equal(composer.overflowX, false, 'composer scrolls sideways at 390');
  assert.ok(composer.chipRight <= composer.vw, `input chip overflows: ${composer.chipRight} > ${composer.vw}`);
  assert.ok(composer.fontSize >= 16, `composer textarea is ${composer.fontSize}px (iOS zoom)`);
  assert.ok(composer.clearSize >= 44, `remove-input target is ${composer.clearSize}px`);

  await page.type('.work-new textarea', 'Review this folder.');
  await page.evaluate(() => Array.from(document.querySelectorAll('.work-new-row button')).find((b) => /Start work/.test(b.textContent || '')).click());
  await page.waitForFunction(() => /^\/work\/work_/.test(location.pathname), { timeout: 15000 });
  await page.waitForSelector('.winputs', { timeout: 8000 });
  await settle(page);
  const panel = await page.evaluate(() => {
    const el = document.querySelector('.winputs');
    const r = el.getBoundingClientRect();
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      panelRight: Math.round(r.right), vw: window.innerWidth,
      addInputFont: parseFloat(getComputedStyle(document.querySelector('.winputs-add input')).fontSize),
    };
  });
  assert.equal(panel.overflowX, false, 'work thread scrolls sideways at 390');
  assert.ok(panel.panelRight <= panel.vw, `input panel overflows: ${panel.panelRight} > ${panel.vw}`);
  assert.ok(panel.addInputFont >= 16, `add-input field is ${panel.addInputFont}px`);
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});
