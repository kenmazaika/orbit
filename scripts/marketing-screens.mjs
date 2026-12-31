#!/usr/bin/env node
// Canonical screenshots, rendered from the real application.
//
// This is the only screenshot pipeline the product needs. It produces:
//
//   * the four marketing screenshots the public landing page uses, as
//     optimised WebP with intrinsic sizes (`react/public/screens/`);
//   * the in-product evidence screenshots the report uses for the workflow
//     surfaces, as optimised WebP with intrinsic sizes (`docs/screenshots/`).
//
// Fabricating them (HTML mock-ups, AI images, cropped desktop shots) is not
// allowed, so the script does the honest thing instead:
//
//   1. builds a *synthetic demonstration workspace* through the real object
//      handler — no fixture JSON handed to React, no mocked API responses, no
//      private data. Every write goes through the same functions the API and
//      the bridge call;
//   2. serves the production React build (`react/dist`) plus `/api/v1` over the
//      node:sqlite D1 shim, exactly like `scripts/feedback-preview.mjs`;
//   3. drives headless Chrome at 390 CSS px in mobile mode with the clock
//      frozen at a fixed instant, so two runs render the same content;
//   4. encodes the captures to optimised WebP at 2x DPR and writes them, with a
//      manifest of intrinsic sizes and content hashes.
//
// The four marketing screens tell one story, in the order the landing page uses
// them:
//
//   Feed      a dispatch the agent wrote while you were asleep (discovery)
//   Inbox     the decision that dispatch raises (attention)
//   Work      that decision, moved to Work, mid-plan (progress)
//   Artifact  the brief the work produced, revised after your feedback
//
// Refresh after a product change:
//
//   npm run screens        # capture, encode, then rebuild react/dist and the
//                          # worker's react-prod bundle from the new images
//
// The build order matters: `--build` renders the app from react/dist, so the
// captures are encoded into react/public/screens *after* that build. Rebuilding
// and re-bundling at the end is what keeps dist/screens and
// worker/react-prod-assets.generated.js from carrying the previous images.
//
// Usage:
//   node scripts/marketing-screens.mjs [--build] [--out <dir>] [--evidence <dir>]
//                                      [--port 4402] [--width 390] [--height 760]
//                                      [--dpr 2] [--png <dir>] [--only <name,...>]
//
// Everything is local: no network, no account, no deployment.

import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
const EVIDENCE_OUT = arg('evidence', join(ROOT, 'docs', 'screenshots'));
const PNG_DIR = arg('png', '');
const ONLY = arg('only', '') ? new Set(arg('only', '').split(',').map((s) => s.trim()).filter(Boolean)) : null;
const PORT = Number(arg('port', '4402'));
const WIDTH = Number(arg('width', '390'));
const HEIGHT = Number(arg('height', '760'));
const DPR = Number(arg('dpr', '2'));
const ORIGIN = `http://127.0.0.1:${PORT}`;

// A workspace id that cannot be confused with a real one.
const WORKSPACE = { id: 'ws_orbit_demo', slug: 'orbit-demo', name: 'Orbit demo' };

// The instant the demonstration workspace is anchored to. Seeded timestamps
// are relative to it, so relative labels ("5 hr ago", "2 days ago") render the
// same on every run. It is captured once at process start; the freshness rules
// the products use are wall-clock based, so the seed has to move with them.
const SEED_NOW = Date.now();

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
const { syncWorkflows } = await imp('../worker/objects/workflows.ts');
// The shipped WORKFLOW_CATALOG is intentionally empty since the Daily Report
// sprint retired the default proactive workflows. The workflow evidence shots
// still exercise the generic installation state machine, so this process-local
// fixture populates the catalog the same way scripts/matrix-stack.mjs and the
// workflow-installation tests do. Nothing retired ships in the product.
const { seedWorkflowCatalog: installWorkflowCatalogFixture } = await imp('../tests/objects/fixtures/workflow-catalog-fixture.mjs');

const BRIDGE_TOKEN = 'screenshot-pipeline-local-token';

// One local stack = one synthetic workspace database + the real object handler
// behind a static server. The evidence pass uses a second, agentless stack so
// the library's "no agent has checked in" state is observed, not posed.
async function newStack(port) {
  const database = makeDb();
  await svc.ensureWorkspace(database, WORKSPACE);
  const stack = {
    db: database,
    principal: svc.userPrincipal(WORKSPACE.id),
    origin: `http://127.0.0.1:${port}`,
    env: null,
    server: null,
  };
  stack.env = {
    ORBIT_OBJECTS_DB: database,
    ORBIT_STORAGE_ARTIFACTS: 'objects',
    ORBIT_WORK_EXPLORE: 'true',
    // No static bridge token here: the demonstration agent authenticates with a
    // row in obj_api_tokens for THIS workspace, exactly like a paired bridge.
  };
  return stack;
}
const hours = (n) => new Date(SEED_NOW - n * 3600_000).toISOString();

// The HTTP server is not listening yet while seeding, so this calls the same
// entry point `/api/v1/*` uses, skipping only the socket. Routes, auth context
// and persistence are the product's own.
async function call(stack, path, { method = 'GET', body, token, authed = true } = {}) {
  const url = new URL(stack.origin + '/api/v1' + path);
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const request = new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handleObjectsApi(request, stack.env, url, { authed, principal: stack.principal });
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

async function seedFrontOfHouse(stack) {
  for (const d of DISPATCHES) {
    await call(stack, '/dispatches', { method: 'POST', body: { slug: d.slug, title: d.title, summary: d.summary, content: d.content, tags: d.tags } });
    await call(stack, `/dispatches/${d.slug}/publish`, { method: 'POST', body: { published_at: d.publishedAt } });
  }
  const items = [];
  for (const item of INBOX) {
    const made = await call(stack, '/inbox', { method: 'POST', body: item });
    items.push(made.item);
  }
  return items;
}

/* The artifact the Work session produces, written through the same service
   functions the API uses (createObject / createRevision / appendMessage). */
async function seedArtifact(stack) {
  const { db, principal } = stack;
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

/* --------------------------------------------------------- workflow seed -- */

// Demonstration versions and content hashes for the synthetic agent's skill
// catalog. They are computed deterministically so technical details are stable;
// they describe the demo workspace, not a real installation.
const SKILLS = [
  { skill: 'personal-strategist', label: 'Personal Strategist', version: '1.4.0', description: 'Daily read on where attention matters most.' },
  { skill: 'curiosity-loop', label: 'Curiosity Loop', version: '1.2.0', description: 'Follow one open question each day and bring back sources.' },
  { skill: 'quick-wins', label: 'Quick Wins', version: '1.1.0', description: 'One small improvement worth shipping today.' },
  { skill: 'papercut-finder', label: 'Papercut Finder', version: '1.3.0', description: 'Weekly scan for small recurring friction.' },
].map((s) => ({
  ...s,
  contentHash: `sha256:${createHash('sha256').update(`${s.skill}@${s.version}`).digest('hex')}`,
}));

// The agent's catalog sync, called exactly as the bridge calls it.
async function seedWorkflowCatalog(stack) {
  const body = {
    complete: true,
    workflows: SKILLS.map((s) => ({
      skill: s.skill,
      workflow: 'explore',
      label: s.label,
      description: s.description,
      path: `skills/${s.skill}`,
      resultKind: 'other',
      version: s.version,
      contentHash: s.contentHash,
    })),
  };
  const res = await syncWorkflows(stack.db, stack.principal, body);
  const parsed = await res.json();
  if (!res.ok) throw new Error(`catalog sync failed: ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

const NEXT_RUN = new Date(SEED_NOW);
NEXT_RUN.setUTCDate(NEXT_RUN.getUTCDate() + 1);
NEXT_RUN.setUTCHours(15, 30, 0, 0); // 07:30 America/Los_Angeles (PST)

async function createInstallation(stack, definitionId, overrides = {}) {
  const made = await call(stack, '/workflow-installations', {
    method: 'POST',
    body: {
      definitionId,
      runnerId: 'openclaw',
      authorized: true,
      timezone: 'America/Los_Angeles',
      ...overrides,
    },
  });
  return made.installation;
}

async function verifyInstallation(stack, installation, evidence) {
  const skill = SKILLS.find((s) => installation.workflowDefinitionId?.includes(s.skill))
    || SKILLS.find((s) => evidence.skillContentHash === s.contentHash);
  const made = await call(stack, `/workflow-installations/${installation.id}/verify`, {
    method: 'POST',
    token: BRIDGE_TOKEN,
    authed: false,
    body: {
      runtimeKind: 'openclaw',
      skillPresent: true,
      skillVersion: skill?.version || '1.0.0',
      skillContentHash: skill?.contentHash || null,
      schedulePresent: true,
      scheduleEnabled: true,
      runtimeJobId: 'cron_job_7f21',
      lastStatus: 'ok',
      lastResult: 'published',
      lastDelivery: 'delivered',
      scheduleTimezone: 'America/Los_Angeles',
      ...evidence,
    },
  });
  return made.installation;
}

// One active, one diverged, one paused, one left uninstalled — the four states
// the library and detail page must show, produced by the real state machine.
// The hosted edition grants an agent token when the bridge pairs. This is the
// local equivalent: the same token table the real `agentPrincipal()` reads, so
// workflow verification and readiness are attributed to a real runner identity
// in the demonstration workspace.
async function grantAgentToken(stack) {
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(BRIDGE_TOKEN)))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  stack.db.raw.prepare(`INSERT OR REPLACE INTO obj_api_tokens
    (id, workspace_id, name, token_hash, scopes, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run('openclaw', WORKSPACE.id, 'Orbit bridge', hash, 'agent,artifacts', new Date(SEED_NOW).toISOString());
  // Liveness is a separate, host-edition table in the shared schema. The agent
  // is about to authenticate below; stamping it here is the same signal.
  stack.db.raw.prepare(`INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(runner_id) DO UPDATE SET
      workspace_id = excluded.workspace_id, name = excluded.name,
      last_used_at = excluded.last_used_at`)
    .run('openclaw', WORKSPACE.id, 'Orbit bridge', new Date(SEED_NOW).toISOString());
}

async function seedWorkflows(stack) {
  // Fixture definitions only for the offline demo stack, never product state.
  installWorkflowCatalogFixture();
  await grantAgentToken(stack);
  // The agent authenticates once; that request is the liveness evidence the
  // setup flow and the library readiness line check.
  await call(stack, '/workflow-installations', { token: BRIDGE_TOKEN, authed: false });
  await call(stack, '/connections/readiness', {
    method: 'POST',
    token: BRIDGE_TOKEN,
    authed: false,
    body: {
      at: new Date(SEED_NOW).toISOString(),
      install: 'service',
      install_detail: { supervisor: 'systemd-user', linger: true, reboot_verified: true },
      workflows: SKILLS.length,
      checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
    },
  });
  await seedWorkflowCatalog(stack);

  const strategist = await createInstallation(stack, 'wfdef_personal-strategist', {
    frequency: 'daily', time: '07:30', focus: 'the launch plan and the two open hires',
  });
  await verifyInstallation(stack, strategist, {
    scheduleCron: '30 7 * * *',
    nextRunAt: NEXT_RUN.toISOString(),
    lastRunAt: hours(24),
    lastStatus: 'ok',
    lastResult: 'published',
  });

  const quickWins = await createInstallation(stack, 'wfdef_quick-wins', {
    frequency: 'daily', time: '09:00',
  });
  await verifyInstallation(stack, quickWins, {
    // The native job drifted to 07:30; Orbit still wants 09:00.
    scheduleCron: '30 7 * * *',
    nextRunAt: hours(-12),
    lastRunAt: hours(6),
    lastStatus: 'error',
    lastError: 'model provider returned 429 after 3 attempts',
    lastResult: null,
  });

  const papercut = await createInstallation(stack, 'wfdef_papercut-finder', {
    frequency: 'weekly', weekday: 1, time: '09:00',
  });
  await call(stack, `/workflow-installations/${papercut.id}`, { method: 'PATCH', body: { paused: true } });
  await verifyInstallation(stack, papercut, {
    scheduleCron: '0 9 * * 1',
    scheduleEnabled: false,
    nextRunAt: null,
    lastRunAt: hours(72),
    lastStatus: 'ok',
    lastResult: 'abstained',
    runtimeJobId: 'cron_job_91ab',
  });

  // Curiosity Loop is intentionally left uninstalled: its detail page is the
  // "available on your agent, Set up" state.
  return { strategist, quickWins, papercut };
}

// An agentless workspace: catalog synced, no runner has ever authenticated.
async function seedAgentless(stack) {
  await seedWorkflowCatalog(stack);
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

function startServer(stack) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, stack.origin);
      if (url.pathname.startsWith('/api/v1')) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const payload = chunks.length ? Buffer.concat(chunks) : undefined;
        const request = new Request(url, {
          method: req.method,
          headers: req.headers,
          ...(payload ? { body: payload, duplex: 'half' } : {}),
        });
        const response = await handleObjectsApi(request, stack.env, url, { authed: true, principal: stack.principal });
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
      res.end(`screenshot stack error: ${e?.stack || e?.message || e}`);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(new URL(stack.origin).port), '127.0.0.1', () => resolve(server));
  });
}

/* -------------------------------------------------------------- capture --- */

const puppeteer = (await import('puppeteer-core')).default;
// An explicit profile directory, removed in the finally block: an interrupted
// run must not leave a Chrome profile behind in the scratch area.
const PROFILE = mkdtempSync(join(tmpdir(), 'orbit-screens-profile-'));
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: PROFILE,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--font-render-hinting=none'],
});

const shots = [];

async function capture(stack, { name, surface = 'evidence', path, route = path, waitFor, prepare, scroll = 'top', anchor, anchorOffset = 0 }) {
  const page = await browser.newPage();
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: DPR, isMobile: true, hasTouch: true });
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.emulateTimezone('America/Los_Angeles');
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(stack.origin + path, { waitUntil: 'networkidle0', timeout: 30000 });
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
  shots.push({ name, surface, path, route, png, meta, errors });
  await page.close();
  process.stderr.write(`captured ${name} (${meta.scrollWidth > WIDTH ? 'HORIZONTAL OVERFLOW' : 'no overflow'}, ${meta.scrollHeight}px tall)\n`);
}

const stacks = [];

async function shot(stack, spec) {
  if (ONLY && !ONLY.has(spec.name)) return;
  await capture(stack, spec);
}

const openChat = async (page) => {
  const fab = await page.$('.convo-fab');
  if (!fab) throw new Error('artifact chat affordance not found');
  await fab.click();
  await page.waitForSelector('.convo-list .bubble', { visible: true, timeout: 10000 });
  await new Promise((r) => setTimeout(r, 400));
};

const toConfirmStep = async (page) => {
  for (const label of ['Continue', 'Continue', 'Review']) {
    const clicked = await page.evaluate((text) => {
      const button = [...document.querySelectorAll('button.wf-btn')]
        .find((b) => b.textContent.trim() === text && !b.disabled);
      if (!button) return false;
      button.click();
      return true;
    }, label);
    if (!clicked) throw new Error(`setup: could not click ${label}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  await page.waitForSelector('.wf-panel', { visible: true, timeout: 10000 });
};

try {
  const main = await newStack(PORT);
  stacks.push(main);
  process.stderr.write(`synthetic workspace "${WORKSPACE.id}" on ${main.origin}\n`);

  // Phase 1 — the state a visitor would find on opening the app in the morning.
  const items = await seedFrontOfHouse(main);
  await seedWorkflows(main);
  main.server = await startServer(main);

  await shot(main, { name: 'feed', surface: 'marketing', path: '/', waitFor: '.fd-title' });
  await shot(main, { name: 'inbox', surface: 'marketing', path: '/inbox', waitFor: '.ib-title' });

  // Phase 2 — the decision is moved to Work through the same seam the Inbox
  // button calls, the agent reports a plan and its progress, and the brief
  // comes back to you for a revision.
  const decisionItem = items.find((i) => i.type === 'decision') || items[0];
  const itemKey = decisionItem.orbit_id || decisionItem.id;
  const moved = await call(main, `/inbox/${encodeURIComponent(itemKey)}/move-to-work`, {
    method: 'POST',
    body: { choices: ['Add a usage tier'], instruction: 'Draft the position and show me what it costs us.' },
  });
  const workId = moved.workId || moved.work?.id;
  if (!workId) throw new Error(`move-to-work returned no work id: ${JSON.stringify(moved)}`);

  const pending = await first(main.db,
    `SELECT a.id FROM obj_agent_actions a
       JOIN obj_objects o ON o.id = a.object_id
      WHERE o.external_id = ? AND o.kind = 'orbit.work' AND o.workspace_id = ?
        AND a.status = 'pending'
      ORDER BY a.created_at ASC LIMIT 1`, workId, WORKSPACE.id);
  const claimed = pending ? await svc.claimAction(main.db, main.principal, pending.id, 'orbit-bridge') : null;
  if (!claimed?.ok) throw new Error(`could not claim the work action: ${JSON.stringify(claimed)}`);

  await work.applyAgentResult(main.db, main.principal, workId, {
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
  const sessionRow = await first(main.db,
    `SELECT id FROM obj_objects WHERE external_id = ? AND kind = 'orbit.work' AND workspace_id = ?`,
    workId, WORKSPACE.id);
  if (sessionRow) await svc.updateObject(main.db, main.principal, sessionRow.id, { title: 'Pricing position for January' });

  const art = await seedArtifact(main);

  await shot(main, { name: 'work', surface: 'marketing', route: '/work/:workId', path: `/work/${encodeURIComponent(workId)}`, waitFor: '.plan-steps', anchor: '.plan', anchorOffset: 92 });
  await shot(main, { name: 'artifact', surface: 'marketing', route: '/artifacts/pricing-position', path: `/artifacts/${encodeURIComponent(art.id)}`, waitFor: '.artifact-page', prepare: openChat, scroll: 'bottom' });

  // The workflow surfaces the report shows: an active library, an active
  // detail page, an available-but-uninstalled detail page, the authorization
  // step, and the create-a-workflow guide.
  await shot(main, { name: 'workflows-library', path: '/workflows', waitFor: '.wf-ready-row' });
  await shot(main, { name: 'workflow-detail-active', path: '/workflows/wfdef_personal-strategist', waitFor: '.wf-detail-title' });
  await shot(main, { name: 'workflow-detail-available', path: '/workflows/wfdef_curiosity-loop', waitFor: '.wf-detail-title' });
  await shot(main, { name: 'workflow-setup-confirm', path: '/workflows/setup/wfdef_curiosity-loop', waitFor: '.wf-steps', prepare: toConfirmStep });
  await shot(main, { name: 'workflow-create-guide', path: '/workflows/guide', waitFor: '.wf-wrap' });

  // The same library and detail page when no agent has ever checked in: a real
  // runtime state, not a posed banner.
  const agentless = await newStack(PORT + 1);
  stacks.push(agentless);
  await seedAgentless(agentless);
  agentless.server = await startServer(agentless);
  await shot(agentless, { name: 'workflows-library-no-agent', path: '/workflows', waitFor: '.wf-ready-row' });
  await shot(agentless, { name: 'workflow-detail-no-agent', path: '/workflows/wfdef_personal-strategist', waitFor: '.wf-detail-title' });
} finally {
  await browser.close();
  rmSync(PROFILE, { recursive: true, force: true });
  for (const stack of stacks) stack.server?.close();
}

/* --------------------------------------------------------------- encoding -- */

let sharp = null;
try { sharp = (await import('sharp')).default; } catch { /* optional */ }

mkdirSync(OUT, { recursive: true });
mkdirSync(EVIDENCE_OUT, { recursive: true });
if (PNG_DIR) mkdirSync(PNG_DIR, { recursive: true });

const pngSize = (png) => {
  const buf = Buffer.isBuffer(png) ? png : Buffer.from(png);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
};
if (!sharp) throw new Error('sharp is required to encode the canonical WebP set (npm install)');

const manifests = { marketing: {}, evidence: {} };

for (const shot of shots) {
  const bytes = await sharp(shot.png)
    .webp({ quality: shot.surface === 'marketing' ? 82 : 84, effort: 6 })
    .toBuffer();
  const dir = shot.surface === 'marketing' ? OUT : EVIDENCE_OUT;
  const file = `${shot.name}-${WIDTH}.webp`;
  writeFileSync(join(dir, file), bytes);
  if (PNG_DIR) writeFileSync(join(PNG_DIR, `${shot.name}-${WIDTH}.png`), shot.png);
  const px = pngSize(shot.png);
  manifests[shot.surface][shot.name] = {
    src: shot.surface === 'marketing' ? `/screens/${file}` : `docs/screenshots/${file}`,
    route: shot.route,
    width: Math.round(px.width / DPR),
    height: Math.round(px.height / DPR),
    pixelWidth: px.width,
    pixelHeight: px.height,
    bytes: bytes.length,
    dpr: DPR,
    sha256: createHash('sha256').update(shot.png).digest('hex'),
  };
}

writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
  viewport: { width: WIDTH, height: HEIGHT, dpr: DPR },
  workspace: WORKSPACE.id,
  screens: manifests.marketing,
}, null, 2) + '\n');
writeFileSync(join(EVIDENCE_OUT, 'manifest.json'), JSON.stringify({
  viewport: { width: WIDTH, height: HEIGHT, dpr: DPR },
  workspace: WORKSPACE.id,
  screens: manifests.evidence,
}, null, 2) + '\n');

const summary = {
  ok: true,
  out: OUT,
  evidence: EVIDENCE_OUT,
  viewport: { width: WIDTH, height: HEIGHT, dpr: DPR },
  screens: shots.map((s) => ({
    name: s.name,
    surface: s.surface,
    path: s.path,
    kb: Math.round((manifests[s.surface][s.name]?.bytes || 0) / 1024),
    overflowX: s.meta.scrollWidth > WIDTH,
    scrollHeight: s.meta.scrollHeight,
    errors: s.errors,
  })),
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
if (shots.some((s) => s.meta.scrollWidth > WIDTH)) process.exitCode = 1;
