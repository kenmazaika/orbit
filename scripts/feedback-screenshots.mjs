#!/usr/bin/env node
// Real screenshots and assertions for the Feed / Inbox feedback controls.
//
// Drives the built React app against the local preview (scripts/feedback-preview.mjs),
// which serves the real API over the D1 shim. Every check below reads the rendered DOM
// or the persisted rating over HTTP — nothing is mocked and no state is injected into
// the page.
//
// Usage:
//   node scripts/feedback-screenshots.mjs --base http://127.0.0.1:4321 --out ./screenshots
//
// It asserts, in order:
//   * Feed and Inbox each render one feedback control per rateable object;
//   * a pre-existing rating is visible on load (read-back, not just write);
//   * one tap records a rating with no dialog and no page navigation;
//   * a second tap on the other reaction is a correction that supersedes the first;
//   * a third tap on the current reaction withdraws it;
//   * optional reasons + free text save as a correction and come back after reload;
//   * on Inbox the primary actions (Move to Work / Mark as Read) stay above the
//     feedback control, larger, and enabled — evaluation is never more prominent;
//   * at 390px the page does not scroll sideways and the tap targets stay >= 36px.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:4321');
const OUT = arg('out', 'screenshots');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
mkdirSync(OUT, { recursive: true });

const checks = [];
function check(name, condition, detail = '') {
  if (!condition) throw new Error(`FAILED ${name}${detail ? ` — ${detail}` : ''}`);
  checks.push(name);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + '/api/v1' + path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1', '--lang=en-US'],
});

const pageErrors = [];
async function pageFor(width, height) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: width < 500 ? 2 : 1 });
  await page.setUserAgent(width < 500
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36');
  page.on('pageerror', (e) => pageErrors.push(`${width}px: ${e.message}`));
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 350, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
}

async function shot(page, name, fullPage = true, { hideFixed = fullPage } = {}) {
  await settle(page);
  let style = null;
  if (fullPage && hideFixed) {
    // A fixed bottom dock lands mid-page in a full-page capture. Hide it for the
    // content shot only; viewport shots keep the real dock.
    style = await page.addStyleTag({ content: '.dock{display:none !important}' });
  }
  const path = join(OUT, name);
  await page.screenshot({ path, fullPage });
  if (style) await style.evaluate((el) => el.remove());
  console.log('wrote', path);
}

/** Index of the nth item matching `scope` whose text contains `text`. */
async function indexOfItem(page, scope, text) {
  const i = await page.evaluate((sel, wanted) => [...document.querySelectorAll(sel)]
    .findIndex((el) => (el.textContent || '').includes(wanted)), scope, text);
  check(`found ${scope} containing "${text}"`, i >= 0, `index ${i}`);
  return i;
}

/** Click a feedback chip by its label inside the nth item matching `scope`. */
async function clickChip(page, scope, index, label) {
  const clicked = await page.evaluate((sel, i, wanted) => {
    const item = document.querySelectorAll(sel)[i];
    if (!item) return false;
    const btn = [...item.querySelectorAll('.fb-chip, .fb-q-btn')]
      .find((b) => (b.textContent || '').includes(wanted));
    if (!btn) return false;
    btn.click();
    return true;
  }, scope, index, label);
  check(`click ${label} on ${scope}[${index}]`, clicked);
}

async function chipStates(page, scope, index) {
  return page.evaluate((sel, i) => {
    const item = document.querySelectorAll(sel)[i];
    return [...item.querySelectorAll('.fb-chip, .fb-q-btn')].map((b) => ({
      text: (b.textContent || '').replace(/\s+/g, ' ').trim(),
      pressed: b.getAttribute('aria-pressed') === 'true',
      height: b.getBoundingClientRect().height,
      fontSize: parseFloat(getComputedStyle(b).fontSize),
      background: getComputedStyle(b).backgroundColor,
    }));
  }, scope, index);
}

async function noDialog(page, where) {
  const dialogs = await page.evaluate(() => document.querySelectorAll('dialog[open], [role="dialog"]').length);
  check(`no dialog after ${where}`, dialogs === 0, `${dialogs} dialog(s) open`);
}

async function expectNoOverflow(page, where) {
  const over = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  check(`${where}: no horizontal scroll`, over.scroll <= over.client + 1, `${over.scroll} > ${over.client}`);
}

async function waitPressed(page, scope, index, label) {
  await page.waitForFunction((sel, i, wanted) => {
    const item = document.querySelectorAll(sel)[i];
    const btn = [...(item?.querySelectorAll('.fb-chip, .fb-q-btn') || [])].find((b) => (b.textContent || '').includes(wanted));
    return btn?.getAttribute('aria-pressed') === 'true';
  }, { timeout: 8000 }, scope, index, label);
}

// ---------------------------------------------------------------- ground truth ---
const dispatches = (await api('/dispatches?status=all&limit=100')).dispatches;
check('three dispatches seeded', dispatches.length === 3, String(dispatches.length));
check('dispatches expose a revision id', dispatches.every((d) => d.currentRevisionId && d.content_hash));
const inbox = (await api('/inbox')).active;
check('three inbox items seeded', inbox.length === 3, String(inbox.length));
check('inbox items expose a content hash', inbox.every((i) => i.content_hash));

const SCAN = 'Weekly market scan';
const HIRING = 'Hiring loop notes';
const APPROVAL = 'Approve the revised onboarding copy';
const STAGING = 'Staging passed the checkout smoke test';

const scan = dispatches.find((d) => d.title.includes(SCAN));
const hiring = dispatches.find((d) => d.title.includes(HIRING));
const approval = inbox.find((i) => i.title.includes(APPROVAL));
const staging = inbox.find((i) => i.title.includes(STAGING));
check('seed lookup', Boolean(scan && hiring && approval && staging));

const ratingForRevision = async (revisionId) => (await api('/feedback/ratings?limit=500&order=desc'))
  .ratings.filter((r) => r.target_revision_id === revisionId);
const ratingForObject = async (objectId) => (await api('/feedback/ratings?limit=500&order=desc'))
  .ratings.filter((r) => r.target_object_id === objectId);

// ------------------------------------------------------------------- desktop ---
const desktop = await pageFor(1280, 900);
await desktop.goto(BASE + '/', { waitUntil: 'networkidle0' });
await desktop.waitForSelector('.fd-item');

check('feed renders every dispatch', (await desktop.$$('.fd-item')).length === 3);
check('every feed row carries a feedback control', (await desktop.$$('.fd-item .fb')).length === 3);
const scanIdx = await indexOfItem(desktop, '.fd-item', SCAN);
const hiringIdx = await indexOfItem(desktop, '.fd-item', HIRING);

// The seeded rating on the hiring note must be visible before any interaction.
const seededRow = await chipStates(desktop, '.fd-item', hiringIdx);
check('seeded rating is visible on load', seededRow.some((c) => c.pressed && c.text.includes('Useful')), JSON.stringify(seededRow));
await shot(desktop, 'desktop-feed.png');
await shot(desktop, 'desktop-feed-viewport.png', false);

// One tap: no dialog, no navigation, rating persisted against the exact revision.
await clickChip(desktop, '.fd-item', scanIdx, 'Useful');
await waitPressed(desktop, '.fd-item', scanIdx, 'Useful');
await noDialog(desktop, 'one-tap Useful on Feed');
check('feed url unchanged by a reaction', desktop.url() === BASE + '/', desktop.url());
let ratings = await ratingForRevision(scan.currentRevisionId);
check('one tap wrote one rating', ratings.length === 1, `${ratings.length} ratings`);
check('rating carries the verdict tag', ratings[0].tags.includes('fb.usefulness.useful'), JSON.stringify(ratings[0].tags));
check('rating binds to the exact revision', ratings[0].target_revision_id === scan.currentRevisionId);
check('rating stores the shown content hash', ratings[0].content_hash === scan.content_hash);
check('rating names the catalog version', ratings[0].tag_catalog_version === 'feedback_tags/v1', ratings[0].tag_catalog_version);
await shot(desktop, 'desktop-feed-useful.png', false);

// Optional detail: a reason + a note is a correction of the same judgement.
await desktop.evaluate((i) => document.querySelectorAll('.fd-item')[i].querySelector('.fb-more, .fb-q-more').click(), scanIdx);
await desktop.waitForSelector('.fd-item .fb-detail');
await desktop.evaluate((i) => {
  const panel = document.querySelectorAll('.fd-item')[i].querySelector('.fb-detail');
  [...panel.querySelectorAll('.fb-reason')].find((b) => b.textContent.includes('Actionable')).click();
}, scanIdx);
await desktop.type('.fd-item .fb-note', 'The recommendation is the bit I would use.');
await shot(desktop, 'desktop-feed-detail.png', false);
await desktop.evaluate((i) => {
  const panel = document.querySelectorAll('.fd-item')[i].querySelector('.fb-detail');
  [...panel.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save').click();
}, scanIdx);
await desktop.waitForFunction((i) => document.querySelectorAll('.fd-item')[i]
  .querySelector('.fb-status')?.textContent?.includes('saved'), { timeout: 8000 }, scanIdx);
await noDialog(desktop, 'detail save on Feed');
ratings = await ratingForRevision(scan.currentRevisionId);
check('detail save appends a correction, not an edit', ratings.length === 2, `${ratings.length} ratings`);
const superseded = ratings.filter((r) => r.superseded_by);
check('exactly one rating is superseded', superseded.length === 1, JSON.stringify(ratings.map((r) => r.superseded_by)));
let live = ratings.find((r) => !r.superseded_by);
check('the superseded row points at the live correction', superseded[0].superseded_by === live.id);
check('correction keeps the verdict and adds the reason', live.tags.includes('fb.usefulness.useful') && live.tags.includes('fb.actionability.actionable'), JSON.stringify(live.tags));
check('correction keeps the note', live.comment === 'The recommendation is the bit I would use.', live.comment);

// Change of mind: a different reaction is a correction of the live rating.
await clickChip(desktop, '.fd-item', scanIdx, 'Not useful');
await waitPressed(desktop, '.fd-item', scanIdx, 'Not useful');
await settle(desktop);
const states = await chipStates(desktop, '.fd-item', scanIdx);
check('only one reaction is pressed at a time', states.filter((c) => c.pressed).length === 1, JSON.stringify(states));
ratings = await ratingForRevision(scan.currentRevisionId);
live = ratings.find((r) => !r.superseded_by);
check('changing the reaction is a correction', live.feedback_kind === 'correction', live.feedback_kind);
check('the new verdict replaced the old tag', live.tags.includes('fb.usefulness.not_useful') && !live.tags.includes('fb.usefulness.useful'), JSON.stringify(live.tags));

// Withdraw: tapping the current reaction again removes it.
await clickChip(desktop, '.fd-item', scanIdx, 'Not useful');
await desktop.waitForFunction((i) => {
  const item = document.querySelectorAll('.fd-item')[i];
  return [...item.querySelectorAll('.fb-chip, .fb-q-btn')].every((b) => b.getAttribute('aria-pressed') !== 'true');
}, { timeout: 8000 }, scanIdx);
await noDialog(desktop, 'withdraw on Feed');
ratings = await ratingForRevision(scan.currentRevisionId);
const afterWithdraw = ratings.find((r) => !r.superseded_by);
check('withdrawing records a withdrawal', afterWithdraw.withdrawn === true, JSON.stringify(afterWithdraw));
check('withdrawing keeps the full history', ratings.length === 4, `${ratings.length} ratings`);

// Leave the feed rated for the mobile pass and the reload check.
await clickChip(desktop, '.fd-item', scanIdx, 'Useful');
await waitPressed(desktop, '.fd-item', scanIdx, 'Useful');

// Note detail page uses the same control bound to the dispatch revision.
await desktop.goto(BASE + '/notes/' + hiring.slug, { waitUntil: 'networkidle0' });
await desktop.waitForSelector('.fd-article .fb');
const noteStates = await chipStates(desktop, '.fd-article', 0);
check('note page shows the seeded rating', noteStates.some((c) => c.pressed && c.text.includes('Useful')), JSON.stringify(noteStates));
check('note page has no legacy feedback strip', (await desktop.$$('.fb-strip, .fb-send')).length === 0);
await shot(desktop, 'desktop-note.png');

// --------------------------------------------------------------------- inbox ---
await desktop.goto(BASE + '/inbox', { waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ib-item');
check('inbox renders every item', (await desktop.$$('.ib-item')).length === 3);
check('every inbox item carries a feedback control', (await desktop.$$('.ib-item .fb')).length === 3);
const approvalIdx = await indexOfItem(desktop, '.ib-item', APPROVAL);
const stagingIdx = await indexOfItem(desktop, '.ib-item', STAGING);

const structure = await desktop.evaluate((i) => {
  const item = document.querySelectorAll('.ib-item')[i];
  const primary = item.querySelector('.ib-btn.primary');
  const read = item.querySelector('.ib-btn.ghost');
  const fb = item.querySelector('.fb');
  const chip = fb.querySelector('.fb-chip, .fb-q-btn');
  const box = (el) => el.getBoundingClientRect();
  return {
    primaryLabel: (primary?.textContent || '').trim(),
    readLabel: (read?.textContent || '').trim(),
    primaryFirst: Boolean(primary && fb && (primary.compareDocumentPosition(fb) & Node.DOCUMENT_POSITION_FOLLOWING)),
    feedbackBelowPrimary: box(fb).top >= box(primary).bottom - 1,
    primaryEnabled: !primary.disabled,
    readEnabled: !read.disabled,
    primaryHeight: box(primary).height,
    chipHeight: box(chip).height,
    primaryFont: parseFloat(getComputedStyle(primary).fontSize),
    chipFont: parseFloat(getComputedStyle(chip).fontSize),
    primaryBackground: getComputedStyle(primary).backgroundColor,
    chipBackground: getComputedStyle(chip).backgroundColor,
  };
}, approvalIdx);
check('Move to Work is present and enabled', structure.primaryLabel === 'Move to Work' && structure.primaryEnabled, JSON.stringify(structure));
check('Mark as Read is present and enabled', structure.readLabel === 'Mark as Read' && structure.readEnabled, JSON.stringify(structure));
check('primary action precedes feedback in the DOM', structure.primaryFirst);
check('feedback renders below the primary action', structure.feedbackBelowPrimary, JSON.stringify(structure));
check('feedback chip is shorter than the primary action', structure.chipHeight < structure.primaryHeight, `${structure.chipHeight} vs ${structure.primaryHeight}`);
check('feedback chip is smaller type than the primary action', structure.chipFont < structure.primaryFont, `${structure.chipFont} vs ${structure.primaryFont}`);
check('primary action keeps the filled treatment', structure.primaryBackground !== structure.chipBackground, `${structure.primaryBackground} vs ${structure.chipBackground}`);

const seededInbox = await chipStates(desktop, '.ib-item', stagingIdx);
check('seeded inbox rating is visible on load', seededInbox.some((c) => c.pressed && c.text.includes('Not useful')), JSON.stringify(seededInbox));
await shot(desktop, 'desktop-inbox.png');

// One tap on an inbox item, then optional detail.
await clickChip(desktop, '.ib-item', approvalIdx, 'Useful');
await waitPressed(desktop, '.ib-item', approvalIdx, 'Useful');
await noDialog(desktop, 'one-tap Useful on Inbox');
check('inbox reaction did not navigate away', desktop.url() === BASE + '/inbox', desktop.url());
let inboxRatings = await ratingForObject(approval.object_id);
check('inbox reaction persisted', inboxRatings.length === 1, `${inboxRatings.length}`);
check('inbox rating binds to the shown content hash', inboxRatings[0].content_hash === approval.content_hash);
check('inbox rating is content-hash bound', inboxRatings[0].binding === 'content-hash', inboxRatings[0].binding);
await shot(desktop, 'desktop-inbox-useful.png', false);

await desktop.evaluate((i) => document.querySelectorAll('.ib-item')[i].querySelector('.fb-more, .fb-q-more').click(), approvalIdx);
await desktop.waitForSelector('.ib-item .fb-detail');
await desktop.evaluate((i) => {
  const panel = document.querySelectorAll('.ib-item')[i].querySelector('.fb-detail');
  [...panel.querySelectorAll('.fb-reason')].find((b) => b.textContent.includes('Relevant right now')).click();
}, approvalIdx);
await desktop.type('.ib-item .fb-note', 'Useful now, not later.');
await shot(desktop, 'desktop-inbox-detail.png', false);
await desktop.evaluate((i) => {
  const panel = document.querySelectorAll('.ib-item')[i].querySelector('.fb-detail');
  [...panel.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save').click();
}, approvalIdx);
await desktop.waitForFunction((i) => document.querySelectorAll('.ib-item')[i]
  .querySelector('.fb-status')?.textContent?.includes('saved'), { timeout: 8000 }, approvalIdx);
inboxRatings = await ratingForObject(approval.object_id);
const inboxLive = inboxRatings.find((r) => !r.superseded_by);
check('inbox detail save is a correction', inboxLive.feedback_kind === 'correction' && inboxRatings.length === 2, JSON.stringify({ n: inboxRatings.length, kind: inboxLive.feedback_kind }));
check('inbox reasons and note are stored', inboxLive.tags.includes('fb.relevance.relevant_now') && inboxLive.comment === 'Useful now, not later.', JSON.stringify({ tags: inboxLive.tags, comment: inboxLive.comment }));
const detailed = await desktop.waitForFunction((i) => document.querySelectorAll('.ib-item')[i]
  ?.querySelector('.fb-more, .fb-q-more')?.textContent?.trim() === 'Detail', { timeout: 5000 }, approvalIdx)
  .then(() => true).catch(() => false);
check('the control now offers the saved detail', detailed);

// Read-back after a reload: the state is from the API, not from local component state.
await desktop.reload({ waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ib-item');
await waitPressed(desktop, '.ib-item', approvalIdx, 'Useful');
const reloaded = await chipStates(desktop, '.ib-item', approvalIdx);
check('inbox feedback survives a reload', reloaded.some((c) => c.pressed && c.text.includes('Useful')), JSON.stringify(reloaded));
await shot(desktop, 'desktop-inbox-rated.png');

// -------------------------------------------------------------------- mobile ---
const mobile = await pageFor(390, 844);
await mobile.goto(BASE + '/', { waitUntil: 'networkidle0' });
await mobile.waitForSelector('.fd-item');
check('mobile feed renders every row', (await mobile.$$('.fd-item')).length === 3);
const mobileChips = await chipStates(mobile, '.fd-item', scanIdx);
check('mobile feed chip tap targets >= 36px', mobileChips.every((c) => c.height >= 36), JSON.stringify(mobileChips.map((c) => c.height)));
await waitPressed(mobile, '.fd-item', scanIdx, 'Useful');
await expectNoOverflow(mobile, 'mobile feed');
await shot(mobile, 'mobile-feed.png');
await shot(mobile, 'mobile-feed-viewport.png', false);

await mobile.evaluate((i) => document.querySelectorAll('.fd-item')[i].querySelector('.fb-more, .fb-q-more').click(), scanIdx);
await mobile.waitForSelector('.fd-item .fb-detail');
await expectNoOverflow(mobile, 'mobile feed detail open');
await shot(mobile, 'mobile-feed-detail.png');

await mobile.goto(BASE + '/inbox', { waitUntil: 'networkidle0' });
await mobile.waitForSelector('.ib-item');
await expectNoOverflow(mobile, 'mobile inbox');
const mobileStructure = await mobile.evaluate((i) => {
  const item = document.querySelectorAll('.ib-item')[i];
  const primary = item.querySelector('.ib-btn.primary');
  const read = item.querySelector('.ib-btn.ghost');
  const fb = item.querySelector('.fb');
  const box = (el) => el.getBoundingClientRect();
  return {
    primaryFits: box(primary).right <= window.innerWidth && box(primary).left >= 0,
    readFits: box(read).right <= window.innerWidth && box(read).left >= 0,
    primaryBeforeFeedback: box(primary).bottom <= box(fb).top,
    primaryHeight: box(primary).height,
    chipHeight: box(fb.querySelector('.fb-chip, .fb-q-btn')).height,
  };
}, approvalIdx);
check('mobile: Move to Work still fits its row', mobileStructure.primaryFits && mobileStructure.readFits, JSON.stringify(mobileStructure));
check('mobile: feedback stays below the primary actions', mobileStructure.primaryBeforeFeedback, JSON.stringify(mobileStructure));
check('mobile: inbox reaction tap target >= 36px', mobileStructure.chipHeight >= 36, String(mobileStructure.chipHeight));
check('mobile: feedback is still quieter than the primary action', mobileStructure.chipHeight < mobileStructure.primaryHeight, JSON.stringify(mobileStructure));
await shot(mobile, 'mobile-inbox.png');
await shot(mobile, 'mobile-inbox-viewport.png', false);

await mobile.evaluate((i) => document.querySelectorAll('.ib-item')[i].querySelector('.fb-more, .fb-q-more').click(), stagingIdx);
await mobile.waitForSelector('.ib-item .fb-detail');
await expectNoOverflow(mobile, 'mobile inbox detail open');
await shot(mobile, 'mobile-inbox-detail.png');

await browser.close();
if (pageErrors.length) throw new Error(`page errors during capture:\n${pageErrors.join('\n')}`);
console.log(`\n${checks.length} checks passed, screenshots written to ${OUT}`);
