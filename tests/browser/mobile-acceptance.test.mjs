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

// Card 21 — the artifact detail page renders its own dock (Feed / Inbox /
// Artifacts / Work). It is the phone's navigation, so from the app's 760px dock
// breakpoint it must be gone and the page must not reserve space under it.
// Captured at 1440x900 in the staging smoke: h 47, top 853, w 1440 — a phone
// bar stretched across a desktop page.
test('artifact detail shows its own dock only below the desktop breakpoint', { skip }, async () => {
  const geometry = (page) => page.evaluate(() => {
    const nav = document.querySelector('.artifact-page .nav');
    const rect = nav ? nav.getBoundingClientRect() : null;
    const style = nav ? getComputedStyle(nav) : null;
    const bodyPad = parseFloat(getComputedStyle(document.body).paddingBottom);
    return {
      present: Boolean(nav),
      display: style ? style.display : null,
      bottom: rect ? Math.round(rect.bottom) : null,
      height: rect ? Math.round(rect.height) : 0,
      links: nav ? [...nav.querySelectorAll('a[href]')].map((a) => new URL(a.href).pathname) : [],
      bodyPaddingBottom: Number.isFinite(bodyPad) ? Math.round(bodyPad) : 0,
      innerHeight: window.innerHeight,
    };
  });

  const desktop = await mobilePage(1440, 900);
  await open(desktop, '/artifacts/obsidian-value');
  const wide = await geometry(desktop);
  assert.equal(wide.present, true, 'the artifact page stopped rendering its dock, so the phone has no bottom navigation');
  assert.equal(wide.display, 'none', `the artifact dock renders ${wide.display} at 1440px; the shell dock is hidden from 760px`);
  assert.equal(wide.height, 0, `the artifact dock is ${wide.height}px tall at 1440px`);
  assert.equal(wide.bodyPaddingBottom, 0, `the artifact page reserves ${wide.bodyPaddingBottom}px under its content at 1440px for a dock it does not show`);
  await desktop.close();

  const phone = await mobilePage(390);
  await open(phone, '/artifacts/obsidian-value');
  const narrow = await geometry(phone);
  assert.notEqual(narrow.display, 'none', 'the artifact dock is hidden at 390px, where it is the only bottom navigation');
  assert.ok(narrow.height > 20, `the artifact dock is ${narrow.height}px tall at 390px`);
  assert.ok(Math.abs(narrow.bottom - narrow.innerHeight) <= 2, `artifact dock bottom ${narrow.bottom} is not at the viewport bottom ${narrow.innerHeight} at 390px`);
  assert.deepEqual(narrow.links, ['/', '/inbox', '/artifacts', '/work'], 'artifact dock order drifted at 390px');
  assert.ok(narrow.bodyPaddingBottom > 0, 'the artifact page reserves no space for its dock at 390px');
  await phone.close();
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
  // K10: the default Inbox decision keeps Details (and Mark as read) in the 44px
  // overflow menu — the original `.ib-dtoggle` only exists in the legacy variant.
  const detailsTarget = await page.evaluate(() => {
    const item = document.querySelector('.ib-item--action');
    if (!item) return null;
    item.querySelector('.ib-menu-btn')?.click();
    const btn = [...item.querySelectorAll('.ib-menu-item')].find((b) => /^Details$/.test(b.textContent.trim()));
    const h = btn ? Math.round(btn.getBoundingClientRect().height) : null;
    item.querySelector('.ib-menu-btn')?.click();
    return h;
  });
  assert.ok(detailsTarget >= 44, `Details disclosure target is under 44px (${detailsTarget})`);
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

// --- Wizard authorization screen (defect D5) -------------------------------
// The four-step workflow setup put its action row ~9px under the fixed bottom
// navigation on first paint at a 390x760 viewport (iPhone with browser chrome)
// and its buttons were 40px tall. The row must now be fully visible without
// scrolling, with 44px targets; on a 320px phone it must still be reachable at
// max scroll rather than buried under the bar.

async function walkSetupToConfirm(page) {
  const clickText = async (re) => page.evaluate((src) => {
    const rx = new RegExp(src, 'i');
    const el = [...document.querySelectorAll('button,a')].find((n) => rx.test((n.innerText || '').trim()));
    if (!el) return false;
    el.click();
    return true;
  }, re.source);
  assert.equal(await clickText(/^continue$/), true, 'setup step 1 has no Continue');
  await settle(page);
  await page.evaluate(() => document.querySelector('.wf-choice input[type=radio]')?.click());
  assert.equal(await clickText(/^continue$/), true, 'setup step 2 has no Continue');
  await settle(page);
  assert.equal(await clickText(/^review$/), true, 'setup step 3 has no Review');
  await settle(page);
  const heading = await page.evaluate(() => document.querySelector('.wf-panel h2')?.innerText || '');
  assert.equal(heading, 'Confirm the schedule', `setup did not reach the confirm step (got "${heading}")`);
}

const setupGeometry = (page) => page.evaluate(() => {
  const rr = (el) => el.getBoundingClientRect();
  const dock = [...document.querySelectorAll('nav,[class*="dock"]')].find((n) => {
    const r = rr(n);
    return getComputedStyle(n).position === 'fixed' && r.top > window.innerHeight * 0.5 && r.height > 20;
  });
  const acts = document.querySelector('.wf-actions-end');
  const buttons = acts ? [...acts.querySelectorAll('button')] : [];
  const se = document.scrollingElement || document.documentElement;
  return {
    scrollY: window.scrollY,
    innerHeight: window.innerHeight,
    scrollHeight: se.scrollHeight,
    actionsBottom: acts ? Math.round(rr(acts).bottom) : null,
    dockTop: dock ? Math.round(rr(dock).top) : null,
    heights: buttons.map((b) => Math.round(rr(b).height)),
  };
});

test('workflow setup confirm screen clears the bottom nav at 390x760', { skip }, async () => {
  const page = await mobilePage(390, 760);
  await open(page, '/workflows/setup/wfdef_curiosity-loop');
  await walkSetupToConfirm(page);
  const g = await setupGeometry(page);
  assert.equal(g.scrollY, 0, 'confirm screen is not at the top of the page');
  assert.ok(g.dockTop !== null, 'confirm screen has no fixed bottom navigation');
  assert.ok(
    g.actionsBottom <= g.dockTop,
    `confirm action row (bottom ${g.actionsBottom}) sits under the bottom nav (top ${g.dockTop}) on first paint`,
  );
  for (const h of g.heights) assert.ok(h >= 44, `confirm button target is ${h}px, under 44px`);
  await page.close();
});

test('workflow setup confirm action row is reachable at max scroll on a 320px phone', { skip }, async () => {
  const page = await mobilePage(320, 568);
  await open(page, '/workflows/setup/wfdef_curiosity-loop');
  await walkSetupToConfirm(page);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await new Promise((r) => setTimeout(r, 250));
  const g = await setupGeometry(page);
  assert.ok(g.actionsBottom <= g.dockTop, `at max scroll the action row (${g.actionsBottom}) is still under the nav (${g.dockTop})`);
  await page.close();
});

test('evaluation verdict targets and note disclosure are at least 44px', { skip }, async () => {
  const page = await mobilePage(390);
  await open(page, '/inbox');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button,[role="tab"],a,[role="button"]')]
      .find((n) => /evaluation/i.test(n.innerText || n.getAttribute('aria-label') || ''));
    el?.click();
  });
  await settle(page);
  const sizes = await page.evaluate(() => {
    const h = (sel) => [...document.querySelectorAll(sel)].map((el) => Math.round(el.getBoundingClientRect().height));
    return { verdicts: h('.ev-btn'), note: h('.ev-detail summary') };
  });
  assert.ok(sizes.verdicts.length > 0, 'no evaluation verdict buttons rendered');
  for (const h of sizes.verdicts) assert.ok(h >= 44, `evaluation verdict target is ${h}px, under 44px`);
  for (const h of sizes.note) assert.ok(h >= 44, `evaluation note disclosure is ${h}px, under 44px`);
  await page.close();
});

test('artifact conversation composer controls are at least 44px', { skip }, async () => {
  const page = await mobilePage(390);
  await open(page, '/artifacts/obsidian-value');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button,[role="button"],[aria-label]')]
      .find((n) => /chat|conversation|talk to|ask/i.test(`${n.getAttribute('aria-label') || ''} ${n.innerText || ''}`));
    el?.click();
  });
  await settle(page);
  const sizes = await page.evaluate(() => {
    const one = (sel) => {
      const el = document.querySelector(sel);
      return el ? Math.round(el.getBoundingClientRect().height) : null;
    };
    return { attach: one('.convo-input .plus'), send: one('.convo-input .send'), input: one('.convo-input textarea'), picker: one('.convo-wf select, #convo-workflow') };
  });
  for (const [name, h] of Object.entries(sizes)) {
    assert.ok(h !== null, `artifact conversation ${name} control is missing`);
    assert.ok(h >= 44, `artifact conversation ${name} control is ${h}px, under 44px`);
  }
  await page.close();
});

test('tablet (768) keeps the same 44px targets as the phone', { skip }, async () => {
  const page = await mobilePage(768, 1024);
  const heights = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((el) => Math.round(el.getBoundingClientRect().height)), sel);

  await open(page, '/inbox');
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('button,[role="tab"],a,[role="button"]')]
      .find((n) => /evaluation/i.test(n.innerText || n.getAttribute('aria-label') || ''));
    el?.click();
  });
  await settle(page);
  for (const h of await heights('.ev-btn')) assert.ok(h >= 44, `tablet evaluation verdict is ${h}px`);
  for (const h of await heights('.ib-view-btn')) assert.ok(h >= 44, `tablet Inbox/Evaluation tab is ${h}px`);

  await open(page, '/artifacts/obsidian-value');
  for (const h of await heights('.artifact-page .iconbtn')) assert.ok(h >= 44, `tablet artifact toolbar control is ${h}px`);

  await open(page, '/work');
  for (const h of await heights('.modes .mode')) assert.ok(h >= 44, `tablet Work mode control is ${h}px`);
  await page.close();
});

// ---------------------------------------------------------------------------
// D01/D06/D07 — an informational Inbox item must be readable, copyable and
// tappable. The defect: the FYI body lived only in the API response, and the
// two FYI rows carried no Copy ID.
// ---------------------------------------------------------------------------

const srgb = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = (rgb) => {
  const [r, g, b] = rgb.map(srgb);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const parseRgb = (value) => {
  const m = /rgba?\(([^)]+)\)/.exec(String(value || ''));
  if (!m) return null;
  const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  if (parts.length < 3) return null;
  // A fully transparent colour is not a surface: the reader sees what is behind it.
  if (parts.length >= 4 && parts[3] === 0) return null;
  return parts.slice(0, 3);
};
const contrast = (a, b) => {
  const la = luminance(a); const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

test('an informational Inbox item shows its lead, its whole body behind Read full note, a Copy ID, and a 44px copy target', { skip }, async () => {
  // K10 (DESIGN D4 §4.2): a substantial FYI (long body) leads with its summary and
  // keeps the full note one tap away instead of dumping it into the queue. The
  // note must still be readable in full, with every paragraph intact.
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    const page = await mobilePage(width, height);
    await open(page, '/inbox');
    const read = await page.evaluate(async () => {
      const article = [...document.querySelectorAll('article.ib-item--fyi')]
        .find((a) => /How Inbox and Feed divide the work/.test(a.innerText || ''));
      if (!article) return { found: false };
      const toggle = article.querySelector('.ib-note-toggle');
      const before = article.querySelector('.ib-fyi-body');
      if (toggle) toggle.click();
      await new Promise((r) => setTimeout(r, 120));
      const body = article.querySelector('.ib-fyi-body');
      const copy = article.querySelector('button.copyid');
      const rect = copy ? copy.getBoundingClientRect() : null;
      const color = copy ? getComputedStyle(copy).color : '';
      const surface = getComputedStyle(article).backgroundColor;
      return {
        found: true,
        lead: article.querySelector('.ib-fyi-summary')?.innerText || '',
        collapsed: !before,
        hasToggle: Boolean(toggle),
        bodyText: body ? body.innerText : '',
        paragraphs: body ? body.innerText.split(/\n\s*\n/).filter((p) => p.trim()).length : 0,
        hasCopy: Boolean(copy),
        copyW: rect ? Math.round(rect.width) : 0,
        copyH: rect ? Math.round(rect.height) : 0,
        color,
        surface,
      };
    });
    assert.equal(read.found, true, `at ${width}px the informational item did not render`);
    assert.equal(read.collapsed, true, `at ${width}px a long FYI starts collapsed`);
    assert.equal(read.hasToggle, true, `at ${width}px a long FYI offers Read full note`);
    assert.ok(read.lead.length > 0, `at ${width}px the FYI lead is missing`);
    assert.match(read.bodyText, /Inbox is narrower on purpose/,
      `at ${width}px the opened FYI note is missing its middle`);
    assert.match(read.bodyText, /Nothing in this Inbox is urgent/, `at ${width}px the last paragraph is missing`);
    assert.ok(read.paragraphs >= 3, `at ${width}px the body renders as ${read.paragraphs} paragraph(s), not 3`);
    assert.equal(read.hasCopy, true, `at ${width}px an informational item has no Copy ID control`);

    if (width < 760) {
      assert.ok(read.copyH >= 44 && read.copyW >= 44,
        `Copy ID touch target is ${read.copyW}x${read.copyH} at ${width}px`);
    }
    const fg = parseRgb(read.color);
    const bg = parseRgb(read.surface) || [255, 255, 255];
    assert.ok(fg, `Copy ID label colour could not be read (${read.color})`);
    const ratio = contrast(fg, bg);
    assert.ok(ratio >= 4.5, `Copy ID label contrast is ${ratio.toFixed(2)}:1, below WCAG AA 4.5:1`);
    await page.close();
  }
});

// D02 — the artifact page prints the title as its heading; a body that starts
// with the same H1 must not print it a second time.
test('artifact detail prints its title exactly once', { skip }, async () => {
  const page = await mobilePage(1440, 900);
  await open(page, '/artifacts/pricing-experiment-readout');
  const seen = await page.evaluate(() => {
    const heading = document.querySelector('main h1, h1#title');
    const title = heading ? heading.textContent.trim() : '';
    const article = document.querySelector('#article');
    const bodyH1 = article ? article.querySelectorAll('h1').length : 0;
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const occurrences = title ? (document.body.innerText.match(new RegExp(escape(title), 'g')) || []).length : 0;
    return { title, bodyH1, occurrences };
  });
  assert.ok(seen.title, 'no artifact title heading rendered');
  assert.equal(seen.bodyH1, 0, 'the document body repeats the page title as its own H1');
  assert.equal(seen.occurrences, 1, `the title "${seen.title}" appears ${seen.occurrences} times on the reading surface`);
  await page.close();
});

// D03/D04 — a Work session opens on its title (not scrolled under the header),
// and the composer is bounded by the thread's measure on a wide screen.
test('a Work session opens on its title and keeps the composer in the thread column', { skip }, async () => {
  const meta = await fetch(`${base}/__matrix`).then((r) => r.json());
  const workId = meta.workId || meta.seeded?.workId;
  assert.ok(workId, 'the fixture has no work session');
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    const page = await mobilePage(width, height);
    await open(page, `/work/${workId}`);
    const geometry = await page.evaluate(() => {
      const rect = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.getBoundingClientRect() : null;
      };
      const header = rect('.work-top');
      const title = rect('.work-title');
      const main = rect('.work-main');
      const composer = rect('.work-composer .chat-compose');
      const scroller = document.querySelector('.work-scroll');
      return {
        titleTop: title ? Math.round(title.top) : null,
        headerHeight: header ? Math.round(header.height) : 0,
        mainWidth: main ? Math.round(main.width) : 0,
        composerWidth: composer ? Math.round(composer.width) : 0,
        scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
      };
    });
    assert.ok(geometry.titleTop !== null, `at ${width}px the session title did not render`);
    assert.ok(geometry.titleTop >= geometry.headerHeight - 1,
      `at ${width}px the title opens at ${geometry.titleTop}px, under the ${geometry.headerHeight}px header (scrollTop ${geometry.scrollTop})`);
    assert.equal(geometry.scrollTop, 0, `at ${width}px the session did not open at the top`);
    if (width >= 1024) {
      assert.ok(geometry.composerWidth <= geometry.mainWidth + 32,
        `composer is ${geometry.composerWidth}px against a ${geometry.mainWidth}px thread column`);
    }
    await page.close();
  }
});

// K18-D1 / K18-D2 — phone widths: every header/work-list/COPY ID control is a
// 44px target with a >=12px label, and the Work header no longer clips the
// session title to a fragment on the narrowest phones (it defers to the body H1).
test('phone-width Work and Inbox controls meet the 44px target and 12px label (K18-D1, K18-D2)', { skip }, async () => {
  const meta = await fetch(`${base}/__matrix`).then((r) => r.json());
  const workId = meta.workId || meta.seeded?.workId;
  assert.ok(workId, 'the fixture has no work session');
  for (const width of [375, 390]) {
    const page = await mobilePage(width, 844);
    try {
      await open(page, `/work/${workId}`);
      await page.waitForSelector('.work-top', { timeout: 10000 });
      const header = await page.evaluate(() => {
        const m = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), font: parseFloat(getComputedStyle(el).fontSize) };
        };
        const title = document.querySelector('.work-head-title');
        return {
          mode: m('.work-page .work-mode-btn'),
          state: m('.work-page .work-state'),
          stop: m('.work-page .work-stop'),
          overflow: m('.work-page .work-overflow-btn'),
          titleDisplay: title ? getComputedStyle(title).display : null,
          bodyTitle: Boolean(document.querySelector('.work-title')),
          pageOverflow: Math.max(document.scrollingElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
        };
      });
      for (const [name, ctl] of [['mode button', header.mode], ['Stop', header.stop], ['session menu', header.overflow]]) {
        assert.ok(ctl, `${width}px: no ${name} in the Work header`);
        assert.ok(ctl.h >= 44, `${width}px: ${name} is ${ctl.h}px tall, under the 44px target`);
      }
      assert.ok(header.mode.font >= 12, `${width}px: mode label is ${header.mode.font}px`);
      assert.ok(header.stop.font >= 12, `${width}px: Stop label is ${header.stop.font}px`);
      assert.ok(header.state.font >= 12, `${width}px: state label is ${header.state.font}px`);
      assert.ok(header.pageOverflow <= 2, `${width}px: Work session overflows sideways by ${header.pageOverflow}px`);
      // K18-D2: no dead title fragment in the header; the body H1 carries the title.
      assert.equal(header.titleDisplay, 'none', `${width}px: the header still shows a truncated title`);
      assert.equal(header.bodyTitle, true, `${width}px: the body title is missing`);

      // Work list controls: Guided/Explore toggle and the workflow select.
      await open(page, '/work');
      const list = await page.evaluate(() => {
        const m = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { h: Math.round(r.height), font: parseFloat(getComputedStyle(el).fontSize) };
        };
        return { modeBtn: m('.work-controls .work-mode-pick button'), wf: m('select.work-wf-pick') };
      });
      assert.ok(list.modeBtn, 'no Guided/Explore toggle rendered');
      assert.ok(list.modeBtn.h >= 44, `${width}px: Guided/Explore button is ${list.modeBtn.h}px tall`);
      assert.ok(list.modeBtn.font >= 12, `${width}px: Guided/Explore label is ${list.modeBtn.font}px`);
      if (list.wf) {
        assert.ok(list.wf.h >= 44, `${width}px: workflow select is ${list.wf.h}px tall`);
        assert.ok(list.wf.font >= 16, `${width}px: workflow select is ${list.wf.font}px (iOS zooms under 16px)`);
      }

      // Inbox COPY ID: 44px target, legible label on a phone-width viewport.
      await open(page, '/inbox');
      const copy = await page.evaluate(() => {
        const el = document.querySelector('.ib-item .copyid') || document.querySelector('.copyid');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { h: Math.round(r.height), w: Math.round(r.width), font: parseFloat(getComputedStyle(el).fontSize) };
      });
      assert.ok(copy, 'no COPY ID control rendered in Inbox');
      assert.ok(copy.h >= 44 && copy.w >= 44, `${width}px: COPY ID is ${copy.w}x${copy.h}, under 44x44`);
      assert.ok(copy.font >= 12, `${width}px: COPY ID label is ${copy.font}px`);
    } finally {
      await page.close();
    }
  }
});
