#!/usr/bin/env node
// Workspace (/welcome) evidence capture: the built React app on the real
// /api/v1 handler (scripts/tracking-stack.mjs), at 390x844 and 1280x900, with
// per-screen checks (overflow, console errors, external requests, 44px targets).
//
//   npm --prefix react run build
//   node scripts/welcome-screens.mjs --out /path/to/screenshots [--prefix landing-welcome]
//
// Full-page captures so the Daily Report card below the fold is visible.
//
// Local only: no Cloudflare, no email, no bridge process, no private data.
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
const PREFIX = arg('prefix', 'welcome');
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
  { name: 'welcome-tracked', stack: 'full', path: '/welcome' },
  { name: 'welcome-first-run', stack: 'empty-connected', path: '/welcome' },
  { name: 'welcome-disconnected', stack: 'empty-disconnected', path: '/welcome' },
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
      await page.goto(stack.base + screen.path, { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('.wel-wrap', { timeout: 12000 });
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
      await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      const checks = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const se = document.scrollingElement || document.documentElement;
        const overflow = Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
        const smallTargets = [];
        for (const el of document.querySelectorAll('.wel-wrap a, .wel-wrap button, .wel-wrap summary')) {
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          if (r.height < 43.5 || r.width < 43.5) smallTargets.push((el.innerText || el.tagName).trim().slice(0, 24));
        }
        return {
          overflow,
          smallTargets: smallTargets.slice(0, 8),
          title: document.title,
          heading: document.querySelector('.wel-wrap h1')?.textContent?.trim() || '',
          reportText: document.querySelector('.wel-start')?.innerText?.trim().replace(/\s+/g, ' ') || '',
        };
      });
      const file = join(OUT, `${PREFIX}-${screen.name.replace(/^welcome-/, '')}-${width}.png`);
      await page.screenshot({ path: file, fullPage: true });
      report.screens.push({ name: screen.name, width, height, file, errors, external, ...checks });
      await page.close();
    }
  }
} finally {
  await browser.close().catch(() => {});
  for (const s of Object.values(stacks)) s.stop();
}
const outFile = join(OUT, `verification-${PREFIX}.json`);
writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, out: OUT, verification: outFile, screens: report.screens.map((s) => ({ name: s.name, width: s.width, errors: s.errors.length, overflow: s.overflow, smallTargets: s.smallTargets.length })) }, null, 2));
