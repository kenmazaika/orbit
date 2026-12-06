// Feedback semantics for the Feed and Inbox surfaces (FB-1 `orbit.feedback/v1`).
//
// The controls are thin: this module owns the rules that are easy to get wrong and
// worth testing outside a browser —
//
//   * which tags are verdicts and which are optional reasons;
//   * the exact target identity a rating must carry (revision id for a dispatch,
//     object id + content hash for a revisionless inbox projection);
//   * how an immutable rating chain (rating → correction → withdrawal) collapses to
//     the one live state a card should render;
//   * the POST body for a first rating, a change of mind, and a withdrawal.
//
// Machine ids are the contract (`worker/objects/feedback.ts`); labels are only for
// people and may change without touching stored ratings.

export const VERDICTS = Object.freeze([
  { id: 'fb.usefulness.useful', verdict: 'useful', label: 'Useful' },
  { id: 'fb.usefulness.not_useful', verdict: 'not_useful', label: 'Not useful' },
]);

// The brief's reason vocabulary, grouped by the verdict it can explain. A reason
// without a verdict would be a judgement with no direction, so the picker only
// offers the reasons that belong to the chosen verdict.
export const REASONS = Object.freeze({
  useful: Object.freeze([
    { id: 'fb.novelty.new_to_me', label: 'New to me' },
    { id: 'fb.relevance.relevant_now', label: 'Relevant right now' },
    { id: 'fb.actionability.actionable', label: 'Actionable' },
    { id: 'fb.impact.changed_thinking', label: 'Changed my thinking' },
    { id: 'fb.impact.saved_time', label: 'Saved me time' },
    { id: 'fb.quality.well_researched', label: 'Well researched' },
  ]),
  not_useful: Object.freeze([
    { id: 'fb.novelty.already_knew', label: 'Already knew this' },
    { id: 'fb.scope.too_generic', label: 'Too generic' },
    { id: 'fb.relevance.not_relevant', label: 'Not relevant' },
    { id: 'fb.timing.wrong_timing', label: 'Wrong timing' },
    { id: 'fb.effort.not_worth_effort', label: 'Not worth the effort' },
    { id: 'fb.correctness.incorrect', label: 'Incorrect' },
    { id: 'fb.repetition.repetitive', label: 'Repetitive' },
    { id: 'fb.length.too_long', label: 'Too long' },
  ]),
});

const VERDICT_BY_ID = new Map(VERDICTS.map((v) => [v.id, v]));
const REASON_BY_ID = new Map(
  [...REASONS.useful, ...REASONS.not_useful].map((r) => [r.id, r]),
);

export const EMPTY_STATE = Object.freeze({
  id: null, verdict: null, reasons: Object.freeze([]), comment: '', withdrawn: true,
});

/** The verdict tag in a tag list, or null when the rating only carries reasons/comment. */
export function verdictOf(tags) {
  for (const tag of Array.isArray(tags) ? tags : []) {
    const found = VERDICT_BY_ID.get(String(tag));
    if (found) return found.verdict;
  }
  return null;
}

/** Reason tags (in catalogue order), excluding the verdict. Unknown ids are ignored. */
export function reasonsOf(tags) {
  const present = new Set((Array.isArray(tags) ? tags : []).map(String));
  return [...REASON_BY_ID.keys()].filter((id) => present.has(id));
}

/** Stable key for a feedback target: one live state per exact revision shown. */
export function targetKey(target) {
  if (!target) return '';
  if (target.revisionId) return `rev:${target.revisionId}`;
  if (target.objectId) return `obj:${target.objectId}`;
  return '';
}

/**
 * A Feed row is rateable only against the revision the list rendered. Without a
 * revision id there is nothing exact to attach to, so the control is simply absent.
 */
export function targetFromFeedRow(row) {
  if (!row || !row.revisionId) return null;
  return {
    objectId: row.id || null,
    revisionId: row.revisionId,
    contentHash: row.contentHash || null,
  };
}

/**
 * A revisionless inbox projection is rateable against its object id plus the content
 * hash of the projection. A projection with no declared hash cannot be pinned, so it
 * is not offered for rating rather than rated against a guess.
 */
export function targetFromInboxItem(item) {
  if (!item) return null;
  const objectId = item.object_id || item.objectId || item.id || null;
  const contentHash = item.content_hash || item.contentHash || null;
  if (!objectId || !contentHash) return null;
  return { objectId, revisionId: item.revision_id || null, contentHash };
}

/**
 * Collapse a rating history into the live state per target.
 *
 * Ratings are immutable: changing your mind appends a `correction`, withdrawing
 * appends a `withdrawal`, and the superseded row is marked. Rows arrive newest first
 * (the API is queried with `order=desc`), so the first row that is not superseded is
 * the current judgement. A withdrawal is a live row too — it means "no current
 * judgement", not "forget this happened".
 */
export function liveRatings(ratings) {
  const out = new Map();
  for (const row of Array.isArray(ratings) ? ratings : []) {
    const key = targetKey({
      revisionId: row.target_revision_id || null,
      objectId: row.target_object_id || null,
    });
    if (!key || row.superseded_by) continue;
    if (out.has(key)) continue;
    out.set(key, ratingView(row));
  }
  return out;
}

export function ratingView(row) {
  if (!row) return EMPTY_STATE;
  const tags = Array.isArray(row.tags) ? row.tags : [];
  return {
    id: row.id || null,
    verdict: verdictOf(tags),
    reasons: reasonsOf(tags),
    comment: String(row.comment || ''),
    withdrawn: row.withdrawn === true,
  };
}

/** True when a rating chain exists but its live row is a withdrawal. */
export function isWithdrawn(state) {
  return Boolean(state && state.id && state.withdrawn);
}

/**
 * Build the POST body for the current judgement.
 *
 * - no `previousId` → a first rating;
 * - `withdrawn` → a withdrawal that supersedes the previous rating;
 * - otherwise → a correction that supersedes the previous rating.
 *
 * Returns null when there is nothing to record (no verdict, no reason, no comment).
 */
export function buildRatingBody({
  target, verdict = null, reasons = [], comment = '', previousId = null,
  withdrawn = false, idempotencyKey,
}) {
  if (!target) return null;
  if (verdict && verdict !== 'useful' && verdict !== 'not_useful') return null;
  const verdictTag = verdict === 'useful'
    ? 'fb.usefulness.useful'
    : verdict === 'not_useful' ? 'fb.usefulness.not_useful' : null;
  const allowed = verdict ? new Set(REASONS[verdict].map((r) => r.id)) : new Set([...REASON_BY_ID.keys()]);
  const picked = [...new Set(reasons)].filter((id) => allowed.has(id) && REASON_BY_ID.has(id));
  const note = String(comment || '').trim().slice(0, 4000);

  if (!withdrawn && !verdictTag && picked.length === 0 && !note) return null;
  if (withdrawn && !previousId) return null;

  const body = {
    targetObjectId: target.objectId || undefined,
    targetRevisionId: target.revisionId || undefined,
    contentHash: target.contentHash || undefined,
    tags: withdrawn ? [] : [...(verdictTag ? [verdictTag] : []), ...picked],
    comment: note,
    feedbackKind: withdrawn ? 'withdrawal' : previousId ? 'correction' : 'rating',
    withdrawn: Boolean(withdrawn),
  };
  if (previousId) body.corrects = previousId;
  if (idempotencyKey) body.idempotencyKey = idempotencyKey;
  return body;
}

/** Whether a candidate body would change what is stored (avoids no-op corrections). */
export function sameJudgement(state, { verdict = null, reasons = [], comment = '' }) {
  if (!state || !state.id || state.withdrawn) return false;
  const a = [...state.reasons].sort().join(',');
  const b = [...reasons].sort().join(',');
  return (state.verdict || null) === (verdict || null)
    && a === b
    && String(state.comment || '').trim() === String(comment || '').trim();
}

/** Short human summary used in the card's quiet status line. */
export function feedbackSummary(state) {
  if (!state || !state.id || state.withdrawn) return '';
  const label = state.verdict === 'useful' ? 'Useful'
    : state.verdict === 'not_useful' ? 'Not useful' : 'Noted';
  return state.comment || state.reasons.length ? `${label} · details added` : label;
}
