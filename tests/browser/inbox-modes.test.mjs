// Inbox workflow choice + Execute task, in a real browser against the real API.
//
// Driven in headless Chromium against the built bundle and the real /api/v1 object
// handler over the synthetic workspace from scripts/matrix-stack.mjs. The matrix
// seeds four Inbox items (two decisions, two FYIs — one of them rated) and the
// workspace's enabled workflow registry, so the menu can be checked against real
// rows:
//
//   * an actionable item keeps one clear primary action and a compact caret; the
//     caret opens the option menu (Work modes + every enabled workflow);
//   * the menu stays inside a 390px viewport and its rows are tappable;
//   * choosing "Execute task" creates an execute-mode Work session immediately,
//     opens it, and records the Inbox item as the source (no plan to approve);
//   * a rapid triple tap on the primary creates exactly one session;
//   * choosing an explore workflow starts an Explore session on that workflow with
//     the Inbox item's context — including the feedback the person left on it;
//   * an FYI item can be started too, from its own compact "Move to Work ▾".
//
//   node --test tests/browser/inbox-modes.test.mjs
//
// Screenshots go to INBOX_SHOTS_DIR (default screenshots/inbox-modes).
// No physical device is used; phone viewports are browser emulation.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.INBOX_SHOTS_DIR || join(ROOT, 'screenshots', 'inbox-modes');
const TOKEN = 'matrix-bridge-token';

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

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/matrix-stack.mjs', '--port', String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[matrix] ${d}`));
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/__matrix`);
      if (res.ok) { seeded = await res.json(); break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(seeded?.ok, 'matrix fixture did not start');
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function newPage(width = 1280, height = 900) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: width < 760 ? 2 : 1, isMobile: width < 760, hasTouch: width < 760 });
  if (width < 760) {
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  }
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function open(page, path) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  await settle(page);
}

async function api(path, { method = 'GET', body, agent = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (agent) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(base + '/api/v1' + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = await res.json().catch(() => null);
  assert.equal(res.ok, true, `${method} ${path} -> ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

const shot = (page, name) => page.screenshot({ path: join(OUT, name) });

/** Find the Inbox card whose title contains `title` and read its controls. */
async function cardState(page, title) {
  return page.evaluate((title) => {
    const el = [...document.querySelectorAll('.ib-item')]
      .find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(title));
    if (!el) return null;
    // A <summary> is the quiet overflow trigger (•••); read it beside the buttons.
    const buttons = [...el.querySelectorAll('button, summary')].map((b) => ({
      cls: b.className, text: (b.textContent || '').trim(), label: b.getAttribute('aria-label') || '',
      h: b.getBoundingClientRect().height, w: b.getBoundingClientRect().width,
      expanded: b.getAttribute('aria-expanded'),
    }));
    return { buttons, classes: el.className };
  }, title);
}

async function clickInCard(page, title, selector) {
  const ok = await page.evaluate(({ title, selector }) => {
    const el = [...document.querySelectorAll('.ib-item')]
      .find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(title));
    if (!el) return false;
    const btn = el.querySelector(selector);
    if (!btn) return false;
    btn.click();
    return true;
  }, { title, selector });
  assert.ok(ok, `${selector} found in the card for "${title}"`);
  await new Promise((r) => setTimeout(r, 200));
}

async function menuState(page, title) {
  return page.evaluate((title) => {
    const el = [...document.querySelectorAll('.ib-item')]
      .find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(title));
    const menu = document.querySelector('.ib-wfmenu');
    if (!menu) return null;
    const rect = menu.getBoundingClientRect();
    return {
      rect: rect.toJSON(),
      vw: window.innerWidth, vh: window.innerHeight,
      scrollH: menu.scrollHeight, clientH: menu.clientHeight,
      items: [...menu.querySelectorAll('.ib-wfmenu-item')].map((b) => {
        const r = b.getBoundingClientRect();
        return {
          text: (b.querySelector('.ib-wfmenu-label')?.textContent || b.textContent || '').trim(),
          hint: (b.querySelector('em')?.textContent || '').trim(),
          option: b.getAttribute('data-option') || '',
          workflow: b.getAttribute('data-workflow') || '',
          h: r.height,
        };
      }),
      insideCard: el ? el.contains(menu) : false,
    };
  }, title);
}

async function clickMenuOption(page, title, optionId) {
  await clickInCard(page, title, `.ib-wfmenu-item[data-option="${optionId}"]`);
}

async function workByTitle(title) {
  const list = await api('/work');
  return (list.work || []).filter((w) => (w.title || '').includes(title));
}

async function waitForPath(page, prefix) {
  await page.waitForFunction((p) => location.pathname.startsWith(p), { timeout: 15000 }, prefix);
  await settle(page);
}

// ------------------------------------------------------------------- tests ---

test('an actionable item keeps one clear primary and a compact caret whose menu is the registry', { skip }, async () => {
  const page = await newPage(1280, 900);
  await open(page, '/inbox');
  const title = 'Two candidates need a scheduling decision by Friday';
  // Bring the card into view so the screenshot shows the control and its menu together.
  await page.evaluate((t) => {
    const el = [...document.querySelectorAll('.ib-item')].find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(t));
    el?.scrollIntoView({ block: 'center' });
  }, title);
  await new Promise((r) => setTimeout(r, 200));
  const card = await cardState(page, title);
  assert.ok(card, 'the decision card rendered');
  const splitMain = card.buttons.find((b) => b.cls.includes('ib-split-main'));
  const caret = card.buttons.find((b) => b.cls.includes('ib-split-caret'));
  assert.ok(splitMain, `split primary present: ${JSON.stringify(card.buttons)}`);
  assert.match(splitMain.text, /Move to Work/, 'guided is the default primary for a decision');
  assert.ok(splitMain.h >= 44, `primary is a full-size target (${splitMain.h}px)`);
  assert.ok(caret, 'the compact caret is present');
  assert.equal(caret.label, 'Choose how to start this');
  assert.ok(caret.w >= 44, `caret target is 44px wide (${caret.w}px)`);
  assert.equal(card.buttons.filter((b) => b.cls.includes('primary')).length, 2, 'the split control is the only primary');
  await shot(page, 'desktop-inbox-split.png');

  await clickInCard(page, title, '.ib-split-caret');
  const menu = await menuState(page, title);
  assert.ok(menu, 'the option menu opened');
  const labels = menu.items.map((i) => i.text);
  assert.deepEqual(labels.slice(0, 3), ['Execute task', 'Guided', 'Explore']);
  assert.ok(labels.includes('Working Draft'), 'artifact workflow from the registry');
  assert.ok(labels.includes('Write a blog post'), 'artifact workflow from the registry');
  assert.ok(labels.includes('Personal Strategist'), 'explore workflow from the registry');
  assert.ok(menu.items.some((i) => i.workflow === 'papercut-finder'), 'every enabled explore workflow is offered');
  // Overflow stays secondary: Mark as read and Details live in the quiet ••• menu.
  assert.ok(card.buttons.some((b) => b.cls.includes('ib-menu-btn')), 'the overflow trigger is still present');
  assert.ok(card.buttons.some((b) => /^Mark as read$/.test(b.text) && b.cls.includes('ib-menu-item')), 'Mark as read stays reachable, secondary');
  await shot(page, 'desktop-inbox-split.png');
  assert.ok(menu.items.every((i) => i.h >= 44), `every row is a 44px target: ${JSON.stringify(menu.items.map((i) => i.h))}`);
  // Execute task is named as the one that starts now; the modes are explained in a word.
  assert.equal(menu.items.find((i) => i.option === 'execute').hint, 'start now');
  assert.equal(menu.items.find((i) => i.option === 'guided').hint, 'plan first');
  await shot(page, 'desktop-inbox-menu.png');
  // Escape closes it again.
  await page.keyboard.press('Escape');
  assert.equal(await menuState(page, title), null, 'Escape closes the menu');
  await page.close();
});

test('at 390px the option menu stays inside the viewport and its rows are tappable', { skip }, async () => {
  const page = await newPage(390, 844);
  await open(page, '/inbox');
  const titles = await page.evaluate(() => [...document.querySelectorAll('.ib-title')].map((t) => t.textContent));
  assert.ok(titles.length >= 4, `four seeded items render: ${JSON.stringify(titles)}`);
  const last = titles[titles.length - 1];
  // Scroll the last card into view and open its menu: the one nearest the bottom edge.
  await page.evaluate((t) => {
    const el = [...document.querySelectorAll('.ib-item')].find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(t));
    el?.scrollIntoView({ block: 'end' });
  }, last);
  await new Promise((r) => setTimeout(r, 200));
  const first = titles[0];
  await page.evaluate((t) => {
    const el = [...document.querySelectorAll('.ib-item')].find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(t));
    el?.scrollIntoView({ block: 'start' });
  }, first);
  await new Promise((r) => setTimeout(r, 200));
  await clickInCard(page, first, '.ib-split-caret, .ib-wf-trigger');
  const menu = await menuState(page, first);
  assert.ok(menu, 'the menu opened at 390px');
  const { rect, vw, vh } = menu;
  assert.ok(rect.left >= 0 && rect.right <= vw + 0.5, `menu horizontally inside the viewport (${rect.left.toFixed(1)}..${rect.right.toFixed(1)} of ${vw})`);
  assert.ok(rect.top >= 0 && rect.bottom <= vh + 0.5, `menu vertically inside the viewport (${rect.top.toFixed(1)}..${rect.bottom.toFixed(1)} of ${vh})`);
  assert.ok(rect.left >= 8 - 0.5 && rect.right <= vw - 8 + 0.5, 'menu keeps an 8px gutter');
  assert.ok(menu.clientH <= vh, 'menu scrolls inside itself instead of running past the screen');
  assert.ok(menu.items.every((i) => i.h >= 44), 'mobile rows are 44px targets');
  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  assert.equal(pageOverflow, true, 'no horizontal page overflow from the menu');
  await shot(page, 'mobile-390-menu.png');

  // The last card's FYI trigger opens the same menu, clamped from the bottom.
  await clickInCard(page, first, '.ib-split-caret, .ib-wf-trigger');
  await page.evaluate((t) => {
    const el = [...document.querySelectorAll('.ib-item')].find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(t));
    el?.scrollIntoView({ block: 'end' });
  }, last);
  await new Promise((r) => setTimeout(r, 250));
  await clickInCard(page, last, '.ib-wf-trigger, .ib-split-caret');
  const low = await menuState(page, last);
  assert.ok(low, 'the bottom-most card menu opened');
  assert.ok(low.rect.top >= 0 && low.rect.bottom <= low.vh + 0.5, `bottom-anchored menu inside the viewport (${low.rect.top.toFixed(1)}..${low.rect.bottom.toFixed(1)} of ${low.vh})`);
  assert.ok(low.rect.left >= 0 && low.rect.right <= low.vw + 0.5, 'bottom-anchored menu inside horizontally');
  await shot(page, 'mobile-390-menu-bottom.png');
  await page.close();
});

test('a triple tap on Move to Work creates exactly one Work session and opens it', { skip }, async () => {
  const page = await newPage(1280, 900);
  await open(page, '/inbox');
  const title = 'Renew the observability contract or move to the open-source stack';
  const before = (await workByTitle(title)).length;
  assert.equal(before, 0);
  await page.evaluate((t) => {
    const el = [...document.querySelectorAll('.ib-item')].find((a) => (a.querySelector('.ib-title')?.textContent || '').includes(t));
    const btn = el.querySelector('.ib-split-main');
    if (!btn) throw new Error('no split primary');
    btn.click(); btn.click(); btn.click();
  }, title);
  await waitForPath(page, '/work/');
  await new Promise((r) => setTimeout(r, 600));
  const sessions = await workByTitle(title);
  assert.equal(sessions.length, 1, `one session for a triple tap: ${JSON.stringify(sessions.map((s) => s.id))}`);
  assert.equal(sessions[0].mode, 'guided');
  assert.equal(await page.evaluate(() => location.pathname.includes('/work/')), true);
  await page.close();
});

test('choosing Execute task starts an execute-mode Work session at once, with the Inbox item as its source', { skip }, async () => {
  const page = await newPage(1280, 900);
  await open(page, '/inbox');
  const title = 'Two candidates need a scheduling decision by Friday';
  await clickInCard(page, title, '.ib-split-caret');
  await clickMenuOption(page, title, 'execute');
  await waitForPath(page, '/work/');
  const workId = await page.evaluate(() => location.pathname.split('/').pop());
  const state = await api(`/work/${workId}`);
  assert.equal(state.work.mode, 'execute', 'the session is in execute mode');
  assert.equal(state.work.state, 'working', 'created working — never preparing, no plan to accept');
  assert.equal(state.currentPlan, null, 'no plan card to approve');
  assert.equal(state.work.authorization?.kind, 'inbox_outcome');
  assert.ok(state.work.authorization?.inbox_item_id, 'the session names its Inbox item');
  assert.equal(state.activeAction?.mode, 'execute', 'the dispatched action is work.execute');
  assert.match(state.work.genesis.snapshot, /Chosen Work mode: Execute task/);
  assert.match(state.work.genesis.snapshot, /## Why it matters/);
  assert.match(state.work.genesis.snapshot, /This is an explicit Execute task/);
  // The session page renders and shows the work as in flight, not a plan gate.
  const pageText = await page.evaluate(() => document.body.innerText);
  assert.match(pageText, /Two candidates need a scheduling decision by Friday/);
  assert.equal(/Approve the plan|Plan is ready|Propose a plan/i.test(pageText), false, 'no plan approval step on an Execute task');
  // The header names the mode honestly — an Execute session is not "Guided".
  const headerMode = await page.evaluate(() => (document.querySelector('.work-mode-btn')?.textContent || '').trim());
  assert.match(headerMode, /^Execute/, `header labels the session Execute: ${headerMode}`);
  await shot(page, 'desktop-work-execute.png');
  // Back in the Inbox the item has left the active queue.
  await open(page, '/inbox');
  const active = await page.evaluate((t) => [...document.querySelectorAll('.ib-item .ib-title')].some((x) => (x.textContent || '').includes(t)), title);
  assert.equal(active, false, 'the item left the active Inbox');
  // Exactly one session exists for it.
  assert.equal((await workByTitle(title)).length, 1);
  await page.close();
});

test('choosing an explore workflow starts Explore on that workflow with the Inbox item, links and feedback carried over', { skip }, async () => {
  const page = await newPage(1280, 900);
  await open(page, '/inbox');
  // The seeded FYI "The pricing page rewrite is ready for a read" has a rating on it,
  // so it proves both the FYI path and context preservation (feedback travels).
  const title = 'The pricing page rewrite is ready for a read';
  const card = await cardState(page, title);
  assert.ok(card, 'the FYI card rendered');
  const trigger = card.buttons.find((b) => b.cls.includes('ib-wf-trigger'));
  assert.ok(trigger, `an FYI offers the compact Move to Work trigger: ${JSON.stringify(card.buttons)}`);
  assert.match(trigger.text, /Move to Work/);
  const read = card.buttons.find((b) => /^Mark as read$/.test(b.text));
  assert.ok(read, 'Mark as read stays the FYI primary');
  await clickInCard(page, title, '.ib-wf-trigger');
  const menu = await menuState(page, title);
  assert.ok(menu, 'the FYI menu opened');
  assert.ok(menu.items.some((i) => i.text === 'Personal Strategist' && i.workflow === 'personal-strategist'));
  await shot(page, 'desktop-fyi-menu.png');
  await clickMenuOption(page, title, 'workflow:explore:personal-strategist');
  await waitForPath(page, '/work/');
  const workId = await page.evaluate(() => location.pathname.split('/').pop());
  const state = await api(`/work/${workId}`);
  assert.equal(state.work.mode, 'explore');
  assert.equal(state.work.workflow, 'personal-strategist');
  assert.equal(state.activeAction?.mode, 'explore');
  const snapshot = state.work.genesis.snapshot;
  assert.match(snapshot, /Chosen Work mode: Explore/);
  assert.match(snapshot, /Chosen workflow: Personal Strategist \(personal-strategist\)/);
  assert.match(snapshot, /The pricing page rewrite is ready for a read/);
  assert.match(snapshot, /## Feedback the user left on this item/);
  assert.match(snapshot, /fb\.usefulness\.not_useful/);
  assert.match(snapshot, /## Working agreement\nThis is a collaborative request/);
  await page.close();
});
