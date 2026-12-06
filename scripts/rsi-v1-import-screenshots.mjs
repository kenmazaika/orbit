#!/usr/bin/env node
// Screenshots + assertions for the imported RSI v1 grading queue.
//
// Drives the built React app against scripts/rsi-v1-replica.mjs (real handler, real
// dialect of the production database). The rendered grading surface must show
// positions and output text only: no arm, model, experiment, generation or A/B
// mapping. Output text itself is unmodified historical writing, so the assertion is
// made on the chrome of the page (everything outside the output blocks), plus the
// API payload contract the page consumes.
//
// Usage:
//   node scripts/rsi-v1-import-screenshots.mjs --base http://127.0.0.1:4192 --out <dir>

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:4192');
const OUT = arg('out', 'screenshots');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
mkdirSync(OUT, { recursive: true });

const checks = [];
function check(name, condition, detail = '') {
  if (!condition) throw new Error(`FAILED ${name}${detail ? ` — ${detail}` : ''}`);
  checks.push(name);
  process.stdout.write(`  ok  ${name}\n`);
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
  page.on('pageerror', (error) => pageErrors.push(`${width}px: ${error.message}`));
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 350, timeout: 20000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function shot(page, name) {
  await settle(page);
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
}

/** Text of the page with the two output bodies removed. */
async function chromeText(page) {
  return page.evaluate(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll('.ev-output').forEach((node) => node.remove());
    return clone.innerText;
  });
}

const FORBIDDEN = ['rsi_v1', 'rsi-v1', 'deepseek', 'variant', 'candidate', 'baseline', 'anchor', 'experiment', 'generation'];

const page = await pageFor(1280, 1000);
await page.goto(`${BASE}/inbox?view=evaluation`, { waitUntil: 'networkidle2' });
await settle(page);

const side = await (await fetch(`${BASE}/__replica`)).json();
check('replica is the production workspace identity', side.workspace.id === 'ws_ken_cloud' && side.owner === 'kmazaika@gmail.com', JSON.stringify(side.workspace));
check('evaluation gate is on for this replica', side.evaluation_enabled === true);
check('queue has 51 pending pairs', side.evaluation && side.evaluation.pending === 51, JSON.stringify(side.evaluation));

const nav = await page.$$eval('nav a, nav button, [role="navigation"] a', (nodes) => nodes.map((node) => node.textContent.trim()));
check('Evaluation is not a primary navigation destination', !nav.some((label) => /^evaluation$/i.test(label)), nav.join('|'));

const filterLabels = await page.$$eval('.ib-view-btn', (nodes) => nodes.map((node) => node.textContent.trim()));
check('the evaluation filter exists inside Inbox', filterLabels.some((label) => /evaluation/i.test(label)), filterLabels.join('|'));

const pairHeads = await page.$$eval('.ev-side h3', (nodes) => nodes.map((node) => node.textContent.trim()));
check('a paired comparison is presented as A/B', pairHeads.length === 2 && pairHeads[0] === 'A' && pairHeads[1] === 'B', pairHeads.join('|'));

const choices = await page.$$eval('.ev-choices .ev-btn', (nodes) => nodes.map((node) => node.textContent.trim()));
const expected = ['Prefer A', 'Prefer B', 'Equally useful', 'Neither useful', 'Unsure', 'Skip'];
check('paired vocabulary is exactly the six answers', JSON.stringify(choices) === JSON.stringify(expected), choices.join('|'));

const chrome = await chromeText(page);
const leaked = FORBIDDEN.filter((needle) => chrome.toLowerCase().includes(needle));
check('page chrome names no arm, model, experiment or generation', leaked.length === 0, leaked.join(','));

const progress = await page.$eval('.ev-progress', (node) => node.textContent.trim());
check('progress shows a pending count', /pending/.test(progress), progress);

await shot(page, '01-anchor-queue-desktop');

// The batch selector must offer both imported sets, anchor first.
const options = await page.$$eval('.ev-batch option', (nodes) => nodes.map((node) => node.textContent.trim()));
check('both imported sets are offered', options.length === 2 && options[0].includes('10 pending'), options.join('|'));
await shot(page, '02-batch-selector');

// The rendered API payload for the displayed pair must be blind by construction.
const audit = await page.evaluate(async () => {
  const response = await fetch('/api/v1/evaluation/status');
  const status = await response.json();
  const selected = await fetch(`/api/v1/evaluation/pending?batch_id=${encodeURIComponent(status.batches[0].batch_id)}&limit=1`);
  return (await selected.json());
});
const payload = JSON.stringify(audit);
const payloadLeak = ['variant_id', 'variantId', 'item_a_id', 'item_b_id', 'order_seed', 'execution_id', 'model'].filter((needle) => payload.includes(needle));
check('pending payload carries no identity fields', payloadLeak.length === 0, payloadLeak.join(','));

// Mobile: the same queue, no horizontal scroll.
const mobile = await pageFor(390, 844);
await mobile.goto(`${BASE}/inbox?view=evaluation`, { waitUntil: 'networkidle2' });
await settle(mobile);
const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
check('390px does not scroll sideways', overflow === false);
await shot(mobile, '03-anchor-queue-mobile');

check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close();
process.stdout.write(`\n${checks.length} checks passed; screenshots in ${OUT}\n`);
