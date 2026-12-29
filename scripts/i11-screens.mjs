#!/usr/bin/env node
// I11 acceptance screenshots + UI checks at 390x844 and 1280x900 against the
// integration stack (scripts/integration-stack.mjs): the comprehensive fixture
// workspace, the first-run connected / disconnected states and the outdated-agent state.
//
//   npm --prefix react run build
//   node scripts/i11-screens.mjs --out ../evidence/implementation-screenshots
//
// Writes i11-*.png and verification-i11.json (leaves the I04/I05/I09 captures alone).
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const OUT = resolve(arg('out', join(ROOT, '..', 'evidence', 'implementation-screenshots')));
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

async function startStack(mode) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['scripts/integration-stack.mjs', '--port', String(port), '--mode', mode, '--dist', DIST], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[i11-stack:${mode}] ${s}`); });
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__report`); if (r.ok) return { base, meta: await r.json(), stop: () => proc.kill('SIGTERM') }; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  proc.kill('SIGTERM');
  throw new Error(`integration stack (${mode}) did not start`);
}

const SCREENS = [
  // ── Daily Report (comprehensive fixture workspace) ──
  { name: 'report-today', stack: 'full', path: '/report', wait: '.rpt' },
  { name: 'report-today-expanded', stack: 'full', path: '/report', wait: '.rpt',
    prepare: async (page) => {
      await page.evaluate(() => {
        for (const d of document.querySelectorAll('.rpt details.group')) d.open = true;
        const el = document.querySelector('.rpt .group-list, .rpt details.group');
        if (el) el.scrollIntoView({ block: 'start' });
      });
    } },
  { name: 'report-narrative', stack: 'full', path: '/report', wait: '.rpt',
    prepare: async (page) => {
      await page.evaluate(() => {
        for (const d of document.querySelectorAll('.rpt details.narrative')) d.open = true;
        const el = document.querySelector('.rpt details.narrative, .rpt .narrative');
        if (el) el.scrollIntoView({ block: 'start' });
      });
    } },
  { name: 'report-historical-28d', stack: 'full', path: '/report/2026-12-20', wait: '.rpt',
    prepare: async (page) => { await page.evaluate(() => { for (const d of document.querySelectorAll('.rpt details.group')) d.open = true; }); } },
  { name: 'report-states', stack: 'full', path: '/report/2026-12-24', wait: '.rpt',
    prepare: async (page) => { await page.evaluate(() => { for (const d of document.querySelectorAll('.rpt details.group')) d.open = true; }); } },
  { name: 'report-pending-needs-access', stack: 'full', path: '/report/2026-12-26', wait: '.rpt' },
  { name: 'report-pending-setting-up', stack: 'full', path: '/report/2026-12-25', wait: '.rpt' },
  { name: 'report-history', stack: 'full', path: '/report/history', wait: '.rpt' },
  // ── legacy Markdown fallback (a date with only an old dispatch, and a non-date slug) ──
  { name: 'report-legacy-date', stack: 'full', path: '/report/2026-12-15', wait: '.fd-article' },
  { name: 'report-legacy-slug', stack: 'full', path: '/report/legacy-morning', wait: '.fd-article' },
  // ── Tracking ──
  { name: 'tracking-list', stack: 'full', path: '/tracking', wait: '.track-item' },
  { name: 'tracking-list-retired', stack: 'full', path: '/tracking', wait: '#show-retired',
    prepare: async (page) => { await page.click('#show-retired'); await page.waitForSelector('[data-retired-list]'); } },
  { name: 'tracking-group-partial', stack: 'full', path: null, wait: '[data-group-status]',
    pathFor: (m) => `/tracking/${m.seeded.groups['X audience']}` },
  { name: 'tracking-group-needs-access', stack: 'full', path: null, wait: '[data-group-status]',
    pathFor: (m) => `/tracking/${m.seeded.groups['TikTok audience']}` },
  { name: 'tracking-group-unknown', stack: 'full', path: null, wait: '[data-group-status]',
    pathFor: (m) => `/tracking/${m.seeded.groups['Book performance']}` },
  // ── workspace and nav / Feed smoke ──
  { name: 'welcome-tracked', stack: 'full', path: '/welcome', wait: 'body' },
  { name: 'feed-smoke', stack: 'full', path: '/', wait: 'body' },
  // ── first-run states ──
  { name: 'report-empty-first-run', stack: 'empty-connected', path: '/report', wait: '.rpt' },
  { name: 'tracking-empty-first-run', stack: 'empty-connected', path: '/tracking', wait: '.rpt' },
  { name: 'welcome-first-run', stack: 'empty-connected', path: '/welcome', wait: 'body' },
  { name: 'tracking-new-form', stack: 'empty-connected', path: '/tracking/new', wait: '[data-gate="form"]' },
  { name: 'report-empty-disconnected', stack: 'empty-disconnected', path: '/report', wait: '.rpt' },
  { name: 'welcome-disconnected', stack: 'empty-disconnected', path: '/welcome', wait: 'body' },
  { name: 'tracking-new-disconnected', stack: 'empty-disconnected', path: '/tracking/new', wait: '[data-gate="disconnected"]' },
  { name: 'tracking-new-outdated', stack: 'outdated', path: '/tracking/new', wait: '[data-gate="outdated"]' },
];

const NAV = [
  { name: 'report', path: '/report' },
  { name: 'tracking', path: '/tracking' },
  { name: 'feed', path: '/' },
];
const VIEWPORTS = [[390, 844], [1280, 900]];
const report = { generated_at: new Date().toISOString(), screens: [], nav: [] };

const pup = await import('puppeteer-core');
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const stacks = {};
try {
  for (const mode of [...new Set(SCREENS.map((s) => s.stack))]) stacks[mode] = await startStack(mode);
  for (const screen of SCREENS) {
    const stack = stacks[screen.stack];
    const path = screen.pathFor ? screen.pathFor(stack.meta) : screen.path;
    for (const [width, height] of VIEWPORTS) {
      const page = await browser.newPage();
      const mobile = width < 760;
      await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      const errors = []; const external = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('request', (req) => {
        const u = req.url();
        if (u.startsWith('data:') || u.startsWith('about:') || u.startsWith('http://127.0.0.1:')) return;
        external.push(u);
      });
      await page.goto(stack.base + path, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector(screen.wait, { timeout: 15000 });
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
      if (screen.prepare) await screen.prepare(page, stack);
      await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
      const checks = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const se = document.scrollingElement || document.documentElement;
        const overflow = Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
        // 44px target + small-muted-text rules apply to the new report/tracking surfaces
        // (the `.rpt` scope); legacy Markdown, Feed and /welcome are existing Orbit UI.
        const scope = document.querySelector('.rpt');
        if (!scope) return { overflow, smallTargets: [], mutedSmall: [], scoped: false };
        const smallTargets = [];
        for (const el of scope.querySelectorAll('a, button, summary')) {
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          if (r.height < 43.5 || r.width < 43.5) smallTargets.push((el.innerText || el.tagName).trim().slice(0, 24));
        }
        const mutedSmall = [];
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const t = (node.nodeValue || '').trim();
          if (!t) continue;
          const el = node.parentElement;
          if (!el) continue;
          const st = getComputedStyle(el);
          if (parseFloat(st.fontSize) < 13 && st.color === 'rgb(139, 131, 148)') mutedSmall.push(t.slice(0, 24));
        }
        return { overflow, smallTargets, mutedSmall, scoped: true };
      });
      const file = join(OUT, `i11-${screen.name}-${width}.png`);
      await page.screenshot({ path: file });
      report.screens.push({
        name: `i11-${screen.name}`, path, width, height, file, scoped: checks.scoped,
        overflow: checks.overflow, consoleErrors: errors, externalRequests: external,
        smallTargets: checks.smallTargets, mutedUnder13: checks.mutedSmall,
      });
      console.log(`i11-${screen.name} @${width}: overflow=${checks.overflow === 0 ? 'no' : checks.overflow} console=${errors.length} external=${external.length} smallTargets=${checks.smallTargets.length} mutedUnder13=${checks.mutedSmall.length}`);
      await page.close();
    }
  }
  // Nav + Feed smoke on the comprehensive fixture: Daily report / Tracking in the menu,
  // the four-tab dock intact, Feed active on /report*, Feed page still renders.
  const stack = stacks.full;
  for (const width of [390, 1280]) {
    for (const n of NAV) {
      const page = await browser.newPage();
      const mobile = width < 760;
      await page.setViewport({ width, height: width < 760 ? 844 : 900, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      await page.goto(stack.base + n.path, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 10000 }).catch(() => {});
      await page.click('.navmenu-btn');
      await page.waitForSelector('.navmenu-panel');
      const menu = await page.$$eval('.navmenu-panel a.navmenu-link', (els) => els.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() })));
      const dock = await page.$$eval('.dock a', (els) => els.map((a) => ({ href: a.getAttribute('href'), current: a.getAttribute('aria-current') })));
      const text = await page.evaluate(() => document.body.innerText.slice(0, 6000));
      report.nav.push({
        at: n.name, width, errors,
        menu,
        hasDailyReportLink: menu.some((m) => m.href === '/report' && m.text === 'Daily report'),
        hasTrackingLink: menu.some((m) => m.href === '/tracking' && m.text === 'Tracking'),
        dockTabs: dock.map((d) => d.href),
        hasDock: dock.length === 4,
        feedCurrentOnReport: n.name === 'report' ? dock[0]?.current === 'page' : null,
        feedLoaded: n.name !== 'feed' ? null : /Inbox/.test(text) && /Artifacts/.test(text),
      });
      await page.close();
    }
  }
} finally {
  await browser.close().catch(() => {});
  for (const s of Object.values(stacks)) { try { s.stop(); } catch { /* stopped */ } }
}
writeFileSync(join(OUT, 'verification-i11.json'), JSON.stringify(report, null, 2));
const bad = report.screens.filter((s) => s.overflow > 1 || s.consoleErrors.length || s.externalRequests.length
  || (s.scoped && (s.smallTargets.length || s.mutedUnder13.length)));
const badNav = report.nav.filter((n) => n.errors.length || !n.hasDailyReportLink || !n.hasTrackingLink
  || !n.hasDock || n.feedLoaded === false || (n.at === 'report' && n.feedCurrentOnReport === false));
console.log(bad.length || badNav.length
  ? `FAILED checks: ${bad.length} screen(s), ${badNav.length} nav check(s)`
  : `All ${report.screens.length} screens: no overflow, no console errors, no external requests, 44px targets intact, no small muted text; nav checks ${report.nav.length}/${report.nav.length}`);
process.exit(bad.length || badNav.length ? 1 : 0);
