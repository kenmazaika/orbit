// Tracking view-model — pure unit tests (I05).
//
// The Tracking surfaces never derive a display status in the browser: the
// server's `display_status`, `status_label`, `attention` and per-metric `status`
// are rendered as given. These tests lock the presentation rules that must not
// regress:
//   * a genuine 0 renders "0"; a metric that was not read renders its own words
//     (never a zero, never a blank);
//   * partial success reads as progress ("Tracking 1 of 5 metrics") with the
//     blocked metrics' own status words, never as "Needs access";
//   * Needs access is only for 0 of N collectable;
//   * action labels by intent: Try again / Check again / Continue setup, and a
//     stale group has no button at all;
//   * pending rows hold in-flight requests and interrupted setups, never twice;
//   * the local existing-group match offers the right group (M-6) and stays
//     quiet when nothing matches.
//
//   node --test tests/tracking-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blockedMetrics, formatElapsed, formatMetricNumber, groupBanner, groupRowView, matchExistingGroup,
  metricRowView, pendingRows, periodLabel, promptSubject, requestActionLabel, setupHeadingTitle,
} from '../react/src/tracking-model.ts';

const X_ASK = 'Sign in to X in the browser your agent uses to read your post analytics.';
const T_ASK = 'Sign in to TikTok in the browser your agent uses to read your video analytics.';

function metric(over = {}) {
  return {
    id: 'met_1', label: 'Followers', unit: 'count', currency: null, precision: 0,
    window_kind: 'snapshot', window_days: null, source: 'X API',
    lifecycle_intent: 'active', include_in_report: true, status: 'working',
    status_label: null, ask: null, ask_short: null, next_step: null, next_step_resolved: null,
    value: 1284, latest: {
      status: 'ok', value: 1284, window_kind: 'snapshot', collected_at: '2026-12-27T14:02:00Z',
      provenance: {},
    },
    ...over,
  };
}

function group(over = {}) {
  return {
    id: 'grp_x', title: 'X audience', slug: 'x-audience', purpose: 'track my Twitter audience',
    lifecycle_intent: 'active', collection_cadence: 'daily', collection_time: '06:30',
    timezone: 'UTC', include_in_report: true, request_id: null,
    display_status: 'active', status_label: 'Tracking 5 of 5 metrics',
    working_metrics: 5, total_metrics: 5, blocked_metrics: 0,
    attention: { needed: false, line: null, reasons: [] },
    observation: null, metrics: [], created_at: '2026-12-27T12:00:00Z', updated_at: '2026-12-27T14:00:00Z',
    ...over,
  };
}

function partialX() {
  return group({
    display_status: 'partial', status_label: 'Tracking 1 of 5 metrics',
    working_metrics: 1, total_metrics: 5, blocked_metrics: 4, request_id: 'req_x',
    attention: {
      needed: true, line: '4 of 5 metrics need attention · 3 need your X sign-in',
      reasons: [{ kind: 'needs_access', count: 3, ask: X_ASK, short: 'X sign-in', metric_ids: ['m3', 'm4', 'm5'] }],
    },
    observation: {
      observed_at: '2026-12-28T14:00:00Z', status: 'partial', fresh: true, needs: [X_ASK],
      metrics: [{ metric_id: 'm3', status: 'needs_access' }],
    },
    metrics: [
      metric({ id: 'm1', label: 'Followers', value: 1284, status: 'working' }),
      metric({
        id: 'm2', label: 'Follower growth', window_kind: 'trailing_days', window_days: 7, status: 'unknown',
        value: null, latest: null, next_step_resolved: 'Waiting for first reading — follower growth needs two days of history.',
      }),
      metric({
        id: 'm3', label: 'Impressions', window_kind: 'trailing_days', window_days: 7, status: 'needs_access',
        value: null, latest: null, ask: X_ASK, ask_short: 'X sign-in',
      }),
      metric({
        id: 'm4', label: 'Engagement rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7,
        status: 'needs_access', value: null, latest: null, ask: X_ASK, ask_short: 'X sign-in',
      }),
      metric({
        id: 'm5', label: 'Reposts', window_kind: 'trailing_days', window_days: 7, status: 'needs_access',
        value: null, latest: null, ask: X_ASK, ask_short: 'X sign-in',
      }),
    ],
  });
}

// ── values ──────────────────────────────────────────────────────────────────

test('formatMetricNumber mirrors the server formatter and keeps a genuine zero', () => {
  assert.equal(formatMetricNumber(1284, { unit: 'count' }), '1,284');
  assert.equal(formatMetricNumber(0, { unit: 'count' }), '0');
  assert.equal(formatMetricNumber(4.7, { unit: 'rating' }), '4.70');
  assert.equal(formatMetricNumber(42.5, { unit: 'percent', precision: 1 }), '42.5%');
  assert.equal(formatMetricNumber(3.1, { unit: 'percent', precision: 1 }), '3.1%');
  assert.equal(formatMetricNumber(6.0, { unit: 'percent', precision: 1 }), '6%');
  assert.equal(formatMetricNumber(12.34, { unit: 'currency', currency: 'USD' }), '$12.34');
  assert.equal(formatMetricNumber(155, { unit: 'duration' }), '2m 35s');
  assert.equal(formatMetricNumber(4.7, { unit: 'position', precision: 1 }), '4.7');
  assert.equal(formatMetricNumber(1234.5, { unit: 'number', unit_label: 'things', precision: 1 }), '1,234.5');
  assert.equal(formatMetricNumber(null, { unit: 'count' }), '');
});

test('periodLabel: as of now only in the live detail; reports/list date the snapshot', () => {
  const snap = metric({ latest: { status: 'ok', value: 1284, collected_at: '2026-12-27T14:02:00Z' } });
  assert.equal(periodLabel(snap, { live: true }), 'as of now');
  assert.equal(periodLabel(snap), 'as of Dec 27');
  assert.equal(periodLabel(metric({ window_kind: 'day' })), 'yesterday');
  assert.equal(periodLabel(metric({ window_kind: 'trailing_days', window_days: 7 })), 'last 7 days');
  assert.equal(periodLabel(metric({ window_kind: 'trailing_days', window_days: 28 })), '28 days');
  assert.equal(periodLabel(metric({ window_kind: 'month_to_date' })), 'this month');
});

test('metric rows: each state has its own words; a missing value is never a zero', () => {
  const g = partialX();

  const zero = metricRowView(metric({ value: 0, latest: { status: 'ok', value: 0, collected_at: '2026-12-28T12:00:00Z', provenance: {} } }), g, { live: true });
  assert.equal(zero.working, true);
  assert.equal(zero.valueText, '0', 'a genuine 0 is a value');
  assert.equal(zero.valueClass, '');

  const working = metricRowView(g.metrics[0], g, { live: true });
  assert.equal(working.working, true);
  assert.equal(working.valueText, '1,284');
  assert.deepEqual(working.meta, ['as of now', 'Source X API', 'last collected 2:02 PM']);
  assert.equal(working.nextStep, null);

  const waiting = metricRowView(g.metrics[1], g, { live: true });
  assert.equal(waiting.state, 'unknown');
  assert.equal(waiting.working, false);
  assert.equal(waiting.valueText, 'Waiting for first reading');
  assert.match(waiting.nextStep, /needs two days of history/);

  const blocked = metricRowView(g.metrics[2], g, { live: true });
  assert.equal(blocked.state, 'needs_access');
  assert.equal(blocked.valueText, 'Needs your X sign-in');
  assert.equal(blocked.statusWord, 'Needs your X sign-in');
  assert.equal(blocked.nextStep, X_ASK, 'the ask is shown verbatim');
  assert.equal(blocked.valueClass, 'is-blocked');

  const noShort = metricRowView(metric({ status: 'needs_access', value: null, latest: null, ask: 'Add an API key', ask_short: null }), g);
  assert.equal(noShort.valueText, 'Needs access');

  const failed = metricRowView(metric({
    status: 'failed', value: null,
    latest: { status: 'failed', value: null, collected_at: '2026-12-28T12:00:00Z', provenance: { error: 'the source returned an error at 6:00 AM' } },
  }), g);
  assert.equal(failed.valueText, "Couldn't collect");
  assert.ok(failed.meta.includes('the source returned an error at 6:00 AM'));
  assert.equal(failed.valueClass, 'is-error');

  const unavailable = metricRowView(metric({ status: 'unavailable', value: null, latest: { status: 'unavailable', value: null, collected_at: '2026-12-28T12:00:00Z', provenance: {} } }), g);
  assert.equal(unavailable.valueText, 'Not available from X API');

  const stale = metricRowView(metric({
    status: 'stale', value: 81,
    latest: { status: 'ok', value: 81, collected_at: '2026-12-25T14:00:00Z', provenance: {} },
  }), { ...g, collection_time: '06:30' });
  assert.equal(stale.valueText, '81');
  assert.equal(stale.statusWord, 'Stale · as of Dec 25');
  assert.equal(stale.nextStep, 'Next reading: 6:30 AM');
});

test('blocked metric words come from the server ask_short, in group order', () => {
  const g = partialX();
  assert.deepEqual(blockedMetrics(g), [
    { label: 'Follower growth', word: 'Waiting for first reading' },
    { label: 'Impressions', word: 'Needs your X sign-in' },
    { label: 'Engagement rate', word: 'Needs your X sign-in' },
    { label: 'Reposts', word: 'Needs your X sign-in' },
  ]);
});

// ── group rows on /tracking ─────────────────────────────────────────────────

test('partial group row: progress label, one-line attention, per-metric statuses, never Needs access', () => {
  const row = groupRowView(partialX());
  assert.equal(row.displayStatus, 'partial');
  assert.equal(row.statusLabel, 'Tracking 1 of 5 metrics');
  assert.notEqual(row.statusLabel, 'Needs access');
  assert.equal(row.pillClass, 'pill--partial');
  assert.equal(row.preview, 'Followers 1,284 · as of Dec 27');
  assert.equal(row.attentionLine, '4 of 5 metrics need attention · 3 need your X sign-in');
  assert.equal(row.blocked.length, 4);
  assert.equal(row.href, '/tracking/grp_x');
});

test('full group row, needs-access row, failing, stale, paused and retired rows', () => {
  const full = groupRowView(group({
    status_label: 'Tracking 3 of 3 metrics',
    metrics: [
      metric({ id: 'a', label: 'Users', window_kind: 'trailing_days', window_days: 28, value: 318, latest: { status: 'ok', value: 318, collected_at: '2026-12-28T14:02:00Z' } }),
      metric({ id: 'b', label: 'Sessions', window_kind: 'day', value: 12, latest: { status: 'ok', value: 12, collected_at: '2026-12-28T14:02:00Z' } }),
    ],
  }));
  assert.equal(full.preview, 'Sessions 12 · yesterday', 'a day reading is preferred in the preview');
  assert.equal(full.attentionLine, null);
  assert.deepEqual(full.blocked, []);

  const needs = groupRowView(group({
    display_status: 'needs_access', status_label: 'Needs access', working_metrics: 0, total_metrics: 3,
    blocked_metrics: 3, request_id: 'req_t',
    observation: { observed_at: '2026-12-28T14:00:00Z', status: 'needs_access', fresh: true, needs: [T_ASK], metrics: [] },
    metrics: [1, 2, 3].map((i) => metric({ id: `t${i}`, label: `M${i}`, status: 'needs_access', value: null, latest: null, ask: T_ASK, ask_short: 'TikTok sign-in' })),
  }));
  assert.equal(needs.statusLabel, 'Needs access');
  assert.equal(needs.preview, '0 of 3 metrics readable');
  assert.equal(needs.blocked.length, 3);
  assert.equal(needs.requestId, 'req_t');

  const failing = groupRowView(group({
    display_status: 'failing', status_label: 'Failing', working_metrics: 0, total_metrics: 1,
    metrics: [metric({ id: 'f', label: 'Mentions', status: 'failed', value: null, latest: { status: 'failed', value: null, collected_at: '2026-12-28T14:00:00Z', provenance: { error: 'boom' } } })],
  }));
  assert.equal(failing.preview, "Mentions couldn't be collected");
  assert.equal(failing.pillClass, 'pill--failing');

  const stale = groupRowView(group({
    display_status: 'stale', status_label: 'Stale', working_metrics: 0, total_metrics: 1, collection_time: '06:30',
    metrics: [metric({ id: 's', label: 'Impressions', status: 'stale', value: 81, latest: { status: 'ok', value: 81, collected_at: '2026-12-25T14:00:00Z' } })],
  }));
  assert.match(stale.preview, /Impressions 81 · Stale · as of Dec 25/);
  assert.match(stale.preview, /next reading 6:30 AM/);

  const paused = groupRowView(group({
    display_status: 'paused', status_label: 'Paused', working_metrics: 0, total_metrics: 1,
    metrics: [metric({ id: 'i', label: 'Followers', status: 'stale', value: 412, latest: { status: 'ok', value: 412, collected_at: '2026-12-26T14:00:00Z' } })],
  }));
  assert.equal(paused.preview, 'Followers 412 · as of Dec 26', 'a paused group still shows its last real reading');

  const retired = groupRowView(group({ display_status: 'retired', status_label: 'Retired', lifecycle_intent: 'retired' }));
  assert.equal(retired.pillClass, 'pill--retired');
  assert.match(retired.preview, /History kept/);
});

// ── pending / setting-up rows ───────────────────────────────────────────────

test('pending rows: interrupted setup group, live request, no duplicates for a linked group', () => {
  const nowMs = Date.parse('2026-12-28T15:00:00Z');
  const groups = [
    group({ id: 'grp_pod', title: 'Podcast downloads', display_status: 'awaiting_setup', status_label: 'Setting up', lifecycle_intent: 'setup', total_metrics: 0, request_id: 'req_pod', created_at: '2026-12-28T14:00:00Z' }),
    group({ id: 'grp_tk', title: 'TikTok audience', display_status: 'needs_access', status_label: 'Needs access', request_id: 'req_tk', total_metrics: 3 }),
  ];
  const requests = [
    { id: 'req_threads', prompt: 'track my threads audience', status: 'working', transport: 'action', group_id: null, created_at: '2026-12-28T14:40:00Z', ask: null, error: null },
    { id: 'req_pod', prompt: 'track my podcast downloads', status: 'open', transport: 'action', group_id: 'grp_pod', created_at: '2026-12-28T14:00:00Z' },
    { id: 'req_tk', prompt: 'track my TikTok audience', status: 'needs_input', transport: 'action', group_id: 'grp_tk', ask: T_ASK, created_at: '2026-12-28T13:00:00Z' },
    { id: 'req_done', prompt: 'track my newsletter', status: 'done', transport: 'action', group_id: null, created_at: '2026-12-28T10:00:00Z' },
  ];
  const rows = pendingRows(requests, groups, nowMs);
  assert.deepEqual(rows.map((r) => [r.kind, r.title, r.status]), [
    ['request', 'Threads audience', 'working'],
    ['group', 'Podcast downloads', 'awaiting_setup'],
  ]);
  assert.match(rows[0].preview, /looking at what's measurable/);
  assert.equal(rows[0].href, '/tracking/new?request=req_threads');
  assert.equal(rows[0].statusLabel, 'Setting up');
  assert.equal(rows[1].preview, 'Setup was interrupted · Continue setup');
  assert.equal(rows[1].actionLabel, 'Continue setup');
  assert.equal(rows[1].href, '/tracking/grp_pod');
  assert.ok(rows.every((r) => r.title !== 'TikTok audience'), 'a request with a group is shown as its group');
});

test('pending rows: a failed request with no group says it did not finish', () => {
  const rows = pendingRows([{ id: 'req_f', prompt: 'track my Reddit mentions', status: 'failed', transport: 'action', group_id: null, error: 'model timed out', created_at: '2026-12-28T14:00:00Z' }], [], Date.parse('2026-12-28T15:00:00Z'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].statusLabel, "Didn't finish");
  assert.equal(rows[0].pillClass, 'pill--failing');
  assert.match(rows[0].preview, /Setup didn't finish: model timed out/);
});

// ── words and action labels ─────────────────────────────────────────────────

test('prompt subject and setup heading are derived from the user\'s own words', () => {
  assert.equal(promptSubject('track my Twitter audience'), 'Twitter audience');
  assert.equal(promptSubject('how my newsletter is doing'), 'Newsletter is doing');
  assert.equal(promptSubject('A book\'s sales'), "Book's sales");
  assert.equal(promptSubject(''), 'your tracking');
  assert.equal(setupHeadingTitle({ prompt: 'track my Twitter audience' }), 'Setting up Twitter audience');
  assert.equal(setupHeadingTitle({ prompt: 'track my Twitter audience' }, 'X audience'), 'Setting up X audience');
});

test('action labels follow IA §4.4: Try again only for a failed run, Check again for access, Continue setup for interrupted', () => {
  assert.equal(requestActionLabel({ status: 'failed' }), 'Try again');
  assert.equal(requestActionLabel({ status: 'needs_input' }), 'Check again');
  assert.equal(requestActionLabel({ status: 'working' }), 'Check again');
  assert.equal(requestActionLabel({ status: 'open' }, { interrupted: true }), 'Continue setup');
  assert.equal(requestActionLabel({ status: 'done' }), null);
});

test('stale group banner has no action button, only the next reading time', () => {
  const staleGroup = group({
    display_status: 'stale', status_label: 'Stale', collection_time: '06:30', request_id: 'req_whatever',
    metrics: [metric({ id: 's', label: 'Impressions', status: 'stale', value: 81, latest: { status: 'ok', value: 81, collected_at: '2026-12-25T14:00:00Z' } })],
  });
  const b = groupBanner(staleGroup, { id: 'req_whatever', status: 'failed' });
  assert.equal(b.kind, 'stale');
  assert.equal(b.actionLabel, null, 'a stale group is not a failed run; no retry button');
  assert.equal(b.nextReading, '6:30 AM');
  assert.match(b.text, /Next reading: 6:30 AM/);
});

test('group banners: partial shows Check again, needs access offers Stop tracking this, paused and retired copy', () => {
  const x = partialX();
  const partial = groupBanner(x, { id: 'req_x', status: 'needs_input' });
  assert.equal(partial.kind, 'partial');
  assert.equal(partial.lead, '3 metrics need your X sign-in.');
  assert.equal(partial.actionLabel, 'Check again');
  assert.equal(partial.offerStop, false);
  assert.match(partial.text, /Sign in to X in the browser/);

  const needsAccess = groupBanner(group({
    display_status: 'needs_access', total_metrics: 3, request_id: 'req_t',
    attention: { needed: true, line: '3 of 3 metrics need your TikTok sign-in', reasons: [{ kind: 'needs_access', count: 3, short: 'TikTok sign-in', ask: T_ASK }] },
    observation: { observed_at: '2026-12-28T14:00:00Z', status: 'needs_access', fresh: true, needs: [T_ASK], metrics: [] },
    metrics: [metric({ id: 't', status: 'needs_access', value: null, latest: null, ask: T_ASK, ask_short: 'TikTok sign-in' })],
  }), { id: 'req_t', status: 'needs_input' });
  assert.equal(needsAccess.kind, 'needs_access');
  assert.equal(needsAccess.lead, '3 metrics need your TikTok sign-in.');
  assert.equal(needsAccess.actionLabel, 'Check again');
  assert.equal(needsAccess.offerStop, true, 'an ask the user cannot satisfy offers Stop tracking this');

  const failing = groupBanner(group({
    display_status: 'failing', request_id: 'req_r', total_metrics: 1,
    metrics: [metric({ id: 'r', label: 'Mentions', status: 'failed', value: null, latest: { status: 'failed', value: null, collected_at: '2026-12-28T14:00:00Z', provenance: { error: 'the source returned an error at 6:00 AM' } } })],
  }), { id: 'req_r', status: 'failed' });
  assert.equal(failing.kind, 'failing');
  assert.equal(failing.actionLabel, 'Try again');
  assert.match(failing.text, /the source returned an error/);

  const interrupted = groupBanner(group({ display_status: 'awaiting_setup', lifecycle_intent: 'setup', request_id: 'req_pod', total_metrics: 0 }), { id: 'req_pod', status: 'open' });
  assert.equal(interrupted.kind, 'setup');
  assert.equal(interrupted.lead, 'Setup was interrupted.');
  assert.equal(interrupted.actionLabel, 'Continue setup');

  const fresh = groupBanner(group({ display_status: 'awaiting_setup', lifecycle_intent: 'setup', total_metrics: 0 }), null);
  assert.equal(fresh.lead, 'Waiting for a first reading.');
  assert.equal(fresh.actionLabel, null);

  const paused = groupBanner(group({ display_status: 'paused', lifecycle_intent: 'paused' }), null);
  assert.equal(paused.kind, 'paused');
  assert.equal(paused.actionLabel, null);
  assert.match(paused.text, /History is kept/);

  const retired = groupBanner(group({ display_status: 'retired', lifecycle_intent: 'retired' }), null);
  assert.equal(retired.kind, 'retired');
  assert.match(retired.text, /30 days/);

  const active = groupBanner(group({ display_status: 'active', collection_time: '06:30', metrics: [metric({})] }), null);
  assert.equal(active.kind, 'active');
  assert.equal(active.lead, 'Next reading 6:30 AM.');
  assert.equal(active.actionLabel, null);
});

// ── existing-group match (M-6 guard 2) ──────────────────────────────────────

test('existing-group match: offers the right group and stays quiet otherwise', () => {
  const groups = [
    group({ id: 'grp_x', title: 'X audience', slug: 'x-audience', display_status: 'partial' }),
    group({ id: 'grp_blog', title: 'Blog traffic', slug: 'blog-traffic', display_status: 'active' }),
    group({ id: 'grp_book', title: 'Book performance', slug: 'book-performance', display_status: 'active' }),
    group({ id: 'grp_old', title: 'Newsletter', slug: 'newsletter', display_status: 'retired' }),
  ];
  assert.equal(matchExistingGroup('track my Twitter audience', groups)?.id, 'grp_x', 'twitter is X for the fixture everybody types');
  assert.equal(matchExistingGroup('track my x audience', groups)?.id, 'grp_x');
  assert.equal(matchExistingGroup('X audience', groups)?.id, 'grp_x');
  assert.equal(matchExistingGroup('I want to track blog traffic', groups)?.id, 'grp_blog');
  assert.equal(matchExistingGroup('blog-traffic', groups)?.id, 'grp_blog');
  assert.equal(matchExistingGroup('my newsletter subscribers', groups), null, 'a retired group is never offered');
  assert.equal(matchExistingGroup("A book's sales", groups), null, 'book performance is a different group');
  assert.equal(matchExistingGroup('track my podcast downloads', groups), null);
  assert.equal(matchExistingGroup('', groups), null);
  assert.equal(matchExistingGroup('track my Twitter audience', []), null);
});

test('elapsed words are short and never negative', () => {
  const now = Date.parse('2026-12-28T15:05:00Z');
  assert.equal(formatElapsed('2026-12-28T15:04:40Z', now), '20 s ago');
  assert.equal(formatElapsed('2026-12-28T15:04:59Z', now), 'just now');
  assert.equal(formatElapsed('2026-12-28T15:02:00Z', now), '3 min ago');
  assert.equal(formatElapsed('2026-12-28T12:00:00Z', now), '3 h ago');
  assert.equal(formatElapsed('2026-12-28T15:06:00Z', now), 'just now', 'a future timestamp is clamped');
  assert.equal(formatElapsed(null, now), '');
});
