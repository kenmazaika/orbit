// Dataset classification, eligibility, grouping and split planning.
//
// Contract: DS-1 `orbit.dataset/v1`.
//
// Three things are deliberately orthogonal and must never be collapsed into one
// string: where the data came from (`origin`), who judged it (`label_kind`), and
// whether/where it may be used (`eligibility`, `split`).
//
// The computed `eligibility` is the *human-preference dataset* eligibility. That is
// the strict, safety-critical reading: an output that has not been judged by a human
// is not eligible for a human-preference dataset even though a human may grade it.
// Test/VM/synthetic outputs therefore cannot become training evidence by passing
// through a grading queue.

import { sha256 } from './types.ts';

export const DATASET_SCHEMA = 'orbit.dataset/v1';

// Where the data came from. `unknown` is the explicit absent value; it is never
// replaced with `organic`.
export const ORIGINS = Object.freeze([
  'organic',
  'experimental',
  'historical-import',
  'onboarding-demo',
  'synthetic-fixture',
  'planted-degradation',
  'duplicate-retry',
]);
export const ORIGIN_VALUES = Object.freeze([...ORIGINS, 'unknown']);

export const LABEL_KINDS = Object.freeze([
  'explicit-human-evaluation',
  'model-judge',
  'behavioral-observation',
  'synthetic',
  'unknown',
]);

export const ELIGIBILITY_STATES = Object.freeze(['eligible', 'ineligible', 'held-out']);
export const SPLITS = Object.freeze(['train', 'validation', 'test', 'holdout', 'unassigned']);

export const ELIGIBILITY_REASONS = Object.freeze([
  'synthetic',
  'degradation',
  'demo',
  'duplicate',
  'no_human_label',
  'missing_provenance',
  'held_out',
  'author_requested',
  'consent_missing',
]);

// Origins a real human-preference dataset may draw from.
export const HUMAN_PREFERENCE_ORIGINS = Object.freeze(['organic', 'historical-import', 'experimental']);

// Origins that must never be selected as ordinary human-preference context.
export const EXCLUDED_ORIGINS = Object.freeze([
  'synthetic-fixture',
  'planted-degradation',
  'onboarding-demo',
  'duplicate-retry',
]);

const SYNTHETIC_REASON = Object.freeze({
  'synthetic-fixture': 'synthetic',
  'planted-degradation': 'degradation',
  'onboarding-demo': 'demo',
});

function pushOnce(list, value) {
  if (!list.includes(value)) list.push(value);
}

/**
 * Normalize one classification record and compute mechanical eligibility.
 *
 * Input is untrusted. Unknown origins/labels/splits become their explicit unknown
 * values; they never silently become `organic`, `explicit-human-evaluation` or
 * `eligible`.
 */
export function classify(input: any = {}, opts: { provenanceCompleteness?: string } = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const origin = ORIGIN_VALUES.includes(raw.origin) ? raw.origin : 'unknown';
  const labelKind = LABEL_KINDS.includes(raw.label_kind) ? raw.label_kind : 'unknown';
  const split = SPLITS.includes(raw.split) ? raw.split : 'unassigned';
  const completeness = opts.provenanceCompleteness
    ?? (typeof raw.provenance_completeness === 'string' ? raw.provenance_completeness : 'unknown');
  const groupId = typeof raw.group_id === 'string' && raw.group_id.trim() ? raw.group_id.trim() : null;

  const reasons: string[] = [];
  for (const reason of Array.isArray(raw.eligibility_reasons) ? raw.eligibility_reasons : []) {
    if (ELIGIBILITY_REASONS.includes(reason)) pushOnce(reasons, reason);
  }

  let eligibility = 'eligible';
  const ineligible = (reason: string) => {
    pushOnce(reasons, reason);
    eligibility = 'ineligible';
  };

  if (SYNTHETIC_REASON[origin]) ineligible(SYNTHETIC_REASON[origin]);
  if (origin === 'duplicate-retry') ineligible('duplicate');
  if (origin === 'unknown') ineligible('missing_provenance');
  if (raw.consent_missing === true) ineligible('consent_missing');
  if (raw.author_requested_exclusion === true) ineligible('author_requested');

  // Held-out is its own state, not a synonym for ineligible. Synthetic data that is
  // also held out stays ineligible (the stronger exclusion) while naming both.
  if (split === 'holdout') {
    pushOnce(reasons, 'held_out');
    if (eligibility === 'eligible') eligibility = 'held-out';
  }

  // Human-preference datasets require an explicit human judgment on the exact item.
  if (labelKind !== 'explicit-human-evaluation') ineligible('no_human_label');

  // Reproducibility requirement: an incomplete provenance record cannot become
  // training evidence.
  if (completeness !== 'full') ineligible('missing_provenance');

  return {
    origin,
    label_kind: labelKind,
    eligibility,
    eligibility_reasons: reasons,
    split,
    group_id: groupId,
  };
}

/**
 * Authorized human override. Kept separate from `classify` so an untrusted
 * provenance payload can never claim eligibility by asserting it. The caller must
 * name a reason and record an audit event (see service layer / API).
 */
export function applyEligibilityOverride(classification: any, override: {
  state?: string; reasons?: string[];
}) {
  const next = { ...classify(classification), ...(classification || {}) };
  const reasons = Array.isArray(override?.reasons) ? override.reasons.filter((r) => ELIGIBILITY_REASONS.includes(r)) : [];
  if (!reasons.length) return { error: 'override_reason_required' as const };
  if (!ELIGIBILITY_STATES.includes(override?.state)) return { error: 'unknown_eligibility_state' as const };
  next.eligibility = override.state;
  next.eligibility_reasons = [...new Set([...(next.eligibility_reasons || []), ...reasons])];
  return { classification: next };
}

/** The exact predicate a human-preference selection must apply. */
export function isHumanPreferenceEligible(classification: any) {
  return Boolean(classification)
    && HUMAN_PREFERENCE_ORIGINS.includes(classification.origin)
    && classification.label_kind === 'explicit-human-evaluation'
    && classification.eligibility === 'eligible'
    && classification.split !== 'holdout';
}

export function isSyntheticOrigin(origin: string) {
  return EXCLUDED_ORIGINS.includes(origin);
}

/**
 * Group a replay input so every variant/retry of the same input shares one group.
 * Contract: sha256("orbit.group/v1|" + origin_object_id + "|" + origin_revision_id +
 * "|" + local_context.hash), falling back to a declared replay_input_id.
 */
export async function computeGroupId(input: {
  originObjectId?: string | null;
  originRevisionId?: string | null;
  localContextHash?: string | null;
  replayInputId?: string | null;
}) {
  const objectId = input?.originObjectId || '';
  const revisionId = input?.originRevisionId || '';
  const contextHash = input?.localContextHash || '';
  if (!objectId && !revisionId && !contextHash) {
    const replay = String(input?.replayInputId || '').trim();
    if (!replay) return null;
    return `grp_${(await sha256(`orbit.group/v1|replay|${replay}`)).slice(0, 32)}`;
  }
  const digest = await sha256(`orbit.group/v1|${objectId}|${revisionId}|${contextHash}`);
  return `grp_${digest.slice(0, 32)}`;
}

function groupItems(items: any[]) {
  const groups = new Map<string, { group_id: string; first_at: string | null; items: any[] }>();
  for (const item of items) {
    const groupId = String(item?.group_id || '').trim();
    if (!groupId) return { error: 'group_required' as const };
    if (!groups.has(groupId)) groups.set(groupId, { group_id: groupId, first_at: null, items: [] });
    const group = groups.get(groupId)!;
    group.items.push(item);
    const at = item?.generated_at || item?.created_at || null;
    if (at && (!group.first_at || String(at) < group.first_at)) group.first_at = String(at);
  }
  return { groups: [...groups.values()] };
}

/**
 * Plan split assignments group-wise. A boundary may never fall inside a group:
 * variants, retries and candidate/baseline runs of one replay input always move
 * together.
 *
 * Strategies:
 *   unassigned  — every item stays unassigned
 *   explicit    — `assignments` maps group_id -> split
 *   chronological — `cuts` [{before: ISO, split}] over generated_at/created_at
 *   percentage  — deterministic chronological block split; refused on small data
 */
export function planSplits(input: {
  items?: any[];
  strategy?: string;
  assignments?: Record<string, string>;
  cuts?: Array<{ before: string; split: string }>;
  default_split?: string;
  ratios?: Record<string, number>;
} = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const strategy = String(input.strategy || 'unassigned');
  const grouped = groupItems(items);
  if ('error' in grouped) return grouped;
  const groups = grouped.groups;

  if (strategy === 'percentage' || strategy === 'random') {
    // Percentage/random splits on a small dataset are noise that cannot support a
    // claim. Refuse mechanically rather than warning.
    if (items.length < 100 || groups.length < 30) {
      return { error: 'small_dataset_percentage_split' as const, items: items.length, groups: groups.length };
    }
    const ratios = input.ratios || { train: 0.7, validation: 0.15, test: 0.15 };
    const total = Object.values(ratios).reduce((a, b) => a + Number(b || 0), 0);
    if (Math.abs(total - 1) > 0.001) return { error: 'ratios_must_sum_to_one' as const };
    if (!('train' in ratios)) return { error: 'train_ratio_required' as const };
    for (const key of Object.keys(ratios)) {
      if (!SPLITS.includes(key) || key === 'holdout' || key === 'unassigned') return { error: 'unknown_split' as const, split: key };
    }
    const ordered = [...groups].sort((a, b) => String(a.first_at || '').localeCompare(String(b.first_at || '')) || a.group_id.localeCompare(b.group_id));
    const splitNames = Object.keys(ratios);
    const groupSplit = new Map<string, string>();
    let cursor = 0;
    for (let index = 0; index < splitNames.length; index += 1) {
      const name = splitNames[index];
      const count = index === splitNames.length - 1
        ? ordered.length - cursor
        : Math.max(0, Math.round(ordered.length * Number(ratios[name])));
      for (let i = 0; i < count && cursor < ordered.length; i += 1, cursor += 1) {
        groupSplit.set(ordered[cursor].group_id, name);
      }
    }
    return finish(groups, (groupId) => groupSplit.get(groupId) || 'unassigned');
  }

  if (strategy === 'explicit') {
    const assignments = input.assignments && typeof input.assignments === 'object' ? input.assignments : {};
    for (const group of groups) {
      if (!assignments[group.group_id]) return { error: 'missing_group_split' as const, group_id: group.group_id };
      if (!SPLITS.includes(assignments[group.group_id])) {
        return { error: 'unknown_split' as const, split: assignments[group.group_id] };
      }
    }
    for (const key of Object.keys(assignments)) {
      if (!groups.some((group) => group.group_id === key)) return { error: 'unknown_group' as const, group_id: key };
    }
    return finish(groups, (groupId) => assignments[groupId]);
  }

  if (strategy === 'chronological') {
    const cuts = Array.isArray(input.cuts) ? [...input.cuts] : [];
    if (!cuts.length) return { error: 'chronological_cuts_required' as const };
    for (const cut of cuts) {
      if (!cut || !SPLITS.includes(cut.split) || cut.split === 'holdout' || cut.split === 'unassigned') {
        return { error: 'unknown_split' as const, split: cut?.split };
      }
      if (Number.isNaN(Date.parse(String(cut.before)))) return { error: 'bad_cut_time' as const, before: cut?.before };
    }
    cuts.sort((a, b) => String(a.before).localeCompare(String(b.before)));
    const fallback = input.default_split && SPLITS.includes(input.default_split) ? input.default_split : 'unassigned';
    return finish(groups, (groupId) => {
      const group = groups.find((g) => g.group_id === groupId)!;
      const at = group.first_at;
      if (!at) return fallback;
      for (const cut of cuts) if (String(at) < String(cut.before)) return cut.split;
      return fallback;
    });
  }

  if (strategy === 'unassigned') return finish(groups, () => 'unassigned');
  return { error: 'unknown_split_strategy' as const, strategy };
}

function finish(groups, splitOf) {
  const groupRows = groups.map((group) => ({ group_id: group.group_id, split: splitOf(group.group_id), count: group.items.length }));
  const assignments = [];
  for (const group of groupRows) {
    const members = groups.find((g) => g.group_id === group.group_id)!;
    for (const item of members.items) {
      assignments.push({ item_id: item.item_id ?? null, group_id: group.group_id, split: group.split });
    }
  }
  const whole = assertGroupWhole(assignments);
  if ('error' in whole) return whole;
  return { groups: groupRows, assignments };
}

/** A group may not appear under two different splits. */
export function assertGroupWhole(assignments: Array<{ group_id?: string; split?: string }>) {
  const seen = new Map<string, string>();
  for (const row of assignments) {
    const groupId = String(row?.group_id || '');
    if (!groupId) return { error: 'group_required' as const };
    const existing = seen.get(groupId);
    if (existing && existing !== row.split) return { error: 'group_split_straddle' as const, group_id: groupId };
    seen.set(groupId, String(row.split));
  }
  return { ok: true as const };
}

/**
 * Holdout assignment is immutable. A re-plan may not move any group or item out of
 * holdout, and may not move anything into holdout either: holdout membership is
 * chosen deliberately, once.
 */
export function assertHoldoutImmutable(
  previous: Array<{ group_id?: string; item_id?: string; split?: string }>,
  next: Array<{ group_id?: string; item_id?: string; split?: string }>,
) {
  const nextByItem = new Map(next.map((row) => [String(row.item_id ?? row.group_id), row.split]));
  const nextByGroup = new Map(next.map((row) => [String(row.group_id), row.split]));
  for (const row of previous) {
    if (row.split !== 'holdout') continue;
    const nextItem = row.item_id ? nextByItem.get(String(row.item_id)) : undefined;
    const nextGroup = nextByGroup.get(String(row.group_id));
    const resolved = nextItem ?? nextGroup;
    if (resolved !== 'holdout') {
      return { error: 'holdout_immutable' as const, group_id: row.group_id ?? null, item_id: row.item_id ?? null };
    }
  }
  return { ok: true as const };
}
