// Inbox → read-only file viewer (G08, PROMPT §3.3), proved in a real browser
// against the real API.
//
// Driven in headless Chromium against the built bundle and the real /api/v1
// object handler over the synthetic workspace from scripts/files-stack.mjs.
// The test seeds Inbox notifications through the API (a PDF report, a markdown
// note, an image and a folder, plus a deleted and an expired file) and then:
//
//   * Inbox renders internal refs as internal links/buttons (label text, not
//     raw HTML and not stored URLs) and unavailable refs as quiet state tags;
//   * tapping the file ref opens `/files/:id/view?from=inbox:<item>`: a
//     read-only viewer with the PDF preview, the filename/size/mime, a
//     Download action (`?download=1`) and Back to Inbox;
//   * there is no edit/save/delete affordance in the viewer and no link to the
//     editor route;
//   * Back to Inbox returns to `/inbox?item=<item>` and focuses that item;
//   * markdown, text, image, deleted, expired and missing states render as
//     specified;
//   * 390x844 and 1280x900: no horizontal scroll, 44px tap targets, and
//     screenshots of inbox → viewer → back.
//
//   node --test tests/browser/inbox-file-viewer.test.mjs
//
// Screenshots go to INBOX_VIEWER_SHOTS_DIR (default screenshots/inbox-viewer).
// Phone viewports are browser emulation; no physical device is used.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.INBOX_VIEWER_SHOTS_DIR || join(ROOT, 'screenshots', 'inbox-viewer');

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

let browser;
let server;
let base;
let seeded;
const pageErrors = [];
const seed = {};

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  assert.ok(res.ok, `${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return json;
}

const api = (p, o) => call('/api/v1' + p, o);

/** Create a text file through the API and return its FileRec. */
async function mkText(folderId, filename, content, mime = 'text/markdown') {
  const res = await api('/files', { method: 'POST', body: { folder_id: folderId, filename, content, mime } });
  return res.file;
}

async function notify(title, refs, body = 'The report is ready for review.') {
  const res = await api('/inbox', { method: 'POST', body: { type: 'message', title, body, refs } });
  return res.item;
}

before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[files-stack] ${d}`));
  const until = Date.now() + 20_000;
  let up = false;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__files`); if (r.ok) { seeded = (await r.json()).seeded; up = true; break; } } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(up, 'files stack did not start');

  // Seed the Inbox side through the API: a report notification with file,
  // markdown, image and folder refs; a deleted ref; an expired ref.
  const report = seeded.files.report; // previous-test-report.pdf (PDF)
  const instructions = seeded.files.instructions; // sprint-instructions.md (markdown)
  const mock = seeded.files.mock1; // mobile-work-mock.png (image)
  const timely = seeded.folders.timely;

  seed.main = await notify('Timely Rain sprint completed', [
    { kind: 'file', id: report, label: 'View sprint report' },
    { kind: 'file', id: instructions, label: 'Sprint notes' },
    { kind: 'file', id: mock, label: 'Mobile mock' },
    { kind: 'folder', id: timely, label: 'Timely Rain folder' },
  ], 'All planned changes were deployed successfully. The final implementation report is ready for review.');

  const plain = await mkText(timely, 'plain-notes.txt', 'Plain text notes for the sprint.\nSecond line.\n', 'text/plain');
  seed.textFile = plain;
  seed.textItem = await notify('Plain notes ready', [{ kind: 'file', id: plain.id, label: 'Open plain notes' }]);

  const doomed = await mkText(timely, 'deleted-report.md', '# Deleted report\n');
  seed.deletedFile = doomed;
  seed.deletedItem = await notify('Deleted report', [{ kind: 'file', id: doomed.id, label: 'Deleted report' }]);
  await api(`/files/${doomed.id}`, { method: 'DELETE' });

  const stale = await mkText(timely, 'expired-report.md', '# Expired report\n');
  seed.expiredFile = stale;
  seed.expiredItem = await notify('Expired report', [{ kind: 'file', id: stale.id, label: 'Expired report' }]);
  const exp = await call('/__expire', { method: 'POST', body: { fileId: stale.id } });
  assert.equal(exp.ok, true, 'expire hook');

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

async function newPage(width, height) {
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
  await new Promise((r) => setTimeout(r, 140));
}

async function open(page, path, waitFor) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 12000 });
  await settle(page);
}

async function shot(page, name) {
  await page.screenshot({ path: join(OUT, name), fullPage: false });
}

async function noOverflow(page, where) {
  const m = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(m.scrollWidth <= m.innerWidth + 1, `${where}: horizontal overflow (${m.scrollWidth} > ${m.innerWidth})`);
}

/* ───────────────────────────────────────────────────── inbox with the link ── */

test('Inbox renders internal refs as internal links (never raw HTML) and unavailable ones as quiet state tags', { skip }, async () => {
  const page = await newPage(390, 844);
  await open(page, '/inbox', '.ib-refs');

  const refs = await page.evaluate(() => {
    const group = document.querySelector(`#ib-${window.__item || ''}`) || document.querySelector('.ib-refs');
    return Array.from(document.querySelectorAll('.ib-ref')).map((li) => {
      const a = li.querySelector('a');
      const dead = li.querySelector('.ib-ref-dead');
      return {
        cls: li.className,
        text: (li.textContent || '').replace(/\s+/g, ' ').trim(),
        href: a?.getAttribute('href') || null,
        external: a?.getAttribute('target') === '_blank',
        dead: Boolean(dead),
        stateText: dead?.querySelector('.ib-ref-state')?.textContent || null,
      };
    });
  });
  assert.ok(refs.length >= 6, `expected at least the six seeded refs, got ${refs.length}`);

  const reportRef = refs.find((r) => r.text.includes('View sprint report'));
  assert.ok(reportRef, 'file ref rendered');
  assert.equal(reportRef.href, `/files/${seeded.files.report}/view?from=inbox:${seed.main.object_id}`);
  assert.equal(reportRef.external, false, 'internal refs are not external anchors');

  const notesRef = refs.find((r) => r.text.includes('Sprint notes'));
  assert.equal(notesRef.href, `/files/${seeded.files.instructions}/view?from=inbox:${seed.main.object_id}`);
  const folderRef = refs.find((r) => r.text.includes('Timely Rain folder'));
  assert.equal(folderRef.href, `/files/${seeded.folders.timely}?from=inbox:${seed.main.object_id}`);

  const deletedRef = refs.find((r) => r.text.includes('Deleted report'));
  assert.equal(deletedRef.href, null, 'deleted ref is not clickable');
  assert.equal(deletedRef.dead, true);
  assert.equal(deletedRef.stateText, 'Deleted');

  const expiredRef = refs.find((r) => r.text.includes('Expired report'));
  assert.equal(expiredRef.href, null, 'expired ref is not clickable');
  assert.equal(expiredRef.dead, true);
  assert.equal(expiredRef.stateText, 'Expired');

  // Labels render as text, never as parsed HTML.
  const rawHtml = await page.evaluate(() => document.querySelector('.ib-refs').innerHTML.includes('&lt;') || document.querySelector('.ib-refs').innerHTML.includes('<script'));
  assert.equal(rawHtml, false);

  await noOverflow(page, '/inbox at 390');
  await page.close();
});

/* ─────────────────────────────────────────── inbox → viewer → download → back ── */

test('tapping an Inbox file link opens the read-only viewer; download and Back to Inbox work at 390 and 1280', { skip }, async () => {
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const page = await newPage(width, height);
    await open(page, '/inbox', '.ib-refs');

    // Inbox with the link, scrolled to the notification we are about to open.
    await page.evaluate((id) => {
      const el = document.getElementById(id);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start' });
    }, `ib-${seed.main.object_id}`);
    await settle(page);
    await noOverflow(page, `/inbox with link at ${width}`);
    await shot(page, `inbox-${width}.png`);

    // Tap the file ref (a real click through the router).
    await page.evaluate((label) => {
      const a = Array.from(document.querySelectorAll('.ib-ref-link')).find((el) => (el.textContent || '').includes(label));
      if (!a) throw new Error(`ref link "${label}" not found`);
      a.click();
    }, 'View sprint report');
    await page.waitForSelector('.fv-frame', { timeout: 12000 });
    await settle(page);

    const url = new URL(page.url());
    assert.equal(url.pathname, `/files/${seeded.files.report}/view`);
    assert.equal(url.searchParams.get('from'), `inbox:${seed.main.object_id}`);

    const viewer = await page.evaluate(() => {
      const wrap = document.querySelector('.fv-wrap');
      const frame = wrap.querySelector('.fv-frame');
      const dl = wrap.querySelector('.fv-download');
      const back = wrap.querySelector('.fv-back');
      const editLinks = Array.from(wrap.querySelectorAll('a[href]')).filter((a) => /\/edit(\?|$)/.test(a.getAttribute('href') || ''));
      const buttons = Array.from(wrap.querySelectorAll('button')).map((b) => (b.textContent || '').trim());
      const backRect = back?.getBoundingClientRect();
      const dlRect = dl?.getBoundingClientRect();
      return {
        state: wrap.getAttribute('data-viewer-state'),
        filename: (wrap.querySelector('.fv-filename')?.textContent || '').trim(),
        meta: (wrap.querySelector('.fv-meta')?.textContent || '').replace(/\s+/g, ' ').trim(),
        frameSrc: frame?.getAttribute('src') || '',
        frameTitle: frame?.getAttribute('title') || '',
        downloadHref: dl?.getAttribute('href') || '',
        downloadAttr: dl?.hasAttribute('download'),
        backHref: back?.getAttribute('href') || '',
        backText: (back?.textContent || '').replace(/\s+/g, ' ').trim(),
        editLinks: editLinks.length,
        buttons,
        backMin: Math.min(backRect?.width || 0, backRect?.height || 0),
        dlMin: Math.min(dlRect?.width || 0, dlRect?.height || 0),
      };
    });
    assert.equal(viewer.state, 'ok');
    assert.equal(viewer.filename, 'previous-test-report.pdf');
    assert.match(viewer.meta, /Read-only/);
    assert.match(viewer.meta, /application\/pdf/);
    assert.equal(viewer.frameSrc, `/api/v1/files/${seeded.files.report}/content`);
    assert.match(viewer.frameTitle, /preview/i);
    assert.equal(viewer.downloadHref, `/api/v1/files/${seeded.files.report}/content?download=1`);
    assert.equal(viewer.downloadAttr, true, 'download anchor carries the download attribute');
    assert.equal(viewer.backHref, `/inbox?item=${seed.main.object_id}`);
    assert.match(viewer.backText, /Back to Inbox/);
    assert.equal(viewer.editLinks, 0, 'the viewer never links to the editor');
    const editish = viewer.buttons.filter((t) => /^(edit|save|delete|rename|move)\b/i.test(t));
    assert.deepEqual(editish, [], `no edit affordances in read-only view: ${JSON.stringify(viewer.buttons)}`);
    assert.ok(viewer.backMin >= 44, `Back target ${viewer.backMin}px < 44px`);
    assert.ok(viewer.dlMin >= 44, `Download target ${viewer.dlMin}px < 44px`);

    // The download action actually serves the attachment.
    const dl = await page.evaluate((href) => fetch(href).then(async (r) => ({
      status: r.status,
      disposition: r.headers.get('content-disposition') || '',
      type: r.headers.get('content-type') || '',
    })), viewer.downloadHref);
    assert.equal(dl.status, 200);
    assert.match(dl.disposition, /^attachment;/);
    assert.equal(dl.type, 'application/pdf');

    await noOverflow(page, `/files/:id/view at ${width}`);
    await shot(page, `viewer-${width}.png`);

    // Back to Inbox → focused item.
    await page.evaluate(() => { document.querySelector('.fv-back').click(); });
    await page.waitForSelector('.ib-refs', { timeout: 12000 });
    await settle(page);
    const backUrl = new URL(page.url());
    assert.equal(backUrl.pathname, '/inbox');
    assert.equal(backUrl.searchParams.get('item'), seed.main.object_id);
    const focused = await page.evaluate(() => {
      const el = document.querySelector('.ib-item--focus');
      return { id: el?.id || null, count: document.querySelectorAll('.ib-item--focus').length };
    });
    assert.equal(focused.count, 1, 'the item we came back from is marked');
    assert.equal(focused.id, `ib-${seed.main.object_id}`);
    await noOverflow(page, `/inbox?item= at ${width}`);
    await shot(page, `back-${width}.png`);
    await page.close();
  }
});

/* ─────────────────────────────────────────────────────── other file kinds ── */

test('markdown and plain-text files render read-only without any editor controls', { skip }, async () => {
  const page = await newPage(390, 844);

  // Markdown via the Inbox link.
  await open(page, '/inbox', '.ib-refs');
  await page.evaluate(() => {
    const a = Array.from(document.querySelectorAll('.ib-ref-link')).find((el) => (el.textContent || '').includes('Sprint notes'));
    if (!a) throw new Error('markdown ref not found');
    a.click();
  });
  await page.waitForSelector('.fv-prose', { timeout: 12000 });
  await settle(page);
  const md = await page.evaluate(() => {
    const m = document.querySelector('.fv-prose');
    return {
      h1: (m.querySelector('h1')?.textContent || '').trim(),
      hasLi: m.querySelectorAll('li').length > 0,
      editControls: Array.from(document.querySelectorAll('.fv-wrap textarea, .fv-wrap input, .fv-wrap [contenteditable="true"]')).length,
      editLinks: Array.from(document.querySelectorAll('.fv-wrap a[href]')).filter((a) => /\/edit(\?|$)/.test(a.getAttribute('href') || '')).length,
      href: location.pathname + location.search,
    };
  });
  assert.equal(md.h1, 'Timely Rain');
  assert.equal(md.hasLi, true, 'markdown lists render');
  assert.equal(md.editControls, 0, 'no textarea/input/contenteditable in the read-only viewer');
  assert.equal(md.editLinks, 0);
  assert.match(md.href, new RegExp(`^/files/${seeded.files.instructions}/view\\?from=inbox:`));

  // Plain text via its own notification.
  await open(page, `/files/${seed.textFile.id}/view?from=inbox:${seed.textItem.object_id}`, '.fv-text');
  const text = await page.evaluate(() => (document.querySelector('.fv-text')?.textContent || ''));
  assert.match(text, /Plain text notes for the sprint/);
  assert.match(text, /Second line\./);

  await page.close();
});

test('image files preview inline at 390px', { skip }, async () => {
  const page = await newPage(390, 844);
  await open(page, `/files/${seeded.files.mock1}/view?from=inbox:${seed.main.object_id}`, '.fv-img');
  const img = await page.evaluate(() => {
    const el = document.querySelector('.fv-img');
    const r = el.getBoundingClientRect();
    return { src: el.getAttribute('src'), alt: el.getAttribute('alt'), complete: el.complete, naturalWidth: el.naturalWidth, right: r.right, vw: window.innerWidth };
  });
  assert.equal(img.src, `/api/v1/files/${seeded.files.mock1}/content`);
  assert.equal(img.complete, true);
  assert.ok(img.naturalWidth > 0, 'the image bytes loaded');
  assert.ok(img.right <= img.vw + 1, 'image never widens the page');
  await noOverflow(page, 'image viewer at 390');
  await page.close();
});

/* ────────────────────────────────────────── graceful deleted/expired/missing ── */

test('deleted, expired and missing files render graceful states with a way back to Inbox', { skip }, async () => {
  const page = await newPage(390, 844);

  // Deleted — metadata 404 is classified via the content tombstone.
  await open(page, `/files/${seed.deletedFile.id}/view?from=inbox:${seed.deletedItem.object_id}`, '[data-viewer-state="deleted"]');
  const deleted = await page.evaluate(() => ({
    msg: (document.querySelector('.fv-state-msg')?.textContent || '').trim(),
    back: document.querySelector('.fv-state-back')?.getAttribute('href') || document.querySelector('.fv-back')?.getAttribute('href') || '',
    download: document.querySelectorAll('.fv-wrap a[download], .fv-download').length,
  }));
  assert.equal(deleted.msg, 'This file was deleted.');
  assert.equal(deleted.back, `/inbox?item=${seed.deletedItem.object_id}`);
  assert.equal(deleted.download, 0, 'no download control for a deleted file');
  await noOverflow(page, 'deleted state at 390');
  await shot(page, 'viewer-deleted-390.png');

  // Expired — metadata is live, content answers 410 file_expired.
  await open(page, `/files/${seed.expiredFile.id}/view?from=inbox:${seed.expiredItem.object_id}`, '[data-viewer-state="expired"]');
  const expired = await page.evaluate(() => ({
    msg: (document.querySelector('.fv-state-msg')?.textContent || '').trim(),
    back: document.querySelector('.fv-state-back')?.getAttribute('href') || '',
    copyId: Boolean(document.querySelector('.fv-state-card .copyid')),
    hint: (document.querySelector('.fv-state-card .fv-note')?.textContent || '').trim(),
    download: document.querySelectorAll('.fv-wrap a[download], .fv-download').length,
  }));
  assert.equal(expired.msg, 'This file has expired from Orbit. Ask your agent to upload it again.');
  assert.equal(expired.back, `/inbox?item=${seed.expiredItem.object_id}`);
  assert.equal(expired.copyId, true, 'the file id can be copied to ask the agent to re-upload');
  // Local-first (G11): the expired card names the explicit re-upload command + file id.
  assert.match(expired.hint, /orbit files rehydrate /);
  assert.ok(expired.hint.includes(seed.expiredFile.id), 'hint names the stable file id');
  assert.equal(expired.download, 0);
  await noOverflow(page, 'expired state at 390');
  await shot(page, 'viewer-expired-390.png');

  // Missing / foreign id — same graceful card, no information leak.
  await open(page, '/files/file_ffffffffffffffff/view?from=inbox:obj_unknown', '[data-viewer-state="missing"]');
  const missing = await page.evaluate(() => ({
    msg: (document.querySelector('.fv-state-msg')?.textContent || '').trim(),
    back: document.querySelector('.fv-state-back')?.getAttribute('href') || '',
  }));
  assert.equal(missing.msg, 'This item is no longer available.');
  assert.equal(missing.back, '/inbox?item=obj_unknown');

  // From the expired card, the Back to Inbox button really returns to the Inbox.
  await open(page, `/files/${seed.expiredFile.id}/view?from=inbox:${seed.expiredItem.object_id}`, '[data-viewer-state="expired"]');
  await page.evaluate(() => { document.querySelector('.fv-state-back').click(); });
  await page.waitForSelector('.ib-refs', { timeout: 12000 });
  await settle(page);
  assert.equal(new URL(page.url()).pathname, '/inbox');
  assert.equal(new URL(page.url()).searchParams.get('item'), seed.expiredItem.object_id);

  await page.close();
});

test('no uncaught page errors across the viewer flows', { skip }, async () => {
  assert.deepEqual(pageErrors, []);
});
