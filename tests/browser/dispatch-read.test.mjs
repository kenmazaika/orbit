// Human-session Dispatch read signal (Sun Wukong S07 / Requirement 6).
//
// Drives the real built React bundle (react/dist) served by scripts/feedback-preview.mjs
// over the real /api/v1 object handler and a node:sqlite D1 shim, then reads the
// persisted behavioral event back over HTTP. Proves the minimal instrumentation:
//
//   * opening a Dispatch detail from the Feed posts exactly one `behavior.dispatch_read`
//     observation for the signed-in human session;
//   * reloading and reopening the same Dispatch in the same session posts nothing new
//     (and the server idempotency key makes a retry a no-op);
//   * a new browser session (new tab) records a fresh read;
//   * the Feed list itself records nothing.
//
//   node --test tests/browser/dispatch-read.test.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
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

const FIRST = 'weekly-market-scan-dec-05';
const SECOND = 'hiring-loop-notes';
const REPORT = '2026-12-29';
let server;
let browser;
let base;
const pageErrors = [];

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function waitForServer(url, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`preview stack did not start at ${url}`);
}

async function api(path) {
  const res = await fetch(base + '/api/v1' + path);
  assert.ok(res.ok, `GET ${path} → ${res.status}`);
  return res.json();
}

async function readEvents(objectId) {
  const body = await api(`/objects/${encodeURIComponent(objectId)}/behavior?signal=dispatch_read`);
  return body.events || [];
}

async function waitForReads(objectId, predicate, what, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < until) {
    last = await readEvents(objectId);
    if (predicate(last.length)) return last;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`timed out waiting for ${what}; got ${last.length} dispatch_read events`);
}

async function newPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 900, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`); });
  return page;
}

async function openFeed(page) {
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fd-item', { timeout: 15_000 });
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 10_000 }).catch(() => {});
}

async function openDispatchFromFeed(page, title) {
  const clicked = await page.evaluate((wanted) => {
    const row = [...document.querySelectorAll('.fd-item')]
      .find((el) => (el.querySelector('.fd-title')?.textContent || '').includes(wanted));
    const link = row?.querySelector('.fd-item-link');
    if (!link) return false;
    link.click();
    return true;
  }, title);
  assert.ok(clicked, `found Feed row "${title}"`);
  await page.waitForSelector('.fd-article, .fd-body', { timeout: 15_000 });
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 10_000 }).catch(() => {});
}

before(async () => {
  if (skip) return;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/feedback-preview.mjs', '--port', String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  server.stderr.on('data', (b) => { stderr += String(b); });
  server.on('exit', (code) => { if (code && !browser) throw new Error(`preview exited ${code}: ${stderr}`); });
  await waitForServer(`${base}/__preview`);

  const puppeteer = (await import('puppeteer-core')).default;
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1', '--lang=en-US'],
  });
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (server) server.kill('SIGTERM');
});

test('opening a Dispatch in the Feed records one read per human session', { skip }, async () => {
  const first = (await api(`/dispatches/${FIRST}`)).dispatch;
  const second = (await api(`/dispatches/${SECOND}`)).dispatch;
  assert.ok(first?.id && second?.id, 'seeded dispatches resolve');

  const page = await newPage();
  await openFeed(page);
  // Browsing the Feed list is not a read.
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await readEvents(first.id)).length, 0, 'Feed list render records nothing');

  await openDispatchFromFeed(page, 'Weekly market scan');
  const reads = await waitForReads(first.id, (n) => n === 1, 'the first read');
  assert.equal(reads[0].signal, 'dispatch_read');
  assert.equal(reads[0].source, 'orbit-feed');
  assert.equal(reads[0].label_kind, 'behavioral-observation');
  assert.equal(reads[0].is_preference_label, false);

  // Reloading and reopening the same Dispatch in the same session adds nothing.
  await openFeed(page);
  await openDispatchFromFeed(page, 'Weekly market scan');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await readEvents(first.id)).length, 1, 'same session does not repeat the read');

  // Another Dispatch in the same session is its own read.
  await openFeed(page);
  await openDispatchFromFeed(page, 'Hiring loop notes');
  await waitForReads(second.id, (n) => n === 1, 'the second dispatch read');

  // A new browser session (new tab = fresh sessionStorage) records a fresh read.
  const otherSession = await newPage();
  await openFeed(otherSession);
  await openDispatchFromFeed(otherSession, 'Weekly market scan');
  await waitForReads(first.id, (n) => n === 2, 'a new session read');
  assert.deepEqual(pageErrors, []);
});

test('opening a Daily Report from the Feed records one read for the mirrored Dispatch', { skip }, async () => {
  const mirror = (await api(`/dispatches/${REPORT}`)).dispatch;
  assert.ok(mirror?.id, 'seeded Daily Report dispatch resolves');
  assert.equal(mirror.status, 'published');

  const page = await newPage();
  await openFeed(page);
  // The Daily Report row links to /report/<date>, which renders the structured
  // report (DateReportPage) — not the note article. That open is a human read.
  const clicked = await page.evaluate(() => {
    const row = [...document.querySelectorAll('.fd-item')]
      .find((el) => (el.querySelector('.fd-title')?.textContent || '') === 'Morning report');
    const link = row?.querySelector('.fd-item-link');
    if (!link) return null;
    const href = link.getAttribute('href');
    link.click();
    return href;
  });
  assert.equal(clicked, `/report/${REPORT}`, 'Daily Report row routes to the structured report');
  await page.waitForSelector('.rpt', { timeout: 15_000 });
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 10_000 }).catch(() => {});

  const reads = await waitForReads(mirror.id, (n) => n === 1, 'the Daily Report read');
  assert.equal(reads[0].signal, 'dispatch_read');
  assert.equal(reads[0].label_kind, 'behavioral-observation');

  // Reloading the same report in the same session adds nothing.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.rpt', { timeout: 15_000 });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await readEvents(mirror.id)).length, 1, 'same session does not repeat the report read');
  assert.deepEqual(pageErrors, []);
});
