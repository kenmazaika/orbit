#!/usr/bin/env node
// Capture the Workflows surfaces from the local preview, mobile narrow and
// desktop. These are real screenshots of the built app reading the real API.
//
// Usage:
//   node scripts/workflows-screenshots.mjs --out <dir>
//   (start the preview first: node scripts/workflows-preview.mjs --scenario full --port 4187
//    and --scenario empty --port 4188)

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const OUT = arg('out', 'screenshots');
const FULL = arg('full', 'http://127.0.0.1:4187');
const EMPTY = arg('empty', 'http://127.0.0.1:4188');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1', '--lang=en-US'],
});

async function pageFor(width, height) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: width < 500 ? 2 : 1 });
  await page.setUserAgent(width < 500
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36');
  page.on('console', (m) => { if (m.type() === 'error') console.error('[page]', m.text()); });
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 400, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
}

async function shot(page, name, fullPage = true, opts = {}) {
  await settle(page);
  if (fullPage && opts.hideFixed) {
    // A fixed bottom dock lands mid-page in a full-page screenshot. Hide it for
    // the content capture only; a separate viewport shot shows the real dock.
    await page.addStyleTag({ content: '.dock{display:none !important}' });
  }
  const path = join(OUT, name);
  await page.screenshot({ path, fullPage });
  console.log('wrote', path);
}

async function clickText(page, selector, text) {
  const ok = await page.evaluate((sel, wanted) => {
    const nodes = [...document.querySelectorAll(sel)];
    const el = nodes.find((n) => (n.textContent || '').trim().includes(wanted));
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  }, selector, text);
  if (!ok) throw new Error(`could not find ${selector} containing "${text}"`);
  await new Promise((r) => setTimeout(r, 400));
}

async function api(base, path) {
  const res = await fetch(base + '/api/v1' + path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

const pageErrors = [];
async function expectText(page, text, where) {
  const found = await page.evaluate((t) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), text);
  if (!found) throw new Error(`${where}: expected page text "${text}"`);
}

async function expectAuthGate(page) {
  const before = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Set up workflow'));
    return { found: Boolean(btn), disabled: Boolean(btn?.disabled) };
  });
  if (!before.found) throw new Error('setup confirm: no Set up workflow button');
  if (!before.disabled) throw new Error('setup confirm: recurring execution was authorized without the checkbox');
  await page.evaluate(() => {
    const box = document.querySelector('.wf-auth input[type="checkbox"]');
    if (box) box.click();
  });
  await new Promise((r) => setTimeout(r, 150));
  const after = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Set up workflow'));
    return Boolean(btn?.disabled);
  });
  if (after) throw new Error('setup confirm: checkbox did not enable explicit authorization');
}

const full = await api(FULL, '/workflow-installations');
const [strategist, quickWins] = full.workflows;

// ---------------------------------------------------------------- mobile ---
const mobile = await pageFor(390, 844);
mobile.on('pageerror', (e) => pageErrors.push(e.message));
await mobile.goto(FULL + '/workflows', { waitUntil: 'networkidle0' });
await expectText(mobile, 'Your workflows', 'library');
await expectText(mobile, 'Discover workflows', 'library');
await expectText(mobile, 'Create a custom workflow', 'library');
await shot(mobile, 'mobile-workflows-viewport.png', false);
await shot(mobile, 'mobile-workflows.png', true, { hideFixed: true });

await mobile.goto(EMPTY + '/workflows', { waitUntil: 'networkidle0' });
await expectText(mobile, 'Nothing running yet.', 'empty library');
await shot(mobile, 'mobile-workflows-empty.png', true, { hideFixed: true });

await mobile.goto(FULL + '/workflows/manage/' + quickWins.id, { waitUntil: 'networkidle0' });
await expectText(mobile, 'Needs attention', 'manage');
await expectText(mobile, 'Check now', 'manage');
await shot(mobile, 'mobile-manage-diverged.png', true, { hideFixed: true });

await mobile.goto(FULL + '/workflows/guide', { waitUntil: 'networkidle0' });
await shot(mobile, 'mobile-guide.png', true, { hideFixed: true });

await mobile.goto(FULL + '/welcome', { waitUntil: 'networkidle0' });
await shot(mobile, 'mobile-welcome.png', true, { hideFixed: true });

// Reachability: the existing menu, not a fifth tab.
await mobile.goto(FULL + '/', { waitUntil: 'networkidle0' });
await mobile.click('.navmenu-btn');
await mobile.waitForSelector('.navmenu-panel');
await shot(mobile, 'mobile-menu-workflows.png', false);

// Setup wizard: walk to the authorization step so the screenshot shows the
// real confirmation UI, not a mock.
await mobile.goto(FULL + '/workflows/setup/wfdef_curiosity-loop', { waitUntil: 'networkidle0' });
await shot(mobile, 'mobile-setup-workflow.png', true, { hideFixed: true });
await clickText(mobile, 'button', 'Continue');
await shot(mobile, 'mobile-setup-agent.png', true, { hideFixed: true });
await clickText(mobile, 'button', 'Continue');
await shot(mobile, 'mobile-setup-schedule.png', true, { hideFixed: true });
await clickText(mobile, 'button', 'Review');
// The authorization checkbox starts unchecked; capture the honest default, then
// prove the action is gated on it.
await shot(mobile, 'mobile-setup-confirm.png', true, { hideFixed: true });
await expectAuthGate(mobile);

// --------------------------------------------------------------- desktop ---
const desktop = await pageFor(1280, 900);
await desktop.goto(FULL + '/workflows', { waitUntil: 'networkidle0' });
await shot(desktop, 'desktop-workflows.png');

await desktop.goto(FULL + '/workflows/manage/' + strategist.id, { waitUntil: 'networkidle0' });
await shot(desktop, 'desktop-manage-active.png', false);

await desktop.goto(FULL + '/workflows/setup/wfdef_curiosity-loop', { waitUntil: 'networkidle0' });
await clickText(desktop, 'button', 'Continue');
await clickText(desktop, 'button', 'Continue');
await clickText(desktop, 'button', 'Review');
await shot(desktop, 'desktop-setup-confirm.png', false);

await browser.close();
if (pageErrors.length) {
  throw new Error(`page errors during capture:\n${pageErrors.join('\n')}`);
}
console.log('done');
