// Mobile-first acceptance — the defects found by the surface x viewport matrix,
// locked so they cannot come back.
//
// The matrix (scripts/mobile-matrix.mjs, Chromium + WebKit) reviewed every
// surface at 320/375/390/430/768/1440. This suite is the permanent regression
// guard for the defects that review fixed, driven in headless Chromium against
// the built bundle and the real /api/v1 object handler with the synthetic
// workspace from scripts/matrix-stack.mjs:
//
//   * no horizontal scrolling at 320 or 390 on any signed-in surface;
//   * the persistent bottom nav is fixed to the bottom, in Feed/Inbox/
//     Artifacts/Work order, and no interactive content sits under it at the
//     bottom of the page;
//   * focused form controls are >=16px, so iOS Safari does not zoom the page
//     when the composer, the feedback note or the workflow picker is tapped;
//   * primary header/tab/disclosure/action targets are >=44px;
//   * serif headings resolve to the loaded Literata Variable face instead of
//     silently falling back to Georgia on mobile;
//   * the expanded feedback control stays in flow below the queue actions and
//     above the dock, and the artifact composer is reachable without sideways
//     scrolling.
//
//   node --test tests/browser/mobile-acceptance.test.mjs
//
// No physical device is used; this is a desktop browser with mobile emulation.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const ROOT_SURFACES = ['/', '/inbox', '/work', '/workflows'];
const ALL_SURFACES = [...ROOT_SURFACES, '/workflows/wfdef_personal-strategist', '/workflows/setup/wfdef_curiosity-loop'];

let browser;
let server;
let base;

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

before(async () => {
  if (skip) return;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/matrix-stack.mjs', '--port', String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[matrix] ${d}`));
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/__matrix`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  const health = await fetch(`${base}/__matrix`);
  assert.equal(health.ok, true, 'matrix fixture did not start');
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function mobilePage(width = 390, height = 844) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: width < 760, hasTouch: width < 760 });
  await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

async function open(page, path) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  await settle(page);
}

test('no horizontal scrolling at 320 or 390 on any signed-in surface', { skip }, async () => {
  const expected = {
    '/': 0, '/inbox': 0, '/work': 0, '/workflows': 0,
    '/workflows/wfdef_personal-strategist': 0, '/workflows/setup/wfdef_curiosity-loop': 0,
    '/artifacts/obsidian-value': 0,
  };
  for (const width of [320, 390]) {
    const page = await mobilePage(width);
    for (const path of Object.keys(expected)) {
      await open(page, path);
      const overflow = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const se = document.scrollingElement || document.documentElement;
        return Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
      });
      assert.ok(overflow <= 2, `${path} at ${width}px scrolls sideways by ${overflow}px`);
    }
    await page.close();
  }
});

test('bottom nav is fixed, ordered Feed/Inbox/Artifacts/Work, with nothing under it', { skip }, async () => {
  for (const width of [320, 390]) {
    const page = await mobilePage(width);
    for (const path of ALL_SURFACES) {
      await open(page, path);
      const dock = await page.evaluate(() => {
        const wanted = ['/', '/inbox', '/artifacts', '/work'];
        for (const el of document.querySelectorAll('nav,[class*="dock"]')) {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          if (r.width < 1 || r.height < 1 || s.display === 'none' || s.visibility === 'hidden') continue;
          if (s.position !== 'fixed' || r.top < window.innerHeight * 0.5) continue;
          const hrefs = [...el.querySelectorAll('a[href]')].map((a) => new URL(a.href).pathname);
          const hits = wanted.filter((w) => hrefs.includes(w));
          if (hits.length >= 3) return { top: r.top, bottom: r.bottom, height: r.height, innerHeight: window.innerHeight, links: hrefs.filter((h) => wanted.includes(h)) };
        }
        return null;
      });
      assert.ok(dock, `${path} at ${width}px: no fixed bottom navigation`);
      assert.deepEqual(dock.links, ['/', '/inbox', '/artifacts', '/work'], `${path} at ${width}px: dock order drifted`);
      assert.ok(Math.abs(dock.bottom - dock.innerHeight) <= 2, `${path} at ${width}px: dock bottom ${dock.bottom} is not at the viewport bottom ${dock.innerHeight}`);

      // At the bottom of the page, no visible control may sit under the fixed bar.
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await new Promise((r) => setTimeout(r, 200));
      const hidden = await page.evaluate(() => {
        const bars = [...document.querySelectorAll('nav,[class*="dock"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          return getComputedStyle(el).position === 'fixed' && r.top > window.innerHeight * 0.5 && r.height > 20;
        });
        const bar = bars[0];
        if (!bar) return [];
        const br = bar.getBoundingClientRect();
        const out = [];
        for (const el of document.querySelectorAll('a[href],button,[role="button"],summary')) {
          if (bar.contains(el) || el.offsetParent === null) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom > br.top + 2 && r.top < br.bottom && r.bottom <= window.innerHeight + 2) {
            out.push((el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 40));
          }
        }
        return out;
      });
      assert.deepEqual(hidden, [], `${path} at ${width}px: controls hidden behind the bottom nav: ${hidden.join(' | ')}`);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    await page.close();
  }
});

test('focused form controls are at least 16px on a phone', { skip }, async () => {
  const page = await mobilePage(390);
  const fontSize = (sel) => page.$eval(sel, (el) => parseFloat(getComputedStyle(el).fontSize));

  // Feedback note behind Add detail on an Inbox item.
  await open(page, '/inbox');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find((b) => /add detail|add a reason/i.test(b.innerText || ''));
    el?.click();
  });
  await settle(page);
  assert.ok(await fontSize('.fb-note') >= 16, 'feedback note is under 16px (iOS focus zoom)');

  // Work composer.
  await open(page, '/work');
  assert.ok(await fontSize('.work-new textarea') >= 16, 'work composer textarea is under 16px (iOS focus zoom)');

  // Artifact chat workflow picker.
  await open(page, '/artifacts/obsidian-value');
  const worst = await page.evaluate(() => Math.min(...[...document.querySelectorAll('select,textarea,input:not([type=checkbox]):not([type=radio])')]
    .filter((el) => el.offsetParent !== null)
    .map((el) => parseFloat(getComputedStyle(el).fontSize))));
  assert.ok(worst >= 16, `smallest artifact form control is ${worst}px (iOS focus zoom)`);
  await page.close();
});

test('primary header, tab, disclosure and action targets are at least 44px', { skip }, async () => {
  const page = await mobilePage(390);
  const height = (sel, index = 0) => page.evaluate(([s, i]) => {
    const el = document.querySelectorAll(s)[i];
    return el ? Math.round(el.getBoundingClientRect().height) : null;
  }, [sel, index]);

  await open(page, '/');
  assert.ok(await height('.brand') >= 44, 'brand link target is under 44px');
  assert.ok(await height('.navmenu-btn') >= 44, 'header menu target is under 44px');

  await open(page, '/inbox');
  assert.ok(await height('.ib-view-btn') >= 44, 'Inbox/Evaluation tab target is under 44px');
  assert.ok(await height('.ib-dtoggle') >= 44, 'Details disclosure target is under 44px');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find((b) => /add detail|add a reason/i.test(b.innerText || ''));
    el?.click();
  });
  await settle(page);
  assert.ok(await height('.fb-save') >= 44, 'feedback Save target is under 44px');

  await open(page, '/workflows');
  assert.ok(await height('.wf-mine-manage') >= 44, 'workflow Manage target is under 44px');
  await page.close();
});

test('serif headings use the loaded Literata Variable face, not a Georgia fallback', { skip }, async () => {
  const page = await mobilePage(390);
  const family = (sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    return el ? getComputedStyle(el).fontFamily.split(',')[0].replace(/["']/g, '').trim() : null;
  }, sel);
  for (const [path, sel] of [
    ['/', 'h1'],
    ['/inbox', 'h1'],
    ['/work', 'main h1'],
    ['/workflows', 'h1'],
    ['/artifacts', 'h1'],
  ]) {
    await open(page, path);
    const first = (await family(sel)) || '';
    assert.equal(first, 'Literata Variable', `${path} ${sel} resolves to "${first}", not the loaded serif`);
  }
  await page.close();
});

test('expanded feedback stays below the queue actions and above the dock', { skip }, async () => {
  const page = await mobilePage(390);
  await open(page, '/inbox');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find((b) => /add detail|add a reason/i.test(b.innerText || ''));
    el?.click();
  });
  await settle(page);
  const geometry = await page.evaluate(() => {
    const firstArticle = document.querySelector('article');
    const actions = [...firstArticle.querySelectorAll('button')].find((b) => /move to work/i.test(b.innerText || ''));
    const note = firstArticle.querySelector('.fb-note');
    const dock = [...document.querySelectorAll('nav')].find((n) => {
      const r = n.getBoundingClientRect();
      return getComputedStyle(n).position === 'fixed' && r.top > window.innerHeight * 0.5;
    });
    const r = (el) => el.getBoundingClientRect();
    return {
      actionsBottom: Math.round(r(actions).bottom),
      noteTop: Math.round(r(note).top),
      noteBottom: Math.round(r(note).bottom),
      dockTop: Math.round(r(dock).top),
    };
  });
  assert.ok(geometry.noteTop >= geometry.actionsBottom - 1, 'feedback note jumped above the queue actions');
  assert.ok(geometry.noteBottom <= geometry.dockTop + 2, 'feedback note is under the bottom nav');
  await page.close();
});

test('artifact chat composer is reachable and the thread does not scroll sideways', { skip }, async () => {
  const page = await mobilePage(390);
  await open(page, '/artifacts/obsidian-value');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button,[role="button"],[aria-label]')]
      .find((n) => /chat|conversation|talk to|ask/i.test(`${n.getAttribute('aria-label') || ''} ${n.innerText || ''}`));
    el?.click();
  });
  await settle(page);
  const state = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const se = document.scrollingElement || document.documentElement;
    const input = document.querySelector('.convo textarea, .composer textarea, .inputrow textarea');
    const r = input?.getBoundingClientRect();
    return {
      overflow: Math.max(se.scrollWidth, document.body.scrollWidth) - vw,
      inputVisible: Boolean(input && r && r.width > 0 && r.height > 0),
      inputBottom: r ? Math.round(r.bottom) : null,
      innerHeight: window.innerHeight,
    };
  });
  assert.ok(state.overflow <= 2, `artifact chat scrolls sideways by ${state.overflow}px`);
  assert.ok(state.inputVisible, 'artifact chat composer input is not visible');
  assert.ok(state.inputBottom <= state.innerHeight, 'artifact chat composer is below the viewport');
  await page.close();
});
