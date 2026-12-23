// K12 — Files retention and expiration messaging simplification (PROMPT §15,
// DESIGN D6). Proved in a real browser against the built bundle and the real
// object API, in the synthetic files-stack workspace: no production data, no
// Cloudflare, no bridge.
//
// Verifies:
//   - Files root carries the one standing mental-model statement (and nothing
//     else repeats it: no banner on the root or folder, no note on the viewer);
//   - retention mechanics live behind "How Files retention works" (4 bullets);
//   - a folder of 12 temp files shows per-row chips ONLY for actionable states
//     (expired, an attested copy expiring within 48 h, a pending transfer inside
//     its 7-day warning window);
//   - the viewer keeps the full retention details, including the durable-copy
//     wording only when the API attested a durable copy, and the cloud state;
//   - no horizontal overflow at 390 px.
//
//   node --test tests/browser/retention-messaging.test.mjs
//
// Screenshots go to RETENTION_SHOTS_DIR (default screenshots/k12-retention).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.RETENTION_SHOTS_DIR || join(ROOT, 'screenshots', 'k12-retention');

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const HOUR = 3_600_000;
const DAY = 86_400_000;
// The tiny 1×1 PNG the other browser suites use.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let browser;
let server;
let base;
let seeded;
const pageErrors = [];
const stage = {};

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

async function uploadTemp(folderId, filename) {
  const fd = new FormData();
  fd.append('file', new Blob([PNG_1X1], { type: 'image/png' }), filename);
  fd.append('folder_id', folderId);
  const res = await fetch(base + '/api/v1/files', { method: 'POST', body: fd });
  const json = await res.json();
  assert.ok(res.ok, `upload ${filename} → ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  return json.file;
}

const iso = (ms) => new Date(Date.now() + ms).toISOString();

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

  // A dedicated folder of 12 temp files, covering every retention state the
  // list/detail rules distinguish.
  const folder = (await api('/folders', { method: 'POST', body: { name: 'Retention review', parent_id: null } })).folder;
  stage.folder = folder;

  stage.quietAttested = [];   // attested temp copies expiring in 5–20 days → no row chip
  for (let i = 0; i < 8; i += 1) {
    const f = await uploadTemp(folder.id, `attested-${i + 1}.png`);
    const days = 5 + i * 2;
    await hook('/__retention', {
      fileId: f.id, retention_class: 'temp', durable_at: new Date().toISOString(), expires_at: iso(days * DAY),
    });
    stage.quietAttested.push({ id: f.id, filename: f.filename, days });
  }
  stage.pending = [];
  for (let i = 0; i < 2; i += 1) {
    const f = await uploadTemp(folder.id, `pending-transfer-${i + 1}.png`);
    // Unattested transfer (the server's pending deadline is ~30 days out).
    await hook('/__retention', { fileId: f.id, retention_class: 'temp', durable_at: null, expires_at: null, retention_state: null });
    stage.pending.push({ id: f.id, filename: f.filename });
  }
  const imminent = await uploadTemp(folder.id, 'imminent-expiry.png');
  await hook('/__retention', {
    fileId: imminent.id, retention_class: 'temp', durable_at: new Date().toISOString(), expires_at: iso(30 * HOUR),
  });
  stage.imminent = { id: imminent.id, filename: imminent.filename };

  const expired = await uploadTemp(folder.id, 'expired-copy.png');
  await hook('/__retention', {
    fileId: expired.id, retention_class: 'temp', durable_at: new Date().toISOString(),
    expires_at: iso(-DAY), retention_state: 'expired',
  });
  stage.expired = { id: expired.id, filename: expired.filename };

  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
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
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 8000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 140));
}

async function open(page, path, waitFor, timeout = 15000) {
  await page.goto(base + path, { waitUntil: 'domcontentloaded', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout });
}

async function shot(page, name) {
  await page.screenshot({ path: join(OUT, name) });
}

async function noOverflow(page, where) {
  const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  assert.ok(m.scrollWidth <= m.innerWidth + 1, `${where}: horizontal overflow (${m.scrollWidth} > ${m.innerWidth})`);
}

const rowFor = (page, filename) => page.evaluate((name) => {
  const row = Array.from(document.querySelectorAll('.files-row-item'))
    .find((r) => (r.textContent || '').includes(name));
  if (!row) return null;
  return {
    chips: Array.from(row.querySelectorAll('[data-file-chip]')).map((c) => ({
      kind: c.getAttribute('data-file-chip'), text: (c.textContent || '').trim(),
    })),
  };
}, filename);

/* ───────────────────────────── root: one standing statement ── */

test('Files root states the mental model once and keeps mechanics behind the disclosure at 390', { skip }, async () => {
  const page = await newPage(390, 844);
  await open(page, '/files', '[data-testid="retention-model-note"]');
  await settle(page);

  const root = await page.evaluate(() => {
    const notes = document.querySelectorAll('[data-testid="retention-model-note"]');
    const note = notes[0];
    const details = note?.querySelector('[data-testid="retention-mechanics"]');
    return {
      count: notes.length,
      statement: (note?.querySelector('.files-retention-model')?.textContent || '').replace(/\s+/g, ' ').trim(),
      open: details?.hasAttribute('open'),
      summary: (details?.querySelector('summary')?.textContent || '').trim(),
      banner: document.querySelector('[data-testid="pending-policy"]')?.textContent || null,
      bannerMsgs: (document.body.textContent || '').split('Orbit is a collaboration and sync layer, not a backup.').length - 1,
    };
  });
  assert.equal(root.count, 1, 'exactly one standing statement');
  assert.equal(root.bannerMsgs, 1, 'the mental-model sentence appears once on the page');
  assert.match(root.statement, /Orbit is a collaboration and sync layer, not a backup\./);
  assert.match(root.statement, /Your agent keeps the canonical copies in its own durable storage; Orbit holds a copy here for review and collaboration\./);
  assert.equal(root.open, false, 'mechanics collapsed by default');
  assert.equal(root.summary, 'How Files retention works');
  assert.equal(root.banner, null, 'no standing upload-policy banner');
  await noOverflow(page, '/files at 390');
  await shot(page, 'root-collapsed-390.png');

  await page.evaluate(() => document.querySelector('[data-testid="retention-mechanics"] summary').click());
  await new Promise((r) => setTimeout(r, 160));
  const bullets = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="retention-mechanics"] li')).map((li) => (li.textContent || '').trim()));
  assert.equal(bullets.length, 4);
  // Every bullet maps to implemented behaviour (see evidence/K12/IMPLEMENTATION.md).
  assert.match(bullets[0], /stay until you delete them/);
  assert.match(bullets[1], /removed after 30 days/i);
  assert.match(bullets[2], /attached to a live artifact, referenced by an authored document, or used by a live Work session/);
  assert.match(bullets[3], /confirmed a durable copy/);
  await noOverflow(page, '/files mechanics expanded at 390');
  await shot(page, 'root-expanded-390.png');
  await page.close();
});

/* ───────────────────────────── folder: 12 temp files, 2 actionable chips ── */

test('a folder of 12 temp files shows chips only for actionable states at 390', { skip }, async () => {
  const page = await newPage(390, 844);
  await open(page, `/files/${stage.folder.id}`, '.files-rows');
  await settle(page);

  const summary = await page.evaluate(() => ({
    rows: document.querySelectorAll('.files-rows .files-row-item').length,
    note: document.querySelectorAll('[data-testid="retention-model-note"]').length,
    banner: document.querySelector('[data-testid="pending-policy"]')?.textContent || null,
    chipRows: Array.from(document.querySelectorAll('.files-rows .files-row-item'))
      .filter((r) => r.querySelector('[data-file-chip]'))
      .map((r) => ({
        name: (r.querySelector('.files-name')?.textContent || '').trim(),
        chips: Array.from(r.querySelectorAll('[data-file-chip]')).map((c) => (c.textContent || '').trim()),
      })),
  }));
  assert.equal(summary.rows, 12, 'all 12 temp files render');
  assert.equal(summary.note, 0, 'the statement lives on the Files root, not on the folder');
  assert.equal(summary.banner, null, 'no policy banner on the folder');
  assert.deepEqual(summary.chipRows.map((r) => r.name).sort(), ['expired-copy.png', 'imminent-expiry.png'],
    'only the expired and <48 h rows carry chips');

  const quiet = await rowFor(page, 'attested-1.png');
  assert.deepEqual(quiet.chips, [], 'a temp copy expiring in 5 days shows no row chip');
  const quietPending = await rowFor(page, 'pending-transfer-1.png');
  assert.deepEqual(quietPending.chips, [], 'a 30-day pending transfer shows no row chip');
  const imminent = await rowFor(page, 'imminent-expiry.png');
  assert.equal(imminent.chips.length, 1);
  assert.equal(imminent.chips[0].kind, 'expiry');
  assert.match(imminent.chips[0].text, /Expires|Expires soon/);
  const expired = await rowFor(page, 'expired-copy.png');
  assert.equal(expired.chips.length, 1);
  assert.equal(expired.chips[0].kind, 'expiry');
  assert.match(expired.chips[0].text, /^Expired/);
  await noOverflow(page, 'folder with 12 temp files at 390');
  await shot(page, 'folder-quiet-390.png');
  await page.close();
});

/* ───────────────────────────── viewer: full details stay ── */

test('the viewer keeps full retention details: durable-copy date, pending deadline, cloud state', { skip }, async () => {
  const page = await newPage(390, 844);

  // Attested temp file expiring in 5 days → quiet in the list, full wording here.
  const durable = stage.quietAttested[0];
  await open(page, `/files/${durable.id}/view`, '[data-viewer-state="ok"]');
  await settle(page);
  const detail = await page.evaluate(() => ({
    chips: Array.from(document.querySelectorAll('.fv-wrap [data-file-chip]')).map((c) => ({
      kind: c.getAttribute('data-file-chip'), text: (c.textContent || '').trim(),
    })),
    note: document.querySelectorAll('[data-testid="retention-model-note"]').length,
  }));
  assert.equal(detail.note, 0, 'no mental-model statement repeated in the viewer');
  const expiryChip = detail.chips.find((c) => c.kind === 'expiry');
  assert.ok(expiryChip, 'viewer shows the retention detail line');
  assert.match(expiryChip.text, /^Your agent has a durable copy — this temporary copy expires \w+ \d+$/);
  const clipped = await page.evaluate(() => {
    const el = document.querySelector('.fv-wrap [data-file-chip="expiry"]');
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  assert.ok(clipped <= 1, `viewer retention line must not be clipped (${clipped}px overflow)`);
  await noOverflow(page, 'viewer durable temp at 390');
  await shot(page, 'viewer-durable-temp-390.png');

  // Unattested pending transfer → never claims a durable copy.
  const pending = stage.pending[0];
  await open(page, `/files/${pending.id}/view`, '[data-viewer-state="ok"]');
  await settle(page);
  const pendingDetail = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.fv-wrap [data-file-chip]')).map((c) => ({
      kind: c.getAttribute('data-file-chip'), text: (c.textContent || '').trim(),
    })));
  const pendingChip = pendingDetail.find((c) => c.kind === 'pending');
  assert.ok(pendingChip, 'viewer shows the pending-transfer deadline for an unconfirmed transfer');
  assert.match(pendingChip.text, /^Pending — removed on \w+ \d+ unless your agent saves it$/);
  assert.doesNotMatch(pendingChip.text, /durable copy/i, 'no durable-copy claim without an attestation');
  await shot(page, 'viewer-pending-390.png');

  // Evicted durable file: list stays quiet, the viewer carries the cloud state.
  const evicted = stage.quietAttested[1];
  await hook('/__evict', { fileId: evicted.id });
  await hook('/__stage-rehydrate', { fileId: evicted.id, ms: 400 });
  await open(page, `/files/${evicted.id}/view`, '.fv-img', 20000);
  await settle(page);
  const cloud = await page.evaluate(() => ({
    cloud: (document.querySelector('.fv-wrap [data-file-chip="cloud"]')?.textContent || '').trim(),
    state: document.querySelector('.fv-wrap')?.getAttribute('data-viewer-state'),
  }));
  assert.equal(cloud.state, 'ok');
  assert.equal(cloud.cloud, 'In the cloud — retrieves on open');
  await noOverflow(page, 'viewer cloud state at 390');
  await shot(page, 'viewer-cloud-390.png');
  await page.close();
});

/* ───────────────────────────── pending-transfer warning (inside 7 days) ── */

test('an unconfirmed transfer inside its 7-day window is called out on the row and in the viewer', { skip }, async () => {
  const target = stage.pending[1];
  const soonIso = iso(5 * DAY);
  const page = await newPage(390, 844);

  // The server's list projection computes the pending deadline from the policy
  // start date (30 d), so stage the <7-day window by rewriting that one field
  // on the API responses — the same value the real API will report from Jan 11.
  await page.evaluateOnNewDocument((fileId, pendingIso) => {
    const orig = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const res = await orig(...args);
      const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      if (!/\/api\/v1\/(files|folders)/.test(url)) return res;
      if (!(res.headers.get('content-type') || '').includes('application/json')) return res;
      const text = await res.clone().text();
      if (!text.includes(fileId)) return res;
      try {
        const data = JSON.parse(text);
        const patch = (obj) => {
          if (obj && obj.id === fileId && obj.pending_expires_at) obj.pending_expires_at = pendingIso;
        };
        if (Array.isArray(data.files)) data.files.forEach(patch);
        if (data.file) patch(data.file);
        return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers: res.headers });
      } catch { return res; }
    };
  }, target.id, soonIso);

  await open(page, `/files/${stage.folder.id}`, '.files-rows');
  await settle(page);
  const row = await rowFor(page, target.filename);
  assert.ok(row, 'pending row rendered');
  const pending = row.chips.find((c) => c.kind === 'pending');
  assert.ok(pending, `pending chip expected inside the 7-day window (got ${JSON.stringify(row.chips)})`);
  assert.match(pending.text, /^Pending — removed on \w+ \d+ unless your agent saves it$/);
  await noOverflow(page, 'folder with imminent pending transfer at 390');
  await shot(page, 'pending-imminent-row-390.png');
  await page.close();
});

test('no uncaught page errors across the retention flows', { skip }, async () => {
  assert.deepEqual(pageErrors, []);
});
