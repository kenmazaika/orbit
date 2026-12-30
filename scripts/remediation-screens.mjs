#!/usr/bin/env node
// R02 evidence capture: the actual built Orbit app at iPhone width (390x844),
// opened from the Feed, plus expanded metric sections and the Manage metrics
// destination. Uses the local report-stack (real /api/v1 handlers + fixtures),
// never a static prototype or component preview.
//
//   npm --prefix react run build
//   node scripts/remediation-screens.mjs --out ../evidence/screenshots
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const OUT = resolve(arg('out', join(ROOT, 'evidence', 'remediation-screenshots')));
const DIST = arg('dist', join(ROOT, 'react', 'dist'));
const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter(Boolean).find((p) => existsSync(p));
if (!CHROME) { console.error('no Chrome/Chromium binary found'); process.exit(2); }
if (!existsSync(join(DIST, 'index.html'))) { console.error(`no built bundle at ${DIST}; run npm --prefix react run build first`); process.exit(2); }
mkdirSync(OUT, { recursive: true });

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

async function startStack() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['scripts/report-stack.mjs', '--port', String(port), '--mode', 'seeded', '--dist', DIST], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[report-stack] ${s}`); });
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__report`); if (r.ok) return { base, stop: () => proc.kill('SIGTERM') }; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill('SIGTERM');
  throw new Error('report stack did not start');
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

const evidence = { generated_at: new Date().toISOString(), viewport: { width: 390, height: 844 }, steps: [] };
const stack = await startStack();
const pup = await import('puppeteer-core');
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let failed = false;
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  const errors = [];
  const external = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (req) => {
    const u = req.url();
    if (u.startsWith('data:') || u.startsWith('about:') || u.startsWith(stack.base) || u.startsWith('http://127.0.0.1:')) return;
    external.push(u);
  });

  // 1. Feed at mobile width — the Daily report row links to /report/2026-12-28.
  await page.goto(stack.base + '/', { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.fd-item-link', { timeout: 12000 });
  await settle(page);
  const feedLinks = await page.$$eval('.fd-item-link', (els) => els.map((a) => ({ href: a.getAttribute('href'), title: a.querySelector('.fd-title')?.textContent?.trim() })));
  const feedFile = join(OUT, '01-feed-390.png');
  await page.screenshot({ path: feedFile });
  evidence.steps.push({ name: 'feed', path: '/', file: feedFile, links: feedLinks });

  // 2. Click the Daily report row from the Feed (not an isolated route).
  await page.click('.fd-item-link[href="/report/2026-12-28"]');
  await page.waitForSelector('.rpt', { timeout: 12000 });
  await settle(page);
  const reportPath = new URL(page.url()).pathname;
  const reportText = await page.$eval('.rpt', (el) => (el.innerText || '').replace(/\s+/g, ' ').trim());
  const topFile = join(OUT, '02-report-from-feed-top-390.png');
  await page.screenshot({ path: topFile });
  const fullFile = join(OUT, '03-report-from-feed-full-390.png');
  await page.screenshot({ path: fullFile, fullPage: true });

  // 3. Expand every metric section and capture the expanded state.
  await page.evaluate(() => document.querySelectorAll('.rpt details.group, .rpt details.narrative').forEach((d) => { d.open = true; }));
  await new Promise((r) => setTimeout(r, 200));
  await page.evaluate(() => { const el = document.querySelector('.rpt .groups'); if (el) el.scrollIntoView({ block: 'start' }); });
  await new Promise((r) => setTimeout(r, 120));
  const expandedFile = join(OUT, '04-report-expanded-390.png');
  await page.screenshot({ path: expandedFile });
  const expandedFullFile = join(OUT, '05-report-expanded-full-390.png');
  await page.screenshot({ path: expandedFullFile, fullPage: true });
  const groupCount = await page.$$eval('.rpt details.group[open]', (els) => els.length);
  const rowCount = await page.$$eval('.rpt details.group[open] .row', (els) => els.length);

  // 4. Manage metrics works from inside the Daily Report.
  await page.$eval('.rpt .report-manage a', (el) => el.scrollIntoView({ block: 'center' }));
  await new Promise((r) => setTimeout(r, 120));
  const manageHref = await page.$eval('.rpt .report-manage a', (a) => a.getAttribute('href'));
  await page.click('.rpt .report-manage a');
  await page.waitForFunction(() => location.pathname === '/tracking', { timeout: 8000 });
  await page.waitForSelector('.rpt .track-row, .rpt .setup-panel', { timeout: 12000 });
  await settle(page);
  const trackingPath = new URL(page.url()).pathname;
  const trackingFile = join(OUT, '06-tracking-manage-metrics-390.png');
  await page.screenshot({ path: trackingFile });

  // 5. Migrated production shape (glance [], duplicate previews, healthy-count summary).
  await page.goto(stack.base + '/report/2026-12-10', { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.rpt', { timeout: 12000 });
  await settle(page);
  const migratedFile = join(OUT, '07-report-migrated-shape-390.png');
  await page.screenshot({ path: migratedFile, fullPage: true });
  const migratedText = await page.$eval('.rpt', (el) => (el.innerText || '').replace(/\s+/g, ' ').trim());

  const overflow = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const se = document.scrollingElement || document.documentElement;
    return Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
  });

  evidence.steps.push({
    name: 'report-from-feed',
    report_path: reportPath,
    file: topFile,
    full_page_file: fullFile,
    expanded_file: expandedFile,
    expanded_full_page_file: expandedFullFile,
    opened_groups: groupCount,
    expanded_rows: rowCount,
    has_at_a_glance: reportText.includes('At a glance'),
    has_more_detail: reportText.includes('More detail'),
    has_manage_metrics: reportText.includes('Manage metrics'),
    has_reading_time: /min read/.test(reportText),
    has_healthy_tracking_pill: /Tracking \d+ of \d+ metrics/.test(reportText),
  });
  evidence.steps.push({ name: 'manage-metrics', href: manageHref, destination_path: trackingPath, file: trackingFile });
  evidence.steps.push({ name: 'migrated-shape', path: '/report/2026-12-10', file: migratedFile, has_at_a_glance: migratedText.includes('At a glance'), has_health_count_summary: /metrics have a current reading/.test(migratedText) });
  evidence.overflow = overflow;
  evidence.console_errors = errors;
  evidence.external_requests = external;

  if (errors.length || external.length || overflow > 1) failed = true;
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await browser.close().catch(() => {});
  stack.stop();
}
writeFileSync(join(OUT, 'verification.json'), JSON.stringify(evidence, null, 2));
process.exit(failed ? 1 : 0);
