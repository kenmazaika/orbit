// Metrics platform API — Baijie sprint 11, card I02.
//
// Drives the real HTTP surface through handleObjectsApi with the node:sqlite D1
// shim, so routing, auth, workspace isolation, idempotency and the derived
// status precedence (B01 IA §4.3, B04 contract) are exercised together.
//
// Run: node --test tests/objects/metrics-api.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { ensureWorkspace } from '../../worker/objects/service.ts';
import { isObservationFresh } from '../../worker/objects/metrics-vocab.ts';
import {
  deriveMetricState, deriveGroupDisplay, buildAttention, askShortPhrase,
  normalizeKeyText, slugifyTitle, renderSetupInstruction, containsSecret,
} from '../../worker/objects/metrics.ts';

const WS = 'ws_ken';
const OTHER = 'ws_other';
const BASE = 'https://selfhost.test';
const BRIDGE = 'selfhosted-bridge-token';
const INBOX = 'inbox-agent-token';
const HOUR = 3600 * 1000;

const envFor = (db) => ({
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
  ORBIT_INBOX_TOKEN: INBOX,
  ORBIT_STORAGE_ARTIFACTS: 'objects',
});

function request(db, path, { method = 'GET', body, token, authed = false, principal } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const url = new URL(BASE + '/api/v1' + path);
  return handleObjectsApi(
    new Request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    envFor(db), url, { authed: authed || Boolean(principal), principal },
  );
}

async function call(db, path, opts = {}) {
  const res = await request(db, path, opts);
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}

const user = (workspaceId = WS) => ({ kind: 'user', id: 'ken', workspaceId, scopes: ['*'] });
const authedUser = (db, path, opts = {}) => call(db, path, { ...opts, principal: user() });
const human = (db, path, opts = {}) => call(db, path, { ...opts, principal: user() });

function addAgentToken(db, { id, workspaceId, token, scopes }) {
  const hash = createHash('sha256').update(token).digest('hex');
  db.raw.prepare(`INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, workspaceId, id, hash, scopes.join(','), new Date().toISOString());
}

async function connectRunner(db, token = BRIDGE) {
  const res = await call(db, '/connections/readiness', {
    method: 'POST', token,
    body: {
      at: new Date().toISOString(), install: 'service', workflows: 4,
      checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

const hoursAgo = (h) => new Date(Date.now() - h * HOUR).toISOString();
const dayStr = (offsetDays = -1) => new Date(Date.now() + offsetDays * 86400 * 1000).toISOString().slice(0, 10);

async function makeGroup(db, body = {}) {
  const res = await human(db, '/metrics/groups', { method: 'POST', body: { title: 'X audience', ...body } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.group;
}

async function makeMetric(db, groupId, body = {}) {
  const res = await human(db, `/metrics/groups/${groupId}/metrics`, {
    method: 'POST',
    body: { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', ...body },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.metric;
}

function countRows(db, table) {
  return Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

// ---------------------------------------------------------------- unit checks ---

test('client-side derivation mirrors IA 4.3 including the expired-observation gate', () => {
  const now = '2026-12-28T15:00:00Z';
  const at = (h) => new Date(Date.parse(now) - h * HOUR).toISOString();
  // Per-metric precedence
  assert.equal(deriveMetricState({ latest: null, markNeedsAccess: true, now }), 'needs_access');
  assert.equal(deriveMetricState({ latest: { status: 'failed', collected_at: at(1) }, markNeedsAccess: true, now }), 'needs_access');
  assert.equal(deriveMetricState({ latest: { status: 'failed', collected_at: at(1) }, markNeedsAccess: false, now }), 'failed');
  assert.equal(deriveMetricState({ latest: { status: 'unavailable', collected_at: at(1) }, markNeedsAccess: false, now }), 'unavailable');
  assert.equal(deriveMetricState({ latest: { status: 'ok', collected_at: at(40) }, markNeedsAccess: false, now }), 'stale');
  assert.equal(deriveMetricState({ latest: { status: 'ok', collected_at: at(40) }, markNeedsAccess: true, now }), 'needs_access');
  assert.equal(deriveMetricState({ latest: { status: 'ok', collected_at: at(1) }, markNeedsAccess: true, now }), 'working');
  assert.equal(deriveMetricState({ latest: { status: 'unknown', collected_at: at(1) }, markNeedsAccess: false, now }), 'unknown');
  // Weekly effective freshness: 180 h
  assert.equal(deriveMetricState({ latest: { status: 'ok', collected_at: at(104.5) }, markNeedsAccess: false, cadence: 'weekly', now }), 'working');
  assert.equal(deriveMetricState({ latest: { status: 'ok', collected_at: at(181) }, markNeedsAccess: false, cadence: 'weekly', now }), 'stale');

  // Group precedence
  const base = { metricStates: ['working', 'working'], anyOkReading: true };
  assert.equal(deriveGroupDisplay({ ...base, lifecycleIntent: 'retired', observation: null, observationFresh: false }).display_status, 'retired');
  assert.equal(deriveGroupDisplay({ ...base, lifecycleIntent: 'paused', observation: null, observationFresh: false }).display_status, 'paused');
  assert.deepEqual(
    deriveGroupDisplay({ ...base, lifecycleIntent: 'active', observation: { status: 'ok' }, observationFresh: true }),
    { display_status: 'active', working_metrics: 2, total_metrics: 2, status_label: 'Tracking 2 of 2 metrics' },
  );
  assert.deepEqual(
    deriveGroupDisplay({ metricStates: ['working', 'needs_access'], anyOkReading: true, lifecycleIntent: 'active', observation: { status: 'partial' }, observationFresh: true }),
    { display_status: 'partial', working_metrics: 1, total_metrics: 2, status_label: 'Tracking 1 of 2 metrics' },
  );
  // M = 0 + fresh needs_access/partial -> needs_access (never when something works)
  assert.equal(deriveGroupDisplay({ metricStates: ['needs_access', 'needs_access'], anyOkReading: false, lifecycleIntent: 'active', observation: { status: 'needs_access' }, observationFresh: true }).display_status, 'needs_access');
  assert.equal(deriveGroupDisplay({ metricStates: ['needs_access'], anyOkReading: false, lifecycleIntent: 'setup', observation: { status: 'partial' }, observationFresh: true }).display_status, 'needs_access');
  assert.equal(deriveGroupDisplay({ metricStates: ['working'], anyOkReading: true, lifecycleIntent: 'active', observation: { status: 'needs_access' }, observationFresh: true }).display_status, 'active');
  // failing, setup, stale
  assert.equal(deriveGroupDisplay({ metricStates: ['failed'], anyOkReading: false, lifecycleIntent: 'active', observation: { status: 'failed' }, observationFresh: true }).display_status, 'failing');
  assert.equal(deriveGroupDisplay({ metricStates: ['unknown'], anyOkReading: false, lifecycleIntent: 'setup', observation: null, observationFresh: false }).display_status, 'awaiting_setup');
  assert.equal(deriveGroupDisplay({ metricStates: ['working'], anyOkReading: true, lifecycleIntent: 'setup', observation: { status: 'ok' }, observationFresh: true }).display_status, 'awaiting_setup');
  assert.equal(deriveGroupDisplay({ metricStates: ['stale'], anyOkReading: true, lifecycleIntent: 'active', observation: { status: 'ok' }, observationFresh: true }).display_status, 'stale');
  // An expired observation never produces active/partial (IA §4.2, J7)
  assert.equal(deriveGroupDisplay({ metricStates: ['working'], anyOkReading: true, lifecycleIntent: 'active', observation: { status: 'ok' }, observationFresh: false }).display_status, 'stale');
});

test('attention copy and ask short-words match IA 4.3.3 examples', () => {
  assert.equal(askShortPhrase('Sign in to X in the browser your agent uses to read your post analytics'), 'X sign-in');
  assert.equal(askShortPhrase('Sign in to your newsletter provider so your agent can read open rates'), 'newsletter sign-in');
  assert.equal(askShortPhrase('Add an API key for Google Analytics to your agent\'s secret store'), 'Google Analytics API key');

  // Mixed: 4 blocked of 5, 3 share the X sign-in ask + 1 waiting for history
  const mixed = buildAttention({
    total: 5,
    blocked: [
      { metric_id: 'm1', status: 'needs_access', ask: 'Sign in to X in the browser your agent uses' },
      { metric_id: 'm2', status: 'needs_access', ask: 'Sign in to X in the browser your agent uses' },
      { metric_id: 'm3', status: 'needs_access', ask: 'Sign in to X in the browser your agent uses' },
      { metric_id: 'm4', status: 'unknown', ask: null },
    ],
  });
  assert.equal(mixed.line, '4 of 5 metrics need attention · 3 need your X sign-in');
  assert.equal(mixed.blocked, 4);
  assert.equal(mixed.needs_access, 3);
  assert.equal(mixed.waiting_for_history, 1);

  // All blocked share one ask -> the short form, like the partial fixture
  const shared = buildAttention({
    total: 3,
    blocked: [
      { metric_id: 'm1', status: 'needs_access', ask: 'Sign in to your newsletter provider so your agent can read open rates' },
    ],
  });
  assert.equal(shared.line, '1 of 3 metrics need your newsletter sign-in');
  // No blocked metrics -> no line
  assert.equal(buildAttention({ total: 3, blocked: [] }).line, null);
});

test('the API derivation functions agree with every B04 contract fixture case', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/metrics/daily-report-v1.json', import.meta.url), 'utf8'));
  const NOW = new Date(fixture.now);
  for (const [name, report] of Object.entries(fixture.cases)) {
    for (const g of [...report.groups, ...report.pending_groups]) {
      const cadence = g.collection_cadence || 'daily';
      const observation = g.observation || null;
      const observationFresh = observation ? isObservationFresh(observation.observed_at, cadence, NOW) : false;
      const states = g.metrics.map((m) => {
        const mark = observationFresh && observation?.metrics
          ? (observation.metrics.find((x) => x.metric_id === m.metric_id) || {}).status === 'needs_access'
          : false;
        const latest = m.reading_status
          ? { status: m.reading_status, collected_at: m.collected_at || null }
          : null;
        // A working reading in the fixture is only "ok + within freshness"; the
        // fixture's expected per-metric state is carried by stale/status.
        const state = deriveMetricState({
          latest, markNeedsAccess: mark, freshnessHours: m.freshness_hours ?? 36, cadence, now: NOW,
        });
        return state;
      });
      const anyOkReading = g.metrics.some((m) => m.reading_status === 'ok');
      const derived = deriveGroupDisplay({
        lifecycleIntent: g.lifecycle_intent, observation: observationFresh ? observation : null,
        observationFresh, metricStates: states, anyOkReading,
      });
      assert.equal(derived.display_status, g.display_status, `${name}/${g.group_id} display_status`);
      assert.equal(derived.status_label, g.status_label, `${name}/${g.group_id} status_label`);
      assert.equal(derived.working_metrics, g.working_metrics, `${name}/${g.group_id} working_metrics`);
      assert.equal(derived.total_metrics, g.metrics.length, `${name}/${g.group_id} total_metrics`);
      if (g.needs_attention) {
        const blocked = g.metrics
          .map((m, i) => ({ metric_id: m.metric_id, status: states[i], ask: observation?.needs?.[0] || null }))
          .filter((m) => m.status !== 'working');
        const attention = buildAttention({ blocked, total: g.metrics.length });
        assert.equal(attention.line, g.needs_attention, `${name}/${g.group_id} attention line`);
      }
    }
  }
});

test('normalization, slugging and secret scanning helpers', () => {
  assert.equal(normalizeKeyText('  X  Audience!! '), 'x audience');
  assert.equal(normalizeKeyText('Track my Twitter audience'), normalizeKeyText('track my twitter-audience.'));
  assert.equal(slugifyTitle('X audience'), 'x-audience');
  assert.equal(slugifyTitle('!!!'), 'tracked-group');
  assert.match(slugifyTitle('x'), /^[a-z0-9-]{2,40}$/);
  assert.equal(containsSecret('sk-abcdefgh12345678'), true);
  assert.equal(containsSecret('ghp_abcdefgh12345678'), true);
  assert.equal(containsSecret('Authorization: Bearer abcdefgh12345678'), true);
  assert.equal(containsSecret('run pass show orbit'), true);
  assert.equal(containsSecret('see ~/.config/orbit-bridge.env'), true);
  assert.equal(containsSecret('Sign in to X in the browser your agent uses'), false);
  assert.equal(containsSecret('Add an API key for <source> to your agent\'s secret store'), false);
});

// ------------------------------------------------------------------ groups ---

test('group create normalizes title/slug and returns the existing group on a normalized match', async () => {
  const db = makeDb();
  const first = await human(db, '/metrics/groups', { method: 'POST', body: { title: '  X Audience!! ', purpose: 'how my Twitter audience is doing' } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const group = first.body.group;
  assert.match(group.id, /^grp_[0-9a-f]{16}$/);
  assert.equal(group.title, 'X Audience!!');
  assert.equal(group.slug, 'x-audience');
  assert.equal(group.lifecycle_intent, 'setup');
  assert.equal(group.collection_cadence, 'daily');
  assert.equal(group.collection_time, '06:30');
  assert.equal(group.include_in_report, true);
  assert.equal(group.display_status, 'awaiting_setup');
  assert.equal(group.status_label, 'Setting up');
  assert.equal(first.body.existing, undefined);

  // Normalized title match (lowercase, punctuation stripped) -> same id, 200
  const dup = await human(db, '/metrics/groups', { method: 'POST', body: { title: 'x-audience.' } });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.existing, true);
  assert.equal(dup.body.group.id, group.id);
  assert.equal(countRows(db, 'obj_objects'), 1, 'never a second group');

  // Explicit slug is normalized and validated; a slug match also dedupes
  const bySlug = await human(db, '/metrics/groups', { method: 'POST', body: { title: 'Blog Traffic', slug: 'My-Blog' } });
  assert.equal(bySlug.status, 201);
  assert.equal(bySlug.body.group.slug, 'my-blog');
  const slugClash = await human(db, '/metrics/groups', { method: 'POST', body: { title: 'Something Else', slug: 'my-blog' } });
  assert.equal(slugClash.status, 200);
  assert.equal(slugClash.body.existing, true);
  assert.equal(slugClash.body.group.id, bySlug.body.group.id);

  const badSlug = await human(db, '/metrics/groups', { method: 'POST', body: { title: 'Nope', slug: '!!' } });
  assert.equal(badSlug.status, 422);
  assert.equal(badSlug.body.error, 'invalid_slug');
  const noTitle = await human(db, '/metrics/groups', { method: 'POST', body: { title: '   ' } });
  assert.equal(noTitle.status, 422);
  assert.equal(noTitle.body.error, 'title_required');

  const listed = await human(db, '/metrics/groups');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.groups.length, 2);
  assert.ok(listed.body.groups.every((g) => 'display_status' in g && 'latest' in g));
});

test('group PATCH updates editable intent fields and validates glance ids and lifecycle', async () => {
  const db = makeDb();
  const group = await makeGroup(db);
  const metric = await makeMetric(db, group.id);

  const patched = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { title: 'X audience', collection_cadence: 'weekly', collection_time: '05:15', include_in_report: false, glance_metric_ids: [metric.id] } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.group.collection_cadence, 'weekly');
  assert.equal(patched.body.group.collection_time, '05:15');
  assert.equal(patched.body.group.include_in_report, false);
  assert.deepEqual(patched.body.group.glance_metric_ids, [metric.id]);

  const badGlance = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { glance_metric_ids: ['met_notametric'] } });
  assert.equal(badGlance.status, 422);
  assert.equal(badGlance.body.error, 'invalid_glance_metric_ids');
  const tooMany = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { glance_metric_ids: [metric.id, metric.id, metric.id] } });
  assert.equal(tooMany.status, 422);

  const badCadence = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { collection_cadence: 'hourly' } });
  assert.equal(badCadence.status, 422);

  // Active without a verified reading is refused (Orbit shows nothing unconfirmed)
  const activeNoReading = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { lifecycle_intent: 'active' } });
  assert.equal(activeNoReading.status, 422);
  assert.equal(activeNoReading.body.error, 'active_requires_verified_reading');

  const paused = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { lifecycle_intent: 'paused' } });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.group.display_status, 'paused');
  assert.equal(paused.body.group.status_label, 'Paused');
  const retired = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { lifecycle_intent: 'retired' } });
  assert.equal(retired.status, 200);
  assert.equal(retired.body.group.display_status, 'retired');

  // Unknown keys are ignored, not stored
  const junk = await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { nonsense: true, title: 'X audience' } });
  assert.equal(junk.status, 200);
  const raw = JSON.parse(db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(group.id).data_json);
  assert.equal('nonsense' in raw, false);
});

// ----------------------------------------------------------------- metrics ---

test('metric create is key-upserted per group, validates units/windows, PATCH and soft retire', async () => {
  const db = makeDb();
  const group = await makeGroup(db);
  const m = await makeMetric(db, group.id, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', glance: true });
  assert.match(m.id, /^met_[0-9a-f]{16}$/);
  assert.equal(m.key, 'followers');
  assert.equal(m.freshness_hours, 36);
  assert.equal(m.effective_freshness_hours, 36);
  assert.equal(m.lifecycle_intent, 'active');

  // key match -> existing:true, no duplicate metric
  const dup = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'followers', label: 'Other label', unit: 'count', window_kind: 'snapshot' } });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.existing, true);
  assert.equal(dup.body.metric.id, m.id);

  // Unlisted unit degrades to `number`, with its stated label (AC-M7)
  const odd = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'widgets', label: 'Widgets', unit: 'widgets', window_kind: 'snapshot', unit_label: 'widgets' } });
  assert.equal(odd.status, 201, JSON.stringify(odd.body));
  assert.equal(odd.body.metric.unit, 'number');
  assert.equal(odd.body.metric.unit_label, 'widgets');

  // trailing_days requires window_days; other kinds refuse it
  const missingDays = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'reposts', label: 'Reposts', unit: 'count', window_kind: 'trailing_days' } });
  assert.equal(missingDays.status, 422);
  assert.equal(missingDays.body.error, 'window_days_required');
  const posts = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'reposts', label: 'Reposts', unit: 'count', window_kind: 'trailing_days', window_days: 7 } });
  assert.equal(posts.status, 201, JSON.stringify(posts.body));
  assert.equal(posts.body.metric.window_days, 7);
  const badDays = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'bad_w', label: 'Bad', unit: 'count', window_kind: 'snapshot', window_days: 7 } });
  assert.equal(badDays.status, 422);
  assert.equal(badDays.body.error, 'window_days_not_allowed');
  const badWindow = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'bad_k', label: 'Bad', unit: 'count', window_kind: 'week' } });
  assert.equal(badWindow.status, 422);
  assert.equal(badWindow.body.error, 'invalid_window_kind');

  // currency defaults to USD and validates the code
  const money = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'royalties_mtd', label: 'Est. royalties', unit: 'currency', window_kind: 'month_to_date' } });
  assert.equal(money.status, 201);
  assert.equal(money.body.metric.currency, 'USD');
  assert.equal(money.body.metric.precision, 2);
  const badCurrency = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'money2', label: 'Money', unit: 'currency', currency: 'US', window_kind: 'snapshot' } });
  assert.equal(badCurrency.status, 422);
  assert.equal(badCurrency.body.error, 'invalid_currency');

  // Invalid key and missing required fields
  const badKey = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'a', label: 'A', unit: 'count', window_kind: 'snapshot' } });
  assert.equal(badKey.status, 422);
  assert.equal(badKey.body.error, 'invalid_key');
  const noUnit = await human(db, `/metrics/groups/${group.id}/metrics`, { method: 'POST', body: { key: 'nounit', label: 'No unit', window_kind: 'snapshot' } });
  assert.equal(noUnit.status, 422);
  assert.equal(noUnit.body.error, 'unit_required');

  // Attention rules validated (max 4, closed shapes)
  const rules = await human(db, `/metrics/${posts.body.metric.id}`, { method: 'PATCH', body: { attention_rules: [{ when: 'value_at_most', value: 0, title: 'Reposts are zero' }, { when: 'status_is', values: ['unknown', 'unavailable'] }] } });
  assert.equal(rules.status, 200, JSON.stringify(rules.body));
  assert.equal(rules.body.metric.attention_rules.length, 2);
  const badRules = await human(db, `/metrics/${posts.body.metric.id}`, { method: 'PATCH', body: { attention_rules: [{ when: 'value_at_most', value: 0 }, { when: 'value_at_most', value: 1 }, { when: 'value_at_most', value: 2 }, { when: 'value_at_most', value: 3 }, { when: 'value_at_most', value: 4 }] } });
  assert.equal(badRules.status, 422);
  assert.equal(badRules.body.error, 'invalid_attention_rules');

  // PATCH merges with the current definition and re-validates coherence
  const patched = await human(db, `/metrics/${m.id}`, { method: 'PATCH', body: { label: 'Followers (all)', window_kind: 'trailing_days', window_days: 28, notes: 'from the public profile' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.metric.label, 'Followers (all)');
  assert.equal(patched.body.metric.window_kind, 'trailing_days');
  assert.equal(patched.body.metric.window_days, 28);
  const incoherent = await human(db, `/metrics/${m.id}`, { method: 'PATCH', body: { window_kind: 'snapshot' } });
  assert.equal(incoherent.status, 200, 'snapshot drops window_days');
  assert.equal(incoherent.body.metric.window_days, null);

  // Soft retire keeps the row and its readings
  const retired = await human(db, `/metrics/${m.id}`, { method: 'DELETE' });
  assert.equal(retired.status, 200);
  assert.equal(retired.body.retired, true);
  const row = db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(m.id);
  assert.equal(JSON.parse(row.data_json).lifecycle_intent, 'retired');
  assert.equal(countRows(db, 'obj_objects'), 5);

  const badMetric = await human(db, '/metrics/met_doesnotexist', { method: 'PATCH', body: { label: 'x' } });
  assert.equal(badMetric.status, 404);
});

// ------------------------------------------------------------ measurements ---

test('measurements: strict validation, 0 vs null vs unknown, idempotency and supersede', async () => {
  const db = makeDb();
  const group = await makeGroup(db);
  const followers = await makeMetric(db, group.id, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot' });
  const openRate = await makeMetric(db, group.id, { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });
  const rating = await makeMetric(db, group.id, { key: 'rating', label: 'Rating', unit: 'rating', window_kind: 'snapshot' });
  const post = (rows) => human(db, '/metrics/measurements', { method: 'POST', body: rows });
  const base = {
    metric_id: followers.id, window_kind: 'snapshot', period_start: '2026-12-27', period_end: '2026-12-27',
    value: 0, status: 'ok', source: 'X API', collected_at: '2026-12-28T06:02:00.000Z',
  };

  // A genuine 0 is stored as 0 with status ok (never null, never rewritten)
  const zero = await post([{ ...base, extra_unknown: 'ignored', migration_run_id: 'run_should_be_ignored' }]);
  assert.equal(zero.status, 200, JSON.stringify(zero.body));
  assert.deepEqual(zero.body, { written: 1, unchanged: 0, superseded: 0, rejected: [] });
  let rows = await human(db, `/metrics/measurements?metric_id=${followers.id}&current=1`);
  assert.equal(rows.body.measurements.length, 1);
  assert.equal(rows.body.measurements[0].value, 0);
  assert.equal(rows.body.measurements[0].status, 'ok');
  assert.equal(rows.body.measurements[0].migration_run_id, null, 'normal agent writes never set a migration tag');

  // Re-post identical period + value -> unchanged, no new row
  const again = await post([base]);
  assert.deepEqual(again.body, { written: 0, unchanged: 1, superseded: 0, rejected: [] });
  assert.equal(countRows(db, 'obj_measurements'), 1);

  // Corrected value supersedes the current row and keeps history
  const corrected = await post([{ ...base, value: 3 }]);
  assert.deepEqual(corrected.body, { written: 0, unchanged: 0, superseded: 1, rejected: [] });
  assert.equal(countRows(db, 'obj_measurements'), 2);
  const current = await human(db, `/metrics/measurements?metric_id=${followers.id}&current=1`);
  assert.equal(current.body.measurements.length, 1);
  assert.equal(current.body.measurements[0].value, 3);
  const all = await human(db, `/metrics/measurements?metric_id=${followers.id}`);
  assert.equal(all.body.measurements.length, 2);
  assert.ok(all.body.measurements.some((m) => m.superseded_at));
  // Re-posting the same correction against the new current row is unchanged again
  const reCorrect = await post([{ ...base, value: 3 }]);
  assert.deepEqual(reCorrect.body, { written: 0, unchanged: 1, superseded: 0, rejected: [] });

  // Invalid rows are rejected individually with reasons; the batch still writes the good ones
  const openBase = {
    metric_id: openRate.id, window_kind: 'trailing_days', window_days: 7,
    period_start: '2026-12-19', period_end: '2026-12-25',
    value: 42.1, status: 'ok', source: 'MailerLite', collected_at: '2026-12-28T06:02:00.000Z',
  };
  const batch = await post([
    { ...base, metric_id: followers.id, period_start: '2026-12-26', period_end: '2026-12-26', value: 5 },
    { ...base, metric_id: followers.id, period_start: '2026-12-25', period_end: '2026-12-25', value: null, status: 'ok' },
    { ...base, metric_id: followers.id, period_start: '2026-12-24', period_end: '2026-12-24', value: 0, status: 'unknown' },
    { ...base, metric_id: followers.id, period_start: '2026-12-23', period_end: '2026-12-22', value: 1 },
    { ...base, metric_id: followers.id, status: 'bogus', period_start: '2026-12-22', period_end: '2026-12-22', value: null },
    { ...base, metric_id: followers.id, period_start: '2026-12-21', period_end: '2026-12-21', value: null, status: 'failed' },
    { ...openBase, value: 120, period_start: '2026-12-26', period_end: '2026-12-26' },
    { ...openBase, window_days: undefined, period_start: '2026-12-18', period_end: '2026-12-24' },
    { ...openBase },
    { ...base, metric_id: rating.id, period_start: '2026-12-27', period_end: '2026-12-27', value: 6 },
    { ...base, metric_id: rating.id, period_start: '2026-12-27', period_end: '2026-12-27', value: 2.63 },
    { ...base, metric_id: followers.id, period_start: '2026-12-20', period_end: '2026-12-20', value: 1, source: '' },
    { ...base, metric_id: followers.id, period_start: '2026-12-19', period_end: '2026-12-19', value: 1, collected_at: 'not-a-date' },
  ]);
  assert.equal(batch.status, 200);
  assert.equal(batch.body.written, 3, JSON.stringify(batch.body));
  assert.deepEqual(batch.body.rejected, [
    { index: 1, reason: 'null_value_requires_status' },
    { index: 2, reason: 'value_requires_status_ok' },
    { index: 3, reason: 'period_end_before_start' },
    { index: 4, reason: 'invalid_status' },
    { index: 5, reason: 'failed_requires_error' },
    { index: 6, reason: 'percent_out_of_range' },
    { index: 7, reason: 'window_days_required' },
    { index: 9, reason: 'rating_out_of_range' },
    { index: 11, reason: 'source_required' },
    { index: 12, reason: 'invalid_collected_at' },
  ]);
  // Failed with provenance.error is stored with a null value
  const failed = await post([{ ...base, metric_id: followers.id, period_start: '2026-12-18', period_end: '2026-12-18', value: null, status: 'failed', provenance: { error: 'Rate-limited at 06:00' } }]);
  assert.equal(failed.body.written, 1, JSON.stringify(failed.body));
  const failedRow = db.raw.prepare("SELECT value, status, provenance_json FROM obj_measurements WHERE period_start = '2026-12-18'").get();
  assert.equal(failedRow.value, null);
  assert.match(failedRow.provenance_json, /Rate-limited/);

  // body must be an array
  const notArray = await human(db, '/metrics/measurements', { method: 'POST', body: { measurements: [base] } });
  assert.equal(notArray.status, 400);
  assert.equal(notArray.body.error, 'array_required');
});

test('measurements: a metric in another workspace is a 404 and writes nothing', async () => {
  const db = makeDb();
  await ensureWorkspace(db, { id: OTHER, slug: 'other', name: 'Other' });
  const otherGroup = (await call(db, '/metrics/groups', { method: 'POST', principal: user(OTHER), body: { title: 'Other group' } })).body.group;
  const otherMetric = (await call(db, `/metrics/groups/${otherGroup.id}/metrics`, { method: 'POST', principal: user(OTHER), body: { key: 'users', label: 'Users', unit: 'count', window_kind: 'snapshot' } })).body.metric;

  const before = countRows(db, 'obj_measurements');
  const res = await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{
      metric_id: otherMetric.id, window_kind: 'snapshot', period_start: '2026-12-27', period_end: '2026-12-27',
      value: 1, status: 'ok', source: 'x', collected_at: new Date().toISOString(),
    }],
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'not_found');
  assert.equal(countRows(db, 'obj_measurements'), before);
  const read = await human(db, `/metrics/measurements?metric_id=${otherMetric.id}`);
  assert.equal(read.status, 404);
  const all = await human(db, '/metrics/measurements');
  assert.equal(all.body.measurements.length, 0);
});

// ------------------------------------------------- observations & status ----

async function groupDetail(db, groupId) {
  const res = await human(db, `/metrics/groups/${groupId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test('derived status: full -> partial -> needs_access -> setting_up precedence through the API', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Newsletter' });
  const subs = await makeMetric(db, group.id, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot' });
  const opens = await makeMetric(db, group.id, { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });

  // Setting up: no verified reading; observe cannot mark the group active
  const noReadingObs = await human(db, `/metrics/groups/${group.id}/observe`, {
    method: 'POST',
    body: { status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: subs.id, status: 'ok' }], lifecycle_intent: 'active' },
  });
  assert.equal(noReadingObs.status, 422);
  assert.equal(noReadingObs.body.error, 'active_requires_verified_reading');
  let detail = await groupDetail(db, group.id);
  assert.equal(detail.group.display_status, 'awaiting_setup');
  assert.equal(detail.group.status_label, 'Setting up');
  assert.equal(detail.observations.length, 0);

  // needs_access requires a non-empty needs array
  const badNeeds = await human(db, `/metrics/groups/${group.id}/observe`, {
    method: 'POST',
    body: { status: 'needs_access', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: subs.id, status: 'needs_access' }] },
  });
  assert.equal(badNeeds.status, 422);
  assert.equal(badNeeds.body.error, 'needs_required');

  // Needs access: nothing collectable
  const needsObs = await human(db, `/metrics/groups/${group.id}/observe`, {
    method: 'POST',
    body: {
      status: 'needs_access', observed_at: hoursAgo(0),
      needs: ['Sign in to your newsletter provider so your agent can read open rates'],
      metrics: [{ metric_id: subs.id, status: 'needs_access' }, { metric_id: opens.id, status: 'needs_access' }],
    },
  });
  assert.equal(needsObs.status, 200, JSON.stringify(needsObs.body));
  assert.equal(needsObs.body.display_status, 'needs_access');
  assert.equal(needsObs.body.group.status_label, 'Needs access');
  assert.equal(needsObs.body.group.attention.needs_access, 2);

  // First ok reading + observe lifecycle active -> tracking; then partial with one blocked
  const ok = await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-27', period_end: '2026-12-27', value: 8, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) }],
  });
  assert.equal(ok.body.written, 1, JSON.stringify(ok.body));
  const partialObs = await human(db, `/metrics/groups/${group.id}/observe`, {
    method: 'POST',
    body: {
      status: 'partial', observed_at: hoursAgo(0),
      needs: ['Sign in to your newsletter provider so your agent can read open rates'],
      metrics: [{ metric_id: subs.id, status: 'ok' }, { metric_id: opens.id, status: 'needs_access' }],
      lifecycle_intent: 'active',
    },
  });
  assert.equal(partialObs.status, 200, JSON.stringify(partialObs.body));
  assert.equal(partialObs.body.display_status, 'partial');
  assert.equal(partialObs.body.group.status_label, 'Tracking 1 of 2 metrics');
  assert.equal(partialObs.body.group.lifecycle_intent, 'active');
  assert.equal(partialObs.body.group.attention.blocked, 1);
  assert.equal(partialObs.body.group.attention.line, '1 of 2 metrics need your newsletter sign-in');
  assert.equal(partialObs.body.group.attention.waiting_for_history, 0);

  detail = await groupDetail(db, group.id);
  assert.equal(detail.group.display_status, 'partial');
  const subsView = detail.metrics.find((m) => m.id === subs.id);
  const opensView = detail.metrics.find((m) => m.id === opens.id);
  assert.equal(subsView.status, 'working');
  assert.equal(subsView.value, 8);
  assert.equal(opensView.status, 'needs_access');
  assert.equal(opensView.blocked_reason, 'needs_access');
  assert.equal(opensView.value, null, 'blocked metric never shows a fabricated 0');
  assert.equal(opensView.ask, 'Sign in to your newsletter provider so your agent can read open rates');
  assert.equal(opensView.next_step_resolved, 'Sign in to your newsletter provider so your agent can read open rates');

  // Second metric gets a reading; observe ok -> full
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: opens.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', value: 42.1, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) }],
  });
  const fullObs = await human(db, `/metrics/groups/${group.id}/observe`, {
    method: 'POST',
    body: {
      status: 'ok', observed_at: hoursAgo(0), needs: [],
      metrics: [{ metric_id: subs.id, status: 'ok' }, { metric_id: opens.id, status: 'ok' }],
      lifecycle_intent: 'active',
    },
  });
  assert.equal(fullObs.body.display_status, 'active');
  assert.equal(fullObs.body.group.status_label, 'Tracking 2 of 2 metrics');
  assert.equal(fullObs.body.group.attention.line, null);
  assert.equal(fullObs.body.group.attention.needed, false);
  // Never stores display status
  const rawData = JSON.parse(db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(group.id).data_json);
  assert.equal('display_status' in rawData, false);
  assert.equal('status_label' in rawData, false);
});

test('derived status: failed, stale, expired observation and weekly cadence budgets', async () => {
  const db = makeDb();
  const nowObs = () => hoursAgo(0);

  // Failing group: M = 0 and a failed reading/observation
  const failGroup = await makeGroup(db, { title: 'Google Search' });
  const impressions = await makeMetric(db, failGroup.id, { key: 'impressions_7d', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  const clicks = await makeMetric(db, failGroup.id, { key: 'clicks', label: 'Clicks', unit: 'count', window_kind: 'snapshot' });
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [
      { metric_id: impressions.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', value: null, status: 'failed', source: 'Google Search Console', collected_at: hoursAgo(1), provenance: { error: 'Rate-limited by the source at 06:00' } },
      { metric_id: clicks.id, window_kind: 'snapshot', period_start: '2026-12-26', period_end: '2026-12-26', value: 0, status: 'ok', source: 'Google Search Console', collected_at: hoursAgo(40) },
    ],
  });
  const failedObs = await human(db, `/metrics/groups/${failGroup.id}/observe`, {
    method: 'POST',
    body: { status: 'failed', observed_at: nowObs(), needs: [], metrics: [{ metric_id: impressions.id, status: 'failed' }, { metric_id: clicks.id, status: 'ok' }] },
  });
  assert.equal(failedObs.status, 200, JSON.stringify(failedObs.body));
  // clicks is 40h old -> stale; M = 0; fresh failed observation -> failing
  assert.equal(failedObs.body.display_status, 'failing');
  assert.equal(failedObs.body.group.status_label, 'Failing');
  const failDetail = await groupDetail(db, failGroup.id);
  const impView = failDetail.metrics.find((m) => m.id === impressions.id);
  const clickView = failDetail.metrics.find((m) => m.id === clicks.id);
  assert.equal(impView.status, 'failed');
  assert.equal(impView.status_label, "Couldn't collect");
  assert.equal(clickView.status, 'stale');
  assert.equal(clickView.stale, true);
  assert.match(clickView.status_label, /^Stale · as of /);
  assert.equal(clickView.value, 0, 'a stale ok reading keeps its real value (0)');

  // All stale, no failure -> stale
  const staleGroup = await makeGroup(db, { title: 'Weekly newsletter' });
  await human(db, `/metrics/groups/${staleGroup.id}`, { method: 'PATCH', body: { collection_cadence: 'weekly' } });
  const weeklyMetric = await makeMetric(db, staleGroup.id, { key: 'open_rate_weekly', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });
  // 181 h old: stale for weekly (effective freshness 180 h), whereas daily would have been stale since 36 h
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: weeklyMetric.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-12', period_end: '2026-12-18', value: 42.1, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(181) }],
  });
  const staleObs = await human(db, `/metrics/groups/${staleGroup.id}/observe`, {
    method: 'POST', body: { status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: weeklyMetric.id, status: 'ok' }], lifecycle_intent: 'active' },
  });
  assert.equal(staleObs.status, 200, JSON.stringify(staleObs.body));
  assert.equal(staleObs.body.display_status, 'stale');
  assert.equal(staleObs.body.group.status_label, 'Stale');
  const staleDetail = await groupDetail(db, staleGroup.id);
  assert.equal(staleDetail.metrics[0].stale, true);
  assert.equal(staleDetail.metrics[0].effective_freshness_hours, 180);

  // Weekly freshness: a reading 104.5 h old is still working (weekly budget 180 h)
  const weeklyFresh = await makeGroup(db, { title: 'Weekly fresh' });
  await human(db, `/metrics/groups/${weeklyFresh.id}`, { method: 'PATCH', body: { collection_cadence: 'weekly' } });
  const wm = await makeMetric(db, weeklyFresh.id, { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: wm.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-18', period_end: '2026-12-24', value: 42.1, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(104.5) }],
  });
  const weeklyObs = await human(db, `/metrics/groups/${weeklyFresh.id}/observe`, {
    method: 'POST', body: { status: 'ok', observed_at: hoursAgo(100), needs: [], metrics: [{ metric_id: wm.id, status: 'ok' }], lifecycle_intent: 'active' },
  });
  assert.equal(weeklyObs.status, 200, JSON.stringify(weeklyObs.body));
  assert.equal(weeklyObs.body.display_status, 'active');
  assert.equal(weeklyObs.body.group.status_label, 'Tracking 1 of 1 metrics');

  // Expired observation (daily TTL 30 h) with a fresh reading never produces active/partial
  const expiredGroup = await makeGroup(db, { title: 'Blog traffic' });
  const em = await makeMetric(db, expiredGroup.id, { key: 'sessions', label: 'Sessions', unit: 'count', window_kind: 'day' });
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: em.id, window_kind: 'day', period_start: dayStr(-1), period_end: dayStr(-1), value: 12, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(1) }],
  });
  const expiredObs = await human(db, `/metrics/groups/${expiredGroup.id}/observe`, {
    method: 'POST', body: { status: 'ok', observed_at: hoursAgo(31), needs: [], metrics: [{ metric_id: em.id, status: 'ok' }], lifecycle_intent: 'active' },
  });
  assert.equal(expiredObs.status, 200, JSON.stringify(expiredObs.body));
  assert.equal(expiredObs.body.display_status, 'stale', 'an expired observation can never produce active');
  assert.equal(expiredObs.body.group.status_label, 'Stale');

  // A metric marked needs_access in a fresh observation still counts as working
  // when its own reading is fresh ok (the mark never overrides evidence).
  const markGroup = await makeGroup(db, { title: 'Mixed signals' });
  const mm = await makeMetric(db, markGroup.id, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot' });
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: mm.id, window_kind: 'snapshot', period_start: '2026-12-27', period_end: '2026-12-27', value: 1284, status: 'ok', source: 'X', collected_at: hoursAgo(1) }],
  });
  const workingWins = await human(db, `/metrics/groups/${markGroup.id}/observe`, {
    method: 'POST',
    body: { status: 'partial', observed_at: hoursAgo(0), needs: ['Sign in to X'], metrics: [{ metric_id: mm.id, status: 'needs_access' }], lifecycle_intent: 'active' },
  });
  assert.equal(workingWins.status, 200, JSON.stringify(workingWins.body));
  assert.equal(workingWins.body.display_status, 'active');
  const wwDetail = await groupDetail(db, markGroup.id);
  assert.equal(wwDetail.metrics[0].status, 'working');
});

test('observe validation: metric marks, secrets in needs/notes, partial with zero working is Needs access', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'X audience' });
  const followers = await makeMetric(db, group.id, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot' });
  const impressions = await makeMetric(db, group.id, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  const observe = (body) => human(db, `/metrics/groups/${group.id}/observe`, { method: 'POST', body });

  const unknownMetric = await observe({ status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: 'met_nope', status: 'ok' }] });
  assert.equal(unknownMetric.status, 422);
  assert.equal(unknownMetric.body.error, 'unknown_metric');

  // needs_access mark only inside needs_access/partial observations
  const wrongStatus = await observe({ status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: followers.id, status: 'needs_access' }] });
  assert.equal(wrongStatus.status, 422);
  assert.equal(wrongStatus.body.error, 'metric_status_not_allowed');

  const badStatus = await observe({ status: 'sleepy', observed_at: hoursAgo(0), needs: [], metrics: [] });
  assert.equal(badStatus.status, 422);
  assert.equal(badStatus.body.error, 'invalid_status');
  const onlyActive = await observe({ status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [], lifecycle_intent: 'paused' });
  assert.equal(onlyActive.status, 422);
  assert.equal(onlyActive.body.error, 'lifecycle_intent_not_allowed');

  // token-shaped ask text is refused (AC-I4 S7)
  const secretNeeds = await observe({ status: 'needs_access', observed_at: hoursAgo(0), needs: ['Use token sk-abcdefgh12345678'], metrics: [{ metric_id: impressions.id, status: 'needs_access' }] });
  assert.equal(secretNeeds.status, 422);
  assert.equal(secretNeeds.body.error, 'secret_in_text');
  const secretNote = await observe({ status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [], note: 'see ~/.config/orbit-bridge.env' });
  assert.equal(secretNote.status, 422);
  assert.equal(secretNote.body.error, 'secret_in_text');

  // partial with zero working metrics is Needs access (IA §4.3.2 row 3)
  const zeroPartial = await observe({
    status: 'partial', observed_at: hoursAgo(0), needs: ['Sign in to X in the browser your agent uses'],
    metrics: [{ metric_id: followers.id, status: 'unknown' }, { metric_id: impressions.id, status: 'needs_access' }],
  });
  assert.equal(zeroPartial.status, 200, JSON.stringify(zeroPartial.body));
  assert.equal(zeroPartial.body.display_status, 'needs_access');
  assert.equal(zeroPartial.body.group.attention.waiting_for_history, 1);
  assert.equal(zeroPartial.body.group.attention.needs_access, 1);
});

// ----------------------------------------------------- workspace isolation ---

test('workspace isolation: every group/metric/measurement/request route is 404 across workspaces', async () => {
  const db = makeDb();
  await ensureWorkspace(db, { id: OTHER, slug: 'other', name: 'Other' });
  const groupA = await makeGroup(db, { title: 'A group' });
  const metricA = await makeMetric(db, groupA.id, { key: 'a_metric', label: 'A metric', unit: 'count', window_kind: 'snapshot' });
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: metricA.id, window_kind: 'snapshot', period_start: '2026-12-27', period_end: '2026-12-27', value: 1, status: 'ok', source: 'x', collected_at: hoursAgo(1) }],
  });
  const other = user(OTHER);
  const inB = (path, opts = {}) => call(db, path, { ...opts, principal: other });

  // B cannot see or touch A's group/metric by id
  for (const [path, opts] of [
    [`/metrics/groups/${groupA.id}`, {}],
    [`/metrics/groups/${groupA.id}`, { method: 'PATCH', body: { title: 'stolen' } }],
    [`/metrics/groups/${groupA.id}/metrics`, { method: 'POST', body: { key: 'x_metric', label: 'X', unit: 'count', window_kind: 'snapshot' } }],
    [`/metrics/groups/${groupA.id}/observe`, { method: 'POST', body: { status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [] } }],
    [`/metrics/${metricA.id}`, { method: 'PATCH', body: { label: 'stolen' } }],
    [`/metrics/${metricA.id}`, { method: 'DELETE' }],
    [`/metrics/measurements?metric_id=${metricA.id}`, {}],
  ]) {
    const res = await inB(path, opts);
    assert.equal(res.status, 404, `${opts.method || 'GET'} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, 'not_found');
  }
  // B's list and desired never contain A's rows
  assert.equal((await inB('/metrics/groups')).body.groups.length, 0);
  assert.equal((await inB('/metrics/desired')).body.groups.length, 0);
  assert.equal((await inB('/metrics/measurements')).body.measurements.length, 0);

  // B creating a group/metric is invisible to A
  const groupB = (await inB('/metrics/groups', { method: 'POST', body: { title: 'A group' } })).body.group;
  assert.notEqual(groupB.id, groupA.id, 'same title in another workspace is a different group');
  assert.equal((await human(db, '/metrics/groups')).body.groups.length, 1);
  assert.equal((await human(db, '/metrics/desired')).body.groups[0].id, groupA.id);
});

test('agent tokens can use metric routes but are rejected from human-only setup requests', async () => {
  const db = makeDb();
  addAgentToken(db, { id: 'agent_a', workspaceId: WS, token: 'agents-write-token', scopes: ['objects:read', 'objects:write'] });
  addAgentToken(db, { id: 'agent_b', workspaceId: OTHER, token: 'agents-other-token', scopes: ['objects:read', 'objects:write'] });
  await ensureWorkspace(db, { id: OTHER, slug: 'other', name: 'Other' });

  // Agent token (objects:write) creates group + metric + measurement + observation
  const agentCall = (path, opts = {}) => call(db, path, { ...opts, token: 'agents-write-token' });
  const groupRes = await agentCall('/metrics/groups', { method: 'POST', body: { title: 'GitHub' } });
  assert.equal(groupRes.status, 201, JSON.stringify(groupRes.body));
  const metricRes = await agentCall(`/metrics/groups/${groupRes.body.group.id}/metrics`, { method: 'POST', body: { key: 'stars', label: 'Stars', unit: 'count', window_kind: 'snapshot' } });
  assert.equal(metricRes.status, 201, JSON.stringify(metricRes.body));
  const measure = await agentCall('/metrics/measurements', {
    method: 'POST',
    body: [{ metric_id: metricRes.body.metric.id, window_kind: 'snapshot', period_start: '2026-12-27', period_end: '2026-12-27', value: 55, status: 'ok', source: 'GitHub API', collected_at: hoursAgo(0) }],
  });
  assert.equal(measure.status, 200);
  assert.equal(measure.body.written, 1);

  // Human-only setup requests reject agent principals on every route
  const asAgent = await agentCall('/metrics/requests', { method: 'POST', body: { prompt: 'track my reading list' } });
  assert.equal(asAgent.status, 403);
  assert.equal(asAgent.body.error, 'human_only');

  const created = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'track my reading list' } });
  assert.equal(created.status, 201);
  for (const [path, method] of [
    [`/metrics/requests/${created.body.request_id}`, 'GET'],
    [`/metrics/requests/${created.body.request_id}/retry`, 'POST'],
  ]) {
    const res = await agentCall(path, { method });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.body.error, 'human_only');
  }

  // An agent in workspace B cannot read A's group either (404)
  const cross = await call(db, `/metrics/groups/${groupRes.body.group.id}`, { token: 'agents-other-token' });
  assert.equal(cross.status, 404);
});

// ----------------------------------------------------------- setup requests ---

test('setup request: paste path, instruction content, prompt dedupe and GET', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'X audience' });
  const created = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'Track my Twitter audience' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.request_id;
  assert.match(id, /^req_[0-9a-f]{16}$/);
  assert.equal(created.body.status, 'open');
  assert.equal(created.body.transport, 'paste');
  assert.equal(created.body.action_id, null);
  const instruction = created.body.instruction;
  for (const part of ['Track my Twitter audience', id, 'orbit --version', 'orbit metrics', '1.', '2.', '3.', '4.', '5.', '6.', 'X audience', group.id, group.slug, 'Report time: 07:00', 'Never put a credential']) {
    assert.ok(instruction.includes(part), `instruction includes ${part}`);
  }
  assert.equal(countRows(db, 'obj_agent_actions'), 0, 'no action enqueued without a fresh readiness report');

  // Normalized prompt match returns the existing open request (no time window)
  const dup = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: '  track my   TWITTER audience!! ' } });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.existing, true);
  assert.equal(dup.body.request_id, id);
  assert.equal(countRows(db, 'obj_objects'), 2, 'one group + one request');

  // GET returns the same instruction and current effective status
  const read = await human(db, `/metrics/requests/${id}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.request.instruction, instruction);
  assert.equal(read.body.request.status, 'open');
  assert.equal(read.body.request.prompt, 'Track my Twitter audience');
  assert.equal(read.body.request.existing_groups[0].id, group.id);

  // Validation: empty, too long, secrets
  assert.equal((await human(db, '/metrics/requests', { method: 'POST', body: { prompt: '  ' } })).body.error, 'prompt_required');
  assert.equal((await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'x'.repeat(501) } })).body.error, 'prompt_too_long');
  const secret = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'use my key sk-abcdefgh12345678' } });
  assert.equal(secret.status, 422);
  assert.equal(secret.body.error, 'secret_in_text');

  // Missing request is 404 (human)
  assert.equal((await human(db, '/metrics/requests/req_missing')).status, 404);
});

test('setup request: enqueues exactly one metrics.setup when the runner is ready, tracks action progress, retries same id', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Newsletter' });
  await connectRunner(db);

  const created = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'Track my newsletter open rate' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.request_id;
  assert.equal(created.body.transport, 'action');
  assert.ok(created.body.action_id, 'action enqueued');
  assert.equal(countRows(db, 'obj_agent_actions'), 1);

  const actionRow = db.raw.prepare("SELECT * FROM obj_agent_actions WHERE action = 'metrics.setup'").get();
  assert.equal(actionRow.id, created.body.action_id);
  assert.equal(actionRow.object_id, id);
  const payload = JSON.parse(actionRow.input_json);
  assert.equal(payload.request_id, id);
  assert.equal(payload.prompt, 'Track my newsletter open rate');
  assert.equal(payload.instruction, created.body.instruction, 'same instruction text in action payload and response');
  assert.deepEqual(payload.existing_groups, [{ id: group.id, title: 'Newsletter', slug: 'newsletter' }]);
  assert.equal(payload.report_time, '07:00');
  assert.equal(payload.timezone, 'UTC');
  assert.equal(/sk-|ghp_|Bearer |pass show|~\/\.config/.test(payload.instruction), false);

  // The bridge queue surfaces the metrics.setup action as its own kind
  const queue = await call(db, '/agent/actions', { token: BRIDGE });
  assert.equal(queue.status, 200);
  assert.equal(queue.body.requests.length, 1);
  assert.equal(queue.body.requests[0].action, 'metrics.setup');
  assert.equal(queue.body.requests[0].kind, 'metrics');
  assert.equal(queue.body.requests[0].request_id, id);

  // Claim -> working; progress needs_input -> ask surfaced; complete -> done
  const claim = await call(db, `/agent/actions/${created.body.action_id}/claim`, { method: 'POST', token: BRIDGE, body: { worker: 'openclaw' } });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal((await human(db, `/metrics/requests/${id}`)).body.request.status, 'working');
  const askText = 'Sign in to your newsletter provider so your agent can read open rates';
  const progress = await call(db, `/agent/actions/${created.body.action_id}/progress`, { method: 'POST', token: BRIDGE, body: { status: 'needs_input', reply: askText, token: claim.body.token } });
  assert.equal(progress.status, 200);
  const needsInput = await human(db, `/metrics/requests/${id}`);
  assert.equal(needsInput.body.request.status, 'needs_input');
  assert.equal(needsInput.body.request.ask, askText);

  // Retry from needs_input (Check again): same request id, same instruction, one new action
  const retry = await human(db, `/metrics/requests/${id}/retry`, { method: 'POST' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.request.id, id);
  assert.equal(retry.body.request.status, 'open');
  assert.equal(retry.body.request.attempts, 2);
  assert.notEqual(retry.body.request.action_id, created.body.action_id);
  assert.equal(countRows(db, 'obj_agent_actions'), 2);
  const second = db.raw.prepare("SELECT * FROM obj_agent_actions WHERE id = ?").get(retry.body.request.action_id);
  assert.equal(second.action, 'metrics.setup');
  const secondPayload = JSON.parse(second.input_json);
  assert.equal(secondPayload.attempt, 2);
  // The linked group (created by the interrupted setup) is now in existing_groups
  await human(db, '/metrics/groups', { method: 'POST', body: { title: 'GitHub', request_id: id } });
  const third = await human(db, `/metrics/requests/${id}/retry`, { method: 'POST' });
  // previous retry action is still pending -> a new attempt replaces it on the same request
  assert.equal(third.body.request.id, id);
  assert.equal(third.body.request.instruction.includes('GitHub'), true);
  const reqData = JSON.parse(db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(id).data_json);
  assert.equal(reqData.group_id, id ? reqData.group_id : null);
  assert.ok(reqData.existing_groups.some((g) => g.title === 'GitHub'));

  // Fail the current action -> status failed; retry re-enqueues same id (Try again)
  const failAction = reqData.action_id;
  const claimed = await call(db, `/agent/actions/${failAction}/claim`, { method: 'POST', token: BRIDGE, body: { worker: 'openclaw' } });
  const failed = await call(db, `/agent/actions/${failAction}/fail`, { method: 'POST', token: BRIDGE, body: { error: 'Setup did not finish', retryable: false, token: claimed.body.token } });
  assert.equal(failed.status, 200);
  const failedView = await human(db, `/metrics/requests/${id}`);
  assert.equal(failedView.body.request.status, 'failed');
  assert.equal(failedView.body.request.error, 'Setup did not finish');
  const tryAgain = await human(db, `/metrics/requests/${id}/retry`, { method: 'POST' });
  assert.equal(tryAgain.status, 200);
  assert.equal(tryAgain.body.request.id, id);
  assert.equal(tryAgain.body.request.status, 'open');
  assert.equal(tryAgain.body.request.transport, 'action');

  // Complete the action -> done; retry on a done request is 409
  const lastAction = tryAgain.body.request.action_id;
  const c2 = await call(db, `/agent/actions/${lastAction}/claim`, { method: 'POST', token: BRIDGE, body: { worker: 'openclaw' } });
  const done = await call(db, `/agent/actions/${lastAction}/complete`, { method: 'POST', token: BRIDGE, body: { reply: 'Tracking open rate now.', token: c2.body.token } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const doneView = await human(db, `/metrics/requests/${id}`);
  assert.equal(doneView.body.request.status, 'done');
  assert.equal(doneView.body.request.reply, 'Tracking open rate now.');
  const doneRetry = await human(db, `/metrics/requests/${id}/retry`, { method: 'POST' });
  assert.equal(doneRetry.status, 409);
  assert.equal(doneRetry.body.error, 'request_done');

  // Once the request is done it no longer dedupes a new request for the same prompt
  const fresh = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'Track my newsletter open rate' } });
  assert.equal(fresh.status, 201);
  assert.notEqual(fresh.body.request_id, id);
});

test('retry without a fresh runner stays on the same request and hands back the paste instruction', async () => {
  const db = makeDb();
  await connectRunner(db);
  const created = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'Track my blog traffic' } });
  assert.equal(created.body.transport, 'action');
  // Runner goes offline (last activity older than the 5-minute live window)
  db.raw.prepare('UPDATE obj_runner_activity SET last_used_at = ?').run(new Date(Date.now() - 30 * 60 * 1000).toISOString());
  const retry = await human(db, `/metrics/requests/${created.body.request_id}/retry`, { method: 'POST' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.request.id, created.body.request_id);
  assert.equal(retry.body.request.transport, 'paste');
  assert.equal(retry.body.request.action_id, null);
  assert.equal(countRows(db, 'obj_agent_actions'), 1, 'no new action enqueued while the runner is not fresh');
  assert.ok(retry.body.request.instruction.includes('Track my blog traffic'));
});

test('group list rows carry per-metric views with ask_short; setup requests can be listed', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'X audience' });
  const followers = await makeMetric(db, group.id, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot' });
  const impressions = await makeMetric(db, group.id, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  const nowIso = new Date().toISOString();
  const day = dayStr(-1);
  await human(db, '/metrics/measurements', {
    method: 'POST',
    body: [{
      metric_id: followers.id, window_kind: 'snapshot', period_start: day, period_end: day,
      value: 1284, status: 'ok', source: 'X API', collected_at: nowIso,
    }],
  });
  const ask = 'Sign in to X in the browser your agent uses to read your post analytics.';
  await human(db, `/metrics/groups/${group.id}/observe`, {
    method: 'POST',
    body: {
      status: 'partial', observed_at: nowIso, needs: [ask], lifecycle_intent: 'active',
      metrics: [{ metric_id: impressions.id, status: 'needs_access' }],
    },
  });

  const list = await human(db, '/metrics/groups');
  assert.equal(list.status, 200);
  const row = list.body.groups.find((g) => g.id === group.id);
  assert.equal(row.display_status, 'partial');
  assert.equal(row.metrics.length, 2);
  const imp = row.metrics.find((m) => m.id === impressions.id);
  assert.equal(imp.status, 'needs_access');
  assert.equal(imp.ask, ask);
  assert.equal(imp.ask_short, 'X sign-in', 'the row can show "Needs your X sign-in" without re-deriving it');
  const fol = row.metrics.find((m) => m.id === followers.id);
  assert.equal(fol.status, 'working');
  assert.equal(fol.ask_short, null);

  // Setup request list: human-only, newest first, same view as the single read.
  const r1 = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'Track my newsletter open rate' } });
  const r2 = await human(db, '/metrics/requests', { method: 'POST', body: { prompt: 'Track my podcast downloads' } });
  assert.equal(r1.status, 201);
  const listed = await human(db, '/metrics/requests');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.requests.map((r) => r.id).sort(), [r1.body.request_id, r2.body.request_id].sort());
  const one = listed.body.requests.find((r) => r.id === r2.body.request_id);
  assert.equal(one.prompt, 'Track my podcast downloads');
  assert.equal(one.status, 'open');
  assert.equal(one.transport, 'paste');
  assert.ok(one.instruction.includes('orbit --version'));

  // An agent token is refused, like every other setup-request route.
  addAgentToken(db, { id: 'agent_ro', workspaceId: WS, token: 'agent-ro-token', scopes: ['objects:read', 'objects:write'] });
  const agentList = await call(db, '/metrics/requests', { token: 'agent-ro-token' });
  assert.equal(agentList.status, 403);
});

test('desired exposes every group with cadence fields for the agent reconciler', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Book' });
  const metric = await makeMetric(db, group.id, { key: 'royalties_mtd', label: 'Est. royalties', unit: 'currency', window_kind: 'month_to_date' });
  const desired = await human(db, '/metrics/desired');
  assert.equal(desired.status, 200);
  assert.ok(desired.body.generated_at);
  assert.equal(desired.body.groups.length, 1);
  const dg = desired.body.groups[0];
  assert.equal(dg.id, group.id);
  assert.equal(dg.collection_cadence, 'daily');
  assert.equal(dg.lifecycle_intent, 'setup');
  assert.equal(dg.collection_marker, `orbit-metrics:${group.id}`);
  assert.equal(dg.metrics.length, 1);
  assert.equal(dg.metrics[0].id, metric.id);
  assert.equal(dg.metrics[0].unit, 'currency');
  assert.equal(dg.metrics[0].window_kind, 'month_to_date');
  // Paused/retired groups stay visible with their state so the agent removes its native job
  await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { lifecycle_intent: 'paused' } });
  const after = await human(db, '/metrics/desired');
  assert.equal(after.body.groups[0].lifecycle_intent, 'paused');
});

test('the instruction renderer carries existing groups and six steps but no secrets or local paths', () => {
  const text = renderSetupInstruction({
    requestId: 'req_0123456789abcdef',
    prompt: 'how my Twitter audience is doing',
    existingGroups: [{ id: 'grp_a', title: 'X audience', slug: 'x-audience' }],
    reportTime: '07:00',
    timezone: 'America/Los_Angeles',
  });
  assert.ok(text.includes('req_0123456789abcdef'));
  assert.ok(text.includes('X audience — grp_a (x-audience)'));
  for (let i = 1; i <= 6; i += 1) assert.ok(text.includes(`\n${i}. `), `step ${i}`);
  assert.equal(/sk-|ghp_|Bearer |pass show|~\/|\/home\/|\/Users\//.test(text), false);
  const empty = renderSetupInstruction({ requestId: 'req_1', prompt: 'x', existingGroups: [], reportTime: '07:00', timezone: 'UTC' });
  assert.ok(empty.includes('none yet'));
});
