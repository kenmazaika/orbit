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
import { feedRows, noteHref } from '../react/src/feed-provenance.js';
import {
  addDays, attentionSummary, comparisonView, footerText, formatGeneratedTime, formatLongDate,
  formatNavDate, formatShortDate, formatTime12, groupPreviewText, historyDateParts, isReportDate,
  itemCountLabel, metricView, narrativeSections, pendingViews, pillClass, reportGlance, reportSummary,
  safeHref, trendView, validDate,
} from '../react/src/report-model.ts';

const FIX = JSON.parse(readFileSync(new URL('./fixtures/report-cases.json', import.meta.url), 'utf8'));
const CASE = (name) => JSON.parse(JSON.stringify(FIX.cases[name]));

test('Feed rows route Daily report dispatches to the structured report, others to notes', () => {
  const rows = feedRows([
    { slug: '2026-12-28', title: 'Morning report', status: 'published', tags: ['Daily report'], published_at: '2026-12-28T15:00:00Z' },
    { slug: 'curiosity-2026-12-28', title: 'Research note', status: 'published', tags: ['Curiosity'], published_at: '2026-12-28T16:00:00Z' },
    { slug: 'legacy-morning', title: 'Old report', status: 'published', tags: ['Daily report'], published_at: '2026-12-14T15:00:00Z' },
    { slug: '2026-12-15', title: 'Legacy dated report', status: 'published', tags: ['Daily report'], published_at: '2026-12-15T15:00:00Z' },
    { slug: '2026-12-29', title: 'A draft', status: 'draft', tags: ['Daily report'], created_at: '2026-12-29T15:00:00Z' },
  ]);
  const href = (slug) => noteHref(rows.find((r) => r.slug === slug));
  assert.equal(href('2026-12-28'), '/report/2026-12-28');
  assert.equal(href('2026-12-15'), '/report/2026-12-15');
  assert.equal(href('curiosity-2026-12-28'), '/notes/curiosity-2026-12-28');
  assert.equal(href('legacy-morning'), '/notes/legacy-morning');
  assert.equal(href('2026-12-29'), '/notes/2026-12-29', 'draft rows are Private, not a Daily report link');
});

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
  // Remediation: an unchanged value is suppressed, never "→ 0 vs previous snapshot".
  assert.equal(comparisonView({ available: true, prior_value: 5, delta: 0, delta_pct: 0, label: 'vs prior 7 days' }, { unit: 'count' }), null);
  assert.equal(comparisonView({ available: true, prior_value: 8, delta: 0, delta_pct: 0, label: 'vs previous snapshot' }), null);
  const zeroMetric = metricView({ label: 'Subscribers', status: 'ok', display_value: '8', period_label: 'as of Dec 9', comparison: { available: true, prior_value: 8, delta: 0, delta_pct: 0, label: 'vs previous snapshot' } });
  assert.equal(zeroMetric.comparison, null);
  assert.equal(zeroMetric.sub, null);
  // No baseline: no delta at all (not 0, not "unchanged").
  assert.equal(comparisonView({ available: false }), null);
  assert.equal(comparisonView(null), null);
  assert.equal(comparisonView({ available: true, delta: null }), null);
});

test('migrated report shape (glance []): real working metrics become At-a-glance cards', () => {
  const migrated = CASE('migrated');
  assert.equal(migrated.glance.length, 0);
  const cards = reportGlance(migrated);
  assert.deepEqual(cards.map((c) => [c.label, c.display_value]), [['Blog users', '326'], ['Subscribers', '8']]);
  // Explicit stored selections still win and order exactly as stored.
  const full = CASE('full');
  assert.deepEqual(reportGlance(full).map((c) => c.label), ['Blog users']);
  // No working readings -> no cards, never a fabricated zero card.
  assert.deepEqual(reportGlance(CASE('needs_access')), []);
  assert.deepEqual(reportGlance({ glance: [], groups: [] }), []);
});

test('At a glance cards carry a real sibling context line when there is no visible change', () => {
  // Production-shaped stored report (R05 2026-12-30): explicit glance, unchanged
  // or unavailable comparisons. Mockup rhythm: "0 new today", "0 joined · last
  // 7 days", "Est. this month · 1 order" — built only from stored sibling rows.
  const row = (metric_id, label, display_value, period_label, window_kind, extra = {}) => ({
    metric_id, label, display_value, value: Number(display_value.replace(/[^0-9.]/g, '')) || 0,
    period_label, window_kind, status: 'ok', stale: false, comparison: { available: false }, ...extra,
  });
  const report = {
    glance: [
      { metric_id: 'met_blog_users', group_id: 'grp_blog', label: 'Blog users', display_value: '326', value: 326, period_label: '28 days', window_kind: 'trailing_days', window_days: 28, status: 'ok', stale: false, comparison: { available: false } },
      { metric_id: 'met_subscribers', group_id: 'grp_newsletter', label: 'Subscribers', display_value: '8', value: 8, period_label: 'as of Dec 29', window_kind: 'snapshot', status: 'ok', stale: false, comparison: { available: true, prior_value: 8, delta: 0, delta_pct: 0, label: 'vs previous snapshot' } },
      { metric_id: 'met_royalties', group_id: 'grp_book', label: 'Est. royalties', display_value: '$1.66', value: 1.66, period_label: 'this month', window_kind: 'month_to_date', status: 'ok', stale: false, comparison: { available: false } },
      { metric_id: 'met_orbit_users', group_id: 'grp_orbit', label: 'Orbit users', display_value: '1', value: 1, period_label: 'as of Dec 29', window_kind: 'snapshot', status: 'ok', stale: false, comparison: { available: true, prior_value: 1, delta: 0, delta_pct: 0, label: 'vs previous snapshot' } },
    ],
    groups: [
      { group_id: 'grp_blog', title: 'Blog', metrics: [
        row('met_events_y', 'Events yesterday', '241', 'yesterday', 'day'),
        row('met_blog_users', 'Blog users', '326', '28 days', 'trailing_days', { window_days: 28 }),
        row('met_key_events', 'Key events', '0', 'Stale · as of Dec 18', 'trailing_days', { stale: true }),
      ] },
      { group_id: 'grp_newsletter', title: 'Newsletter', metrics: [
        row('met_subscribers', 'Subscribers', '8', 'as of Dec 29', 'snapshot'),
        row('met_new_subs', 'New subscribers today', '0', 'yesterday', 'day'),
      ] },
      { group_id: 'grp_book', title: 'Book', metrics: [
        row('met_last_payment', 'Reported last payment', '$3.03', 'as of Dec 29', 'snapshot'),
        row('met_royalties', 'Est. royalties', '$1.66', 'this month', 'month_to_date'),
        row('met_orders', 'Orders', '1', 'this month', 'month_to_date'),
        row('met_kenp', 'KENP pages read', '82', 'this month', 'month_to_date'),
      ] },
      { group_id: 'grp_orbit', title: 'Orbit', metrics: [
        row('met_orbit_joined', 'Orbit joined', '0', 'last 7 days', 'trailing_days', { window_days: 7 }),
        row('met_orbit_users', 'Orbit users', '1', 'as of Dec 29', 'snapshot'),
      ] },
    ],
  };
  const cards = reportGlance(report);
  assert.deepEqual(cards.map((c) => [c.label, c.context_line]), [
    ['Blog users', '241 events yesterday'],
    ['Subscribers', '0 new today'],
    ['Est. royalties', '1 order · this month'],
    ['Orbit users', '0 joined · last 7 days'],
  ]);
  // No context invented when a group has no other working sibling.
  const solo = { glance: report.glance.slice(0, 1), groups: [{ group_id: 'grp_blog', title: 'Blog', metrics: [row('met_blog_users', 'Blog users', '326', '28 days', 'trailing_days', { window_days: 28 })] }] };
  assert.equal(reportGlance(solo)[0].context_line, undefined);
  // A stale neighbour is never used as context.
  const onlyStale = { glance: report.glance.slice(0, 1), groups: [{ group_id: 'grp_blog', title: 'Blog', metrics: [row('met_blog_users', 'Blog users', '326', '28 days', 'trailing_days', { window_days: 28 }), row('met_key_events', 'Key events', '0', 'Stale · as of Dec 18', 'trailing_days', { stale: true })] }] };
  assert.equal(reportGlance(onlyStale)[0].context_line, undefined);
  // Migrated fallback cards get the same context line.
  const migrated = reportGlance(CASE('migrated'));
  assert.deepEqual(migrated.map((c) => [c.label, c.context_line]), [
    ['Blog users', '241 events yesterday'],
    ['Subscribers', '0 new today'],
  ]);
});

test('health-count summary is suppressed; narrative summaries remain; preview duplicates dropped', () => {
  const migrated = CASE('migrated');
  assert.equal(migrated.summary, '24 of 25 metrics have a current reading.');
  assert.equal(reportSummary(migrated), null);
  assert.equal(reportSummary({ summary: '25 of 25 metrics have a current reading.' }), null);
  assert.equal(reportSummary({ summary: 'Blog readership edged down slightly.' }), 'Blog readership edged down slightly.');
  // A leading health-count sentence is dropped even when narrative follows it.
  assert.equal(
    reportSummary({ summary: '24 of 25 metrics have a current reading. Key events is stale (last good Dec 18).' }),
    'Key events is stale (last good Dec 18).',
  );
  assert.equal(reportSummary({ summary: '25 of 25 metrics have a current reading. Blog readership edged down slightly.' }), 'Blog readership edged down slightly.');
  assert.equal(reportSummary({ summary: '24 of 25 metrics have a current reading. 25 of 25 metrics have a current reading.' }), null);
  assert.equal(reportSummary({}), null);
  const duplicateBlog = migrated.groups.find((g) => g.group_id === 'grp_blog');
  const duplicateNewsletter = migrated.groups.find((g) => g.group_id === 'grp_newsletter');
  assert.equal(duplicateBlog.preview, '241 events yesterday yesterday');
  assert.equal(groupPreviewText(duplicateBlog), '241 events yesterday');
  assert.equal(groupPreviewText(duplicateNewsletter), '0 new subscribers today');
  assert.equal(groupPreviewText({ preview: '8 subscribers · as of Dec 24' }), '8 subscribers · as of Dec 24');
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
