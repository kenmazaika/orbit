#!/usr/bin/env node
// Tracking review/test stack (I05): the built React app + the REAL /api/v1
// object handler over the node:sqlite D1 shim, seeded through the real
// /api/v1/metrics/* API so every derived status on screen is the server's own
// derivation (nothing is written as a display status).
//
// This is a test/review instrument, not a deployment: no Cloudflare, no email,
// no bridge process, no private data.
//
//   node scripts/tracking-stack.mjs --port 4431 --mode=full --dist=react/dist
//
// Modes:
//   full              every group state + pending rows + a retired group, live agent (transport action)
//   full-paste        same fixtures, but the agent is connected and offline (transport paste)
//   empty-connected   no groups, live agent with metrics support
//   empty-disconnected no groups, no agent
//   outdated          no groups, live agent whose CLI predates the metrics commands (M-11)
//   empty-paste       no groups, agent authenticated before but not live (transport paste)
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { ensureWorkspace } from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const port = Number(arg('port', '4431'));
const mode = arg('mode', 'full');
const origin = `http://127.0.0.1:${port}`;
const WS = 'ws_ken';
const DIST = arg('dist', join(ROOT, 'react', 'dist'));
const BRIDGE = 'selfhosted-bridge-token';

const db = makeDb();
await ensureWorkspace(db);
const principal = { kind: 'user', id: 'ken', workspaceId: WS, scopes: ['*'] };
const env = {
  ORBIT_OBJECTS_DB: db, ORBIT_ARTIFACTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects',
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
};
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const isoAgo = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const dayStr = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

async function callApi(path, { method = 'GET', body, asAgent = false } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (asAgent) headers.authorization = `Bearer ${BRIDGE}`;
  const url = new URL(origin + '/api/v1' + path);
  const request = new Request(url, {
    method, headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handleObjectsApi(request, env, url, asAgent ? { authed: false } : { authed: true, principal });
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
    workflows: 4,
    checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
  };
  if (metricsSupport !== undefined && metricsSupport !== null) body.metrics_support = metricsSupport;
  if (metricsSupport !== undefined && metricsSupport !== null) body.cli_version = cliVersion;
  try {
    await agentApi('/connections/readiness', { method: 'POST', body });
    // The readiness POST stamps liveness; put the liveness back where the mode wants it.
    if (hoursAgo) setRunnerActivity(hoursAgo);
  } catch { /* readiness report is best-effort evidence */ }
}

const seeded = { groups: {}, requests: {}, actions: {} };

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
    body: [{ metric_id: metricId, source: 'Test source', collected_at: isoAgo(1), ...body }],
  });
}

async function observe(groupId, body) {
  await userApi(`/metrics/groups/${groupId}/observe`, { method: 'POST', body });
}

async function mkRequest(prompt) {
  const made = await userApi('/metrics/requests', { method: 'POST', body: { prompt } });
  seeded.requests[prompt] = made.request_id;
  if (made.action_id) seeded.actions[made.request_id] = made.action_id;
  return { id: made.request_id, actionId: made.action_id || null, made };
}

async function claimAction(actionId, worker = 'openclaw') {
  const res = await agentApi(`/agent/actions/${actionId}/claim`, { method: 'POST', body: { worker } });
  return res.token;
}

async function seedFull() {
  setRunnerActivity(0);
  await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 0 });
  setRunnerActivity(0);

  // ── 1. X audience — partial success (1 of 5), linked request needs_input ──
  const xAsk = 'Sign in to X in the browser your agent uses to read your post analytics.';
  const xReq = await mkRequest('track my Twitter audience');
  const xToken = await claimAction(xReq.actionId);
  await agentApi(`/agent/actions/${xReq.actionId}/progress`, {
    method: 'POST', body: { status: 'needs_input', reply: xAsk, token: xToken },
  });
  const xg = await mkGroup('X audience', { purpose: 'track my Twitter audience', request_id: xReq.id });
  const xFollowers = await mkMetric(xg, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'X API', glance: true });
  const xGrowth = await mkMetric(xg, { key: 'follower_growth', label: 'Follower growth', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'X API', next_step: 'Waiting for first reading — follower growth needs two days of history.' });
  const xImpressions = await mkMetric(xg, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'X API' });
  const xEngagement = await mkMetric(xg, { key: 'engagement_rate', label: 'Engagement rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7, source: 'X API' });
  const xReposts = await mkMetric(xg, { key: 'reposts', label: 'Reposts', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'X API' });
  await measure(xFollowers, {
    window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1),
    value: 1284, status: 'ok', collected_at: isoAgo(2),
  });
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

  // ── 2. TikTok audience — Needs access (0 of 3), ask verbatim ─────────────
  const tAsk = 'Sign in to TikTok in the browser your agent uses to read your video analytics.';
  const tReq = await mkRequest('track my TikTok audience');
  const tToken = await claimAction(tReq.actionId);
  await agentApi(`/agent/actions/${tReq.actionId}/progress`, {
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

  // ── 3. YouTube channel — Tracking 2 of 3 metrics ─────────────────────────
  const yAsk = 'Sign in to YouTube in the browser your agent uses to read watch time.';
  const yg = await mkGroup('YouTube channel', { purpose: 'track my YouTube channel' });
  const yViews = await mkMetric(yg, { key: 'views', label: 'Views', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'YouTube' });
  const ySubs = await mkMetric(yg, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', source: 'YouTube' });
  const yWatch = await mkMetric(yg, { key: 'watch_time', label: 'Watch time', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'YouTube' });
  await measure(yViews, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-7), period_end: dayStr(-1), value: 1204, status: 'ok', collected_at: isoAgo(2) });
  await measure(ySubs, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), value: 812, status: 'ok', collected_at: isoAgo(2), source: 'YouTube' });
  await observe(yg, {
    status: 'partial', observed_at: isoAgo(1), needs: [yAsk], lifecycle_intent: 'active',
    metrics: [{ metric_id: yWatch, status: 'needs_access' }],
  });

  // ── 4. Blog traffic — Tracking 3 of 3 metrics ────────────────────────────
  const bg = await mkGroup('Blog traffic', { purpose: 'How the blog is doing' });
  const bUsers = await mkMetric(bg, { key: 'users', label: 'Users', unit: 'count', window_kind: 'trailing_days', window_days: 28, source: 'Google Analytics', glance: true });
  const bSessions = await mkMetric(bg, { key: 'sessions', label: 'Sessions', unit: 'count', window_kind: 'day', source: 'Google Analytics' });
  const bEngaged = await mkMetric(bg, { key: 'engaged_sessions', label: 'Engaged sessions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'Google Analytics' });
  await measure(bUsers, { window_kind: 'trailing_days', window_days: 28, period_start: dayStr(-28), period_end: dayStr(-1), value: 318, status: 'ok', collected_at: isoAgo(2) });
  await measure(bSessions, { window_kind: 'day', period_start: dayStr(-1), period_end: dayStr(-1), value: 12, status: 'ok', collected_at: isoAgo(2) });
  await measure(bEngaged, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-7), period_end: dayStr(-1), value: 107, status: 'ok', collected_at: isoAgo(2) });
  await observe(bg, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active', collection: { mode: 'api', cadence: 'daily', runtime_job_id: `orbit-metrics:${bg}`, runtime: 'openclaw' } });

  // ── 5. Book performance — Tracking 3 of 3 metrics (currency/percent/rating) ─
  const book = await mkGroup('Book performance', { purpose: 'Sales and readership for the book' });
  const kdp = await mkMetric(book, { key: 'royalties', label: 'Royalties', unit: 'currency', currency: 'USD', window_kind: 'month_to_date', source: 'Amazon KDP', glance: true });
  const pages = await mkMetric(book, { key: 'pages_read', label: 'Pages read', unit: 'count', window_kind: 'month_to_date', source: 'Amazon KDP' });
  const rating = await mkMetric(book, { key: 'rating', label: 'Rating', unit: 'rating', window_kind: 'snapshot', source: 'Goodreads' });
  await measure(kdp, { window_kind: 'month_to_date', period_start: `${dayStr(0).slice(0, 8)}01`, period_end: dayStr(0), value: 12.34, status: 'ok', collected_at: isoAgo(2), source: 'Amazon KDP' });
  await measure(pages, { window_kind: 'month_to_date', period_start: `${dayStr(0).slice(0, 8)}01`, period_end: dayStr(0), value: 82, status: 'ok', collected_at: isoAgo(2), source: 'Amazon KDP' });
  await measure(rating, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), value: 4.7, status: 'ok', collected_at: isoAgo(2), source: 'Goodreads' });
  await observe(book, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active' });

  // ── 6. Google Search — Stale (last reading 3 days old, observation expired) ─
  const sg = await mkGroup('Google Search', { purpose: 'Search impressions' });
  const sImp = await mkMetric(sg, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7, source: 'Google Search Console' });
  await measure(sImp, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-8), period_end: dayStr(-2), value: 81, status: 'ok', collected_at: isoAgo(3 * 24) });
  await observe(sg, { status: 'ok', observed_at: isoAgo(3 * 24), lifecycle_intent: 'active' });

  // ── 7. Reddit mentions — Failing (0 working + failure on record) ─────────
  const rReq = await mkRequest('track my Reddit mentions');
  const rToken = await claimAction(rReq.actionId);
  const rErr = "your agent's model call timed out before it read anything";
  await agentApi(`/agent/actions/${rReq.actionId}/fail`, {
    method: 'POST', body: { error: rErr, retryable: false, token: rToken },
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

  // ── 8. Instagram audience — Paused (history kept) ────────────────────────
  const ig = await mkGroup('Instagram audience', { purpose: 'track my Instagram audience' });
  const igFollowers = await mkMetric(ig, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'Instagram' });
  await measure(igFollowers, { window_kind: 'snapshot', period_start: dayStr(-2), period_end: dayStr(-2), value: 412, status: 'ok', collected_at: isoAgo(2 * 24) });
  await observe(ig, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active' });
  await userApi(`/metrics/groups/${ig}`, { method: 'PATCH', body: { lifecycle_intent: 'paused' } });

  // ── 9. Old blog digest — Retired (behind Show retired, off by default) ──
  const old = await mkGroup('Old blog digest', { purpose: 'Retired newsletter digest' });
  const oldSubs = await mkMetric(old, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', source: 'MailerLite' });
  await measure(oldSubs, { window_kind: 'snapshot', period_start: dayStr(-2), period_end: dayStr(-2), value: 120, status: 'ok', collected_at: isoAgo(3) });
  await observe(old, { status: 'ok', observed_at: isoAgo(2), lifecycle_intent: 'active' });
  await userApi(`/metrics/groups/${old}`, { method: 'PATCH', body: { lifecycle_intent: 'retired' } });

  // ── 10. Newsletter — Weekly cadence, still Tracking 2 of 2 after 3 days ──
  const ng = await mkGroup('Newsletter', { purpose: 'Subscribers and open rate' });
  const nSubs = await mkMetric(ng, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', source: 'MailerLite' });
  const nOpen = await mkMetric(ng, { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7, source: 'MailerLite' });
  await measure(nSubs, { window_kind: 'snapshot', period_start: dayStr(-3), period_end: dayStr(-3), value: 8, status: 'ok', collected_at: isoAgo(3 * 24), source: 'MailerLite' });
  await measure(nOpen, { window_kind: 'trailing_days', window_days: 7, period_start: dayStr(-10), period_end: dayStr(-4), value: 42.5, status: 'ok', collected_at: isoAgo(3 * 24), source: 'MailerLite' });
  await observe(ng, { status: 'ok', observed_at: isoAgo(3 * 24), lifecycle_intent: 'active' });
  await userApi(`/metrics/groups/${ng}`, { method: 'PATCH', body: { collection_cadence: 'weekly' } });

  // ── 11. Pending: Podcast downloads — Setting up, interrupted (linked request) ─
  const pReq = await mkRequest('track my podcast downloads');
  await mkGroup('Podcast downloads', { purpose: 'track my podcast downloads', request_id: pReq.id });

  // ── 12. Pending: Threads audience — a live setup request with no group yet ─
  const thReq = await mkRequest('track my threads audience');
  await claimAction(thReq.actionId);

  // ── 13. LinkedIn audience — a finished setup with a reading (done request) ─
  const lReq = await mkRequest('track my LinkedIn audience');
  const lToken = await claimAction(lReq.actionId);
  await agentApi(`/agent/actions/${lReq.actionId}/complete`, {
    method: 'POST',
    body: { reply: "I'm now tracking your LinkedIn audience: followers is working at 2,410.", token: lToken },
  });
  const lg = await mkGroup('LinkedIn audience', { purpose: 'track my LinkedIn audience', request_id: lReq.id });
  const lFollowers = await mkMetric(lg, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'LinkedIn' });
  await measure(lFollowers, { window_kind: 'snapshot', period_start: dayStr(-1), period_end: dayStr(-1), value: 2410, status: 'ok', collected_at: isoAgo(2) });
  await observe(lg, { status: 'ok', observed_at: isoAgo(1), lifecycle_intent: 'active' });
}

if (mode === 'full' || mode === 'full-paste') {
  await seedFull();
  if (mode === 'full-paste') {
    // The agent connected before, but it is not live now (and its last readiness
    // report is older than the live window) -> requests fall back to the paste path.
    setRunnerActivity(1);
    await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 1 });
    setRunnerActivity(1);
  }
} else if (mode === 'empty-connected') {
  setRunnerActivity(0);
  await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 0 });
  setRunnerActivity(0);
} else if (mode === 'outdated') {
  setRunnerActivity(0);
  await reportReadiness({ metricsSupport: false, cliVersion: '0.3.9', hoursAgo: 0 });
  setRunnerActivity(0);
} else if (mode === 'empty-paste') {
  setRunnerActivity(1);
  await reportReadiness({ metricsSupport: true, cliVersion: '0.4.2', hoursAgo: 1 });
  setRunnerActivity(1);
} else if (mode === 'empty-disconnected') {
  // no runner activity, no readiness report
}

// ── test-only hooks: drive the agent side of a setup action through the real API ──
const claimTokens = new Map();

async function testAction(actionId, verb, body = {}) {
  if (verb === 'claim') {
    const res = await agentApi(`/agent/actions/${actionId}/claim`, { method: 'POST', body: { worker: 'openclaw' } });
    claimTokens.set(actionId, res.token);
    return res;
  }
  if (!claimTokens.has(actionId)) {
    const res = await agentApi(`/agent/actions/${actionId}/claim`, { method: 'POST', body: { worker: 'openclaw' } });
    claimTokens.set(actionId, res.token);
  }
  const token = claimTokens.get(actionId);
  if (verb === 'progress') {
    return await agentApi(`/agent/actions/${actionId}/progress`, { method: 'POST', body: { token, ...body } });
  }
  if (verb === 'complete') {
    return await agentApi(`/agent/actions/${actionId}/complete`, { method: 'POST', body: { token, ...body } });
  }
  if (verb === 'fail') {
    return await agentApi(`/agent/actions/${actionId}/fail`, { method: 'POST', body: { token, ...body } });
  }
  throw new Error(`unknown test action verb ${verb}`);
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
      res.end(JSON.stringify({ ok: true, mode, seeded }));
      return;
    }
    if (url.pathname.startsWith('/__test/action/')) {
      const [, , , actionId, verb] = url.pathname.split('/');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      try {
        const out = await testAction(decodeURIComponent(actionId), verb, body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, token: out?.token || null }));
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
      }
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
    res.end(`tracking stack error: ${e.stack || e.message}`);
  }
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ ok: true, mode, origin, seeded }) + '\n');
});
