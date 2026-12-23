// Transparent on-demand file retrieval in the UI (C06, ARCHITECTURE §9.3/§9.4),
// proved in a real browser against the real API and the built bundle.
//
// The retrieval transition is staged deterministically through the files stack's
// test hooks (the same way a bridge would flip the file from `rehydrating` to
// `active`): `POST /__stage-rehydrate {fileId, ms}` answers 202 +
// `state:'rehydrating'` for `ms`, then `active`; `POST /__stage-unavailable
// {fileId, via:'status', ms}` answers 202 then a failed-restore status with
// `unavailable_reason`; `POST /__evict {fileId}` really evicts a file's cloud
// bytes so Files/Inbox render the `evicted`/on-demand states.
//
//   node --test tests/browser/file-retrieval.test.mjs
//
// Screenshots go to FILE_RETRIEVAL_SHOTS_DIR (default screenshots/file-retrieval).
// Phone viewports are browser emulation; no physical device is used.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.FILE_RETRIEVAL_SHOTS_DIR || join(ROOT, 'screenshots', 'file-retrieval');
const TMP = mkdtempSync(join(tmpdir(), 'orbit-retrieval-'));

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const POLICY = 'Orbit Files keeps a file until your agent saves a confirmed local copy. If no agent confirms it within 30 days, the file is removed. Connect your agent, or download the file to keep it.';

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
const hook = (p, body) => call(p, { method: 'POST', body });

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

  // Main notification linking to the PDF report, a markdown note and an image.
  seed.main = await notify('Timely Rain sprint completed', [
    { kind: 'file', id: seeded.files.report, label: 'View sprint report' },
    { kind: 'file', id: seeded.files.instructions, label: 'Sprint notes' },
    { kind: 'file', id: seeded.files.mock1, label: 'Mobile mock' },
  ]);

  // A pre-expiration pending-transfer warning (same shape C05B's GC writes:
  // ordinary Inbox item with a file ref) pointing at a file whose cloud copy is
  // evicted while the agent holds the durable copy.
  seed.warnFile = seeded.files.mock2;
  seed.warning = await notify(
    'A file will be removed unless your agent saves it',
    [{ kind: 'file', id: seed.warnFile, label: 'Open the file' }],
    'close-out-mock.png is removed on Jan 18 unless you reconnect your agent (it saves a durable copy automatically) or download the file to keep it.',
  );
  await hook('/__evict', { fileId: seed.warnFile });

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
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 8000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function open(page, path, waitFor, timeout = 15000) {
  await page.goto(base + path, { waitUntil: 'domcontentloaded', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout });
}

async function shot(page, name) {
  await page.screenshot({ path: join(OUT, name), fullPage: false });
}

async function noOverflow(page, where) {
  const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  assert.ok(m.scrollWidth <= m.innerWidth + 1, `${where}: horizontal overflow (${m.scrollWidth} > ${m.innerWidth})`);
}

const viewerPath = (fileId) => `/files/${fileId}/view?from=inbox:${seed.main.object_id}`;

/* ───────────────────────────── rehydrating → loaded (PDF, 390 and 1280) ── */

test('opening an uncached PDF shows “Retrieving file…” then renders the preview at 390 and 1280', { skip }, async () => {
  for (const [width, height, ms] of [[390, 844, 3200], [1280, 900, 2200]]) {
    await hook('/__stage-rehydrate', { fileId: seeded.files.report, ms });
    const page = await newPage(width, height);
    await open(page, viewerPath(seeded.files.report), '[data-viewer-state="rehydrating"]');

    const loading = await page.evaluate(() => {
      const wrap = document.querySelector('.fv-wrap');
      return {
        state: wrap.getAttribute('data-viewer-state'),
        phase: wrap.getAttribute('data-retrieving-phase'),
        msg: (wrap.querySelector('.fv-retrieving-msg')?.textContent || '').replace(/\s+/g, ' ').trim(),
        spinner: Boolean(wrap.querySelector('.retrievable-spin')),
        backHref: wrap.querySelector('.fv-back')?.getAttribute('href') || '',
        backText: (wrap.querySelector('.fv-back')?.textContent || '').replace(/\s+/g, ' ').trim(),
        filename: (wrap.querySelector('.fv-filename')?.textContent || '').trim(),
        download: wrap.querySelectorAll('a[download], .fv-download').length,
      };
    });
    assert.equal(loading.state, 'rehydrating');
    assert.equal(loading.phase, 'retrieving');
    assert.match(loading.msg, /Retrieving file…/);
    assert.equal(loading.spinner, true, 'a spinner accompanies the loading state');
    assert.equal(loading.filename, 'previous-test-report.pdf');
    assert.equal(loading.backHref, `/inbox?item=${seed.main.object_id}`);
    assert.match(loading.backText, /Back to Inbox/);
    assert.equal(loading.download, 0, 'no download control until the bytes are back');
    await noOverflow(page, `retrieving viewer at ${width}`);
    await shot(page, `viewer-retrieving-${width}.png`);

    // Poll → active → the PDF preview renders from the cache-busted URL.
    await page.waitForSelector('.fv-frame', { timeout: 15000 });
    await settle(page);
    const loaded = await page.evaluate(() => {
      const wrap = document.querySelector('.fv-wrap');
      const frame = wrap.querySelector('.fv-frame');
      const dl = wrap.querySelector('.fv-download');
      return {
        state: wrap.getAttribute('data-viewer-state'),
        frameSrc: frame?.getAttribute('src') || '',
        downloadHref: dl?.getAttribute('href') || '',
        backHref: wrap.querySelector('.fv-back')?.getAttribute('href') || '',
        readonly: (wrap.querySelector('.fv-meta')?.textContent || '').includes('Read-only'),
        editLinks: Array.from(wrap.querySelectorAll('a[href]')).filter((a) => /\/edit(\?|$)/.test(a.getAttribute('href') || '')).length,
      };
    });
    assert.equal(loaded.state, 'ok');
    assert.match(loaded.frameSrc, new RegExp(`^/api/v1/files/${seeded.files.report}/content\\?r=\\d+$`));
    assert.equal(loaded.downloadHref, `/api/v1/files/${seeded.files.report}/content?download=1`);
    assert.equal(loaded.backHref, `/inbox?item=${seed.main.object_id}`);
    assert.equal(loaded.readonly, true);
    assert.equal(loaded.editLinks, 0);
    await noOverflow(page, `loaded viewer at ${width}`);
    await shot(page, `viewer-loaded-${width}.png`);
    await page.close();
    await hook('/__stage-clear', { fileId: seeded.files.report });
  }
});

/* ───────────────────────────── rehydrating → loaded (markdown + image) ── */

test('markdown and image files also transition from rehydrating to loaded at 390', { skip }, async () => {
  const page = await newPage(390, 844);

  // Markdown: skeleton state, then the rendered document.
  await hook('/__stage-rehydrate', { fileId: seeded.files.instructions, ms: 1200 });
  await open(page, viewerPath(seeded.files.instructions), '[data-viewer-state="rehydrating"]');
  await shot(page, 'viewer-retrieving-md-390.png');
  await page.waitForSelector('.fv-prose', { timeout: 15000 });
  await settle(page);
  const md = await page.evaluate(() => ({
    state: document.querySelector('.fv-wrap')?.getAttribute('data-viewer-state'),
    h1: (document.querySelector('.fv-prose h1')?.textContent || '').trim(),
  }));
  assert.equal(md.state, 'ok');
  assert.equal(md.h1, 'Timely Rain');

  // Image: placeholder, then the inline image with real bytes.
  await hook('/__stage-rehydrate', { fileId: seeded.files.mock1, ms: 1200 });
  await open(page, viewerPath(seeded.files.mock1), '[data-viewer-state="rehydrating"]');
  await page.waitForSelector('.fv-img', { timeout: 15000 });
  await settle(page);
  const img = await page.evaluate(() => {
    const el = document.querySelector('.fv-img');
    const r = el.getBoundingClientRect();
    return {
      state: document.querySelector('.fv-wrap')?.getAttribute('data-viewer-state'),
      src: el.getAttribute('src'), complete: el.complete, naturalWidth: el.naturalWidth,
      right: r.right, vw: window.innerWidth,
    };
  });
  assert.equal(img.state, 'ok');
  assert.match(img.src, new RegExp(`^/api/v1/files/${seeded.files.mock1}/content\\?r=\\d+$`));
  assert.equal(img.complete, true);
  assert.ok(img.naturalWidth > 0, 'image bytes loaded after retrieval');
  assert.ok(img.right <= img.vw + 1, 'image never widens the page');
  await noOverflow(page, 'retrieved image viewer at 390');
  await shot(page, 'viewer-loaded-image-390.png');
  await page.close();
});

/* ───────────────────────────── failed retrieval → unavailable → Retry ── */

test('a failed retrieval shows a clear, non-alarming unavailable state with Retry; Retry recovers', { skip }, async () => {
  await hook('/__stage-unavailable', { fileId: seeded.files.report, reason: 'durable_copy_missing', via: 'status', ms: 900 });
  const page = await newPage(390, 844);
  await open(page, viewerPath(seeded.files.report), '[data-viewer-state="rehydrating"]');

  // 202 first, then the status poll reports the failed restore.
  await page.waitForSelector('[data-viewer-state="unavailable"]', { timeout: 15000 });
  await settle(page);
  const un = await page.evaluate(() => {
    const wrap = document.querySelector('.fv-wrap');
    const retry = wrap.querySelector('.fv-retry');
    const back = wrap.querySelector('.fv-state-back');
    const rr = retry?.getBoundingClientRect();
    const br = back?.getBoundingClientRect();
    return {
      state: wrap.getAttribute('data-viewer-state'),
      filename: (wrap.querySelector('.fv-filename')?.textContent || '').trim(),
      msg: (wrap.querySelector('.fv-state-msg')?.textContent || '').trim(),
      note: (wrap.querySelector('.fv-note')?.textContent || '').trim(),
      retryText: (retry?.textContent || '').trim(),
      retryMin: Math.min(rr?.width || 0, rr?.height || 0),
      backMin: Math.min(br?.width || 0, br?.height || 0),
      backHref: back?.getAttribute('href') || '',
      download: wrap.querySelectorAll('a[download], .fv-download').length,
    };
  });
  assert.equal(un.state, 'unavailable');
  assert.equal(un.filename, 'previous-test-report.pdf');
  assert.match(un.msg, /Temporarily unavailable/);
  assert.match(un.msg, /Tap Retry/);
  assert.doesNotMatch(un.msg, /404|not found/i, 'never a raw/silent 404');
  assert.match(un.note, /Nothing was lost/);
  assert.equal(un.retryText, 'Retry');
  assert.ok(un.retryMin >= 44, `Retry target ${un.retryMin}px < 44px`);
  assert.ok(un.backMin >= 44, `Back target ${un.backMin}px < 44px`);
  assert.equal(un.backHref, `/inbox?item=${seed.main.object_id}`);
  assert.equal(un.download, 0, 'no download control while unavailable');
  await noOverflow(page, 'unavailable viewer at 390');
  await shot(page, 'viewer-unavailable-390.png');

  // Retry re-requests the file; the staged failure is gone so the bytes load.
  await page.evaluate(() => document.querySelector('.fv-retry').click());
  await page.waitForSelector('.fv-frame', { timeout: 15000 });
  await settle(page);
  const recovered = await page.evaluate(() => ({
    state: document.querySelector('.fv-wrap')?.getAttribute('data-viewer-state'),
    frame: Boolean(document.querySelector('.fv-frame')),
  }));
  assert.equal(recovered.state, 'ok');
  assert.equal(recovered.frame, true);
  await shot(page, 'viewer-recovered-390.png');
  await page.close();
});

/* ───────────────────── K12: retention message hierarchy, quiet rows ── */

test('Files root states the mental model once; lists stay quiet; details keep the dates', { skip }, async () => {
  const page = await newPage(390, 844);

  // /files: one standing statement (K12 D6), mechanics behind a disclosure,
  // and no upload-policy banner before an upload happens.
  await open(page, '/files', '[data-testid="retention-model-note"]');
  await settle(page);
  const root = await page.evaluate(() => {
    const note = document.querySelector('[data-testid="retention-model-note"]');
    const details = document.querySelector('[data-testid="retention-mechanics"]');
    const policy = document.querySelector('[data-testid="pending-policy"]');
    return {
      noteCount: document.querySelectorAll('[data-testid="retention-model-note"]').length,
      text: (note?.textContent || '').replace(/\s+/g, ' ').trim(),
      modelVisible: !!note?.querySelector('.files-retention-model'),
      open: details ? details.hasAttribute('open') : null,
      summary: (details?.querySelector('summary')?.textContent || '').trim(),
      policyBanner: policy ? (policy.textContent || '').trim() : null,
    };
  });
  assert.equal(root.noteCount, 1, 'one standing statement on the root');
  assert.equal(root.modelVisible, true);
  assert.match(root.text, /Orbit is a collaboration and sync layer, not a backup\./);
  assert.match(root.text, /Your agent keeps the canonical copies in its own durable storage/);
  assert.equal(root.open, false, 'mechanics are collapsed by default');
  assert.equal(root.summary, 'How Files retention works');
  assert.equal(root.policyBanner, null, 'no standing upload-policy banner on the root');
  await noOverflow(page, '/files disclosure at 390');
  await shot(page, 'files-retention-root-390.png');

  // Expanding shows the four mechanics bullets, including the pending-transfer rule.
  await page.evaluate(() => document.querySelector('[data-testid="retention-mechanics"] summary').click());
  await new Promise((r) => setTimeout(r, 160));
  const bullets = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="retention-mechanics"] li')).map((li) => (li.textContent || '').trim()));
  assert.equal(bullets.length, 4);
  assert.match(bullets[0], /Documents you or an agent write in Orbit \(Markdown, text\) stay until you delete them\./);
  assert.match(bullets[1], /removed after 30 days/i);
  assert.match(bullets[2], /attached to a live artifact, referenced by an authored document, or used by a live Work session/);
  assert.match(bullets[3], /confirmed a durable copy/);
  await noOverflow(page, '/files mechanics expanded at 390');
  await shot(page, 'files-retention-mechanics-390.png');

  // Upload a real PNG through the picker → tray names the pending deadline and
  // carries the server policy sentence once; the fresh row stays chip-free
  // (its deadline is ~30 days out, not actionable yet).
  const pngPath = join(TMP, 'retrieval-pending.png');
  writeFileSync(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  const input = await page.$('input[type="file"]');
  assert.ok(input, 'upload picker input is missing');
  await input.uploadFile(pngPath);
  await page.waitForSelector('.files-upload.done', { timeout: 12000 });
  const tray = await page.evaluate(() => {
    const box = document.querySelector('.files-uploads');
    return {
      meta: (box?.querySelector('.files-upload.done .files-upload-meta')?.textContent || '').trim(),
      policy: (box?.querySelector('[data-testid="pending-policy"]')?.textContent || '').trim(),
    };
  });
  assert.match(tray.meta, /Pending — removed on \w+ \d+ unless your agent saves it/, `tray should echo the pending deadline: ${tray.meta}`);
  assert.equal(tray.policy, POLICY, 'tray carries the API policy sentence for a pending upload');
  await shot(page, 'files-pending-tray-390.png');

  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.files-rows .files-row-item')).some((r) => (r.textContent || '').includes('retrieval-pending.png')),
    { timeout: 12000 },
  );
  const freshRow = await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.files-rows .files-row-item')).find((r) => (r.textContent || '').includes('retrieval-pending.png'));
    return {
      pendingChip: (row?.querySelector('[data-file-chip="pending"]')?.textContent || '').trim(),
      expiryChip: (row?.querySelector('[data-file-chip="expiry"]')?.textContent || '').trim(),
      chips: row ? row.querySelectorAll('[data-file-chip]').length : -1,
    };
  });
  assert.equal(freshRow.chips, 0, `a 30-day pending transfer shows no row chip (got ${JSON.stringify(freshRow)})`);
  await shot(page, 'files-pending-fresh-row-390.png');

  // Folder detail: no policy banner; an evicted durable file shows no row chip
  // and no broken thumb (the cloud state lives in the viewer now).
  await open(page, `/files/${seeded.folders.timely}`, '.files-rows');
  await settle(page);
  const folder = await page.evaluate((mock2) => {
    const rows = Array.from(document.querySelectorAll('.files-rows .files-row-item'));
    const row = rows.find((r) => (r.textContent || '').includes('close-out-mock.png'));
    if (!row) return null;
    return {
      policyBanner: document.querySelector('[data-testid="pending-policy"]')?.textContent || null,
      chip: (row.querySelector('[data-file-chip="cloud"]')?.textContent || '').trim(),
      chips: row.querySelectorAll('[data-file-chip]').length,
      thumbImgs: row.querySelectorAll('img').length,
      glyph: Boolean(row.querySelector('.files-glyph')),
    };
  }, seeded.files.mock2);
  assert.ok(folder, 'evicted file row rendered');
  assert.equal(folder.policyBanner, null, 'folder view carries no standing policy banner');
  assert.equal(folder.chip, '', 'the in-the-cloud chip lives in the viewer now, not the list');
  assert.equal(folder.thumbImgs, 0, 'an evicted image is not requested as a thumbnail');
  assert.equal(folder.glyph, true);
  await noOverflow(page, 'folder detail at 390');
  await shot(page, 'folder-quiet-390.png');
  await page.close();
});

/* ───────────────────────────── Inbox warning + on-demand ref ── */

test('Inbox renders the pending warning notification with an on-demand file link at 390', { skip }, async () => {
  const page = await newPage(390, 844);
  await open(page, `/inbox?item=${seed.warning.object_id}`, '.ib-refs');
  await settle(page);
  const info = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('.ib-item'));
    const item = els.find((el) => (el.textContent || '').includes('A file will be removed unless your agent saves it'));
    if (!item) return null;
    const ref = item.querySelector('.ib-ref');
    const link = ref?.querySelector('a');
    return {
      body: (item.textContent || '').replace(/\s+/g, ' '),
      refText: (ref?.textContent || '').replace(/\s+/g, ' ').trim(),
      href: link?.getAttribute('href') || null,
      tag: (ref?.querySelector('.ib-ref-cloud')?.textContent || '').trim(),
    };
  });
  assert.ok(info, 'warning notification rendered in the Inbox');
  assert.match(info.body, /reconnect your agent/i);
  assert.match(info.body, /download the file/i);
  assert.ok(info.href && info.href.startsWith(`/files/${seed.warnFile}/view?from=inbox:`), `file ref link: ${info.href}`);
  assert.equal(info.tag, 'Retrieves on open');
  await noOverflow(page, 'inbox warning at 390');
  await shot(page, 'inbox-warning-390.png');
  await page.close();
});

test('no uncaught page errors across the retrieval flows', { skip }, async () => {
  assert.deepEqual(pageErrors, []);
});
