// Tracking + guided onboarding UI — proved in a real browser against the real
// /api/v1 object handler (I05).
//
// Drives the built React bundle served by scripts/tracking-stack.mjs with the
// seeded metrics fixtures (every derived status comes from the server's own
// derivation, never written as a display status) and asserts what the user gets:
//
//   * /tracking: pending/setting-up area, every group state with its exact
//     label, partial success as progress with per-metric statuses (never
//     "Needs access" while a metric works), Needs access only for 0 of N,
//     stale/failed/paused, retired behind a Show retired toggle off by default;
//   * /tracking/:groupId: banner + ask, metric rows with values/periods/status/
//     next step, Hide from report, Daily/Weekly aria-pressed control, include-in-
//     report toggle, Pause / Resume / Retire (confirm, history kept), Check again
//     re-enqueues the same request, no credential field anywhere;
//   * /tracking/new: not-connected and outdated-agent states never show the
//     form; connected: one field + six chips; action transport progress,
//     needs_input ask, Check again, complete without readings; paste transport
//     with <pre>, copy + selected-textarea fallback; existing-group prompt and
//     open-request dedupe; failed run + Try again on the same request; done
//     with readings;
//   * 390/1280: no overflow, 44px targets, AA contrast for small text, ARIA
//     (aria-pressed, focusable headings, live status, dialog), keyboard use,
//     no console errors, no external requests.
//
//   node --test tests/browser/tracking.test.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REACT = join(ROOT, 'react');
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const hasVite = existsSync(join(REACT, 'node_modules/vite'));
const skip = CHROME ? (hasPuppeteer ? (hasVite ? false : 'orbit/react/node_modules missing') : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const outName = `dist-test-i05-tracking-${process.pid}`;
const dist = join(REACT, outName);
let built = false;
function ensureBuild() {
  if (built) return;
  execFileSync('npm', ['--prefix', REACT, 'run', 'build', '--', '--outDir', outName], { stdio: 'pipe' });
  if (!existsSync(join(dist, 'index.html'))) throw new Error('react build produced no index.html');
  built = true;
  process.once('exit', () => { try { rmSync(dist, { recursive: true, force: true }); } catch {} });
}

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startStack(mode = 'full') {
  ensureBuild();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['scripts/tracking-stack.mjs', '--port', String(port), '--mode', mode, '--dist', dist], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[tracking-stack:${mode}] ${s}`); });
  const until = Date.now() + 25_000;
  let meta = null;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/__report`);
      if (r.ok) { meta = await r.json(); break; }
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!meta) { proc.kill('SIGTERM'); throw new Error(`tracking stack (${mode}) did not start`); }
  return { base, mode, seeded: meta.seeded, stop: () => proc.kill('SIGTERM') };
}

async function api(base, path, opts = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function driveAction(base, actionId, verb, body = {}) {
  const res = await fetch(`${base}/__test/action/${actionId}/${verb}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const out = await res.json();
  assert.equal(out.ok, true, `driveAction ${verb}: ${JSON.stringify(out)}`);
  return out;
}

let browser;
let main;

before(async () => {
  if (skip) return;
  ensureBuild();
  main = await startStack('full');
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  main?.stop();
  if (built) { try { rmSync(dist, { recursive: true, force: true }); } catch {} }
});

async function newPage(width = 390, height = 844) {
  const mobile = width < 760;
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (mobile) await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return page;
}

function watch(page) {
  const errors = [];
  const external = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (req) => {
    const u = req.url();
    if (u.startsWith('data:') || u.startsWith('about:')) return;
    if (!u.startsWith('http://127.0.0.1:')) external.push(u);
  });
  return { errors, external };
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function open(page, base, path, waitFor = '.rpt') {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 12000 });
  await settle(page);
}

const bodyText = (page, sel = '.rpt') => page.$eval(sel, (el) => (el.innerText || '').replace(/\s+/g, ' ').trim()).catch(() => '');
const overflow = (page) => page.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const se = document.scrollingElement || document.documentElement;
  return Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
});

async function waitForText(page, str, timeout = 15000, sel = '.rpt') {
  const until = Date.now() + timeout;
  let last = '';
  while (Date.now() < until) {
    last = await bodyText(page, sel);
    if (typeof str === 'string' ? last.includes(str) : str.test(last)) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${str} in: ${last.slice(0, 400)}`);
}

// ───────────────────────────────────────────────────────── /tracking list ──

test('tracking list: pending area, every derived status, partial never Needs access, retired hidden', { skip }, async () => {
  const page = await newPage(390);
  const { errors, external } = watch(page);
  await open(page, main.base, '/tracking', '.track-item');

  const text = await bodyText(page);
  assert.match(text, /What your report watches/);
  assert.match(text, /One row per thing you asked us to keep an eye on/);

  // Pending / setting-up area first, with distinct fixtures.
  const pending = await page.$$eval('.track-item[data-pending]', (els) => els.map((el) => ({
    kind: el.getAttribute('data-pending'),
    status: el.getAttribute('data-status'),
    href: el.querySelector('a')?.getAttribute('href'),
    text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
  })));
  assert.equal(pending.length, 2);
  assert.equal(pending[0].kind, 'request');
  assert.equal(pending[0].status, 'working');
  assert.match(pending[0].text, /Threads audience/);
  assert.match(pending[0].text, /Setting up/i);
  assert.match(pending[0].text, /Your agent is looking at what's measurable/);
  assert.match(pending[0].href, /^\/tracking\/new\?request=req_/);
  assert.equal(pending[1].kind, 'group');
  assert.equal(pending[1].status, 'awaiting_setup');
  assert.match(pending[1].text, /Podcast downloads/);
  assert.match(pending[1].text, /Setup was interrupted · Continue setup/i);
  assert.match(pending[1].href, /^\/tracking\/grp_/);
  assert.ok(text.indexOf('Threads audience') < text.indexOf('Tracked groups'), 'pending area sits above tracked groups');

  // Tracked groups: one row per group with the server's own derived label.
  const rows = await page.$$eval('.track-item:not([data-pending])', (els) => els.map((el) => ({
    status: el.getAttribute('data-status'),
    pill: el.querySelector('.pill')?.textContent?.trim(),
    text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
    href: el.querySelector('a.track-row')?.getAttribute('href'),
  })));
  const byTitle = (title) => rows.find((r) => r.text.includes(title));
  assert.ok(rows.every((r) => r.href && r.href.startsWith('/tracking/grp_')), 'every row links to its detail');

  const x = byTitle('X audience');
  assert.equal(x.status, 'partial');
  assert.equal(x.pill, 'Tracking 1 of 5 metrics');
  assert.match(x.text, /Followers 1,284/);
  assert.match(x.text, /4 of 5 metrics need attention · 3 need your X sign-in/);
  assert.match(x.text, /Follower growth · Waiting for first reading/);
  assert.match(x.text, /Impressions · Needs your X sign-in/);
  assert.ok(!/needs access/i.test(x.text), 'a group with a working metric is never labelled Needs access');

  const tiktok = byTitle('TikTok audience');
  assert.equal(tiktok.status, 'needs_access');
  assert.equal(tiktok.pill, 'Needs access');
  assert.match(tiktok.text, /0 of 3 metrics readable/);
  assert.match(tiktok.text, /Sign in to TikTok in the browser your agent uses to read your video analytics\./);
  assert.match(tiktok.text, /Check again/);
  assert.match(tiktok.text, /Followers · Needs your TikTok sign-in/);

  const youtube = byTitle('YouTube channel');
  assert.equal(youtube.pill, 'Tracking 2 of 3 metrics');
  assert.match(youtube.text, /1 of 3 metrics need your YouTube sign-in/);
  assert.match(youtube.text, /Watch time · Needs your YouTube sign-in/);
  assert.ok(!/needs access/i.test(youtube.text));

  assert.equal(byTitle('Blog traffic').pill, 'Tracking 3 of 3 metrics');
  assert.match(byTitle('Blog traffic').text, /Sessions 12 · yesterday/);
  assert.equal(byTitle('Book performance').pill, 'Tracking 3 of 3 metrics');
  assert.equal(byTitle('LinkedIn audience').pill, 'Tracking 1 of 1 metrics');

  const google = byTitle('Google Search');
  assert.equal(google.pill, 'Stale');
  assert.match(google.text, /Impressions 81 · Stale · as of/);
  assert.match(google.text, /next reading 6:30 AM/);
  assert.ok(!/Try again/.test(google.text), 'a stale group has no retry button');

  const reddit = byTitle('Reddit mentions');
  assert.equal(reddit.pill, 'Failing');
  assert.match(reddit.text, /Mentions couldn't be collected/);

  const insta = byTitle('Instagram audience');
  assert.equal(insta.pill, 'Paused');
  assert.match(insta.text, /Followers 412 · as of/);

  assert.equal(byTitle('Newsletter').pill, 'Tracking 2 of 2 metrics');

  // Retired: hidden by default; the Show retired toggle is off.
  assert.ok(!/Old blog digest/.test(text), 'retired groups are hidden until Show retired is on');
  const toggle = await page.$eval('#show-retired', (el) => ({ checked: el.checked, label: el.getAttribute('aria-label') }));
  assert.equal(toggle.checked, false);
  assert.equal(toggle.label, 'Show retired groups');

  // Add something to track → /tracking/new
  const addHref = await page.evaluate(() => [...document.querySelectorAll('.rpt a')].find((a) => a.textContent.trim() === 'Add something to track')?.getAttribute('href'));
  assert.equal(addHref, '/tracking/new');

  assert.equal(await overflow(page), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  await page.close();

  // 1280: same content, no overflow.
  const wide = await newPage(1280, 900);
  const w = watch(wide);
  await open(wide, main.base, '/tracking', '.track-item');
  assert.equal(await overflow(wide), 0);
  assert.match(await bodyText(wide), /tracking 1 of 5 metrics/i);
  assert.deepEqual(w.errors, []);
  await wide.close();
});

test('show retired is off by default; Restore brings a retired group back', { skip }, async () => {
  const stack = await startStack('full');
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, '/tracking', '.track-item');
    assert.ok(!/Old blog digest/.test(await bodyText(page)));
    await page.click('#show-retired');
    await page.waitForSelector('[data-retired-list]');
    const retiredText = await page.$eval('[data-retired-list]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(retiredText, /Old blog digest/);
    assert.match(retiredText, /retired/i);
    assert.match(retiredText, /History kept · restore available for 30 days/);
    const restoreLabel = await page.$eval('[data-retired-list] button', (el) => el.textContent.trim());
    assert.equal(restoreLabel, 'Restore');
    // Clicked through the DOM: the fixed mobile dock may cover the row after scroll.
    await page.evaluate(() => document.querySelector('[data-retired-list] button').click());
    await waitForText(page, 'Old blog digest is restored.');
    await settle(page);
    const restored = await page.evaluate(() => [...document.querySelectorAll('.track-item:not([data-pending])')]
      .map((el) => ({ status: el.getAttribute('data-status'), text: (el.innerText || '').replace(/\s+/g, ' ').trim() }))
      .find((r) => r.text.includes('Old blog digest')));
    assert.equal(restored.status, 'active', 'restored group returns to the tracked list');
    assert.equal(await page.$('[data-retired-list]'), null, 'no retired group left behind the toggle');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

// ─────────────────────────────────────────────────────── group detail ──

test('group detail (partial): banner, rows, hide from report, cadence, include toggle, pause/resume, retire confirm', { skip }, async () => {
  const stack = await startStack('full');
  const xId = stack.seeded.groups['X audience'];
  const page = await newPage(390);
  const { errors, external } = watch(page);
  try {
    await open(page, stack.base, `/tracking/${xId}`, '[data-group-status]');
    let text = await bodyText(page);

    // Header + derived status (server data only).
    assert.match(text, /X audience/);
    assert.match(text, /track my Twitter audience/);
    const status = await page.$eval('.rpt', (el) => el.getAttribute('data-group-status'));
    assert.equal(status, 'partial');
    assert.equal(await page.$eval('.trk-statusline .pill', (el) => el.textContent.trim()), 'Tracking 1 of 5 metrics');
    assert.match(text, /4 of 5 metrics need attention · 3 need your X sign-in/);

    // Banner: the ask verbatim + the IA §4.4 label.
    const banner = await page.$eval('[data-banner]', (el) => ({ kind: el.getAttribute('data-banner'), text: el.innerText.replace(/\s+/g, ' ').trim() }));
    assert.equal(banner.kind, 'partial');
    assert.match(banner.text, /3 metrics need your X sign-in\./);
    assert.match(banner.text, /Sign in to X in the browser your agent uses to read your post analytics\./);
    assert.match(banner.text, /Check again/);
    assert.ok(!/Stop tracking this/.test(banner.text), 'partial success does not offer to stop tracking');

    // Metric rows: values, periods, per-metric status words and next steps.
    const rows = await page.$$eval('.mlist .m-row', (els) => els.map((el) => ({
      state: el.getAttribute('data-state'),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      action: el.querySelector('.row-action')?.textContent?.trim(),
    })));
    assert.equal(rows.length, 5);
    assert.equal(rows[0].state, 'working');
    assert.match(rows[0].text, /Followers/);
    assert.match(rows[0].text, /1,284/);
    assert.match(rows[0].text, /as of now/);
    assert.match(rows[0].text, /Source X API/);
    assert.match(rows[0].text, /last collected/);
    assert.equal(rows[0].action, 'Hide from report');
    const growth = rows.find((r) => r.text.includes('Follower growth'));
    assert.match(growth.text, /Waiting for first reading/);
    assert.match(growth.text, /needs two days of history/);
    const impressions = rows.find((r) => r.text.includes('Impressions'));
    assert.equal(impressions.state, 'needs_access');
    assert.match(impressions.text, /Needs your X sign-in/);
    assert.match(impressions.text, /Sign in to X in the browser your agent uses to read your post analytics\./);

    // No credentials field anywhere.
    const creds = await page.evaluate(() => ({
      pw: document.querySelectorAll('input[type=password], input[type=email]').length,
      text: /password|api key|token/i.test(document.querySelector('.rpt').innerText),
    }));
    assert.equal(creds.pw, 0);
    assert.equal(creds.text, false);

    // Hide from report (44px row action) flips to Show in report.
    await page.click('.mlist .m-row .row-action');
    await waitForText(page, 'Followers is hidden from the report.');
    await settle(page);
    assert.equal(await page.$eval('.mlist .m-row .row-action', (el) => el.textContent.trim()), 'Show in report');

    // Cadence: segmented control with aria-pressed; Daily -> Weekly.
    const segBefore = await page.$$eval('.seg button', (els) => els.map((b) => ({ text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed') })));
    assert.deepEqual(segBefore, [{ text: 'Daily', pressed: 'true' }, { text: 'Weekly', pressed: 'false' }]);
    assert.equal(await page.$eval('.seg', (el) => el.getAttribute('role')), 'group');
    assert.equal(await page.$eval('.seg', (el) => el.getAttribute('aria-labelledby')), 'cadence-lbl');
    await page.click('.seg button:nth-child(2)');
    await waitForText(page, 'X audience now collects weekly.');
    await settle(page);
    const segAfter = await page.$$eval('.seg button', (els) => els.map((b) => b.getAttribute('aria-pressed')));
    assert.deepEqual(segAfter, ['false', 'true']);
    assert.match(await bodyText(page), /Weekly/);
    await page.click('.seg button:nth-child(1)');
    await waitForText(page, 'X audience now collects daily.');

    // Include-in-report toggle.
    const checkbox = await page.$('.switch input[type=checkbox]');
    assert.equal(await checkbox.evaluate((el) => el.checked), true);
    await checkbox.click();
    await waitForText(page, 'X audience is left out of your report.');
    await settle(page);
    assert.equal(await page.$eval('.switch input[type=checkbox]', (el) => el.checked), false);
    await page.click('.switch input[type=checkbox]');
    await waitForText(page, 'X audience is back in your report.');
    await settle(page);

    // Pause -> Paused; Resume -> back to the derived partial state.
    await page.evaluate(() => [...document.querySelectorAll('.manage-actions button')].find((b) => b.textContent.trim() === 'Pause').click());
    await page.waitForFunction(() => document.querySelector('.rpt')?.getAttribute('data-group-status') === 'paused', { timeout: 8000 });
    await settle(page);
    text = await bodyText(page);
    assert.equal(await page.$eval('.trk-statusline .pill', (el) => el.textContent.trim()), 'Paused');
    assert.match(text, /Paused\./);
    assert.match(text, /History is kept/);
    assert.match(text, /1,284/, 'paused keeps its readings');
    const pausedActions = await page.$$eval('.manage-actions button', (els) => els.map((b) => b.textContent.trim()));
    assert.deepEqual(pausedActions, ['Resume', 'Retire']);
    await page.evaluate(() => [...document.querySelectorAll('.manage-actions button')].find((b) => b.textContent.trim() === 'Resume').click());
    await page.waitForFunction(() => document.querySelector('.rpt')?.getAttribute('data-group-status') === 'partial', { timeout: 8000 });
    await settle(page);

    // Retire confirm: plain sentence, Cancel/Escape keeps the group, Retire retires it and keeps readings.
    await page.evaluate(() => [...document.querySelectorAll('.manage-actions button')].find((b) => b.textContent.trim() === 'Retire').click());
    await page.waitForSelector('[role="dialog"]');
    const dialog = await page.$eval('[role="dialog"]', (el) => ({
      modal: el.getAttribute('aria-modal'),
      labelledby: el.getAttribute('aria-labelledby'),
      title: el.querySelector('#retire-title')?.textContent?.trim(),
      text: el.innerText.replace(/\s+/g, ' ').trim(),
    }));
    assert.equal(dialog.modal, 'true');
    assert.equal(dialog.labelledby, 'retire-title');
    assert.equal(dialog.title, 'Stop collecting X audience?');
    assert.match(dialog.text, /History is kept and you can restore it for 30 days\./);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Cancel', 'focus starts on Cancel');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), { timeout: 4000 });
    assert.equal(await page.$eval('.rpt', (el) => el.getAttribute('data-group-status')), 'partial', 'Escape cancels');

    await page.evaluate(() => [...document.querySelectorAll('.manage-actions button')].find((b) => b.textContent.trim() === 'Retire').click());
    await page.waitForSelector('[role="dialog"]');
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Retire').click());
    await page.waitForFunction(() => document.querySelector('.rpt')?.getAttribute('data-group-status') === 'retired', { timeout: 8000 });
    await settle(page);
    text = await bodyText(page);
    assert.equal(await page.$eval('.trk-statusline .pill', (el) => el.textContent.trim()), 'Retired');
    assert.match(text, /Retired\./);
    assert.match(text, /You can restore it within 30 days/);
    assert.match(text, /1,284/, 'retiring preserves readings');
    const retiredActions = await page.$$eval('.manage-actions button', (els) => els.map((b) => b.textContent.trim()));
    assert.deepEqual(retiredActions, ['Restore']);

    // No user path sets a display status directly: no select/textarea for status; only lifecycle intent changes.
    assert.equal(await page.$$eval('.rpt select, .rpt textarea', (els) => els.length), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

test('needs-access detail: ask verbatim, Check again re-enqueues the same request, Stop tracking this', { skip }, async () => {
  const stack = await startStack('full');
  const tId = stack.seeded.groups['TikTok audience'];
  const tReq = stack.seeded.requests['track my TikTok audience'];
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, `/tracking/${tId}`, '[data-group-status]');
    assert.equal(await page.$eval('.rpt', (el) => el.getAttribute('data-group-status')), 'needs_access');
    assert.equal(await page.$eval('.trk-statusline .pill', (el) => el.textContent.trim()), 'Needs access');
    const banner = await page.$eval('[data-banner]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(banner, /3 metrics need your TikTok sign-in\./);
    assert.match(banner, /Sign in to TikTok in the browser your agent uses to read your video analytics\./);
    assert.match(banner, /Check again/);
    assert.match(banner, /Stop tracking this/);

    // 0 of 3 working: no values and no zeros in the rows.
    const rows = await page.$$eval('.mlist .m-row', (els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(rows.length, 3);
    for (const r of rows) {
      assert.match(r, /Needs your TikTok sign-in/);
      assert.ok(!/\b0\b/.test(r), 'a blocked metric never shows a zero');
    }

    // Check again: same request id, re-enqueued; the group is not faked into a status.
    const before = await api(stack.base, `/metrics/requests/${tReq}`);
    await page.evaluate(() => [...document.querySelectorAll('[data-banner] button')].find((b) => b.textContent.trim() === 'Check again').click());
    await waitForText(page, 'Your agent was asked to check again.');
    await settle(page);
    const after = await api(stack.base, `/metrics/requests/${tReq}`);
    assert.equal(after.body.request.id, before.body.request.id, 'the same request is re-run');
    assert.equal(after.body.request.status, 'open');
    assert.equal(after.body.request.attempts, before.body.request.attempts + 1);
    assert.equal(await page.$eval('.rpt', (el) => el.getAttribute('data-group-status')), 'needs_access');

    // Stop tracking this opens the same retire confirm; Cancel keeps it.
    await page.evaluate(() => [...document.querySelectorAll('[data-banner] button')].find((b) => b.textContent.trim() === 'Stop tracking this').click());
    await page.waitForSelector('[role="dialog"]');
    assert.equal(await page.$eval('#retire-title', (el) => el.textContent.trim()), 'Stop collecting TikTok audience?');
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Cancel').click());
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), { timeout: 4000 });
    assert.equal(await page.$eval('.rpt', (el) => el.getAttribute('data-group-status')), 'needs_access');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

test('stale group detail has no retry button, only the next reading time', { skip }, async () => {
  const stack = await startStack('full');
  const gId = stack.seeded.groups['Google Search'];
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, `/tracking/${gId}`, '[data-group-status]');
    assert.equal(await page.$eval('.rpt', (el) => el.getAttribute('data-group-status')), 'stale');
    const banner = await page.$eval('[data-banner]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(banner, /Next reading: 6:30 AM/);
    assert.equal(await page.$$eval('[data-banner] button', (els) => els.length), 0, 'a stale group offers no button');
    const row = await page.$eval('.mlist .m-row', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(row, /Impressions/);
    assert.match(row, /81/);
    assert.match(row, /Stale · as of/);
    assert.match(row, /Next reading: 6:30 AM/);
    assert.ok(!/Try again|Check again/.test(await bodyText(page)));
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

// ─────────────────────────────────────────────────────────── /tracking/new ──

test('/tracking/new step 0: not connected and outdated agent never show the form', { skip }, async () => {
  // Not connected: disabled form under "Connect your agent first".
  {
    const stack = await startStack('empty-disconnected');
    const page = await newPage(390);
    const { errors } = watch(page);
    try {
      await open(page, stack.base, '/tracking/new', '.rpt');
      await page.waitForSelector('[data-gate="disconnected"]', { timeout: 8000 });
      const text = await bodyText(page);
      assert.match(text, /Add something to track/);
      assert.match(text, /Connect your agent first/);
      const off = await page.$eval('#trk-ask-off', (el) => ({ disabled: el.disabled, placeholder: el.placeholder }));
      assert.equal(off.disabled, true);
      assert.equal(off.placeholder, 'e.g. how my Twitter audience is doing');
      assert.equal(await page.$('#trk-ask'), null, 'no enabled field before an agent is connected');
      const cta = await page.$eval('.rpt .btn--primary', (el) => ({ href: el.getAttribute('href'), text: el.textContent.trim() }));
      assert.deepEqual(cta, { href: '/welcome', text: 'Connect your agent' });
      assert.ok(text.indexOf('Connect your agent first') < text.lastIndexOf('Connect your agent'), 'the line comes before the button');
      assert.equal(await overflow(page), 0);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
      stack.stop();
    }
  }
  // Outdated agent (M-11): the form is replaced, never shown.
  {
    const stack = await startStack('outdated');
    const page = await newPage(390);
    const { errors } = watch(page);
    try {
      await open(page, stack.base, '/tracking/new', '.rpt');
      await page.waitForSelector('[data-gate="outdated"]', { timeout: 8000 });
      const text = await bodyText(page);
      assert.match(text, /Your agent needs an update — re-pair to add tracking\./);
      assert.match(text, /predates the metrics commands, so the form is not shown/);
      assert.equal(await page.$('#trk-ask'), null, 'no textarea when the CLI predates the metrics commands');
      assert.equal(await page.$('#trk-ask-off'), null);
      assert.equal(await page.$$eval('.rpt .chip', (els) => els.length), 0);
      const cta = await page.$eval('.rpt .btn--primary', (el) => ({ href: el.getAttribute('href'), text: el.textContent.trim() }));
      assert.deepEqual(cta, { href: '/welcome', text: 'Re-pair your agent' });
      assert.ok(!/Your agent is connected/.test(text), 'never claims connected when the handshake failed');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
      stack.stop();
    }
  }
});

test('/tracking/new connected: one field, six chips, action progress, needs_input, Check again, no readings yet', { skip }, async () => {
  const stack = await startStack('empty-connected');
  const page = await newPage(390);
  const { errors, external } = watch(page);
  try {
    await open(page, stack.base, '/tracking/new', '[data-gate="form"]');
    const text = await bodyText(page);
    assert.match(text, /Add something to track/);
    assert.ok(!/Connect your agent first/.test(text));
    assert.equal(await page.$eval('#trk-ask', (el) => ({ disabled: el.disabled, placeholder: el.placeholder })).then((o) => o.disabled), false);
    assert.equal(await page.$eval('#trk-ask', (el) => el.placeholder), 'e.g. how my Twitter audience is doing');
    assert.match(text, /Plain words are fine\. Your agent will figure out what can be measured\./);
    const chips = await page.$$eval('.rpt .chip', (els) => els.map((el) => el.textContent.trim()));
    assert.deepEqual(chips, ['Your newsletter', "A book's sales", "A website's traffic", 'A social audience', "A project's GitHub", "Your app's users"]);
    assert.match(text, /First report: tomorrow 7:00 AM/);
    assert.equal(await page.$$eval('.rpt textarea', (els) => els.length), 1, 'one input surface, one textarea');
    // No metrics.suggest button.
    assert.ok(!/Ask my agent what I could track/.test(text));

    // Chips fill the textarea; plain text is accepted.
    await page.click('.rpt .chip');
    assert.equal(await page.$eval('#trk-ask', (el) => el.value), 'Your newsletter');
    await page.click('#trk-ask', { clickCount: 3 });
    await page.type('#trk-ask', 'track my newsletter open rate');

    // Submit -> action transport (agent connected and fresh).
    await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
    await page.waitForSelector('[data-transport="action"]', { timeout: 10000 });
    let card = await page.$eval('[data-transport="action"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(card, /Setting up Newsletter open rate/);
    assert.match(card, /Waiting for your agent to pick this up\./);
    const live = await page.$eval('.progress-line', (el) => ({ role: el.getAttribute('role'), live: el.getAttribute('aria-live') }));
    assert.deepEqual(live, { role: 'status', live: 'polite' });

    // The disclosure always offers the paste instruction (M-6 existing_groups line included).
    await page.evaluate(() => { const d = document.querySelector('[data-transport="action"] details.disclosure'); d.open = true; });
    const instr = await page.$eval('#trk-instr-action', (el) => el.textContent);
    assert.match(instr, /Help me start tracking: "track my newsletter open rate"\./);
    assert.match(instr, /orbit --version/);
    assert.match(instr, /Existing groups:/);
    assert.match(instr, /6\. Tell me, in two sentences/);
    assert.ok(!/sk-|ghp_|Bearer |pass show|~\/\.config/.test(instr), 'no credential or local path in the instruction');
    const copyBtn = await page.evaluate(() => [...document.querySelectorAll('[data-transport="action"] button')].find((b) => b.textContent.trim() === 'Copy instruction')?.textContent.trim());
    assert.equal(copyBtn, 'Copy instruction');

    // Drive the agent side through the real API: claim -> working (poll picks it up).
    const list = await api(stack.base, '/metrics/requests');
    const req = list.body.requests.find((r) => r.prompt === 'track my newsletter open rate');
    assert.ok(req?.action_id, 'an action was enqueued');
    await driveAction(stack.base, req.action_id, 'claim');
    await waitForText(page, 'Your agent is working on it.', 14000);
    card = await page.$eval('[data-transport="action"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(card, /Setting up Newsletter open rate/);
    assert.match(card, /Your agent is looking at what's measurable/);

    // needs_input -> the ask verbatim + Check again (IA §4.4 label).
    const ask = 'Sign in to MailerLite in the browser your agent uses.';
    await driveAction(stack.base, req.action_id, 'progress', { status: 'needs_input', reply: ask });
    let afterAsk = '';
    try {
      afterAsk = await waitForText(page, 'Needs access.', 14000);
    } catch (e) {
      // status is needs_input: the poll reads it on the next tick
      afterAsk = await waitForText(page, 'Needs access.', 8000);
    }
    assert.match(afterAsk, /Sign in to MailerLite in the browser your agent uses\./);
    assert.match(afterAsk, /press Check again/);
    assert.equal(await page.$$eval('[data-transport="action"] button', (els) => els.filter((b) => b.textContent.trim() === 'Check again').length), 1);
    assert.ok(!/Try again/.test(afterAsk), 'needs_input is Check again, never Try again');

    // Check again re-enqueues the same request (attempt 2).
    await page.evaluate(() => [...document.querySelectorAll('[data-transport="action"] button')].find((b) => b.textContent.trim() === 'Check again').click());
    await waitForText(page, 'Waiting for your agent to pick this up.', 10000);
    const retried = await api(stack.base, `/metrics/requests/${req.id}`);
    assert.equal(retried.body.request.id, req.id);
    assert.equal(retried.body.request.attempts, 2);
    assert.equal(retried.body.request.status, 'open');

    // Complete with a reply but no observation / no group -> done, "no readings yet".
    await driveAction(stack.base, retried.body.request.action_id, 'complete', { reply: 'Tracking open rate now.' });
    await page.waitForSelector('[data-status="done"]', { timeout: 14000 });
    await settle(page);
    const done = await page.$eval('[data-status="done"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.equal(await page.$eval('[data-status="done"]', (el) => el.getAttribute('data-readings')), 'no');
    assert.match(done, /Setting up Newsletter open rate/);
    assert.match(done, /no readings yet/);
    assert.match(done, /Tracking open rate now\./);
    assert.match(done, /Nothing is shown as Tracking until your agent has read a real number/);

    assert.equal(await overflow(page), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

test('/tracking/new paste path: agent not connected right now, <pre> instruction, copy + select fallback', { skip }, async () => {
  const stack = await startStack('empty-paste');
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, '/tracking/new', '[data-gate="form"]');
    await page.type('#trk-ask', 'track my podcast downloads');
    await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
    await page.waitForSelector('[data-transport="paste"]', { timeout: 10000 });
    const card = await page.$eval('[data-transport="paste"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(card, /Your agent isn't connected right now/);
    assert.match(card, /offline/i);
    assert.match(card, /You can paste the instruction into your agent now/);
    const pre = await page.$eval('#trk-instr-paste', (el) => el.textContent);
    assert.match(pre, /Help me start tracking: "track my podcast downloads"\./);
    assert.match(pre, /Use your Orbit skill \(metrics section\)/);
    assert.match(pre, /Report time: 07:00/);
    assert.equal(await page.$eval('#trk-instr-paste', (el) => el.tagName), 'PRE');
    const connect = await page.evaluate(() => [...document.querySelectorAll('[data-transport="paste"] a')].find((a) => a.textContent.trim() === 'Connect your agent')?.getAttribute('href'));
    assert.equal(connect, '/welcome');

    // Copy instruction button exists; the clipboard-blocked fallback is a selected readonly textarea.
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('[data-transport="paste"] button')].some((b) => b.textContent.trim() === 'Copy instruction')), true);
    await page.evaluate(() => { document.querySelectorAll('[data-transport="paste"] details.disclosure').forEach((d) => { d.open = true; }); });
    const fallback = await page.$eval('#trk-instr-paste-fallback', (el) => ({ tag: el.tagName, readOnly: el.readOnly, value: el.value }));
    assert.equal(fallback.tag, 'TEXTAREA');
    assert.equal(fallback.readOnly, true);
    assert.equal(fallback.value, pre, 'the fallback carries the full instruction');
    const summary = await page.evaluate(() => [...document.querySelectorAll('[data-transport="paste"] details.disclosure summary')].map((s) => s.textContent.trim()));
    assert.ok(summary.some((s) => s.startsWith('Clipboard blocked? Select the text instead')));

    // Simulate a blocked clipboard: click Copy with navigator.clipboard removed -> manual fallback opens and selects.
    await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }); });
    await page.evaluate(() => [...document.querySelectorAll('[data-transport="paste"] button')].find((b) => b.textContent.trim() === 'Copy instruction').click());
    await new Promise((r) => setTimeout(r, 250));
    const selected = await page.evaluate(() => {
      const el = document.querySelector('#trk-instr-paste-fallback');
      return { focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd, len: el.value.length };
    });
    assert.equal(selected.focused, true, 'the fallback textarea is focused for the user');
    assert.equal(selected.start, 0);
    assert.equal(selected.end, selected.len, 'the whole instruction is selected for Ctrl-C');

    assert.equal(await overflow(page), 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

test('/tracking/new existing-group prompt (M-6) and open-request dedupe', { skip }, async () => {
  const stack = await startStack('full');
  const xId = stack.seeded.groups['X audience'];
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, '/tracking/new', '[data-gate="form"]');
    await page.type('#trk-ask', 'track my Twitter audience');
    await page.waitForSelector('.prompt-note', { timeout: 6000 });
    const note = await page.$eval('.prompt-note', (el) => ({
      text: el.innerText.replace(/\s+/g, ' ').trim(),
      href: el.querySelector('a')?.getAttribute('href'),
    }));
    assert.match(note.text, /You already track X audience\./);
    assert.match(note.text, /Add to it instead\?/);
    assert.match(note.text, /You can still continue with a new request\./);
    assert.equal(note.href, `/tracking/${xId}`);
    // The user can continue with a new request anyway.
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue')?.disabled), false);
    await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
    await page.waitForSelector('[data-transport="action"]', { timeout: 10000 });
    assert.match(await page.$eval('[data-transport="action"]', (el) => el.innerText.replace(/\s+/g, ' ').trim()), /Setting up Twitter audience/);

    // Dedupe: a sentence for an open/working request returns that same request.
    await open(page, stack.base, '/tracking/new', '[data-gate="form"]');
    await page.type('#trk-ask', 'track my threads audience');
    assert.equal(await page.$('.prompt-note'), null, 'no existing group matches Threads audience');
    await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
    await page.waitForSelector('[data-transport="action"]', { timeout: 10000 });
    const deduped = await waitForText(page, 'You already asked for this', 8000);
    assert.match(deduped, /this is the same request, so nothing is duplicated/);
    const card = await page.$eval('[data-transport="action"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(card, /Setting up Threads audience/);
    assert.match(card, /Your agent is working on it\./);
    const list = await api(stack.base, '/metrics/requests');
    assert.equal(list.body.requests.filter((r) => r.prompt === 'track my threads audience').length, 1, 'still one request for the same sentence');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

test('/tracking/new failure: "Setup didn\'t finish", Try again re-runs the same request', { skip }, async () => {
  const stack = await startStack('full');
  const rReq = stack.seeded.requests['track my Reddit mentions'];
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, `/tracking/new?request=${rReq}`, '[data-status="failed"]');
    const card = await page.$eval('[data-status="failed"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(card, /Setup didn't finish/);
    assert.match(card, /your agent's model call timed out before it read anything/);
    assert.match(card, /Nothing was lost\. Try again re-runs the same request/);
    assert.match(card, /Tell me what to try instead/);
    // The disclosure still offers the paste instruction on the failure card.
    await page.evaluate(() => { document.querySelector('[data-status="failed"] details.disclosure').open = true; });
    assert.match(await page.$eval('#trk-instr-failed', (el) => el.textContent), /Help me start tracking: "track my Reddit mentions"\./);

    await page.evaluate(() => [...document.querySelectorAll('[data-status="failed"] button')].find((b) => b.textContent.trim() === 'Try again').click());
    await page.waitForSelector('[data-transport="action"]', { timeout: 10000 });
    const after = await page.$eval('[data-transport="action"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.match(after, /Setting up Reddit mentions/);
    assert.match(after, /Waiting for your agent to pick this up\./);
    const req = await api(stack.base, `/metrics/requests/${rReq}`);
    assert.equal(req.body.request.id, rReq, 'Try again re-runs the same request');
    assert.equal(req.body.request.status, 'open');
    assert.equal(req.body.request.attempts, 2);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

test('/tracking/new resumed done request with readings shows the group card', { skip }, async () => {
  const stack = await startStack('full');
  const lReq = stack.seeded.requests['track my LinkedIn audience'];
  const lId = stack.seeded.groups['LinkedIn audience'];
  const page = await newPage(390);
  const { errors } = watch(page);
  try {
    await open(page, stack.base, `/tracking/new?request=${lReq}`, '[data-status="done"]');
    await settle(page);
    const card = await page.$eval('[data-status="done"]', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.equal(await page.$eval('[data-status="done"]', (el) => el.getAttribute('data-readings')), 'yes');
    assert.match(card, /LinkedIn audience/);
    assert.match(card, /tracking 1 of 1 metrics/i);
    assert.match(card, /LinkedIn audience is set up/);
    assert.match(card, /I'm now tracking your LinkedIn audience: followers is working at 2,410\./);
    const rows = await page.$$eval('.metric-list li', (els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /Followers/);
    assert.match(rows[0], /2,410/);
    const openLink = await page.evaluate(() => [...document.querySelectorAll('[data-status="done"] a')].find((a) => a.textContent.trim().startsWith('Open LinkedIn audience'))?.getAttribute('href'));
    assert.equal(openLink, `/tracking/${lId}`);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    stack.stop();
  }
});

// ───────────────────────────────────────────────────── accessibility / mobile ──

test('390/1280: 44px targets, AA contrast, ARIA, keyboard, no overflow, no console/external', { skip }, async () => {
  const xId = main.seeded.groups['X audience'];
  const pages = [
    { path: '/tracking', wait: '.track-item' },
    { path: '/tracking/new', wait: '[data-gate="form"]' },
    { path: `/tracking/${xId}`, wait: '[data-group-status]' },
  ];
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    for (const p of pages) {
      const page = await newPage(width, height);
      const { errors, external } = watch(page);
      await open(page, main.base, p.path, p.wait);
      // 44px targets
      const small = await page.evaluate(() => {
        const out = [];
        for (const el of document.querySelectorAll('.rpt a, .rpt button, .rpt summary')) {
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          if (r.height < 43.5 || r.width < 43.5) {
            out.push({ tag: el.tagName, cls: el.className, text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) });
          }
        }
        return out;
      });
      assert.deepEqual(small, [], `touch targets under 44px at ${width} on ${p.path}`);
      assert.equal(await overflow(page), 0, `overflow at ${width} on ${p.path}`);

      // AA contrast for every visible text node, using effective backgrounds.
      const failures = await page.evaluate(() => {
        const parse = (c) => {
          const m = /rgba?\(([^)]+)\)/.exec(c || '');
          if (!m) return null;
          const parts = m[1].split(',').map((x) => parseFloat(x));
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
        };
        const lum = ({ r, g, b }) => {
          const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const ratio = (fg, bg) => {
          const a = lum(fg); const b = lum(bg);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        };
        const bgOf = (el) => {
          let n = el;
          while (n && n !== document.documentElement) {
            const c = parse(getComputedStyle(n).backgroundColor);
            if (c && c.a > 0.85) return c;
            n = n.parentElement;
          }
          return { r: 252, g: 249, b: 247, a: 1 };
        };
        const out = [];
        const walker = document.createTreeWalker(document.querySelector('.rpt'), NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const text = (node.nodeValue || '').trim();
          if (!text) continue;
          const el = node.parentElement;
          if (!el || el.offsetParent === null) continue;
          const st = getComputedStyle(el);
          const fg = parse(st.color);
          if (!fg) continue;
          const bg = bgOf(el);
          const size = parseFloat(st.fontSize);
          const bold = Number(st.fontWeight) >= 700;
          const large = size >= 24 || (size >= 18.66 && bold);
          const need = large ? 3 : 4.5;
          const cr = ratio(fg, bg);
          if (cr + 0.05 < need) out.push({ text: text.slice(0, 30), color: st.color, bg: `rgb(${bg.r},${bg.g},${bg.b})`, size, cr: Math.round(cr * 100) / 100 });
        }
        return out;
      });
      assert.deepEqual(failures, [], `low-contrast text at ${width} on ${p.path}`);

      const aria = await page.evaluate(() => ({
        lang: document.documentElement.getAttribute('lang'),
        labelledNav: [...document.querySelectorAll('nav')].every((n) => n.getAttribute('aria-label')),
        ariaSelected: document.querySelectorAll('.rpt button[aria-selected]').length,
      }));
      assert.equal(aria.lang, 'en');
      assert.equal(aria.labelledNav, true);
      assert.equal(aria.ariaSelected, 0);
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      await page.close();
    }
  }

  // Group detail keyboard + ARIA specifics: focusable section headings, aria-pressed segmented control, keyboard toggle.
  const page = await newPage(390);
  await open(page, main.base, `/tracking/${xId}`, '[data-group-status]');
  const headings = await page.evaluate(() => ({
    metrics: document.querySelector('#group-metrics')?.tabIndex,
    manage: document.querySelector('#group-manage')?.tabIndex,
  }));
  assert.deepEqual(headings, { metrics: -1, manage: -1 }, 'section headings are focus targets');
  const pressed = await page.$$eval('.seg button', (els) => els.map((b) => b.getAttribute('aria-pressed')));
  assert.deepEqual(pressed, ['true', 'false']);
  // Reach the Weekly segmented button with the keyboard alone and press Enter.
  await page.evaluate(() => document.body.focus());
  let found = false;
  for (let i = 0; i < 60 && !found; i += 1) {
    await page.keyboard.press('Tab');
    found = await page.evaluate(() => document.activeElement?.textContent?.trim() === 'Weekly' && document.activeElement?.closest('.seg') !== null);
  }
  assert.equal(found, true, 'Weekly is reachable by Tab');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.seg button:nth-child(2)')?.getAttribute('aria-pressed') === 'true', { timeout: 8000 });
  await settle(page);
  await page.close();
});
