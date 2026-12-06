// Generate the sanitized example export record shipped with the EV-1 docs.
//
// This is not a test fixture (nothing imports it); it is a documentation artifact
// produced by the real export path so its shape cannot drift from the code. Every
// value here is fabricated: a fake workspace, fake output text, fake experiment id.
// Run: node scripts/evaluation-export-sample.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../tests/objects/d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createObject, createRevision } from '../worker/objects/service.ts';
import {
  setEvaluationEnabled, createEvaluationBatch, submitEvaluationItem, submitEvaluationPair,
  submitEvaluationLabel, applyEvaluationSplits, exportEvaluation,
} from '../worker/objects/evaluation.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'docs', 'objects', 'examples', 'evaluation-export.sample.jsonl');
const WS = 'ws_eval_sample';
const user = userPrincipal(WS);
const HASH = `sha256:${'a'.repeat(64)}`;

function provenance(variant) {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_curiosity-loop',
    installation_id: `wfinst_${'b'.repeat(32)}`,
    execution_id: `wfexec_${(variant === 'a' ? 'a' : 'b').repeat(12)}`,
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'example-model', provider: 'example' },
    generated_at: '2026-12-05T19:00:00.000Z',
    source_refs: [],
    dataset_classification: { origin: 'experimental', label_kind: 'unknown' },
  };
}

async function revision(db, name, variant) {
  const object = await createObject(db, user, { kind: 'orbit.artifact', title: name, externalId: name });
  const created = await createRevision(db, user, object.id, {
    content: `# ${name}\n\n${variant === 'a'
      ? 'Sample candidate output. It names the specific step to take next.'
      : 'Sample baseline output. It restates the situation without a next step.'}`,
    source: 'workflow', provenance: provenance(variant), requireProvenance: true,
  });
  if (!created.revision) throw new Error(`revision failed: ${JSON.stringify(created)}`);
  return created.revision;
}

const db = makeDb();
await ensureWorkspace(db, { id: WS, slug: 'eval-sample', name: 'Evaluation sample' });
await setEvaluationEnabled(db, WS, true);

const batch = await createEvaluationBatch(db, user, {
  clientBatchId: 'sample-rsi-v1', experimentId: 'exp_sample_v1', name: 'Sample replay',
  origin: 'experimental', splitStrategy: 'explicit', holdoutLocked: false, blind: true,
});
const batchId = batch.batch.id;

const revA = await revision(db, 'sample/candidate', 'a');
const revB = await revision(db, 'sample/baseline', 'b');
const itemA = await submitEvaluationItem(db, user, batchId, {
  clientItemId: 'sample/case-a', outputRevisionId: revA.id, groupId: 'g_sample', variantId: 'candidate',
});
const itemB = await submitEvaluationItem(db, user, batchId, {
  clientItemId: 'sample/case-b', outputRevisionId: revB.id, groupId: 'g_sample', variantId: 'baseline',
});
const pair = await submitEvaluationPair(db, user, batchId, {
  clientPairId: 'sample/pair-1', itemAId: itemA.item.id, itemBId: itemB.item.id, groupId: 'g_sample',
});

await applyEvaluationSplits(db, user, batchId, {
  strategy: 'explicit', assignments: { g_sample: 'train' },
});
await submitEvaluationLabel(db, user, { kind: 'item', id: itemA.item.id }, {
  label: 'useful', tags: ['fb.usefulness.useful'], comment: 'Names the next step.', idempotencyKey: 'sample-1',
});
await submitEvaluationLabel(db, user, { kind: 'pair', id: pair.pair.id }, {
  label: 'prefer_a', comment: 'A is more actionable.', idempotencyKey: 'sample-2',
});

const exported = await exportEvaluation(db, user, { batchId, split: 'train', dataset: 'human-preference' });
if (exported.error) throw new Error(exported.error);

mkdirSync(dirname(OUT), { recursive: true });
// Sanitize identity fields before shipping. The record shape is what matters; no
// real account id belongs in documentation.
const sanitized = exported.records.map((record) => ({
  ...record,
  label: record.label ? { ...record.label, labeled_by: 'human:example-account' } : record.label,
}));
const lines = sanitized.map((record) => JSON.stringify(record)).join('\n') + '\n';
writeFileSync(OUT, lines);
console.log(`wrote ${exported.records.length} sanitized record(s) to ${OUT}`);
