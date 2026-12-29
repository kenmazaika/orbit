// Structured Daily Report renderer — pure view-model unit tests (I04).
//
// The React components are a pure function of the stored `orbit.daily_report/v1`
// JSON. These tests lock the rules that must never regress:
//   * five value situations (0 / not collected yet / not available / couldn't
//     collect / stale with date) render distinctly and never coalesce to 0;
//   * stale period labels never say "as of now" and always carry their date;
//   * a missing comparison renders no delta at all;
//   * comparison labels name the baseline window from the stored object;
//   * status pills map all eight display states; status labels come from stored
//     `status_label` (never recomputed in the browser);
//   * pending cards hold only pending groups/requests, never working values;
//   * narrative sections keep known kinds only, drop empty ones, collapse >1;
//   * hrefs are same-origin relative or https:// only;
//   * sparklines draw only from stored series: 0/1 no chart, 2 dots no line,
//     gaps break the line (never interpolated).
//
//   node --test tests/report-renderer.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  addDays, attentionSummary, comparisonView, footerText, formatGeneratedTime, formatLongDate,
  formatNavDate, formatShortDate, formatTime12, historyDateParts, isReportDate, itemCountLabel,
  metricView, narrativeSections, pendingViews, pillClass, safeHref, trendView, validDate,
} from '../react/src/report-model.ts';

const FIX = JSON.parse(readFileSync(new URL('./fixtures/report-cases.json', import.meta.url), 'utf8'));
const CASE = (name) => JSON.parse(JSON.stringify(FIX.cases[name]));

test('date helpers are timezone-safe and reject invalid dates', () => {
  assert.equal(isReportDate('2026-12-28'), true);
  assert.equal(isReportDate('2026-13-40'), false);
  assert.equal(isReportDate('legacy-morning'), false);
  assert.equal(validDate('2026-02-29'), false);
  assert.equal(validDate('2024-02-29'), true);
  assert.equal(formatLongDate('2026-12-28'), 'Monday, Dec 28, 2026');
  assert.equal(formatNavDate('2026-12-28'), 'Dec 28, 2026');
  assert.equal(formatShortDate('2026-12-28'), 'Dec 28');
  assert.deepEqual(historyDateParts('2026-12-28'), { month: 'Dec', day: '28' });
  assert.equal(addDays('2026-12-28', -7), '2026-12-21');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(formatTime12('06:30'), '6:30 AM');
  assert.equal(formatTime12('18:05'), '6:05 PM');
  assert.equal(formatGeneratedTime('2026-12-28T15:00:04Z', 'America/Los_Angeles'), '7:00 AM');
});

test('all eight group display states map to a pill word/shape class', () => {
  assert.equal(pillClass('active'), 'pill--tracking');
  assert.equal(pillClass('partial'), 'pill--partial');
  assert.equal(pillClass('needs_access'), 'pill--needs-access');
  assert.equal(pillClass('awaiting_setup'), 'pill--setup');
  assert.equal(pillClass('failing'), 'pill--failing');
  assert.equal(pillClass('stale'), 'pill--stale');
  assert.equal(pillClass('paused'), 'pill--paused');
  assert.equal(pillClass('retired'), 'pill--retired');
});

test('attention summary is honest about clear vs needs attention', () => {
  const full = CASE('full');
  assert.deepEqual(attentionSummary(full), {
    clear: true, count: 0, text: 'Nothing needs your attention today', firstTitle: null,
  });
  const failed = CASE('failed_stale');
  const a = attentionSummary(failed);
  assert.equal(a.clear, false);
  assert.equal(a.count, 3);
  assert.equal(a.text, "3 things need your attention · Impressions couldn't be collected");
  const partial = CASE('partial');
  assert.equal(attentionSummary(partial).text, '1 thing needs your attention · Open rate needs your newsletter sign-in');
});

test('comparisonView prints the stored baseline label and never invents a delta', () => {
  const cmp = comparisonView({ available: true, prior_value: 324, delta: -6, delta_pct: -1.9, label: 'vs prior 28 days' }, { unit: 'count' });
  assert.equal(cmp.arrow, '↓');
  assert.equal(cmp.className, 'down');
  assert.equal(cmp.deltaText, '6');
  assert.equal(cmp.cardLine, '↓ 6 vs prior 28 days');
  assert.equal(cmp.rowText, 'vs prior 28 days: 324');
  const up = comparisonView({ available: true, prior_value: 10, delta: 1.5, label: 'vs yesterday' }, { unit: 'percent' });
  assert.equal(up.arrow, '↑');
  assert.equal(up.deltaText, '1.5%');
  const flat = comparisonView({ available: true, prior_value: 5, delta: 0, label: 'vs prior 7 days' }, { unit: 'count' });
  assert.equal(flat.arrow, '→');
  assert.equal(flat.className, 'flat');
  // No baseline: no delta at all (not 0, not "unchanged").
  assert.equal(comparisonView({ available: false }), null);
  assert.equal(comparisonView(null), null);
  assert.equal(comparisonView({ available: true, delta: null }), null);
});

test('five value situations render distinctly and never coalesce to 0', () => {
  const states = CASE('states');
  const rows = states.groups.flatMap((g) => g.metrics);
  const byLabel = (label) => rows.find((r) => r.label === label);

  const zero = metricView(byLabel('New subscribers'));
  const unknown = metricView(byLabel('Follower growth'));
  const unavailable = metricView(byLabel('Key events'));
  const failed = metricView(byLabel('Impressions'));
  const stale = metricView(byLabel('Avg. position'));

  assert.equal(zero.kind, 'ok');
  assert.equal(zero.valueText, '0');
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.valueText, 'Not collected yet');
  assert.equal(unavailable.kind, 'unavailable');
  assert.equal(unavailable.valueText, 'Not available from Google Analytics');
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.valueText, "Couldn't collect");
  assert.equal(failed.note, 'Rate-limited by the source at 06:00');
  assert.equal(failed.noteClass, 'is-error');
  assert.equal(failed.sub, 'last good 81 · Dec 27');
  assert.equal(stale.kind, 'stale');
  assert.equal(stale.valueText, '4.7');
  assert.equal(stale.periodText, 'as of Dec 26');
  assert.equal(stale.sub, 'Stale · as of Dec 26');
  assert.equal(stale.next, 'Next reading: 6:30 AM');

  // The texts are pairwise distinct; none of the missing states renders "0".
  const texts = [zero, unknown, unavailable, failed, stale].map((v) => v.valueText);
  assert.equal(new Set(texts).size, 5);
  for (const v of [unknown, unavailable, failed]) {
    assert.notEqual(v.valueText, '0');
  }
});

test('needs_access row carries its own status word and next step, never a number', () => {
  const partial = CASE('partial');
  const blocked = partial.groups[0].metrics.find((m) => m.status === 'needs_access');
  const v = metricView(blocked);
  assert.equal(v.kind, 'needs_access');
  assert.equal(v.valueText, 'Needs access');
  assert.equal(v.valueClass, 'is-blocked');
  assert.match(v.next, /Sign in to your newsletter provider/);
  // Working rows in the same partial group render normally.
  const working = metricView(partial.groups[0].metrics[0]);
  assert.equal(working.valueText, '8');
  assert.equal(working.periodText, 'as of Dec 28');
});

test('"as of now" never renders in a report; the report owns dated labels', () => {
  const setup = CASE('setting_up');
  const pendingMetric = setup.pending_groups[0].metrics[0];
  assert.equal(pendingMetric.period_label, 'as of now');
  const v = metricView(pendingMetric);
  assert.equal(v.periodText, null);
  assert.ok(!JSON.stringify(v).includes('as of now'));
  const hist = CASE('historical');
  assert.ok(JSON.stringify(hist.glance).includes('as of Dec 20'));
  assert.ok(!JSON.stringify(hist).includes('as of now'));
});

test('pending area holds only 0-working groups and in-flight requests', () => {
  const partial = CASE('partial');
  assert.deepEqual(pendingViews(partial), [], 'a partial group is never pending');

  const needs = CASE('needs_access');
  const cards = pendingViews(needs);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, 'needs_access');
  assert.equal(cards[0].title, 'X audience');
  assert.equal(cards[0].message, 'Sign in to X in the browser your agent uses to read your post analytics');
  assert.equal(cards[0].statusLabel, 'Needs access');
  assert.equal(cards[0].href, '/tracking/grp_x');
  assert.equal(cards[0].openLabel, 'Open X audience');
  assert.ok(cards[0].requestId);

  const setup = CASE('setting_up');
  const s = pendingViews(setup)[0];
  assert.equal(s.status, 'awaiting_setup');
  assert.equal(s.statusLabel, 'Setting up');
  assert.equal(s.progress, 'Your agent is looking at what is measurable');
  assert.equal(s.message, null);

  const withRequest = { pending_groups: [], pending_requests: [{ request_id: 'req_9', prompt: 'Track GitHub stars', status: 'working' }] };
  const r = pendingViews(withRequest)[0];
  assert.equal(r.kind, 'request');
  assert.equal(r.title, 'Setting up: Track GitHub stars');
  assert.equal(r.progress, 'Waiting for your agent');
  assert.equal(r.href, '/tracking');
});

test('narrative sections: known kinds only, empty dropped, collapsed per item count', () => {
  const full = CASE('full');
  const { before, after } = narrativeSections(full);
  assert.deepEqual(before.map((s) => s.kind), ['project_progress', 'completed_work']);
  assert.deepEqual(after.map((s) => s.kind), ['operational_updates']);
  const project = before[0];
  assert.equal(project.collapsed, true);
  assert.equal(itemCountLabel(project.items.length), '2 items');
  const completed = before[1];
  assert.equal(completed.collapsed, false);
  assert.equal(completed.items.length, 1);
  assert.equal(completed.items[0].href, null);

  const weird = {
    sections: [
      { kind: 'invented_kind', title: 'Nope', items: [{ title: 'x' }] },
      { kind: 'project_progress', title: 'Empty', items: [] },
      { kind: 'completed_work', items: [{ title: 'Shipped' }, { title: 'With link', detail: 'Details', href: '/work/wrk_1' }] },
    ],
  };
  const n = narrativeSections(weird);
  assert.equal(n.before.length, 1);
  assert.equal(n.before[0].title, 'Completed work');
  assert.equal(n.before[0].collapsed, true);
  assert.equal(n.before[0].items[1].href, '/work/wrk_1');
  assert.deepEqual(n.after, []);
});

test('unsafe hrefs are never rendered', () => {
  assert.equal(safeHref('/work/wrk_1'), '/work/wrk_1');
  assert.equal(safeHref('/report/2026-12-28'), '/report/2026-12-28');
  assert.equal(safeHref('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('JAVASCRIPT:alert(1)'), null);
  assert.equal(safeHref('data:text/html,<script>'), null);
  assert.equal(safeHref('//evil.example/x'), null);
  assert.equal(safeHref('http://plain.example'), null);
  assert.equal(safeHref(''), null);
  const section = narrativeSections({ sections: [{ kind: 'completed_work', items: [{ title: 'X', href: 'javascript:alert(1)' }] }] });
  assert.equal(section.before[0].items[0].href, null);
});

test('sparklines draw only from stored series: 1 point no chart, 2 dots no line, gaps break', () => {
  const full = CASE('full');
  const users = trendView(full.groups[0].metrics[0]);
  assert.equal(users.count, 14);
  assert.equal(users.chart.segments.length, 1);
  assert.equal(users.chart.segments[0].length, 14);
  assert.equal(users.latest, '318');
  assert.equal(users.first, '202');
  assert.match(users.hint, /Stored series/);

  const sessions = trendView(full.groups[0].metrics[1]);
  assert.equal(sessions.missingLabels.length, 1);
  assert.equal(sessions.chart.segments.length, 2, 'a missing day splits the line into two segments');
  assert.ok(sessions.chart.gapTicks.length === 1);
  // No interpolation: the straight line never spans the gap index.
  assert.equal(sessions.chart.segments[0].at(-1).x < sessions.chart.gapTicks[0].x, true);
  assert.equal(sessions.chart.segments[1][0].x > sessions.chart.gapTicks[0].x, true);

  const two = trendView(full.groups[1].metrics[0]);
  assert.equal(two.count, 2);
  assert.equal(two.chart.segments.length, 0);
  assert.equal(two.chart.dots.length, 2);
  assert.equal(two.dotsOnly, true);

  const one = trendView({ trend: [82] });
  assert.equal(one.count, 1);
  assert.equal(one.chart, null);
  assert.equal(trendView({}), null);
  assert.equal(trendView({ trend: [] }), null);
  assert.equal(trendView({ trend: [null, null] }), null);
});

test('fixtures keep honest distinct states and footer counts', () => {
  const full = CASE('full');
  assert.equal(footerText(full), 'Daily report · 2 tracked groups');
  assert.equal(footerText(CASE('partial')), 'Daily report · 1 tracked group');
  assert.equal(footerText(CASE('needs_access')), 'Daily report · 1 tracked group');
  // Full fixture: glance card has the correct trailing-window baseline label (M-3).
  assert.equal(full.glance[0].comparison.label, 'vs prior 28 days');
  const cv = comparisonView(full.glance[0].comparison, { unit: 'count' });
  assert.match(cv.cardLine, /vs prior 28 days/);
  assert.doesNotMatch(cv.cardLine, /vs yesterday/);
});
