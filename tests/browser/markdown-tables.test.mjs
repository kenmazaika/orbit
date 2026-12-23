// K11 — responsive Markdown tables (PROMPT §7, §18 H; DESIGN D5).
//
// Drives the built bundle + the real /api/v1 object handler in headless
// Chromium against a synthetic workspace seeded with the K11 table fixtures
// (simple two-column, wide comparison, dense research, long URLs, long
// identifiers + inline code, a sprint-deliverable index, and a hostile table
// full of script/link injection attempts). What is asserted is what a reader
// actually gets:
//
//   * every rendered <table> sits in one focusable scroll region
//     (.md-table-scroll, role=region, tabindex=0) — inside the Files viewer,
//     Artifact detail, a Work thread message and a Feed note, because all four
//     render through the shared Markdown component;
//   * a simple table fits the phone with no sideways scroll, while wide and
//     dense tables scroll inside their own region;
//   * column headers keep their words intact and cell type is not shrunk;
//   * long URLs wrap inside their cell and long identifiers / inline code stay
//     on one line, with no cell content spilling into its neighbour;
//   * the document never scrolls sideways at 390, 375 or 1280;
//   * sanitization inside table cells is untouched (<script>, <iframe>,
//     onerror=, javascript: links are all gone).
//
//   node --test tests/browser/markdown-tables.test.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeDb, seedLegacy, makeBlobStore } from '../objects/d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, claimAction,
} from '../../worker/objects/service.ts';
import { getWork, applyAgentResult } from '../../worker/objects/work.ts';
import { createFolder, createTextFile } from '../../worker/objects/files.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');
const reactDir = path.join(ROOT, 'react');
const FIX = JSON.parse(readFileSync(path.join(ROOT, 'tests/objects/fixtures/k11-table-fixtures.json'), 'utf8'));

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const hasVite = existsSync(path.join(reactDir, 'node_modules/vite'));
const skip = CHROME ? (hasPuppeteer ? (hasVite ? false : 'orbit/react/node_modules missing') : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const outName = `dist-test-k11-tables-${process.pid}`;
const dist = path.join(reactDir, outName);
let built = false;
function ensureBuild() {
  if (built) return;
  execFileSync('npm', ['--prefix', reactDir, 'run', 'build', '--', '--outDir', outName], { stdio: 'pipe' });
  if (!existsSync(path.join(dist, 'index.html'))) throw new Error('react build produced no index.html');
  built = true;
  process.once('exit', () => { try { rmSync(dist, { recursive: true, force: true }); } catch {} });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json',
};

let browser;
let server;
let base;
let seeded;
let db;
let principal;

const WIDE_TABLE = FIX.documents['wide-comparison.md'];

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + pathname, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  assert.ok(res.ok, `${method} ${pathname} -> ${res.status} ${text.slice(0, 200)}`);
  return json;
}

before(async () => {
  if (skip) return;
  ensureBuild();
  db = makeDb();
  seedLegacy(db);
  await ensureWorkspace(db);
  principal = userPrincipal('ws_files');
  const env = {
    ORBIT_OBJECTS_DB: db,
    ORBIT_FILES_BLOB_STORE: makeBlobStore(),
    ORBIT_STORAGE_ARTIFACTS: 'objects',
  };
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, base);
      if (url.pathname.startsWith('/api/v1')) {
        const chunks = []; for await (const c of req) chunks.push(c);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const request = new Request(url, { method: req.method, headers: req.headers, ...(body ? { body, duplex: 'half' } : {}) });
        const response = await handleObjectsApi(request, env, url, { authed: true, principal });
        if (!response) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
        const headers = {}; response.headers.forEach((v, k) => { headers[k] = v; });
        res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      let file = path.join(dist, decodeURIComponent(url.pathname));
      if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(dist, 'index.html');
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(readFileSync(file));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' }); res.end(String(error.stack || error.message));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  // ── Files: the K11 fixture documents ──────────────────────────────────────
  const must = (r, what) => { if (!r || r.error) throw new Error(`seed ${what} failed: ${JSON.stringify(r)}`); return r; };
  const folder = must(await createFolder(db, principal, { name: 'Tables' }), 'folder').folder;
  const files = {};
  for (const [filename, content] of Object.entries(FIX.documents)) {
    files[filename] = must(await createTextFile(db, principal, { folderId: folder.id, filename, content }), filename).file;
  }

  // ── Artifact detail: a wide table in an artifact revision ─────────────────
  const artifact = await createObject(db, principal, {
    kind: 'orbit.artifact', title: 'K11 table artifact', externalId: 'k11-tables',
    data: { canonical_path: 'drafts/k11-tables.md' },
  });
  await createRevision(db, principal, artifact.id, {
    content: `# K11 table artifact\n\n${WIDE_TABLE.replace(/^# .*\n\n/, '')}\n\nThe paragraph after the table stays in the reading column.\n`,
    source: 'seed',
  });

  // ── Feed note: a wide table in a published note ───────────────────────────
  const dispatch = await api('/dispatches', {
    method: 'POST',
    body: {
      slug: 'k11-table-note', title: 'K11 table note',
      summary: 'A published note whose body carries a wide comparison table.',
      content: WIDE_TABLE, tags: ['tables'],
    },
  });
  await api('/dispatches/k11-table-note/publish', {
    method: 'POST', body: { published_at: new Date(Date.now() - 3600_000).toISOString() },
  });

  // ── Work thread: an agent message whose Markdown has a wide table ─────────
  const made = await api('/work', {
    method: 'POST', body: { message: 'Compare the distribution channels in a table.', title: 'Channel comparison' },
  });
  const workId = made?.work?.id;
  const beforeWork = await getWork(db, principal, workId);
  const actionId = beforeWork?.activeAction?.id;
  assert.ok(actionId, 'work seed created an active action');
  const claim = await claimAction(db, principal, actionId, 'k11-test');
  await applyAgentResult(db, principal, workId, {
    actionId, token: claim.token,
    reply: `Here is the comparison, with the caveats that matter:\n\n${WIDE_TABLE.replace(/^# .*\n\n/, '')}\n\nTell me which two you want to try first.`,
    state: 'awaiting_direction',
  });

  seeded = {
    files,
    artifactId: 'k11-tables',
    workId,
    noteSlug: dispatch?.dispatch?.slug || 'k11-table-note',
    folderId: folder.id,
  };

  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  await new Promise((resolve) => server?.close(resolve));
});

async function newPage(width, height) {
  const mobile = width < 760;
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (mobile) {
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  }
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 160));
}

async function openDoc(page, id) {
  await page.goto(`${base}/files/${id}/view`, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.fv-prose table', { timeout: 12000 });
  await settle(page);
}

// Measure every table rendered in the markdown scope on the current page.
function inspect(page, scope) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return { missing: sel };
    const tables = [...root.querySelectorAll('table')];
    const info = tables.map((table) => {
      const wrap = table.closest('.md-table-scroll');
      const headers = [...table.querySelectorAll('th')];
      const cells = [...table.querySelectorAll('th, td')];
      const widestHeaderWord = Math.max(0, ...headers.map((h) => {
        const r = document.createRange();
        let max = 0;
        for (const node of h.childNodes) {
          if (node.nodeType !== 3) continue;
          const text = node.textContent || '';
          for (const word of text.split(/\s+/).filter(Boolean)) {
            const i = text.indexOf(word);
            r.setStart(node, i); r.setEnd(node, i + word.length);
            max = Math.max(max, r.getBoundingClientRect().width);
          }
        }
        return max;
      }));
      const narrowestHeader = headers.length ? Math.min(...headers.map((h) => h.getBoundingClientRect().width)) : Infinity;
      const codes = [...table.querySelectorAll('code')];
      return {
        wrapped: Boolean(wrap),
        role: wrap?.getAttribute('role') || null,
        tabindex: wrap?.getAttribute('tabindex') || null,
        label: wrap?.getAttribute('aria-label') || null,
        canScroll: wrap ? wrap.scrollWidth > wrap.clientWidth + 1 : false,
        display: getComputedStyle(table).display,
        fontSize: parseFloat(getComputedStyle(cells[0] || table).fontSize),
        columns: headers.length,
        headerWrapOk: widestHeaderWord <= narrowestHeader + 1,
        spill: cells.filter((c) => c.scrollWidth > c.clientWidth + 1).length,
        codeLines: codes.map((c) => c.getClientRects().length),
      };
    });
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      tables: info,
    };
  }, scope);
}

const VIEWPORTS = [[390, 844], [375, 667], [1280, 800]];
const VIEW_SCOPE = '.fv-prose';

test('every Files-viewer table renders once inside a focusable scroll region; simple tables fit the phone', { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const page = await newPage(width, height);
    try {
      await openDoc(page, seeded.files['simple-2col.md'].id);
      const m = await inspect(page, VIEW_SCOPE);
      assert.equal(m.tables.length, 1);
      const t = m.tables[0];
      assert.equal(t.wrapped, true, `simple 2-col at ${width}: table is wrapped`);
      assert.equal(t.role, 'region');
      assert.equal(t.tabindex, '0', 'the scroll region is keyboard-focusable');
      assert.equal(t.label, 'Scrollable table');
      assert.equal(t.display, 'table', 'the table is not display:block');
      assert.equal(t.canScroll, false, `simple 2-col at ${width} fits without scrolling`);
      assert.equal(t.headerWrapOk, true, 'two-column headers are not broken mid-word');
      assert.ok(t.fontSize >= 14, `cell type is not shrunk to fit (${t.fontSize}px)`);
      assert.ok(m.docScrollWidth <= m.innerWidth, `document does not scroll sideways at ${width}`);
    } finally { await page.close(); }
  }
});

test('wide comparison and dense research tables scroll in their own region with intact columns and no page overflow', { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const page = await newPage(width, height);
    try {
      for (const doc of ['wide-comparison.md', 'dense-research.md']) {
        await openDoc(page, seeded.files[doc].id);
        const m = await inspect(page, VIEW_SCOPE);
        const t = m.tables[0];
        const where = `${doc} at ${width}`;
        assert.equal(t.wrapped, true, `${where}: wrapped`);
        assert.equal(t.headerWrapOk, true, `${where}: every header word fits its column`);
        assert.ok(t.columns >= 5, `${where}: all ${t.columns} columns are present (none dropped)`);
        assert.equal(t.spill, 0, `${where}: no cell paints over its neighbour`);
        assert.ok(t.fontSize >= 14, `${where}: cell type is not shrunk (${t.fontSize}px)`);
        assert.ok(m.docScrollWidth <= m.innerWidth, `${where}: document stays in the viewport (${m.docScrollWidth} > ${m.innerWidth})`);
        if (width < 760) {
          assert.equal(t.canScroll, true, `${where}: scrolls inside its region on a phone`);
        } else {
          // On the desktop reading column the dense table can fit (the 7-column
          // comparison cannot); either way it must keep content-sized columns.
          assert.equal(t.canScroll, doc === 'wide-comparison.md', `${where}: desktop scroll only when the columns cannot fit`);
        }
      }
    } finally { await page.close(); }
  }
});

test('a table that overflows shows a scroll hint; a table that fits shows none (K18-D3)', { skip }, async () => {
  const page = await newPage(390, 844);
  try {
    await openDoc(page, seeded.files['wide-comparison.md'].id);
    const hint = await page.evaluate(() => {
      const wrap = document.querySelector('.fv-prose .md-table-wrap');
      const pill = wrap?.querySelector('.md-table-hint');
      const scroller = wrap?.querySelector('.md-table-scroll');
      const cs = pill ? getComputedStyle(pill) : null;
      return {
        hasWrap: Boolean(wrap),
        classes: wrap ? wrap.className : '',
        hintText: pill?.textContent.trim() || null,
        display: cs?.display || null,
        canScroll: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false,
      };
    });
    assert.equal(hint.hasWrap, true, 'the table sits in a .md-table-wrap');
    assert.equal(hint.canScroll, true, 'the wide table overflows at 390px');
    assert.match(hint.classes, /is-scrollable/);
    assert.notEqual(hint.display, 'none', 'the hint is shown while more table is to the right');
    assert.match(hint.hintText || '', /Scroll/i);

    // After scrolling to the right edge the hint goes away.
    const atEnd = await page.evaluate(async () => {
      const wrap = document.querySelector('.fv-prose .md-table-wrap');
      const scroller = wrap.querySelector('.md-table-scroll');
      scroller.scrollLeft = scroller.scrollWidth;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { classes: wrap.className, display: getComputedStyle(wrap.querySelector('.md-table-hint')).display };
    });
    assert.match(atEnd.classes, /at-end/);
    assert.equal(atEnd.display, 'none', 'the hint disappears once the reader reaches the end');

    // A table that fits gets no hint at all.
    await openDoc(page, seeded.files['simple-2col.md'].id);
    const fits = await page.evaluate(() => {
      const wrap = document.querySelector('.fv-prose .md-table-wrap');
      return { classes: wrap.className, display: getComputedStyle(wrap.querySelector('.md-table-hint')).display };
    });
    assert.doesNotMatch(fits.classes, /is-scrollable/);
    assert.equal(fits.display, 'none', 'a table that fits shows no scroll hint');
  } finally { await page.close(); }
});

test('long URLs wrap inside their cell and long identifiers / inline code stay whole', { skip }, async () => {
  const page = await newPage(390, 844);
  try {
    await openDoc(page, seeded.files['long-urls.md'].id);
    const urls = await inspect(page, VIEW_SCOPE);
    assert.equal(urls.tables[0].wrapped, true);
    assert.equal(urls.tables[0].spill, 0, 'a long URL wraps inside its cell instead of spilling');
    assert.ok(urls.docScrollWidth <= urls.innerWidth, 'long URLs do not widen the page');
    // Long URLs in cells wrap to more than one line, and stay inside the cell.
    const urlLines = await page.evaluate(() => [...document.querySelectorAll('.fv-prose td a, .fv-prose td')]
      .filter((el) => (el.textContent || '').includes('https://example.invalid/reports'))
      .map((el) => el.getBoundingClientRect().height));
    assert.ok(urlLines.some((h) => h > 30), 'the long URL wraps onto more than one line');

    await openDoc(page, seeded.files['long-identifiers.md'].id);
    const ids = await inspect(page, VIEW_SCOPE);
    const t = ids.tables[0];
    assert.equal(t.wrapped, true);
    assert.equal(t.spill, 0, 'no identifier spills past its cell');
    assert.ok(t.codeLines.length >= 4, 'inline code cells are present');
    assert.ok(t.codeLines.every((n) => n === 1), `identifiers and inline code stay on one line (line counts: ${t.codeLines.join(',')})`);
    assert.ok(ids.docScrollWidth <= ids.innerWidth, 'long identifiers widen the table, not the page');
  } finally { await page.close(); }
});

test('a real deliverable-style document keeps its prose in the viewport and scrolls only the tables that need it', { skip }, async () => {
  const page = await newPage(390, 844);
  try {
    await openDoc(page, seeded.files['sprint-deliverable.md'].id);
    const m = await inspect(page, VIEW_SCOPE);
    assert.equal(m.tables.length, 3);
    for (const t of m.tables) assert.equal(t.wrapped, true, 'each table has its own scroll region');
    assert.ok(m.docScrollWidth <= m.innerWidth, 'the document body stays within 390px');
    assert.ok(m.tables[0].fontSize >= 14, 'tables keep readable type');
  } finally { await page.close(); }
});

test('the shared renderer wraps tables on Artifact detail, Work messages and Feed notes', { skip }, async () => {
  const page = await newPage(390, 844);
  try {
    // Artifact detail (read mode)
    await page.goto(`${base}/artifacts/${seeded.artifactId}`, { waitUntil: 'networkidle2', timeout: 25000 });
    await page.waitForSelector('.artifact-page table', { timeout: 15000 });
    await settle(page);
    const art = await inspect(page, '.artifact-page');
    assert.equal(art.tables.length >= 1, true, 'artifact renders the table');
    assert.equal(art.tables[0].wrapped, true, 'artifact table is wrapped');
    assert.equal(art.tables[0].role, 'region');
    assert.equal(art.tables[0].canScroll, true, 'artifact wide table scrolls in its region');
    assert.equal(art.tables[0].spill, 0);
    assert.ok(art.docScrollWidth <= art.innerWidth, 'artifact page does not scroll sideways');

    // Work thread message (agent bubble)
    await page.goto(`${base}/work/${seeded.workId}`, { waitUntil: 'networkidle2', timeout: 25000 });
    await page.waitForSelector('.bubble table', { timeout: 15000 });
    await settle(page);
    const work = await inspect(page, '.work-scroll');
    assert.equal(work.tables.length >= 1, true, 'work message renders the table');
    assert.equal(work.tables[0].wrapped, true, 'work bubble table is wrapped');
    assert.equal(work.tables[0].role, 'region');
    assert.equal(work.tables[0].display, 'table');
    assert.equal(work.tables[0].spill, 0, 'no bubble cell spills');
    assert.ok(work.docScrollWidth <= work.innerWidth, 'work thread does not scroll sideways');

    // Feed note
    await page.goto(`${base}/notes/${seeded.noteSlug}`, { waitUntil: 'networkidle2', timeout: 25000 });
    await page.waitForSelector('.fd-body table', { timeout: 15000 });
    await settle(page);
    const note = await inspect(page, '.fd-body');
    assert.equal(note.tables.length >= 1, true, 'feed note renders the table');
    assert.equal(note.tables[0].wrapped, true, 'feed note table is wrapped');
    assert.equal(note.tables[0].canScroll, true, 'feed note wide table scrolls in its region');
    assert.ok(note.docScrollWidth <= note.innerWidth, 'feed note does not scroll sideways');
  } finally { await page.close(); }
});

test('table cells are still sanitized: scripts, iframes, onerror handlers and javascript: links are gone', { skip }, async () => {
  const page = await newPage(390, 844);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await openDoc(page, seeded.files['hostile-cells.md'].id);
    const res = await page.evaluate(() => {
      const root = document.querySelector('.fv-prose');
      const html = root.innerHTML;
      const bad = [...root.querySelectorAll('script, iframe, object, embed')].length;
      const handlers = [...root.querySelectorAll('*')].filter((el) => [...el.attributes].some((a) => /^on/i.test(a.name))).length;
      const jsLinks = [...root.querySelectorAll('a')].filter((a) => /^\s*javascript:/i.test(a.getAttribute('href') || '')).length;
      const safeText = root.textContent.includes('ordinary cell text');
      const wrapped = Boolean(root.querySelector('.md-table-scroll table'));
      return { bad, handlers, jsLinks, safeText, wrapped, pwned: Boolean(window.__k11_pwned), html };
    });
    assert.equal(res.bad, 0, 'no script/iframe/object/embed survived');
    assert.equal(res.handlers, 0, 'no inline event handler survived');
    assert.equal(res.jsLinks, 0, 'no javascript: link survived');
    assert.equal(res.pwned, false, 'nothing executed');
    assert.equal(res.wrapped, true, 'the sanitized table is still wrapped in its scroll region');
    assert.equal(res.safeText, true, 'ordinary cell text is preserved');
    assert.ok(!res.html.includes('__k11_pwned'), 'the injected payload text was stripped with its element');
    assert.deepEqual(errors, [], 'no page errors from the hostile table');
  } finally { await page.close(); }
});
