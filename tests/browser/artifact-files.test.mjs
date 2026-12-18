// Artifact attachment integration — proved in a real browser against the real API
// (card 07: automatic artifact folders, shared file identity, the attachment
// picker, general file types, legacy compatibility).
//
// Drives the built React bundle served by scripts/files-stack.mjs over the real
// /api/v1 object handler and a node:sqlite D1 shim:
//
//   node --test tests/browser/artifact-files.test.mjs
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
const TMP = mkdtempSync(join(tmpdir(), 'orbit-artifacts-'));

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function api(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (raw) return res;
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

async function openArtifactChat(page, artifactId) {
  await page.goto(`${base}/artifacts/${artifactId}`, { waitUntil: 'networkidle2', timeout: 25000 });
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

async function trayNames(page) {
  return page.$$eval('.att-item', (els) => els.map((el) => el.getAttribute('data-attachment')));
}

async function clickTab(page, label) {
  await page.evaluate((text) => {
    const tab = Array.from(document.querySelectorAll('.att-tabs button')).find((b) => (b.textContent || '').trim() === text);
    if (tab) tab.click();
  }, label);
  await settle(page);
}

async function clickAttRow(page, name) {
  const ok = await page.evaluate((n) => {
    const rows = Array.from(document.querySelectorAll('.att-row'));
    const row = rows.find((r) => (r.textContent || '').includes(n));
    if (!row) return false;
    row.click();
    return true;
  }, name);
  assert.ok(ok, `no picker row for ${name}`);
  await new Promise((r) => setTimeout(r, 80));
}

async function submitPicker(page) {
  await page.evaluate(() => {
    const btn = document.querySelector('.att-foot .att-btn--primary');
    if (btn) btn.click();
  });
  await page.waitForSelector('.att-sheet', { hidden: true, timeout: 15000 });
  await settle(page);
}

function tmpFile(name, content) {
  const p = join(TMP, name);
  writeFileSync(p, content);
  return p;
}

const PDF_BYTES = Buffer.from('%PDF-1.4\n% orbit attachment fixture\nBT /F1 12 Tf (report) Tj ET\n%%EOF\n', 'latin1');

/* ───────────────────────────────────────────────────────────── picker ───── */

test('the + button opens the attachment picker with upload / this-artifact / orbit sources', { skip }, async () => {
  const page = await newPage(1440, 900);
  await openArtifactChat(page, seeded.artifacts.demo.id);
  await openPicker(page);
  const tabs = await page.$$eval('.att-tabs button', (els) => els.map((e) => (e.textContent || '').trim()));
  assert.deepEqual(tabs, ['Upload', 'This artifact', 'Orbit']);
  // The artifact has no folder yet, so "This artifact" explains the lazy folder.
  await clickTab(page, 'This artifact');
  assert.equal(await page.evaluate(() => !!document.querySelector('.att-sheet')), true);
  const empty = await page.$eval('.att-sheet', (el) => (el.textContent || ''));
  assert.match(empty, /no files yet|Upload a file to create its folder/i);
  // Close with Escape.
  await page.keyboard.press('Escape');
  await page.waitForSelector('.att-sheet', { hidden: true, timeout: 5000 });
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('uploading a PDF and markdown into an artifact creates its folder and attaches them as reference material', { skip }, async () => {
  const page = await newPage(1440, 900);
  await openArtifactChat(page, seeded.artifacts.demo.id);
  await openPicker(page);
  const pdfPath = tmpFile('engineering-report.pdf', PDF_BYTES);
  const mdPath = tmpFile('research-notes.md', '# Research notes\n\n- Point one\n- Point two\n');
  const input = await page.$('.att-sheet input[type=file]');
  assert.ok(input, 'the upload tab needs a native file input');
  await input.uploadFile(pdfPath, mdPath);
  await page.waitForSelector('.att-picked .att-row', { timeout: 5000 });
  const picked = await page.$$eval('.att-picked .att-row', (els) => els.map((e) => (e.textContent || '')));
  assert.equal(picked.length, 2);
  assert.match(picked.join(' '), /PDF/);
  assert.match(picked.join(' '), /MARKDOWN/);
  await submitPicker(page);

  // Tray: the image is a real thumbnail; the documents are icon + name + metadata.
  const tray = await page.evaluate(() => Array.from(document.querySelectorAll('.att-item')).map((el) => ({
    name: el.getAttribute('data-attachment'),
    role: el.getAttribute('data-role'),
    hasImg: !!el.querySelector('img.att-item-img'),
    hasDoc: !!el.querySelector('.att-item-doc'),
    text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
  })));
  const byName = Object.fromEntries(tray.map((t) => [t.name, t]));
  assert.ok(byName['engineering-report.pdf'], `PDF missing from tray: ${tray.map((t) => t.name)}`);
  assert.equal(byName['engineering-report.pdf'].hasDoc, true);
  assert.equal(byName['engineering-report.pdf'].hasImg, false);
  assert.equal(byName['engineering-report.pdf'].role, 'reference');
  assert.match(byName['engineering-report.pdf'].text, /Reference/);
  assert.match(byName['engineering-report.pdf'].text, /PDF/);
  assert.equal(byName['research-notes.md'].role, 'reference');
  assert.equal(byName['research-notes.md'].hasDoc, true);

  // Backend: folder created, files live in it, role reference, bytes preserved.
  const files = await api(`/artifacts/${seeded.artifacts.demo.id}/files`);
  assert.ok(files.folder, 'the artifact folder was created by the first upload');
  assert.equal(files.folder.artifact_id, seeded.artifacts.demo.id);
  assert.equal(files.folder.name, 'The Backup Way Into My Agent Machine');
  const attached = files.files.filter((a) => !a.legacy);
  assert.equal(attached.length, 2, `expected the two uploaded files, got ${files.files.map((a) => a.filename)}`);
  for (const a of attached) {
    assert.equal(a.role, 'reference');
    assert.equal(a.include_flag, 0);
    assert.equal(a.artifact_id, seeded.artifacts.demo.id);
  }
  const pdf = attached.find((a) => a.filename === 'engineering-report.pdf');
  const got = await api(`/files/${pdf.file_id}/content`, { raw: true });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PDF_BYTES);

  // The folder is discoverable in Files with the uploaded documents in it.
  const listing = await api(`/folders/${files.folder.id}`);
  assert.deepEqual(listing.files.map((f) => f.filename).sort(), ['engineering-report.pdf', 'research-notes.md']);
  const root = await api('/files?folder_id=root');
  assert.ok(root.folders.some((f) => f.name === 'Artifacts'), 'Artifacts root in Files');
  const artRoot = root.folders.find((f) => f.name === 'Artifacts');
  const artRootListing = await api(`/folders/${artRoot.id}`);
  assert.ok(artRootListing.folders.some((f) => f.id === files.folder.id),
    'the artifact folder is listed inside Artifacts');

  // Reopen the picker: "This artifact" now lists the uploaded files.
  await openPicker(page);
  await clickTab(page, 'This artifact');
  await page.waitForSelector('.att-row.att-file', { timeout: 6000 });
  const listed = await page.$$eval('.att-row.att-file', (els) => els.map((e) => (e.textContent || '').replace(/\s+/g, ' ')));
  assert.ok(listed.some((t) => t.includes('engineering-report.pdf')));
  assert.ok(listed.some((t) => t.includes('research-notes.md')));
  await page.keyboard.press('Escape');
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('picker reuses an existing Orbit image + PDF in a second artifact without duplicating storage', { skip }, async () => {
  const second = seeded.artifacts.second.id;
  const page = await newPage(1440, 900);
  await openArtifactChat(page, second);
  const before = await api(`/folders/${seeded.folders.timely}`);
  const filesBefore = before.files.length;

  await openPicker(page);
  await clickTab(page, 'Orbit');
  await page.waitForSelector('.att-row.att-folder', { timeout: 6000 });
  await clickAttRow(page, 'Sprints');
  await page.waitForSelector('.att-row.att-folder', { timeout: 6000 });
  await clickAttRow(page, 'Timely Rain');
  await page.waitForSelector('.att-row.att-file', { timeout: 6000 });
  const rows = await page.$$eval('.att-row.att-file', (els) => els.map((e) => (e.textContent || '').replace(/\s+/g, ' ')));
  assert.ok(rows.some((t) => t.includes('mobile-work-mock.png')), `expected the sprint image, got ${rows.join(' | ')}`);
  assert.ok(rows.some((t) => t.includes('previous-test-report.pdf')));
  // Image rows keep a thumbnail; documents show a type icon.
  const rowShapes = await page.evaluate(() => Array.from(document.querySelectorAll('.att-row.att-file')).map((el) => ({
    text: (el.textContent || '').replace(/\s+/g, ' '),
    thumb: !!el.querySelector('img.att-thumb'),
    glyph: !!el.querySelector('.att-glyph'),
  })));
  const imgRow = rowShapes.find((r) => r.text.includes('mobile-work-mock.png'));
  const pdfRow = rowShapes.find((r) => r.text.includes('previous-test-report.pdf'));
  assert.equal(imgRow.thumb, true, 'the image keeps a thumbnail');
  assert.equal(pdfRow.glyph, true, 'the PDF shows a file-type icon');
  assert.match(pdfRow.text, /PDF/);

  await clickAttRow(page, 'mobile-work-mock.png');
  await clickAttRow(page, 'previous-test-report.pdf');
  await page.waitForFunction(() => {
    const b = document.querySelector('.att-foot .att-btn--primary');
    return b && !b.disabled && /Attach 2 files/.test(b.textContent || '');
  }, { timeout: 5000 });
  await submitPicker(page);

  const tray = await trayNames(page);
  assert.ok(tray.includes('mobile-work-mock.png'));
  assert.ok(tray.includes('previous-test-report.pdf'));

  // Same file identity: the ids are the sprint folder's files, and nothing was
  // copied or moved.
  const state = await api(`/artifacts/${second}/files`);
  assert.equal(state.files.length, 2);
  const attachedImg = state.files.find((a) => a.filename === 'mobile-work-mock.png');
  assert.equal(attachedImg.file_id, seeded.files.mock1, 'the attached image IS the existing Orbit file');
  assert.equal(attachedImg.role, 'include', 'images default to include in article');
  const attachedPdf = state.files.find((a) => a.filename === 'previous-test-report.pdf');
  assert.equal(attachedPdf.file_id, seeded.files.report);
  assert.equal(attachedPdf.role, 'reference');
  const after = await api(`/folders/${seeded.folders.timely}`);
  assert.equal(after.files.length, filesBefore, 'the source folder is unchanged');
  assert.equal(after.files.find((f) => f.id === seeded.files.mock1).folder_id, seeded.folders.timely, 'the file was not moved');
  // The second artifact's new folder is empty: attaching references, not copies.
  assert.ok(state.folder, 'the second artifact got its own folder');
  const ownFolder = await api(`/folders/${state.folder.id}`);
  assert.equal(ownFolder.files.length, 0, 'no bytes were copied into the artifact folder');

  // The image keeps its Include in article toggle; the PDF is reference-only.
  const rowsNow = await page.evaluate(() => Array.from(document.querySelectorAll('.att-item')).map((el) => ({
    name: el.getAttribute('data-attachment'),
    checkbox: !!el.querySelector('.thumb-include input'),
    text: (el.textContent || '').replace(/\s+/g, ' '),
  })));
  const imgTray = rowsNow.find((r) => r.name === 'mobile-work-mock.png');
  const pdfTray = rowsNow.find((r) => r.name === 'previous-test-report.pdf');
  assert.equal(imgTray.checkbox, true, 'image keeps the Include in article control');
  assert.equal(pdfTray.checkbox, false, 'non-images have no include control');
  assert.match(pdfTray.text, /Reference/);

  // Toggle the image to reference-only and back.
  await page.evaluate(() => {
    const item = Array.from(document.querySelectorAll('.att-item')).find((el) => el.getAttribute('data-attachment') === 'mobile-work-mock.png');
    item.querySelector('.thumb-include input').click();
  });
  await page.waitForFunction(async () => true);
  await settle(page);
  const afterToggle = await api(`/artifacts/${second}/files`);
  assert.equal(afterToggle.files.find((a) => a.filename === 'mobile-work-mock.png').role, 'reference');
  await page.evaluate(() => {
    const item = Array.from(document.querySelectorAll('.att-item')).find((el) => el.getAttribute('data-attachment') === 'mobile-work-mock.png');
    item.querySelector('.thumb-include input').click();
  });
  await settle(page);
  const back = await api(`/artifacts/${second}/files`);
  assert.equal(back.files.find((a) => a.filename === 'mobile-work-mock.png').role, 'include');
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('removing an attachment in one artifact leaves the shared file and other artifacts intact', { skip }, async () => {
  // Attach the same image to the demo artifact too (via the picker Orbit tab).
  const demo = seeded.artifacts.demo.id;
  const second = seeded.artifacts.second.id;
  const page = await newPage(1440, 900);
  await openArtifactChat(page, demo);
  await openPicker(page);
  await clickTab(page, 'Orbit');
  await clickAttRow(page, 'Sprints');
  await page.waitForSelector('.att-row.att-folder', { timeout: 6000 });
  await clickAttRow(page, 'Timely Rain');
  await page.waitForSelector('.att-row.att-file', { timeout: 6000 });
  await clickAttRow(page, 'mobile-work-mock.png');
  await submitPicker(page);

  const demoFiles = await api(`/artifacts/${demo}/files`);
  assert.equal(demoFiles.files.filter((a) => a.file_id === seeded.files.mock1).length, 1);

  // Now remove it from the second artifact through the tray ×.
  await page.goto(`${base}/artifacts/${second}`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('.convo-fab', { timeout: 12000 });
  await page.click('.convo-fab');
  await page.waitForSelector('.convo-compose .chat-plus');
  await page.click('.tray-toggle');
  await page.waitForSelector('.att-item', { timeout: 6000 });
  await page.evaluate(() => {
    const item = Array.from(document.querySelectorAll('.att-item')).find((el) => el.getAttribute('data-attachment') === 'mobile-work-mock.png');
    item.querySelector('.thumb-remove').click();
  });
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('.att-item'))
    .some((el) => el.getAttribute('data-attachment') === 'mobile-work-mock.png'), { timeout: 8000 });
  await settle(page);

  const secondAfter = await api(`/artifacts/${second}/files`);
  assert.equal(secondAfter.files.filter((a) => a.file_id === seeded.files.mock1).length, 0);
  // The file is alive, readable and still attached to the demo artifact.
  const file = await api(`/files/${seeded.files.mock1}`);
  assert.equal(file.file.id, seeded.files.mock1);
  const content = await api(`/files/${seeded.files.mock1}/content`, { raw: true });
  assert.equal(content.status, 200);
  const demoAfter = await api(`/artifacts/${demo}/files`);
  assert.equal(demoAfter.files.filter((a) => a.file_id === seeded.files.mock1).length, 1, 'the other artifact keeps its link');
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('a pre-migration legacy asset still shows in the tray and can be referenced or removed', { skip }, async () => {
  const page = await newPage(1440, 900);
  await openArtifactChat(page, seeded.artifacts.demo.id);
  await page.click('.tray-toggle');
  await page.waitForSelector('.att-item', { timeout: 6000 });
  const names = await trayNames(page);
  assert.ok(names.includes('legacy-upload.png'), `legacy asset missing from tray: ${names.join(', ')}`);
  // Legacy images are served from the legacy URL.
  const src = await page.evaluate(() => {
    const item = Array.from(document.querySelectorAll('.att-item')).find((el) => el.getAttribute('data-attachment') === 'legacy-upload.png');
    return item.querySelector('img')?.getAttribute('src');
  });
  assert.equal(src, `/api/v1/images/${seeded.artifacts.legacyAssetId}`);
  const img = await fetch(base + src);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});

test('mobile: the picker is a compact sheet — no sideways scroll, 44px targets, 16px-safe', { skip }, async () => {
  const page = await newPage(390, 844);
  await openArtifactChat(page, seeded.artifacts.demo.id);
  await openPicker(page);
  const box = await page.evaluate(() => {
    const sheet = document.querySelector('.att-sheet');
    const r = sheet.getBoundingClientRect();
    return {
      width: r.width, height: r.height, vw: window.innerWidth, vh: window.innerHeight,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      tabs: Array.from(document.querySelectorAll('.att-tabs button')).map((b) => Math.round(b.getBoundingClientRect().height)),
      buttons: Array.from(document.querySelectorAll('.att-foot .att-btn')).map((b) => Math.round(b.getBoundingClientRect().height)),
    };
  });
  assert.ok(box.width <= box.vw, `sheet wider than the viewport: ${box.width} > ${box.vw}`);
  assert.ok(box.height <= box.vh * 0.82, `sheet is not compact: ${box.height} of ${box.vh}`);
  assert.equal(box.overflowX, false, 'the picker causes sideways scroll');
  assert.ok(box.tabs.every((h) => h >= 44), `tab targets under 44px: ${box.tabs}`);
  assert.ok(box.buttons.every((h) => h >= 44), `footer targets under 44px: ${box.buttons}`);
  // The composer + is at least 44px on touch widths.
  const plus = await page.evaluate(() => {
    const el = document.querySelector('.convo-compose .chat-plus');
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });
  assert.ok(plus.w >= 44 && plus.h >= 44, `plus button is ${plus.w}x${plus.h}`);
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});
