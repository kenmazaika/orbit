#!/usr/bin/env node
// B04 contract test — dependency-free Node (>=18).
// Asserts the revised status model (DECISIONS.md Decision 1, B01-information-architecture.md §4.2/§4.3,
// B01-metric-report-requirements.md §2/§3/§5.1) against design/contract/daily-report-v1.json.
//
// Run:  node design/contract/status-precedence.test.mjs
// Exit: 0 = all assertions pass, 1 = at least one failure.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'daily-report-v1.json'), 'utf8'));
const NOW = Date.parse(fixture.now);
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// ---- Reference implementation of IA §4.2 (cadence-derived budgets) ----------------
const cadenceIntervalMs = (cadence) => (cadence === 'weekly' ? 7 * DAY : DAY);
const observationTtlMs = (cadence) => Math.max(24 * HOUR, cadenceIntervalMs(cadence) + 6 * HOUR);
const effectiveFreshnessMs = (freshnessHours, cadence) =>
  Math.max((freshnessHours ?? 36) * HOUR, cadenceIntervalMs(cadence) + 12 * HOUR);
const isObservationFresh = (group, now) =>
  !!group.observation &&
  now - Date.parse(group.observation.observed_at) <= observationTtlMs(group.collection_cadence);

// ---- Reference implementation of IA §4.3.1 (per-metric status) ---------------------
function metricState(group, metric, now) {
  const fresh = isObservationFresh(group, now);
  const mark =
    fresh && group.observation.metrics
      ? (group.observation.metrics.find((m) => m.metric_id === metric.metric_id) || {}).status
      : undefined;

  let base;
  if (metric.reading_status === 'ok') {
    const age = now - Date.parse(metric.collected_at);
    base = age <= effectiveFreshnessMs(metric.freshness_hours, group.collection_cadence) ? 'working' : 'stale';
  } else if (metric.reading_status === 'failed') {
    base = 'failed';
  } else if (metric.reading_status === 'unavailable') {
    base = 'unavailable';
  } else {
    base = 'unknown';
  }
  if (mark === 'needs_access' && base !== 'working') return 'needs_access';
  return base;
}

// ---- Reference implementation of IA §4.3.2 (group status, first match wins) --------
function deriveGroup(group, now) {
  const lifecycle = group.lifecycle_intent || 'active';
  if (lifecycle === 'retired') return { status: 'retired', label: 'Retired' };
  if (lifecycle === 'paused') return { status: 'paused', label: 'Paused' };

  const states = group.metrics.map((m) => metricState(group, m, now));
  const N = states.length;
  const M = states.filter((s) => s === 'working').length;
  const fresh = isObservationFresh(group, now);
  const obsStatus = fresh ? group.observation.status : null;

  if (M === 0 && (obsStatus === 'needs_access' || obsStatus === 'partial'))
    return { status: 'needs_access', label: 'Needs access' };
  if (M === 0 && (obsStatus === 'failed' || states.includes('failed')))
    return { status: 'failing', label: 'Failing' };
  if (!group.metrics.some((m) => m.reading_status === 'ok'))
    return { status: 'awaiting_setup', label: 'Setting up' };
  if (M === 0) return { status: 'stale', label: 'Stale' };
  if (M === N) return { status: 'active', label: `Tracking ${N} of ${N} metrics` };
  return { status: 'partial', label: `Tracking ${M} of ${N} metrics` };
}

// ---- Tiny assertion harness ---------------------------------------------------------
let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}: expected ${e}, got ${a}`);
}

const { cases } = fixture;
const caseNames = Object.keys(cases);
console.log(`B04 contract test — ${caseNames.length} fixture reports (now = ${fixture.now})`);

// ---- 1. Cadence-derived budgets (Decision 3) ---------------------------------------
console.log('\n[1] cadence-derived budgets');
check('daily: observation TTL 30 h, effective freshness 36 h', () => {
  eq(observationTtlMs('daily') / HOUR, 30, 'daily observation TTL');
  eq(effectiveFreshnessMs(36, 'daily') / HOUR, 36, 'daily effective freshness');
  eq(effectiveFreshnessMs(undefined, 'daily') / HOUR, 36, 'default freshness_hours is 36');
});
check('weekly: observation TTL 174 h, effective freshness 180 h (~8 days stale)', () => {
  eq(observationTtlMs('weekly') / HOUR, 174, 'weekly observation TTL');
  eq(effectiveFreshnessMs(36, 'weekly') / HOUR, 180, 'weekly effective freshness');
});
check('weekly group in `full` is working at 104.5 h old (would be stale under daily)', () => {
  const g = cases.full.groups.find((x) => x.group_id === 'grp_newsletter');
  assert(g, 'weekly group present');
  for (const m of g.metrics) eq(metricState(g, m, NOW), 'working', `${m.label} state`);
});
check('weekly metric 224.5 h old is stale (failed_stale case)', () => {
  const g = cases.failed_stale.groups.find((x) => x.group_id === 'grp_newsletter_weekly');
  const m = g.metrics[0];
  eq(metricState(g, m, NOW), 'stale', 'weekly open rate state');
  eq(effectiveFreshnessMs(36, 'weekly') / HOUR, 180, 'budget (224.5 > 180)');
});

// ---- 2. Derived group status and label equal the stored fixture values ------------
console.log('\n[2] derived status precedence and labels');
for (const name of caseNames) {
  const report = cases[name];
  for (const g of [...report.groups, ...report.pending_groups]) {
    check(`${name}/${g.group_id}: derived ${deriveGroup(g, NOW).status} / "${deriveGroup(g, NOW).label}" matches fixture`, () => {
      const d = deriveGroup(g, NOW);
      eq(g.display_status, d.status, 'display_status');
      eq(g.status_label, d.label, 'status_label');
      const working = g.metrics.filter((m) => metricState(g, m, NOW) === 'working').length;
      eq(g.working_metrics, working, 'working_metrics');
      eq(g.total_metrics, g.metrics.length, 'total_metrics');
    });
  }
}

// ---- 3. Decision 1 invariants: partial success is never "Needs access" ------------
console.log('\n[3] partial success invariants');
for (const name of caseNames) {
  const report = cases[name];
  for (const g of report.groups) {
    check(`${name}/${g.group_id}: groups[] entry is a working group or a failing/stale group, never Needs access / Setting up`, () => {
      const working = g.metrics.filter((m) => metricState(g, m, NOW) === 'working').length;
      assert(g.display_status !== 'needs_access', 'not needs_access');
      assert(g.display_status !== 'awaiting_setup', 'not awaiting_setup');
      if (working === 0) {
        assert(g.display_status === 'failing' || g.display_status === 'stale', 'zero-working group renders only when failing or stale');
      }
      if (working >= 1 && working < g.metrics.length) {
        assert(g.display_status === 'partial', 'partial when 1 <= M < N');
        assert(/^Tracking \d+ of \d+ metrics$/.test(g.status_label), `label format: ${g.status_label}`);
      }
      if (working >= 1 && working === g.metrics.length) {
        assert(g.display_status === 'active', 'active when M = N');
        eq(g.status_label, `Tracking ${g.metrics.length} of ${g.metrics.length} metrics`, 'label format');
      }
    });
  }
}
check('partial fixture is exactly "Tracking 2 of 3 metrics" with per-metric attention', () => {
  const g = cases.partial.groups[0];
  eq(g.display_status, 'partial', 'status');
  eq(g.status_label, 'Tracking 2 of 3 metrics', 'label');
  const blocked = g.metrics.filter((m) => metricState(g, m, NOW) !== 'working');
  eq(blocked.map((m) => m.label), ['Open rate'], 'blocked metric');
  eq(blocked[0].display_value, 'Needs access', 'blocked metric shows its own status word');
  assert(typeof g.needs_attention === 'string' && /1 of 3 metrics need/.test(g.needs_attention), 'attention line');
});
check('full fixture groups are "Tracking 3 of 3 metrics"', () => {
  for (const g of cases.full.groups) eq(g.status_label, 'Tracking 3 of 3 metrics', `${g.title} label`);
});
check('needs_access fixture is 0 of 3 working -> bare "Needs access"', () => {
  const g = cases.needs_access.pending_groups[0];
  eq(g.display_status, 'needs_access', 'status');
  eq(g.status_label, 'Needs access', 'label');
  const working = g.metrics.filter((m) => metricState(g, m, NOW) === 'working').length;
  eq(working, 0, 'zero working metrics');
});
check('setting_up fixture has no verified reading -> "Setting up"', () => {
  const g = cases.setting_up.pending_groups[0];
  eq(g.display_status, 'awaiting_setup', 'status');
  eq(g.status_label, 'Setting up', 'label');
});
check('failed group is Failing and stale group is Stale (separate conditions)', () => {
  const failing = cases.failed_stale.groups.find((g) => g.group_id === 'grp_search');
  const stale = cases.failed_stale.groups.find((g) => g.group_id === 'grp_newsletter_weekly');
  eq(failing.display_status, 'failing', 'search group');
  eq(stale.display_status, 'stale', 'newsletter weekly group');
});

// ---- 4. Report placement (MR §5.1) -------------------------------------------------
console.log('\n[4] report placement');
for (const name of caseNames) {
  const report = cases[name];
  check(`${name}: pending area holds only 0-working groups with no values`, () => {
    for (const g of report.pending_groups) {
      for (const m of g.metrics) {
        eq(metricState(g, m, NOW) === 'working', false, `${m.label} must not be working in pending_groups`);
        eq(m.value, null, `${m.label} value must be null in pending_groups`);
      }
    }
  });
  check(`${name}: every working group renders in groups[], never in pending_groups`, () => {
    const pendingIds = new Set(report.pending_groups.map((g) => g.group_id));
    for (const g of report.groups) {
      const working = g.metrics.filter((m) => metricState(g, m, NOW) === 'working').length;
      if (working >= 1) assert(!pendingIds.has(g.group_id), `${g.group_id} working but in pending`);
    }
  });
  check(`${name}: no group with a working value appears under "Not tracked yet"`, () => {
    eq(report.pending_section_title, 'Not in this report yet', 'pending section title');
    const raw = JSON.stringify(report);
    assert(!raw.includes('Not tracked yet'), 'deprecated heading string must not appear');
  });
}
check('partial group renders in More detail (groups[]) and not in pending_groups', () => {
  const ids = cases.partial.groups.map((g) => g.group_id);
  assert(ids.includes('grp_newsletter'), 'partial group in groups[]');
  eq(cases.partial.pending_groups.length, 0, 'pending_groups empty');
});
check('working metric keeps its real value in a partial group', () => {
  const g = cases.partial.groups[0];
  const subs = g.metrics.find((m) => m.metric_id === 'met_nl_subscribers');
  eq(subs.display_value, '8', 'working value rendered normally');
  eq(metricState(g, subs, NOW), 'working', 'state');
});

// ---- 5. No null-as-zero and no fabricated value -------------------------------------
console.log('\n[5] missing never renders as zero');
check('every fixture report: value null <=> not ok; display_value is never "0" for a null', () => {
  for (const name of caseNames) {
    const report = cases[name];
    for (const g of [...report.groups, ...report.pending_groups]) {
      for (const m of g.metrics) {
        if (m.value === null) {
          assert(m.display_value !== '0' && m.display_value !== '', `${name}/${m.label}: null display`);
          assert(!/^\d/.test(m.display_value), `${name}/${m.label}: null must not display a number (${m.display_value})`);
          assert(m.status !== 'ok', `${name}/${m.label}: status ok with null value`);
        } else {
          assert(Number.isFinite(m.value), `${name}/${m.label}: numeric value`);
          assert(m.reading_status === 'ok', `${name}/${m.label}: non-null value requires reading_status ok`);
        }
      }
    }
    for (const card of report.glance) {
      assert(Number.isFinite(card.value), `${name}/glance ${card.label}: numeric glance value`);
      assert(card.display_value !== '', 'glance display_value present');
    }
  }
});
check('a genuine zero renders as "0" with status ok (New subscribers)', () => {
  const m = cases.full.groups[1].metrics.find((x) => x.metric_id === 'met_nl_new_subscribers');
  eq(m.value, 0, 'value');
  eq(m.display_value, '0', 'display');
  eq(m.reading_status, 'ok', 'status');
  eq(metricState(cases.full.groups[1], m, NOW), 'working', 'counts as working');
});

// ---- 6. M-4: one failed/stale rendering rule ---------------------------------------
console.log('\n[6] failed and stale rendering rule');
check('failed metric: "Couldn\'t collect", reason, last good secondary line, no fake drop', () => {
  const g = cases.failed_stale.groups.find((x) => x.group_id === 'grp_search');
  const m = g.metrics.find((x) => x.metric_id === 'met_search_impressions_7d');
  eq(m.display_value, "Couldn't collect", 'value cell');
  assert(typeof m.reason === 'string' && m.reason.length > 0, 'reason line present');
  eq(m.last_good, { value: 81, display_value: '81', as_of: '2026-12-27' }, 'last good secondary line');
  eq(m.stale, false, 'failed is not also stale');
  assert(m.value === null, 'no fabricated value');
});
check('attention item for a failed metric describes the failure, not a fabricated drop', () => {
  const report = cases.failed_stale;
  const item = report.attention.find((a) => a.metric_id === 'met_search_impressions_7d');
  eq(item.title, "Impressions couldn't be collected", 'title');
  assert(!/fell to 0|->\s*0|→\s*0/.test(item.title + ' ' + item.detail), 'no fabricated 81 -> 0');
});
check('stale metric shows value with dated stale label and next reading, not a retry', () => {
  const g = cases.failed_stale.groups.find((x) => x.group_id === 'grp_newsletter_weekly');
  const m = g.metrics[0];
  eq(m.display_value, '42.1%', 'value shown');
  assert(/^Stale · as of \w+ \d+$/.test(m.period_label), `dated stale label: ${m.period_label}`);
  eq(m.next_reading, '06:30', 'next reading line');
  eq(m.stale, true, 'derived stale flag matches fixture');
});

// ---- 7. M-3 / M-10: labels ----------------------------------------------------------
console.log('\n[7] comparison and snapshot labels');
check('trailing 28-day comparison label is "vs prior 28 days" (never "vs yesterday")', () => {
  const card = cases.full.glance.find((c) => c.metric_id === 'met_blog_users_28d');
  eq(card.comparison.label, 'vs prior 28 days', 'label');
  eq(card.comparison.period, { start: '2026-11-03', end: '2026-11-30' }, 'prior 28-day window');
});
check('day-window comparison label is "vs yesterday"', () => {
  const m = cases.full.groups[0].metrics.find((x) => x.metric_id === 'met_blog_sessions');
  eq(m.comparison.label, 'vs yesterday', 'label');
});
check('snapshot labels are dated ("as of <date>"), never "as of now" in a report', () => {
  for (const name of caseNames) {
    const report = cases[name];
    for (const g of [...report.groups, ...report.pending_groups]) {
      for (const m of g.metrics) {
        if (m.window_kind === 'snapshot' && m.reading_status === 'ok') {
          assert(/as of (?!now)/.test(m.period_label), `${name}/${m.label}: ${m.period_label}`);
          assert(m.period_label !== 'as of now', `${name}/${m.label}: as of now not allowed`);
        }
      }
    }
  }
});

// ---- 8. M-7: narrative sections collapse ---------------------------------------------
console.log('\n[8] narrative sections');
check('narrative sections collapse by default; a one-item section renders inline', () => {
  const sections = cases.full.sections;
  eq(sections.map((s) => s.kind), ['project_progress', 'completed_work', 'operational_updates'], 'kinds in order');
  for (const s of sections) {
    assert(s.items.length >= 1, `${s.title}: no empty section rendered`);
    eq(s.collapsed, s.items.length > 1, `${s.title}: collapsed iff more than one item`);
  }
});
check('unknown section kinds are the only ones allowed to be skipped; fixture kinds are known', () => {
  const known = new Set(['project_progress', 'completed_work', 'operational_updates']);
  for (const name of caseNames) for (const s of cases[name].sections) assert(known.has(s.kind), `${name}/${s.kind}`);
});

// ---- 9. Decision 2: no best_post metric in any fixture ------------------------------
console.log('\n[9] best_post removed');
check('no metric or metric_id mentions best_post in any fixture', () => {
  for (const name of caseNames) {
    const raw = JSON.stringify(cases[name]).toLowerCase();
    assert(!raw.includes('best_post') && !raw.includes('best post'), `${name}: best_post present`);
  }
});

// ---- summary -------------------------------------------------------------------------
console.log(`\n${passed} assertions passed, ${failures.length} failed.`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('PASS — status precedence, report placement and null-as-zero contract hold across all fixture reports.');
