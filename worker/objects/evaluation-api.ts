// Evaluation HTTP surface (EV-1 `orbit.evaluation/v1`) — ingestion, blind grading,
// completion, resume and export.
//
// Authorization inherits the object model: the workspace comes from the principal,
// never from the client. A human session may grade; an explicitly scoped
// `evaluation:ingest` credential may import but never grade, and no credential can
// read another workspace's examples. The whole surface is dark unless the
// workspace feature gate is on.
//
// This module is intentionally thin: every invariant (blind projection, idempotent
// client ids, group-wise splits, holdout protection, export separation) lives in
// `evaluation.ts` so a caller cannot bypass it by choosing a different route.

import { type Db } from './repo.ts';
import type { Principal } from './service.ts';
import {
  evaluationEnabled, setEvaluationEnabled, createEvaluationBatch, getEvaluationBatch,
  submitEvaluationItem, submitEvaluationPair, submitEvaluationLabel, listPendingEvaluation,
  listCompletedEvaluation, resolvePairedChoice, applyEvaluationSplits, exportEvaluation,
  evaluationSummary, resumeEvaluationImport, PAIRED_LABELS,
  EVALUATION_EXPORT_SCHEMA,
} from './evaluation.ts';
import { feedbackTagCatalog, validateTags } from './feedback.ts';

const ok = (data: any, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = (code: string, status = 400, extra: any = {}) => ok({ error: code, ...extra }, status);

const STATUS: Record<string, number> = {
  human_only: 403,
  forbidden: 403,
  workspace_mismatch: 403,
  unknown_batch: 404,
  unknown_item: 404,
  unknown_target: 404,
  unknown_object: 404,
  unknown_revision: 404,
  not_found: 404,
  evaluation_disabled: 404,
  already_labeled: 409,
  idempotency_conflict: 409,
  invalid_cursor: 400,
  invalid_label: 400,
  bad_json: 400,
};
const fail = (result: any) => {
  const code = String(result?.error || 'invalid_request');
  return bad(code, STATUS[code] ?? 400, result);
};

function canAdmin(principal: Principal) {
  return principal.kind === 'user'
    && Array.isArray(principal.scopes)
    && (principal.scopes.includes('*') || principal.scopes.includes('evaluation:admin'));
}

function bodyOf(value: any, key: string, fallbackKey?: string) {
  return value?.[key] !== undefined ? value[key] : fallbackKey ? value?.[fallbackKey] : undefined;
}

function limitOf(url: URL, fallback = 20) {
  const raw = url.searchParams.get('limit');
  const n = Number(raw);
  return raw === null || !Number.isFinite(n) ? fallback : n;
}

function csvCell(value: any) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(records: any[]) {
  const headers = [
    'schema', 'record_kind', 'batch_id', 'experiment_id', 'item_id', 'group_id', 'variant_id',
    'output_revision_id', 'output_content_hash', 'label_kind', 'label', 'skipped', 'tags',
    'comment', 'labeled_at', 'labeled_by', 'origin', 'split', 'eligibility', 'unknowns',
  ];
  const lines = [headers.join(',')];
  for (const record of records) {
    const label = record.label || {};
    const classification = record.dataset_classification || {};
    lines.push([
      record.schema, record.record_kind, record.batch_id, record.experiment_id, record.item_id,
      record.group_id, record.variant_id, record.output?.revision_id, record.output?.content_hash,
      label.kind, label.label, label.skipped === true, (label.tags || []).join(';'), label.comment,
      label.labeled_at, label.labeled_by, classification.origin, classification.split,
      classification.eligibility, (record.unknowns || []).join(';'),
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

/**
 * Route handler. Returns null for any non-evaluation route so the caller can fall
 * through to the rest of the API unchanged.
 */
export async function handleEvaluationApi(
  request: Request,
  ctx: { db: Db; principal: Principal; agent: Principal | null; url: URL; route: string; env?: any },
): Promise<Response | null> {
  const { db, principal, url, route } = ctx;
  if (!db) return null;
  if (route !== '/evaluation' && !route.startsWith('/evaluation/')) return null;

  // Two reads must work while the gate is off: the UI needs to know whether to
  // show the Evaluation filter at all, and a human must be able to turn it on.
  const gateBypass = route === '/evaluation/status' || route === '/evaluation/enabled';
  if (!gateBypass && !(await evaluationEnabled(db, principal.workspaceId))) {
    return bad('evaluation_disabled', 404);
  }

  // ---- feature gate -------------------------------------------------------
  if (route === '/evaluation/status' && request.method === 'GET') {
    const enabled = await evaluationEnabled(db, principal.workspaceId);
    if (!enabled) return ok({ enabled: false, counts: { pending: 0, completed: 0, total: 0 }, batches: [] });
    const summary: any = await evaluationSummary(db, principal);
    if (summary.error) return fail(summary);
    return ok({ enabled: true, ...summary });
  }
  if (route === '/evaluation/enabled' && (request.method === 'PUT' || request.method === 'POST')) {
    if (!canAdmin(principal)) return bad('human_only', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const declared = bodyOf(body, 'workspaceId', 'workspace_id');
    if (declared && String(declared) !== principal.workspaceId) return bad('workspace_mismatch', 403);
    if (typeof body?.enabled !== 'boolean') return bad('enabled_required');
    const result: any = await setEvaluationEnabled(db, principal.workspaceId, body.enabled);
    return result.error ? fail(result) : ok(result);
  }
  // Everything below requires a workspace where evaluation is enabled; the bypass
  // routes above already returned.
  if (route === '/evaluation/status' || route === '/evaluation/enabled') {
    return bad('method_not_allowed', 405);
  }

  // ---- tag catalog (stable machine ids; unknown ids are refused) ----------
  if (route === '/evaluation/tags' && request.method === 'GET') {
    return ok(feedbackTagCatalog());
  }

  // ---- batches ------------------------------------------------------------
  if (route === '/evaluation/batches' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result: any = await createEvaluationBatch(db, principal, {
      clientBatchId: String(bodyOf(body, 'clientBatchId', 'client_batch_id') || ''),
      experimentId: bodyOf(body, 'experimentId', 'experiment_id') ?? null,
      name: body.name,
      origin: bodyOf(body, 'origin', 'origin'),
      splitStrategy: bodyOf(body, 'splitStrategy', 'split_strategy'),
      holdoutLocked: bodyOf(body, 'holdoutLocked', 'holdout_locked') === true,
      blind: body.blind !== false,
      datasetClassification: bodyOf(body, 'datasetClassification', 'dataset_classification'),
      priority: body.priority ?? bodyOf(body, 'presentationPriority', 'presentation_priority') ?? null,
    });
    if (result.error) return fail(result);
    return ok({
      batch_id: result.batch.id,
      batch: result.batch,
      duplicate: result.duplicate,
    }, result.duplicate ? 200 : 201);
  }

  const batchOne = route.match(/^\/evaluation\/batches\/([^/]+)$/);
  if (batchOne && request.method === 'GET') {
    const result: any = await getEvaluationBatch(db, principal, decodeURIComponent(batchOne[1]));
    return result.error ? fail(result) : ok(result);
  }

  const batchItems = route.match(/^\/evaluation\/batches\/([^/]+)\/items$/);
  if (batchItems && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result: any = await submitEvaluationItem(db, principal, decodeURIComponent(batchItems[1]), {
      clientItemId: String(bodyOf(body, 'clientItemId', 'client_item_id') || ''),
      groupId: bodyOf(body, 'groupId', 'group_id') ?? null,
      variantId: bodyOf(body, 'variantId', 'variant_id') ?? null,
      outputObjectId: bodyOf(body, 'outputObjectId', 'output_object_id') ?? null,
      outputRevisionId: bodyOf(body, 'outputRevisionId', 'output_revision_id') ?? null,
      outputText: bodyOf(body, 'outputText', 'output_text') ?? null,
      datasetClassification: bodyOf(body, 'datasetClassification', 'dataset_classification'),
      executionId: bodyOf(body, 'executionId', 'execution_id') ?? null,
      orderToken: bodyOf(body, 'orderToken', 'order_token') ?? null,
    });
    if (result.error) return fail(result);
    return ok({ item_id: result.item.id, item: result.item, duplicate: result.duplicate },
      result.duplicate ? 200 : 201);
  }

  const batchPairs = route.match(/^\/evaluation\/batches\/([^/]+)\/pairs$/);
  if (batchPairs && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result: any = await submitEvaluationPair(db, principal, decodeURIComponent(batchPairs[1]), {
      clientPairId: String(bodyOf(body, 'clientPairId', 'client_pair_id') || ''),
      itemAId: String(bodyOf(body, 'itemAId', 'item_a_id') || ''),
      itemBId: String(bodyOf(body, 'itemBId', 'item_b_id') || ''),
      groupId: bodyOf(body, 'groupId', 'group_id') ?? null,
      orderSeed: bodyOf(body, 'orderSeed', 'order_seed') ?? null,
    });
    if (result.error) return fail(result);
    return ok({ pair_id: result.pair.id, pair: result.pair, duplicate: result.duplicate },
      result.duplicate ? 200 : 201);
  }

  const batchSplits = route.match(/^\/evaluation\/batches\/([^/]+)\/splits$/);
  if (batchSplits && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result: any = await applyEvaluationSplits(db, principal, decodeURIComponent(batchSplits[1]), {
      strategy: String(bodyOf(body, 'strategy', 'strategy') || 'explicit'),
      assignments: body.assignments,
      cuts: body.cuts,
      default_split: bodyOf(body, 'defaultSplit', 'default_split'),
      ratios: body.ratios,
    });
    return result.error ? fail(result) : ok(result);
  }

  const batchResume = route.match(/^\/evaluation\/batches\/([^/]+)\/resume$/);
  if (batchResume && (request.method === 'GET' || request.method === 'POST')) {
    const result: any = await resumeEvaluationImport(db, principal, decodeURIComponent(batchResume[1]));
    return result.error ? fail(result) : ok(result);
  }

  // ---- blind grading queue ------------------------------------------------
  if (route === '/evaluation/pending' && request.method === 'GET') {
    const batchId = url.searchParams.get('batch_id') || url.searchParams.get('batchId') || url.searchParams.get('batch');
    if (!batchId) return bad('batch_id_required');
    const result: any = await listPendingEvaluation(db, principal, {
      batchId,
      limit: limitOf(url),
      cursor: url.searchParams.get('cursor'),
    });
    return result.error ? fail(result) : ok(result);
  }
  if (route === '/evaluation/completed' && request.method === 'GET') {
    const batchId = url.searchParams.get('batch_id') || url.searchParams.get('batchId') || url.searchParams.get('batch');
    if (!batchId) return bad('batch_id_required');
    const result: any = await listCompletedEvaluation(db, principal, {
      batchId,
      limit: limitOf(url),
      cursor: url.searchParams.get('cursor'),
    });
    return result.error ? fail(result) : ok(result);
  }

  // ---- labels -------------------------------------------------------------
  const itemLabels = route.match(/^\/evaluation\/items\/([^/]+)\/labels$/);
  if (itemLabels && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const tags = validateTags(body.tags);
    if (tags.error) return bad(tags.error, 400, tags);
    const result: any = await submitEvaluationLabel(db, principal,
      { kind: 'item', id: decodeURIComponent(itemLabels[1]) }, {
        label: String(bodyOf(body, 'label', 'label') || ''),
        tags: tags.tags,
        comment: body.comment,
        idempotencyKey: bodyOf(body, 'idempotencyKey', 'idempotency_key') ?? null,
      });
    if (result.error) return fail(result);
    return ok({ label_id: result.label.id, label: result.label, duplicate: result.duplicate },
      result.duplicate ? 200 : 201);
  }

  const pairLabels = route.match(/^\/evaluation\/pairs\/([^/]+)\/labels$/);
  if (pairLabels && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const pairId = decodeURIComponent(pairLabels[1]);
    let label = String(bodyOf(body, 'label', 'choice') || '');
    // The grading surface only knows displayed position. Translate it here; the
    // secret A/B mapping never leaves the server.
    if (label === 'prefer_left' || label === 'prefer_right') {
      const resolved: any = await resolvePairedChoice(db, principal, pairId,
        label === 'prefer_left' ? 'left' : 'right');
      if (resolved.error) return fail(resolved);
      label = resolved.label;
    }
    const tags = validateTags(body.tags);
    if (tags.error) return bad(tags.error, 400, tags);
    const result: any = await submitEvaluationLabel(db, principal,
      { kind: 'pair', id: pairId }, {
        label,
        tags: tags.tags,
        comment: bodyOf(body, 'comment', 'comment'),
        idempotencyKey: bodyOf(body, 'idempotencyKey', 'idempotency_key') ?? null,
      });
    if (result.error) {
      if (result.error === 'invalid_label') return bad(result.error, 400, { allowed: PAIRED_LABELS });
      return fail(result);
    }
    return ok({ label_id: result.label.id, label: result.label, duplicate: result.duplicate },
      result.duplicate ? 200 : 201);
  }

  // ---- export -------------------------------------------------------------
  if (route === '/evaluation/export' && request.method === 'GET') {
    const batchId = url.searchParams.get('batch_id') || url.searchParams.get('batchId') || url.searchParams.get('batch');
    if (!batchId) return bad('batch_id_required');
    const format = String(url.searchParams.get('format') || 'json').toLowerCase();
    if (!['json', 'jsonl', 'ndjson', 'csv'].includes(format)) return bad('unsupported_format');
    const result: any = await exportEvaluation(db, principal, {
      batchId,
      split: url.searchParams.get('split'),
      justification: url.searchParams.get('justification'),
      dataset: url.searchParams.get('dataset') === 'diagnostic' ? 'diagnostic' : 'human-preference',
      includeBehavioral: url.searchParams.get('include_behavioral') === '1'
        || url.searchParams.get('includeBehavioral') === '1',
      limit: Number(url.searchParams.get('limit') || 10000),
    });
    if (result.error) return fail(result);
    if (format === 'jsonl' || format === 'ndjson') {
      const text = result.records.map((record: any) => JSON.stringify(record)).join('\n')
        + (result.records.length ? '\n' : '');
      return new Response(text, {
        status: 200,
        headers: {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="${batchId}.labels.jsonl"`,
          'cache-control': 'no-store',
        },
      });
    }
    if (format === 'csv') {
      return new Response(toCsv(result.records), {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${batchId}.labels.csv"`,
          'cache-control': 'no-store',
        },
      });
    }
    return ok({ ...result, schema: result.schema || EVALUATION_EXPORT_SCHEMA });
  }

  return bad('not_found', 404);
}
