#!/usr/bin/env node
// I11 integration stack: the built React app + the REAL /api/v1 object handler over the
// node:sqlite D1 shim, seeded through the real /api/v1/metrics/* and /api/v1/reports API
// so every derived status on screen is the server's own derivation.
//
// This is a local test/review instrument, not a deployment: no Cloudflare, no email, no
// production data, no secrets (the bridge token below is a local fixture string).
//
//   node scripts/integration-stack.mjs --port 4432 --mode=full --dist=react/dist
//
// Modes:
//   full               comprehensive fixture: full 3/3, partial X audience 1/5, 0/3 needs access,
//                      setting up, stale, failed, zero value, unknown reading, 28-day historical
//                      comparison, weekly cadence, paused, retired, narrative report + history,
//                      legacy Markdown dispatches, plus a second workspace for isolation checks
//   journey            fresh empty workspace with a second workspace; no runner activity
//                      (the real orbit-bridge connects and reports readiness itself)
//   empty-connected    fresh workspace, live agent with metrics support (first-run, connected)
//   empty-disconnected fresh workspace, no agent (first-run, not connected)
//   outdated           fresh workspace, live agent whose CLI predates metrics (M-11)
//   paste              empty workspace, agent paired but offline (paste fallback)
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { ensureWorkspace, userPrincipal } from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const port = Number(arg('port', '4432'));
const mode = arg('mode', 'full');
const origin = `http://127.0.0.1:${port}`;
const WS = 'ws_ken';
const OTHER_WS = 'ws_i11_other';
const OTHER_TOKEN = 'local-i11-other-workspace-token';
const DIST = arg('dist', join(ROOT, 'react', 'dist'));
const BRIDGE = 'local-i11-bridge-token';

const db = makeDb();
await ensureWorkspace(db);
await ensureWorkspace(db, { id: OTHER_WS, slug: 'i11-other', name: 'I11 other workspace' });
db.raw.prepare(`INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
  VALUES (?, ?, ?, ?, ?, ?)`).run(
  'tok_i11_other', OTHER_WS, 'I11 other workspace agent',
  createHash('sha256').update(OTHER_TOKEN).digest('hex'), 'agent,objects:read,objects:write',
  new Date().toISOString(),
);
const principal = userPrincipal(WS);
const env = {
  ORBIT_OBJECTS_DB: db, ORBIT_ARTIFACTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects',
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
};
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const isoAgo = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const dayStr = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
const nowIso = new Date().toISOString();

async function callApi(path, { method = 'GET', body, asAgent = false, asPrincipal } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (asAgent) headers.authorization = `Bearer ${BRIDGE}`;
  const url = new URL(origin + '/api/v1' + path);
  const request = new Request(url, {
    method, headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handleObjectsApi(request, env, url, { authed: true, principal: asPrincipal || principal });
  const parsed = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}
const userApi = (path, opts = {}) => callApi(path, opts);
const agentApi = (path, opts = {}) => callApi(path, { ...opts, asAgent: true });

function setRunnerActivity(hoursAgo) {
  db.raw.prepare(`INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(runner_id) DO UPDATE SET last_used_at = excluded.last_used_at`)
    .run('openclaw', WS, 'Orbit bridge', isoAgo(hoursAgo));
}

async function reportReadiness({ metricsSupport, cliVersion = '0.4.2', hoursAgo = 0 } = {}) {
  const body = {
    at: isoAgo(hoursAgo), install: 'service',
    install_detail: { supervisor: 'systemd-user', linger: true, reboot_verified: true },
    workflows: 0, // product workflow catalog is empty since I08
    checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
  };
  if (metricsSupport !== undefined && metricsSupport !== null) body.metrics_support = metricsSupport;
  if (metricsSupport !== undefined && metricsSupport !== null) body.cli_version = cliVersion;
  await agentApi('/connections/readiness', { method: 'POST', body });
  if (hoursAgo) setRunnerActivity(hoursAgo);
}

const seeded = { groups: {}, requests: {}, reports: [], dispatches: [], other: {} };

async function mkGroup(title, body = {}) {
  const made = await userApi('/metrics/groups', { method: 'POST', body: { title, ...body } });
  seeded.groups[title] = made.group.id;
  return made.group.id;
}
async function mkMetric(groupId, body) {
  const made = await userApi(`/metrics/groups/${groupId}/metrics`, { method: 'POST', body });
  return made.metric.id;
}
async function measure(metricId, body) {
  await userApi('/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: metricId, source: 'I11 fixture', collected_at: isoAgo(1), ...body }],
  });
}
async function observe(groupId, body) {
  await userApi(`/metrics/groups/${groupId}/observe`, { method: 'POST', body });
}
async function mkRequest(prompt) {
  const made = await userApi('/metrics/requests', { method: 'POST', body: { prompt } });
  seeded.requests[prompt] = made.request_id;
  return { id: made.request_id, actionId: made.action_id || null, made };
}
async function claimAction(actionId, worker = 'openclaw') {
  const res = await agentApi(`/agent/actions/${encodeURIComponent(actionId)}/claim`, { method: 'POST', body: { worker } });
  return res.token;
}

// Second workspace: one group/metric/measurement, seeded through its own principal so the
// isolation checks have real foreign ids to try against ws_ken's key (and vice versa).
async function seedOtherWorkspace() {
  const other = userPrincipal(OTHER_WS);
  const api = (path, { method = 'GET', body } = {}) => callApi(path, { method, body, asPrincipal: other });
  const made = await api('/metrics/groups', { method: 'POST', body: { title: 'Other workspace group', purpose: 'isolation check' } });
  seeded.other.group_id = made.group.id;
  const m = await api(`/metrics/groups/${made.group.id}/metrics`, {
    method: 'POST', body: { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'Other' },
  });
  seeded.other.metric_id = m.metric.id;
  const ms = await api('/metrics/measurements', {
    method: 'POST',
    body: [{
      metric_id: m.metric.id, window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1),
      value: 9999, status: 'ok', source: 'Other', collected_at: isoAgo(1),
    }],
  });
  seeded.other.measurement = ms;
  seeded.other.token = OTHER_TOKEN;
}

async function seedFull() {
  setRunnerActivity(0);
  await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 0 });
  setRunnerActivity(0);

  // ── 1. Blog traffic — Tracking 3 of 3: 28-day historical comparison + genuine zero ──
  const bg = await mkGroup('Blog traffic', { purpose: 'How the blog is doing' });
  const bUsers = await mkMetric(bg, { key: 'users', label: 'Users', unit: 'count', window_kind: 'trailing_days', window_days: 28, source: 'Google Analytics', glance: true });
  const bSessions = await mkMetric(bg, { key: 'sessions', label: 'Sessions', unit: 'count', window_kind: 'day', source: 'Google Analytics' });
  const bEngaged = await mkMetric(bg, { key: 'engaged_sessions', label: 'Engaged sessions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'Google Analytics' });
  const bEvents = await mkMetric(bg, { key: 'key_events', label: 'Key events', unit: 'count', window_kind: 'trailing_days', window_days: 28, source: 'Google Analytics' });
  // Current 28-day window and the prior 28-day window (the comparison baseline).
  await measure(bUsers, { window_kind: 'trailing_days', window_days: 28, period_start: dayStr(-28), period_end: dayStr(-1), value: 318, status: 'ok', collected_at: isoAgo(2), source: 'Google Analytics' });
  await measure(bUsers, { window_kind: 'trailing_days', window_days: 28, period_start: dayStr(-56), period_end: dayStr(-29), value: 324, status: 'ok', collected_at: isoAgo(26), source: 'Google Analytics' });
  await measure(bSessions, { window_kind: 'day', period_start: dayStr(-1), period_end: dayStr(-1), value: 12, status: 'ok', collected_at: isoAgo(2), source: 'Google Analytics' });
  await measure(bEngaged, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-7), period_end: dayStr(-1), value: 107, status: 'ok', collected_at: isoAgo(2), source: 'Google Analytics' });
  await measure(bEvents, { window_kind: 'trailing_days', window_days: 28, period_start: dayStr(-28), period_end: dayStr(-1), value: 0, status: 'ok', collected_at: isoAgo(2), source: 'Google Analytics' });
  await observe(bg, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active', collection: { mode: 'api', cadence: 'daily', runtime_job_id: `orbit-metrics:${bg}`, runtime: 'openclaw' } });

  // ── 2. X audience — partial success 1 of 5, growth waiting, 3 need sign-in ──
  const xAsk = 'Sign in to X in the browser your agent uses to read your post analytics.';
  const xReq = await mkRequest('track my Twitter audience');
  const xToken = await claimAction(xReq.actionId);
  await agentApi(`/agent/actions/${encodeURIComponent(xReq.actionId)}/progress`, {
    method: 'POST', body: { status: 'needs_input', reply: xAsk, token: xToken },
  });
  const xg = await mkGroup('X audience', { purpose: 'track my Twitter audience', request_id: xReq.id });
  const xFollowers = await mkMetric(xg, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'X API', glance: true });
  const xGrowth = await mkMetric(xg, { key: 'follower_growth', label: 'Follower growth', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'X API', next_step: 'Waiting for first reading — follower growth needs two days of history.' });
  const xImpressions = await mkMetric(xg, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'X API' });
  const xEngagement = await mkMetric(xg, { key: 'engagement_rate', label: 'Engagement rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7, source: 'X API' });
  const xReposts = await mkMetric(xg, { key: 'reposts', label: 'Reposts', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'X API' });
  await measure(xFollowers, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), value: 1284, status: 'ok', collected_at: isoAgo(2), source: 'X API' });
  await observe(xg, {
    status: 'partial', observed_at: isoAgo(1), needs: [xAsk], lifecycle_intent: 'active',
    collection: { mode: 'browser', cadence: 'daily', runtime_job_id: `orbit-metrics:${xg}`, runtime: 'openclaw' },
    latest_measurement_at: isoAgo(2),
    metrics: [
      { metric_id: xImpressions, status: 'needs_access' },
      { metric_id: xEngagement, status: 'needs_access' },
      { metric_id: xReposts, status: 'needs_access' },
    ],
  });
  seeded.metrics = { ...(seeded.metrics || {}), 'X audience': { followers: xFollowers, growth: xGrowth, impressions: xImpressions, engagement: xEngagement, reposts: xReposts } };

  // ── 3. TikTok audience — Needs access, 0 of 3, ask displayed verbatim ──
  const tAsk = 'Sign in to TikTok in the browser your agent uses to read your video analytics.';
  const tReq = await mkRequest('track my TikTok audience');
  const tToken = await claimAction(tReq.actionId);
  await agentApi(`/agent/actions/${encodeURIComponent(tReq.actionId)}/progress`, {
    method: 'POST', body: { status: 'needs_input', reply: tAsk, token: tToken },
  });
  const tg = await mkGroup('TikTok audience', { purpose: 'track my TikTok audience', request_id: tReq.id });
  const tFollowers = await mkMetric(tg, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'TikTok' });
  const tViews = await mkMetric(tg, { key: 'avg_views', label: 'Average views', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'TikTok' });
  const tComments = await mkMetric(tg, { key: 'comments', label: 'Comments', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'TikTok' });
  await observe(tg, {
    status: 'needs_access', observed_at: isoAgo(1), needs: [tAsk],
    metrics: [
      { metric_id: tFollowers, status: 'needs_access' },
      { metric_id: tViews, status: 'needs_access' },
      { metric_id: tComments, status: 'needs_access' },
    ],
  });

  // ── 4. Book performance — 3 of 4: currency/rating + an unknown reading ──
  const book = await mkGroup('Book performance', { purpose: 'Sales and readership for the book' });
  const kdp = await mkMetric(book, { key: 'royalties', label: 'Royalties', unit: 'currency', currency: 'USD', window_kind: 'month_to_date', source: 'Amazon KDP', glance: true });
  const pages = await mkMetric(book, { key: 'pages_read', label: 'Pages read', unit: 'count', window_kind: 'month_to_date', source: 'Amazon KDP' });
  const rating = await mkMetric(book, { key: 'rating', label: 'Rating', unit: 'rating', window_kind: 'snapshot', source: 'Goodreads' });
  const reviews = await mkMetric(book, { key: 'reviews', label: 'Reviews', unit: 'count', window_kind: 'snapshot', source: 'Goodreads' });
  await measure(kdp, { window_kind: 'month_to_date', period_start: `${dayStr(0).slice(0, 8)}01`, period_end: dayStr(0), value: 12.34, status: 'ok', collected_at: isoAgo(2), source: 'Amazon KDP' });
  await measure(pages, { window_kind: 'month_to_date', period_start: `${dayStr(0).slice(0, 8)}01`, period_end: dayStr(0), value: 82, status: 'ok', collected_at: isoAgo(2), source: 'Amazon KDP' });
  await measure(rating, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), value: 4.7, status: 'ok', collected_at: isoAgo(2), source: 'Goodreads' });
  // unknown reading: stored value null, status unknown (never a zero)
  await measure(reviews, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), status: 'unknown', collected_at: isoAgo(2), source: 'Goodreads' });
  await observe(book, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active' });

  // ── 5. Google Search — Stale: last reading 3 days old, observation expired ──
  const sg = await mkGroup('Google Search', { purpose: 'Search impressions' });
  const sImp = await mkMetric(sg, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'Google Search Console' });
  await measure(sImp, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-8), period_end: dayStr(-2), value: 81, status: 'ok', collected_at: isoAgo(3 * 24), source: 'Google Search Console' });
  await observe(sg, { status: 'ok', observed_at: isoAgo(3 * 24), lifecycle_intent: 'active' });

  // ── 6. Reddit mentions — Failed collection with a one-line reason ──
  const rReq = await mkRequest('track my Reddit mentions');
  const rToken = await claimAction(rReq.actionId);
  await agentApi(`/agent/actions/${encodeURIComponent(rReq.actionId)}/fail`, {
    method: 'POST', body: { error: "your agent's model call timed out before it read anything", retryable: false, token: rToken },
  });
  const rg = await mkGroup('Reddit mentions', { purpose: 'track my Reddit mentions', request_id: rReq.id });
  const rMetric = await mkMetric(rg, { key: 'mentions', label: 'Mentions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'Reddit' });
  await userApi('/metrics/measurements', {
    method: 'POST',
    body: [{
      metric_id: rMetric, window_kind: 'trailing_days', window_days: 7,
      period_start: dayStr(-7), period_end: dayStr(-1), value: null, status: 'failed',
      source: 'Reddit', collected_at: isoAgo(3),
      provenance: { error: 'the source returned an error at 6:00 AM' },
    }],
  });
  await observe(rg, { status: 'failed', observed_at: isoAgo(1), needs: [] });

  // ── 7. Newsletter — Weekly cadence: still Tracking 2 of 2 after 3 days ──
  const ng = await mkGroup('Newsletter', { purpose: 'Subscribers and open rate' });
  const nSubs = await mkMetric(ng, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', source: 'MailerLite' });
  const nOpen = await mkMetric(ng, { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7, source: 'MailerLite', glance: true });
  await measure(nSubs, { window_kind: 'snapshot', period_start: dayStr(-3), period_end: dayStr(-3), value: 8, status: 'ok', collected_at: isoAgo(3 * 24), source: 'MailerLite' });
  await measure(nOpen, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-10), period_end: dayStr(-4), value: 42.5, status: 'ok', collected_at: isoAgo(3 * 24), source: 'MailerLite' });
  await observe(ng, { status: 'ok', observed_at: isoAgo(3 * 24), lifecycle_intent: 'active' });
  await userApi(`/metrics/groups/${ng}`, { method: 'PATCH', body: { collection_cadence: 'weekly' } });

  // ── 8. Instagram audience — Paused (history kept) ──
  const ig = await mkGroup('Instagram audience', { purpose: 'track my Instagram audience' });
  const igFollowers = await mkMetric(ig, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'Instagram' });
  await measure(igFollowers, { window_kind: 'snapshot', period_start: dayStr(-2), period_end: dayStr(-2), value: 412, status: 'ok', collected_at: isoAgo(2 * 24), source: 'Instagram' });
  await observe(ig, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active' });
  await userApi(`/metrics/groups/${ig}`, { method: 'PATCH', body: { lifecycle_intent: 'paused' } });

  // ── 9. Old blog digest — Retired (behind Show retired) ──
  const old = await mkGroup('Old blog digest', { purpose: 'Retired newsletter digest' });
  const oldSubs = await mkMetric(old, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', source: 'MailerLite' });
  await measure(oldSubs, { window_kind: 'snapshot', period_start: dayStr(-2), period_end: dayStr(-2), value: 120, status: 'ok', collected_at: isoAgo(3), source: 'MailerLite' });
  await observe(old, { status: 'ok', observed_at: isoAgo(2), lifecycle_intent: 'active' });
  await userApi(`/metrics/groups/${old}`, { method: 'PATCH', body: { lifecycle_intent: 'retired' } });

  // ── 10. Pending: Podcast downloads — Setting up, interrupted (linked request) ──
  const pReq = await mkRequest('track my podcast downloads');
  await mkGroup('Podcast downloads', { purpose: 'track my podcast downloads', request_id: pReq.id });

  // ── 11. Pending: Threads audience — a live setup request with no group yet ──
  const thReq = await mkRequest('track my threads audience');
  await claimAction(thReq.actionId);

  // ── 12. LinkedIn audience — a finished setup with a reading (done request) ──
  const lReq = await mkRequest('track my LinkedIn audience');
  const lToken = await claimAction(lReq.actionId);
  await agentApi(`/agent/actions/${encodeURIComponent(lReq.actionId)}/complete`, {
    method: 'POST', body: { reply: "I'm now tracking your LinkedIn audience: followers is working at 2,410.", token: lToken },
  });
  const lg = await mkGroup('LinkedIn audience', { purpose: 'track my LinkedIn audience', request_id: lReq.id });
  const lFollowers = await mkMetric(lg, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'LinkedIn' });
  await measure(lFollowers, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), value: 2410, status: 'ok', collected_at: isoAgo(2), source: 'LinkedIn' });
  await observe(lg, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active' });

  // ── Today's Daily Report — assembled from the live metric state, narrative finalized ──
  const today = dayStr(0);
  const posted = await userApi('/reports', {
    method: 'POST',
    body: {
      report_date: today,
      headline: 'Blog dipped while subscribers held steady',
      summary: 'Blog readership edged down slightly against the prior 28 days. Subscribers held steady, and two setups are still waiting.',
      sections: [
        { kind: 'project_progress', items: [
          { title: 'Orbit Daily Report', detail: 'Structured report and tracking UI landed together with the metrics API.' },
        ] },
        { kind: 'completed_work', items: [
          { title: 'Structured Daily Report', detail: 'Render from stored measurements with no browser-side derivations.' },
          { title: 'Guided tracking setup', detail: 'One sentence becomes a group; the agent does the configuration.' },
        ] },
        { kind: 'operational_updates', items: [
          { title: 'Legacy report unchanged', detail: 'Old Markdown dispatches still render at /report/:slug.' },
        ] },
      ],
    },
  });
  seeded.reports.push(posted.report.report_date);
  seeded.dispatches.push(posted.report.dispatch_slug);

  // ── Historical report snapshots — B04 contract fixtures (frozen at their own dates) ──
  const fixtures = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/report-cases.json'), 'utf8'));
  function insertReport(report, status = 'finalized') {
    const date = report.report_date;
    const createdAt = report.generated_at || nowIso;
    db.raw.prepare(`INSERT INTO obj_objects
        (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
        VALUES (?, ?, 'orbit.daily_report', ?, ?, ?, ?, ?, ?, ?, 'integration-stack', NULL)`)
      .run(`rpt_${date}`, WS, `rpt_${date}`, date, report.headline || 'Morning report', status,
        JSON.stringify(report), createdAt, createdAt);
    seeded.reports.push(date);
  }
  const hist = [
    ['partial', '2026-12-28'],
    ['failed_stale', '2026-12-27'],
    ['needs_access', '2026-12-26'],
    ['setting_up', '2026-12-25'],
    ['states', '2026-12-24'],
    ['historical', '2026-12-20'],
  ];
  for (const [name, date] of hist) {
    const r = { ...JSON.parse(JSON.stringify(fixtures.cases[name])), report_date: date,
      generated_at: `${date}T15:00:04Z`, finalized_at: `${date}T15:00:04Z` };
    insertReport(r);
  }

  // ── Legacy Markdown-only dispatches (no daily_report object for them) ──
  const legacy = [
    {
      slug: '2026-12-15', title: 'Morning report',
      summary: 'Legacy Markdown dispatch for a day before the structured report.',
      content: '## At a glance\n\nLegacy Markdown body renders byte-for-byte as before.\n\n- Blog users: 290\n- New subscribers: 1\n',
      tags: ['Daily report'],
    },
    {
      slug: 'legacy-morning', title: 'Legacy morning dispatch',
      summary: 'An old slug that is not a date.',
      content: 'Old Markdown report content.\n\n| Metric | Value |\n|---|---|\n| Followers | 1,200 |\n',
      tags: ['Daily report'],
    },
  ];
  for (const d of legacy) {
    await userApi('/dispatches', { method: 'POST', body: d });
    await userApi(`/dispatches/${d.slug}/publish`, { method: 'POST', body: { published_at: '2026-12-15T15:00:00Z' } });
    seeded.dispatches.push(d.slug);
  }
}

await seedOtherWorkspace();

if (mode === 'full') {
  await seedFull();
} else if (mode === 'empty-connected') {
  setRunnerActivity(0);
  await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 0 });
  setRunnerActivity(0);
} else if (mode === 'outdated') {
  setRunnerActivity(0);
  await reportReadiness({ metricsSupport: false, cliVersion: '0.3.9', hoursAgo: 0 });
  setRunnerActivity(0);
} else if (mode === 'paste') {
  // agent connected before but not live now: requests take the paste fallback
  setRunnerActivity(1);
  await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 1 });
  setRunnerActivity(1);
} else if (mode === 'journey') {
  // fresh workspace, no runner: the real bridge connects and reports readiness itself
} else if (mode === 'empty-disconnected') {
  // no runner activity, no readiness report
}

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

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname === '/__report') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode, seeded, bridge_token: BRIDGE }));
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
    res.end(`integration stack error: ${e.stack || e.message}`);
  }
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ ok: true, mode, origin, seeded }) + '\n');
});
