#!/usr/bin/env node
// I04 evidence capture: actual-post implementation screenshots at 390x844 and
// 1280x900 of the structured Daily Report key screens, with per-screen checks
// (overflow, console errors, external requests, 44px targets, small-text AA).
//
//   npm --prefix react run build
//   node scripts/report-screens.mjs --out ../evidence/implementation-screenshots
//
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
  const proc = spawn(process.execPath, ['scripts/report-stack.mjs', '--port', String(port), '--mode', mode, '--dist', DIST], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[report-stack:${mode}] ${s}`); });
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__report`); if (r.ok) return { base, stop: () => proc.kill('SIGTERM') }; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill('SIGTERM');
  throw new Error(`report stack (${mode}) did not start`);
}

const SCREENS = [
  { name: 'report-latest', path: '/report', stack: 'seeded' },
  { name: 'report-partial', path: '/report/2026-12-27', stack: 'seeded', expand: true },
  { name: 'report-states', path: '/report/2026-12-23', stack: 'seeded', expand: true },
  { name: 'report-pending-needs-access', path: '/report/2026-12-25', stack: 'seeded' },
  { name: 'report-pending-setting-up', path: '/report/2026-12-24', stack: 'seeded' },
  { name: 'report-history', path: '/report/history', stack: 'seeded' },
  { name: 'report-narrative', path: '/report', stack: 'seeded', expandNarrative: true },
  { name: 'report-empty-first-run', path: '/report', stack: 'empty-connected' },
];

const VIEWPORTS = [[390, 844], [1280, 900]];
const report = { generated_at: new Date().toISOString(), screens: [] };

const pup = await import('puppeteer-core');
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const stacks = {};
try {
  for (const mode of [...new Set(SCREENS.map((s) => s.stack))]) stacks[mode] = await startStack(mode);
  for (const screen of SCREENS) {
    const base = stacks[screen.stack].base;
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
        if (u.startsWith('data:') || u.startsWith('about:') || u.startsWith(base) || u.startsWith('http://127.0.0.1:')) return;
        external.push(u);
      });
      await page.goto(base + screen.path, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('.rpt', { timeout: 12000 });
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
      await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
      if (screen.expand) {
        await page.evaluate(() => document.querySelectorAll('.rpt details.group').forEach((d) => { d.open = true; }));
      }
      if (screen.expandNarrative) {
        await page.evaluate(() => {
          document.querySelectorAll('.rpt details.narrative').forEach((d) => { d.open = true; });
          const el = document.querySelector('.rpt .narrative');
          if (el) el.scrollIntoView({ block: 'start' });
        });
      }
      await new Promise((r) => setTimeout(r, 200));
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
        // small muted text check: no text under 13px in the old --muted grey (#8B8394)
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
        name: screen.name, path: screen.path, width, height, file,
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
writeFileSync(join(OUT, 'verification.json'), JSON.stringify(report, null, 2));
const bad = report.screens.filter((s) => s.overflow > 1 || s.consoleErrors.length || s.externalRequests.length || s.smallTargets.length || s.mutedUnder13.length);
console.log(bad.length ? `FAILED checks on ${bad.length} screen(s)` : 'All screens: no overflow, no console errors, no external requests, 44px targets intact, no small muted text.');
process.exit(bad.length ? 1 : 0);
