// Immutable feedback ratings (FB-1 `orbit.feedback/v1`).
//
// A rating is not a feedback request. `submitFeedback` asks the agent to change the
// document; a rating records that a person judged one exact revision. Ratings are
// immutable, bind to `target_revision_id` + `target_revision_number` + `content_hash`,
// and preserve history: a changed mind is a new correction row, never an edit.
//
// Subjective usefulness and verifiable correctness are separate tag dimensions and
// are never collapsed into one score.

import { first, all, run, type Db } from './repo.ts';
import { nowIso, uuid, json, clampText, KINDS } from './types.ts';
import type { Principal } from './service.ts';
import { createObject } from './service.ts';
import { classify } from './dataset.ts';

export const FEEDBACK_TAGS_VERSION = 'feedback_tags/v1';

type FeedbackTag = { id: string; label: string; dimension: string; polarity: string; applies_to: string[] };

const tag = (id: string, label: string, dimension: string, polarity: 'positive' | 'negative' | 'neutral'): FeedbackTag => ({
  id, label, dimension, polarity, applies_to: ['revision', 'execution'],
});

// Stable machine ids. Human labels may change; ids may not. The first block is the
// FB-1 core catalog; the second block is the Feed/Inbox reason vocabulary from the
// product brief. Both share one version because no rating is stored yet.
export const FEEDBACK_TAGS: FeedbackTag[] = Object.freeze([
  tag('fb.usefulness.useful', 'Useful', 'usefulness', 'positive'),
  tag('fb.usefulness.not_useful', 'Not useful', 'usefulness', 'negative'),
  tag('fb.usefulness.unsure', 'Unsure', 'usefulness', 'neutral'),
  tag('fb.correctness.correct', 'Correct', 'correctness', 'positive'),
  tag('fb.correctness.incorrect', 'Incorrect', 'correctness', 'negative'),
  tag('fb.correctness.missing_evidence', 'Missing evidence', 'correctness', 'negative'),
  tag('fb.correctness.unverifiable', 'Could not verify', 'correctness', 'neutral'),
  tag('fb.scope.too_broad', 'Too broad', 'scope', 'negative'),
  tag('fb.scope.too_narrow', 'Too narrow', 'scope', 'negative'),
  // Product vocabulary from the Feed/Inbox brief. "Too generic" is kept distinct from
  // "Too broad": a broad claim can still be specific, a generic one cannot.
  tag('fb.scope.too_generic', 'Too generic', 'scope', 'negative'),

  tag('fb.novelty.new_to_me', 'New to me', 'novelty', 'positive'),
  tag('fb.novelty.already_knew', 'Already knew this', 'novelty', 'negative'),
  tag('fb.relevance.relevant_now', 'Relevant right now', 'relevance', 'positive'),
  tag('fb.relevance.not_relevant', 'Not relevant', 'relevance', 'negative'),
  tag('fb.actionability.actionable', 'Actionable', 'actionability', 'positive'),
  tag('fb.impact.changed_thinking', 'Changed my thinking', 'impact', 'positive'),
  tag('fb.impact.saved_time', 'Saved me time', 'impact', 'positive'),
  tag('fb.quality.well_researched', 'Well researched', 'quality', 'positive'),
  tag('fb.timing.wrong_timing', 'Wrong timing', 'timing', 'negative'),
  tag('fb.effort.not_worth_effort', 'Not worth the effort', 'effort', 'negative'),
  tag('fb.repetition.repetitive', 'Repetitive', 'repetition', 'negative'),
  tag('fb.length.too_long', 'Too long', 'length', 'negative'),
]);

const TAGS_BY_ID = new Map(FEEDBACK_TAGS.map((entry) => [entry.id, entry]));

export function feedbackTagCatalog() {
  return { version: FEEDBACK_TAGS_VERSION, tags: FEEDBACK_TAGS };
}

export function feedbackTag(id: string) {
  return TAGS_BY_ID.get(String(id)) || null;
}

/** Unknown ids are rejected, never silently dropped. */
export function validateTags(tags: any) {
  if (tags === undefined || tags === null) return { tags: [] as string[] };
  if (!Array.isArray(tags)) return { error: 'tags_must_be_array' as const };
  if (tags.length > 12) return { error: 'too_many_tags' as const };
  const clean: string[] = [];
  for (const raw of tags) {
    const id = String(raw || '');
    if (!TAGS_BY_ID.has(id)) return { error: 'unknown_tag' as const, tag: id };
    if (!clean.includes(id)) clean.push(id);
  }
  return { tags: clean };
}

function classificationFor(targetProvenance: any) {
  const base = targetProvenance?.dataset_classification || {};
  const completeness = targetProvenance?.provenance_completeness || 'unknown';
  return classify({
    origin: base.origin,
    label_kind: 'explicit-human-evaluation',
    split: base.split,
    group_id: base.group_id,
  }, { provenanceCompleteness: completeness });
}

async function resolveTarget(db: Db, principal: Principal, input: {
  targetObjectId?: string | null; targetRevisionId?: string | null; contentHash?: string | null;
}) {
  if (input.targetRevisionId) {
    const revision: any = await first(db,
      `SELECT r.id, r.object_id, r.number, r.content_hash, r.provenance_json, o.title
         FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id
        WHERE r.id = ? AND o.workspace_id = ? AND o.deleted_at IS NULL`,
      input.targetRevisionId, principal.workspaceId);
    if (!revision) return { error: 'unknown_revision' as const };
    if (input.targetObjectId && input.targetObjectId !== revision.object_id) {
      return { error: 'target_mismatch' as const };
    }
    return {
      objectId: revision.object_id, revisionId: revision.id, revisionNumber: revision.number,
      contentHash: revision.content_hash, provenance: json(revision.provenance_json, null),
    };
  }

  const objectId = String(input.targetObjectId || '');
  if (!objectId) return { error: 'target_required' as const };
  const object: any = await first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
    objectId, principal.workspaceId);
  if (!object) return { error: 'unknown_object' as const };
  if (object.current_revision_id) {
    const revision: any = await first(db,
      'SELECT id, number, content_hash, provenance_json FROM obj_revisions WHERE id = ? AND object_id = ?',
      object.current_revision_id, objectId);
    if (revision) {
      return {
        objectId, revisionId: revision.id, revisionNumber: revision.number,
        contentHash: revision.content_hash, provenance: json(revision.provenance_json, null),
      };
    }
  }
  // Revision-less legacy objects (for example an inbox projection) can still be
  // rated against the content hash they were projected from, but only when the
  // caller supplies it explicitly and it matches the stored projection. We never
  // infer a revision that does not exist.
  const data = json(object.data_json, {});
  const declaredHash = String(input.contentHash || '');
  const storedHash = data.source_hash || data.content_hash || '';
  if (!declaredHash) return { error: 'revision_required' as const };
  if (storedHash && declaredHash !== storedHash) return { error: 'content_hash_mismatch' as const };
  if (!storedHash) return { error: 'content_hash_unverified' as const };
  return {
    objectId, revisionId: null, revisionNumber: null,
    contentHash: declaredHash, provenance: null,
  };
}

export function feedbackRatingView(row: any) {
  const data = row?.data_json ? json(row.data_json, {}) : (row?.data || {});
  return {
    id: row.id,
    object_id: row.object_id ?? row.id,
    kind: row.kind || KINDS.feedbackRating,
    created_at: row.created_at,
    ...data,
  };
}

/**
 * Create an immutable rating on the exact revision (or verified content hash) the
 * person evaluated.
 */
export async function createFeedbackRating(db: Db, principal: Principal, input: {
  targetObjectId?: string | null; targetRevisionId?: string | null; contentHash?: string | null;
  tags?: string[]; comment?: string; feedbackKind?: string; corrects?: string | null;
  withdrawn?: boolean; idempotencyKey?: string | null; labeledBy?: string; labeledAt?: string;
}) {
  if (principal.kind !== 'user') return { error: 'human_only' as const };

  const kind = String(input.feedbackKind || 'rating');
  if (!['rating', 'correction', 'withdrawal'].includes(kind)) return { error: 'unknown_feedback_kind' as const };
  const isCorrection = kind === 'correction' || kind === 'withdrawal';
  if (isCorrection && !input.corrects) return { error: 'corrections_require_corrects' as const };
  if (!isCorrection && input.corrects) return { error: 'corrects_requires_correction_kind' as const };

  const tagsResult = validateTags(input.tags);
  if ('error' in tagsResult) return tagsResult;
  const tags = tagsResult.tags;
  const comment = clampText(input.comment || '', 4000);
  const withdrawn = kind === 'withdrawal' || input.withdrawn === true;

  const target = await resolveTarget(db, principal, input);
  if ('error' in target) return target;

  const idempotencyKey = String(input.idempotencyKey || '').trim();
  const externalId = idempotencyKey ? `rating:${idempotencyKey}` : `rating:${uuid()}`;
  const existing: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL',
    principal.workspaceId, KINDS.feedbackRating, externalId);
  if (existing) {
    const data = json(existing.data_json, {});
    if (data.target_object_id !== target.objectId
      || (data.target_revision_id || null) !== (target.revisionId || null)
      || data.content_hash !== target.contentHash) {
      return { error: 'idempotency_conflict' as const };
    }
    return { rating: feedbackRatingView(existing), duplicate: true };
  }

  let corrected: any = null;
  if (isCorrection) {
    corrected = await first(db,
      'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
      String(input.corrects), principal.workspaceId, KINDS.feedbackRating);
    if (!corrected) return { error: 'unknown_corrected_rating' as const };
    const data = json(corrected.data_json, {});
    if (data.superseded_by) return { error: 'already_superseded' as const, superseded_by: data.superseded_by };
    if (data.target_object_id !== target.objectId
      || (data.target_revision_id || null) !== (target.revisionId || null)
      || data.content_hash !== target.contentHash) {
      return { error: 'correction_target_mismatch' as const };
    }
  }
  if (!tags.length && !comment.trim() && !withdrawn) return { error: 'rating_requires_tag_or_comment' as const };

  const at = input.labeledAt || nowIso();
  const data = {
    target_object_id: target.objectId,
    target_revision_id: target.revisionId,
    target_revision_number: target.revisionNumber,
    content_hash: target.contentHash,
    execution_id: target.provenance?.execution_id || null,
    feedback_kind: isCorrection ? 'correction' : 'rating',
    withdrawn,
    tags,
    comment,
    labeled_by: input.labeledBy || `human:${principal.id}`,
    labeled_at: at,
    tag_catalog_version: FEEDBACK_TAGS_VERSION,
    label_kind: 'explicit-human-evaluation',
    dataset_classification: classificationFor(target.provenance),
    corrects: isCorrection ? String(input.corrects) : null,
    superseded_by: null,
    binding: target.revisionId ? 'exact-revision' : 'content-hash',
  };

  const created: any = await createObject(db, principal, {
    kind: KINDS.feedbackRating,
    title: `Rating · ${withdrawn ? 'withdrawn' : (feedbackTag(tags[0])?.label || 'comment')}`,
    externalId,
    data,
    createdBy: data.labeled_by,
  });
  if (!created) return { error: 'rating_create_failed' as const };

  await run(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 'targets', '{}', ?) ON CONFLICT(from_object_id, to_object_id, relation) DO NOTHING`,
    uuid(), principal.workspaceId, created.id, target.objectId, at);
  if (target.revisionId) {
    await run(db,
      `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'references', '{}', ?) ON CONFLICT(from_object_id, to_object_id, relation) DO NOTHING`,
      uuid(), principal.workspaceId, created.id, target.revisionId, at);
  }
  if (isCorrection) {
    await run(db,
      `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'corrects', '{}', ?) ON CONFLICT(from_object_id, to_object_id, relation) DO NOTHING`,
      uuid(), principal.workspaceId, created.id, corrected.id, at);
    const correctedData = json(corrected.data_json, {});
    await run(db,
      'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      JSON.stringify({ ...correctedData, superseded_by: created.id, superseded_at: at }),
      at, corrected.id, principal.workspaceId);
  }

  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    `rating_${created.id}`, principal.workspaceId, created.id,
    isCorrection ? 'feedback.corrected' : 'feedback.rating',
    principal.id,
    JSON.stringify({
      rating_id: created.id,
      target_object_id: target.objectId,
      target_revision_id: target.revisionId,
      content_hash: target.contentHash,
      corrects: isCorrection ? corrected.id : null,
      tags,
      withdrawn,
    }), at);

  return { rating: feedbackRatingView(await first(db, 'SELECT * FROM obj_objects WHERE id = ?', created.id)), duplicate: false };
}

/** Full history for one target, newest last. Superseded rows are never hidden. */
export async function listFeedbackRatings(db: Db, principal: Principal, opts: {
  targetObjectId?: string | null; targetRevisionId?: string | null; includeSuperseded?: boolean;
  order?: 'asc' | 'desc'; limit?: number;
} = {}) {
  // Ratings are human judgments. An ordinary agent credential may not read them.
  if (principal.kind !== 'user') return { error: 'human_only' as const, ratings: [] };
  const where = ['workspace_id = ?', 'kind = ?', 'deleted_at IS NULL'];
  const args: any[] = [principal.workspaceId, KINDS.feedbackRating];
  if (opts.targetObjectId) {
    where.push("json_extract(data_json, '$.target_object_id') = ?");
    args.push(opts.targetObjectId);
  }
  if (opts.targetRevisionId) {
    where.push("json_extract(data_json, '$.target_revision_id') = ?");
    args.push(opts.targetRevisionId);
  }
  if (opts.includeSuperseded === false) {
    where.push("json_extract(data_json, '$.superseded_by') IS NULL");
  }
  const limit = Math.min(Math.max(Number(opts.limit || 200), 1), 500);
  // `asc` is the documented history order. `desc` exists so a surface showing the
  // current state of many targets can read the newest rows first and stop.
  const dir = opts.order === 'desc' ? 'DESC' : 'ASC';
  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE ${where.join(' AND ')}
      ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`, ...args, limit);
  return { ratings: rows.map(feedbackRatingView) };
}
