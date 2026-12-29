#!/usr/bin/env node
// Marketing capture of the Daily Report for the public landing page.
//
//   npm --prefix react run build
//   node scripts/report-landing-shot.mjs
//
// Renders the real Daily Report UI (`/report`) over the same seeded report
// stack the I04 evidence uses (scripts/report-stack.mjs: synthetic fixtures,
// real /api/v1 handler, no network), at the landing page's marketing viewport
// (390x760 CSS px, DPR 2), encodes it to optimised WebP and records the entry
// in react/public/screens/manifest.json.
//
// No fabrication: the image is the shipped React build with the server's own
// report object, identical in kind to the four screens scripts/marketing-screens.mjs
// captures. It exists here rather than in that script because the Daily Report
// seed comes from the report fixtures, not the marketing workspace seed.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const OUT = join(ROOT, 'react', 'public', 'screens');
const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter(Boolean).find((p) => existsSync(p));
const WIDTH = 390;
const HEIGHT = 760;
const DPR = 2;

if (!CHROME) { console.error('no Chrome/Chromium binary found'); process.exit(2); }
if (!existsSync(join(DIST, 'index.html'))) { console.error(`no built bundle at ${DIST}; run npm --prefix react run build first`); process.exit(2); }

const sharp = (await import('sharp')).default;
const pup = await import('puppeteer-core');

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const proc = spawn(process.execPath, ['scripts/report-stack.mjs', '--port', String(port), '--mode', 'seeded', '--dist', DIST], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[report-stack] ${s}`); });
const until = Date.now() + 25_000;
let up = false;
while (Date.now() < until) {
  try { if ((await fetch(`${base}/__report`)).ok) { up = true; break; } } catch { /* not up */ }
  await new Promise((r) => setTimeout(r, 120));
}
if (!up) { proc.kill('SIGTERM'); throw new Error('report stack did not start'); }

const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: DPR, isMobile: true, hasTouch: true });
  const errors = [];
  const external = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (req) => {
    const u = req.url();
    if (u.startsWith('data:') || u.startsWith('about:') || u.startsWith('http://127.0.0.1:')) return;
    external.push(u);
  });
  await page.goto(`${base}/report`, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.rpt', { timeout: 12000 });
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
  const meta = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const se = document.scrollingElement || document.documentElement;
    return {
      overflow: Math.max(se.scrollWidth, document.body.scrollWidth) - vw,
      heading: document.querySelector('.rpt')?.innerText?.split('\n')[0] || '',
    };
  });
  if (errors.length || external.length || meta.overflow > 0) {
    throw new Error(`capture not clean: ${JSON.stringify({ errors, external, overflow: meta.overflow })}`);
  }
  const png = await page.screenshot({ type: 'png' });
  const bytes = await sharp(png).webp({ quality: 82, effort: 6 }).toBuffer();
  const file = `report-${WIDTH}.webp`;
  writeFileSync(join(OUT, file), bytes);

  const manifestFile = join(OUT, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const screens = Object.fromEntries(Object.entries(manifest.screens).filter(([k]) => k !== 'report'));
  manifest.screens = {
    ...screens,
    report: {
      src: `/screens/${file}`,
      route: '/report',
      width: WIDTH,
      height: HEIGHT,
      pixelWidth: WIDTH * DPR,
      pixelHeight: HEIGHT * DPR,
      bytes: bytes.length,
      dpr: DPR,
      sha256: createHash('sha256').update(png).digest('hex'),
    },
  };
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, file: join(OUT, file), bytes: bytes.length, meta }, null, 2));
} finally {
  await browser.close().catch(() => {});
  proc.kill('SIGTERM');
}
