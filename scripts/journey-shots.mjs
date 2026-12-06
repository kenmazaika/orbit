#!/usr/bin/env node
// Capture the integration journey from the local stack (real product build, real API).
// Writes one screenshot per surface plus a JSON of the visible text and page errors, so a
// claim about what the user sees can be checked against what the page actually rendered.
//
// Usage:
//   node scripts/journey-shots.mjs --base http://127.0.0.1:4400 --out <dir> \
//     [--installation wfinst_…] [--work <id>] [--label prefix]

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:4400');
const OUT = arg('out', 'screenshots');
const INSTALL = arg('installation');
const WORK = arg('work');
const LABEL = arg('label', '');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--lang=en-US'],
});

const results = { base: BASE, capturedAt: new Date().toISOString(), shots: [] };

async function capture(name, path, { mobile = true } = {}) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewport(mobile
    ? { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true }
    : { width: 1280, height: 900, deviceScaleFactor: 1 });
  await page.goto(BASE + path, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1200));
  const text = await page.evaluate(() => document.body.innerText).catch(() => '');
  const file = join(OUT, `${LABEL}${name}${mobile ? '' : '-desktop'}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  results.shots.push({ name, path, file, mobile, chars: text.length, errors, excerpt: text.slice(0, 1200) });
  await page.close();
  return { text, errors };
}

const workflows = await capture('workflows', '/workflows');
const discovery = await capture('workflows-desktop', '/workflows', { mobile: false });
if (INSTALL) await capture('workflow-manage-active', `/workflows/manage/${INSTALL}`);
await capture('workflow-guide', '/workflows/guide');
await capture('feed', '/');
await capture('inbox', '/inbox');
if (WORK) await capture('work', `/work/${WORK}`);

results.discoveryHasFour = ['Personal Strategist', 'Curiosity Loop', 'Quick Wins', 'Papercut Finder']
  .every((n) => discovery.text.includes(n));
results.workflowsShowsActive = /Active/i.test(workflows.text);
writeFileSync(join(OUT, 'journey-shots.json'), JSON.stringify(results, null, 2));
await browser.close();
console.log(JSON.stringify({ ok: true, out: OUT, shots: results.shots.length, discoveryHasFour: results.discoveryHasFour, workflowsShowsActive: results.workflowsShowsActive, pageErrors: results.shots.reduce((n, s) => n + s.errors.length, 0) }));
