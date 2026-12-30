// Daily Report — structured assembly, attention rules, comparison, Markdown
// mirror and the /api/v1/reports HTTP contract (Baijie sprint 11, card I03).
//
// Drives the real HTTP surface through handleObjectsApi with the node:sqlite D1
// shim, plus pure-helper checks that mirror the B04 contract fixtures.
//
// Run: node --test tests/objects/reports-api.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import {
  formatMetricValue, periodLabelFor, comparisonLabelFor, priorPeriodFor,
  computeComparison, deriveSummary, renderReportMarkdown, summaryRestatesValues, addDays, formatTime12,
} from '../../worker/objects/reports.ts';

const WS = 'ws_ken';
const OTHER = 'ws_other';
const BASE = 'https://selfhost.test';
const BRIDGE = 'selfhosted-bridge-token';
const HOUR = 3600 * 1000;
const TODAY = new Date().toISOString().slice(0, 10);

const envFor = (db) => ({
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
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
const human = (db, path, opts = {}) => call(db, path, { ...opts, principal: user() });

const hoursAgo = (h) => new Date(Date.now() - h * HOUR).toISOString();
const dayStr = (offsetDays = -1) => new Date(Date.now() + offsetDays * 86400 * 1000).toISOString().slice(0, 10);

async function makeGroup(db, body = {}, workspaceId = WS) {
  const res = await call(db, '/metrics/groups', { method: 'POST', body: { title: 'Blog traffic', ...body }, principal: user(workspaceId) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.group;
}

async function makeMetric(db, groupId, body = {}, workspaceId = WS) {
  const res = await call(db, `/metrics/groups/${groupId}/metrics`, {
    method: 'POST',
    body: { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', ...body },
    principal: user(workspaceId),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.metric;
}

async function measure(db, rows, workspaceId = WS) {
  const res = await call(db, '/metrics/measurements', { method: 'POST', body: rows, principal: user(workspaceId) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function observe(db, groupId, body, workspaceId = WS) {
  const res = await call(db, `/metrics/groups/${groupId}/observe`, { method: 'POST', body, principal: user(workspaceId) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function publishReport(db, body, workspaceId = WS) {
  return call(db, '/reports', { method: 'POST', body, principal: user(workspaceId) });
}

function countReportObjects(db) {
  return Number(db.raw.prepare("SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.daily_report'").get().n);
}

// Build a working Blog traffic group (3 metrics, 28-day / day / 7-day windows).
async function seedBlog(db, workspaceId = WS) {
  const group = await makeGroup(db, { title: 'Blog traffic' }, workspaceId);
  const users = await makeMetric(db, group.id, { key: 'users_28d', label: 'Users', unit: 'count', window_kind: 'trailing_days', window_days: 28 }, workspaceId);
  const sessions = await makeMetric(db, group.id, { key: 'sessions', label: 'Sessions', unit: 'count', window_kind: 'day', unit_label: 'sessions' }, workspaceId);
  const engaged = await makeMetric(db, group.id, { key: 'engaged_7d', label: 'Engaged sessions', unit: 'count', window_kind: 'trailing_days', window_days: 7 }, workspaceId);
  await measure(db, [
    // current readings (newest collected_at wins)
    { metric_id: users.id, window_kind: 'trailing_days', window_days: 28, period_start: '2026-12-01', period_end: '2026-12-28', value: 318, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(1) },
    { metric_id: users.id, window_kind: 'trailing_days', window_days: 28, period_start: '2026-11-03', period_end: '2026-11-30', value: 324, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(2) },
    { metric_id: sessions.id, window_kind: 'day', period_start: '2026-12-27', period_end: '2026-12-27', value: 12, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(1) },
    { metric_id: sessions.id, window_kind: 'day', period_start: '2026-12-26', period_end: '2026-12-26', value: 14, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(2) },
    { metric_id: engaged.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', value: 107, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(1) },
  ], workspaceId);
  await call(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { glance_metric_ids: [users.id, sessions.id] }, principal: user(workspaceId) });
  await observe(db, group.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: users.id, status: 'ok' }, { metric_id: sessions.id, status: 'ok' }, { metric_id: engaged.id, status: 'ok' }],
    lifecycle_intent: 'active',
  }, workspaceId);
  return { group, users, sessions, engaged };
}

// ---------------------------------------------------------------- helpers ---

test('formatting helpers agree with the B04 contract fixtures', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/metrics/daily-report-v1.json', import.meta.url), 'utf8'));
  const { cases } = fixture;
  assert.equal(formatMetricValue(318, { unit: 'count' }), '318');
  assert.equal(formatMetricValue(1284, { unit: 'count' }), '1,284');
  assert.equal(formatMetricValue(0, { unit: 'count' }), '0');
  assert.equal(formatMetricValue(42.1, { unit: 'percent' }), '42.1%');
  assert.equal(formatMetricValue(1.66, { unit: 'currency', currency: 'USD' }), '$1.66');
  assert.equal(formatMetricValue(0.004, { unit: 'currency', currency: 'USD' }), '$0.00');
  assert.equal(formatMetricValue(155, { unit: 'duration' }), '2m 35s');
  assert.equal(formatMetricValue(45, { unit: 'duration' }), '45s');
  assert.equal(formatMetricValue(3720, { unit: 'duration' }), '1h 02m');
  assert.equal(formatMetricValue(2.63, { unit: 'rating' }), '2.63');
  assert.equal(formatMetricValue(4.7, { unit: 'position' }), '4.7');

  // Period labels: trailing 28-day is "28 days", 7-day is "last 7 days", snapshot dated
  assert.equal(periodLabelFor({ window_kind: 'trailing_days', window_days: 28 }), '28 days');
  assert.equal(periodLabelFor({ window_kind: 'trailing_days', window_days: 7 }), 'last 7 days');
  assert.equal(periodLabelFor({ window_kind: 'day' }), 'yesterday');
  assert.equal(periodLabelFor({ window_kind: 'month_to_date' }), 'this month');
  assert.equal(periodLabelFor({ window_kind: 'snapshot', okCollectedAt: '2026-12-24T06:30:00Z' }), 'as of Dec 24');

  // Comparison labels (M-3) and baseline windows
  assert.equal(comparisonLabelFor('trailing_days', 28), 'vs prior 28 days');
  assert.equal(comparisonLabelFor('trailing_days', 7), 'vs prior 7 days');
  assert.equal(comparisonLabelFor('day'), 'vs yesterday');
  assert.equal(comparisonLabelFor('month_to_date'), 'vs prior month');
  assert.equal(comparisonLabelFor('snapshot'), 'vs previous snapshot');
  assert.deepEqual(priorPeriodFor({ window_kind: 'trailing_days', window_days: 28, period_start: '2026-12-01', period_end: '2026-12-28' }), { start: '2026-11-03', end: '2026-11-30' });
  assert.deepEqual(priorPeriodFor({ window_kind: 'day', period_start: '2026-12-27', period_end: '2026-12-27' }), { start: '2026-12-26', end: '2026-12-26' });
  assert.equal(formatTime12('06:30'), '6:30 AM');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');

  // Fixture spot-checks: display strings and derived comparison labels match
  const full = cases.full;
  const blog = full.groups[0];
  const usersRow = blog.metrics.find((m) => m.metric_id === 'met_blog_users_28d');
  assert.equal(formatMetricValue(usersRow.value, { unit: 'count' }), usersRow.display_value);
  assert.equal(usersRow.comparison.label, comparisonLabelFor('trailing_days', 28));
  assert.deepEqual(priorPeriodFor({ window_kind: 'trailing_days', window_days: 28, period_start: usersRow.period.start, period_end: usersRow.period.end }), { start: '2026-11-03', end: '2026-11-30' });
  const sessionsFixture = blog.metrics.find((m) => m.metric_id === 'met_blog_sessions');
  assert.deepEqual(sessionsFixture.comparison.period, priorPeriodFor({ window_kind: 'day', period_start: sessionsFixture.period.start, period_end: sessionsFixture.period.end }));
  const staleCase = cases.failed_stale.groups[1].metrics[0];
  assert.equal(formatMetricValue(staleCase.value, { unit: 'percent' }), staleCase.display_value);

  // The fixtures never use a different window kind for a comparison
  for (const report of Object.values(cases)) {
    for (const g of [...report.groups, ...report.pending_groups]) {
      for (const m of g.metrics) {
        if (m.comparison && m.comparison.available && m.comparison.label) {
          assert.equal(m.comparison.label, comparisonLabelFor(m.window_kind, m.window_days), `${m.label} comparison label`);
        }
      }
    }
  }
});

test('computeComparison uses only stored ok measurements of the same window kind', () => {
  const metric = { window_kind: 'trailing_days', window_days: 7 };
  const latest = { id: 'm2', status: 'ok', window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', value: 107, collected_at: '2026-12-28T06:00:00Z' };
  const series = [
    latest,
    { id: 'm1', status: 'ok', window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-14', period_end: '2026-12-20', value: 100, collected_at: '2026-12-21T06:00:00Z' },
    // a different window kind at the same dates is never used as the baseline
    { id: 'm3', status: 'ok', window_kind: 'day', period_start: '2026-12-20', period_end: '2026-12-20', value: 12, collected_at: '2026-12-21T06:00:00Z' },
  ];
  const cmp = computeComparison({ metric, latest, series, value: 107 });
  assert.equal(cmp.available, true);
  assert.equal(cmp.prior_value, 100);
  assert.equal(cmp.delta, 7);
  assert.equal(cmp.delta_pct, 7);
  assert.equal(cmp.label, 'vs prior 7 days');
  assert.deepEqual(cmp.period, { start: '2026-12-14', end: '2026-12-20' });

  // No baseline -> {available:false}; the UI shows no delta at all (never 0/unchanged)
  const missing = computeComparison({ metric, latest, series: [latest], value: 107 });
  assert.deepEqual(missing, { available: false });

  // Snapshot compares against the previous stored snapshot only
  const snapMetric = { window_kind: 'snapshot' };
  const snapLatest = { id: 's2', status: 'ok', window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 8, collected_at: '2026-12-28T06:00:00Z' };
  const snapCmp = computeComparison({
    metric: snapMetric, latest: snapLatest, value: 8,
    series: [snapLatest, { id: 's1', status: 'ok', window_kind: 'snapshot', period_start: '2026-12-21', period_end: '2026-12-21', value: 5, collected_at: '2026-12-21T06:00:00Z' }],
  });
  assert.equal(snapCmp.label, 'vs previous snapshot');
  assert.equal(snapCmp.delta, 3);
  assert.deepEqual(snapCmp.period, { start: '2026-12-21', end: '2026-12-21' });
});

// ------------------------------------------------------------- HTTP: full ---

test('full report: finalize, glance comparisons, optional sections omitted, Markdown mirror and history', async () => {
  const db = makeDb();
  const { group } = await seedBlog(db);

  const posted = await publishReport(db, {
    report_date: '2026-12-28',
    headline: 'Morning report',
    summary: 'Blog readership edged down slightly. No new subscribers today.',
    sections: [
      { kind: 'project_progress', title: 'Project progress', items: [
        { title: 'Orbit sprint 11', detail: 'B01 PRD reconciled with B03', href: '/work/wrk_1' },
        { title: 'Notes from the Loop', detail: 'Two posts drafted', href: 'https://notes.example.com/p/1' },
      ] },
      { kind: 'completed_work', title: 'Completed work', items: [
        { title: 'Daily Report contract', detail: 'Fixtures written' },
      ] },
      // An empty section is omitted, never rendered as filler (MR §5.1, AC-D6)
      { kind: 'operational_updates', title: 'Operational updates', items: [] },
    ],
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;
  assert.equal(report.schema, 'orbit.daily_report/v1');
  assert.equal(report.report_date, '2026-12-28');
  assert.equal(report.headline, 'Morning report');
  assert.equal(report.dispatch_slug, '2026-12-28');
  assert.equal(report.attention_state, 'clear');
  assert.deepEqual(report.attention, []);
  assert.equal(report.pending_section_title, 'Not in this report yet');
  assert.equal(report.footer.tracked_groups, 1);
  assert.ok(report.finalized_at, 'finalized_at set');
  assert.equal(report.provenance.assembled_by, 'orbit');

  // Group renders in More detail; nothing in the pending area
  assert.equal(report.groups.length, 1);
  assert.equal(report.pending_groups.length, 0);
  const g = report.groups[0];
  assert.equal(g.display_status, 'active');
  assert.equal(g.status_label, 'Tracking 3 of 3 metrics');
  assert.equal(g.working_metrics, 3);
  assert.equal(g.total_metrics, 3);
  assert.equal(g.preview, '12 sessions yesterday');

  // Glance cards: only the selected metrics, comparison between same window kinds
  assert.equal(report.glance.length, 2);
  const usersCard = report.glance.find((c) => c.metric_id === report.groups[0].metrics[0].metric_id);
  assert.ok(usersCard);
  assert.equal(usersCard.display_value, '318');
  assert.equal(usersCard.period_label, '28 days');
  assert.deepEqual(usersCard.period, { start: '2026-12-01', end: '2026-12-28' });
  assert.equal(usersCard.comparison.label, 'vs prior 28 days', 'trailing window names its baseline (M-3)');
  assert.notEqual(usersCard.comparison.label, 'vs yesterday');
  assert.equal(usersCard.comparison.prior_value, 324);
  assert.equal(usersCard.comparison.delta, -6);
  assert.equal(usersCard.comparison.delta_pct, -1.9);
  assert.deepEqual(usersCard.comparison.period, { start: '2026-11-03', end: '2026-11-30' });

  const sessionsRow = g.metrics.find((m) => m.label === 'Sessions');
  assert.equal(sessionsRow.period_label, 'yesterday');
  assert.equal(sessionsRow.comparison.label, 'vs yesterday');
  assert.equal(sessionsRow.comparison.delta, -2);
  assert.equal(sessionsRow.comparison.delta_pct, -14.3);

  // Optional narrative sections: empty omitted, collapsed iff more than one item
  assert.deepEqual(report.sections.map((s) => s.kind), ['project_progress', 'completed_work']);
  assert.equal(report.sections[0].collapsed, true);
  assert.equal(report.sections[1].collapsed, false, 'one-item section renders inline');

  // Markdown mirror: dispatch slug = report_date, tag Daily report, title = headline
  const dispatch = await human(db, '/dispatches/2026-12-28');
  assert.equal(dispatch.status, 200, JSON.stringify(dispatch.body));
  const d = dispatch.body.dispatch;
  assert.equal(d.slug, '2026-12-28');
  assert.equal(d.title, 'Morning report');
  assert.equal(d.summary, report.summary);
  assert.ok(d.tags.includes('Daily report'));
  assert.equal(d.status, 'published');
  // The mirror agrees with the structured report on every value shown (AC-I4 S8)
  assert.match(d.content, /318/);
  assert.match(d.content, /vs prior 28 days/);
  assert.match(d.content, /Tracking 3 of 3 metrics/);
  assert.match(d.content, /Daily report · 1 tracked group · 2026-12-28/);
  assert.equal(d.content.includes('Operational updates'), false, 'empty narrative section omitted in mirror');

  // Feature flag: a report object exists -> GET /reports/:date returns it
  const got = await human(db, '/reports/2026-12-28');
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.report.glance, report.glance);
  assert.deepEqual(got.body.report.groups, report.groups);

  // History list, newest first, limit respected
  const day2 = await publishReport(db, {
    report_date: '2026-12-27', headline: 'Year-end report',
    summary: 'Readership held steady.', sections: [],
  });
  assert.equal(day2.status, 200, JSON.stringify(day2.body));
  const history = await human(db, '/reports?limit=10');
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.reports.map((r) => r.report_date), ['2026-12-28', '2026-12-27']);
  assert.equal(history.body.reports[1].headline, 'Year-end report');
  assert.ok(history.body.reports[0].generated_at);
  assert.equal('groups' in history.body.reports[0], false, 'history entries are lean');
  const limited = await human(db, '/reports?limit=1');
  assert.deepEqual(limited.body.reports.map((r) => r.report_date), ['2026-12-28']);
});

// ----------------------------------------------------------- partial success ---

test('partial success: working metric in More detail, blocked row own status/next step, attention computed, never pending', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Newsletter' });
  const subs = await makeMetric(db, group.id, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', unit_label: 'subscribers' });
  const fresh = await makeMetric(db, group.id, { key: 'new_subscribers', label: 'New subscribers', unit: 'count', window_kind: 'day' });
  const opens = await makeMetric(db, group.id, { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });
  await measure(db, [
    { metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 8, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
    { metric_id: fresh.id, window_kind: 'day', period_start: '2026-12-27', period_end: '2026-12-27', value: 0, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
  ]);
  const ask = 'Sign in to your newsletter provider so your agent can read open rates';
  await observe(db, group.id, {
    status: 'partial', observed_at: hoursAgo(0), needs: [ask],
    metrics: [{ metric_id: subs.id, status: 'ok' }, { metric_id: fresh.id, status: 'ok' }, { metric_id: opens.id, status: 'needs_access' }],
    lifecycle_intent: 'active',
  });
  await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { glance_metric_ids: [subs.id] } });

  const posted = await publishReport(db, {
    report_date: '2026-12-28',
    summary: 'Newsletter subscribers held steady. One metric needs your newsletter sign-in.',
    sections: [],
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;

  // Partial group lives in groups[] (More detail), never in the pending area
  assert.equal(report.groups.length, 1);
  assert.equal(report.pending_groups.length, 0);
  const g = report.groups[0];
  assert.equal(g.display_status, 'partial');
  assert.equal(g.status_label, 'Tracking 2 of 3 metrics');
  assert.equal(g.working_metrics, 2);
  assert.equal(g.total_metrics, 3);
  assert.equal(g.needs_attention, '1 of 3 metrics need your newsletter sign-in');
  assert.equal(report.footer.tracked_groups, 1);

  // Working metric row keeps its real value (a genuine 0 stays 0, never "no data")
  const subsRow = g.metrics.find((m) => m.metric_id === subs.id);
  assert.equal(subsRow.value, 8);
  assert.equal(subsRow.display_value, '8');
  assert.match(subsRow.period_label, /^as of \w+ \d+$/);
  assert.notEqual(subsRow.period_label, 'as of now');
  assert.equal(subsRow.status, 'ok');
  const zeroRow = g.metrics.find((m) => m.metric_id === fresh.id);
  assert.equal(zeroRow.value, 0);
  assert.equal(zeroRow.display_value, '0');
  assert.equal(zeroRow.status, 'ok');

  // Blocked metric row: own status word, next step, no fabricated zero
  const blocked = g.metrics.find((m) => m.metric_id === opens.id);
  assert.equal(blocked.status, 'needs_access');
  assert.equal(blocked.value, null);
  assert.equal(blocked.display_value, 'Needs access');
  assert.equal(blocked.next_step, ask);
  assert.equal(blocked.comparison, null);

  // Attention is computed from the observation, with the mixed-ask line data
  assert.equal(report.attention_state, 'needs_attention');
  assert.equal(report.attention.length, 1);
  const item = report.attention[0];
  assert.equal(item.kind, 'metric_flag');
  assert.equal(item.metric_id, opens.id);
  assert.equal(item.group_id, group.id);
  assert.equal(item.title, 'Open rate needs your newsletter sign-in');
  assert.equal(item.detail, ask);

  // Glance includes only the ok metric selected
  assert.equal(report.glance.length, 1);
  assert.equal(report.glance[0].display_value, '8');
  assert.equal(report.glance[0].comparison.available, false);
});

test('needs_access (0 of N) and setting up go to the pending area with ask/next step, never a value', async () => {
  const db = makeDb();
  const xGroup = await makeGroup(db, { title: 'X audience' });
  const imp = await makeMetric(db, xGroup.id, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  const eng = await makeMetric(db, xGroup.id, { key: 'engagement_rate', label: 'Engagement rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });
  const ask = 'Sign in to X in the browser your agent uses to read your post analytics';
  await observe(db, xGroup.id, {
    status: 'needs_access', observed_at: hoursAgo(0), needs: [ask],
    metrics: [{ metric_id: imp.id, status: 'needs_access' }, { metric_id: eng.id, status: 'needs_access' }],
  });

  const threads = await makeGroup(db, { title: 'Threads audience' });
  await makeMetric(db, threads.id, { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot' });

  const posted = await publishReport(db, { report_date: '2026-12-28', summary: 'One group needs access; one is still being set up.', sections: [] });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;

  assert.equal(report.groups.length, 0);
  assert.equal(report.glance.length, 0);
  assert.equal(report.pending_groups.length, 2);
  assert.equal(report.footer.tracked_groups, 2);

  const px = report.pending_groups.find((p) => p.group_id === xGroup.id);
  assert.equal(px.display_status, 'needs_access');
  assert.equal(px.status_label, 'Needs access');
  assert.equal(px.ask, ask);
  assert.equal(px.next_step, 'Check again');
  for (const m of px.metrics) {
    assert.equal(m.value, null, `${m.label} never a value`);
    assert.equal(m.display_value, 'Needs access');
    assert.equal(m.status, 'needs_access');
  }

  const pt = report.pending_groups.find((p) => p.group_id === threads.id);
  assert.equal(pt.display_status, 'awaiting_setup');
  assert.equal(pt.status_label, 'Setting up');
  assert.ok(pt.progress);
  assert.equal(pt.metrics[0].value, null);
  assert.equal(pt.metrics[0].display_value, 'Waiting for first reading');

  // Group-level attention item for the fully blocked group (0 of N)
  assert.equal(report.attention_state, 'needs_attention');
  const items = report.attention.filter((a) => a.group_id === xGroup.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'X audience needs your X sign-in');
  assert.equal(items[0].detail, ask);
  assert.equal(items[0].metric_id, undefined);
});

test('M-4: failed and stale render one way everywhere, with no fabricated drop attention', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Google Search' });
  const impressions = await makeMetric(db, group.id, { key: 'impressions_7d', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  const clicks = await makeMetric(db, group.id, { key: 'clicks', label: 'Clicks', unit: 'count', window_kind: 'snapshot' });
  await measure(db, [
    // last good reading (previous period) for the secondary line
    { metric_id: impressions.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-14', period_end: '2026-12-20', value: 81, status: 'ok', source: 'Google Search Console', collected_at: '2026-12-27T06:00:00.000Z' },
    { metric_id: impressions.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', value: null, status: 'failed', source: 'Google Search Console', collected_at: hoursAgo(1), provenance: { error: 'Rate-limited by the source at 06:00' } },
    // stale ok reading, a genuine zero
    { metric_id: clicks.id, window_kind: 'snapshot', period_start: '2026-12-26', period_end: '2026-12-26', value: 0, status: 'ok', source: 'Google Search Console', collected_at: hoursAgo(40) },
  ]);
  await observe(db, group.id, {
    status: 'failed', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: impressions.id, status: 'failed' }, { metric_id: clicks.id, status: 'ok' }],
  });

  // Weekly stale group (before its 180 h budget expires it is working; here it is stale)
  const weekly = await makeGroup(db, { title: 'Weekly newsletter' });
  await human(db, `/metrics/groups/${weekly.id}`, { method: 'PATCH', body: { collection_cadence: 'weekly' } });
  const openRate = await makeMetric(db, weekly.id, { key: 'open_rate_weekly', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7 });
  await measure(db, [
    { metric_id: openRate.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-12', period_end: '2026-12-18', value: 42.1, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(181) },
  ]);
  await observe(db, weekly.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: openRate.id, status: 'ok' }], lifecycle_intent: 'active',
  });

  const posted = await publishReport(db, { report_date: '2026-12-28', summary: 'Search impressions could not be collected this morning.', sections: [] });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;

  assert.equal(report.groups.length, 2);
  const search = report.groups.find((g) => g.group_id === group.id);
  assert.equal(search.display_status, 'failing');
  assert.equal(search.status_label, 'Failing');
  assert.equal(search.preview, "Impressions couldn't be collected");

  const failedRow = search.metrics.find((m) => m.metric_id === impressions.id);
  assert.equal(failedRow.status, 'failed');
  assert.equal(failedRow.value, null);
  assert.equal(failedRow.display_value, "Couldn't collect");
  assert.equal(failedRow.reason, 'Rate-limited by the source at 06:00');
  assert.equal(failedRow.stale, false, 'failed is not also stale');
  assert.deepEqual(failedRow.last_good, { value: 81, display_value: '81', as_of: '2026-12-27' });
  assert.equal(failedRow.as_of, '2026-12-27');

  const staleRow = search.metrics.find((m) => m.metric_id === clicks.id);
  assert.equal(staleRow.stale, true);
  assert.equal(staleRow.status, 'ok');
  assert.equal(staleRow.value, 0);
  assert.equal(staleRow.display_value, '0');
  assert.match(staleRow.period_label, /^Stale · as of \w+ \d+$/);
  assert.equal(staleRow.next_reading, '06:30');
  assert.equal(String(staleRow.display_value).includes("Couldn't collect"), false, 'stale never also says Couldn\'t collect');

  const staleGroup = report.groups.find((g) => g.group_id === weekly.id);
  assert.equal(staleGroup.display_status, 'stale');
  assert.equal(staleGroup.status_label, 'Stale');
  assert.equal(staleGroup.metrics[0].display_value, '42.1%');
  assert.equal(staleGroup.metrics[0].stale, true);
  assert.equal(staleGroup.metrics[0].next_reading, '06:30');

  // One attention item per failure/stale, never phrased as a fabricated 81 -> 0 drop
  const failedItem = report.attention.find((a) => a.metric_id === impressions.id);
  assert.equal(failedItem.title, "Impressions couldn't be collected");
  assert.match(failedItem.detail, /Rate-limited by the source at 06:00/);
  assert.match(failedItem.detail, /last good 81 · Dec 27/);
  assert.equal(/fell to 0|->\s*0|→\s*0/.test(failedItem.title + ' ' + failedItem.detail), false);
  const staleItem = report.attention.find((a) => a.metric_id === clicks.id);
  assert.equal(staleItem.title, 'Clicks is stale');
  assert.match(staleItem.detail, /last good 0 · .*; next reading 6:30 AM/);
  const openStale = report.attention.find((a) => a.metric_id === openRate.id);
  assert.equal(openStale.title, 'Open rate is stale');
  assert.match(openStale.detail, /last good 42\.1% · .*; next reading 6:30 AM/);
  assert.equal(report.attention_state, 'needs_attention');
});

test('different periods compare against their own matching window kind (month_to_date, snapshot, trailing)', async () => {
  const db = makeDb();
  const book = await makeGroup(db, { title: 'The book' });
  const royalties = await makeMetric(db, book.id, { key: 'royalties', label: 'Estimated royalties', unit: 'currency', window_kind: 'month_to_date' });
  await measure(db, [
    { metric_id: royalties.id, window_kind: 'month_to_date', period_start: '2026-12-01', period_end: '2026-12-28', value: 1.66, status: 'ok', source: 'KDP', collected_at: hoursAgo(1) },
    { metric_id: royalties.id, window_kind: 'month_to_date', period_start: '2026-11-01', period_end: '2026-11-28', value: 2.00, status: 'ok', source: 'KDP', collected_at: hoursAgo(2) },
    // A day-window row must never be used as the month baseline
    { metric_id: royalties.id, window_kind: 'day', period_start: '2026-11-28', period_end: '2026-11-28', value: 99, status: 'ok', source: 'KDP', collected_at: hoursAgo(2) },
  ]);
  await observe(db, book.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: royalties.id, status: 'ok' }], lifecycle_intent: 'active',
  });

  const list = await makeGroup(db, { title: 'Newsletter' });
  const subs = await makeMetric(db, list.id, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot' });
  await measure(db, [
    { metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 8, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
    { metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-21', period_end: '2026-12-21', value: 5, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(2) },
  ]);
  await observe(db, list.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: subs.id, status: 'ok' }], lifecycle_intent: 'active',
  });
  await human(db, `/metrics/groups/${list.id}`, { method: 'PATCH', body: { glance_metric_ids: [subs.id] } });

  const posted = await publishReport(db, { report_date: '2026-12-28', summary: 'Royalties were $1.66 this month.', sections: [] });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;

  const bookGroup = report.groups.find((g) => g.group_id === book.id);
  const row = bookGroup.metrics[0];
  assert.equal(row.display_value, '$1.66');
  assert.equal(row.period_label, 'this month');
  assert.deepEqual(row.period, { start: '2026-12-01', end: '2026-12-28' });
  assert.equal(row.comparison.label, 'vs prior month');
  assert.equal(row.comparison.prior_value, 2);
  assert.equal(row.comparison.delta, -0.34);
  assert.deepEqual(row.comparison.period, { start: '2026-11-01', end: '2026-11-28' });

  const snapCard = report.glance.find((c) => c.metric_id === subs.id);
  assert.match(snapCard.period_label, /^as of \w+ \d+$/);
  assert.notEqual(snapCard.period_label, 'as of now');
  assert.equal(snapCard.comparison.label, 'vs previous snapshot');
  assert.equal(snapCard.comparison.prior_value, 5);
  assert.equal(snapCard.comparison.delta, 3);
});

// ------------------------------------------------------------- attention ---

test('attention is computed from rules, never invented or suppressed by the narrative', async () => {
  const db = makeDb();
  await seedBlog(db);

  // Clean report; narrative claims attention and tries to inject a machine flag -> ignored
  const clean = await publishReport(db, {
    report_date: '2026-12-28',
    summary: 'Blog readership edged down slightly. Impressions need your attention.',
    sections: [],
    attention: [{ kind: 'metric_flag', title: 'Impressions need your attention', metric_id: 'met_fake' }],
  });
  assert.equal(clean.status, 200, JSON.stringify(clean.body));
  assert.equal(clean.body.report.attention.length, 0);
  assert.equal(clean.body.report.attention_state, 'clear');

  // Publisher note items are additive and kind 'note' only
  const noted = await publishReport(db, {
    report_date: '2026-12-27',
    summary: 'A quiet day.',
    sections: [],
    attention_notes: [{ title: 'Newsletter moved to Friday', detail: 'One-off schedule change' }],
  });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  assert.equal(noted.body.report.attention.length, 1);
  assert.equal(noted.body.report.attention[0].kind, 'note');
  assert.equal(noted.body.report.attention[0].source, 'agent');
  assert.equal(noted.body.report.attention[0].title, 'Newsletter moved to Friday');
  assert.equal(noted.body.report.attention.filter((a) => a.kind === 'metric_flag').length, 0);

  // A failing metric always produces its machine item; a note cannot suppress it
  const fails = await makeGroup(db, { title: 'Search' });
  const imp = await makeMetric(db, fails.id, { key: 'impressions', label: 'Impressions', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  await measure(db, [{
    metric_id: imp.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27',
    value: null, status: 'failed', source: 'Search Console', collected_at: hoursAgo(1), provenance: { error: 'Timed out' },
  }]);
  await observe(db, fails.id, { status: 'failed', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: imp.id, status: 'failed' }] });

  const withNote = await publishReport(db, {
    report_date: '2026-12-26', summary: 'Search collection failed today.', sections: [],
    attention_notes: [{ title: 'Nothing wrong with search' }],
  });
  assert.equal(withNote.status, 200, JSON.stringify(withNote.body));
  const kinds = withNote.body.report.attention.map((a) => a.kind).sort();
  assert.deepEqual(kinds, ['metric_flag', 'note']);
  assert.ok(withNote.body.report.attention.some((a) => a.kind === 'metric_flag' && a.title === "Impressions couldn't be collected"));
});

test('explicit per-metric attention rules: value_at_most, value_below, delta_pct_below, status_is fire deterministic items', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Search' });
  const clicks = await makeMetric(db, group.id, { key: 'clicks', label: 'Clicks', unit: 'count', window_kind: 'trailing_days', window_days: 7 });
  await human(db, `/metrics/${clicks.id}`, { method: 'PATCH', body: { attention_rules: [
    { when: 'value_at_most', value: 0, title: 'Clicks fell to zero' },
    { when: 'value_below', value: 50 },
  ] } });
  await measure(db, [
    { metric_id: clicks.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', value: 0, status: 'ok', source: 'GSC', collected_at: hoursAgo(1) },
    { metric_id: clicks.id, window_kind: 'trailing_days', window_days: 7, period_start: '2026-12-14', period_end: '2026-12-20', value: 40, status: 'ok', source: 'GSC', collected_at: hoursAgo(2) },
  ]);
  await observe(db, group.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: clicks.id, status: 'ok' }], lifecycle_intent: 'active',
  });

  const posted = await publishReport(db, { report_date: '2026-12-28', summary: 'Clicks were zero over the last 7 days.', sections: [] });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const ids = posted.body.report.attention.map((a) => a.id).sort();
  assert.deepEqual(ids, [`flg_${clicks.id}_0`, `flg_${clicks.id}_1`]);
  const first = posted.body.report.attention.find((a) => a.id === `flg_${clicks.id}_0`);
  assert.equal(first.title, 'Clicks fell to zero');
  assert.match(first.detail, /Clicks is 0/);
});

// ---------------------------------------------------------- sections/toggles ---

test('workspace daily_report.sections toggles narrative sections off; empty sections always omitted', async () => {
  const db = makeDb();
  await seedBlog(db);
  db.raw.prepare('UPDATE obj_workspaces SET settings_json = ? WHERE id = ?')
    .run(JSON.stringify({ daily_report: { sections: { operational_updates: false } } }), WS);

  const posted = await publishReport(db, {
    report_date: '2026-12-28',
    summary: 'Quiet day.',
    sections: [
      { kind: 'operational_updates', items: [{ title: 'Orbit users', detail: '1 user' }] },
      { kind: 'project_progress', items: [{ title: 'Sprint 11', detail: 'I03 in progress' }] },
      { kind: 'completed_work', items: [] },
    ],
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const sections = posted.body.report.sections;
  assert.deepEqual(sections.map((s) => s.kind), ['project_progress']);
  assert.equal(sections[0].collapsed, false, 'single-item section is inline');
});

// -------------------------------------------------------------- historical ---

test('historical report is a frozen snapshot with dated snapshot labels; GET assembles today without persisting', async () => {
  const db = makeDb();
  const group = await makeGroup(db, { title: 'Newsletter' });
  const subs = await makeMetric(db, group.id, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot' });
  await measure(db, [
    { metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-15', period_end: '2026-12-15', value: 8, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
  ]);
  await observe(db, group.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: subs.id, status: 'ok' }], lifecycle_intent: 'active',
  });

  const posted = await publishReport(db, { report_date: '2026-12-15', summary: 'Subscribers were 8.', sections: [] });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;
  const row = report.groups[0].metrics[0];
  assert.equal(row.display_value, '8');
  assert.match(row.period_label, /^as of \w+ \d+$/);
  assert.equal(row.period_label.includes('as of now'), false, 'snapshot labels are dated (M-10)');
  assert.deepEqual(row.period, { start: '2026-12-15', end: '2026-12-15' });

  // A later correction does not rewrite the finalized report (MR §5.2/§8)
  await measure(db, [
    { metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-15', period_end: '2026-12-15', value: 9, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
  ]);
  const got = await human(db, '/reports/2026-12-15');
  assert.equal(got.status, 200);
  assert.equal(got.body.report.groups[0].metrics[0].display_value, '8', 'frozen display value');
  assert.equal(got.body.report.finalized_at, report.finalized_at);

  // A past date with no report is an honest 404
  assert.equal((await human(db, '/reports/2026-12-06')).status, 404);

  // Today with no report object: GET assembles from current metric state, read-only
  const before = countReportObjects(db);
  // make the current reading fresh and current for today
  await measure(db, [
    { metric_id: subs.id, window_kind: 'snapshot', period_start: TODAY, period_end: TODAY, value: 10, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(0) },
  ]);
  await observe(db, group.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: subs.id, status: 'ok' }], lifecycle_intent: 'active',
  });
  const today = await human(db, `/reports/${TODAY}`);
  assert.equal(today.status, 200, JSON.stringify(today.body));
  assert.equal(today.body.report.finalized_at, null, 'assembled preview is not finalized');
  assert.equal(today.body.report.groups[0].metrics[0].display_value, '10');
  assert.equal(countReportObjects(db), before, 'GET never persists a report object');
  assert.equal(today.body.report.groups[0].metrics[0].period_label, `as of ${new Date().toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${new Date().getUTCDate()}`);
});

// ------------------------------------------------------ isolation/finalize ---

test('workspace isolation: a report date from another workspace is a 404 and no foreign data leaks', async () => {
  const db = makeDb();
  await seedBlog(db, WS);
  await publishReport(db, { report_date: '2026-12-28', summary: 'Workspace A report.', sections: [] });

  // Workspace B cannot read or overwrite A's report, and its own history is empty
  const foreign = await call(db, '/reports/2026-12-28', { principal: user(OTHER) });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.error, 'not_found');
  const historyB = await call(db, '/reports', { principal: user(OTHER) });
  assert.equal(historyB.status, 200);
  assert.deepEqual(historyB.body.reports, []);

  // B's own report for the same date is separate and lists no A ids or titles
  const bGroup = await makeGroup(db, { title: 'B private project' }, OTHER);
  const bMetric = await makeMetric(db, bGroup.id, { key: 'stars', label: 'Stars', unit: 'count', window_kind: 'snapshot' }, OTHER);
  // Sentinel value 770077 cannot occur inside a generated hex id or millisecond timestamp,
  // so substring absence checks below cannot collide with ids/timestamps (I12 defect 6.1).
  await measure(db, [{ metric_id: bMetric.id, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 770077, status: 'ok', source: 'GitHub', collected_at: hoursAgo(1) }], OTHER);
  await observe(db, bGroup.id, { status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: bMetric.id, status: 'ok' }], lifecycle_intent: 'active' }, OTHER);
  const postedB = await publishReport(db, { report_date: '2026-12-28', summary: 'Workspace B report.', sections: [] }, OTHER);
  assert.equal(postedB.status, 200, JSON.stringify(postedB.body));
  const rawB = JSON.stringify(postedB.body.report);
  assert.equal(rawB.includes('Blog traffic'), false);
  assert.equal(rawB.includes('"display_value":"318"'), false);
  assert.equal(rawB.includes('770077'), true);
  assert.equal(rawB.includes('B private project'), true);

  const gotA = await human(db, '/reports/2026-12-28');
  assert.equal(gotA.status, 200);
  const rawA = JSON.stringify(gotA.body.report);
  assert.equal(rawA.includes('B private project'), false);
  assert.equal(rawA.includes('"Stars"'), false);
  assert.equal(rawA.includes(bGroup.id), false);
  assert.equal(rawA.includes(bMetric.id), false);
  assert.equal(rawA.includes('770077'), false);
  assert.equal(countReportObjects(db), 2, 'one report per workspace for the same date');
});

test('finalize idempotency: same narrative is a no-op, a changed finalized report is a 409, one mirror dispatch', async () => {
  const db = makeDb();
  await seedBlog(db);
  const payload = { report_date: '2026-12-28', summary: 'Readership edged down slightly.', sections: [{ kind: 'completed_work', items: [{ title: 'Shipped I03' }] }] };
  const first = await publishReport(db, payload);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await publishReport(db, payload);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.report.finalized_at, first.body.report.finalized_at);
  assert.equal(second.body.report.generated_at, first.body.report.generated_at);
  assert.equal(countReportObjects(db), 1, 'one report object');
  const dispatches = db.raw.prepare("SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.dispatch' AND slug = '2026-12-28'").get();
  assert.equal(Number(dispatches.n), 1, 'one Markdown mirror dispatch');

  const changed = await publishReport(db, { ...payload, summary: 'A different summary after finalization.' });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, 'report_finalized');
  const still = await human(db, '/reports/2026-12-28');
  assert.equal(still.body.report.summary, 'Readership edged down slightly.');
});

test('feature flag: a workspace with only a legacy Markdown dispatch keeps old behaviour', async () => {
  const db = makeDb();
  const created = await human(db, '/dispatches', { method: 'POST', body: { slug: '2026-11-01', title: 'Morning report (legacy)', content: '# Legacy\n\nHand-written report.', tags: ['Daily report'] } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const pub = await human(db, '/dispatches/2026-11-01/publish', { method: 'POST', body: {} });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  // No report object -> structured endpoint is 404, dispatch path unchanged
  assert.equal((await human(db, '/reports/2026-11-01')).status, 404);
  const d = await human(db, '/dispatches/2026-11-01');
  assert.equal(d.status, 200);
  assert.equal(d.body.dispatch.content, '# Legacy\n\nHand-written report.');
});

// ------------------------------------------------------- validation/warning ---

test('POST validation: date, summary, sections, hrefs, secrets and the summary warning', async () => {
  const db = makeDb();
  const { group, users, engaged } = await seedBlog(db);
  await human(db, `/metrics/groups/${group.id}`, { method: 'PATCH', body: { glance_metric_ids: [users.id, engaged.id] } });
  const extra = await makeGroup(db, { title: 'Newsletter' });
  const subs = await makeMetric(db, extra.id, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot' });
  await measure(db, [{ metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 8, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) }]);
  await observe(db, extra.id, { status: 'ok', observed_at: hoursAgo(0), needs: [], metrics: [{ metric_id: subs.id, status: 'ok' }], lifecycle_intent: 'active' });
  await human(db, `/metrics/groups/${extra.id}`, { method: 'PATCH', body: { glance_metric_ids: [subs.id] } });

  assert.equal((await publishReport(db, { report_date: '2026-13-40', summary: 'x', sections: [] })).body.error, 'invalid_report_date');
  assert.equal((await publishReport(db, { report_date: '2026-12-28', summary: '   ', sections: [] })).body.error, 'summary_required');
  assert.equal((await publishReport(db, { report_date: '2026-12-28', summary: 'see sk-abcdefghijklmnop', sections: [] })).body.error, 'secret_in_text');
  assert.equal((await publishReport(db, {
    report_date: '2026-12-28', summary: 'ok', sections: [{ kind: 'invented_kind', items: [{ title: 'x' }] }],
  })).body.error, 'invalid_section_kind');
  assert.equal((await publishReport(db, {
    report_date: '2026-12-28', summary: 'ok',
    sections: [{ kind: 'project_progress', items: [{ title: 'Bad', href: 'javascript:alert(1)' }] }],
  })).body.error, 'invalid_href');
  assert.equal((await publishReport(db, {
    report_date: '2026-12-28', summary: 'ok', sections: [{ kind: 'project_progress', items: [{ title: '   ' }] }],
  })).body.error, 'section_item_title_required');

  // Summary warning (does not reject) when 3+ glance values are restated
  const restated = await publishReport(db, {
    report_date: '2026-12-28',
    summary: 'Users 318, engaged 107 and 8 subscribers today.',
    sections: [],
  });
  assert.equal(restated.status, 200, JSON.stringify(restated.body));
  assert.ok(restated.body.warnings.some((w) => w.code === 'summary_restates_values'));

  // Long titles/details are clamped, never rejected for length
  const clamped = await publishReport(db, {
    report_date: '2026-12-27', summary: 'Quiet day.',
    sections: [{ kind: 'project_progress', items: [{ title: 'T'.repeat(200), detail: 'D'.repeat(400) }] }],
  });
  assert.equal(clamped.status, 200, JSON.stringify(clamped.body));
  assert.equal(clamped.body.report.sections[0].items[0].title.length, 80);
  assert.equal(clamped.body.report.sections[0].items[0].detail.length, 280);
  // direct helper is deterministic
  assert.equal(summaryRestatesValues('318 and 107', [{ display_value: '318', value: 318 }, { display_value: '107', value: 107 }]).length, 0);
  assert.equal(summaryRestatesValues('318, 107 and 12', [{ display_value: '318', value: 318 }, { display_value: '107', value: 107 }, { display_value: '12', value: 12 }]).length, 1);
});

test('renderReportMarkdown is a pure function of the report JSON and omits empty sections', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/metrics/daily-report-v1.json', import.meta.url), 'utf8'));
  const partial = fixture.cases.partial;
  const md = renderReportMarkdown(partial);
  assert.match(md, /^# Morning report/);
  assert.match(md, /## At a glance/);
  assert.match(md, /## More detail/);
  assert.match(md, /Tracking 2 of 3 metrics/);
  assert.match(md, /1 of 3 metrics need your newsletter sign-in/);
  assert.match(md, /\*\*Open rate\*\*: Needs access — Sign in to your newsletter provider/);
  assert.match(md, /\*\*Subscribers\*\*: 8 \(as of Dec 28\)/);
  assert.match(md, /## Attention/);
  assert.match(md, /Open rate needs your newsletter sign-in/);
  assert.equal(md.includes('## Not in this report yet'), false, 'no pending section when empty');
  assert.equal(md.includes('## Project progress'), false, 'no empty narrative section');
  assert.match(md, /Daily report · 1 tracked group · 2026-12-28/);

  const needs = renderReportMarkdown(fixture.cases.needs_access);
  assert.match(needs, /## Not in this report yet/);
  assert.match(needs, /Needs access: Sign in to X in the browser/);
  assert.match(needs, /## Attention/);
  assert.match(needs, /X audience needs your X sign-in/);
});

// ------------------------------------------------- remediation regressions ---

test('remediation: migrated shape (no glance selection) still gets real At-a-glance cards', async () => {
  const db = makeDb();
  const blog = await makeGroup(db, { title: 'Blog' });
  const users = await makeMetric(db, blog.id, { key: 'users_28d', label: 'Blog users', unit: 'count', window_kind: 'trailing_days', window_days: 28 });
  const events = await makeMetric(db, blog.id, { key: 'events', label: 'Events yesterday', unit: 'count', window_kind: 'day' });
  const subsGroup = await makeGroup(db, { title: 'Newsletter' });
  const subs = await makeMetric(db, subsGroup.id, { key: 'subscribers', label: 'Subscribers', unit: 'count', window_kind: 'snapshot', unit_label: 'subscribers' });
  const newSubs = await makeMetric(db, subsGroup.id, { key: 'new_subscribers', label: 'New subscribers today', unit: 'count', window_kind: 'day' });
  // No glance_metric_ids PATCH and no metric.glance flag — the migrated production shape.
  await measure(db, [
    { metric_id: users.id, window_kind: 'trailing_days', window_days: 28, period_start: '2026-12-01', period_end: '2026-12-28', value: 326, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(1) },
    { metric_id: events.id, window_kind: 'day', period_start: '2026-12-27', period_end: '2026-12-27', value: 241, status: 'ok', source: 'Google Analytics', collected_at: hoursAgo(1) },
    { metric_id: subs.id, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 8, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
    { metric_id: newSubs.id, window_kind: 'day', period_start: '2026-12-27', period_end: '2026-12-27', value: 0, status: 'ok', source: 'MailerLite', collected_at: hoursAgo(1) },
  ]);
  await observe(db, blog.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: users.id, status: 'ok' }, { metric_id: events.id, status: 'ok' }], lifecycle_intent: 'active',
  });
  await observe(db, subsGroup.id, {
    status: 'ok', observed_at: hoursAgo(0), needs: [],
    metrics: [{ metric_id: subs.id, status: 'ok' }, { metric_id: newSubs.id, status: 'ok' }], lifecycle_intent: 'active',
  });
  const posted = await publishReport(db, { report_date: '2026-12-28', summary: 'Readership and subscribers held steady.', sections: [] });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const report = posted.body.report;
  assert.equal(report.glance.length, 2);
  // One real working headline metric per group; Blog ranked ahead of Newsletter.
  assert.deepEqual(report.glance.map((c) => [c.label, c.display_value]), [['Blog users', '326'], ['Subscribers', '8']]);
  // Duplicate period words never appear in the group preview.
  assert.equal(report.groups.find((g) => g.group_id === blog.id).preview, '241 events yesterday');
  assert.equal(report.groups.find((g) => g.group_id === subsGroup.id).preview, '0 new subscribers today');
});

test('remediation: deriveSummary never answers with a healthy tracking count', () => {
  const healthyNoComparison = [{ label: 'Blog users', display_value: '326', comparison: { available: false } }];
  assert.equal(deriveSummary(healthyNoComparison, [{ working_metrics: 9, total_metrics: 9 }], []), '');
  assert.equal(deriveSummary([], [{ working_metrics: 24, total_metrics: 25 }], []), '');
  assert.equal(deriveSummary([{ label: 'Blog users', comparison: { available: true, delta: -6, delta_pct: -1.9 } }], [], []),
    'Blog users edged down (-1.9%) versus the prior period.');
});
