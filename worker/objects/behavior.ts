// Behavioral observations (FB-1 §10.4).
//
// Actions people take are recorded as raw, append-only `obj_events` rows. They are
// observations, not preference labels, and are never converted into one. A future
// system may reinterpret the raw stream; Orbit must not bake today's interpretation
// into it.
//
// What these signals explicitly do NOT mean is part of the contract, not a comment.

import { first, all, run, type Db } from './repo.ts';
import { nowIso, uuid, json } from './types.ts';
import type { Principal } from './service.ts';

export const BEHAVIORAL_LABEL_KIND = 'behavioral-observation';

export const BEHAVIOR_SIGNALS = Object.freeze({
  marked_read: {
    means: 'The person opened or explicitly marked the item as read.',
    does_not_mean: 'Negative judgment. Reading is attention, not dislike.',
  },
  clicked: {
    means: 'The person opened a link or expanded the item.',
    does_not_mean: 'The item was useful. A click is attention, not endorsement.',
  },
  moved_to_work: {
    means: 'The person moved the item into Work.',
    does_not_mean: 'The originating recommendation was good. The person may have moved it to investigate or refute it.',
  },
  completed_work: {
    means: 'Work related to the item was completed.',
    does_not_mean: 'The originating recommendation was good. The work may have been independent or corrective.',
  },
  dismissed: {
    means: 'The person dismissed the recommendation or item.',
    does_not_mean: 'The item was wrong or useless. Dismissal is ambiguous (timing, duplication, already known).',
  },
  feedback_given: {
    means: 'The person submitted explicit feedback or a rating on the exact revision.',
    does_not_mean: 'The behavioral event itself is the label. The explicit rating is the label; this event only says it happened.',
  },
  follow_up_requested: {
    means: 'The person asked for a follow-up or more detail.',
    does_not_mean: 'The original item was incomplete or bad. It may have been useful enough to continue.',
  },
  revisited: {
    means: 'The person returned to the item or one of its findings.',
    does_not_mean: 'Endorsement. Revisiting is attention and may be re-checking a doubt.',
  },
  // S07 dispatch read (Sun Wukong R6): recorded once per signed-in human browser
  // session when a published Dispatch detail is opened in the Feed. Never posted by
  // an agent principal, the Bridge, a background job or a plain Feed list render.
  dispatch_read: {
    means: 'A signed-in person opened this published Dispatch in the Feed (one observation per browser session; reloads and repeated renders in that session add nothing).',
    does_not_mean: 'The Dispatch was fully read, understood or found useful. Opening is attention, not endorsement, and a missing event does not prove the person never saw it (session may have been recorded earlier, or the signal may predate deployment).',
  },
});

export const BEHAVIOR_ASSERTIONS = Object.freeze({
  mark_as_read_is_not_negative: true,
  no_interaction_is_not_negative: true,
  click_is_not_usefulness: true,
  completed_work_does_not_prove_recommendation: true,
  unread_item_may_never_have_been_seen: true,
  behavioral_event_is_never_a_preference_label: true,
});

export function behaviorSignal(signal: string) {
  return BEHAVIOR_SIGNALS[String(signal)] || null;
}

/**
 * Record one raw behavioral observation. Never writes a rating or evaluation label.
 */
export async function recordBehavioralEvent(db: Db, principal: Principal, input: {
  signal: string; objectId?: string | null; revisionId?: string | null;
  source?: string; at?: string; metadata?: any; idempotencyKey?: string | null;
  provenance?: any;
}) {
  const signal = String(input.signal || '');
  const descriptor = behaviorSignal(signal);
  if (!descriptor) return { error: 'unknown_behavior_signal' as const };

  let objectId = input.objectId ? String(input.objectId) : null;
  let revisionId = input.revisionId ? String(input.revisionId) : null;
  let revisionNumber = null;
  let contentHash = null;

  if (revisionId) {
    const revision: any = await first(db,
      `SELECT r.id, r.object_id, r.number, r.content_hash
         FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id
        WHERE r.id = ? AND o.workspace_id = ? AND o.deleted_at IS NULL`,
      revisionId, principal.workspaceId);
    if (!revision) return { error: 'unknown_revision' as const };
    if (objectId && objectId !== revision.object_id) return { error: 'target_mismatch' as const };
    objectId = revision.object_id;
    revisionNumber = revision.number;
    contentHash = revision.content_hash;
  } else if (objectId) {
    const object: any = await first(db,
      'SELECT id, current_revision_id FROM obj_objects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
      objectId, principal.workspaceId);
    if (!object) return { error: 'unknown_object' as const };
    if (object.current_revision_id) {
      const revision: any = await first(db,
        'SELECT id, number, content_hash FROM obj_revisions WHERE id = ? AND object_id = ?',
        object.current_revision_id, objectId);
      if (revision) {
        revisionId = revision.id;
        revisionNumber = revision.number;
        contentHash = revision.content_hash;
      }
    }
  } else {
    return { error: 'object_required' as const };
  }

  const at = input.at || nowIso();
  const id = input.idempotencyKey ? `behavior:${String(input.idempotencyKey)}` : uuid();
  const payload = {
    signal,
    object_id: objectId,
    revision_id: revisionId,
    revision_number: revisionNumber,
    content_hash: contentHash,
    source: String(input.source || 'ui'),
    at,
    label_kind: BEHAVIORAL_LABEL_KIND,
    is_preference_label: false,
    meaning: descriptor.means,
    does_not_mean: descriptor.does_not_mean,
    metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
    provenance: input.provenance ?? null,
  };
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    id, principal.workspaceId, objectId, `behavior.${signal}`,
    principal.id, JSON.stringify(payload), at);

  return { event: { id, type: `behavior.${signal}`, ...payload }, duplicate: false };
}

export async function listBehavioralEvents(db: Db, principal: Principal, opts: {
  objectId?: string | null; revisionId?: string | null; signal?: string | null; limit?: number;
} = {}) {
  const where = ['workspace_id = ?', "type LIKE 'behavior.%'"];
  const args: any[] = [principal.workspaceId];
  if (opts.objectId) { where.push('object_id = ?'); args.push(opts.objectId); }
  if (opts.revisionId) { where.push("json_extract(payload_json, '$.revision_id') = ?"); args.push(opts.revisionId); }
  if (opts.signal) { where.push('type = ?'); args.push(`behavior.${opts.signal}`); }
  const limit = Math.min(Math.max(Number(opts.limit || 200), 1), 1000);
  const rows = await all(db,
    `SELECT id, object_id, type, actor, payload_json, created_at FROM obj_events
      WHERE ${where.join(' AND ')}
      ORDER BY created_at ASC, id ASC LIMIT ?`, ...args, limit);
  const events = rows.map((row: any) => ({ id: row.id, type: row.type, actor: row.actor, created_at: row.created_at, ...json(row.payload_json, {}) }));
  return { events };
}
