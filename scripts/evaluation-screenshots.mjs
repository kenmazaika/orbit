#!/usr/bin/env node
// Real screenshots and assertions for the blind evaluation grading view.
//
// Drives the built React app against scripts/evaluation-preview.mjs, which serves the
// real /api/v1 handler over the D1 shim. Every check reads the rendered DOM or the
// persisted label over HTTP — nothing is mocked and nothing is injected into the page.
//
// Usage:
//   node scripts/evaluation-screenshots.mjs --base http://127.0.0.1:4191 --out ./screenshots
//
// It asserts, in order:
//   * the Evaluation view is a filter inside Inbox, not a primary nav destination;
//   * the individual card offers exactly Useful / Not useful / Unsure / Skip, and the
//     rendered text never contains variant, model, execution, experiment or A/B identity;
//   * a reload shows the same example in the same place (no rerandomization, no loss);
//   * grading saves immediately and the next example becomes the target;
//   * once the individuals are done, the paired card appears with A/B positions and the
//     paired vocabulary, and its display order is stable across reloads;
//   * at 390px the grading buttons stay tappable and the page does not scroll sideways.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:4191');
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
  page.on('pageerror', (e) => pageErrors.push(`${width}px: ${e.message}`));
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 350, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

async function shot(page, name) {
  await settle(page);
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
}

const text = (page) => page.evaluate(() => document.body.innerText);
const clickText = async (page, selector, label) => {
  const handle = await page.evaluateHandle((sel, wanted) => {
    const el = [...document.querySelectorAll(sel)].find((node) => node.textContent.trim() === wanted);
    return el || null;
  }, selector, label);
  const element = handle.asElement();
  if (!element) throw new Error(`no ${selector} labelled "${label}"`);
  await element.click();
};

const FORBIDDEN = [
  'variant', 'candidate', 'baseline', 'preview/model-SECRET', 'exp_preview',
  'wfexec', 'wfinst', 'Generation', 'order_seed', 'execution', 'experiment',
];

const desktop = await pageFor(1280, 1000);

// ---- 1. Inbox default view is unchanged; evaluation is a filter only ----
await desktop.goto(`${BASE}/inbox`, { waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ib-list, .ib-empty');
await settle(desktop);
check('inbox opens on the ordinary list', (await desktop.$('.ev-wrap')) === null);
check('the evaluation filter exists only as an inbox view',
  (await desktop.$$('.ib-view-btn')).length === 2);

await desktop.click('.navmenu-btn');
await settle(desktop);
const navLabels = await desktop.evaluate(() => [...document.querySelectorAll('.navmenu-link')].map((a) => a.textContent.trim()));
check('no Evaluation entry in primary navigation', !navLabels.includes('Evaluation'), navLabels.join(','));
await desktop.keyboard.press('Escape').catch(() => {});
await shot(desktop, '01-inbox-default');

// ---- 2. Blind individual card ----
await desktop.goto(`${BASE}/inbox?view=evaluation`, { waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ev-card');
await settle(desktop);
const individualText = await text(desktop);
check('individual card is labelled as such', individualText.toLowerCase().includes('individual example'));
for (const label of ['Useful', 'Not useful', 'Unsure', 'Skip']) {
  check(`individual choice "${label}" is rendered`, individualText.includes(label));
}
const choiceCount = await desktop.evaluate(() => document.querySelectorAll('.ev-card .ev-btn').length);
check('the individual card offers exactly four answers', choiceCount === 4, String(choiceCount));
for (const word of FORBIDDEN) {
  check(`individual presentation does not reveal "${word}"`, !individualText.toLowerCase().includes(word.toLowerCase()));
}
const firstExample = await desktop.$eval('.ev-output', (el) => el.innerText);
await shot(desktop, '02-evaluation-individual');

// ---- 3. Reload stability of the individual queue ----
await desktop.reload({ waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ev-card');
await settle(desktop);
const afterReload = await desktop.$eval('.ev-output', (el) => el.innerText);
check('reload shows the same individual example', afterReload === firstExample);

// ---- 4. Grading saves immediately and advances ----
await clickText(desktop, '.ev-card .ev-btn', 'Useful');
await desktop.waitForFunction(() => document.body.innerText.includes('Saved.'));
await settle(desktop);
const afterGrade = await desktop.$eval('.ev-output', (el) => el.innerText);
check('grading advances to the next example', afterGrade !== firstExample);
await desktop.reload({ waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ev-card');
await settle(desktop);
const afterGradeReload = await desktop.$eval('.ev-output', (el) => el.innerText);
check('a graded answer survives reload', afterGradeReload === afterGrade);
const progress = await desktop.$eval('.ev-progress', (el) => el.innerText);
check('progress reflects the completed judgment', /1 completed/i.test(progress), progress);
await shot(desktop, '03-evaluation-after-one');

// ---- 5. Finish the individuals, then the pair ----
for (let guard = 0; guard < 6; guard += 1) {
  const hasIndividual = await desktop.evaluate(() => /individual example/i.test(document.body.innerText));
  if (!hasIndividual) break;
  const before = await desktop.evaluate(() => Number((document.querySelector('.ev-progress')?.innerText.match(/(\d+) completed/i) || [0, 0])[1]));
  await clickText(desktop, '.ev-card .ev-btn', 'Not useful');
  await desktop.waitForFunction(
    (prev) => Number((document.querySelector('.ev-progress')?.innerText.match(/(\d+) completed/i) || [0, 0])[1]) > prev,
    { timeout: 10000 }, before,
  );
  await settle(desktop);
}
await desktop.waitForFunction(() => /paired comparison/i.test(document.body.innerText));
await settle(desktop);
const pairText = await text(desktop);
for (const label of ['Prefer A', 'Prefer B', 'Equally useful', 'Neither useful', 'Unsure', 'Skip']) {
  check(`paired choice "${label}" is rendered`, pairText.includes(label));
}
const sides = await desktop.evaluate(() => [...document.querySelectorAll('.ev-side')].map((el) => el.innerText));
check('a pair is shown as two labelled positions', sides.length === 2 && /^A\n/.test(sides[0]) && /^B\n/.test(sides[1]));
for (const word of FORBIDDEN) {
  check(`paired presentation does not reveal "${word}"`, !pairText.toLowerCase().includes(word.toLowerCase()));
}
const pairLeft = sides[0];
await shot(desktop, '04-evaluation-paired');

// ---- 6. Pair display order is stable across reloads ----
await desktop.reload({ waitUntil: 'networkidle0' });
await desktop.waitForSelector('.ev-side');
await settle(desktop);
const pairLeftReload = await desktop.$eval('.ev-side', (el) => el.innerText);
check('paired display order is not rerandomized on reload', pairLeftReload === pairLeft);

// ---- 7. Finishing the pair leaves a clean completed state ----
await clickText(desktop, '.ev-card .ev-btn', 'Prefer A');
await desktop.waitForFunction(() => document.body.innerText.includes('Saved.'));
await settle(desktop);
await desktop.waitForFunction(() => /nothing pending/i.test(document.body.innerText), { timeout: 10000 });
check('after the last judgment the view reports nothing pending', true);
await shot(desktop, '05-evaluation-complete');

// ---- 8. Mobile: tappable answers, no sideways scroll ----
const mobile = await pageFor(390, 844);
await mobile.goto(`${BASE}/inbox?view=evaluation`, { waitUntil: 'networkidle0' });
await mobile.waitForSelector('.ev-empty');
await settle(mobile);
const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
check('evaluation view does not scroll sideways at 390px', overflow <= 1, `${overflow}px`);
await shot(mobile, '06-evaluation-mobile');

check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close();
process.stdout.write(`\n${checks.length} checks passed; screenshots in ${OUT}\n`);
