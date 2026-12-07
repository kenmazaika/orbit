#!/usr/bin/env node
// Landing-page screenshots, rendered from the real application.
//
// The marketing page needs four mobile screenshots. Fabricating them (HTML
// mock-ups, AI images, cropped desktop shots) is not allowed, so this script
// does the honest thing instead:
//
//   1. builds a *synthetic demonstration workspace* through the real object
//      handler — no fixture JSON handed to React, no mocked API responses, no
//      private data. Every write goes through the same functions the API and
//      the bridge call;
//   2. serves the production React build (`react/dist`) plus `/api/v1` over the
//      node:sqlite D1 shim, exactly like `scripts/feedback-preview.mjs`;
//   3. drives headless Chrome at ~390 CSS px in mobile mode, waits for the real
//      components to paint, and captures the four surfaces;
//   4. encodes the captures to optimised WebP at 2x DPR and writes them, with a
//      manifest of intrinsic sizes, into `react/public/screens/` so Vite copies
//      them into `react/dist` on the next build.
//
// The four screens tell one story, in the order the page uses them:
//
//   Feed      a dispatch the agent wrote while you were asleep (discovery)
//   Inbox     the decision that dispatch raises (attention)
//   Work      that decision, moved to Work, mid-plan (progress)
//   Artifact  the brief the work produced, revised after your feedback
//
// Refresh after a product change:
//
//   node scripts/landing-screens.mjs --build      # rebuild react, re-capture, re-encode
//   node scripts/bundle-react-prod-assets.mjs     # inline dist into the worker bundle
//
// Usage:
//   node scripts/landing-screens.mjs [--build] [--out <dir>] [--port 4402]
//                                    [--width 390] [--height 760] [--dpr 2]
//                                    [--png <dir>]
//
// Everything is local: no network, no account, no deployment.

import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const OUT = arg('out', join(ROOT, 'react', 'public', 'screens'));
const PNG_DIR = arg('png', '');
const PORT = Number(arg('port', '4402'));
const WIDTH = Number(arg('width', '390'));
const HEIGHT = Number(arg('height', '760'));
const DPR = Number(arg('dpr', '2'));
const ORIGIN = `http://127.0.0.1:${PORT}`;

// A workspace id that cannot be confused with a real one.
const WORKSPACE = { id: 'ws_orbit_demo', slug: 'orbit-demo', name: 'Orbit demo' };

const imp = (rel) => import(new URL(rel, import.meta.url).href);

function buildReact() {
  process.stderr.write('building the React app…\n');
  execFileSync('node', [join(ROOT, 'scripts', 'build-react-content.mjs')], { cwd: ROOT, stdio: 'inherit' });
  execFileSync('npm', ['--prefix', join(ROOT, 'react'), 'run', 'build'], { cwd: ROOT, stdio: 'inherit' });
}

if (flag('build') || !existsSync(join(DIST, 'index.html'))) buildReact();

const { makeDb } = await imp('../tests/objects/d1-shim.mjs');
const svc = await imp('../worker/objects/service.ts');
const work = await imp('../worker/objects/work.ts');
const { handleObjectsApi } = await imp('../worker/objects/api.ts');
const { first } = await imp('../worker/objects/repo.ts');

const db = makeDb();
await svc.ensureWorkspace(db, WORKSPACE);
const principal = svc.userPrincipal(WORKSPACE.id);

const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_WORK_EXPLORE: 'true' };
const hours = (n) => new Date(Date.now() - n * 3600_000).toISOString();

// The HTTP server is not listening yet while seeding, so this calls the same
// entry point `/api/v1/*` uses, skipping only the socket. Routes, auth context
// and persistence are the product's own.
async function call(path, { method = 'GET', body } = {}) {
  const url = new URL(ORIGIN + '/api/v1' + path);
  const request = new Request(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handleObjectsApi(request, env, url, { authed: true, principal });
  if (!res) throw new Error(`${method} ${path} -> no handler`);
  let parsed = null;
  try { parsed = await res.clone().json(); } catch { /* empty body */ }
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

/* The demonstration content. Ordinary work an agent plausibly finished
   overnight; no metric, control or status that the product does not have. */

const DISPATCHES = [
  {
    slug: 'competitor-pricing-changes',
    title: 'Three competitors changed their pricing this week',
    summary: 'Northwind and Meridian both raised the price of a seat. Halyard removed seats altogether and moved to usage, which is the change that actually touches us.',
    tags: ['Research'],
    publishedAt: hours(5),
    content: [
      '## What changed',
      '',
      '- **Northwind** raised the seat price by 12% on new contracts. Existing accounts renew at the old price until their next renewal.',
      '- **Meridian** raised seats by 18% and dropped the monthly plan. Annual only, from January.',
      '- **Halyard** removed seats completely. It now charges per 1,000 runs, with the first 20,000 included.',
      '',
      '## What is behind it',
      '',
      'The first two are repricing demand they already have. Halyard is doing something',
      'different: it prices the work rather than the person, so a team that runs its',
      'agents hard pays more than a team that does not.',
      '',
      '## What I would do',
      '',
      'Hold the seat price for now. The Halyard change is the one worth answering,',
      'because it is the only one of the three a buyer can compare directly against our',
      'annual tier.',
    ].join('\n'),
  },
  {
    slug: 'churn-interviews-second-week',
    title: 'Churn interviews: people leave in the second week',
    summary: 'Six interviews, one pattern. Nobody leaves because the first session failed; they leave because the second one never happened.',
    tags: ['Research'],
    publishedAt: hours(74),
    content: [
      '## The pattern',
      '',
      'Every account that churned last quarter set up on day one and came back on day',
      'two. Most of them did not come back on day nine.',
      '',
      '## Why',
      '',
      'The first session is a guided tour. The second session is the account on its own,',
      'and that is where the product has to be legible without an audience.',
      '',
      '## Next',
      '',
      'Ship one thing that makes the second session obvious, and measure the week-two',
      'return rate before shipping anything else.',
    ].join('\n'),
  },
];

const INBOX = [
  {
    type: 'message',
    title: 'Halyard changed its pricing page again overnight',
    summary: 'The per-run price dropped from $0.40 to $0.32 and the included volume doubled. Same page, new numbers.',
    label: 'Update',
    body: 'Same page, new numbers. The included volume doubled to 20,000 runs, and the price per 1,000 runs after that dropped to $0.32.',
    details: {
      why: 'It makes the usage comparison sharper than the one in this morning\u2019s dispatch.',
    },
  },
  {
    type: 'decision',
    title: 'Decide how we answer the seat-price increase',
    summary: 'Northwind and Meridian both raised seats. Halyard went usage-based, and that is the comparison a buyer will make against our annual tier.',
    label: 'Decision',
    body: 'Two of the three raised the price of a seat. Halyard removed seats and now charges per 1,000 runs — closer to our annual tier than anything else on the market.',
    choices: ['Hold the seat price', 'Add a usage tier', 'Something else'],
    instruction: 'Add what should change',
    details: {
      why: 'A usage tier is the only move that answers Halyard directly, and it is the one a buyer can compare without asking us a question.',
      goal: 'Pick a position before the January renewal window opens.',
      effort: 'A pricing page and one billing change. No new product surface.',
      expected: 'A table a buyer can read in ten seconds: seats, runs, and what each costs at their size.',
      next_steps: ['Confirm the revenue split by quarter', 'Draft the position', 'Review it with the team'],
    },
  },
];

async function seedFrontOfHouse() {
  for (const d of DISPATCHES) {
    await call('/dispatches', { method: 'POST', body: { slug: d.slug, title: d.title, summary: d.summary, content: d.content, tags: d.tags } });
    await call(`/dispatches/${d.slug}/publish`, { method: 'POST', body: { published_at: d.publishedAt } });
  }
  const items = [];
  for (const item of INBOX) {
    const made = await call('/inbox', { method: 'POST', body: item });
    items.push(made.item);
  }
  return items;
}

/* The artifact the Work session produces, written through the same service
   functions the API uses (createObject / createRevision / appendMessage). */
async function seedArtifact() {
  const art = await svc.createObject(db, principal, {
    kind: 'orbit.artifact',
    title: 'Pricing position: hold seats, add a usage tier',
    externalId: 'pricing-position',
    data: { canonical_path: 'drafts/pricing-position.md' },
  });
  const body = (withOpenQuestion) => [
    '# Pricing position: hold seats, add a usage tier',
    '',
    'Northwind and Meridian raised the price of a seat. Halyard removed seats and',
    'prices the work instead. Answering the first two with a price change would',
    'answer the wrong question.',
    '',
    '## The position',
    '',
    'Hold the seat price for existing accounts through the January renewals. Add a',
    'usage tier above 20,000 runs a month, priced under Halyard, for teams that run',
    'agents continuously.',
    '',
    '## Why not raise seats',
    '',
    'A seat increase is visible to every customer on the same day and buys one',
    'quarter of margin. A usage tier is visible only to the accounts that need it,',
    'and it is the one line a buyer can put next to Halyard without asking us.',
    '',
    '## What it costs us',
    '',
    'Roughly 4% of revenue moves from seats to usage at current volumes, and the',
    'accounts that move are the ones already running the most work. That is the',
    'trade: less predictable revenue, in exchange for the comparison we lose today.',
    '',
    '## What has to be true before January',
    '',
    '1. One billing change: metered runs, billed monthly.',
    '2. A pricing page with three rows: seats, runs, and both together.',
    '3. A decision on accounts already over 20,000 runs.',
    withOpenQuestion ? '4. A note to the twelve accounts that cross the cap today.' : '',
  ].join('\n');

  await svc.createRevision(db, principal, art.id, { content: body(false), source: 'agent', actor: 'orbit-agent', createdAt: hours(30) });
  await svc.createRevision(db, principal, art.id, { content: body(false), source: 'agent', actor: 'orbit-agent', createdAt: hours(26) });
  await svc.createRevision(db, principal, art.id, { content: body(true), source: 'agent', actor: 'orbit-agent', createdAt: hours(1.15) });

  await svc.appendMessage(db, principal, art.id, {
    role: 'user',
    text: 'Cut the market-context section — I already know what they did. Keep the trade-off paragraph, it is the only part I had to think about.',
    createdAt: hours(1.4),
  });
  await svc.appendMessage(db, principal, art.id, {
    role: 'agent',
    text: 'Cut the context section and gave the trade-off its own heading. V3 is the position, the cost to us, and what has to be true before January.',
    createdAt: hours(1.3),
  });
  await svc.appendMessage(db, principal, art.id, {
    role: 'user',
    text: 'What happens to the accounts already over 20,000 runs today?',
    createdAt: hours(0.7),
  });
  await svc.appendMessage(db, principal, art.id, {
    role: 'agent',
    text: 'Twelve accounts. Nine stay under the new cap; the other three move up about $400 a month. V3 records the decision and the note to those twelve, rather than guessing at an answer.',
    createdAt: hours(0.5),
  });
  return art;
}

/* --------------------------------------------------------------- serving -- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
  '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  let file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) { res.writeHead(403).end('forbidden'); return; }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(readFileSync(file));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, ORIGIN);
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const payload = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        ...(payload ? { body: payload, duplex: 'half' } : {}),
      });
      const response = await handleObjectsApi(request, env, url, { authed: true, principal });
      if (!response) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}'); return; }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`landing-screens stack error: ${e?.stack || e?.message || e}`);
  }
});

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
process.stderr.write(`synthetic workspace "${WORKSPACE.id}" on ${ORIGIN}\n`);

/* -------------------------------------------------------------- capture --- */

const puppeteer = (await import('puppeteer-core')).default;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--font-render-hinting=none'],
});

const shots = [];

async function capture({ name, path, waitFor, prepare, scroll = 'top', anchor, anchorOffset = 0 }) {
  const page = await browser.newPage();
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: DPR, isMobile: true, hasTouch: true });
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(ORIGIN + path, { waitUntil: 'networkidle0', timeout: 30000 });
  if (waitFor) await page.waitForSelector(waitFor, { visible: true, timeout: 15000 });
  if (prepare) await prepare(page);
  // Let webfonts settle and any transition finish before the shutter.
  await page.evaluate(() => document.fonts?.ready);
  // The app manages its own scroll containers (the Work thread follows the
  // conversation, the chat sheet follows the newest turn). Put them where the
  // product would put them on open, rather than where the last render left them.
  await page.evaluate((where) => {
    const scrollers = [document.scrollingElement, ...document.querySelectorAll('*')]
      .filter((el) => el && el.scrollHeight > el.clientHeight + 4 && el !== document.documentElement);
    for (const el of scrollers) el.scrollTop = where === 'bottom' ? el.scrollHeight : 0;
    window.scrollTo(0, 0);
  }, scroll);
  if (anchor) {
    // Put a specific element at a known offset inside its own scroll container,
    // the way the screen would sit while you are reading it.
    await page.evaluate(({ sel, offset }) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`anchor not found: ${sel}`);
      let p = el.parentElement;
      while (p) {
        const style = getComputedStyle(p);
        if (/(auto|scroll)/.test(style.overflowY) && p.scrollHeight > p.clientHeight + 4) break;
        p = p.parentElement;
      }
      const scroller = p || document.scrollingElement;
      scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
    }, { sel: anchor, offset: anchorOffset });
  }
  await new Promise((r) => setTimeout(r, 350));
  const png = await page.screenshot({ type: 'png', fullPage: false });
  const meta = await page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    scrollWidth: document.documentElement.scrollWidth,
    title: document.title,
  }));
  shots.push({ name, path, png, meta, errors });
  await page.close();
  process.stderr.write(`captured ${name} (${meta.scrollWidth > WIDTH ? 'HORIZONTAL OVERFLOW' : 'no overflow'}, ${meta.scrollHeight}px tall)\n`);
}

try {
  // Phase 1 — the state a visitor would find on opening the app in the morning.
  const items = await seedFrontOfHouse();
  await capture({ name: 'feed', path: '/', waitFor: '.fd-title' });
  await capture({ name: 'inbox', path: '/inbox', waitFor: '.ib-title' });

  // Phase 2 — the decision is moved to Work through the same seam the Inbox
  // button calls, the agent reports a plan and its progress, and the brief
  // comes back to you for a revision.
  const decisionItem = items.find((i) => i.type === 'decision') || items[0];
  const itemKey = decisionItem.orbit_id || decisionItem.id;
  const moved = await call(`/inbox/${encodeURIComponent(itemKey)}/move-to-work`, {
    method: 'POST',
    body: { choices: ['Add a usage tier'], instruction: 'Draft the position and show me what it costs us.' },
  });
  const workId = moved.workId || moved.work?.id;
  if (!workId) throw new Error(`move-to-work returned no work id: ${JSON.stringify(moved)}`);

  const pending = await first(db,
    `SELECT a.id FROM obj_agent_actions a
       JOIN obj_objects o ON o.id = a.object_id
      WHERE o.external_id = ? AND o.kind = 'orbit.work' AND o.workspace_id = ?
        AND a.status = 'pending'
      ORDER BY a.created_at ASC LIMIT 1`, workId, WORKSPACE.id);
  const claimed = pending ? await svc.claimAction(db, principal, pending.id, 'orbit-bridge') : null;
  if (!claimed?.ok) throw new Error(`could not claim the work action: ${JSON.stringify(claimed)}`);

  await work.applyAgentResult(db, principal, workId, {
    actionId: pending.id,
    token: claimed.token,
    state: 'working',
    plan: {
      goal: 'Decide whether a usage tier beats holding the seat price.',
      rationale: 'The comparison only means something against our own revenue mix, so the plan starts with our numbers.',
      steps: [
        { title: 'Collect the three pricing pages', detail: 'Northwind, Meridian and Halyard, captured this morning.', status: 'done' },
        { title: 'Diff what changed against last quarter', detail: 'Two seat increases, one move to usage pricing.', status: 'done' },
        { title: 'Pull our revenue split by quarter', detail: 'Seats and overage, four quarters back.', status: 'done' },
        { title: 'Draft the position with you', detail: 'Needs your call on accounts already above 20,000 runs.', status: 'active' },
      ],
    },
    reply: [
      'All three pages are collected and diffed: Northwind is up 12% on seats, Meridian up 18% and annual only, and Halyard has dropped seats for $0.32 per 1,000 runs. Overage has doubled in two quarters, and the draft position is in the artifact.',
    ].join('\n'),
  });

  // A name for the session, the way a person would rename it in the thread once
  // the work is under way. The Inbox decision stays as the genesis line.
  const sessionRow = await first(db,
    `SELECT id FROM obj_objects WHERE external_id = ? AND kind = 'orbit.work' AND workspace_id = ?`,
    workId, WORKSPACE.id);
  if (sessionRow) await svc.updateObject(db, principal, sessionRow.id, { title: 'Pricing position for January' });

  const art = await seedArtifact();

  await capture({ name: 'work', path: `/work/${encodeURIComponent(workId)}`, waitFor: '.wplan-steps', anchor: '.wplan', anchorOffset: 92 });
  await capture({
    name: 'artifact',
    path: `/artifacts/${encodeURIComponent(art.id)}`,
    waitFor: '.artifact-page',
    prepare: async (page) => {
      // Open the real conversation sheet rather than posing a fake one.
      const fab = await page.$('.convo-fab');
      if (!fab) throw new Error('artifact chat affordance not found');
      await fab.click();
      await page.waitForSelector('.convo-list .bubble', { visible: true, timeout: 10000 });
      await new Promise((r) => setTimeout(r, 400));
    },
    scroll: 'bottom',
  });
} finally {
  await browser.close();
  server.close();
}

/* --------------------------------------------------------------- encoding -- */

let sharp = null;
try { sharp = (await import('sharp')).default; } catch { /* optional */ }

mkdirSync(OUT, { recursive: true });
if (PNG_DIR) mkdirSync(PNG_DIR, { recursive: true });

const pngSize = (png) => {
  const buf = Buffer.isBuffer(png) ? png : Buffer.from(png);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
};
const manifest = {};

for (const shot of shots) {
  const ext = sharp ? 'webp' : 'png';
  const bytes = sharp
    ? await sharp(shot.png).webp({ quality: 82, effort: 6 }).toBuffer()
    : shot.png;
  writeFileSync(join(OUT, `${shot.name}-${WIDTH}.${ext}`), bytes);
  if (PNG_DIR) writeFileSync(join(PNG_DIR, `${shot.name}-${WIDTH}.png`), shot.png);
  const px = pngSize(shot.png);
  manifest[shot.name] = {
    src: `/screens/${shot.name}-${WIDTH}.${ext}`,
    width: Math.round(px.width / DPR),
    height: Math.round(px.height / DPR),
    pixelWidth: px.width,
    pixelHeight: px.height,
    bytes: bytes.length,
    dpr: DPR,
    capturedAt: new Date().toISOString(),
  };
}

writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
  generatedAt: new Date().toISOString(),
  viewport: { width: WIDTH, height: HEIGHT, dpr: DPR },
  workspace: WORKSPACE.id,
  screens: manifest,
}, null, 2) + '\n');

const summary = {
  ok: true,
  out: OUT,
  viewport: { width: WIDTH, height: HEIGHT, dpr: DPR },
  screens: shots.map((s) => ({
    name: s.name,
    path: s.path,
    kb: Math.round((manifest[s.name]?.bytes || 0) / 1024),
    overflowX: s.meta.scrollWidth > WIDTH,
    scrollHeight: s.meta.scrollHeight,
    errors: s.errors,
  })),
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
