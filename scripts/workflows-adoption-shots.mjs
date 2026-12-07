#!/usr/bin/env node
// Screenshots + assertions for a REGISTERED (adopted) workflow, captured from
// the built app reading the real /api/v1 handler over the sqlite shim.
//
// Start the preview first:
//   node scripts/workflows-preview.mjs --scenario adopted --port 4189
// Then:
//   node scripts/workflows-adoption-shots.mjs --base http://127.0.0.1:4189 --out ./shots

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BASE = arg('base', 'http://127.0.0.1:4189');
const OUT = arg('out', 'shots');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
mkdirSync(OUT, { recursive: true });

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'ok' : 'FAIL'} - ${name}${detail ? ` — ${detail}` : ''}`);
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1', '--lang=en-US'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

async function settle() {
  await page.waitForNetworkIdle({ idleTime: 400, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
}

// --- library page -----------------------------------------------------------
await page.goto(`${BASE}/workflows`, { waitUntil: 'networkidle0' });
await settle();
const listText = await page.evaluate(() => document.body.innerText);
check('library lists registered workflows', /Personal Strategist/.test(listText) && /Quick Wins/.test(listText) && /Papercut Finder/.test(listText));
check('registered schedule is shown as the person’s own', /Your own schedule · 0 3 \* \* \*/i.test(listText), listText.match(/Your own schedule[^\n]*/i)?.[0] || '');
check('registered chip is distinguishable from an install', (listText.match(/Your schedule/gi) || []).length >= 3);
check('no install-only copy leaks into the registered rows', !/Waiting for your agent to confirm the skill and native schedule/.test(listText));
await page.screenshot({ path: join(OUT, 'workflows-registered-desktop.png'), fullPage: true });

// --- manage page ------------------------------------------------------------
// Resolve the real installation id from the API, then open its manage route.
const firstId = await page.evaluate(async () => {
  const res = await fetch('/api/v1/workflow-installations');
  const body = await res.json();
  return body.workflows?.[0]?.id || null;
});
check('the library exposes an installation id to manage', Boolean(firstId), firstId || '');
await page.goto(`${BASE}/workflows/manage/${firstId}`, { waitUntil: 'networkidle0' });
await settle();
const manageText = await page.evaluate(() => document.body.innerText);
check('manage page calls it your schedule', /Your schedule/i.test(manageText) && /Registered schedule/i.test(manageText));
check('the native job id is visible', /Native job\s*[\s\S]{0,40}[0-9a-f]{8}-/i.test(manageText));
check('the registered fingerprint is visible', /Registered fingerprint/i.test(manageText) && /sha256:[0-9a-f]{64}/.test(manageText));
check('no Orbit skill package is required or claimed', /no Orbit skill package required/i.test(manageText));
check('edit-schedule is not offered', !/Edit schedule/i.test(manageText));
check('unregister is offered instead of remove', /Unregister/i.test(manageText) && !/Remove this workflow/i.test(manageText));
check('copy promises the native schedule keeps running', /keeps running exactly as it does now/i.test(manageText));
check('pause/run controls are present', /Pause/i.test(manageText) && /Run now/i.test(manageText));
await page.screenshot({ path: join(OUT, 'workflows-manage-registered-detail.png'), fullPage: true });

// --- mobile ----------------------------------------------------------------
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
await page.goto(`${BASE}/workflows`, { waitUntil: 'networkidle0' });
await settle();
await page.screenshot({ path: join(OUT, 'workflows-registered-mobile.png'), fullPage: true });

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed; screenshots in ${OUT}`);
process.exit(failed.length ? 1 : 0);
