// Structured Daily Report frontend — proved in a real browser against the real
// /api/v1 object handler (I04).
//
// Drives the built React bundle served by scripts/report-stack.mjs with the
// structured report fixtures, and asserts what a reader actually gets:
//
//   * full report: header, summary, clear attention chip, At a glance cards
//     with correct baseline labels, More detail groups with stored status
//     labels, narrative sections collapsed with counts (one-item inline);
//   * partial success: working rows normal, blocked row with its own status
//     word + next step, never in the pending area;
//   * five value situations visibly distinct (0 / not collected yet / not
//     available / couldn't collect / stale with date), failed/stale single
//     rule, no fabricated zero;
//   * pending area: Needs access (ask verbatim, Check again, Open link) and
//     Setting up; no values/zeros inside a pending card;
//   * history: dated snapshots never "as of now", history list newest first,
//     absent day honest empty state with previous report, prev/next links;
//   * legacy Markdown dispatch fallback for both a date slug and a non-date slug;
//   * first-run empty state connected vs agent-not-connected;
//   * navigation: Daily report + Tracking in the menu, dock unchanged (4 tabs);
//   * 44px touch targets, AA contrast for small text, ARIA/focus behaviour,
//     no horizontal overflow at 390 or 1280, no console errors, no external
//     requests.
//
//   node --test tests/browser/daily-report.test.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REACT = join(ROOT, 'react');
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const hasVite = existsSync(join(REACT, 'node_modules/vite'));
const skip = CHROME ? (hasPuppeteer ? (hasVite ? false : 'orbit/react/node_modules missing') : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const outName = `dist-test-i04-report-${process.pid}`;
const dist = join(REACT, outName);
let built = false;
function ensureBuild() {
  if (built) return;
  execFileSync('npm', ['--prefix', REACT, 'run', 'build', '--', '--outDir', outName], { stdio: 'pipe' });
  if (!existsSync(join(dist, 'index.html'))) throw new Error('react build produced no index.html');
  built = true;
  process.once('exit', () => { try { rmSync(dist, { recursive: true, force: true }); } catch {} });
}

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startStack(mode = 'seeded', extra = []) {
  ensureBuild();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['scripts/report-stack.mjs', '--port', String(port), '--mode', mode, '--dist', dist, ...extra], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[report-stack:${mode}] ${d}`));
  const until = Date.now() + 20_000;
  let up = false;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__report`); if (r.ok) { up = true; break; } } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, `report stack (${mode}) did not start`);
  return { base, stop: () => proc.kill('SIGTERM') };
}

let browser;
let main;

before(async () => {
  if (skip) return;
  ensureBuild();
  main = await startStack('seeded');
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  main?.stop();
  if (built) { try { rmSync(dist, { recursive: true, force: true }); } catch {} }
});

async function newPage(width = 390, height = 844) {
  const mobile = width < 760;
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (mobile) await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return page;
}

function watch(page) {
  const errors = [];
  const external = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (req) => {
    const u = req.url();
    if (u.startsWith('data:') || u.startsWith('about:')) return;
    if (!u.startsWith(main.base) && !u.startsWith('http://127.0.0.1:')) external.push(u);
  });
  return { errors, external };
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function open(page, path, waitFor = '.rpt') {
  await page.goto(main.base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 12000 });
  await settle(page);
}

const bodyText = (page, sel = '.rpt') => page.$eval(sel, (el) => (el.innerText || '').replace(/\s+/g, ' ').trim()).catch(() => '');
const overflow = (page) => page.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const se = document.scrollingElement || document.documentElement;
  return Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
});

test('full report renders the approved sections at 390 and 1280 with no overflow', { skip }, async () => {
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const page = await newPage(width, height);
    const { errors, external } = watch(page);
    await open(page, '/report');
    const text = await bodyText(page);
    assert.match(text, /Monday, Dec 28, 2026/);
    assert.match(text, /7:00 AM/);
    assert.match(text, /Morning report/);
    assert.match(text, /Blog readership edged down slightly\. No new subscribers today\./);
    assert.match(text, /Nothing needs your attention today/);
    assert.ok(!/needs your attention ·/.test(text), 'clear attention chip must not claim something needs attention');
    // At a glance cards
    const cards = await page.$$eval('.rpt .metric', (els) => els.map((el) => ({
      label: el.querySelector('.metric-label')?.textContent?.trim(),
      period: el.querySelector('.metric-period')?.textContent?.trim() || null,
      value: el.querySelector('.metric-value')?.textContent?.trim(),
      delta: el.querySelector('.metric-delta')?.textContent?.replace(/\s+/g, ' ').trim(),
    })));
    assert.equal(cards.length, 1);
    assert.equal(cards[0].label, 'Blog users');
    assert.equal(cards[0].period, '28 days');
    assert.equal(cards[0].value, '318');
    assert.match(cards[0].delta, /↓ 6/);
    assert.match(cards[0].delta, /vs prior 28 days/);
    assert.doesNotMatch(cards[0].delta, /vs yesterday/);
    // D1 regression: metric/UI typography is the sans stack — the shell's bare
    // `article` rule used to make the whole report Literata serif — while
    // major headings stay editorial serif and pills/date chips stay mono.
    const fonts = await page.evaluate(() => {
      const fam = (sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el).fontFamily : null;
      };
      return {
        sans: {
          root: fam('.rpt'), metricValue: fam('.rpt .metric-value'), metricLabel: fam('.rpt .metric-label'),
          metricDelta: fam('.rpt .metric-delta'), dateLine: fam('.rpt .date-line'),
          reportSummary: fam('.rpt .report-summary'), attention: fam('.rpt .attention'),
          reportLink: fam('.rpt .report-link'), reportFooter: fam('.rpt .report-footer'),
          groupPreview: fam('.rpt .group-preview'),
        },
        serif: {
          title: fam('.rpt .report-title'), sectionH2: fam('.rpt .section-title h2'),
          groupTitle: fam('.rpt .group-title'),
        },
      };
    });
    for (const [name, family] of Object.entries(fonts.sans)) {
      assert.ok(family, `${name} must render`);
      assert.doesNotMatch(family, /Literata|Georgia/i, `${name} must be sans-serif, got ${family}`);
      assert.match(family, /Inter|system-ui|sans-serif/i, `${name} must use the sans stack, got ${family}`);
    }
    for (const [name, family] of Object.entries(fonts.serif)) {
      assert.match(family, /Literata/i, `${name} keeps the editorial serif, got ${family}`);
    }
    // Groups: healthy groups do not display a tracking-count pill; collapsed by default
    const groups = await page.$$eval('.rpt details.group', (els) => els.map((el) => ({
      title: el.querySelector('.group-title')?.textContent?.trim(),
      pill: el.querySelector('.pill')?.textContent?.trim() || null,
      open: el.hasAttribute('open'),
    })));
    assert.deepEqual(groups.map((g) => [g.title, g.pill, g.open]), [
      ['Blog traffic', null, false],
      ['Newsletter', null, false],
    ]);
    assert.ok(!/Tracking \d+ of \d+ metrics/.test(text), 'healthy tracking counts are not displayed');
    // Expand all groups: rows with values, comparisons, and honest sparklines
    await page.evaluate(() => document.querySelectorAll('.rpt details.group').forEach((d) => { d.open = true; }));
    await new Promise((r) => setTimeout(r, 150));
    const rows = await page.evaluate(() => [...document.querySelectorAll('.rpt details.group')[0].querySelectorAll('.row')]
      .map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(rows.length, 3);
    assert.match(rows[0], /Users · 28 days/);
    assert.match(rows[0], /318/);
    assert.match(rows[0], /vs prior 28 days: 324/);
    assert.match(rows[1], /Sessions · yesterday/);
    assert.match(rows[1], /12/);
    assert.match(rows[1], /vs yesterday: 14/);
    assert.match(rows[2], /Engaged sessions · last 7 days/);
    assert.match(rows[2], /107/);
    assert.ok(!rows[2].includes('vs '), 'unavailable comparison shows no delta at all');
    // Row typography is sans too (the shell `article` rule reached every row).
    const rowFonts = await page.evaluate(() => {
      const fam = (sel) => getComputedStyle(document.querySelector(sel)).fontFamily;
      return { label: fam('.rpt .row-label'), value: fam('.rpt .row-value'), sub: fam('.rpt .row-label .period') };
    });
    for (const [name, family] of Object.entries(rowFonts)) {
      assert.doesNotMatch(family, /Literata/i, `row ${name} must be sans-serif, got ${family}`);
      assert.match(family, /Inter|system-ui|sans-serif/i, `row ${name} must use the sans stack, got ${family}`);
    }
    // Sparklines: 14-point line, gap split, two dots no line; labelled as stored series
    const sparks = await page.$$eval('.rpt details.group .spark-wrap', (els) => els.map((el) => ({
      lines: el.querySelectorAll('path.line').length,
      dots: el.querySelectorAll('circle.spark-dot').length,
      meta: el.querySelector('.spark-meta')?.textContent || '',
      hint: el.querySelector('.hint')?.textContent || '',
    })));
    assert.equal(sparks.length, 3);
    assert.equal(sparks[0].lines, 1);
    assert.match(sparks[0].meta, /14 days of data/);
    assert.match(sparks[0].hint, /Stored series/);
    assert.equal(sparks[1].lines, 2, 'the missing day breaks the line');
    assert.match(sparks[1].meta, /missing Dec 23/);
    assert.equal(sparks[2].lines, 0);
    assert.equal(sparks[2].dots, 2);
    assert.match(sparks[2].meta, /2 days of data/);
    // Narrative sections: Project progress (2, collapsed), Completed work (1, inline), Operational updates (2, collapsed)
    const narratives = await page.$$eval('.rpt .narrative', (els) => els.map((el) => ({
      tag: el.tagName,
      title: el.querySelector('.narrative-title')?.textContent?.trim(),
      count: el.querySelector('.narrative-count')?.textContent?.trim() || null,
      open: el.hasAttribute('open'),
    })));
    assert.deepEqual(narratives.map((n) => [n.tag, n.title, n.count, n.open]), [
      ['DETAILS', 'Project progress', '2 items', false],
      ['DIV', 'Completed work', null, false],
      ['DETAILS', 'Operational updates', '2 items', false],
    ]);
    const text2 = await bodyText(page);
    assert.ok(text2.indexOf('Completed work') < text2.indexOf('Operational updates'));
    assert.ok(text2.indexOf('Daily report · 2 tracked groups') >= 0);
    const footer = await page.$eval('.rpt .report-footer', (el) => el.innerText.replace(/\s+/g, ' ').trim());
    assert.equal(footer, 'Daily report · 2 tracked groups Dec 28');
    // No empty headings / filler
    assert.ok(!/Nothing to report/i.test(text2));
    assert.equal(await overflow(page), 0, `overflow at ${width}`);
    assert.deepEqual(errors, [], `console errors at ${width}`);
    assert.deepEqual(external, [], `external requests at ${width}`);
    await page.close();
  }
});

test('partial success is progress: working rows normal, blocked row with status + next step, never pending', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/report/2026-12-27');
  const text = await bodyText(page);
  assert.match(text, /Tracking 2 of 3 metrics/i);
  assert.match(text, /1 of 3 metrics need your newsletter sign-in/i);
  assert.match(text, /1 thing needs your attention · Open rate needs your newsletter sign-in/);
  assert.ok(!/Not in this report yet/.test(text), 'a partial group is never in the pending area');
  assert.ok(!/Needs access/.test(await page.$eval('.rpt .groups', (el) => el.innerText)));
  // Expand group
  await page.evaluate(() => document.querySelector('.rpt details.group summary').click());
  await new Promise((r) => setTimeout(r, 120));
  const rows = await page.$$eval('.rpt details.group[open] .row', (els) => els.map((el) => ({
    state: el.getAttribute('data-state'),
    text: el.innerText.replace(/\s+/g, ' ').trim(),
  })));
  assert.deepEqual(rows.map((r) => r.state), ['ok', 'ok', 'needs_access']);
  assert.equal(rows[0].text, 'Subscribers · as of Dec 28 8');
  assert.match(rows[1].text, /New subscribers · yesterday 0/);
  assert.match(rows[2].text, /Open rate · last 7 days Needs access/);
  assert.match(rows[2].text, /Sign in to your newsletter provider/);
  assert.ok(!/\b0\b/.test(rows[2].text), 'blocked row never shows a fabricated zero');
  // Attention section with a jumpable heading
  assert.equal(await page.$eval('#needs-you h2', (el) => el.textContent.trim()), 'Needs your attention');
  const items = await page.$$eval('.rpt .attention-item', (els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
  assert.equal(items.length, 1);
  assert.match(items[0], /Open rate needs your newsletter sign-in/);
  assert.match(items[0], /Open Newsletter/);
  // Chip click moves focus to the heading (m-2)
  await page.evaluate(() => document.querySelector('.rpt button.attention').click());
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'needs-you');
  // Partial group has a capsule built from the half-filled marker class
  assert.equal(await page.$eval('.rpt .pill', (el) => el.className.includes('pill--partial')), true);
  assert.deepEqual(errors, []);
  await page.close();
});

test('failed and stale follow one rule; all five value situations are visibly distinct', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/report/2026-12-26');
  let text = await bodyText(page);
  assert.match(text, /Failing/i);
  assert.match(text, /Stale/i);
  // Expand every group
  await page.evaluate(() => document.querySelectorAll('.rpt details.group').forEach((d) => d.open = true));
  await new Promise((r) => setTimeout(r, 120));
  const rows = await page.$$eval('.rpt .row', (els) => els.map((el) => ({
    state: el.getAttribute('data-state'),
    text: el.innerText.replace(/\s+/g, ' ').trim(),
  })));
  const failed = rows.find((r) => r.state === 'failed');
  assert.match(failed.text, /Impressions · last 7 days Couldn't collect/);
  assert.match(failed.text, /Rate-limited by the source at 06:00/);
  assert.match(failed.text, /last good 81 · Dec 27/);
  assert.ok(!/81 -> 0|81 → 0/.test(failed.text));
  const stale = rows.filter((r) => r.state === 'stale');
  assert.equal(stale.length, 2);
  assert.match(stale[0].text, /Clicks · as of Dec 26 0/);
  assert.match(stale[0].text, /Stale · as of Dec 26/);
  assert.match(stale[0].text, /Next reading: 6:30 AM/);
  assert.ok(!/Couldn't collect/.test(stale[0].text), 'a stale metric never also says Couldn\'t collect');
  // Attention items: one per metric, titled for failure/staleness, no drop rule
  const attention = await page.$$eval('.rpt .attention-item', (els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
  assert.equal(attention.length, 3);
  assert.match(attention[0], /Impressions couldn't be collected/);
  assert.match(attention[0], /Rate-limited by the source at 06:00 · last good 81 · Dec 27/);
  assert.match(attention[1], /Clicks is stale/);
  assert.ok(!/stale/i.test(attention[0]));
  assert.ok(!/Couldn't collect/.test(attention[1]));
  // No retry button on a stale row
  assert.equal(await page.$$eval('.rpt .row button', (els) => els.length), 0);

  // The states report puts all five situations in one place.
  await open(page, '/report/2026-12-23');
  const cardStates = await page.$$eval('.rpt .metric-grid .metric', (els) => els.map((el) => ({
    state: el.getAttribute('data-state'),
    text: el.innerText.replace(/\s+/g, ' ').trim(),
  })));
  assert.equal(cardStates.length, 3);
  assert.equal(cardStates[0].state, 'ok');
  assert.match(cardStates[0].text, /318/);
  assert.match(cardStates[0].text, /↓ 6 vs prior 28 days/);
  assert.equal(cardStates[1].state, 'ok');
  assert.match(cardStates[1].text, /New subscribers 0 yesterday/);
  assert.equal(cardStates[2].state, 'stale');
  assert.match(cardStates[2].text, /4\.7/);
  assert.match(cardStates[2].text, /Stale as of Dec 26/i);
  await page.evaluate(() => document.querySelectorAll('.rpt details.group').forEach((d) => d.open = true));
  await new Promise((r) => setTimeout(r, 120));
  const allRows = await page.$$eval('.rpt .row', (els) => els.map((el) => ({
    state: el.getAttribute('data-state'),
    text: el.innerText.replace(/\s+/g, ' ').trim(),
  })));
  const states = new Set(allRows.map((r) => r.state));
  for (const want of ['ok', 'stale', 'failed', 'unavailable', 'unknown', 'needs_access']) {
    assert.ok(states.has(want), `missing value state ${want}`);
  }
  const byState = (s) => allRows.find((r) => r.state === s).text;
  assert.match(byState('ok'), /\b0\b|\b318\b/);
  const unknown = byState('unknown');
  const unavailable = byState('unavailable');
  const failed2 = byState('failed');
  const stale2 = byState('stale');
  assert.match(unknown, /Not collected yet/);
  assert.match(unavailable, /Not available from Google Analytics/);
  assert.match(failed2, /Couldn't collect/);
  assert.match(stale2, /Stale · as of Dec 26/);
  const valueTexts = [unknown, unavailable, failed2, stale2].map((t) => t.replace(/.*?\)\s*/, ''));
  assert.ok(!/\b0\b/.test(unknown) && !/\b0\b/.test(unavailable) && !/\b0\b/.test(failed2));
  assert.equal(new Set(valueTexts).size, 4);
  // "as of now" never appears on a report (even the unknown snapshot metric)
  assert.ok(!/as of now/.test(await page.content()));
  assert.equal(await overflow(page), 0, 'states page must not overflow at 390');
  assert.deepEqual(errors, []);
  await page.close();
});

test('pending area: Needs access + Setting up cards carry no values or zeros', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/report/2026-12-25');
  const text = await bodyText(page);
  assert.match(text, /Not in this report yet/);
  assert.ok(!/More detail/.test(text), 'no More detail when there are no renderable groups');
  assert.ok(!/At a glance/.test(text), 'no At a glance when there are no ok glance cards');
  const pending = await page.$$eval('.rpt .pending', (els) => els.map((el) => ({
    status: el.getAttribute('data-pending'),
    text: el.innerText.replace(/\s+/g, ' ').trim(),
    pill: el.querySelector('.pill')?.textContent?.trim(),
    hasButton: Boolean(el.querySelector('button')),
    link: el.querySelector('a')?.getAttribute('href'),
  })));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'needs_access');
  assert.equal(pending[0].pill, 'Needs access');
  assert.match(pending[0].text, /X audience/);
  assert.match(pending[0].text, /Sign in to X in the browser your agent uses to read your post analytics/);
  assert.equal(pending[0].hasButton, true);
  assert.match(pending[0].text, /Check again/);
  assert.equal(pending[0].link, '/tracking/grp_x');
  assert.match(pending[0].text, /Open X audience/);
  assert.ok(!/\b0\b|\b1\b|\b2\b|\b3\b/.test(pending[0].text.replace(/req_123|grp_x/g, '')), 'no values/zeros in a Needs access card');
  const attention = await page.$$eval('.rpt .attention-item', (els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
  assert.equal(attention.length, 1);
  assert.match(attention[0], /X audience needs your X sign-in/);

  // Setting up variant
  await open(page, '/report/2026-12-24');
  const setup = await page.$$eval('.rpt .pending', (els) => els.map((el) => ({
    status: el.getAttribute('data-pending'),
    text: el.innerText.replace(/\s+/g, ' ').trim(),
    pill: el.querySelector('.pill')?.textContent?.trim(),
  })));
  assert.equal(setup.length, 1);
  assert.equal(setup[0].status, 'awaiting_setup');
  assert.equal(setup[0].pill, 'Setting up');
  assert.match(setup[0].text, /Threads audience/);
  assert.match(setup[0].text, /Your agent is looking at what is measurable/);
  assert.ok(!/\b0\b/.test(setup[0].text), 'a Setting up card never shows a zero');
  assert.ok(!/More detail/.test(await bodyText(page)));
  assert.deepEqual(errors, []);
  await page.close();
});

test('history: dated snapshots, list newest first, prev/next and honest absent day', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/report/history');
  const rows = await page.$$eval('.rpt .history-row', (els) => els.map((el) => ({
    href: el.getAttribute('href'),
    date: el.querySelector('.h-date')?.innerText.replace(/\s+/g, ' ').trim(),
    title: el.querySelector('.h-title')?.textContent?.trim(),
    sub: el.querySelector('.h-sub')?.textContent?.trim(),
  })));
  assert.deepEqual(rows.map((r) => r.href), [
    '/report/2026-12-28', '/report/2026-12-27', '/report/2026-12-26', '/report/2026-12-25',
    '/report/2026-12-24', '/report/2026-12-23', '/report/2026-12-20', '/report/2026-12-10',
  ]);
  assert.equal(rows[0].date, 'DEC 28');
  assert.ok(rows.slice(0, 7).every((r) => r.title === 'Morning report'));
  assert.match(rows[7].sub, /Thursday, Dec 10, 2026/);

  // Historical report shows that date's values, never today's, and dated snapshots.
  await open(page, '/report/2026-12-20');
  const histText = await bodyText(page);
  assert.match(histText, /Sunday, Dec 20, 2026/);
  assert.match(histText, /A quiet day: readership flat, one order\./);
  assert.match(histText, /324/);
  assert.ok(!/as of now/i.test(await page.content()), '"as of now" must never appear on a report');
  const glance = await page.$eval('.rpt .metric', (el) => el.innerText.replace(/\s+/g, ' ').trim());
  assert.match(glance, /324/);
  assert.match(glance, /as of Dec 20/);
  const navLinks = await page.$$eval('.rpt .date-nav a', (els) => els.map((el) => el.getAttribute('href')));
  assert.deepEqual(navLinks, ['/report/2026-12-19', '/report/2026-12-21']);
  assert.match(await page.$eval('.rpt .date-nav', (el) => el.innerText), /DEC 20, 2026/i);

  // A day with no report: honest empty state + link to the last report before it.
  await open(page, '/report/2026-12-22');
  const absent = await bodyText(page);
  assert.match(absent, /No report for this day/);
  assert.match(absent, /Nothing was assembled on Dec 22\. The day before still has one\./);
  const prevBtn = await page.$eval('.rpt .btn', (el) => ({ href: el.getAttribute('href'), text: el.textContent.trim() }));
  assert.equal(prevBtn.href, '/report/2026-12-20');
  assert.equal(prevBtn.text, 'Previous report: Dec 20');
  // A day earlier than every report: link to All reports, not a fake previous.
  await open(page, '/report/2026-12-01');
  const absentEarly = await bodyText(page);
  assert.match(absentEarly, /No report for this day/);
  assert.match(absentEarly, /All reports/);

  // Navigating from history to a date works.
  await open(page, '/report/history');
  await page.click('.rpt .history-row');
  await page.waitForFunction(() => location.pathname === '/report/2026-12-28', { timeout: 8000 });
  await settle(page);
  assert.match(await bodyText(page), /Morning report/);
  assert.deepEqual(errors, []);
  await page.close();
});

test('Feed opens the structured Daily Report; non-report dispatches stay Markdown notes', { skip }, async () => {
  const page = await newPage(390);
  const { errors, external } = watch(page);
  await page.goto(main.base + '/', { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.fd-list .fd-item', { timeout: 12000 });
  await settle(page);

  // The Daily report Feed row links to the structured report surface, not /notes/:slug.
  const links = await page.$$eval('.fd-item-link', (els) => els.map((a) => ({
    href: a.getAttribute('href'),
    category: a.querySelector('.fd-meta span')?.textContent?.trim(),
    title: a.querySelector('.fd-title')?.textContent?.trim(),
  })));
  const daily = links.find((l) => l.category === 'Daily report' && l.href === '/report/2026-12-28');
  assert.ok(daily, `Feed Daily report row must link to /report/2026-12-28: ${JSON.stringify(links)}`);

  // Clicking it opens the real structured renderer (not the generic article).
  const dailyLink = await page.$('.fd-item-link[href="/report/2026-12-28"]');
  await dailyLink.click();
  await page.waitForFunction(() => location.pathname === '/report/2026-12-28', { timeout: 8000 });
  await page.waitForSelector('.rpt', { timeout: 12000 });
  await settle(page);
  assert.equal(await page.$('.fd-article'), null, 'Daily report must not render the generic Markdown article');
  assert.equal(await page.$('.fd-readmeta'), null, 'no reading-time metadata on the Daily report');
  const rptText = await bodyText(page);
  assert.match(rptText, /At a glance/);
  assert.match(rptText, /More detail/);
  assert.ok(!/min read/.test(rptText), 'no reading-time metadata');
  assert.ok(!/Tracking \d+ of \d+ metrics/.test(rptText), 'no healthy tracking count pills');
  // Important numbers are visible near the top (before More detail in the DOM/text).
  assert.ok(rptText.indexOf('Blog users') >= 0 && rptText.indexOf('At a glance') < rptText.indexOf('More detail'));
  // Manage metrics link is present and leads to the existing metrics management page.
  const manage = await page.$eval('.rpt .report-manage a', (a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() }));
  assert.deepEqual(manage, { href: '/tracking', text: 'Manage metrics' });
  await page.$eval('.rpt .report-manage a', (el) => el.scrollIntoView({ block: 'center' }));
  await new Promise((r) => setTimeout(r, 120));
  await page.click('.rpt .report-manage a');
  await page.waitForFunction(() => location.pathname === '/tracking', { timeout: 8000 });
  await page.waitForSelector('.rpt .track-row, .rpt .setup-panel', { timeout: 12000 });
  await settle(page);
  assert.match(await bodyText(page), /Tracking/);

  // Back to the Feed: a non-report dispatch keeps the Markdown article renderer.
  await page.goto(main.base + '/', { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.fd-item-link[href="/notes/curiosity-2026-12-28"]', { timeout: 12000 });
  await page.click('.fd-item-link[href="/notes/curiosity-2026-12-28"]');
  await page.waitForFunction(() => location.pathname === '/notes/curiosity-2026-12-28', { timeout: 8000 });
  await page.waitForSelector('.fd-article', { timeout: 12000 });
  await settle(page);
  assert.equal(await page.$('.rpt'), null, 'a Curiosity dispatch stays a Markdown note');
  assert.match(await bodyText(page, 'main'), /What we found/);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  await page.close();
});

test('bookmarked /notes/:date self-heals to the structured report; legacy dates stay Markdown', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/notes/2026-12-28', '.rpt');
  assert.equal(await page.$('.fd-article'), null, '/notes/2026-12-28 with a report object opens the structured report');
  assert.match(await bodyText(page), /At a glance/);
  assert.match(await bodyText(page), /More detail/);

  // A date with only a legacy Markdown dispatch still renders the note article.
  await open(page, '/notes/2026-12-15', '.fd-article');
  assert.equal(await page.$('.rpt'), null, 'legacy dated dispatch keeps the Markdown fallback');
  assert.match(await bodyText(page, 'main'), /Legacy Markdown body renders byte-for-byte as before/);
  assert.deepEqual(errors, []);
  await page.close();
});

test('migrated stored report (glance []): At-a-glance fallback, no health-count summary, clean previews', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/report/2026-12-10');
  const text = await bodyText(page);
  assert.match(text, /Morning report/);
  assert.ok(!/24 of 25 metrics have a current reading/.test(text), 'healthy tracking summary suppressed');
  assert.match(text, /At a glance/);
  const cards = await page.$$eval('.rpt .metric-grid .metric', (els) => els.map((el) => ({
    label: el.querySelector('.metric-label')?.textContent?.trim(),
    value: el.querySelector('.metric-value')?.textContent?.trim(),
    delta: el.querySelector('.metric-delta')?.textContent?.replace(/\s+/g, ' ').trim(),
  })));
  assert.deepEqual(cards.map((c) => [c.label, c.value]), [['Blog users', '326'], ['Subscribers', '8']]);
  assert.ok(!/0 vs previous snapshot/.test(cards[1].delta || ''), 'unchanged delta suppressed');
  // D3: an unchanged/unavailable card shows a real sibling context line, and a
  // dated snapshot card keeps its date.
  assert.deepEqual(cards.map((c) => c.delta), ['241 events yesterday', '0 new today · as of Dec 9']);
  // Duplicate stored preview periods are cleaned in the renderer.
  const previews = await page.$$eval('.rpt .group-preview', (els) => els.map((el) => el.textContent.trim()));
  assert.deepEqual(previews, ['241 events yesterday', '0 new subscribers today']);
  // Partial group keeps its status word; the healthy group has no tracking pill.
  const groupStatus = await page.$$eval('.rpt details.group', (els) => els.map((el) => ({
    title: el.querySelector('.group-title')?.textContent?.trim(),
    pill: el.querySelector('.pill')?.textContent?.trim() || null,
    attention: el.querySelector('.group-attention')?.textContent?.trim() || null,
  })));
  assert.deepEqual(groupStatus, [
    { title: 'Blog', pill: 'Tracking 8 of 9 metrics', attention: '1 of 9 metrics need attention' },
    { title: 'Newsletter', pill: null, attention: null },
  ]);
  // The attention chip and item name the thing that needs attention.
  assert.match(text, /Key events is stale/);
  assert.deepEqual(errors, []);
  await page.close();
});

test('long group previews wrap on whole words (never cut mid-word) and metric text is sans', { skip }, async () => {
  const stack = await startStack('seeded', ['--extra', 'long-preview']);
  const page = await newPage(390);
  const { errors } = watch(page);
  await page.goto(stack.base + '/report/2025-01-05', { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.rpt', { timeout: 12000 });
  await settle(page);
  const previews = await page.$$eval('.rpt .group-preview', (els) => els.map((el) => {
    const cs = getComputedStyle(el);
    return {
      text: el.textContent.trim(), whiteSpace: cs.whiteSpace, ellipsis: cs.textOverflow,
      clippedX: el.scrollWidth - el.clientWidth, clippedY: el.scrollHeight - el.clientHeight,
    };
  }));
  const book = previews.find((p) => p.text === '$3.03 reported last payment · as of Dec 29');
  assert.ok(book, `long preview renders in full: ${JSON.stringify(previews)}`);
  assert.notEqual(book.whiteSpace, 'nowrap');
  assert.ok(book.clippedX <= 1, `preview is not clipped horizontally: ${JSON.stringify(book)}`);
  assert.ok(book.clippedY <= 1, `preview is not clipped vertically: ${JSON.stringify(book)}`);
  for (const p of previews) assert.ok(!p.text.includes('…'), 'no ellipsis inside preview text');
  const family = await page.$eval('.rpt .metric-value', (el) => getComputedStyle(el).fontFamily);
  assert.match(family, /Inter|system-ui|sans-serif/i);
  assert.doesNotMatch(family, /Literata/i);
  assert.deepEqual(errors, []);
  await page.close();
  stack.stop();
});

test('legacy Markdown dispatches still render at /report/:date and /report/:slug', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  // A date with no report object falls back to the old Markdown dispatch.
  await open(page, '/report/2026-12-15', '.fd-article');
  let text = await bodyText(page, 'main');
  assert.match(text, /Morning report/);
  assert.match(text, /Legacy Markdown dispatch for a day before the structured report\./);
  assert.match(text, /Legacy Markdown body renders byte-for-byte as before\./);
  assert.ok(await page.$('.fd-body'), 'legacy Markdown body container missing');
  assert.equal(await page.$('.rpt'), null, 'legacy dispatch must not use the structured renderer');
  // A non-date slug keeps the old /report/:slug behaviour.
  await open(page, '/report/legacy-morning', '.fd-article');
  text = await bodyText(page, 'main');
  assert.match(text, /Legacy morning dispatch/);
  assert.match(text, /Old Markdown report content\./);
  assert.ok(await page.$('.md-table-wrap'), 'existing Markdown table wrapper unchanged');
  assert.deepEqual(errors, []);
  await page.close();
});

test('first-run /report: connected shows setup; not connected disables the form with one line and a link', { skip }, async () => {
  for (const mode of ['empty-connected', 'empty-disconnected']) {
    const stack = await startStack(mode);
    const page = await newPage(390);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    try {
      await page.goto(stack.base + '/report', { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('.rpt .setup-panel', { timeout: 12000 });
      await settle(page);
      const text = await bodyText(page);
      assert.match(text, /Your Daily Report/);
      assert.ok(!/Morning report/.test(text), 'no "Morning report" headline for a report that does not exist');
      assert.equal(await page.$('.rpt .date-line'), null, 'no dateline for a report that does not exist');
      assert.match(text, /What do you want to track\?/i);
      assert.match(text, /A short report each morning/);
      const disabled = await page.$eval('#rpt-ask', (el) => el.disabled);
      if (mode === 'empty-connected') {
        assert.equal(disabled, false);
        assert.match(text, /Add something to track/);
        assert.match(text, /First report: tomorrow 7:00 AM/);
        assert.equal(await page.$$eval('.rpt .chip', (els) => els.length), 6);
        assert.ok(!/Connect your agent first/.test(text));
      } else {
        assert.equal(disabled, true, 'form must be disabled before an agent is connected');
        assert.match(text, /Connect your agent first/);
        const cta = await page.$eval('.rpt .btn', (el) => ({ href: el.getAttribute('href'), text: el.textContent.trim() }));
        assert.equal(cta.href, '/welcome');
        assert.equal(cta.text, 'Connect your agent');
        // The page never invites a sentence before it says an agent is needed.
        assert.ok(text.indexOf('Connect your agent first') < text.indexOf('Add something to track') || !/Add something to track/.test(text));
      }
      assert.equal(await overflow(page), 0);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
      stack.stop();
    }
  }
});

test('navigation: Daily report + Tracking in the menu, dock stays four tabs, Feed active on /report*', { skip }, async () => {
  const page = await newPage(390);
  const { errors } = watch(page);
  await open(page, '/report/2026-12-28');
  // Dock unchanged: Feed / Inbox / Artifacts / Work
  const dock = await page.$$eval('.dock a', (els) => els.map((a) => ({ href: a.getAttribute('href'), current: a.getAttribute('aria-current') })));
  assert.deepEqual(dock.map((d) => d.href), ['/', '/inbox', '/artifacts', '/work']);
  assert.equal(dock[0].current, 'page', 'Feed is the active dock item on /report*');
  // Menu entries
  await page.click('.navmenu-btn');
  await page.waitForSelector('.navmenu-panel');
  const links = await page.$$eval('.navmenu-panel a.navmenu-link', (els) => els.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() })));
  assert.deepEqual(links, [
    { href: '/report', text: 'Daily report' },
    { href: '/tracking', text: 'Tracking' },
    { href: '/workflows', text: 'Workflows' },
    { href: '/saved', text: 'Saved' },
    { href: '/settings', text: 'Settings' },
  ]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.dock a').length), 4, 'no fifth dock tab');
  // Tracking entry opens a tracking surface (not a 404), and no dead-ends.
  await page.click('.navmenu-panel a[href="/tracking"]');
  await page.waitForFunction(() => location.pathname === '/tracking', { timeout: 8000 });
  await page.waitForSelector('.rpt .track-row, .rpt .setup-panel', { timeout: 12000 });
  await settle(page);
  const t = await bodyText(page);
  assert.match(t, /Tracking/);
  assert.match(t, /Blog traffic/);
  // Tracking lists setting-up rows newest first; the row opens its own group detail.
  const firstRow = await page.$eval('.rpt .track-row', (a) => ({ href: a.getAttribute('href'), title: a.querySelector('.track-name')?.textContent?.trim() || a.innerText.trim() }));
  await page.click('.rpt .track-row');
  await page.waitForFunction((href) => location.pathname === href, { timeout: 8000 }, firstRow.href);
  await settle(page);
  assert.ok(firstRow.title.length > 0);
  // The I04 stub TrackingPage showed a bare title; the I05 detail shows the same group title as its H1.
  assert.match(await page.$eval('.rpt h1', (el) => el.textContent.trim()), new RegExp(firstRow.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // Daily report menu link returns to /report
  await page.click('.navmenu-btn');
  await page.waitForSelector('.navmenu-panel');
  await page.click('.navmenu-panel a[href="/report"]');
  await page.waitForFunction(() => location.pathname === '/report', { timeout: 8000 });
  await page.waitForSelector('.rpt .metric-grid', { timeout: 12000 });
  assert.deepEqual(errors, []);
  await page.close();
});

test('44px targets, AA contrast for small text, ARIA basics, no overflow at 390/1280', { skip }, async () => {
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const page = await newPage(width, height);
    const { errors } = watch(page);
    await open(page, '/report/2026-12-28');
    await page.evaluate(() => document.querySelectorAll('.rpt details.group, .rpt details.narrative').forEach((d) => d.open = true));
    await new Promise((r) => setTimeout(r, 120));
    const small = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('.rpt a, .rpt button, .rpt summary')) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (r.height < 43.5 || r.width < 43.5) {
          out.push({ tag: el.tagName, cls: el.className, text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) });
        }
      }
      return out;
    });
    assert.deepEqual(small, [], `touch targets under 44px at ${width}`);
    assert.equal(await overflow(page), 0, `overflow at ${width}`);
    // AA contrast for every text node in the report, using effective backgrounds.
    const failures = await page.evaluate(() => {
      const parse = (c) => {
        const m = /rgba?\(([^)]+)\)/.exec(c || '');
        if (!m) return null;
        const parts = m[1].split(',').map((x) => parseFloat(x));
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      };
      const lum = ({ r, g, b }) => {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (fg, bg) => {
        const a = lum(fg); const b = lum(bg);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      const bgOf = (el) => {
        let n = el;
        while (n && n !== document.documentElement) {
          const c = parse(getComputedStyle(n).backgroundColor);
          if (c && c.a > 0.85) return c;
          n = n.parentElement;
        }
        return { r: 252, g: 249, b: 247, a: 1 };
      };
      const out = [];
      const walker = document.createTreeWalker(document.querySelector('.rpt'), NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = (node.nodeValue || '').trim();
        if (!text) continue;
        const el = node.parentElement;
        if (!el || el.offsetParent === null) continue;
        const st = getComputedStyle(el);
        const fg = parse(st.color);
        if (!fg) continue;
        const bg = bgOf(el);
        const size = parseFloat(st.fontSize);
        const bold = Number(st.fontWeight) >= 700;
        const large = size >= 24 || (size >= 18.66 && bold);
        const need = large ? 3 : 4.5;
        const cr = ratio(fg, bg);
        if (cr + 0.05 < need) out.push({ text: text.slice(0, 30), color: st.color, bg: `rgb(${bg.r},${bg.g},${bg.b})`, size, cr: Math.round(cr * 100) / 100 });
      }
      return out;
    });
    assert.deepEqual(failures, [], `low-contrast text at ${width}`);
    // ARIA basics
    const aria = await page.evaluate(() => ({
      lang: document.documentElement.getAttribute('lang'),
      summaryFocusable: [...document.querySelectorAll('.rpt details > summary')].every((s) => s.tabIndex >= -1),
      buttonAriaSelected: document.querySelectorAll('.rpt button[aria-selected]').length,
      labelledNav: [...document.querySelectorAll('nav')].every((n) => n.getAttribute('aria-label')),
    }));
    assert.equal(aria.lang, 'en');
    assert.equal(aria.summaryFocusable, true);
    assert.equal(aria.buttonAriaSelected, 0);
    assert.equal(aria.labelledNav, true);
    assert.deepEqual(errors, []);
    await page.close();
  }
  // The attention heading exists only when there are attention items (partial day).
  const partialPage = await newPage(390);
  await open(partialPage, '/report/2026-12-27');
  assert.equal(await partialPage.$eval('#needs-you h2', (el) => el.textContent.trim()), 'Needs your attention');
  await partialPage.close();
});
