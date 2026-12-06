// DS-1 dataset classification, eligibility, grouping and split planning.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classify, computeGroupId, planSplits, assertGroupWhole, assertHoldoutImmutable,
  isHumanPreferenceEligible, ORIGINS, LABEL_KINDS, SPLITS,
} from '../../worker/objects/dataset.ts';

const FULL = { provenanceCompleteness: 'full' };

test('origin, label kind, eligibility and split are separate fields', () => {
  assert.deepEqual([...ORIGINS], [
    'organic', 'experimental', 'historical-import', 'onboarding-demo',
    'synthetic-fixture', 'planted-degradation', 'duplicate-retry',
  ]);
  assert.deepEqual([...LABEL_KINDS], [
    'explicit-human-evaluation', 'model-judge', 'behavioral-observation', 'synthetic', 'unknown',
  ]);
  assert.deepEqual([...SPLITS], ['train', 'validation', 'test', 'holdout', 'unassigned']);
  const result = classify({
    origin: 'experimental', label_kind: 'explicit-human-evaluation', split: 'validation',
  }, FULL);
  assert.equal(result.origin, 'experimental');
  assert.equal(result.label_kind, 'explicit-human-evaluation');
  assert.equal(result.eligibility, 'eligible');
  assert.equal(result.split, 'validation');
});

test('synthetic, degraded, demo and duplicate-retry origins are structurally ineligible', () => {
  const cases = [
    ['synthetic-fixture', 'synthetic'],
    ['planted-degradation', 'degradation'],
    ['onboarding-demo', 'demo'],
    ['duplicate-retry', 'duplicate'],
  ];
  for (const [origin, reason] of cases) {
    const result = classify({ origin, label_kind: 'explicit-human-evaluation' }, FULL);
    assert.equal(result.eligibility, 'ineligible', origin);
    assert.ok(result.eligibility_reasons.includes(reason), `${origin} should name ${reason}`);
    assert.equal(isHumanPreferenceEligible(result), false, `${origin} must not be selectable`);
  }
});

test('held-out is its own state and is never eligible for ordinary selection', () => {
  const result = classify({
    origin: 'organic', label_kind: 'explicit-human-evaluation', split: 'holdout',
  }, FULL);
  assert.equal(result.eligibility, 'held-out');
  assert.ok(result.eligibility_reasons.includes('held_out'));
  assert.equal(isHumanPreferenceEligible(result), false);
});

test('an unlabeled or model-judged output is not human-preference eligible', () => {
  const unlabeled = classify({ origin: 'organic', label_kind: 'unknown' }, FULL);
  assert.equal(unlabeled.eligibility, 'ineligible');
  assert.ok(unlabeled.eligibility_reasons.includes('no_human_label'));
  const model = classify({ origin: 'organic', label_kind: 'model-judge' }, FULL);
  assert.equal(model.eligibility, 'ineligible');
  assert.ok(model.eligibility_reasons.includes('no_human_label'));
  const behavior = classify({ origin: 'organic', label_kind: 'behavioral-observation' }, FULL);
  assert.equal(behavior.eligibility, 'ineligible');
});

test('missing provenance is ineligible and an absent origin is unknown, never organic', () => {
  const partial = classify({ origin: 'organic', label_kind: 'explicit-human-evaluation' }, { provenanceCompleteness: 'partial' });
  assert.equal(partial.eligibility, 'ineligible');
  assert.ok(partial.eligibility_reasons.includes('missing_provenance'));
  const absent = classify({ label_kind: 'explicit-human-evaluation' }, FULL);
  assert.equal(absent.origin, 'unknown');
  assert.equal(absent.eligibility, 'ineligible');
  assert.ok(absent.eligibility_reasons.includes('missing_provenance'));
});

test('a real organic output judged by a human with full provenance is eligible', () => {
  const result = classify({
    origin: 'organic', label_kind: 'explicit-human-evaluation', split: 'unassigned',
  }, FULL);
  assert.equal(result.eligibility, 'eligible');
  assert.deepEqual(result.eligibility_reasons, []);
  assert.equal(isHumanPreferenceEligible(result), true);
});

test('group id is deterministic and every variant of one replay input shares it', async () => {
  const context = `sha256:${'c'.repeat(64)}`;
  const base = { originObjectId: 'obj_1', originRevisionId: 'rev_1', localContextHash: context };
  const again = await computeGroupId(base);
  const first = await computeGroupId(base);
  assert.equal(first, again);
  assert.match(first, /^grp_[0-9a-f]{32}$/);
  // A retry of the same input keeps the same group.
  assert.equal(await computeGroupId({ ...base }), first);
  // A different source revision is a different replay input.
  assert.notEqual(await computeGroupId({ ...base, originRevisionId: 'rev_2' }), first);
  // No source object still groups by the declared replay input; no id at all stays null.
  assert.equal(await computeGroupId({ replayInputId: 'replay-7' }), await computeGroupId({ replayInputId: 'replay-7' }));
  assert.equal(await computeGroupId({}), null);
});

test('explicit splits are assigned by group, so variants cannot straddle partitions', () => {
  const plan = planSplits({
    items: [
      { item_id: 'a', group_id: 'g1' },
      { item_id: 'b', group_id: 'g1' },
      { item_id: 'c', group_id: 'g2' },
    ],
    strategy: 'explicit',
    assignments: { g1: 'train', g2: 'test' },
  });
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.assignments.map((a) => [a.item_id, a.split]), [
    ['a', 'train'], ['b', 'train'], ['c', 'test'],
  ]);
  assert.equal(assertGroupWhole(plan.assignments).ok, true);
  assert.equal(assertGroupWhole([
    { group_id: 'g1', split: 'train' }, { group_id: 'g1', split: 'test' },
  ]).error, 'group_split_straddle');
});

test('explicit splits require every group and reject unknown groups or splits', () => {
  const items = [{ item_id: 'a', group_id: 'g1' }, { item_id: 'b', group_id: 'g2' }];
  assert.equal(planSplits({ items, strategy: 'explicit', assignments: { g1: 'train' } }).error, 'missing_group_split');
  assert.equal(planSplits({ items, strategy: 'explicit', assignments: { g1: 'train', g2: 'nope' } }).error, 'unknown_split');
  assert.equal(planSplits({ items, strategy: 'explicit', assignments: { g1: 'train', g2: 'test', g9: 'train' } }).error, 'unknown_group');
});

test('percentage splits are refused on small datasets and allowed only above the thresholds', () => {
  const small = planSplits({
    items: Array.from({ length: 99 }, (_, i) => ({ item_id: `i${i}`, group_id: `g${i % 10}` })),
    strategy: 'percentage',
  });
  assert.equal(small.error, 'small_dataset_percentage_split');
  assert.equal(small.items, 99);
  assert.equal(small.groups, 10);

  const large = planSplits({
    items: Array.from({ length: 120 }, (_, i) => ({
      item_id: `i${i}`, group_id: `g${Math.floor(i / 4)}`, generated_at: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
    })),
    strategy: 'percentage',
    ratios: { train: 0.7, validation: 0.15, test: 0.15 },
  });
  assert.equal(large.error, undefined);
  assert.equal(assertGroupWhole(large.assignments).ok, true);
  assert.deepEqual([...new Set(large.assignments.map((a) => a.split))].sort(), ['test', 'train', 'validation']);
});

test('chronological splits use generated_at and never split a group', () => {
  const plan = planSplits({
    items: [
      { item_id: 'old', group_id: 'g_old', generated_at: '2026-01-01T00:00:00Z' },
      { item_id: 'old2', group_id: 'g_old', generated_at: '2026-01-02T00:00:00Z' },
      { item_id: 'new', group_id: 'g_new', generated_at: '2026-03-01T00:00:00Z' },
    ],
    strategy: 'chronological',
    cuts: [{ before: '2026-02-01T00:00:00Z', split: 'train' }],
    default_split: 'test',
  });
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.assignments.map((a) => [a.item_id, a.split]), [
    ['old', 'train'], ['old2', 'train'], ['new', 'test'],
  ]);
});

test('holdout membership is immutable once written', () => {
  const previous = [
    { item_id: 'a', group_id: 'g1', split: 'holdout' },
    { item_id: 'b', group_id: 'g2', split: 'train' },
  ];
  assert.equal(assertHoldoutImmutable(previous, [
    { item_id: 'a', group_id: 'g1', split: 'holdout' },
    { item_id: 'b', group_id: 'g2', split: 'train' },
  ]).ok, true);
  assert.equal(assertHoldoutImmutable(previous, [
    { item_id: 'a', group_id: 'g1', split: 'train' },
    { item_id: 'b', group_id: 'g2', split: 'train' },
  ]).error, 'holdout_immutable');
});
