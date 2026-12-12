// Workflow discovery — the compact library and the dedicated detail page,
// proved in a real browser against the real object API.
//
// Card I asked discovery to feel like choosing something useful for the agent,
// not reading cron documentation. These tests drive the built React bundle
// (served by scripts/workflows-preview.mjs over the real /api/v1 object handler
// and a node:sqlite D1 shim) and assert the promises the design makes:
//
//   * the library shows the four canonical definitions as compact link rows,
//     whole row clickable, no hashes/install metadata in the row;
//   * every row href and every detail page uses the identifier, label, default
//     schedule, destination, outcome, version and content hash the API reports —
//     no client-side catalog and no divergent hardcoded metadata;
//   * opening a detail page writes nothing and changes no installation count;
//   * the detail CTA only hands off to the existing setup flow, which still
//     requires the authorization checkbox before anything is created;
//   * readiness is observed runtime state: ready when an agent is checking in,
//     honest unavailability when none is.
//
//   node --test tests/browser/workflow-discovery.test.mjs
//
// Screenshots are written to WF_SHOTS_DIR (default screenshots/workflow-discovery)
// for the card's before/after evidence.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.WF_SHOTS_DIR || join(ROOT, 'screenshots', 'workflow-discovery');
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

const EXPECTED = [
  { id: 'wfdef_personal-strategist', label: 'Personal Strategist' },
  { id: 'wfdef_curiosity-loop', label: 'Curiosity' },
  { id: 'wfdef_quick-wins', label: 'Quick Wins' },
  { id: 'wfdef_papercut-finder', label: 'Papercuts' },
];

let browser;
const servers = [];
const bases = {};
const pageErrors = [];
const writes = [];
const evidence = { definitions: [], screenshots: [], checks: [] };

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function startPreview(scenario, port) {
  const child = spawn(process.execPath, ['scripts/workflows-preview.mjs', '--scenario', scenario, '--port', String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(child);
  child.stderr.on('data', (d) => process.stderr.write(`[preview:${scenario}] ${d}`));
  return child;
}

async function waitForServer(base, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(base + '/__preview');
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`preview server did not start at ${base}`);
}

async function getJson(url) {
  const res = await fetch(url);
  assert.equal(res.ok, true, `${url} -> ${res.status}`);
  return res.json();
}

async function rowCount(base) {
  const body = await getJson(base + '/__preview');
  return body.workflows.n;
}

function normalise(value) {
  return String(value).replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
}

async function bodyText(page) {
  return normalise(await page.evaluate(() => document.body.innerText));
}

async function expectText(page, text, where) {
  const shown = await bodyText(page);
  assert.ok(shown.includes(normalise(text)), `${where}: expected "${text}" in page text`);
}

async function expectGone(page, text, where) {
  const shown = await bodyText(page);
  assert.ok(!shown.includes(normalise(text)), `${where}: page still shows "${text}"`);
}

async function newPage(width, height, tag) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: width < 500 ? 2 : 1 });
  await page.setUserAgent(width < 500
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36');
  page.on('pageerror', (e) => pageErrors.push(`${tag}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`${tag}: ${m.text()}`); });
  page.on('request', (req) => {
    const url = req.url();
    if (!url.includes('/api/v1')) return;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method())) return;
    writes.push(`${tag} ${req.method()} ${new URL(url).pathname}`);
  });
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 350, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 180));
}

async function goto(page, base, path) {
  await page.goto(base + path, { waitUntil: 'networkidle0' });
  await settle(page);
}

async function shot(page, name, fullPage = true) {
  await settle(page);
  if (fullPage) await page.addStyleTag({ content: '.dock{display:none !important}' });
  const path = join(OUT, name);
  await page.screenshot({ path, fullPage });
  evidence.screenshots.push(name);
}

async function clickButton(page, label) {
  await page.evaluate((wanted) => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === wanted);
    if (!b) throw new Error(`no button "${wanted}"`);
    b.click();
  }, label);
  await settle(page);
}

function displayTime(value) {
  const m = String(value || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return value;
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}

function expectedWhen(def) {
  const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][Number(def.defaultWeekday ?? 1) % 7];
  return def.defaultFrequency === 'weekly'
    ? `Once a week on ${day} at ${displayTime(def.defaultTime)}, by default.`
    : `Once a day at ${displayTime(def.defaultTime)}, by default.`;
}

before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  for (const scenario of ['full', 'empty', 'offline']) {
    const port = await freePort();
    bases[scenario] = `http://127.0.0.1:${port}`;
    startPreview(scenario, port);
    await waitForServer(bases[scenario]);
  }
  browser = await (await import('puppeteer-core')).default.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-device-scale-factor=1', '--lang=en-US'],
  });
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
  for (const child of servers) child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 250));
  if (!skip) writeFileSync(join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
});

test('the library and detail pages use the real definitions', { skip }, async () => {
  const full = await getJson(bases.full + '/api/v1/workflow-installations');
  assert.equal(full.discover.length, 4);
  assert.deepEqual(full.discover.map((d) => d.definitionId), EXPECTED.map((d) => d.id));
  assert.deepEqual(full.discover.map((d) => d.label), EXPECTED.map((d) => d.label));
  for (const def of full.discover) {
    assert.match(def.definitionId, /^wfdef_/);
    assert.ok(def.label && def.summary && def.outcome, `${def.definitionId}: missing definition copy`);
    assert.ok(def.skillVersion, `${def.definitionId}: no canonical skill version`);
    assert.match(def.skillContentHash, /^sha256:/, `${def.definitionId}: no canonical content hash`);
    assert.ok(['feed', 'inbox'].includes(def.destination));
    evidence.definitions.push({
      definitionId: def.definitionId,
      label: def.label,
      destination: def.destination,
      defaultFrequency: def.defaultFrequency,
      defaultTime: def.defaultTime,
      defaultWeekday: def.defaultWeekday,
      skillVersion: def.skillVersion,
      skillContentHash: def.skillContentHash,
    });
  }

  const mobile = await newPage(390, 844, 'mobile');
  const beforeDetails = await rowCount(bases.full);

  await goto(mobile, bases.full, '/workflows');
  await expectText(mobile, 'Workflows', 'library');
  await expectText(mobile, 'Four optional ways for your agent to work proactively. Read what lands in Feed; act on what lands in Inbox.', 'library');
  await expectText(mobile, 'Create a workflow', 'library');
  await expectText(mobile, 'Your workflows', 'library');
  await expectText(mobile, 'Ready to use', 'library');

  // The four curated rows are whole-row links, in definition order, and each
  // href carries the definition identifier the API reported.
  const rows = await mobile.$$eval('a.wf-ready-row', (links) => links.map((a) => ({
    href: a.getAttribute('href'),
    text: (a.textContent || '').replace(/\s+/g, ' ').trim(),
  })));
  assert.equal(rows.length, 4, 'library: expected four curated rows as whole-row links');
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(rows[i].href, `/workflows/${full.discover[i].definitionId}`);
    assert.ok(normalise(rows[i].text).includes(normalise(full.discover[i].label)));
    assert.ok(normalise(rows[i].text).includes(normalise(full.discover[i].summary)));
  }

  // No hashes or install metadata leak into a discovery row.
  const libraryText = await bodyText(mobile);
  assert.ok(!libraryText.includes('sha256:'), 'library rows must not show content hashes');
  assert.ok(!libraryText.includes('Installs with setup'), 'library rows must not show install metadata');

  // The four rows stay compact: roughly one mobile screen of scrolling.
  const span = await mobile.evaluate(() => {
    const links = [...document.querySelectorAll('a.wf-ready-row')];
    const first = links[0].getBoundingClientRect();
    const last = links[links.length - 1].getBoundingClientRect();
    return Math.round(last.bottom - first.top);
  });
  assert.ok(span <= 520, `curated rows span ${span}px, expected <= 520px`);
  evidence.checks.push({ fourRowsSpanPx: span });

  // Your workflows shows compact, server-derived status rows with Manage.
  const mine = await mobile.$$eval('.wf-mine', (items) => items.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()));
  assert.equal(mine.length, full.workflows.length, 'library: one compact row per installation');
  for (const name of ['Personal Strategist', 'Quick Wins', 'Papercuts']) {
    assert.ok(mine.some((t) => t.includes(name)), `your workflows: missing ${name}`);
  }
  assert.ok(mine.every((t) => t.includes('Manage')), 'your workflows: every row needs Manage');
  assert.ok(mine.some((t) => t.includes('Next run')), 'your workflows: active row should show next run');

  await shot(mobile, 'mobile-library-active.png');

  // Every detail page is fed by the definition, and opening it writes nothing.
  const detailTargets = ['wfdef_personal-strategist', 'wfdef_curiosity-loop', 'wfdef_quick-wins'];
  for (const id of detailTargets) {
    const def = full.discover.find((d) => d.definitionId === id);
    await goto(mobile, bases.full, `/workflows/${id}`);
    await expectText(mobile, def.label, `detail ${id}`);
    await expectText(mobile, def.summary, `detail ${id} what it does`);
    await expectText(mobile, expectedWhen(def), `detail ${id} when it runs`);
    await expectText(mobile, def.destination === 'inbox' ? 'Inbox → Work' : 'Feed', `detail ${id} destination`);
    await expectText(mobile, def.outcome, `detail ${id} what you get`);
    await expectText(mobile, `Set up ${def.label}`, `detail ${id} CTA`);
    const backHref = await mobile.$eval('a.wf-back', (a) => a.getAttribute('href'));
    assert.equal(backHref, '/workflows', `detail ${id}: back link must return to the library`);

    // Default state: comprehension first, technical detail collapsed.
    const capture = id === 'wfdef_personal-strategist' || id === 'wfdef_curiosity-loop';
    if (capture) await shot(mobile, `mobile-detail-${id.replace('wfdef_', '')}.png`);

    // Technical detail is collapsed: identifier and hash are not in the
    // rendered text until the disclosure is opened.
    const closedText = await bodyText(mobile);
    assert.ok(!closedText.includes(def.skillContentHash), `detail ${id}: hash shown before disclosure`);
    await mobile.evaluate(() => document.querySelector('.wf-detail-tech > summary').click());
    await settle(mobile);
    const openText = await bodyText(mobile);
    assert.ok(openText.includes(def.definitionId), `detail ${id}: identifier missing from technical details`);
    assert.ok(openText.includes(def.skill), `detail ${id}: skill missing from technical details`);
    assert.ok(openText.includes(def.skillVersion), `detail ${id}: version missing from technical details`);
    assert.ok(openText.includes(def.skillContentHash), `detail ${id}: canonical content hash missing`);

    if (def.example) {
      await mobile.evaluate(() => document.querySelector('.wf-detail-example > summary')?.click());
      await settle(mobile);
      await expectText(mobile, def.example, `detail ${id} example`);
    }
    if (id === 'wfdef_personal-strategist') {
      await shot(mobile, 'mobile-detail-personal-strategist-expanded.png');
    }
  }

  // Readiness is observed runtime state, not a hardcoded promise.
  await goto(mobile, bases.full, '/workflows/wfdef_curiosity-loop');
  await expectText(mobile, 'Ready on', 'ready detail');
  await expectText(mobile, "You'll confirm your schedule before anything starts.", 'ready detail');

  // No detail page may have installed anything.
  assert.equal(await rowCount(bases.full), beforeDetails, 'opening detail pages changed installations');
  assert.equal(writes.filter((w) => w.startsWith('mobile')).length, 0, `detail browsing wrote: ${writes.join(', ')}`);

  // The whole curated row is a link: clicking it opens its detail page.
  await goto(mobile, bases.empty, '/workflows');
  await mobile.evaluate(() => {
    const row = [...document.querySelectorAll('a.wf-ready-row')].find((a) => a.textContent.includes('Quick Wins'));
    if (!row) throw new Error('no Quick Wins row');
    row.click();
  });
  await settle(mobile);
  assert.match(mobile.url(), /\/workflows\/wfdef_quick-wins$/);
  await expectText(mobile, 'Set up Quick Wins', 'row link target');

  await mobile.close();
});

test('empty and unavailable libraries stay compact and honest', { skip }, async () => {
  const mobile = await newPage(390, 844, 'mobile-empty');

  await goto(mobile, bases.empty, '/workflows');
  await expectText(mobile, 'Nothing running yet.', 'empty library');
  await expectText(mobile, 'Choose a workflow below', 'empty library');
  await expectText(mobile, 'Anything you scheduled yourself keeps running.', 'empty library independence');
  await shot(mobile, 'mobile-library-empty.png');

  await goto(mobile, bases.offline, '/workflows');
  await expectText(mobile, 'No agent is checking in right now', 'offline library');
  await shot(mobile, 'mobile-library-no-agent.png');

  // Unavailable detail: no false "Ready on" line, an honest path to Settings.
  await goto(mobile, bases.offline, '/workflows/wfdef_curiosity-loop');
  await expectText(mobile, 'No agent is checking in right now.', 'unavailable detail');
  await expectText(mobile, 'Settings', 'unavailable detail path');
  await expectGone(mobile, 'Ready on', 'unavailable detail');
  await expectText(mobile, 'Set up Curiosity', 'unavailable detail CTA');
  await shot(mobile, 'mobile-detail-unavailable.png');

  assert.equal(await rowCount(bases.offline), 0);
  await mobile.close();
});

test('Set up still requires the confirmation flow and authorization', { skip }, async () => {
  const mobile = await newPage(390, 844, 'mobile-setup');
  await goto(mobile, bases.empty, '/workflows/wfdef_curiosity-loop');

  // The detail CTA is only a hand-off; it does not install anything.
  await mobile.evaluate(() => {
    const cta = [...document.querySelectorAll('a')].find((a) => (a.textContent || '').trim() === 'Set up Curiosity');
    if (!cta) throw new Error('no detail CTA');
    cta.click();
  });
  await settle(mobile);
  assert.match(mobile.url(), /\/workflows\/setup\/wfdef_curiosity-loop$/);
  await expectText(mobile, 'Curiosity', 'setup step 1');
  assert.equal(await rowCount(bases.empty), 0, 'setup created an installation before confirmation');

  await clickButton(mobile, 'Continue'); // workflow
  await clickButton(mobile, 'Continue'); // agent (single connected agent is preselected)
  await clickButton(mobile, 'Review');
  await expectText(mobile, 'Confirm the schedule', 'confirmation step');
  assert.equal(await rowCount(bases.empty), 0, 'confirmation step created an installation before authorization');

  // The authorization checkbox gates the only mutating action.
  const gated = await mobile.evaluate(() => {
    const submit = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Set up workflow'));
    return { found: Boolean(submit), disabled: Boolean(submit?.disabled) };
  });
  assert.equal(gated.found, true);
  assert.equal(gated.disabled, true, 'Set up workflow must stay disabled without authorization');
  await shot(mobile, 'mobile-setup-confirm.png');

  await mobile.evaluate(() => {
    const box = document.querySelector('input[type="checkbox"]');
    if (!box) throw new Error('no authorization checkbox');
    box.click();
  });
  await settle(mobile);
  await clickButton(mobile, 'Set up workflow');
  await settle(mobile);
  await waitForServer(bases.empty).catch(() => {});
  const created = await rowCount(bases.empty);
  assert.equal(created, 1, 'authorized setup should create exactly one local installation');
  evidence.checks.push({ installationsAfterAuthorizedSetup: created });

  await mobile.close();
});

test('desktop library and detail keep the same structure', { skip }, async () => {
  const desktop = await newPage(1280, 900, 'desktop');
  await goto(desktop, bases.full, '/workflows');
  const width = await desktop.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(width <= 1280, `desktop library overflows horizontally: ${width}px`);
  await shot(desktop, 'desktop-library.png');

  await goto(desktop, bases.full, '/workflows/wfdef_personal-strategist');
  await expectText(desktop, 'Set up Personal Strategist', 'desktop detail');
  const dWidth = await desktop.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(dWidth <= 1280, `desktop detail overflows horizontally: ${dWidth}px`);
  await shot(desktop, 'desktop-detail-strategist.png');
  await desktop.close();

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`);
  const unexpected = writes.filter((w) => w !== 'mobile-setup POST /api/v1/workflow-installations');
  assert.deepEqual(unexpected, [], `unexpected writes while browsing: ${unexpected.join('\n')}`);
});
