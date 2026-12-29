#!/usr/bin/env node
// I05 evidence capture: actual implementation screenshots at 390x844 and
// 1280x900 of the Tracking + guided onboarding screens, with per-screen checks
// (overflow, console errors, external requests, 44px targets, small-text AA).
//
//   npm --prefix react run build
//   node scripts/tracking-screens.mjs --out ../evidence/implementation-screenshots
//
// Writes tracking-*.png + verification-tracking.json (leaves I04's files alone).
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const OUT = resolve(arg('out', join(ROOT, 'evidence', 'implementation-screenshots')));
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
  const proc = spawn(process.execPath, ['scripts/tracking-stack.mjs', '--port', String(port), '--mode', mode, '--dist', DIST], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[tracking-stack:${mode}] ${s}`); });
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/__report`);
      if (r.ok) return { base, meta: await r.json(), stop: () => proc.kill('SIGTERM') };
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  proc.kill('SIGTERM');
  throw new Error(`tracking stack (${mode}) did not start`);
}

const SCREENS = [
  {
    name: 'tracking-list', stack: 'full', path: '/tracking',
    prepare: async (page) => { await page.waitForSelector('.track-item', { timeout: 12000 }); },
  },
  {
    name: 'tracking-list-retired-on', stack: 'full', path: '/tracking',
    prepare: async (page) => {
      await page.waitForSelector('#show-retired', { timeout: 12000 });
      await page.click('#show-retired');
      await page.waitForSelector('[data-retired-list]');
    },
  },
  {
    name: 'tracking-empty-first-run', stack: 'empty-connected', path: '/tracking',
    prepare: async (page) => { await page.waitForSelector('.rpt .setup-panel', { timeout: 12000 }); },
  },
  {
    name: 'tracking-new-form', stack: 'empty-connected', path: '/tracking/new',
    prepare: async (page) => {
      await page.waitForSelector('[data-gate="form"]', { timeout: 12000 });
      await page.type('#trk-ask', 'track my newsletter open rate');
    },
  },
  {
    name: 'tracking-new-disconnected', stack: 'empty-disconnected', path: '/tracking/new',
    prepare: async (page) => { await page.waitForSelector('[data-gate="disconnected"]', { timeout: 12000 }); },
  },
  {
    name: 'tracking-new-outdated', stack: 'outdated', path: '/tracking/new',
    prepare: async (page) => { await page.waitForSelector('[data-gate="outdated"]', { timeout: 12000 }); },
  },
  {
    name: 'tracking-new-action-progress', stack: 'full', path: '/tracking/new',
    prepare: async (page, stack) => {
      await page.waitForSelector('[data-gate="form"]', { timeout: 12000 });
      await page.type('#trk-ask', 'track my newsletter open rate');
      await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
      await page.waitForSelector('[data-transport="action"]', { timeout: 12000 });
      const list = await (await fetch(stack.base + '/api/v1/metrics/requests')).json();
      const req = list.requests.find((r) => r.prompt === 'track my newsletter open rate');
      await fetch(`${stack.base}/__test/action/${req.action_id}/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const until = Date.now() + 14000;
      while (Date.now() < until) {
        const text = await page.$eval('.rpt', (el) => el.innerText);
        if (text.includes('Your agent is working on it.')) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    },
  },
  {
    name: 'tracking-new-paste', stack: 'empty-paste', path: '/tracking/new',
    prepare: async (page) => {
      await page.waitForSelector('[data-gate="form"]', { timeout: 12000 });
      await page.type('#trk-ask', 'track my podcast downloads');
      await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
      await page.waitForSelector('[data-transport="paste"]', { timeout: 12000 });
    },
  },
  {
    name: 'tracking-new-failed', stack: 'full', path: null,
    prepare: async (page, stack) => {
      await page.waitForSelector('[data-status="failed"]', { timeout: 12000 });
    },
    pathFor: (stack) => `/tracking/new?request=${stack.meta.seeded.requests['track my Reddit mentions']}`,
  },
  {
    name: 'tracking-new-done', stack: 'full', path: null,
    prepare: async (page) => { await page.waitForSelector('[data-status="done"]', { timeout: 12000 }); },
    pathFor: (stack) => `/tracking/new?request=${stack.meta.seeded.requests['track my LinkedIn audience']}`,
  },
  {
    name: 'tracking-group-partial', stack: 'full', path: null,
    prepare: async (page) => { await page.waitForSelector('[data-group-status]', { timeout: 12000 }); },
    pathFor: (stack) => `/tracking/${stack.meta.seeded.groups['X audience']}`,
  },
  {
    name: 'tracking-group-needs-access', stack: 'full', path: null,
    prepare: async (page) => { await page.waitForSelector('[data-group-status]', { timeout: 12000 }); },
    pathFor: (stack) => `/tracking/${stack.meta.seeded.groups['TikTok audience']}`,
  },
  {
    name: 'tracking-group-paused', stack: 'full', path: null,
    prepare: async (page) => { await page.waitForSelector('[data-group-status]', { timeout: 12000 }); },
    pathFor: (stack) => `/tracking/${stack.meta.seeded.groups['Instagram audience']}`,
  },
  {
    name: 'tracking-group-retired', stack: 'full', path: null,
    prepare: async (page) => { await page.waitForSelector('[data-group-status]', { timeout: 12000 }); },
    pathFor: (stack) => `/tracking/${stack.meta.seeded.groups['Old blog digest']}`,
  },
  {
    name: 'tracking-group-retire-dialog', stack: 'full', path: null,
    prepare: async (page) => {
      await page.waitForSelector('[data-group-status]', { timeout: 12000 });
      await page.evaluate(() => [...document.querySelectorAll('.manage-actions button')].find((b) => b.textContent.trim() === 'Retire').click());
      await page.waitForSelector('[role="dialog"]', { timeout: 6000 });
    },
    pathFor: (stack) => `/tracking/${stack.meta.seeded.groups['Instagram audience']}`,
  },
];

const VIEWPORTS = [[390, 844], [1280, 900]];
const report = { generated_at: new Date().toISOString(), screens: [] };

const pup = await import('puppeteer-core');
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const stacks = {};
try {
  for (const mode of [...new Set(SCREENS.map((s) => s.stack))]) stacks[mode] = await startStack(mode);
  for (const screen of SCREENS) {
    const stack = stacks[screen.stack];
    const path = screen.pathFor ? screen.pathFor(stack) : screen.path;
    for (const [width, height] of VIEWPORTS) {
      const page = await browser.newPage();
      const mobile = width < 760;
      await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      const errors = [];
      const external = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('request', (req) => {
        const u = req.url();
        if (u.startsWith('data:') || u.startsWith('about:') || u.startsWith('http://127.0.0.1:')) return;
        external.push(u);
      });
      await page.goto(stack.base + path, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('.rpt.trk', { timeout: 12000 });
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
      if (screen.prepare) await screen.prepare(page, stack);
      await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
      const checks = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const se = document.scrollingElement || document.documentElement;
        const overflow = Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
        const smallTargets = [];
        for (const el of document.querySelectorAll('.rpt a, .rpt button, .rpt summary')) {
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          if (r.height < 43.5 || r.width < 43.5) smallTargets.push((el.innerText || el.tagName).trim().slice(0, 24));
        }
        const mutedSmall = [];
        const walker = document.createTreeWalker(document.querySelector('.rpt'), NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const t = (node.nodeValue || '').trim();
          if (!t) continue;
          const el = node.parentElement;
          if (!el) continue;
          const st = getComputedStyle(el);
          const size = parseFloat(st.fontSize);
          if (size < 13 && st.color === 'rgb(139, 131, 148)') mutedSmall.push(t.slice(0, 24));
        }
        return { overflow, smallTargets, mutedSmall };
      });
      const file = join(OUT, `${screen.name}-${width}.png`);
      await page.screenshot({ path: file });
      report.screens.push({
        name: screen.name, path, width, height, file,
        overflow: checks.overflow, consoleErrors: errors, externalRequests: external,
        smallTargets: checks.smallTargets, mutedUnder13: checks.mutedSmall,
      });
      console.log(`${screen.name} @${width}: overflow=${checks.overflow === 0 ? 'no' : checks.overflow} console=${errors.length} external=${external.length} smallTargets=${checks.smallTargets.length} mutedUnder13=${checks.mutedSmall.length}`);
      await page.close();
    }
  }
} finally {
  await browser.close().catch(() => {});
  for (const s of Object.values(stacks)) s.stop();
}
writeFileSync(join(OUT, 'verification-tracking.json'), JSON.stringify(report, null, 2));
const bad = report.screens.filter((s) => s.overflow > 1 || s.consoleErrors.length || s.externalRequests.length || s.smallTargets.length || s.mutedUnder13.length);
console.log(bad.length ? `FAILED checks on ${bad.length} screen(s)` : 'All screens: no overflow, no console errors, no external requests, 44px targets intact, no small muted text.');
process.exit(bad.length ? 1 : 0);
