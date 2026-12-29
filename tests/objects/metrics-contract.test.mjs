// B04 contract fixtures + shared metric vocabulary (sprint 11, card I01).
//
// The fixture set and the dependency-free status test are copied verbatim from
// `design/contract/` in the sprint project; this wrapper runs them through the
// existing `npm run test:objects` runner and checks that the new shared
// vocabulary module (worker/objects/metrics-vocab.ts) agrees with the fixture
// contract on budgets, status words and object kinds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { KINDS } from '../../worker/objects/types.ts';
import {
  MEASUREMENT_STATUSES,
  METRIC_WINDOW_KINDS,
  METRIC_UNITS,
  COLLECTION_CADENCES,
  GROUP_LIFECYCLE_INTENTS,
  OBSERVATION_STATUSES,
  METRIC_STATES,
  GROUP_DISPLAY_STATUSES,
  REPORT_NARRATIVE_SECTION_KINDS,
  cadenceIntervalHours,
  observationTtlHours,
  effectiveFreshnessHours,
  isObservationFresh,
  isMetricStale,
  groupStatusLabel,
} from '../../worker/objects/metrics-vocab.ts';

const here = dirname(fileURLToPath(import.meta.url));
const contractFile = join(here, 'fixtures', 'metrics', 'status-precedence.test.mjs');
const fixtureFile = join(here, 'fixtures', 'metrics', 'daily-report-v1.json');

test('B04 contract fixtures run under the object test runner and pass all assertions', () => {
  const output = execFileSync(process.execPath, [contractFile], { encoding: 'utf8' });
  assert.match(output, /49 assertions passed, 0 failed\./);
  assert.match(output, /PASS — status precedence, report placement and null-as-zero contract/);
});

test('shared vocabulary defines the stored, derived and report status words once', () => {
  assert.deepEqual([...MEASUREMENT_STATUSES], ['ok', 'unknown', 'unavailable', 'failed']);
  assert.deepEqual([...METRIC_WINDOW_KINDS], ['snapshot', 'day', 'trailing_days', 'month_to_date']);
  assert.deepEqual([...METRIC_UNITS],
    ['count', 'currency', 'percent', 'rating', 'duration', 'position', 'number']);
  assert.deepEqual([...COLLECTION_CADENCES], ['daily', 'weekly']);
  assert.deepEqual([...GROUP_LIFECYCLE_INTENTS], ['setup', 'active', 'paused', 'retired']);
  assert.deepEqual([...OBSERVATION_STATUSES], ['ok', 'needs_access', 'failed', 'partial']);
  assert.deepEqual([...METRIC_STATES],
    ['needs_access', 'failed', 'unavailable', 'stale', 'unknown', 'working']);
  assert.deepEqual([...GROUP_DISPLAY_STATUSES],
    ['retired', 'paused', 'needs_access', 'failing', 'awaiting_setup', 'stale', 'active', 'partial']);
  assert.deepEqual([...REPORT_NARRATIVE_SECTION_KINDS],
    ['project_progress', 'completed_work', 'operational_updates']);
  assert.equal(KINDS.metricGroup, 'orbit.metric_group');
  assert.equal(KINDS.metric, 'orbit.metric');
  assert.equal(KINDS.metricRequest, 'orbit.metric_request');
  assert.equal(KINDS.dailyReport, 'orbit.daily_report');
});

test('cadence budgets match Decision 3: 30/36 h daily, 174/180 h weekly', () => {
  assert.equal(cadenceIntervalHours('daily'), 24);
  assert.equal(cadenceIntervalHours('weekly'), 168);
  assert.equal(observationTtlHours('daily'), 30);
  assert.equal(observationTtlHours('weekly'), 174);
  assert.equal(effectiveFreshnessHours(36, 'daily'), 36);
  assert.equal(effectiveFreshnessHours(undefined, 'daily'), 36);
  assert.equal(effectiveFreshnessHours(36, 'weekly'), 180);
  // A larger declared freshness wins; the cadence floor still applies.
  assert.equal(effectiveFreshnessHours(48, 'daily'), 48);
  assert.equal(effectiveFreshnessHours(10, 'weekly'), 180);
});

test('freshness helpers agree with the fixture: weekly 104.5 h is fresh, 224.5 h is stale', () => {
  const now = '2026-12-28T15:00:00Z';
  const at = (hoursAgo) => new Date(Date.parse(now) - hoursAgo * 3600 * 1000).toISOString();
  const weeklyGroup = { collection_cadence: 'weekly' };
  assert.equal(isObservationFresh(at(104.5), weeklyGroup.collection_cadence, now), true);
  assert.equal(isObservationFresh(at(174), weeklyGroup.collection_cadence, now), true);
  assert.equal(isObservationFresh(at(174.5), weeklyGroup.collection_cadence, now), false);
  assert.equal(isObservationFresh(at(30), 'daily', now), true);
  assert.equal(isObservationFresh(at(30.5), 'daily', now), false);
  assert.equal(isMetricStale(at(104.5), 36, 'weekly', now), false);
  assert.equal(isMetricStale(at(224.5), 36, 'weekly', now), true);
  assert.equal(isMetricStale(at(36), 36, 'daily', now), false);
  assert.equal(isMetricStale(at(36.5), 36, 'daily', now), true);
});

test('group status labels follow Decision 1 and never expose the bare word Active', () => {
  assert.equal(groupStatusLabel('active', 3, 3), 'Tracking 3 of 3 metrics');
  assert.equal(groupStatusLabel('partial', 2, 3), 'Tracking 2 of 3 metrics');
  assert.equal(groupStatusLabel('needs_access', 0, 3), 'Needs access');
  assert.equal(groupStatusLabel('awaiting_setup', 0, 2), 'Setting up');
  assert.equal(groupStatusLabel('failing', 0, 3), 'Failing');
  assert.equal(groupStatusLabel('stale', 0, 2), 'Stale');
  assert.equal(groupStatusLabel('paused', 2, 3), 'Paused');
  assert.equal(groupStatusLabel('retired', 2, 3), 'Retired');
  for (const status of GROUP_DISPLAY_STATUSES) {
    const label = groupStatusLabel(status, 2, 3);
    assert.ok(label.length > 0, `label for ${status}`);
    assert.notEqual(label, 'Active', 'bare Active is not a user-facing label');
  }
});
