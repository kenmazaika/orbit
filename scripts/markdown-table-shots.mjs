#!/usr/bin/env node
// K11 responsive Markdown table review instrument (PROMPT §7, DESIGN D5).
//
// Seeds the sanitized K11 table fixtures (simple 2-col, wide comparison, dense
// research, long URLs, long identifiers + inline code, sprint-deliverable index)
// into the files-stack workspace through the real API, opens each document in
// the Files viewer at 390x844, 375x667 and 1280x800, and records both a
// screenshot and the layout measurements the acceptance test asserts:
//   - the document never scrolls sideways (scrollWidth <= innerWidth),
//   - a wide table lives in its own scroll region and can scroll (scrollWidth >
//     clientWidth) while a simple table fits without scrolling,
//   - cell typography is not shrunk (font-size stays at the prose table size),
//   - column headers keep their words intact (no single-character columns).
//
//   node scripts/markdown-table-shots.mjs --prefix before
//   node scripts/markdown-table-shots.mjs --prefix after
//
// K11_SHOTS_DIR overrides the output directory. Review instrument only: no
// Cloudflare, no email, no bridge, no real records.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const PREFIX = arg('prefix', 'shot');
const OUT = process.env.K11_SHOTS_DIR || join(ROOT, 'screenshots', 'k11-tables');
const FIX = JSON.parse(readFileSync(join(ROOT, 'tests/objects/fixtures/k11-table-fixtures.json'), 'utf8'));

const VIEWPORTS = [[390, 844], [375, 667], [1280, 800]];

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
mkdirSync(OUT, { recursive: true });
const server = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[files-stack] ${d}`));

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
}

const slug = (name) => name.replace(/\.md$/, '').replace(/[^a-z0-9]+/gi, '-');

let browser;
try {
  let seeded;
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/__files`);
      if (r.ok) { seeded = (await r.json()).seeded; break; }
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!seeded) throw new Error('files stack did not start');

  const mk = async (folderId, filename, content) => {
    const made = await api('/files', { method: 'POST', body: { folder_id: folderId, filename, content, mime: 'text/markdown' } });
    return made.file;
  };
  const folderId = seeded.folders.timely;
  const docs = {};
  for (const [filename, content] of Object.entries(FIX.documents)) {
    docs[filename] = await mk(folderId, filename, content);
  }

  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const settle = async (page) => {
    await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
    await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
    await new Promise((r) => setTimeout(r, 160));
  };
  const pageAt = async (width, height) => {
    const page = await browser.newPage();
    const mobile = width < 760;
    await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
    if (mobile) {
      await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
    }
    return page;
  };

  const measure = (page) => page.evaluate(() => {
    const doc = document.documentElement;
    const table = document.querySelector('.fv-prose table');
    const headers = table ? [...table.querySelectorAll('th')] : [];
    const cells = table ? [...table.querySelectorAll('th, td')] : [];
    // Longest single-word column header: on the compressed baseline headers
    // break mid-word, so the widest unbroken header word overflows its column.
    const widestHeaderWord = Math.max(0, ...headers.map((h) => {
      const r = document.createRange();
      let max = 0;
      for (const node of h.childNodes) {
        if (node.nodeType === 3) {
          for (const word of (node.textContent || '').split(/\s+/).filter(Boolean)) {
            const i = (node.textContent || '').indexOf(word);
            r.setStart(node, i); r.setEnd(node, i + word.length);
            max = Math.max(max, r.getBoundingClientRect().width);
          }
        }
      }
      return max;
    }));
    const narrowestHeader = Math.min(...headers.map((h) => h.getBoundingClientRect().width), Infinity);
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: doc.scrollWidth,
      docOverflow: doc.scrollWidth - window.innerWidth,
      tables: document.querySelectorAll('.fv-prose table').length,
      scrollWraps: document.querySelectorAll('.fv-prose .md-table-scroll').length,
      tableWidth: table ? Math.round(table.getBoundingClientRect().width) : 0,
      tableDisplay: table ? getComputedStyle(table).display : null,
      tableFontSize: table ? getComputedStyle(table).fontSize : null,
      wrapper: (() => {
        const w = table?.closest('.md-table-scroll');
        if (!w) return null;
        return {
          clientWidth: w.clientWidth,
          scrollWidth: w.scrollWidth,
          canScroll: w.scrollWidth > w.clientWidth + 1,
          role: w.getAttribute('role'),
          tabindex: w.getAttribute('tabindex'),
          label: w.getAttribute('aria-label'),
        };
      })(),
      columns: headers.length,
      narrowestHeader: Number.isFinite(narrowestHeader) ? Math.round(narrowestHeader) : null,
      widestHeaderWord: Math.round(widestHeaderWord),
      headerWrapOk: headers.length ? widestHeaderWord <= (Number.isFinite(narrowestHeader) ? narrowestHeader : Infinity) + 1 : null,
      maxCellWidth: cells.length ? Math.round(Math.max(...cells.map((c) => c.getBoundingClientRect().width))) : 0,
      minCellWidth: cells.length ? Math.round(Math.min(...cells.map((c) => c.getBoundingClientRect().width))) : 0,
      // A cell whose content (a long URL or code token) spills past its box
      // would paint over the next column; none should.
      overflowingCells: cells.filter((c) => c.scrollWidth > c.clientWidth + 1).length,
      cellFontSize: cells.length ? getComputedStyle(cells[0]).fontSize : null,
    };
  });

  const metrics = [];
  const shots = [];
  for (const [width, height] of VIEWPORTS) {
    const page = await pageAt(width, height);
    try {
      for (const [filename, file] of Object.entries(docs)) {
        await page.goto(`${base}/files/${file.id}/view`, { waitUntil: 'networkidle2', timeout: 25000 });
        await page.waitForSelector('.fv-prose table', { timeout: 12000 });
        await settle(page);
        await page.evaluate(() => {
          const t = document.querySelector('.fv-prose table');
          t?.scrollIntoView({ block: 'center' });
        });
        await new Promise((r) => setTimeout(r, 180));
        const m = await measure(page);
        const name = `${PREFIX}-${width}-${slug(filename)}.png`;
        await page.screenshot({ path: join(OUT, name) });
        shots.push(name);
        metrics.push({ prefix: PREFIX, viewport: `${width}x${height}`, doc: filename, shot: name, ...m });
        // Wide tables also get a scrolled-right state at phone widths so the
        // evidence shows the far columns and the fade on the left edge.
        if (m.wrapper?.canScroll && width < 760) {
          await page.evaluate(() => {
            const w = document.querySelector('.fv-prose .md-table-scroll');
            if (w) w.scrollLeft = w.scrollWidth;
          });
          await new Promise((r) => setTimeout(r, 180));
          const scrolledName = `${PREFIX}-${width}-${slug(filename)}-scrolled.png`;
          await page.screenshot({ path: join(OUT, scrolledName) });
          shots.push(scrolledName);
        }
      }
    } finally {
      await page.close();
    }
  }

  writeFileSync(join(OUT, `metrics-${PREFIX}.json`), JSON.stringify(metrics, null, 2));
  console.log(JSON.stringify({ prefix: PREFIX, shots: shots.length, out: OUT, metrics: metrics.map((m) => ({
    vp: m.viewport, doc: m.doc, overflow: m.docOverflow, wraps: `${m.scrollWraps}/${m.tables}`,
    canScroll: m.wrapper?.canScroll ?? null, headerOk: m.headerWrapOk, fontSize: m.cellFontSize, maxCell: m.maxCellWidth,
  })) }, null, 2));
} finally {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
}
