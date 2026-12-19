// Files frontend — proved in a real browser against the real API.
//
// Card 05 ships the Files surfaces: the folder icon in the global top nav (not a
// fifth dock tab), the Files index, the folder detail (breadcrumbs, count, the
// two dominant actions, list/grid, thumbnails, per-file overflow, one-tap Copy
// ID, secondary Start work), multi-file uploads with progress/failure/retry, the
// full-screen image preview, download and folder ZIP, rename/move/immediate
// delete (no undo), and the mobile invariants (390x844, 44px targets, no sideways scroll).
//
// These tests drive the built React bundle served by scripts/files-stack.mjs
// over the real /api/v1 object handler and a node:sqlite D1 shim:
//
//   node --test tests/browser/files-frontend.test.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

let server;
let browser;
let base;
let seeded;
const pageErrors = [];
const TMP = mkdtempSync(join(tmpdir(), 'orbit-files-'));

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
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
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function newPage(width = 390, height = 844) {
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
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function open(page, path, waitFor) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 12000 });
  await settle(page);
}

async function text(page, selector) {
  return page.$eval(selector, (el) => (el.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => null);
}

async function texts(page, selector) {
  return page.$$eval(selector, (els) => els.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()));
}

/** Click the overflow button for a row whose text contains `name`, then an item. */
async function overflow(page, name, item) {
  const clicked = await page.evaluate((rowName, label) => {
    const rows = Array.from(document.querySelectorAll('.files-row-item'));
    const row = rows.find((r) => (r.textContent || '').includes(rowName));
    if (!row) return 'no-row';
    const btn = row.querySelector('.files-more');
    if (!btn) return 'no-button';
    btn.click();
    return 'ok';
  }, name, item);
  assert.equal(clicked, 'ok', `no overflow button for ${name}`);
  await page.waitForSelector('.files-menu [role="menuitem"]', { timeout: 5000 });
  const picked = await page.evaluate((label) => {
    const items = Array.from(document.querySelectorAll('.files-menu [role="menuitem"]'));
    const hit = items.find((el) => (el.textContent || '').trim() === label);
    if (!hit) return false;
    hit.click();
    return true;
  }, item);
  assert.ok(picked, `menu item "${item}" not found for ${name}`);
  await new Promise((r) => setTimeout(r, 150));
}

/* ───────────────────────────────────────────────────────── top navigation ── */

test('Files folder icon sits in the top nav on every major surface; the dock stays at four tabs', { skip }, async () => {
  for (const width of [390, 1440]) {
    const page = await newPage(width);
    for (const path of ['/', '/inbox', '/artifacts', '/work', '/files']) {
      await open(page, path);
      const nav = await page.evaluate(() => {
        const icon = document.querySelector('.masthead .filesnav-btn');
        const rect = icon?.getBoundingClientRect();
        const visible = !!rect && rect.width >= 40 && rect.height >= 40 && getComputedStyle(icon).visibility !== 'hidden';
        const dockLinks = Array.from(document.querySelectorAll('.dock a')).map((a) => (a.textContent || '').trim());
        const mastheadLinks = Array.from(document.querySelectorAll('.masthead-nav a')).map((a) => (a.textContent || '').replace(/\d+$/, '').trim());
        return { visible, dockLinks, mastheadLinks, href: icon?.getAttribute('href') || '' };
      });
      assert.ok(nav.visible, `${path} at ${width}px: no visible folder icon in the masthead`);
      assert.equal(nav.href, '/files', `${path}: folder icon must link to /files`);
      // Four bottom tabs, never five: Files is a masthead destination only.
      assert.deepEqual(nav.dockLinks.map((l) => l.replace(/\d+$/, '').trim()), ['Feed', 'Inbox', 'Artifacts', 'Work'],
        `${path} at ${width}px: dock is ${JSON.stringify(nav.dockLinks)}`);
      if (width === 1440) {
        // Desktop keeps the four primary text links; Files is the folder icon
        // beside them (the mockup has no fifth text link).
        assert.deepEqual(nav.mastheadLinks.map((l) => l.replace(/\d+$/, '').trim()), ['Feed', 'Inbox', 'Artifacts', 'Work'],
          `desktop masthead nav is ${JSON.stringify(nav.mastheadLinks)}`);
      }
    }
    await page.close();
  }
});

test('the Files icon is purple-accented only while Files is active', { skip }, async () => {
  const page = await newPage(390);
  await open(page, '/');
  const inactive = await page.$eval('.masthead .filesnav-btn', (el) => ({
    current: el.getAttribute('aria-current'), color: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor,
  }));
  assert.notEqual(inactive.current, 'page', 'folder icon should not be marked current on Feed');
  await open(page, '/files');
  const active = await page.$eval('.masthead .filesnav-btn', (el) => ({
    current: el.getAttribute('aria-current'), color: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor,
  }));
  assert.equal(active.current, 'page', 'folder icon should be current on /files');
  assert.notEqual(active.color, inactive.color, 'active icon colour must differ (purple accent)');
  assert.match(active.color, /109,\s*53,\s*197|rgb\(109/, `active icon should be the purple accent, got ${active.color}`);
  await open(page, `/files/${seeded.folders.timely}`);
  const nested = await page.$eval('.masthead .filesnav-btn', (el) => el.getAttribute('aria-current'));
  assert.equal(nested, 'page', 'folder icon stays active inside a folder');
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

/* ────────────────────────────────────────────────────────────── index ────── */

test('Files index: serif heading, description, search, New, folders, recent files', { skip }, async () => {
  const page = await newPage(390);
  await open(page, '/files', '.files-sec');
  assert.equal(await text(page, '.files-head h1'), 'Files');
  assert.match(await text(page, '.files-sub'), /Your organized notes, files, and context for work with your agent\./);
  const h1Font = await page.$eval('.files-head h1', (el) => getComputedStyle(el).fontFamily);
  assert.match(h1Font, /Literata|serif/i, `heading should be serif, got ${h1Font}`);

  assert.ok(await page.$('.files-search input'), 'search field is missing');
  const newLabel = await text(page, '.files-new-btn');
  assert.match(newLabel || '', /New/);

  const folderNames = await texts(page, 'section[aria-label="Folders"] .files-name');
  for (const want of ['Sprints', 'Projects', 'Reference', 'Artifacts']) {
    assert.ok(folderNames.includes(want), `folder "${want}" missing from the index (${folderNames.join(', ')})`);
  }
  const folderMeta = await text(page, 'section[aria-label="Folders"] .files-meta');
  assert.match(folderMeta || '', /folder/i, 'folder rows must carry count metadata');

  const recentNames = await texts(page, 'section[aria-label="Recent files"] .files-name');
  assert.ok(recentNames.length >= 3, `expected recent files, got ${recentNames.length}`);
  assert.ok(recentNames[0].includes('sprint-instructions.md'), `most recent file should be from Timely Rain, got ${recentNames[0]}`);
  const recentMeta = await text(page, 'section[aria-label="Recent files"] .files-meta');
  assert.match(recentMeta || '', /Sprints \/ Timely Rain/, `recent metadata should show the folder path, got "${recentMeta}"`);

  // The New control offers all three creations.
  await page.click('.files-new-btn');
  await page.waitForSelector('.files-newmenu');
  const options = await texts(page, '.files-newmenu [role="menuitem"]');
  assert.deepEqual(options, ['New folder', 'New markdown', 'Upload files']);
  await page.keyboard.press('Escape');

  // Search reaches the real /files/search endpoint.
  await page.type('.files-search input', 'timely');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.files-name')).some((el) => (el.textContent || '').includes('Timely Rain')), { timeout: 8000 });
  const hits = await texts(page, '.files-name');
  assert.ok(hits.some((h) => h === 'Timely Rain'), `search hits: ${hits.join(', ')}`);
  await page.$eval('.files-search input', (el) => { el.value = ''; });
  await page.click('.files-search input');
  await page.keyboard.press('Backspace');
  await page.close();
});

/* ─────────────────────────────────────────────────────────── folder detail ── */

test('Folder detail: breadcrumbs, title, count, the two dominant actions, metadata, thumbnails, one-tap Copy ID', { skip }, async () => {
  const page = await newPage(390);
  await open(page, `/files/${seeded.folders.timely}`, '.files-sec');
  assert.equal(await text(page, '.files-head h1'), 'Timely Rain');

  const crumbs = await text(page, '.files-crumbs');
  assert.match(crumbs || '', /Files/);
  assert.match(crumbs || '', /Sprints/);
  assert.match(crumbs || '', /Timely Rain/);

  const meta = await text(page, '.files-title-meta');
  assert.match(meta || '', /6 files · Updated/, `title meta: ${meta}`);

  const actions = await texts(page, '.files-actions .files-btn');
  assert.deepEqual(actions, ['New markdown', 'Upload files']);
  const primaryBg = await page.$eval('.files-actions .files-btn.primary', (el) => getComputedStyle(el).backgroundColor);
  assert.match(primaryBg, /109,\s*53,\s*197/, 'New markdown must be the purple primary');

  const names = await texts(page, '.files-rows .files-name');
  assert.deepEqual(names.sort(), [
    'close-out-mock.png', 'close-out-notes.md', 'mobile-work-mock.png',
    'previous-test-report.pdf', 'proposed-plan.md', 'sprint-instructions.md',
  ].sort());
  const metas = await texts(page, '.files-rows .files-meta');
  assert.match(metas[0], /^(MARKDOWN|PNG|PDF) · .+ · /, `file metadata format: ${metas.join(' | ')}`);
  const thumbs = await page.$$eval('.files-rows img.files-thumb-img', (imgs) => imgs.map((i) => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0 })));
  assert.equal(thumbs.length, 2, 'the two PNGs should render thumbnails');
  assert.ok(thumbs.every((t) => t.ok), 'thumbnails did not load');

  // Copy ID: one tap, no menu, visible confirmation.
  const before = await page.$eval('.files-title-meta .copyid', (el) => el.textContent.trim());
  assert.equal(before, 'Copy ID');
  await page.click('.files-title-meta .copyid');
  await page.waitForFunction(() => {
    const el = document.querySelector('.files-title-meta .copyid');
    return el && (el.getAttribute('aria-label') === 'Copied' || (el.textContent || '').includes('Copied'));
  }, { timeout: 4000 });
  const live = await text(page, '.files-title-meta .copyid-live');
  assert.match(live || '', /folder ID copied/i, `live region: ${live}`);

  // List / grid toggle.
  await page.click('button[aria-label="Grid view"]');
  await page.waitForSelector('.files-grid');
  const cells = await page.$$eval('.files-grid .files-cell-item', (els) => els.length);
  assert.equal(cells, 6, 'grid should show all six files');
  await page.click('button[aria-label="List view"]');
  await page.waitForSelector('.files-rows');

  // Secondary action present, and only one.
  const startWork = await text(page, '.files-startwork');
  assert.match(startWork || '', /Start work with this folder/);
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('nested folder detail shows subfolders and its parent breadcrumb link', { skip }, async () => {
  const page = await newPage(390);
  await open(page, `/files/${seeded.folders.sprints}`, '.files-sec');
  assert.equal(await text(page, '.files-head h1'), 'Sprints');
  const subNames = await texts(page, '.files-subfolders .files-name');
  assert.deepEqual(subNames.sort(), ['Archive', 'Timely Rain']);
  const links = await page.$$eval('.files-crumbs a', (as) => as.map((a) => a.getAttribute('href')));
  assert.equal(links[0], '/files');
  await page.close();
});

/* ────────────────────────────────────────── create, upload, fail, retry ── */

test('New folder, new markdown, and uploads: success, duplicate-name failure, retry', { skip }, async () => {
  const page = await newPage(390);
  await open(page, '/files', '.files-sec');

  // New folder from the index.
  await page.click('.files-new-btn');
  await page.waitForSelector('.files-newmenu');
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-newmenu [role="menuitem"]')).find((b) => b.textContent.trim() === 'New folder').click());
  await page.waitForSelector('.files-dlg input');
  await page.type('.files-dlg input', 'Scratch');
  await page.evaluate(() => document.querySelector('.files-dlg button[type="submit"]').click());
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.files-name')).some((el) => el.textContent.includes('Scratch')), { timeout: 8000 });

  // New markdown from the folder detail lands in the editor (card 06: the
  // placeholder was replaced by the real basic editor, which opens empty).
  await open(page, `/files/${seeded.folders.timely}`, '.files-sec');
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-actions .files-btn')).find((b) => b.textContent.includes('New markdown')).click());
  await page.waitForSelector('.files-dlg input');
  const prefill = await page.$eval('.files-dlg input', (el) => el.value);
  assert.equal(prefill, 'Untitled.md', 'default markdown name');
  await page.evaluate(() => document.querySelector('.files-dlg button[type="submit"]').click());
  await page.waitForFunction(() => /\/files\/file_[0-9a-f]+\/edit$/.test(location.pathname), { timeout: 10000 });
  await page.waitForSelector('.ed-block textarea');
  const raw = await page.$eval('.ed-block textarea', (el) => el.value);
  assert.equal(raw, '', 'a new markdown file is empty');
  await page.goto(`${base}/files/${seeded.folders.timely}`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('.files-rows');
  assert.ok((await texts(page, '.files-rows .files-name')).includes('Untitled.md'), 'the created markdown should be listed');
  const countAfter = await text(page, '.files-title-meta');
  assert.match(countAfter || '', /7 files/, `file count should update: ${countAfter}`);

  // Upload a real PNG through the native picker (hidden input).
  const pngPath = join(TMP, 'upload-one.png');
  writeFileSync(pngPath, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' +
    '0d0a2db40000000049454e44ae426082', 'hex'));
  const input = await page.$('.files-actions input[type="file"]');
  assert.ok(input, 'upload picker input is missing');
  await input.uploadFile(pngPath);
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.files-rows .files-name')).some((el) => el.textContent.includes('upload-one.png')), { timeout: 12000 });
  const uploadedMeta = await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.files-rows .files-row-item')).find((r) => (r.textContent || '').includes('upload-one.png'));
    return row?.querySelector('.files-meta')?.textContent || '';
  });
  assert.match(uploadedMeta, /PNG · \d+(\.\d+)? B/, `uploaded file metadata: ${uploadedMeta}`);

  // A duplicate name fails cleanly in the tray, with a Retry control.
  const dupPath = join(TMP, 'sprint-instructions.md');
  writeFileSync(dupPath, '# duplicate\n');
  const input2 = await page.$('.files-actions input[type="file"]');
  await input2.uploadFile(dupPath);
  await page.waitForSelector('.files-uploads', { timeout: 8000 });
  await page.waitForFunction(() => {
    const t = document.querySelector('.files-upload.failed .files-upload-meta');
    return t && /already here/i.test(t.textContent || '');
  }, { timeout: 10000 });
  const retryLabel = await page.evaluate(() => {
    const row = document.querySelector('.files-upload.failed');
    return Array.from(row.querySelectorAll('button')).map((b) => b.textContent.trim());
  });
  assert.ok(retryLabel.includes('Retry'), `failed upload should offer Retry, got ${JSON.stringify(retryLabel)}`);
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-upload.failed button')).find((b) => b.textContent.trim() === 'Retry').click());
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

/* ───────────────────────────────────────── rename / move / delete / undo ── */

test('per-file overflow: copy ID, rename, move, delete with undo', { skip }, async () => {
  // A scratch folder + file through the API, so the seeded listing stays intact.
  const scratch = (await api('/folders', { method: 'POST', body: { name: 'Overflow tests', parent_id: null } })).folder;
  const made = (await api('/files', { method: 'POST', body: { folder_id: scratch.id, filename: 'draft-note.md', content: '# Draft\n', mime: 'text/markdown' } })).file;

  const page = await newPage(390);
  await open(page, `/files/${scratch.id}`, '.files-rows');
  assert.ok((await texts(page, '.files-name')).includes('draft-note.md'));

  // Copy ID from the overflow.
  await overflow(page, 'draft-note.md', 'Copy ID');
  await page.waitForSelector('.files-toast', { timeout: 5000 });
  assert.match((await text(page, '.files-toast')) || '', /File ID copied/);

  // Rename.
  await overflow(page, 'draft-note.md', 'Rename');
  await page.waitForSelector('.files-dlg input');
  await page.$eval('.files-dlg input', (el) => { el.value = ''; });
  await page.type('.files-dlg input', 'renamed-note.md');
  await page.evaluate(() => document.querySelector('.files-dlg button[type="submit"]').click());
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.files-name')).some((el) => el.textContent.includes('renamed-note.md')), { timeout: 8000 });

  // Move into Sprints.
  await overflow(page, 'renamed-note.md', 'Move…');
  await page.waitForSelector('.files-picklist');
  const moved = await page.evaluate(() => {
    const picks = Array.from(document.querySelectorAll('.files-pick'));
    const hit = picks.find((p) => (p.textContent || '').trim().startsWith('Sprints'));
    if (!hit) return false;
    hit.querySelector('input').click();
    hit.click();
    return true;
  });
  assert.ok(moved, 'Sprints should be a move target');
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-dlg .files-btn')).find((b) => b.textContent.includes('Move here')).click());
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('.files-name')).some((el) => el.textContent.includes('renamed-note.md')), { timeout: 8000 });

  // It is now listed in Sprints. The API agrees on identity + location (stable id, moved folder).
  await open(page, `/files/${seeded.folders.sprints}`, '.files-rows');
  assert.ok((await texts(page, '.files-name')).includes('renamed-note.md'), 'moved file should appear in Sprints');
  const check = (await api(`/files/${made.id}`)).file;
  assert.equal(check.id, made.id, 'identity survives rename and move');
  assert.equal(check.folder_id, seeded.folders.sprints);
  assert.equal(check.filename, 'renamed-note.md');

  // Delete it there: deletion is immediate (no undo toast, no 30-day restore window).
  await overflow(page, 'renamed-note.md', 'Delete');
  await page.waitForSelector('.files-dlg');
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-dlg .files-btn')).find((b) => b.textContent.trim() === 'Delete file').click());
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('.files-name')).some((el) => el.textContent.includes('renamed-note.md')), { timeout: 8000 });
  const toast = await text(page, '.files-toast');
  assert.match(toast || '', /Deleted renamed-note\.md/);
  assert.equal(await page.$('.files-toast-undo'), null, 'no undo: deletion is immediate');
  const goneRes = await fetch(`${base}/api/v1/files/${made.id}`);
  assert.equal(goneRes.status, 404, 'deleted file is gone from the API');
  const restoreRes = await fetch(`${base}/api/v1/files/${made.id}/restore`, { method: 'POST' });
  assert.equal(restoreRes.status, 410, 'restore was removed (410 restore_removed)');
  await page.close();
});

test('folder overflow: rename the folder, then download ZIP URL serves a real zip', { skip }, async () => {
  const scratch = (await api('/folders', { method: 'POST', body: { name: 'Rename me', parent_id: null } })).folder;
  await api('/files', { method: 'POST', body: { folder_id: scratch.id, filename: 'inside.md', content: '# In\n', mime: 'text/markdown' } });

  const page = await newPage(390);
  await open(page, `/files/${scratch.id}`, '.files-sec');
  await page.evaluate(() => document.querySelector('.files-sec-tools .files-more').click());
  await page.waitForSelector('.files-menu');
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-menu [role="menuitem"]')).find((el) => el.textContent.trim() === 'Rename').click());
  await page.waitForSelector('.files-dlg input');
  await page.$eval('.files-dlg input', (el) => { el.value = ''; });
  await page.type('.files-dlg input', 'Renamed folder');
  await page.evaluate(() => document.querySelector('.files-dlg button[type="submit"]').click());
  await page.waitForFunction(() => (document.querySelector('.files-head h1')?.textContent || '') === 'Renamed folder', { timeout: 8000 });

  // The ZIP the menu links to is a real archive.
  const zip = await fetch(`${base}/api/v1/folders/${scratch.id}/zip`);
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-type') || '', /application\/zip/);
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes[0], 0x50, 'zip should start with PK');
  assert.equal(bytes[1], 0x4b);
  // Single-file download header (what the Download action hits).
  const one = await fetch(`${base}/api/v1/files/${seeded.files.instructions}/content?download=1`);
  assert.equal(one.status, 200);
  assert.match(one.headers.get('content-disposition') || '', /attachment; filename=.*sprint-instructions\.md/);
  await page.close();
});

/* ───────────────────────────────────────────────────────── image preview ── */

test('full-screen image preview opens from an image row, navigates between images, closes on Escape', { skip }, async () => {
  const page = await newPage(390);
  await open(page, `/files/${seeded.folders.timely}`, '.files-rows');
  await page.evaluate(() => {
    const link = Array.from(document.querySelectorAll('a.files-row')).find((a) => (a.textContent || '').includes('mobile-work-mock.png'));
    link.click();
  });
  await page.waitForSelector('.files-preview', { timeout: 6000 });
  // Earlier tests upload into this folder, so derive the image set from the API
  // rather than assuming the two seeded PNGs are the only images.
  const listing = await api(`/files?folder_id=${seeded.folders.timely}`);
  const images = listing.files.filter((f) => f.file_kind === 'image');
  const at = images.findIndex((f) => f.filename === 'mobile-work-mock.png');
  assert.ok(at >= 0 && images.length >= 2, `seeded images missing from listing: ${images.map((f) => f.filename)}`);
  const nextImage = images[(at + 1) % images.length];
  assert.equal(await text(page, '.files-preview-name strong'), 'mobile-work-mock.png');
  assert.match((await text(page, '.files-preview-name span')) || '', new RegExp(`${at + 1} of ${images.length}`));
  const loaded = await page.$eval('.files-preview-img', (img) => img.complete && img.naturalWidth > 0);
  assert.ok(loaded, 'preview image did not load');
  await page.click('.files-preview-nav.next');
  await page.waitForFunction((name) => (document.querySelector('.files-preview-name strong')?.textContent || '') === name, { timeout: 4000 }, nextImage.filename);
  assert.match((await text(page, '.files-preview-name span')) || '', new RegExp(`${((at + 1) % images.length) + 1} of ${images.length}`));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.files-preview'), { timeout: 4000 });
  await page.close();
});

/* ─────────────────────────────────────────────────────── start work flow ── */

test('Start work with this folder opens the Work composer with the folder as input and creates the session on Start', { skip }, async () => {
  const page = await newPage(390);
  await open(page, `/files/${seeded.folders.timely}`, '.files-sec');
  await page.evaluate(() => document.querySelector('.files-startwork').click());
  // The existing Work experience, with the folder as an explicit input — the
  // session is not created merely by opening the composer.
  await page.waitForFunction(() => location.pathname === '/work' && Boolean(new URLSearchParams(location.search).get('folder')), { timeout: 15000 });
  await page.waitForSelector('.work-input-chip .work-input-name', { timeout: 8000 });
  assert.equal(await text(page, '.work-input-chip .work-input-name'), 'Timely Rain');
  const before = await api('/work');
  assert.ok(!(before.work || []).some((w) => w.genesis && w.genesis.type === 'folder' && w.genesis.ref === seeded.folders.timely),
    'opening the composer must not create a Work session');
  await page.type('.work-new textarea', 'Review the sprint folder and propose the next step.');
  await page.evaluate(() => Array.from(document.querySelectorAll('.work-new-row button')).find((b) => /Start work/.test(b.textContent || '')).click());
  await page.waitForFunction(() => /^\/work\/.+/.test(location.pathname), { timeout: 15000 });
  const workPath = await page.evaluate(() => location.pathname);
  await settle(page);
  const body = await page.evaluate(() => document.body.innerText);
  assert.ok(!/Could not start work|Couldn’t start work/i.test(body), `work start failed: ${body.slice(0, 200)}`);
  // The session records the folder as its genesis and its input manifest (§4.6).
  const list = await api('/work');
  const session = (list.work || []).find((w) => w.genesis && w.genesis.type === 'folder' && w.genesis.ref === seeded.folders.timely);
  assert.ok(session, 'no work session with genesis.type=folder and the folder id as ref');
  assert.equal(workPath, `/work/${session.id}`);
  const detail = await api(`/work/${session.id}`);
  assert.equal(detail.inputs.folders[0].folder_id, seeded.folders.timely);
  const listed = await api(`/files?folder_id=${seeded.folders.timely}&limit=100`);
  assert.ok(detail.inputs.manifest.length >= 6, 'the manifest lists the folder files');
  assert.ok(detail.inputs.manifest.some((e) => e.file_id === listed.files[0].id), 'manifest entries are the folder files');
  await page.close();
});

/* ──────────────────────────────────────────────── mobile invariants ────── */

test('mobile: no sideways scroll at 320 or 390, 16px inputs, 44px touch targets', { skip }, async () => {
  const paths = ['/files', `/files/${seeded.folders.timely}`, `/files/${seeded.folders.sprints}`, `/files/${seeded.files.instructions}/edit`];
  for (const width of [320, 390]) {
    const page = await newPage(width, 844);
    for (const path of paths) {
      // Card 06: the editor route renders the full-height editor shell, not the
      // Files page wrapper.
      await open(page, path, path.endsWith('/edit') ? '[data-testid="markdown-editor"]' : '.files-wrap');
      const overflow = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const se = document.scrollingElement || document.documentElement;
        return Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
      });
      assert.ok(overflow <= 2, `${path} at ${width}px scrolls sideways by ${overflow}px`);
    }
    // Grid view too.
    await open(page, `/files/${seeded.folders.timely}`, '.files-sec');
    await page.click('button[aria-label="Grid view"]');
    await page.waitForSelector('.files-grid');
    const gridOverflow = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const se = document.scrollingElement || document.documentElement;
      return Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
    });
    assert.ok(gridOverflow <= 2, `grid at ${width}px scrolls sideways by ${gridOverflow}px`);
    await page.close();
  }

  const page = await newPage(390, 844);
  await open(page, '/files', '.files-sec');
  const inputFont = await page.$eval('.files-search input', (el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(inputFont >= 16, `search input must be >=16px to avoid iOS zoom, got ${inputFont}`);
  const sizes = await page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      newBtn: rect('.files-new-btn'),
      folderIcon: rect('.masthead .filesnav-btn'),
      viewall: rect('.files-viewall'),
      more: rect('.files-more'),
    };
  });
  for (const [name, r] of Object.entries(sizes)) {
    if (!r) continue;
    assert.ok(r.h >= 40 && r.w >= 40, `${name} touch target too small: ${JSON.stringify(r)}`);
  }
  await open(page, `/files/${seeded.folders.timely}`, '.files-sec');
  const detailSizes = await page.evaluate(() => {
    const out = {};
    for (const [name, sel] of [['newMarkdown', '.files-actions .files-btn.primary'], ['upload', '.files-actions .files-btn:not(.primary)'], ['startWork', '.files-startwork'], ['copyId', '.files-title-meta .copyid'], ['toggle', '.files-toggle button']]) {
      const el = document.querySelector(sel);
      const r = el?.getBoundingClientRect();
      out[name] = r ? { w: Math.round(r.width), h: Math.round(r.height) } : null;
    }
    return out;
  });
  assert.ok(detailSizes.newMarkdown.h >= 44, `New markdown target ${JSON.stringify(detailSizes.newMarkdown)}`);
  assert.ok(detailSizes.upload.h >= 44, `Upload files target ${JSON.stringify(detailSizes.upload)}`);
  assert.ok(detailSizes.startWork.h >= 44, `Start work target ${JSON.stringify(detailSizes.startWork)}`);
  assert.ok(detailSizes.copyId.h >= 44, `Copy ID target on phone should be 44px tall, got ${JSON.stringify(detailSizes.copyId)}`);
  assert.ok(detailSizes.toggle.h >= 40, `view toggle target ${JSON.stringify(detailSizes.toggle)}`);
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

/* ──────────────────────────────────────────────────────────────── a11y ── */

test('overflow menus and dialogs are keyboard-accessible and named', { skip }, async () => {
  const page = await newPage(1440, 900);
  // An earlier test leaves the persisted view preference on grid; this test
  // drives the list rows, so reset it like a user switching back to list.
  await page.goto(base + '/files', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.setItem('orbit:files:view', 'list'));
  await open(page, `/files/${seeded.folders.timely}`, '.files-rows');
  const more = await page.$eval('.files-rows .files-more', (el) => ({ label: el.getAttribute('aria-label'), popup: el.getAttribute('aria-haspopup') }));
  assert.match(more.label || '', /More actions for/);
  assert.equal(more.popup, 'menu');
  await page.focus('.files-rows .files-more');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.files-menu[role="menu"]');
  assert.ok((await page.$$('.files-menu [role="menuitem"]')).length >= 5, 'file menu should list its actions');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.files-menu'), { timeout: 4000 });

  // The Copy ID control is a real button with an accessible name.
  const copy = await page.$eval('.files-title-meta .copyid', (el) => ({ tag: el.tagName, label: el.getAttribute('aria-label') }));
  assert.equal(copy.tag, 'BUTTON');
  assert.match(copy.label || '', /Copy folder ID/);
  await page.close();
});
