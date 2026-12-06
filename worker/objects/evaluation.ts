// Evaluation primitives (EV-1 `orbit.evaluation/v1`), built on the existing object
// model — not a parallel evaluation database.
//
// Kinds: orbit.evaluation_batch / _item / _pair / _label
//
// The safety-critical pieces live here rather than in the UI:
//   - a synthetic/fixture item can be graded, but can never be selected as ordinary
//     human-preference workflow context (`selectWorkflowFeedbackContext`);
//   - held-out items are excluded from ordinary pending queues and from ordinary
//     exports;
//   - blind projections never include baseline/candidate identity, variant, model,
//     execution id or the stored left/right mapping;
//   - splits are group-wise and percentage splits are refused on small datasets.

import { first, all, run, type Db } from './repo.ts';
import { nowIso, uuid, json, clampText, sha256, KINDS } from './types.ts';
import type { Principal } from './service.ts';
import { createObject } from './service.ts';
import {
  classify, computeGroupId, planSplits, assertHoldoutImmutable,
  isHumanPreferenceEligible, HUMAN_PREFERENCE_ORIGINS, SPLITS,
} from './dataset.ts';
import { provenanceUnknowns } from './provenance.ts';
import { listBehavioralEvents } from './behavior.ts';

export const EVALUATION_SCHEMA = 'orbit.evaluation/v1';
export const EVALUATION_EXPORT_SCHEMA = 'orbit.evaluation_export/v1';

export const INDIVIDUAL_LABELS = Object.freeze(['useful', 'not_useful', 'unsure', 'skipped']);
export const PAIRED_LABELS = Object.freeze(['prefer_a', 'prefer_b', 'equal', 'neither', 'unsure', 'skipped']);

/**
 * The evaluation feature gate (EV-1 §8.4). Default is off. A route layer MUST
 * check this before serving evaluation data; model functions stay callable for
 * tests and for the gated route, never as an ungated public surface.
 */
export async function evaluationEnabled(db: Db, workspaceId: string) {
  const row: any = await first(db, 'SELECT settings_json FROM obj_workspaces WHERE id = ?', workspaceId);
  const settings = json(row?.settings_json, {});
  return settings?.evaluation?.enabled === true;
}

export async function setEvaluationEnabled(db: Db, workspaceId: string, enabled: boolean) {
  const row: any = await first(db, 'SELECT settings_json FROM obj_workspaces WHERE id = ?', workspaceId);
  if (!row) return { error: 'unknown_workspace' as const };
  const settings = json(row.settings_json, {});
  settings.evaluation = { ...(settings.evaluation || {}), enabled: enabled === true };
  await run(db, 'UPDATE obj_workspaces SET settings_json = ? WHERE id = ?', JSON.stringify(settings), workspaceId);
  return { ok: true, enabled: enabled === true };
}

const canIngest = (principal: Principal) => principal.kind === 'user'
  || (Array.isArray(principal.scopes) && (principal.scopes.includes('*') || principal.scopes.includes('evaluation:ingest')));
const canGrade = (principal: Principal) => principal.kind === 'user';
const canExport = (principal: Principal) => principal.kind === 'user'
  && (Array.isArray(principal.scopes) && (principal.scopes.includes('*') || principal.scopes.includes('evaluation:export')));

function normalizeLabel(label: any) {
  const value = String(label || '');
  return value === 'skip' ? 'skipped' : value;
}

async function getBatch(db: Db, principal: Principal, id: string) {
  const row: any = await first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
    id, principal.workspaceId, KINDS.evaluationBatch);
  return row ? { row, data: json(row.data_json, {}) } : null;
}

async function getItemRow(db: Db, principal: Principal, id: string) {
  const row: any = await first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
    id, principal.workspaceId, KINDS.evaluationItem);
  return row || null;
}

async function getPairRow(db: Db, principal: Principal, id: string) {
  const row: any = await first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
    id, principal.workspaceId, KINDS.evaluationPair);
  return row || null;
}

/**
 * Progress for one batch. A pair member is graded *as a pair*, so it is not an
 * individual target: counting it as pending would show a person more work than the
 * queue will ever present. Stored items are still reported separately for import
 * bookkeeping (`items`), while `total`/`pending` count presentable targets only.
 */
async function batchProgress(db: Db, workspaceId: string, batchId: string) {
  const items = await all(db,
    `SELECT id FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ?`,
    workspaceId, KINDS.evaluationItem, batchId);
  const pairs = await all(db,
    `SELECT id, json_extract(data_json, '$.item_a_id') AS a, json_extract(data_json, '$.item_b_id') AS b
       FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ?`,
    workspaceId, KINDS.evaluationPair, batchId);
  const labels = await all(db,
    `SELECT json_extract(data_json, '$.target_kind') AS tk, json_extract(data_json, '$.target_id') AS tid
       FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ?`,
    workspaceId, KINDS.evaluationLabel, batchId);

  const paired = new Set<string>();
  for (const pair of pairs) {
    if (pair.a) paired.add(String(pair.a));
    if (pair.b) paired.add(String(pair.b));
  }
  const actionableItems = items.map((row: any) => String(row.id)).filter((id) => !paired.has(id));
  const actionable = new Set<string>(actionableItems);
  const pairIds = new Set<string>(pairs.map((row: any) => String(row.id)));

  let done = 0;
  for (const label of labels) {
    if (label.tk === 'item' && actionable.has(String(label.tid))) done += 1;
    else if (label.tk === 'pair' && pairIds.has(String(label.tid))) done += 1;
  }
  const total = actionableItems.length + pairs.length;
  const completed = Math.min(done, total);
  return {
    items: items.length, pairs: pairs.length, labels: labels.length,
    total, completed, pending: Math.max(0, total - completed),
  };
}

function itemView(row: any) {
  const data = row?.data_json ? json(row.data_json, {}) : (row?.data || {});
  return { id: row.id, title: row.title, created_at: row.created_at, ...data };
}

function pairView(row: any) {
  const data = row?.data_json ? json(row.data_json, {}) : (row?.data || {});
  return { id: row.id, title: row.title, created_at: row.created_at, ...data };
}

async function revisionFor(db: Db, principal: Principal, revisionId: string) {
  return first(db,
    `SELECT r.id, r.object_id, r.number, r.content, r.content_hash, r.provenance_json
       FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id
      WHERE r.id = ? AND o.workspace_id = ? AND o.deleted_at IS NULL`,
    revisionId, principal.workspaceId);
}

async function objectFor(db: Db, principal: Principal, objectId: string) {
  return first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
    objectId, principal.workspaceId);
}

// ----------------------------------------------------------------- batch ---

export async function createEvaluationBatch(db: Db, principal: Principal, input: {
  clientBatchId: string; experimentId?: string | null; name?: string;
  origin?: string; splitStrategy?: string; holdoutLocked?: boolean; blind?: boolean;
  datasetClassification?: any; priority?: number | string | null;
}) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const clientBatchId = String(input.clientBatchId || '').trim();
  if (!clientBatchId) return { error: 'client_batch_id_required' as const };
  const externalId = `batch:${clientBatchId}`;
  const existing: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL',
    principal.workspaceId, KINDS.evaluationBatch, externalId);
  if (existing) return { batch: { id: existing.id, ...json(existing.data_json, {}) }, duplicate: true };

  const origin = input.origin || input.datasetClassification?.origin || 'experimental';
  const classification = classify({
    ...(input.datasetClassification || {}),
    origin,
    label_kind: 'unknown',
  }, { provenanceCompleteness: 'partial' });
  const at = nowIso();
  // A declared queue position is stored with the batch so the presentation order
  // survives a restart without reading anything about the batch's content.
  const priority = declaredPriority({ presentation: { priority: input.priority } });
  const data = {
    client_batch_id: clientBatchId,
    experiment_id: input.experimentId || null,
    name: String(input.name || clientBatchId).slice(0, 200),
    ...(priority === null ? {} : { presentation: { priority } }),
    dataset_classification: classification,
    split_strategy: String(input.splitStrategy || 'explicit'),
    holdout_locked: input.holdoutLocked === true,
    blind: input.blind !== false,
    created_by: `human:${principal.id}`,
    created_at: at,
    status: 'open',
    evaluation: true,
  };
  const object: any = await createObject(db, principal, {
    kind: KINDS.evaluationBatch,
    title: `Evaluation · ${data.name}`,
    externalId,
    data,
    createdBy: data.created_by,
  });
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'evaluation.batch.created', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    `evbatch_${object.id}`, principal.workspaceId, object.id, principal.id,
    JSON.stringify({ experiment_id: data.experiment_id, origin: classification.origin }), at);
  return { batch: { id: object.id, ...data }, duplicate: false };
}

export async function getEvaluationBatch(db: Db, principal: Principal, id: string) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const batch = await getBatch(db, principal, id);
  if (!batch) return { error: 'unknown_batch' as const };
  const progress = await batchProgress(db, principal.workspaceId, id);
  return {
    batch: { id: batch.row.id, ...batch.data },
    counts: {
      items: progress.items, pairs: progress.pairs, labels: progress.labels,
      total: progress.total, pending: progress.pending, completed: progress.completed,
    },
  };
}

// ------------------------------------------------------------------ item ---

export async function submitEvaluationItem(db: Db, principal: Principal, batchId: string, input: {
  clientItemId: string; groupId?: string | null; variantId?: string | null;
  outputObjectId?: string | null; outputRevisionId?: string | null; outputText?: string | null;
  datasetClassification?: any; executionId?: string | null; orderToken?: string | null;
}) {
  if (!canIngest(principal)) return { error: 'forbidden' as const };
  const batch = await getBatch(db, principal, batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const clientItemId = String(input.clientItemId || '').trim();
  if (!clientItemId) return { error: 'client_item_id_required' as const };

  const externalId = `item:${batch.row.external_id}:${clientItemId}`;
  const existing: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL',
    principal.workspaceId, KINDS.evaluationItem, externalId);
  if (existing) return { item: itemView(existing), duplicate: true };

  const sources = [input.outputObjectId, input.outputRevisionId, input.outputText]
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== '');
  if (sources.length !== 1) return { error: 'exactly_one_output_required' as const };

  let outputObjectId = input.outputObjectId ? String(input.outputObjectId) : null;
  let outputRevisionId = input.outputRevisionId ? String(input.outputRevisionId) : null;
  let outputText = input.outputText ? String(input.outputText) : null;
  let revision: any = null;
  let provenance: any = null;
  let contentHash = null;

  if (outputRevisionId) {
    revision = await revisionFor(db, principal, outputRevisionId);
    if (!revision) return { error: 'unknown_revision' as const };
    outputObjectId = revision.object_id;
    contentHash = revision.content_hash;
    provenance = json(revision.provenance_json, null);
  } else if (outputObjectId) {
    const object: any = await objectFor(db, principal, outputObjectId);
    if (!object) return { error: 'unknown_object' as const };
    if (object.current_revision_id) {
      revision = await revisionFor(db, principal, object.current_revision_id);
      if (revision) {
        contentHash = revision.content_hash;
        provenance = json(revision.provenance_json, null);
      }
    }
  } else {
    // Text fixtures are structurally marked: they must declare a synthetic or
    // planted-degradation origin. A caller cannot submit invented text that looks
    // like an organic output.
    const origin = input.datasetClassification?.origin;
    if (!['synthetic-fixture', 'planted-degradation'].includes(origin)) {
      return { error: 'fixture_origin_required' as const };
    }
    outputText = clampText(outputText, 20000);
  }

  const completeness = provenance?.provenance_completeness || 'unknown';
  const provided = input.datasetClassification || {};
  const classification = classify({
    origin: provided.origin ?? provenance?.dataset_classification?.origin ?? (outputText ? provided.origin : 'unknown'),
    label_kind: 'unknown',
    split: provided.split ?? provenance?.dataset_classification?.split ?? 'unassigned',
    group_id: provided.group_id ?? provenance?.dataset_classification?.group_id ?? null,
  }, { provenanceCompleteness: completeness });

  let groupId = input.groupId || classification.group_id;
  if (!groupId) {
    groupId = await computeGroupId({
      originObjectId: provenance?.origin_object_id || outputObjectId,
      originRevisionId: provenance?.origin_revision_id || outputRevisionId,
      localContextHash: provenance?.local_context?.hash || null,
      replayInputId: input.groupId || null,
    });
  }
  if (!groupId) return { error: 'group_required' as const };

  const at = nowIso();
  const data = {
    batch_id: batch.row.id,
    client_item_id: clientItemId,
    group_id: groupId,
    variant_id: input.variantId ? String(input.variantId) : null,
    execution_id: input.executionId || provenance?.execution_id || null,
    output_object_id: outputObjectId,
    output_revision_id: outputRevisionId,
    output_text: outputText,
    content_hash: contentHash,
    dataset_classification: classification,
    eligibility: { state: classification.eligibility, reasons: classification.eligibility_reasons },
    provenance_completeness: completeness,
    presentation: { order_token: input.orderToken ? String(input.orderToken) : null },
    labeled: false,
    evaluation: true,
    created_at: at,
  };
  const object: any = await createObject(db, principal, {
    kind: KINDS.evaluationItem,
    title: `Evaluation item · ${clientItemId}`,
    externalId,
    data,
    createdBy: `human:${principal.id}`,
  });
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'evaluation.item.submitted', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    `evitem_${object.id}`, principal.workspaceId, object.id, principal.id,
    JSON.stringify({ batch_id: batch.row.id, group_id: groupId, origin: classification.origin, eligibility: classification.eligibility }), at);
  return { item: itemView(object), duplicate: false };
}

// ------------------------------------------------------------------ pair ---

export async function submitEvaluationPair(db: Db, principal: Principal, batchId: string, input: {
  clientPairId: string; itemAId: string; itemBId: string; groupId?: string | null; orderSeed?: string | null;
}) {
  if (!canIngest(principal)) return { error: 'forbidden' as const };
  const batch = await getBatch(db, principal, batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const clientPairId = String(input.clientPairId || '').trim();
  if (!clientPairId) return { error: 'client_pair_id_required' as const };
  const externalId = `pair:${batch.row.external_id}:${clientPairId}`;
  const existing: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL',
    principal.workspaceId, KINDS.evaluationPair, externalId);
  // Reload stability: the same pair always returns the stored order. It is never
  // rerandomized.
  if (existing) return { pair: pairView(existing), duplicate: true };

  const a = await getItemRow(db, principal, String(input.itemAId));
  const b = await getItemRow(db, principal, String(input.itemBId));
  if (!a || !b) return { error: 'unknown_item' as const };
  const dataA = json(a.data_json, {});
  const dataB = json(b.data_json, {});
  if (dataA.batch_id !== batch.row.id || dataB.batch_id !== batch.row.id) return { error: 'item_batch_mismatch' as const };
  if (dataA.group_id !== dataB.group_id) return { error: 'group_mismatch' as const };
  const groupId = input.groupId || dataA.group_id;

  const orderSeed = input.orderSeed ? String(input.orderSeed) : uuid();
  const digest = await sha256(`orbit.order/v1|${orderSeed}|${a.id}|${b.id}`);
  const leftItemId = parseInt(digest.slice(0, 2), 16) % 2 === 0 ? a.id : b.id;
  const rightItemId = leftItemId === a.id ? b.id : a.id;
  const orderToken = `ord_${digest.slice(0, 24)}`;
  const at = nowIso();
  const classification = classify({
    origin: dataA.dataset_classification?.origin,
    label_kind: 'unknown',
    split: dataA.dataset_classification?.split,
    group_id: groupId,
  }, { provenanceCompleteness: 'partial' });
  const data = {
    batch_id: batch.row.id,
    client_pair_id: clientPairId,
    group_id: groupId,
    item_a_id: a.id,
    item_b_id: b.id,
    left_item_id: leftItemId,
    right_item_id: rightItemId,
    order_seed: orderSeed,
    order_token: orderToken,
    dataset_classification: classification,
    labeled: false,
    evaluation: true,
    created_at: at,
  };
  const object: any = await createObject(db, principal, {
    kind: KINDS.evaluationPair,
    title: `Evaluation pair · ${clientPairId}`,
    externalId,
    data,
    createdBy: `human:${principal.id}`,
  });
  return { pair: pairView(object), duplicate: false };
}

// ----------------------------------------------------------------- label ---

export async function submitEvaluationLabel(db: Db, principal: Principal, target: {
  kind: 'item' | 'pair'; id: string;
}, input: {
  label: string; tags?: string[]; comment?: string; idempotencyKey?: string | null; labeledAt?: string;
}) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const label = normalizeLabel(input.label);
  const row = target.kind === 'item'
    ? await getItemRow(db, principal, target.id)
    : target.kind === 'pair' ? await getPairRow(db, principal, target.id) : null;
  if (!row) return { error: 'unknown_target' as const };
  const allowed = target.kind === 'item' ? INDIVIDUAL_LABELS : PAIRED_LABELS;
  if (!allowed.includes(label)) return { error: 'invalid_label' as const, allowed: [...allowed] };
  const data = json(row.data_json, {});
  if (data.labeled === true) return { error: 'already_labeled' as const };

  const tags = Array.isArray(input.tags) ? input.tags.map(String) : [];
  const comment = clampText(input.comment || '', 4000);
  const at = input.labeledAt || nowIso();
  const key = String(input.idempotencyKey || '').trim();
  const externalId = key ? `label:${row.id}:${key}` : `label:${row.id}:${uuid()}`;
  const existing: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL',
    principal.workspaceId, KINDS.evaluationLabel, externalId);
  if (existing) return { label: { id: existing.id, ...json(existing.data_json, {}) }, duplicate: true };

  // A pair label is a judgment about the pair; it does not make either item an
  // individually labeled example. Only an individual item label can do that.
  const labelKind = 'explicit-human-evaluation';
  const baseClassification = target.kind === 'item'
    ? data.dataset_classification
    : data.dataset_classification;
  const classification = classify({
    origin: baseClassification?.origin,
    label_kind: labelKind,
    split: baseClassification?.split,
    group_id: baseClassification?.group_id,
  }, { provenanceCompleteness: data.provenance_completeness || 'partial' });

  let resolvedItemId = null;
  if (target.kind === 'pair') {
    if (label === 'prefer_a') resolvedItemId = data.item_a_id;
    else if (label === 'prefer_b') resolvedItemId = data.item_b_id;
  }

  const labelData = {
    target_kind: target.kind,
    target_id: row.id,
    batch_id: data.batch_id,
    label,
    skipped: label === 'skipped',
    tags,
    comment,
    labeled_by: `human:${principal.id}`,
    labeled_at: at,
    label_kind: labelKind,
    dataset_classification: classification,
    group_id: data.group_id,
    resolved_item_id: resolvedItemId,
    evaluation: true,
    idempotency_key: key || null,
  };
  const object: any = await createObject(db, principal, {
    kind: KINDS.evaluationLabel,
    title: `Evaluation label · ${label}`,
    externalId,
    data: labelData,
    createdBy: labelData.labeled_by,
  });

  const updates = [
    run(db,
      `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
       VALUES (?, ?, ?, 'evaluation.labeled', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      `evlabel_${object.id}`, principal.workspaceId, object.id, principal.id,
      JSON.stringify({ target_kind: target.kind, target_id: row.id, label, skipped: label === 'skipped' }), at),
  ];
  if (target.kind === 'item') {
    const itemClassification = classify({
      origin: data.dataset_classification?.origin,
      label_kind: labelKind,
      split: data.dataset_classification?.split,
      group_id: data.dataset_classification?.group_id,
    }, { provenanceCompleteness: data.provenance_completeness || 'partial' });
    updates.push(run(db,
      'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      JSON.stringify({
        ...data,
        labeled: true,
        label_id: object.id,
        dataset_classification: itemClassification,
        eligibility: { state: itemClassification.eligibility, reasons: itemClassification.eligibility_reasons },
      }), at, row.id, principal.workspaceId));
  } else {
    updates.push(run(db,
      'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      JSON.stringify({ ...data, labeled: true, label_id: object.id }), at, row.id, principal.workspaceId));
  }
  await Promise.all(updates);
  return { label: { id: object.id, ...labelData }, duplicate: false };
}

// ------------------------------------------------------------- selection ---

/**
 * Select only examples that may serve as ordinary workflow feedback context.
 *
 * This is the structural exclusion the brief requires: a synthetic/VM output, a
 * planted degradation, an onboarding demo, an unlabeled item, a holdout item, or a
 * model-judged item can never be returned here even if someone submits a label for
 * it. The predicate lives in SQL so a UI/API caller cannot bypass it by asking
 * nicely.
 */
export async function selectWorkflowFeedbackContext(db: Db, principal: Principal, opts: { limit?: number } = {}) {
  // Labeled human judgments are not readable by ordinary agent credentials.
  if (!canGrade(principal)) return { error: 'human_only' as const, examples: [] };
  const limit = Math.min(Math.max(Number(opts.limit || 50), 1), 200);
  const origins = HUMAN_PREFERENCE_ORIGINS.map(() => '?').join(',');
  const rows = await all(db,
    `SELECT o.* FROM obj_objects o
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        AND json_extract(o.data_json, '$.evaluation') = 1
        AND json_extract(o.data_json, '$.dataset_classification.origin') IN (${origins})
        AND json_extract(o.data_json, '$.dataset_classification.label_kind') = 'explicit-human-evaluation'
        AND json_extract(o.data_json, '$.dataset_classification.eligibility') = 'eligible'
        AND COALESCE(json_extract(o.data_json, '$.dataset_classification.split'), 'unassigned') <> 'holdout'
        AND EXISTS (
          SELECT 1 FROM obj_objects l
           WHERE l.workspace_id = o.workspace_id AND l.kind = ? AND l.deleted_at IS NULL
             AND json_extract(l.data_json, '$.target_kind') = 'item'
             AND json_extract(l.data_json, '$.target_id') = o.id
             AND json_extract(l.data_json, '$.label_kind') = 'explicit-human-evaluation'
             AND COALESCE(json_extract(l.data_json, '$.label'), '') <> 'skipped'
        )
      ORDER BY o.created_at ASC, o.id ASC LIMIT ?`,
    principal.workspaceId, KINDS.evaluationItem, ...HUMAN_PREFERENCE_ORIGINS, KINDS.evaluationLabel, limit);
  return {
    examples: rows.map((row: any) => {
      const data = json(row.data_json, {});
      return {
        item_id: row.id,
        group_id: data.group_id,
        origin: data.dataset_classification?.origin,
        split: data.dataset_classification?.split,
        label_id: data.label_id,
        output: {
          object_id: data.output_object_id,
          revision_id: data.output_revision_id,
          content_hash: data.content_hash,
          text: data.output_text || null,
        },
      };
    }),
  };
}

// --------------------------------------------------------------- pending ---

async function outputFor(db: Db, principal: Principal, data: any) {
  if (data.output_text) return { text: data.output_text, content_hash: data.content_hash || null };
  if (data.output_revision_id) {
    const revision: any = await revisionFor(db, principal, data.output_revision_id);
    if (revision) return { revision_id: revision.id, content: revision.content, content_hash: revision.content_hash };
  }
  if (data.output_object_id) {
    const object: any = await objectFor(db, principal, data.output_object_id);
    if (object) return { object_id: object.id, title: object.title, content_hash: data.content_hash || null };
  }
  return { content_hash: data.content_hash || null };
}

/**
 * Blind pending projection. No variant id, execution id, model, baseline/candidate
 * identity or stored left/right mapping. Holdout items are never in ordinary queues.
 *
 * `cursor` is an opaque keyset cursor (`<created_at>|<id>` of the last presented
 * target). It is stable under later inserts: a resumed page continues after the
 * last thing the person saw instead of re-presenting it.
 */
export async function listPendingEvaluation(db: Db, principal: Principal, opts: {
  batchId: string; limit?: number; cursor?: string | null;
}) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const batch = await getBatch(db, principal, opts.batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const limit = Math.min(Math.max(Number(opts.limit || 20), 1), 100);
  const after = parseCursor(opts.cursor);
  if (after && after.error) return { error: 'invalid_cursor' as const };
  const afterSql = after ? 'AND (o.created_at > ? OR (o.created_at = ? AND o.id > ?))' : '';
  const afterArgs = after ? [after.at, after.at, after.id] : [];

  const itemRows = await all(db,
    `SELECT o.* FROM obj_objects o
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        AND json_extract(o.data_json, '$.batch_id') = ?
        AND COALESCE(json_extract(o.data_json, '$.dataset_classification.split'), 'unassigned') <> 'holdout'
        ${afterSql}
        AND NOT EXISTS (
          SELECT 1 FROM obj_objects p
           WHERE p.workspace_id = o.workspace_id AND p.kind = ? AND p.deleted_at IS NULL
             AND json_extract(p.data_json, '$.batch_id') = ?
             AND (json_extract(p.data_json, '$.item_a_id') = o.id
               OR json_extract(p.data_json, '$.item_b_id') = o.id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM obj_objects l
           WHERE l.workspace_id = o.workspace_id AND l.kind = ? AND l.deleted_at IS NULL
             AND json_extract(l.data_json, '$.target_kind') = 'item'
             AND json_extract(l.data_json, '$.target_id') = o.id
        )
      ORDER BY o.created_at ASC, o.id ASC LIMIT ?`,
    principal.workspaceId, KINDS.evaluationItem, opts.batchId, ...afterArgs,
    KINDS.evaluationPair, opts.batchId, KINDS.evaluationLabel, limit + 1);

  const pairRows = await all(db,
    `SELECT o.* FROM obj_objects o
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        AND json_extract(o.data_json, '$.batch_id') = ?
        ${afterSql}
        AND NOT EXISTS (
          SELECT 1 FROM obj_objects l
           WHERE l.workspace_id = o.workspace_id AND l.kind = ? AND l.deleted_at IS NULL
             AND json_extract(l.data_json, '$.target_kind') = 'pair'
             AND json_extract(l.data_json, '$.target_id') = o.id
        )
      ORDER BY o.created_at ASC, o.id ASC LIMIT ?`,
    principal.workspaceId, KINDS.evaluationPair, opts.batchId, ...afterArgs, KINDS.evaluationLabel, limit + 1);

  // Merge both target kinds into one stable (created_at, id) ordering before the
  // page is cut, so a cursor never skips or repeats across the item/pair boundary.
  const merged: Array<{ at: string; id: string; kind: 'item' | 'pair'; row: any }> = [
    ...itemRows.map((row: any) => ({ at: row.created_at, id: row.id, kind: 'item' as const, row })),
    ...pairRows.map((row: any) => ({ at: row.created_at, id: row.id, kind: 'pair' as const, row })),
  ].sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : (a.at < b.at ? -1 : 1)));
  const page = merged.slice(0, limit);
  const hasMore = merged.length > limit;

  const items = [];
  const pairs = [];
  for (const entry of page) {
    const data = json(entry.row.data_json, {});
    if (entry.kind === 'item') {
      items.push({
        item_id: entry.row.id,
        batch_id: opts.batchId,
        output: await outputFor(db, principal, data),
        order_token: data.presentation?.order_token || null,
      });
      continue;
    }
    const left = await getItemRow(db, principal, data.left_item_id);
    const right = await getItemRow(db, principal, data.right_item_id);
    // A holdout item is never presented in an ordinary queue, and neither is a pair
    // containing one.
    if (left && json(left.data_json, {}).dataset_classification?.split === 'holdout') continue;
    if (right && json(right.data_json, {}).dataset_classification?.split === 'holdout') continue;
    pairs.push({
      pair_id: entry.row.id,
      batch_id: opts.batchId,
      order_token: data.order_token,
      left: left ? { item_id: left.id, output: await outputFor(db, principal, json(left.data_json, {})) } : null,
      right: right ? { item_id: right.id, output: await outputFor(db, principal, json(right.data_json, {})) } : null,
    });
  }
  const last = page[page.length - 1];
  return {
    items,
    pairs,
    next_cursor: hasMore && last ? `${last.at}|${last.id}` : null,
    has_more: hasMore,
  };
}

function parseCursor(value: any): { at: string; id: string } | { error: true } | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const split = raw.indexOf('|');
  if (split < 1 || split === raw.length - 1) return { error: true };
  return { at: raw.slice(0, split), id: raw.slice(split + 1) };
}

/**
 * Translate a grading-surface position into the canonical stored label. The
 * grading UI only knows left/right; the secret `item_a_id`/`item_b_id` mapping
 * stays server-side, which is also why a rendered pair can never reveal which
 * variant a person preferred to a client that only reads the pending projection.
 */
export async function resolvePairedChoice(db: Db, principal: Principal, pairId: string, position: 'left' | 'right') {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const row = await getPairRow(db, principal, pairId);
  if (!row) return { error: 'unknown_target' as const };
  const data = json(row.data_json, {});
  const chosen = position === 'left' ? data.left_item_id : data.right_item_id;
  const label = chosen === data.item_a_id ? 'prefer_a' : chosen === data.item_b_id ? 'prefer_b' : null;
  if (!label) return { error: 'unknown_target' as const };
  return { label, item_id: chosen };
}

// -------------------------------------------------------------- completed ---

/**
 * Completed judgments for a batch in submission order. Human-only, and still
 * blind: the view returns the output and the person's own label, never the
 * variant, model, execution or the stored A/B mapping.
 */
export async function listCompletedEvaluation(db: Db, principal: Principal, opts: {
  batchId: string; limit?: number; cursor?: string | null;
}) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const batch = await getBatch(db, principal, opts.batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const limit = Math.min(Math.max(Number(opts.limit || 20), 1), 100);
  const after = parseCursor(opts.cursor);
  if (after && after.error) return { error: 'invalid_cursor' as const };
  const afterSql = after ? 'AND (created_at > ? OR (created_at = ? AND id > ?))' : '';
  const afterArgs = after ? [after.at, after.at, after.id] : [];

  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ? ${afterSql}
     ORDER BY created_at ASC, id ASC LIMIT ?`,
    principal.workspaceId, KINDS.evaluationLabel, opts.batchId, ...afterArgs, limit + 1);

  const page = rows.slice(0, limit);
  const completed = [];
  for (const row of page) {
    const data = json(row.data_json, {});
    let output = null;
    let context = null;
    if (data.target_kind === 'item') {
      const item = await getItemRow(db, principal, data.target_id);
      if (item) {
        const itemData = json(item.data_json, {});
        output = await outputFor(db, principal, itemData);
        context = { group_id: itemData.group_id, has_more: Boolean(itemData.presentation?.has_more) };
      }
    } else if (data.target_kind === 'pair') {
      const pair = await getPairRow(db, principal, data.target_id);
      if (pair) {
        const pairData = json(pair.data_json, {});
        const left = await getItemRow(db, principal, pairData.left_item_id);
        const right = await getItemRow(db, principal, pairData.right_item_id);
        output = {
          left: left ? await outputFor(db, principal, json(left.data_json, {})) : null,
          right: right ? await outputFor(db, principal, json(right.data_json, {})) : null,
        };
        context = { group_id: pairData.group_id };
      }
    }
    completed.push({
      label_id: row.id,
      target_kind: data.target_kind,
      target_id: data.target_id,
      batch_id: data.batch_id,
      label: data.label,
      skipped: data.label === 'skipped',
      tags: Array.isArray(data.tags) ? data.tags : [],
      comment: data.comment || '',
      labeled_at: data.labeled_at || null,
      output,
      context,
    });
  }
  const last = page[page.length - 1];
  return {
    completed,
    next_cursor: rows.length > limit && last ? `${last.created_at}|${last.id}` : null,
    has_more: rows.length > limit,
  };
}

/**
 * A batch may declare where it belongs in the grading queue with a number at
 * `presentation.priority` (lower = earlier). It is a declaration, not content:
 * nothing about what the batch holds is read or returned.
 */
function declaredPriority(data: any): number | null {
  const raw = data?.presentation?.priority;
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

type QueueEntry = {
  row: any;
  data: any;
  progress: { total: number; completed: number; pending: number };
  finished: boolean;
  source: 'declared' | 'size';
  priority: number;
};

/**
 * The presentation order of the grading queue — a declared rule, not an accident
 * of insertion time.
 *
 * It used to be `created_at DESC`, so the head of the queue was whichever batch
 * happened to be imported last. The rule now is:
 *
 *   1. A set with work left ranks before a set that is finished. A finished set is
 *      history: it belongs at the back, never spliced into the middle of the work.
 *   2. A batch that declares `presentation.priority` ranks before one that does
 *      not, in that declared order. An importer uses this to pin a set at the head.
 *   3. An undeclared batch falls back to its own size, smallest first: the smallest
 *      outstanding set is the natural next sitting. Size is fixed when the batch is
 *      imported, so the head cannot move while a person is grading — ordering by a
 *      *remaining* count would re-sort the queue underfoot.
 *   4. `created_at DESC`, then `id DESC`, keep every remaining tie deterministic.
 *
 * Every input is a number or a timestamp, so the rule never reads batch content and
 * cannot leak a name, experiment or arm identity through the ordering.
 */
function compareQueue(a: QueueEntry, b: QueueEntry) {
  if (a.finished !== b.finished) return a.finished ? 1 : -1;
  if (a.source !== b.source) return a.source === 'declared' ? -1 : 1;
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.row.created_at !== b.row.created_at) return a.row.created_at < b.row.created_at ? 1 : -1;
  if (a.row.id === b.row.id) return 0;
  return a.row.id < b.row.id ? 1 : -1;
}

/**
 * Pending/completed indication for the Inbox filter. Counts only; it never
 * returns an example, so the ordinary Inbox surface cannot leak a blind item.
 *
 * The head of the queue is returned with `start_here: true` — the grading UI uses
 * that flag rather than array position to mark the set to open first. The response
 * carries no batch name, experiment id or other identity: a blind grading surface
 * has no use for them, so it never receives them.
 */
export async function evaluationSummary(db: Db, principal: Principal) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const batchRows = await all(db,
    `SELECT id, data_json, created_at FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL`,
    principal.workspaceId, KINDS.evaluationBatch);

  const entries: QueueEntry[] = [];
  let pending = 0;
  let completed = 0;
  for (const row of batchRows) {
    const data = json(row.data_json, {});
    const progress = await batchProgress(db, principal.workspaceId, row.id);
    pending += progress.pending;
    completed += progress.completed;
    const declared = declaredPriority(data);
    entries.push({
      row,
      data,
      progress,
      finished: progress.pending === 0,
      source: declared === null ? 'size' : 'declared',
      priority: declared === null ? progress.total : declared,
    });
  }
  entries.sort(compareQueue);

  const batches = entries.map((entry, index) => ({
    batch_id: entry.row.id,
    status: entry.data.status || 'open',
    pending: entry.progress.pending,
    completed: entry.progress.completed,
    total: entry.progress.total,
    priority: entry.priority,
    start_here: index === 0,
  }));
  return { counts: { pending, completed, total: pending + completed }, batches };
}

/**
 * Resume manifest for an interrupted import. The client ids already stored are
 * the authoritative answer: an importer skips them and posts only the remainder,
 * so a retry cannot create a duplicate even if it lost its own bookkeeping.
 */
export async function resumeEvaluationImport(db: Db, principal: Principal, batchId: string) {
  if (!canIngest(principal)) return { error: 'forbidden' as const };
  const batch = await getBatch(db, principal, batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const items = await all(db,
    `SELECT json_extract(data_json, '$.client_item_id') AS client_item_id FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND json_extract(data_json, '$.batch_id') = ? ORDER BY created_at ASC LIMIT 5000`,
    principal.workspaceId, KINDS.evaluationItem, batchId);
  const pairs = await all(db,
    `SELECT json_extract(data_json, '$.client_pair_id') AS client_pair_id FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND json_extract(data_json, '$.batch_id') = ? ORDER BY created_at ASC LIMIT 5000`,
    principal.workspaceId, KINDS.evaluationPair, batchId);
  const labels: any = await first(db,
    `SELECT COUNT(*) AS n FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ?`, principal.workspaceId, KINDS.evaluationLabel, batchId);
  return {
    batch_id: batchId,
    client_batch_id: batch.data.client_batch_id || null,
    counts: {
      items: items.length,
      pairs: pairs.length,
      labels: Number(labels?.n || 0),
    },
    stored: {
      item_client_ids: items.map((row: any) => row.client_item_id).filter(Boolean),
      pair_client_ids: pairs.map((row: any) => row.client_pair_id).filter(Boolean),
    },
  };
}

// ---------------------------------------------------------------- splits ---

/**
 * Assign splits group-wise and persist them onto the items' classifications.
 * Percentage strategies are refused for small datasets by `planSplits`.
 */
export async function applyEvaluationSplits(db: Db, principal: Principal, batchId: string, input: {
  strategy?: string; assignments?: Record<string, string>; cuts?: Array<{ before: string; split: string }>;
  default_split?: string; ratios?: Record<string, number>;
}) {
  if (!canGrade(principal)) return { error: 'human_only' as const };
  const batch = await getBatch(db, principal, batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ? ORDER BY created_at ASC`,
    principal.workspaceId, KINDS.evaluationItem, batchId);
  const items = rows.map((row: any) => {
    const data = json(row.data_json, {});
    return {
      item_id: row.id, group_id: data.group_id, generated_at: data.created_at || row.created_at,
      split: data.dataset_classification?.split || 'unassigned',
    };
  });
  const plan = planSplits({ items, ...input });
  if ('error' in plan) return plan;
  const immutable = assertHoldoutImmutable(
    items.map((item: any) => ({ item_id: item.item_id, group_id: item.group_id, split: item.split })),
    plan.assignments,
  );
  if ('error' in immutable) return immutable;
  const hadAssignments = items.some((item: any) => item.split && item.split !== 'unassigned');
  if (hadAssignments && plan.assignments.some((row: any) => row.split === 'holdout' && items.find((i: any) => i.item_id === row.item_id)?.split !== 'holdout')) {
    return { error: 'holdout_late_assignment' as const };
  }

  const byItem = new Map(plan.assignments.map((row: any) => [row.item_id, row.split]));
  for (const row of rows) {
    const data = json(row.data_json, {});
    const split = byItem.get(row.id);
    if (!split) continue;
    const classification = classify({ ...(data.dataset_classification || {}), split },
      { provenanceCompleteness: data.provenance_completeness || 'partial' });
    await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      JSON.stringify({ ...data, dataset_classification: classification,
        eligibility: { state: classification.eligibility, reasons: classification.eligibility_reasons } }),
      nowIso(), row.id, principal.workspaceId);
  }
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'evaluation.splits.assigned', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    `evsplit_${batchId}_${Date.now()}`, principal.workspaceId, batchId, principal.id,
    JSON.stringify({ strategy: input.strategy || 'unassigned', groups: plan.groups }), nowIso());
  return { groups: plan.groups, assignments: plan.assignments };
}

// ---------------------------------------------------------------- export ---

/**
 * Build export records. Explicit human labels, behavioral observations, model
 * judges, synthetic labels and unknowns stay distinguishable. A human-preference
 * export cannot include synthetic/held-out/incomplete items.
 */
export async function exportEvaluation(db: Db, principal: Principal, opts: {
  batchId: string; split?: string | null; justification?: string | null;
  dataset?: 'human-preference' | 'diagnostic'; includeBehavioral?: boolean; limit?: number;
}) {
  if (!canExport(principal)) return { error: 'forbidden' as const };
  const batch = await getBatch(db, principal, opts.batchId);
  if (!batch) return { error: 'unknown_batch' as const };
  const dataset = opts.dataset === 'diagnostic' ? 'diagnostic' : 'human-preference';
  const split = opts.split ? String(opts.split) : null;
  if (split && !SPLITS.includes(split)) return { error: 'unknown_split' as const };

  const itemRows = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ? ORDER BY created_at ASC`,
    principal.workspaceId, KINDS.evaluationItem, opts.batchId);
  const itemData = itemRows.map((row: any) => ({ row, data: json(row.data_json, {}) }));
  const distinctSplits = new Set(itemData.map((entry: any) => entry.data.dataset_classification?.split || 'unassigned'));
  if (!split && distinctSplits.size > 1) return { error: 'split_required' as const, splits: [...distinctSplits] };
  if (split === 'holdout') {
    if (!String(opts.justification || '').trim()) return { error: 'holdout_justification_required' as const };
    await run(db,
      `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
       VALUES (?, ?, ?, 'evaluation.export.holdout', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      `evholdout_${batch.row.id}_${Date.now()}`, principal.workspaceId, batch.row.id, principal.id,
      JSON.stringify({ justification: String(opts.justification), split }), nowIso());
  }

  const limit = Math.min(Math.max(Number(opts.limit || 10000), 1), 10000);
  const records: any[] = [];
  for (const { row, data } of itemData) {
    const classification = data.dataset_classification || classify({});
    if (split && classification.split !== split) continue;
    // A human-preference export excludes synthetic/incomplete/unlabeled data. The
    // one deliberate exception is an explicitly justified holdout export: those
    // items are held-out, not untrustworthy, and the caller has already supplied a
    // recorded justification.
    const eligibleForExport = dataset === 'diagnostic'
      ? true
      : split === 'holdout'
        ? (HUMAN_PREFERENCE_ORIGINS.includes(classification.origin)
          && classification.label_kind === 'explicit-human-evaluation')
        : isHumanPreferenceEligible(classification);
    if (!eligibleForExport) continue;
    const labelRows = await all(db,
      `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
         AND json_extract(data_json, '$.target_kind') = 'item'
         AND json_extract(data_json, '$.target_id') = ?
       ORDER BY created_at ASC`, principal.workspaceId, KINDS.evaluationLabel, row.id);
    if (!labelRows.length) continue;
    let provenance = null;
    let output = { object_id: data.output_object_id || null, revision_id: data.output_revision_id || null, content_hash: data.content_hash || null };
    if (data.output_revision_id) {
      const revision: any = await revisionFor(db, principal, data.output_revision_id);
      if (revision) {
        provenance = json(revision.provenance_json, null);
        output = { object_id: revision.object_id, revision_id: revision.id, content_hash: revision.content_hash };
      }
    }
    for (const labelRow of labelRows) {
      const labelData = json(labelRow.data_json, {});
      if (dataset === 'human-preference' && labelData.label_kind !== 'explicit-human-evaluation') continue;
      if (records.length >= limit) break;
      records.push({
        schema: EVALUATION_EXPORT_SCHEMA,
        record_kind: labelData.label_kind || 'unknown',
        batch_id: batch.row.id,
        experiment_id: batch.data.experiment_id || null,
        item_id: row.id,
        group_id: data.group_id,
        variant_id: data.variant_id || null,
        output,
        label: {
          kind: labelData.label_kind || 'unknown',
          label: labelData.label,
          skipped: labelData.label === 'skipped',
          tags: Array.isArray(labelData.tags) ? labelData.tags : [],
          comment: labelData.comment || '',
          labeled_at: labelData.labeled_at || null,
          labeled_by: labelData.labeled_by || null,
        },
        provenance,
        dataset_classification: classification,
        unknowns: provenance ? provenanceUnknowns(provenance) : ['provenance'],
      });
    }
    if (opts.includeBehavioral && data.output_object_id) {
      const behavior = await listBehavioralEvents(db, principal, { objectId: data.output_object_id, limit: 200 });
      for (const event of behavior.events) {
        if (records.length >= limit) break;
        // A behavioral observation is a separate record kind, never a label.
        records.push({
          schema: EVALUATION_EXPORT_SCHEMA,
          record_kind: 'behavioral-observation',
          batch_id: batch.row.id,
          item_id: row.id,
          group_id: data.group_id,
          output,
          observation: { signal: event.signal, at: event.at, source: event.source, revision_id: event.revision_id },
          label: null,
          provenance,
          dataset_classification: classification,
          unknowns: provenance ? provenanceUnknowns(provenance) : ['provenance'],
        });
      }
    }
  }

  // ---- paired comparisons -------------------------------------------------
  // A pair judgment is a preference between two outputs, not a label on either
  // one alone. It is exported as its own record carrying both sides, the canonical
  // a/b mapping and which side the person preferred. The export is the reveal path
  // (RSI harnesses consume it); the grading projection never sees this.
  const pairRows = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.batch_id') = ? ORDER BY created_at ASC`,
    principal.workspaceId, KINDS.evaluationPair, opts.batchId);
  for (const pairRow of pairRows) {
    if (records.length >= limit) break;
    const pairData = json(pairRow.data_json, {});
    const leftItem: any = await getItemRow(db, principal, pairData.left_item_id);
    const rightItem: any = await getItemRow(db, principal, pairData.right_item_id);
    const aItem: any = await getItemRow(db, principal, pairData.item_a_id);
    const bItem: any = await getItemRow(db, principal, pairData.item_b_id);
    if (!leftItem || !rightItem || !aItem || !bItem) continue;
    const leftData = json(leftItem.data_json, {});
    const aData = json(aItem.data_json, {});
    const bData = json(bItem.data_json, {});
    const pairSplit = leftData.dataset_classification?.split || 'unassigned';
    if (split && pairSplit !== split) continue;
    const pairClassification = classify({
      origin: aData.dataset_classification?.origin,
      label_kind: 'explicit-human-evaluation',
      split: pairSplit,
      group_id: pairData.group_id,
    }, { provenanceCompleteness: aData.provenance_completeness || 'partial' });
    const eligiblePair = dataset === 'diagnostic'
      ? true
      : split === 'holdout'
        ? (HUMAN_PREFERENCE_ORIGINS.includes(pairClassification.origin)
          && pairClassification.label_kind === 'explicit-human-evaluation')
        : isHumanPreferenceEligible(pairClassification);
    if (!eligiblePair) continue;

    const labelRows = await all(db,
      `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
         AND json_extract(data_json, '$.target_kind') = 'pair'
         AND json_extract(data_json, '$.target_id') = ?
       ORDER BY created_at ASC`, principal.workspaceId, KINDS.evaluationLabel, pairRow.id);
    if (!labelRows.length) continue;

    const side = async (item: any, itemData: any) => {
      let provenance: any = null;
      let output = { object_id: item.id, revision_id: itemData.output_revision_id || null, content_hash: itemData.content_hash || null };
      if (itemData.output_revision_id) {
        const revision: any = await revisionFor(db, principal, itemData.output_revision_id);
        if (revision) {
          provenance = json(revision.provenance_json, null);
          output = { object_id: revision.object_id, revision_id: revision.id, content_hash: revision.content_hash };
        }
      }
      return {
        item_id: item.id,
        variant_id: itemData.variant_id || null,
        output,
        provenance,
        unknowns: provenance ? provenanceUnknowns(provenance) : ['provenance'],
      };
    };
    const aSide = await side(aItem, aData);
    const bSide = await side(bItem, bData);

    for (const labelRow of labelRows) {
      const labelData = json(labelRow.data_json, {});
      if (dataset === 'human-preference' && labelData.label_kind !== 'explicit-human-evaluation') continue;
      if (records.length >= limit) break;
      const preferred = labelData.label === 'prefer_a' ? 'a'
        : labelData.label === 'prefer_b' ? 'b' : null;
      records.push({
        schema: EVALUATION_EXPORT_SCHEMA,
        record_kind: labelData.label_kind || 'unknown',
        batch_id: batch.row.id,
        experiment_id: batch.data.experiment_id || null,
        target_kind: 'pair',
        pair_id: pairRow.id,
        item_id: labelData.resolved_item_id || null,
        group_id: pairData.group_id,
        variant_id: preferred === 'a' ? aSide.variant_id : preferred === 'b' ? bSide.variant_id : null,
        output: { a: aSide.output, b: bSide.output },
        sides: { a: aSide, b: bSide },
        pair: { pair_id: pairRow.id, preferred, order_token: pairData.order_token || null },
        label: {
          kind: labelData.label_kind || 'unknown',
          label: labelData.label,
          skipped: labelData.label === 'skipped',
          tags: Array.isArray(labelData.tags) ? labelData.tags : [],
          comment: labelData.comment || '',
          labeled_at: labelData.labeled_at || null,
          labeled_by: labelData.labeled_by || null,
        },
        provenance: {
          a: aSide.provenance,
          b: bSide.provenance,
        },
        dataset_classification: pairClassification,
        unknowns: [...new Set([...aSide.unknowns, ...bSide.unknowns])],
      });
    }
  }

  return {
    schema: EVALUATION_EXPORT_SCHEMA,
    batch_id: batch.row.id,
    split: split || null,
    dataset,
    counts: { records: records.length },
    records,
  };
}
