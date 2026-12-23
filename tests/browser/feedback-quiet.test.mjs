// Quiet feedback on the reading surfaces — proved in a real browser against the real API.
//
// Card C asked for ordinary feedback to stop feeling like grading without losing a single
// thing the data model records. These tests therefore drive the built React bundle (served
// by scripts/feedback-preview.mjs over the real /api/v1 object handler and a node:sqlite D1
// shim) and then read the persisted rating back over HTTP:
//
//   * the Feed and Inbox render small muted marks — no bordered pills — always visible;
//   * one tap records a rating bound to the exact revision/content hash shown, and it is
//     still there after a reload;
//   * reasons and a note save as a correction on the same binding and read back after reload;
//   * a second tap withdraws (the immutable chain keeps the history);
//   * Inbox keeps Move to Work / Mark as Read primary, with reasons collapsed by default;
//   * Mark as Read records *no* rating at all — only the `marked_read` behavioural event.
//
//   node --test tests/browser/feedback-quiet.test.mjs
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

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.ok(res.ok, `${method} ${path} → ${res.status}`);
  return res.json();
}

const ratingsFor = async (objectId) =>
  (await api(`/feedback/ratings?targetObjectId=${encodeURIComponent(objectId)}&order=desc&limit=500`)).ratings;

async function waitForRating(objectId, predicate, what, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < until) {
    last = await ratingsFor(objectId);
    const found = last.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`timed out waiting for ${what}; ratings=${JSON.stringify(last.map((r) => ({ kind: r.feedback_kind, tags: r.tags, comment: r.comment, withdrawn: r.withdrawn })))}`);
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 350, timeout: 15_000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

async function openAt(page, path) {
  await page.goto(base + path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fd-item, .ib-item', { timeout: 15_000 });
  await settle(page);
}

/** Click a button inside the list row whose title contains `title`. Buttons match by exact
 *  visible text or aria-label, so "Detail" never matches "Details". */
async function clickInRow(page, { list, title, label }) {
  const result = await page.evaluate(({ list, title, label }) => {
    const rows = [...document.querySelectorAll(list)];
    const row = rows.find((el) => (el.querySelector('.fd-title, .ib-title')?.textContent || '').includes(title));
    if (!row) return `no row matching ${title}`;
    const wanted = label.toLowerCase();
    const btn = [...row.querySelectorAll('button')].find((b) =>
      (b.textContent || '').trim().toLowerCase() === wanted
      || (b.getAttribute('aria-label') || '').toLowerCase() === wanted);
    if (!btn) return `no button "${label}" in row ${title}`;
    btn.click();
    return 'ok';
  }, { list, title, label });
  assert.equal(result, 'ok');
  await settle(page);
}

async function rowState(page, { list, title }) {
  return page.evaluate(({ list, title }) => {
    const row = [...document.querySelectorAll(list)]
      .find((el) => (el.querySelector('.fd-title, .ib-title')?.textContent || '').includes(title));
    if (!row) return null;
    const fb = row.querySelector('.fb');
    const buttons = [...(fb?.querySelectorAll('.fb-q-btn') || [])];
    return {
      quiet: Boolean(fb?.classList.contains('fb--quiet')),
      pills: row.querySelectorAll('.fb-chip').length,
      pressed: buttons.filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => (b.textContent || '').trim()),
      labels: buttons.map((b) => (b.textContent || '').trim()),
      reasonCount: fb?.querySelectorAll('.fb-reason').length ?? 0,
      noteValue: fb?.querySelector('.fb-note')?.value ?? null,
      pressedReasons: [...(fb?.querySelectorAll('.fb-reason[aria-pressed="true"]') || [])]
        .map((b) => (b.textContent || '').trim()),
      moreLabel: [...(fb?.querySelectorAll('.fb-q-more') || [])].map((b) => (b.textContent || '').trim())[0],
    };
  }, { list, title });
}

async function typeNote(page, { list, title, text }) {
  const ok = await page.evaluate(({ list, title, text }) => {
    const row = [...document.querySelectorAll(list)]
      .find((el) => (el.querySelector('.fd-title, .ib-title')?.textContent || '').includes(title));
    const ta = row?.querySelector('.fb-note');
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, { list, title, text });
  assert.ok(ok, 'the note field is open');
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

async function newPage(width = 390, height = 900) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.setUserAgent(width < 500
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36');
  page.on('pageerror', (e) => pageErrors.push(`${width}px: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`${width}px console: ${m.text()}`); });
  return page;
}

test('Feed renders feedback as a small muted mark, not a grading pill', { skip }, async () => {
  const page = await newPage(390);
  await openAt(page, '/');
  const rows = await page.evaluate(() => [...document.querySelectorAll('.fd-item')].map((row) => {
    const fb = row.querySelector('.fb');
    const buttons = [...(fb?.querySelectorAll('.fb-q-btn') || [])];
    const btn = buttons[0];
    const cs = btn && getComputedStyle(btn);
    const idle = buttons.find((b) => b.getAttribute('aria-pressed') !== 'true');
    const idleCs = idle && getComputedStyle(idle);
    const title = row.querySelector('.fd-title');
    return {
      quiet: Boolean(fb?.classList.contains('fb--quiet')),
      pills: row.querySelectorAll('.fb-chip').length,
      borderTop: cs?.borderTopWidth ?? null,
      borderLeft: cs?.borderLeftWidth ?? null,
      fontSize: cs ? parseFloat(cs.fontSize) : 0,
      titleFontSize: title ? parseFloat(getComputedStyle(title).fontSize) : 0,
      idleColor: idleCs?.color ?? '',
      height: btn?.getBoundingClientRect().height ?? 0,
      top: fb?.getBoundingClientRect().top ?? -1,
      hasIcon: Boolean(fb?.querySelector('svg.fb-qicon')),
      labels: [...(fb?.querySelectorAll('.fb-q-label') || [])].map((s) => s.textContent.trim()),
    };
  }));
  assert.equal(rows.length, 3, 'the seeded feed');
  for (const row of rows) {
    assert.equal(row.quiet, true, 'the Feed uses the quiet density');
    assert.equal(row.pills, 0, 'no bordered Useful/Not-useful pills remain on the Feed');
    assert.equal(row.borderTop, '0px', 'reaction marks have no box');
    assert.equal(row.borderLeft, '0px');
    assert.ok(row.hasIcon, 'a small icon carries the reaction');
    assert.deepEqual(row.labels, ['Useful', 'Not useful']);
    assert.ok(row.fontSize <= 13, `reaction label stays small (${row.fontSize}px)`);
    assert.ok(row.fontSize < row.titleFontSize * 0.8, `reaction is quieter than the headline (${row.fontSize} < ${row.titleFontSize})`);
    assert.equal(row.idleColor, 'rgb(139, 131, 148)', 'unpressed marks are muted grey, not body ink');
    assert.ok(row.height >= 40, `tap target stays usable (${row.height}px)`);
    assert.ok(row.top > 0, 'controls are in normal flow — never hover-only');
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflow, 0, 'no horizontal scroll at 390');
  assert.deepEqual(pageErrors, []);
  await page.close();
});

test('one tap persists a rating bound to the exact revision, and it survives reload', { skip }, async () => {
  const page = await newPage(390);
  const dispatch = (await api('/dispatches?status=all')).dispatches
    .find((d) => d.slug === 'weekly-market-scan-dec-05');
  assert.ok(dispatch?.currentRevisionId, 'the seeded dispatch carries a revision');

  await openAt(page, '/');
  assert.deepEqual((await ratingsFor(dispatch.id)).length, 0, 'nothing rated yet');

  await clickInRow(page, { list: '.fd-item', title: 'Weekly market scan', label: 'Useful' });
  const rating = await waitForRating(dispatch.id, (r) => r.feedback_kind === 'rating' && !r.superseded_by, 'the first rating');

  assert.equal(rating.target_object_id, dispatch.id);
  assert.equal(rating.target_revision_id, dispatch.currentRevisionId, 'bound to the revision the card showed');
  assert.equal(rating.content_hash, dispatch.content_hash, 'and to its content hash');
  assert.deepEqual(rating.tags, ['fb.usefulness.useful'], 'an explicit usefulness label');
  assert.equal(rating.feedback_kind, 'rating');
  assert.equal(rating.label_kind, 'explicit-human-evaluation');
  assert.equal(rating.withdrawn, false);
  assert.equal(rating.binding, 'exact-revision');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fd-item');
  await settle(page);
  const state = await rowState(page, { list: '.fd-item', title: 'Weekly market scan' });
  assert.deepEqual(state.pressed, ['Useful'], 'the stored rating is readable back after reload');

  // And the quiet control did not create a second, silent rating on the reload.
  assert.equal((await ratingsFor(dispatch.id)).length, 1);
  await page.close();
});

test('reasons and a note save as a correction on the same binding and read back after reload', { skip }, async () => {
  const page = await newPage(390);
  const dispatch = (await api('/dispatches?status=all')).dispatches
    .find((d) => d.slug === 'pricing-experiment-readout');
  assert.deepEqual((await ratingsFor(dispatch.id)).length, 0);

  await openAt(page, '/');
  await clickInRow(page, { list: '.fd-item', title: 'Pricing experiment', label: 'Useful' });
  const first = await waitForRating(dispatch.id, (r) => r.feedback_kind === 'rating', 'the initial rating');

  // Reasons and the note stay collapsed until asked for.
  let state = await rowState(page, { list: '.fd-item', title: 'Pricing experiment' });
  assert.equal(state.reasonCount, 0, 'reason tags are collapsed by default');
  assert.equal(state.noteValue, null, 'the note field is collapsed by default');

  await clickInRow(page, { list: '.fd-item', title: 'Pricing experiment', label: 'Add detail' });
  state = await rowState(page, { list: '.fd-item', title: 'Pricing experiment' });
  assert.ok(state.reasonCount > 0, 'reasons appear on expand');

  await clickInRow(page, { list: '.fd-item', title: 'Pricing experiment', label: 'Actionable' });
  await typeNote(page, { list: '.fd-item', title: 'Pricing experiment', text: 'The annual toggle is the part I needed.' });
  await clickInRow(page, { list: '.fd-item', title: 'Pricing experiment', label: 'Save' });

  const correction = await waitForRating(dispatch.id, (r) => r.feedback_kind === 'correction', 'the correction');
  assert.equal(correction.target_revision_id, dispatch.currentRevisionId, 'the correction keeps the exact revision');
  assert.equal(correction.content_hash, dispatch.content_hash);
  assert.equal(correction.corrects, first.id, 'the earlier rating is superseded, not overwritten');
  assert.deepEqual(correction.tags, ['fb.usefulness.useful', 'fb.actionability.actionable']);
  assert.equal(correction.comment, 'The annual toggle is the part I needed.');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fd-item');
  await settle(page);
  state = await rowState(page, { list: '.fd-item', title: 'Pricing experiment' });
  assert.deepEqual(state.pressed, ['Useful']);
  assert.equal(state.moreLabel, 'Detail', 'the row knows a reason/note already exists');

  await clickInRow(page, { list: '.fd-item', title: 'Pricing experiment', label: 'Detail' });
  state = await rowState(page, { list: '.fd-item', title: 'Pricing experiment' });
  assert.deepEqual(state.pressedReasons, ['Actionable'], 'the reason reads back after reload');
  assert.equal(state.noteValue, 'The annual toggle is the part I needed.', 'the note reads back after reload');

  // The chain is intact: both rows are still stored, the old one marked superseded.
  const chain = await ratingsFor(dispatch.id);
  assert.equal(chain.length, 2);
  assert.equal(chain.find((r) => r.id === first.id).superseded_by, correction.id);
  await page.close();
});

test('a second tap withdraws through the quiet control without deleting the history', { skip }, async () => {
  const page = await newPage(390);
  const dispatch = (await api('/dispatches?status=all')).dispatches
    .find((d) => d.slug === 'hiring-loop-notes');
  const seeded = (await ratingsFor(dispatch.id)).find((r) => !r.superseded_by);
  assert.ok(seeded, 'the preview seeds a rating on this dispatch');

  await openAt(page, '/');
  const title = 'Hiring loop notes';
  await clickInRow(page, { list: '.fd-item', title, label: 'Useful' }); // same verdict → withdraw
  // A withdrawal is stored as a correction with `withdrawn: true` and no tags; the
  // earlier judgement is superseded rather than deleted.
  const withdrawal = await waitForRating(dispatch.id, (r) => r.withdrawn === true, 'the withdrawal');
  assert.equal(withdrawal.withdrawn, true);
  assert.equal(withdrawal.corrects, seeded.id);
  assert.deepEqual(withdrawal.tags, []);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.fd-item');
  await settle(page);
  const state = await rowState(page, { list: '.fd-item', title });
  assert.deepEqual(state.pressed, [], 'nothing is pressed once the rating is withdrawn');

  const chain = await ratingsFor(dispatch.id);
  assert.equal(chain.length, 2, 'the original judgement is still stored');
  assert.equal(chain.find((r) => r.id === seeded.id).superseded_by, withdrawal.id);
  await page.close();
});

test('Inbox keeps Move to Work / Mark as Read primary and feedback subordinate and collapsed', { skip }, async () => {
  const page = await newPage(390);
  await openAt(page, '/inbox');

  // An FYI update is read-only: its row actions are quiet, it carries no rating
  // control and no purple primary (K10 attention queue; 0553164 quiet ••• menu).
  const fyi = await page.evaluate(() => {
    const item = [...document.querySelectorAll('.ib-item')]
      .find((el) => (el.querySelector('.ib-title')?.textContent || '').includes('Staging passed'));
    if (!item) return null;
    const box = (el) => el.getBoundingClientRect();
    return {
      isFyi: item.classList.contains('ib-item--fyi'),
      feedback: Boolean(item.querySelector('.fb')),
      chips: item.querySelectorAll('.fb-chip').length,
      primaries: item.querySelectorAll('.ib-btn.primary').length,
      read: [...item.querySelectorAll('.ib-read')].map((b) => ({
        text: (b.textContent || '').trim(), height: box(b).height,
      })),
    };
  });
  assert.ok(fyi, 'the FYI item is in the queue');
  assert.equal(fyi.isFyi, true);
  assert.equal(fyi.feedback, false, 'an FYI update carries no rating control');
  assert.equal(fyi.primaries, 0, 'an FYI update does not get a purple primary');
  assert.equal(fyi.chips, 0, 'no grading pills in the Inbox');
  assert.ok(fyi.read.some((b) => /mark as read/i.test(b.text)), 'Mark as read stays available on an FYI');
  assert.ok(fyi.read.some((b) => /move to work/i.test(b.text)), 'Move to Work stays available on an FYI');
  for (const b of fyi.read) assert.ok(b.height >= 44, `${b.text} is a full-size target (${b.height}px)`);

  // An actionable item keeps its purple primary; feedback sits below it as an
  // unfilled quiet control with reasons and notes collapsed.
  const title = 'Approve the revised onboarding copy';
  const layout = await page.evaluate((title) => {
    const item = [...document.querySelectorAll('.ib-item')]
      .find((el) => (el.querySelector('.ib-title')?.textContent || '').includes(title));
    if (!item) return null;
    const box = (el) => el.getBoundingClientRect();
    const primary = item.querySelector('.ib-btn.primary');
    const fb = item.querySelector('.fb');
    const fbBtn = fb && [...fb.querySelectorAll('.fb-q-btn')].find((b) => /not useful/i.test(b.textContent || ''));
    return {
      primaryHeight: primary ? box(primary).height : null,
      primaryTop: primary ? box(primary).top : null,
      primaryBg: primary ? getComputedStyle(primary).backgroundColor : null,
      quiet: fb ? fb.classList.contains('fb--quiet') : null,
      feedbackTop: fb ? box(fb).top : null,
      fbBtnHeight: fbBtn ? box(fbBtn).height : null,
      fbBtnBg: fbBtn ? getComputedStyle(fbBtn).backgroundColor : null,
      pills: item.querySelectorAll('.fb-chip').length,
      reasonCount: fb ? fb.querySelectorAll('.fb-reason').length : 0,
      noteVisible: fb ? Boolean(fb.querySelector('.fb-note')) : null,
    };
  }, title);
  assert.ok(layout, 'the actionable item is in the queue');
  assert.equal(layout.quiet, true, 'feedback is the quiet variant');
  assert.equal(layout.pills, 0, 'no grading pills in the Inbox');
  assert.ok(layout.primaryHeight >= 44, `Move to Work is a full-size target (${layout.primaryHeight}px)`);
  assert.ok(layout.fbBtnHeight >= 44, `feedback keeps a full-size tap target (${layout.fbBtnHeight}px)`);
  assert.equal(layout.fbBtnBg, 'rgba(0, 0, 0, 0)', 'feedback is an unfilled quiet control, not a pill');
  assert.ok(layout.primaryTop < layout.feedbackTop, 'the queue action comes first');
  assert.equal(layout.primaryBg, 'rgb(109, 53, 197)', 'Move to Work remains the purple primary');
  assert.equal(layout.reasonCount, 0, 'reason tags start collapsed');
  assert.equal(layout.noteVisible, false, 'the note starts collapsed');

  await clickInRow(page, { list: '.ib-item', title, label: 'Add detail' });
  const asked = await rowState(page, { list: '.ib-item', title });
  assert.notEqual(asked.noteValue, null, 'the note opens on demand');
  assert.equal(asked.reasonCount, 0, 'reasons wait for a verdict first');
  assert.deepEqual(asked.pressed, [], 'opening the detail saves nothing by itself');
  await page.close();
});

test('Mark as Read records no feedback at all — only a behavioural event', { skip }, async () => {
  const page = await newPage(390);
  const title = 'Approve the revised onboarding copy';
  const item = (await api('/inbox')).active.find((i) => (i.title || '').includes('Approve the revised'));
  assert.ok(item, 'the seeded inbox item exists');
  const objectId = item.object_id || item.id;
  assert.deepEqual(await ratingsFor(objectId), [], 'no rating before the read');

  await openAt(page, '/inbox');
  await clickInRow(page, { list: '.ib-item', title, label: 'Mark as Read' });
  await settle(page);

  const stillListed = await page.evaluate(({ title }) => [...document.querySelectorAll('.ib-item')]
    .some((el) => (el.querySelector('.ib-title')?.textContent || '').includes(title)), { title });
  assert.equal(stillListed, false, 'the item left the active queue');

  assert.deepEqual(await ratingsFor(objectId), [], 'marking as read wrote no rating');
  assert.deepEqual(await ratingsFor(item.id), [], 'and no rating against the projection id either');

  const behaviour = await api(`/objects/${encodeURIComponent(objectId)}/behavior`);
  const signals = behaviour.events.map((e) => e.type);
  assert.ok(signals.includes('behavior.marked_read'), `marked_read recorded (${signals.join(', ')})`);
  for (const event of behaviour.events) {
    assert.equal(event.is_preference_label, false, 'a behavioural event is never a preference label');
    assert.equal(event.label_kind, 'behavioral-observation');
  }
  assert.equal(behaviour.events.some((e) => (e.tags || []).length), false, 'no tags were invented');

  // Nothing anywhere in the workspace claims this item was not useful.
  const all = (await api('/feedback/ratings?limit=500&order=desc')).ratings;
  assert.equal(all.filter((r) => r.target_object_id === objectId).length, 0);
  await page.close();
});
