// Plan scope: dispositions, the accepted-scope hash, and result validation
// (DESIGN D3 §3.4–§3.8). Pure functions only — work.ts owns storage and events.
//
// The approved scope is an executable fact, not a prose summary: the person
// approves a set of item ids with dispositions (`included` / `excluded` /
// `conditional`), the server stores that set on the accepted plan, and every
// later turn is checked against it. Nothing here parses free text.
import { actionItemCounts } from './inbox-items.ts';
import type { ActionDisposition, ActionItem, ActionItemStatus, ActionCounts } from './inbox-items.ts';

export type HumanDisposition = 'included' | 'excluded' | 'conditional';
export const HUMAN_DISPOSITIONS: readonly HumanDisposition[] = ['included', 'excluded', 'conditional'];

export type DispositionError =
  | { error: 'invalid_disposition'; id?: string; value?: string }
  | { error: 'conditional_requires_condition'; id: string }
  | { error: 'empty_scope' };

export type ItemResultStatus = 'done' | 'failed' | 'skipped';
export const ITEM_RESULT_STATUSES: readonly ItemResultStatus[] = ['done', 'failed', 'skipped'];

export type ItemLedgerEntry = { status: string; note?: string; at?: string; actionId?: string | null };
export type ItemLedger = Record<string, ItemLedgerEntry>;

export type ItemViolation = {
  id: string;
  reason: 'unknown_item' | 'excluded_executed' | 'blocked_executed' | 'prerequisite_unmet';
  missing?: string[];
};

export type ValidatedItemResults = {
  accepted: { id: string; status: ItemResultStatus; note?: string }[];
  violations: ItemViolation[];
  ledger: ItemLedger;
};

export function defaultStatusFor(disposition: ActionDisposition): ActionItemStatus {
  if (disposition === 'excluded') return 'skipped';
  if (disposition === 'conditional' || disposition === 'blocked') return 'not_run';
  return 'pending';
}

/** Accepted scope is compared and hashed on `[id, disposition]` pairs only. */
export function canonicalScope(items: ActionItem[]): [string, ActionDisposition][] {
  const rows: [string, ActionDisposition][] = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
    const disposition = item.disposition && ['included', 'excluded', 'conditional', 'blocked'].includes(item.disposition)
      ? item.disposition : 'included';
    rows.push([item.id, disposition]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return rows;
}

export function scopeHashInput(items: ActionItem[]): string {
  return JSON.stringify(canonicalScope(items));
}

/** sha256 of the canonical scope; async because the Workers runtime has no sync crypto. */
export async function scopeHash(items: ActionItem[]): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scopeHashInput(items)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function includedIds(items: ActionItem[]): string[] {
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item.id === 'string' && (item.disposition || 'included') === 'included')
    .map((item) => item.id);
}

export function conditionalIds(items: ActionItem[]): string[] {
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item.id === 'string' && item.disposition === 'conditional')
    .map((item) => item.id);
}

export function requiresMap(items: ActionItem[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.id !== 'string' || !Array.isArray(item.requires) || !item.requires.length) continue;
    out[item.id] = [...item.requires].sort();
  }
  return out;
}

/**
 * Validate a human's explicit `dispositions` map against the plan's items.
 * Unknown ids, values outside the three human states, and a conditional that
 * names neither a condition nor prerequisites are refused — the API never
 * guesses what the person meant. Everything excluded is also refused.
 */
export function validateDispositions(
  items: ActionItem[],
  raw: unknown,
): { ok: true; dispositions: Record<string, HumanDisposition> } | ({ ok: false } & DispositionError) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map(list.map((item) => [item.id, item]));
  const dispositions: Record<string, HumanDisposition> = {};
  if (raw === undefined || raw === null) return { ok: true, dispositions };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid_disposition' };
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const item = byId.get(id);
    if (!item) return { ok: false, error: 'invalid_disposition', id };
    const next = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!(HUMAN_DISPOSITIONS as readonly string[]).includes(next)) {
      return { ok: false, error: 'invalid_disposition', id, value: String(value ?? '') };
    }
    if (next === 'conditional' && !item.condition && !(item.requires && item.requires.length)) {
      return { ok: false, error: 'conditional_requires_condition', id };
    }
    dispositions[id] = next as HumanDisposition;
  }
  // An approval with nothing in it is not an approval (DESIGN §3.6).
  if (list.length > 0) {
    const after = applyDispositions(list, dispositions);
    const counts = actionItemCounts(after);
    if (counts.included + counts.conditional === 0) return { ok: false, error: 'empty_scope' };
  }
  return { ok: true, dispositions };
}

/** Apply human dispositions to a copy of the items, recomputing each item's
 *  status for the state it is now in (`included` keeps a prior active status). */
export function applyDispositions(items: ActionItem[], dispositions: Record<string, HumanDisposition>): ActionItem[] {
  return (Array.isArray(items) ? items : []).map((item) => {
    const next = dispositions[item.id];
    if (!next) return { ...item };
    const out: ActionItem = { ...item, disposition: next };
    if (next === 'included') {
      if (!out.status || out.status === 'skipped' || out.status === 'not_run') out.status = 'pending';
    } else {
      out.status = defaultStatusFor(next);
    }
    return out;
  });
}

/**
 * Forward-only progress merge for an accepted plan's items when a turn restates
 * the same scope. Dispositions and prerequisites stay as approved; a `done`
 * item is never un-finished by a later `pending`.
 */
export function mergeItemProgress(acceptedItems: ActionItem[], incomingItems: ActionItem[]): ActionItem[] {
  const incoming = new Map((Array.isArray(incomingItems) ? incomingItems : []).map((item) => [item.id, item]));
  return (Array.isArray(acceptedItems) ? acceptedItems : []).map((item) => {
    const report = incoming.get(item.id);
    if (!report) return { ...item };
    const out: ActionItem = { ...item };
    // Excluded/blocked items never execute: a progress restatement cannot move them.
    if (item.disposition === 'excluded' || item.disposition === 'blocked') return out;
    const status = String(report.status || '');
    if (['active', 'done', 'failed', 'skipped', 'not_run', 'pending'].includes(status)) {
      if (out.status !== 'done') {
        // A report can advance or fail an item; it cannot reopen a finished one.
        if (status !== 'pending' || out.status === 'active') out.status = status as ActionItemStatus;
      }
    }
    if (report.status_note) out.status_note = report.status_note;
    return out;
  });
}

/** Which ids changed in an item's disposition or prerequisites between two plans. */
function itemSignature(item: ActionItem): string {
  const disposition = item.disposition || 'included';
  const requires = Array.isArray(item.requires) && item.requires.length ? [...item.requires].sort().join(',') : '';
  return `${disposition}|${requires}`;
}

/**
 * Material scope change (DESIGN §3.4). `acceptedItems` is the accepted plan's
 * list; `incomingItems` is what the turn proposed. An id the incoming plan omits
 * keeps its accepted disposition (an omitted item is not silently dropped), so a
 * progress-only turn does not read as a scope change. Any difference in the
 * included set, the conditional set, a disposition, a prerequisite list, or a
 * brand-new id is material.
 */
export function scopeChanged(acceptedItems: ActionItem[], incomingItems: ActionItem[]): {
  changed: boolean; added: string[]; removed: string[]; changedIds: string[];
} {
  const accepted = new Map((Array.isArray(acceptedItems) ? acceptedItems : []).map((item) => [item.id, item]));
  const incomingList = Array.isArray(incomingItems) ? incomingItems : [];
  const incoming = new Map(incomingList.map((item) => [item.id, item]));

  const added: string[] = [];
  const removed: string[] = [];
  const changedIds: string[] = [];

  // New ids never present in the accepted scope are a material addition.
  for (const item of incomingList) {
    if (!accepted.has(item.id)) added.push(item.id);
  }
  const effectiveDisposition = (id: string): ActionDisposition => {
    const inc = incoming.get(id);
    if (inc?.disposition) return inc.disposition;
    if (inc) return 'included';
    return accepted.get(id)?.disposition || 'included';
  };
  const effectiveSignature = (id: string): string => {
    const inc = incoming.get(id);
    if (inc) {
      const prior = accepted.get(id);
      const disposition = inc.disposition || 'included';
      const requires = Array.isArray(inc.requires) && inc.requires.length
        ? [...inc.requires].sort().join(',')
        : (Array.isArray(prior?.requires) && prior.requires.length && inc.disposition === undefined
          ? [...prior.requires].sort().join(',') : '');
      return `${disposition}|${requires}`;
    }
    return accepted.get(id) ? itemSignature(accepted.get(id)!) : 'included|';
  };

  const acceptedIncluded = new Set(includedIds([...accepted.values()]));
  const effectiveIncluded = new Set([...accepted.keys(), ...incoming.keys()].filter((id) => effectiveDisposition(id) === 'included'));
  const acceptedConditional = new Set(conditionalIds([...accepted.values()]));
  const effectiveConditional = new Set([...accepted.keys(), ...incoming.keys()].filter((id) => effectiveDisposition(id) === 'conditional'));

  for (const id of effectiveIncluded) if (!acceptedIncluded.has(id)) added.push(id);
  for (const id of acceptedIncluded) if (!effectiveIncluded.has(id)) removed.push(id);
  for (const id of effectiveConditional) if (!acceptedConditional.has(id)) added.push(id);
  for (const id of acceptedConditional) if (!effectiveConditional.has(id)) removed.push(id);

  for (const id of [...accepted.keys(), ...incoming.keys()]) {
    const prior = accepted.get(id);
    const next = effectiveSignature(id);
    const before = prior ? itemSignature(prior) : null;
    if (before !== null && before !== next) changedIds.push(id);
  }

  const uniq = (xs: string[]) => [...new Set(xs)];
  const finalAdded = uniq(added).filter((id) => !removed.includes(id));
  const finalRemoved = uniq(removed).filter((id) => !finalAdded.includes(id));
  const finalChanged = uniq(changedIds);
  return {
    changed: finalAdded.length > 0 || finalRemoved.length > 0 || finalChanged.length > 0,
    added: finalAdded,
    removed: finalRemoved,
    changedIds: finalChanged,
  };
}

/**
 * Validate `result.items` against the accepted scope and fold outcomes into the
 * per-item ledger (DESIGN §3.6/§3.7). Sequential: a prerequisite reported done
 * earlier in the same list satisfies a dependent item later in it.
 */
export function validateItemResults(
  raw: unknown,
  scopeItems: ActionItem[],
  priorLedger: ItemLedger = {},
): ValidatedItemResults {
  const scope = new Map((Array.isArray(scopeItems) ? scopeItems : []).map((item) => [item.id, item]));
  const ledger: ItemLedger = {};
  for (const [id, entry] of Object.entries(priorLedger || {})) ledger[id] = { ...entry };
  const accepted: ValidatedItemResults['accepted'] = [];
  const violations: ItemViolation[] = [];
  const rows = Array.isArray(raw) ? raw : [];
  for (const row of rows.slice(0, 100)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const id = typeof (row as any).id === 'string' ? (row as any).id.trim() : '';
    const statusRaw = typeof (row as any).status === 'string' ? (row as any).status.trim().toLowerCase() : '';
    if (!id || !(ITEM_RESULT_STATUSES as readonly string[]).includes(statusRaw)) continue;
    const status = statusRaw as ItemResultStatus;
    const note = typeof (row as any).note === 'string'
      ? (row as any).note.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
    const item = scope.get(id);
    if (!item) {
      violations.push({ id, reason: 'unknown_item' });
      continue;
    }
    const disposition = item.disposition || 'included';
    if (disposition === 'excluded') {
      if (status === 'done') {
        violations.push({ id, reason: 'excluded_executed' });
        ledger[id] = { status: 'violation' };
      }
      continue;
    }
    if (disposition === 'blocked') {
      if (status === 'done') {
        violations.push({ id, reason: 'blocked_executed' });
        ledger[id] = { status: 'violation' };
      }
      continue;
    }
    if (disposition === 'conditional' && status === 'done') {
      const requires = Array.isArray(item.requires) ? item.requires : [];
      const missing = requires.filter((dep) => ledger[dep]?.status !== 'done');
      if (requires.length === 0 || missing.length > 0) {
        // A condition with no checklist dependency is not self-certifying: it
        // stays not_run until the person re-approves a revised plan (§3.7).
        violations.push({ id, reason: 'prerequisite_unmet', ...(missing.length ? { missing } : {}) });
        continue;
      }
    }
    // `done` is sticky: a later turn cannot un-finish an item or downgrade it.
    const prior = ledger[id];
    if (prior?.status === 'done' && status !== 'done') continue;
    if (prior?.status === 'done' && status === 'done') {
      accepted.push({ id, status, ...(note ? { note } : {}) });
      continue;
    }
    ledger[id] = { status, ...(note ? { note } : {}) };
    accepted.push({ id, status, ...(note ? { note } : {}) });
  }
  return { accepted, violations, ledger };
}

/** Counts over a list with dispositions applied (re-exported so callers need one import). */
export function scopeCounts(items: ActionItem[]): ActionCounts {
  return actionItemCounts(items);
}
