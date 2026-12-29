#!/usr/bin/env node
// Acceptance seed stack: the built React app + the REAL /api/v1 object handler
// over the node:sqlite D1 shim, with one synthetic workspace seeded so every
// signed-in surface can be reviewed at any viewport without an account, an
// invite, a live agent, or any private data.
//
// This is a review instrument, not a deployment: no Cloudflare, no email, no
// bridge. Browser requests are the workspace user (the same split
// worker/objects/api.ts makes for an authenticated session).
//
//   node scripts/matrix-stack.mjs --port 4420
//
// Seeded: 3 Feed dispatches (one published report), 3 Inbox decisions with
// existing ratings, 2 Artifacts (one with a full chat turn), 1 Work session,
// 4 workflow definitions with 3 installations (active / diverged / paused),
// and an evaluation batch with 4 individual items and one blind pair.
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb, seedLegacy } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal, ensureWorkspace } from '../worker/objects/service.ts';
import {
  createObject, createRevision, resolveArtifact, appendMessage, claimAction,
} from '../worker/objects/service.ts';
import { getWork, applyAgentResult } from '../worker/objects/work.ts';
import { backfillArtifacts } from '../worker/objects/migrate.ts';
import { setEvaluationEnabled, createEvaluationBatch, submitEvaluationItem, submitEvaluationPair } from '../worker/objects/evaluation.ts';
// The shipped WORKFLOW_CATALOG is intentionally empty since the Daily Report sprint
// retired the default proactive workflows. This review stack still exercises the
// generic workflow-installation UI, so it pushes the process-local fixture
// definitions (the same pattern tests/objects/fixtures/workflow-catalog-fixture.mjs
// uses); nothing retired ships in the product.
import { seedWorkflowCatalog } from '../tests/objects/fixtures/workflow-catalog-fixture.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const port = Number(arg('port', '4420'));
const origin = `http://127.0.0.1:${port}`;
const WS = 'ws_ken';
const TOKEN = 'matrix-bridge-token';

const db = makeDb();
seedLegacy(db);
await ensureWorkspace(db);
const principal = userPrincipal(WS);
await backfillArtifacts(db, principal);

const env = {
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: TOKEN,
  ORBIT_STORAGE_ARTIFACTS: 'objects',
};

async function api(path, { method = 'GET', body, token, authed = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const url = new URL(origin + '/api/v1' + path);
  const request = new Request(url, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handleObjectsApi(request, env, url, { authed, principal });
  const parsed = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

// ----------------------------------------------------------------- Artifacts ---
const art = await resolveArtifact(db, principal, 'obsidian-value');
const RICH = `# What the obsidian vault is actually for

Most people install a notes app and then spend a year moving the same three ideas
between folders. The vault was never the point.

## The three moves that survived

1. **Capture in one place.** A single inbox note, appended to, beats a taxonomy.
2. **Write for the next reader.** The next reader is you, in six months, with no context.
3. **Prune on a schedule.** A weekly pass beats a perfect folder structure.

## What I would cut

The second section of the draft rehearses an argument the reader already accepts.
Cut it, and the piece gets to the point two paragraphs sooner.
`;
await createRevision(db, principal, art.id, { content: RICH, source: 'agent', actor: 'hermes' });
await appendMessage(db, principal, art.id, {
  role: 'user',
  text: 'Tighten the intro and cut the second section — the reader already agrees with it.',
  createdAt: new Date(Date.now() - 3600_000).toISOString(),
});
await appendMessage(db, principal, art.id, {
  role: 'agent',
  text: 'Cut the second section and tightened the opening to one sentence. New revision is ready to read.',
  createdAt: new Date(Date.now() - 3500_000).toISOString(),
});
const second = await createObject(db, principal, {
  kind: 'orbit.artifact', title: 'Pricing experiment readout', externalId: 'pricing-experiment-readout',
  data: { canonical_path: 'drafts/pricing.md' },
});
if (second) {
  await createRevision(db, principal, second.id, {
    content: '# Pricing experiment readout\n\nThe annual toggle did the work: 41% of new accounts chose annual in the first week.\n',
    source: 'agent',
  });
}

// ---------------------------------------------------------------------- Feed ---
const dispatches = [
  {
    slug: 'weekly-market-brief',
    title: 'Weekly market brief — the annual toggle did the work',
    summary: '41% of new accounts chose annual in the first week, and support tickets about billing fell.',
    content: 'Two charts and one recommendation. The annual toggle is the only change worth keeping this quarter; the rest of the pricing test was noise.',
    tags: ['market', 'pricing'],
  },
  {
    slug: 'hiring-signal-update',
    title: 'Hiring signal: the panel loop is the bottleneck',
    summary: 'Four of the last six candidates waited more than nine days between screen and panel.',
    content: 'Scheduling is the constraint, not sourcing. Split the panel into two half-days and the median drops to four days.',
    tags: ['hiring'],
  },
  {
    slug: 'design-system-note',
    title: 'A quieter note on the design system',
    summary: 'Three components carry most of the inconsistency: buttons, empty states, and the header.',
    content: 'Fix the three and the rest follows. The rest of the audit is a list of one-off exceptions nobody will maintain.',
    tags: ['design'],
  },
];
for (const d of dispatches) {
  await api('/dispatches', { method: 'POST', authed: true, body: d });
  await api(`/dispatches/${d.slug}/publish`, {
    method: 'POST', authed: true, body: { published_at: new Date(Date.now() - 5400_000).toISOString() },
  });
}

// --------------------------------------------------------------------- Inbox ---
const inbox = [
  {
    type: 'decision', title: 'Two candidates need a scheduling decision by Friday',
    summary: 'Both panel slots are Thursday. One candidate can only do mornings, the other only afternoons.',
    label: 'Decision', body: 'The panel can run split, or one candidate waits a week.',
    choices: ['Run the panel split', 'Let one candidate wait a week', 'Something else'],
    instruction: 'Add what should change',
    details: { why: 'A week of delay is the pattern the hiring notes flagged.', efforts: 'Two calendar moves.' },
  },
  {
    type: 'message', title: 'The pricing page rewrite is ready for a read',
    summary: 'Draft three, with the annual toggle pulled to the top and the comparison table removed.',
    label: 'Review', body: 'Worth ten minutes before it ships.',
  },
  {
    // The shipped starter FYI, verbatim: a multi-paragraph note that must be
    // readable in the Inbox (D01), not just its one-line summary.
    type: 'message', title: 'How Inbox and Feed divide the work', label: 'Welcome',
    summary: 'Feed is where research and discoveries land. Inbox is only what needs a decision from you.',
    body: 'Your agent leaves everything it finds in Feed: the market note, the competitor scan, the reading it did overnight. You read it when you want to.\n\n'
      + 'Inbox is narrower on purpose. Something only lands here when it needs you: read it, move it to Work so you and the agent can figure it out together, or — when the action is small, understood and reversible — approve it once and let the agent finish.\n\n'
      + 'Nothing in this Inbox is urgent. Dismiss what you do not need.',
  },
  {
    type: 'decision', title: 'Renew the observability contract or move to the open-source stack',
    summary: 'The renewal is 22% up. Self-hosting costs a week of engineering and one on-call rotation.',
    label: 'Decision', body: 'Both are viable; the renewal deadline is the 14th.',
    choices: ['Renew as-is', 'Move to the open-source stack', 'Something else'],
    instruction: 'Add what should change',
  },
];
const inboxItems = [];
for (const item of inbox) {
  const made = await api('/inbox', { method: 'POST', authed: true, body: item });
  inboxItems.push(made.item);
}

// Existing provenance, so a screenshot before any click shows persisted state,
// not a pristine demo.
const feedList = await api('/dispatches?status=all&limit=10', { authed: true });
const note = (feedList.dispatches || []).find((d) => d.slug === 'weekly-market-brief');
if (note) {
  await api('/feedback/ratings', {
    method: 'POST', authed: true,
    body: {
      targetObjectId: note.id, targetRevisionId: note.currentRevisionId, contentHash: note.content_hash,
      tags: ['fb.usefulness.useful', 'fb.impact.saved_time', 'fb.actionability.actionable'],
      comment: 'The recommendation is the part I needed.', idempotencyKey: 'matrix-note',
    },
  });
}
if (inboxItems[1]) {
  await api('/feedback/ratings', {
    method: 'POST', authed: true,
    body: {
      targetObjectId: inboxItems[1].object_id, contentHash: inboxItems[1].content_hash,
      tags: ['fb.usefulness.not_useful', 'fb.scope.too_generic'], idempotencyKey: 'matrix-inbox',
    },
  });
}

// ---------------------------------------------------------------------- Work ---
let workId = '';
try {
  const made = await api('/work', {
    method: 'POST', authed: true,
    body: {
      message: "Turn this week's market scan into a short brief the team can read in five minutes.",
      title: 'Weekly market brief',
    },
  });
  workId = made?.work?.id || made?.work?.external_id || '';
} catch (e) { console.error('work seed failed', e.message); }

// A guided plan turn, so the session surface is reviewed with a real thread and a
// plan awaiting approval. Driven through the same domain calls the bridge uses.
if (workId) {
  try {
    const before = await getWork(db, principal, workId);
    const actionId = before?.activeAction?.id;
    if (actionId) {
      const claim = await claimAction(db, principal, actionId, 'matrix-bridge');
      await applyAgentResult(db, principal, workId, {
        actionId, token: claim.token,
        reply: [
          'I read the scan and pulled out what changes a decision: the two enterprise renewals move to Q2, the pricing test is underpowered, and the hiring plan assumes a headcount we have not approved.',
          'That is a lot for a five-minute read, so the plan below cuts it to one page: a headline, three movements, and the one thing the team has to decide this week.',
          'Nothing has been sent or scheduled. Approve the plan and I will draft it, or tell me what to cut first.',
        ].join('\n\n'),
        state: 'awaiting_direction',
        plan: {
          goal: 'Produce a one-page market brief the team can read in five minutes, from this week\'s scan.',
          rationale: 'The scan is 3,000 words and the decisions are buried; one page with three movements is what the team will actually read.',
          steps: [
            { title: 'Pull the three movements', detail: 'Renewals, pricing test, hiring plan — one line each, with the number that matters.' },
            { title: 'Check the numbers against the source', detail: 'Only figures that appear in the scan, with the date they were captured.' },
            { title: 'Write the headline', detail: 'One sentence the reader could repeat in a meeting.' },
            { title: 'Cut to one page', detail: 'Nothing the team cannot act on this week survives.' },
            { title: 'Name the one decision', detail: 'End on the thing that needs a decision, not a summary of everything.' },
          ],
        },
      });
    }
  } catch (e) { console.error('work plan seed failed', e.message); }
}

// An Explore session started from a long dictation and advanced to a proposed
// plan, so the editorial plan state (dictation transcript, skill + Deliver-to
// selectors, Approve & start) is reviewable without a live agent.
// Artifact workflows used by the proposed-plan selectors (installed skills are
// the source of truth for both labels and defaults).
for (const [skill, workflow, label, result] of [
  ['working-draft', 'artifact', 'Working Draft', 'revision'],
  ['blog-author', 'artifact', 'Write a blog post', 'revision'],
]) {
  db.raw.prepare(`INSERT INTO obj_workflows
      (workspace_id, skill, workflow, label, description, path, result_kind, active, synced_at, version, content_hash)
      VALUES (?, ?, ?, ?, '', '', ?, 1, ?, '1.0.0', ?)`)
    .run(WS, skill, workflow, label, result, new Date().toISOString(), `sha256:matrix-${skill}`);
}
const LONG_DICTATION = "Okay, I'm writing a blog post on long-horizon agent projects, or maybe just long-horizon projects in general. I think one of the key takeaways from this is just the fact that, I guess, I've been running a few of these now and it's really fun, actually. I mean, the point is that attention is the bottleneck, not token cost. Wait, no wait, let me rephrase that: attention is the bottleneck, not token cost. So can you help me shape this into something useful — something with the weekend sprint as the anchor?";
let exploreWorkId = '';
try {
  const made = await api('/work', {
    method: 'POST', authed: true,
    body: { message: LONG_DICTATION, mode: 'explore' },
  });
  exploreWorkId = made?.work?.id || '';
  if (exploreWorkId) {
    const before = await getWork(db, principal, exploreWorkId);
    const actionId = before?.activeAction?.id;
    if (actionId) {
      const claim = await claimAction(db, principal, actionId, 'matrix-bridge');
      await applyAgentResult(db, principal, exploreWorkId, {
        actionId, token: claim.token,
        reply: 'We have a strong direction. The takeaway is that attention, not token cost, is the bottleneck — and the weekend sprint is the proof.',
        brief: {
          intended_outcome: 'A field guide to long-horizon agent projects, anchored in one weekend sprint.',
          working_thesis: 'Attention, not token cost, is the bottleneck for long-horizon agents.',
          audience: 'Engineers running multi-hour agent work.',
          angle: 'One weekend sprint, reported honestly.',
          evidence: ['the weekend sprint log'],
        },
        plan: {
          goal: 'Write a field guide to long-horizon agent projects, anchored by one weekend sprint.',
          rationale: 'The sprint shows the shape of the workflow without inventing results.',
          steps: [
            { title: 'Gather the source material', detail: 'Review the sprint report, the dictation, and the screenshots.' },
            { title: 'Establish the narrative', detail: 'Lead with the bottleneck: attention, not token cost.' },
            { title: 'Draft the article', detail: 'Preserve the first-hand voice and the weekend sprint as the anchor.' },
            { title: 'Fact-check and refine', detail: 'Verify the numbers and distinguish model cost from wall-clock attention.' },
          ],
        },
        state: 'awaiting_direction',
      });
    }
  }
} catch (e) { console.error('explore plan seed failed', e.message); }

// ----------------------------------------------------------------- Workflows ---
const nextMorning = new Date();
nextMorning.setDate(nextMorning.getDate() + 1);
nextMorning.setHours(7, 30, 0, 0);
const iso = (ms) => new Date(Date.now() + ms).toISOString();

seedWorkflowCatalog();
await api('/workflow-installations', { token: TOKEN });
await api('/connections/readiness', {
  method: 'POST', token: TOKEN,
  body: {
    at: new Date().toISOString(), install: 'service',
    install_detail: { supervisor: 'systemd-user', linger: true, reboot_verified: true },
    workflows: 4, checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
  },
});
for (const [skill, workflow, label, result] of [
  ['personal-strategist', 'explore', 'Personal Strategist', 'other'],
  ['curiosity-loop', 'explore', 'Curiosity Loop', 'other'],
  ['quick-wins', 'explore', 'Quick Wins', 'other'],
  ['papercut-finder', 'explore', 'Papercut Finder', 'other'],
  // One genuinely long workflow name: the mobile header must truncate it, never
  // widen the page or push the mode switcher off-screen.
  ['deep-editorial-research-essay', 'explore', 'Deep Editorial Research Essay with Source Verification and Long-Form Drafting', 'other'],
]) {
  db.raw.prepare(`INSERT INTO obj_workflows
      (workspace_id, skill, workflow, label, description, path, result_kind, active, synced_at, version, content_hash)
      VALUES (?, ?, ?, ?, '', '', ?, 1, ?, '1.0.0', ?)`)
    .run(WS, skill, workflow, label, result, new Date().toISOString(), `sha256:matrix-${skill}`);
}
async function install(defId, overrides = {}) {
  const created = await api('/workflow-installations', {
    method: 'POST', authed: true,
    body: { definitionId: defId, runnerId: 'openclaw', authorized: true, timezone: 'America/Los_Angeles', ...overrides },
  });
  return created.installation;
}
async function verify(inst, evidence) {
  return api(`/workflow-installations/${inst.id}/verify`, { method: 'POST', token: TOKEN, body: evidence });
}
const strategist = await install('wfdef_personal-strategist', {
  frequency: 'daily', time: '07:30', focus: 'the launch plan and the two open hires',
});
await verify(strategist, {
  scheduleCron: '30 7 * * *', scheduleTimezone: 'America/Los_Angeles',
  nextRunAt: nextMorning.toISOString(), lastRunAt: iso(-24 * 3600_000),
  lastStatus: 'ok', lastResult: 'published', skillPresent: true, skillVersion: '1.0.0',
  skillContentHash: 'sha256:8f1c0d6a2b7e', runtimeJobId: 'cron_job_7f21',
  lastDelivery: 'delivered', runtimeKind: 'openclaw',
});
const quickWins = await install('wfdef_quick-wins', { frequency: 'daily', time: '09:00' });
await verify(quickWins, {
  scheduleCron: '30 7 * * *', scheduleTimezone: 'America/Los_Angeles',
  nextRunAt: iso(12 * 3600_000), lastRunAt: iso(-6 * 3600_000),
  lastStatus: 'error', lastError: 'model provider returned 429 after 3 attempts',
  lastResult: null, skillPresent: true, skillVersion: '1.0.0',
  skillContentHash: 'sha256:8f1c0d6a2b7e', runtimeJobId: 'cron_job_7f22', runtimeKind: 'openclaw',
});
const papercut = await install('wfdef_papercut-finder', { frequency: 'weekly', weekday: 1, time: '09:00' });
await api(`/workflow-installations/${papercut.id}`, { method: 'PATCH', authed: true, body: { paused: true } });
await verify(papercut, {
  scheduleCron: '0 9 * * 1', scheduleTimezone: 'America/Los_Angeles', scheduleEnabled: false,
  nextRunAt: null, lastRunAt: iso(-3 * 24 * 3600_000), lastStatus: 'ok',
  lastResult: 'abstained', runtimeJobId: 'cron_job_91ab', skillPresent: true,
  skillVersion: '1.0.0', skillContentHash: 'sha256:8f1c0d6a2b7e', runtimeKind: 'openclaw',
});

// ---------------------------------------------------------------- Evaluation ---
const INDIVIDUAL = [
  'The pricing toggle is the only change worth keeping. Everything else in the test moved inside the noise band. Keep the toggle, revert the rest, and re-measure in four weeks.',
  'This is a good idea and we should do it soon. I will follow up after the migration.',
  'Panel scheduling, not sourcing, is the constraint. Split the loop into two half-days and the median drops from nine days to four.',
  'This is worth revisiting once the new design system lands, because the current components make the comparison table expensive to change.',
];
const HASH = `sha256:${'a'.repeat(64)}`;
const provenance = (variant) => ({
  schema: 'orbit.provenance/v1',
  workflow_definition_id: 'wfdef_personal-strategist',
  installation_id: `wfinst_${'b'.repeat(32)}`,
  execution_id: variant === 'candidate' ? 'wfexec_ca11ed0001' : 'wfexec_ba5e0001',
  skill_version: '1.0.0',
  skill_content_hash: HASH,
  runtime: { kind: 'openclaw', adapter_version: null, model: 'matrix/model-SECRET', provider: 'matrix' },
  generated_at: '2026-12-05T18:22:04.118Z',
  source_refs: [],
  dataset_classification: { origin: 'experimental', label_kind: 'unknown' },
});
async function evaluationRevision(name, text, variant) {
  const object = await createObject(db, principal, { kind: 'orbit.artifact', title: name, externalId: name });
  const made = await createRevision(db, principal, object.id, {
    content: text, source: 'workflow', provenance: provenance(variant), requireProvenance: true,
  });
  if (!made.revision) throw new Error(`evaluation revision failed: ${JSON.stringify(made)}`);
  return made.revision;
}
let seededEval = null;
try {
  await setEvaluationEnabled(db, WS, true);
  const batch = await createEvaluationBatch(db, principal, {
    clientBatchId: 'matrix-rsi-v1', experimentId: 'exp_matrix_strategist',
    name: 'Strategist next-move replay', origin: 'experimental',
    splitStrategy: 'explicit', holdoutLocked: true, blind: true,
  });
  const batchId = batch?.batch?.id || batch?.batch?.batch_id || batch?.batch_id || batch?.id;
  if (!batchId) throw new Error(`batch id missing: ${JSON.stringify(batch).slice(0, 200)}`);
  for (const [index, text] of INDIVIDUAL.entries()) {
    const rev = await evaluationRevision(`matrix/individual-${index + 1}`, text, index === 0 ? 'candidate' : 'baseline');
    const submitted = await submitEvaluationItem(db, principal, batchId, {
      clientItemId: `individual-${index + 1}`, outputRevisionId: rev.id,
      groupId: `g_ind_${index + 1}`, variantId: index === 0 ? 'candidate' : 'baseline',
    });
    if (!submitted?.item) throw new Error(`individual ${index + 1}: ${JSON.stringify(submitted).slice(0, 160)}`);
  }
  const left = await evaluationRevision('matrix/pair-candidate', INDIVIDUAL[0], 'candidate');
  const right = await evaluationRevision('matrix/pair-baseline', INDIVIDUAL[1], 'baseline');
  const a = await submitEvaluationItem(db, principal, batchId, {
    clientItemId: 'pair-a', outputRevisionId: left.id, groupId: 'g_pair', variantId: 'candidate',
  });
  if (!a?.item) throw new Error(`pair-a: ${JSON.stringify(a).slice(0, 160)}`);
  const b = await submitEvaluationItem(db, principal, batchId, {
    clientItemId: 'pair-b', outputRevisionId: right.id, groupId: 'g_pair', variantId: 'baseline',
  });
  if (!b?.item) throw new Error(`pair-b: ${JSON.stringify(b).slice(0, 160)}`);
  const pair = await submitEvaluationPair(db, principal, batchId, {
    clientPairId: 'pair-1', itemAId: a.item.id, itemBId: b.item.id,
    groupId: 'g_pair', orderSeed: 'matrix-stable-order',
  });
  if (!pair?.pair) throw new Error(`pair: ${JSON.stringify(pair).slice(0, 160)}`);
  seededEval = { batchId, items: INDIVIDUAL.length + 2, pairs: 1 };
} catch (e) { console.error('evaluation seed failed:', e.stack || e.message); }

// A live runner whose last round trip failed: the Welcome page's attention state.
const runnerId = 'run_matrix_demo';
db.raw.prepare(`INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
  VALUES (?, ?, ?, ?) ON CONFLICT(runner_id) DO UPDATE SET last_used_at = excluded.last_used_at`)
  .run(runnerId, WS, 'Demo bridge', new Date().toISOString());

// ------------------------------------------------------------------- Serving ---
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.webp': 'image/webp',
};
function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  let file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end('forbidden'); return; }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(readFileSync(file));
}

const seeded = {
  artifactId: 'obsidian-value', artifactObjectId: art.id, second: second?.id || null,
  workId, exploreWorkId, dispatches: dispatches.map((d) => d.slug),
  inbox: inboxItems.map((i) => i.object_id), runnerId, evaluation: seededEval,
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname === '/__matrix') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, seeded }));
      return;
    }
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method, headers: req.headers, ...(body ? { body, duplex: 'half' } : {}),
      });
      const response = await handleObjectsApi(request, env, url, { authed: true, principal });
      if (!response) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`matrix stack error: ${e.stack || e.message}`);
  }
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ ok: true, origin, seeded }) + '\n');
});
