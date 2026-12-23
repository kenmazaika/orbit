// K07 — Inbox→Work handoff card and mobile Work layout (DESIGN D1 §1.2–1.4).
//
// Real built React bundle (vite build of react/) served with sanitized fixtures:
// the origin card replaces the old centred "Started from: [uuid]" note, the full
// original Inbox item is one disclosure away, legacy sessions still render a
// left-aligned expandable note, the phone header is one row, the ⋯ menu is a
// bottom sheet holding the session actions and navigation, the composer hides
// the Dock on focus, and scroll-to-latest only appears once the reader is more
// than a viewport from the bottom.
//
//   npm --prefix react run build   (not required: built into a temp dir here)
//   node --test tests/browser/work-handoff-layout.test.mjs
//
// No live account, no network, no product records: API answers come from the
// fixture below. Screenshots (if wanted) go to K07_SHOTS_DIR.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REACT = path.join(ROOT, 'react');
const OUT_NAME = `dist-test-k07-${process.pid}`;
const DIST = path.join(REACT, OUT_NAME);
const CHROME_CANDIDATES = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasVite = existsSync(path.join(REACT, 'node_modules/.bin/vite'));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasVite ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'react/node_modules is not installed') : 'no Chrome/Chromium binary found';

const now = '2026-12-21T23:28:01.282Z';
const INBOX_ID = '33333333-3333-4333-8333-333333333333';
const TITLE = 'Batch 1 — internal plumbing: approve 9 low-risk fixes?';
const BODY = '**Approve 9 low-risk internal fixes** — measurement settings, email plumbing, internal links and copy. Nothing is applied yet, and none of it is external outreach.\n\n- **1 · Analytics** — 3 settings: conversion key events, own-domain list, internal-traffic filter.';

// A session moved from Inbox after K07: genesis.origin is the human-facing card;
// genesis.snapshot remains the model-facing document (and must never be shown).
const ORIGIN = {
  inbox_ref: INBOX_ID,
  inbox_url: `https://orbit.example.invalid/inbox?item=${INBOX_ID}`,
  title: TITLE,
  summary: 'Approve 9 low-risk internal fixes — measurement settings, email plumbing.',
  explanation: 'Approve 9 low-risk internal fixes — measurement settings, email plumbing, internal links and copy. Nothing is applied yet, and none of it is external outreach.',
  expected: "Reply Approve all, or name the numbers to skip (e.g. 'approve 1-7 and 9, skip 8'). Nothing has been applied.",
  state: 'pending',
  kind: 'approval-batch',
  mode: 'guided',
  unsaved_changes: false,
  body: BODY,
  details: { kind: 'approval-batch', goal: 'Approve 9 low-risk internal fixes.', why: 'Internal only; nothing external.', next_steps: ['Apply the approved fixes', 'Verify the site'] },
  items: [],
  items_count: 9,
  refs: [
    { kind: 'file', id: 'file_0000000000000021', label: 'Read the approval packet', title: 'Batch 1 - Internal Plumbing.md', state: 'ok', primary: true },
    { kind: 'file', id: 'file_0000000000000022', label: 'Item list (JSON)', title: 'batch1-items.json', state: 'ok' },
    { kind: 'folder', id: 'fld_0000000000000029', label: 'Open Packages folder', title: 'Packages', state: 'ok' },
  ],
};
const PLAN = {
  id: 'plan_1', revision: 1, goal: 'Apply the approved Batch 1 internal fixes.', status: 'proposed',
  steps: [{ id: 's1', title: 'Apply items 1–7 and 9' }, { id: 's2', title: 'Verify the site' }],
  skill: null, deliverTo: null,
};
function workState(id, genesis, over = {}) {
  return {
    work: { id, title: TITLE, goal: 'Approve 9 low-risk internal fixes.', state: 'awaiting_direction', attention: true, mode: 'guided', workflow: null, deliverTo: null, genesis, planId: PLAN.id, results: [], result: null, createdAt: now, updatedAt: now, lastActivity: now },
    messages: [
      { id: 'm1', role: 'system', kind: 'genesis', createdAt: now, text: `Started from: [${INBOX_ID}] ${TITLE}\n\n**Approve 9 low-risk internal fixes** — measurement settings.` },
      { id: 'm2', role: 'user', kind: 'feedback', createdAt: now, text: 'Skip 8' },
      { id: 'm3', role: 'agent', kind: 'plan', createdAt: now, text: 'Recommendation: approve 1 and 3–9; hold 2 pending one fresh test send.' },
    ],
    plans: [PLAN], currentPlan: PLAN, interactions: [], brief: null, briefRevision: 0, activeAction: null, lastAction: { id: 'a1', status: 'completed' },
    ...over,
  };
}
const ORIGIN_GENESIS = { type: 'inbox', ref: INBOX_ID, title: TITLE, url: ORIGIN.inbox_url, snapshot: '# Inbox → Work\n\n## Working agreement\nModel-facing only.', summary: ORIGIN.summary, captured_at: now, origin: ORIGIN };
const LEGACY_GENESIS = { type: 'inbox', ref: INBOX_ID, title: TITLE, url: 'https://orbit.example.invalid/inbox/', snapshot: '# Inbox → Work\n\n## Working agreement', captured_at: now };
const WORK_ORIGIN = workState('work_origin1', ORIGIN_GENESIS);
const WORK_LEGACY = workState('work_legacy1', LEGACY_GENESIS);
const WORK_LONG = workState('work_long1', ORIGIN_GENESIS, {
  messages: Array.from({ length: 30 }, (_, i) => ({ id: `mx${i}`, role: i % 2 ? 'agent' : 'user', kind: 'message', createdAt: now, text: `Message ${i}: ` + 'lorem ipsum dolor sit amet '.repeat(8) })),
});
const DRAFT = { canCreate: false, blocker: 'not_explore', state: 'awaiting_direction', eligible: [], skills: [], destinations: [], default: null, defaultDeliverTo: null, briefRevision: 0, draft: null, draftError: null };

function fixture(pathname) {
  if (pathname === '/api/v1/work') return { work: [WORK_ORIGIN.work, WORK_LEGACY.work, WORK_LONG.work] };
  const m = pathname.match(/^\/api\/v1\/work\/([^/]+)$/);
  if (m) return { work_origin1: WORK_ORIGIN, work_legacy1: WORK_LEGACY, work_long1: WORK_LONG }[m[1]] || {};
  if (/\/draft$/.test(pathname)) return DRAFT;
  if (pathname === '/api/v1/inbox') return { active: [], outbox: [] };
  if (pathname === '/api/v1/workflows') return { workflows: [] };
  if (pathname === '/api/v1/artifacts') return { artifacts: [] };
  if (pathname === '/api/v1/dispatches') return { dispatches: [] };
  return {};
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(fixture(url.pathname) ?? {}));
      return;
    }
    let file = path.join(DIST, decodeURIComponent(url.pathname));
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const MOBILE = { width: 390, height: 844, mobile: true };
const DESKTOP = { width: 1280, height: 800, mobile: false };
async function openAt(page, base, route, vp) {
  await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1, isMobile: vp.mobile, hasTouch: vp.mobile });
  await page.setUserAgent(vp.mobile
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36');
  await page.goto(base + route, { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.work-page', { timeout: 15000 });
  await new Promise((r) => setTimeout(r, 500));
}

test('K07 Work handoff card and mobile layout', { skip }, async (t) => {
  execFileSync('npm', ['--prefix', REACT, 'run', 'build', '--', '--outDir', OUT_NAME], { stdio: 'pipe', cwd: ROOT });
  assert.ok(existsSync(path.join(DIST, 'index.html')), 'react build produced no index.html');
  process.once('exit', () => { try { rmSync(DIST, { recursive: true, force: true }); } catch { /* best effort */ } });
  const { server, base } = await startServer();
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const page = await browser.newPage();
  const shots = process.env.K07_SHOTS_DIR;
  if (shots) mkdirSync(shots, { recursive: true });
  const snap = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };

  try {
    await t.test('the origin card replaces the centred genesis note and preserves full context', async () => {
      await openAt(page, base, '/work/work_origin1', MOBILE);
      await snap('work-origin-mobile-390');
      const a = await page.evaluate(() => {
        const t = document.querySelector('.work-page').innerText;
        return {
          card: !!document.querySelector('.origincard'),
          chatNotes: document.querySelectorAll('.chat-note').length,
          uuid: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(t),
          h1: [...document.querySelectorAll('.work-main h1')].map((e) => e.innerText),
          originHref: document.querySelector('.origin-line a')?.getAttribute('href'),
          originText: document.querySelector('.origin-line')?.innerText,
          primary: document.querySelector('.origin-primary')?.innerText,
          primaryHref: document.querySelector('.origin-primary')?.getAttribute('href'),
          supporting: document.querySelector('.origin-more summary')?.innerText,
          decide: document.querySelector('.origin-decide')?.innerText,
          explain: document.querySelector('.origin-explain')?.innerText,
          snapshotLeaked: t.includes('Model-facing only') || t.includes('Working agreement'),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          originalOpen: document.querySelector('.origin-original')?.open,
        };
      });
      assert.ok(a.card, 'origin card rendered');
      assert.equal(a.chatNotes, 0, 'no centred system note for the genesis message');
      assert.equal(a.uuid, false, 'no raw UUID in visible copy');
      assert.equal(a.h1.length, 1, 'title appears once in content');
      assert.equal(a.originHref, `/inbox?item=${encodeURIComponent(INBOX_ID)}`, 'Started from Inbox deep-links the item');
      assert.match(a.originText, /^Started from Inbox · /);
      assert.equal(a.primary, 'Open Read the approval packet →');
      assert.equal(a.primaryHref, '/files/file_0000000000000021/view');
      assert.equal(a.supporting, 'Supporting files (2)', 'secondary refs collapse behind one disclosure');
      assert.match(a.decide, /YOU'LL DECIDE/i);
      assert.match(a.explain, /Approve 9 low-risk internal fixes/);
      assert.equal(a.snapshotLeaked, false, 'the model-facing snapshot is never rendered');
      assert.equal(a.originalOpen, false, 'original Inbox item starts collapsed');
      assert.ok(a.overflow <= 1, `horizontal overflow of ${a.overflow}px`);
      await page.evaluate(() => { const d = document.querySelector('.origin-original'); d.open = true; });
      await new Promise((r) => setTimeout(r, 150));
      await snap('work-origin-mobile-390-expanded');
      const expanded = await page.evaluate(() => {
        const body = document.querySelector('.origin-body-text');
        return {
          body: body?.innerText || '',
          rawMarkdown: /\*\*/.test(body?.innerText || '') || /^- \*\*/m.test(body?.innerText || ''),
          strong: [...(body?.querySelectorAll('strong') || [])].map((e) => e.innerText),
          bullets: [...(body?.querySelectorAll('li') || [])].map((e) => e.innerText),
          left: body ? getComputedStyle(body).textAlign : null,
          nextSteps: [...document.querySelectorAll('.origin-original-body ol li')].map((e) => e.innerText),
        };
      });
      assert.match(expanded.body, /Approve 9 low-risk internal fixes/, 'full original body is revealed');
      assert.equal(expanded.rawMarkdown, false, 'the original body is rendered Markdown, not raw source');
      assert.ok(expanded.strong.some((s) => s.includes('Approve 9 low-risk internal fixes')), 'bold lead is rendered');
      assert.ok(expanded.bullets.length >= 1, 'the original list is rendered as list items');
      assert.notEqual(expanded.left, 'center', 'original body is left-aligned');
      assert.deepEqual(expanded.nextSteps, ['Apply the approved fixes', 'Verify the site']);
    });

    await t.test('a legacy session renders a left-aligned expandable note, not a centred block', async () => {
      await openAt(page, base, '/work/work_legacy1', MOBILE);
      await snap('work-legacy-mobile-390');
      const legacy = await page.evaluate(() => {
        const d = document.querySelector('.origin-legacy');
        return {
          present: !!d,
          summary: d?.querySelector('summary')?.innerText,
          align: d ? getComputedStyle(d).textAlign : null,
          centredNotes: [...document.querySelectorAll('.chat-note')].filter((n) => getComputedStyle(n).textAlign === 'center').length,
        };
      });
      assert.ok(legacy.present, 'legacy genesis renders a disclosure');
      assert.equal(legacy.summary, 'Original Inbox context');
      assert.equal(legacy.align, 'left');
      assert.equal(legacy.centredNotes, 0);
    });

    await t.test('the header is one row at 375/390/430 and desktop, with the title truncated', async () => {
      for (const vp of [{ width: 375, height: 812, mobile: true }, MOBILE, { width: 430, height: 844, mobile: true }, DESKTOP]) {
        await openAt(page, base, '/work/work_origin1', vp);
        const g = await page.evaluate(() => {
          const vis = (el) => el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
          const row = document.querySelector('.work-top-in').getBoundingClientRect();
          const kids = [...document.querySelector('.work-top-in').children].filter(vis);
          const maxChildH = Math.max(...kids.map((k) => k.getBoundingClientRect().height));
          const tr = document.querySelector('.work-head-title');
          const de = document.documentElement;
          return {
            rowH: Math.round(row.height), maxChildH: Math.round(maxChildH),
            fits: kids.every((k) => k.getBoundingClientRect().right <= row.right + 1),
            ellipsis: getComputedStyle(tr).textOverflow === 'ellipsis' && getComputedStyle(tr).whiteSpace === 'nowrap',
            stop: vis(document.querySelector('.work-stop')),
            closeInHeader: vis(document.querySelector('.work-close')),
            menu: vis(document.querySelector('.work-overflow-btn')),
            overflow: de.scrollWidth - de.clientWidth,
          };
        });
        assert.ok(g.rowH <= g.maxChildH + 12 && g.fits, `${vp.width}px header is not one row: ${JSON.stringify(g)}`);
        assert.ok(g.ellipsis, `${vp.width}px header title does not truncate`);
        assert.ok(g.stop && !g.closeInHeader && g.menu, `${vp.width}px header actions wrong: ${JSON.stringify(g)}`);
        assert.ok(g.overflow <= 1, `${vp.width}px horizontal overflow of ${g.overflow}px`);
        await snap(`work-origin-${vp.width}`);
      }
    });

    await t.test('the ⋯ menu is a bottom sheet on phones holding the actions and navigation', async () => {
      await openAt(page, base, '/work/work_origin1', MOBILE);
      await page.click('.work-overflow-btn');
      await new Promise((r) => setTimeout(r, 200));
      await snap('work-session-menu-mobile-390');
      const sheet = await page.evaluate(() => {
        const m = document.querySelector('.work-overflow-menu');
        const r = m?.getBoundingClientRect();
        return {
          isSheet: m?.classList.contains('is-sheet'),
          items: [...(m?.querySelectorAll('[role="menuitem"]') || [])].map((e) => e.innerText.trim()),
          fullWidth: r ? Math.round(r.width) === window.innerWidth : false,
          atBottom: r ? Math.round(r.bottom) === window.innerHeight : false,
          onTop: (() => { const el = document.elementFromPoint(195, window.innerHeight - 24); return !!el?.closest('.work-overflow-menu'); })(),
        };
      });
      assert.ok(sheet.isSheet && sheet.fullWidth && sheet.atBottom && sheet.onTop, `menu is not a bottom sheet: ${JSON.stringify(sheet)}`);
      for (const label of ['Copy ID', 'Open in Inbox', 'Close session', 'Workflows', 'Saved', 'Settings', 'Lock Orbit']) {
        assert.ok(sheet.items.includes(label), `menu is missing "${label}"`);
      }
      assert.equal(sheet.items.includes('Close session'), true);
    });

    await t.test('the composer hides the Dock on focus and restores it on blur', async () => {
      await openAt(page, base, '/work/work_origin1', MOBILE);
      const kb = await page.evaluate(() => {
        const ta = document.querySelector('.work-composer textarea');
        const dock = document.querySelector('.work-dock');
        ta.focus();
        const open = document.body.classList.contains('keyboard-open');
        const hidden = getComputedStyle(dock).display === 'none';
        const hint = ta.getAttribute('enterkeyhint');
        ta.blur();
        const closed = !document.body.classList.contains('keyboard-open');
        const shown = getComputedStyle(dock).display !== 'none';
        return { open, hidden, hint, closed, shown };
      });
      assert.equal(kb.open, true);
      assert.equal(kb.hidden, true, 'the dock stays visible while the keyboard is open');
      assert.equal(kb.hint, 'send');
      assert.equal(kb.closed, true);
      assert.equal(kb.shown, true);
    });

    await t.test('scroll-to-latest appears only once the reader is more than a viewport from the bottom', async () => {
      await openAt(page, base, '/work/work_long1', MOBILE);
      const s = await page.evaluate(async () => {
        const el = document.querySelector('.work-scroll');
        const wait = () => new Promise((r) => setTimeout(r, 200));
        el.scrollTop = el.scrollHeight; await wait();
        const atBottom = !!document.querySelector('.work-jump');
        el.scrollTop = el.scrollHeight - el.clientHeight * 0.5; el.dispatchEvent(new Event('scroll')); await wait();
        const nudge = !!document.querySelector('.work-jump');
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight * 2.2 - 40); el.dispatchEvent(new Event('scroll')); await wait();
        const btn = document.querySelector('.work-jump');
        const far = { shown: !!btn, label: btn?.getAttribute('aria-label') };
        btn?.click(); await wait();
        const after = !!document.querySelector('.work-jump');
        return { atBottom, nudge, far, after };
      });
      assert.equal(s.atBottom, false);
      assert.equal(s.nudge, false, 'control appeared on a small nudge');
      assert.equal(s.far.shown, true);
      assert.equal(s.far.label, 'Scroll to latest');
      assert.equal(s.after, false, 'control stayed after jumping to the bottom');
    });

    await t.test('exactly one primary nav is rendered on Work detail at phone and desktop widths', async () => {
      for (const vp of [MOBILE, DESKTOP]) {
        await openAt(page, base, '/work/work_origin1', vp);
        const navs = await page.evaluate(() => {
          const vis = (el) => el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
          return [...document.querySelectorAll('nav[aria-label="Orbit"]')].filter(vis).map((n) => n.className);
        });
        assert.equal(navs.length, 1, `${vp.width}px rendered ${JSON.stringify(navs)}`);
      }
    });
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
});
