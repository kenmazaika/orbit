// EV-1 data model: evaluation items/labels on the object model, blind projection,
// group-wise splits, and the structural exclusion at the heart of the brief:
// a synthetic or held-out example can never be selected as ordinary workflow
// feedback context.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision,
} from '../../worker/objects/service.ts';
import {
  createEvaluationBatch, submitEvaluationItem, submitEvaluationPair, submitEvaluationLabel,
  selectWorkflowFeedbackContext, listPendingEvaluation, applyEvaluationSplits, exportEvaluation,
  evaluationEnabled, setEvaluationEnabled,
} from '../../worker/objects/evaluation.ts';

const user = userPrincipal();
const HASH = `sha256:${'a'.repeat(64)}`;

function provenance(executionId = 'wfexec_1234abcd') {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_document-review',
    installation_id: `wfinst_${'b'.repeat(32)}`,
    execution_id: executionId,
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'deepseek/deepseek-v4-flash', provider: 'deepseek' },
    generated_at: '2026-12-05T18:22:04.118Z',
    source_refs: [],
    dataset_classification: { origin: 'organic', label_kind: 'unknown' },
  };
}

async function realRevision(db, externalId) {
  const artifact = await createObject(db, user, { kind: 'orbit.artifact', title: externalId, externalId });
  const revision = await createRevision(db, user, artifact.id, {
    content: `# ${externalId}`, source: 'workflow', provenance: provenance(), requireProvenance: true,
  });
  return { artifact, revision: revision.revision };
}

async function fixture() {
  const db = makeDb();
  await ensureWorkspace(db);
  const real = await realRevision(db, 'real');
  const hold = await realRevision(db, 'hold');
  const batch = await createEvaluationBatch(db, user, {
    clientBatchId: 'batch-1', experimentId: 'exp_rsi_v2', name: 'Strategist v2 replay', origin: 'experimental',
  });
  assert.equal(batch.error, undefined);

  const realItem = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'real/001', outputRevisionId: real.revision.id, groupId: 'grp_real', variantId: 'candidate',
  });
  const syntheticItem = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'fixture/001', outputText: 'A fabricated candidate', groupId: 'grp_synth',
    datasetClassification: { origin: 'synthetic-fixture', label_kind: 'unknown' }, variantId: 'candidate',
  });
  const holdItem = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'hold/001', outputRevisionId: hold.revision.id, groupId: 'grp_hold', variantId: 'candidate',
  });
  const unlabeledItem = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'unlabeled/001', outputRevisionId: real.revision.id, groupId: 'grp_real', variantId: 'baseline',
  });
  const skipItem = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'skip/001', outputRevisionId: real.revision.id, groupId: 'grp_more', variantId: 'candidate',
  });
  const negativeItem = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'negative/001', outputRevisionId: real.revision.id, groupId: 'grp_more', variantId: 'candidate',
  });
  for (const [item, label] of [
    [realItem, 'useful'], [syntheticItem, 'useful'], [holdItem, 'useful'],
    [skipItem, 'skipped'], [negativeItem, 'not_useful'],
  ]) {
    assert.equal(item.error, undefined, item.error);
    const labeled = await submitEvaluationLabel(db, user, { kind: 'item', id: item.item.id }, { label });
    assert.equal(labeled.error, undefined, labeled.error);
  }
  return {
    db, batch: batch.batch, real, hold,
    items: { real: realItem.item, synthetic: syntheticItem.item, hold: holdItem.item,
      unlabeled: unlabeledItem.item, skip: skipItem.item, negative: negativeItem.item },
  };
}

test('evaluation batches and items are idempotent by client ids (resume without duplicates)', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const real = await realRevision(db, 'resume');
  const first = await createEvaluationBatch(db, user, { clientBatchId: 'resume-batch' });
  const again = await createEvaluationBatch(db, user, { clientBatchId: 'resume-batch' });
  assert.equal(again.duplicate, true);
  assert.equal(again.batch.id, first.batch.id);

  const a = await submitEvaluationItem(db, user, first.batch.id, {
    clientItemId: 'same', outputRevisionId: real.revision.id, groupId: 'grp_1',
  });
  const b = await submitEvaluationItem(db, user, first.batch.id, {
    clientItemId: 'same', outputRevisionId: real.revision.id, groupId: 'grp_1',
  });
  assert.equal(b.duplicate, true);
  assert.equal(b.item.id, a.item.id);
  const count = db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.evaluation_item' AND json_extract(data_json, '$.client_item_id') = 'same'",
  ).get();
  assert.equal(count.n, 1);
});

test('text fixtures must declare a synthetic or degraded origin', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const batch = await createEvaluationBatch(db, user, { clientBatchId: 'fixture-batch' });
  const refused = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'f1', outputText: 'invented output', groupId: 'grp_1',
    datasetClassification: { origin: 'organic' },
  });
  assert.equal(refused.error, 'fixture_origin_required');
  const accepted = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'f2', outputText: 'invented output', groupId: 'grp_1',
    datasetClassification: { origin: 'synthetic-fixture' },
  });
  assert.equal(accepted.error, undefined);
  assert.equal(accepted.item.dataset_classification.origin, 'synthetic-fixture');
});

test('applyEvaluationSplits refuses percentage splits on a small batch', async () => {
  const { db, batch } = await fixture();
  const result = await applyEvaluationSplits(db, user, batch.id, { strategy: 'percentage' });
  assert.equal(result.error, 'small_dataset_percentage_split');
});

test('synthetic and held-out examples cannot be selected as ordinary workflow feedback context', async () => {
  const { db, batch, items } = await fixture();
  const applied = await applyEvaluationSplits(db, user, batch.id, {
    strategy: 'explicit',
    assignments: { grp_real: 'train', grp_synth: 'train', grp_hold: 'holdout', grp_more: 'train' },
  });
  assert.equal(applied.error, undefined, applied.error);

  const selected = await selectWorkflowFeedbackContext(db, user);
  const ids = selected.examples.map((example) => example.item_id).sort();
  const expected = [items.real.id, items.negative.id].sort();
  assert.deepEqual(ids, expected, 'only real, human-labeled, eligible items are selectable');
  assert.ok(!ids.includes(items.synthetic.id), 'synthetic fixture must never be workflow feedback context');
  assert.ok(!ids.includes(items.hold.id), 'held-out example must never be workflow feedback context');
  assert.ok(!ids.includes(items.unlabeled.id), 'unlabeled item is not human-preference evidence');
  assert.ok(!ids.includes(items.skip.id), 'a skipped judgment is not evidence');

  // The synthetic item still exists and was labeled; the exclusion is structural,
  // not a missing-label accident.
  const synthetic = db.raw.prepare(
    "SELECT data_json FROM obj_objects WHERE id = ?",
  ).get(items.synthetic.id);
  const syntheticData = JSON.parse(synthetic.data_json);
  assert.equal(syntheticData.labeled, true);
  assert.equal(syntheticData.dataset_classification.eligibility, 'ineligible');
});

test('holdout cannot be moved, and ordinary pending queues never present it', async () => {
  const { db, batch, items } = await fixture();
  const assignments = { grp_real: 'train', grp_synth: 'train', grp_hold: 'holdout', grp_more: 'train' };
  await applyEvaluationSplits(db, user, batch.id, { strategy: 'explicit', assignments });
  const moved = await applyEvaluationSplits(db, user, batch.id, {
    strategy: 'explicit',
    assignments: { ...assignments, grp_hold: 'train' },
  });
  assert.equal(moved.error, 'holdout_immutable');

  const pending = await listPendingEvaluation(db, user, { batchId: batch.id });
  assert.equal(pending.error, undefined);
  assert.ok(!pending.items.some((item) => item.item_id === items.hold.id), 'holdout is absent from ordinary queues');
  assert.ok(pending.items.some((item) => item.item_id === items.unlabeled.id), 'unlabeled work remains available');
});

test('paired presentation keeps a stable blind order across reloads', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const batch = await createEvaluationBatch(db, user, { clientBatchId: 'pair-batch' });
  const a = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'a', outputText: 'Candidate A', groupId: 'grp_pair', variantId: 'candidate',
    datasetClassification: { origin: 'synthetic-fixture' },
  });
  const b = await submitEvaluationItem(db, user, batch.batch.id, {
    clientItemId: 'b', outputText: 'Candidate B', groupId: 'grp_pair', variantId: 'baseline',
    datasetClassification: { origin: 'synthetic-fixture' },
  });
  const first = await submitEvaluationPair(db, user, batch.batch.id, {
    clientPairId: 'pair-1', itemAId: a.item.id, itemBId: b.item.id,
  });
  const again = await submitEvaluationPair(db, user, batch.batch.id, {
    clientPairId: 'pair-1', itemAId: a.item.id, itemBId: b.item.id,
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.pair.left_item_id, first.pair.left_item_id);
  assert.equal(again.pair.right_item_id, first.pair.right_item_id);
  assert.equal(again.pair.order_token, first.pair.order_token);

  const pending = await listPendingEvaluation(db, user, { batchId: batch.batch.id });
  const pair = pending.pairs[0];
  assert.ok(pair);
  assert.equal(pair.left.item_id, first.pair.left_item_id);
  const serialized = JSON.stringify(pair);
  for (const forbidden of ['variant_id', 'execution_id', 'item_a_id', 'item_b_id', 'order_seed', 'model', 'provenance']) {
    assert.equal(serialized.includes(`"${forbidden}"`), false, `blind projection leaks ${forbidden}`);
  }
});

test('export separates human labels, synthetic records and unknowns; holdout needs justification', async () => {
  const { db, batch, items } = await fixture();
  await applyEvaluationSplits(db, user, batch.id, {
    strategy: 'explicit',
    assignments: { grp_real: 'train', grp_synth: 'train', grp_hold: 'holdout', grp_more: 'train' },
  });

  const mixed = await exportEvaluation(db, user, { batchId: batch.id });
  assert.equal(mixed.error, 'split_required', 'export refuses to mix splits silently');

  const train = await exportEvaluation(db, user, { batchId: batch.id, split: 'train' });
  assert.equal(train.error, undefined);
  const trainIds = train.records.map((record) => record.item_id).sort();
  assert.deepEqual(trainIds, [items.real.id, items.skip.id, items.negative.id].sort());
  assert.ok(!trainIds.includes(items.synthetic.id), 'synthetic fixture excluded from a human-preference export');
  const realRecord = train.records.find((record) => record.item_id === items.real.id);
  assert.equal(realRecord.record_kind, 'explicit-human-evaluation');
  assert.equal(realRecord.label.kind, 'explicit-human-evaluation');
  assert.ok(Array.isArray(realRecord.unknowns));
  assert.equal(realRecord.provenance.schema, 'orbit.provenance/v1');
  const skipped = train.records.find((record) => record.item_id === items.skip.id);
  const negative = train.records.find((record) => record.item_id === items.negative.id);
  assert.equal(skipped.label.label, 'skipped');
  assert.equal(skipped.label.skipped, true);
  assert.equal(negative.label.label, 'not_useful');
  assert.notEqual(skipped.label.label, negative.label.label, 'skipped stays distinguishable from negative');

  const diagnostic = await exportEvaluation(db, user, {
    batchId: batch.id, split: 'train', dataset: 'diagnostic',
  });
  assert.ok(diagnostic.records.some((record) => record.item_id === items.synthetic.id), 'diagnostic export keeps fixtures');

  const refusedHoldout = await exportEvaluation(db, user, { batchId: batch.id, split: 'holdout' });
  assert.equal(refusedHoldout.error, 'holdout_justification_required');
  const holdout = await exportEvaluation(db, user, {
    batchId: batch.id, split: 'holdout', justification: 'Final pre-registered check',
  });
  assert.equal(holdout.error, undefined);
  assert.deepEqual(holdout.records.map((record) => record.item_id), [items.hold.id]);
  const audit = db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_events WHERE type = 'evaluation.export.holdout'",
  ).get();
  assert.equal(audit.n, 1, 'holdout export is audited');
});

test('evaluation labels are human-only and a second label on the same item is refused', async () => {
  const { db, batch, items } = await fixture();
  const agent = { kind: 'agent', id: 'runner', workspaceId: 'ws_ken', scopes: ['evaluation:ingest'] };
  const ingest = await submitEvaluationItem(db, agent, batch.id, {
    clientItemId: 'agent-item', outputText: 'fixture', groupId: 'grp_agent',
    datasetClassification: { origin: 'synthetic-fixture' },
  });
  assert.equal(ingest.error, undefined, 'ingest is allowed for an evaluation:ingest runner');
  const refused = await submitEvaluationLabel(db, agent, { kind: 'item', id: ingest.item.id }, { label: 'useful' });
  assert.equal(refused.error, 'human_only');
  const again = await submitEvaluationLabel(db, user, { kind: 'item', id: items.real.id }, { label: 'not_useful' });
  assert.equal(again.error, 'already_labeled');
});

test('the evaluation feature gate is off by default and is workspace-scoped', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  await ensureWorkspace(db, { id: 'ws_other', slug: 'other', name: 'Other' });
  assert.equal(await evaluationEnabled(db, 'ws_ken'), false);
  await setEvaluationEnabled(db, 'ws_ken', true);
  assert.equal(await evaluationEnabled(db, 'ws_ken'), true);
  assert.equal(await evaluationEnabled(db, 'ws_other'), false, 'enabling one workspace never enables another');
  assert.equal(await setEvaluationEnabled(db, 'ws_missing', true).then((r) => r.error), 'unknown_workspace');
});
