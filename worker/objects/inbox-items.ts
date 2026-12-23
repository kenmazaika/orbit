// Structured action items carried by Inbox items and Work plans (DESIGN D3, §3.1).
//
// One definition for two carriers: `Inbox.details.items` (the human-facing list of
// things an item is about) and `plan.items` (the same list with a disposition the
// person approves). Nothing here touches storage: items are ordinary JSON inside
// the existing `data_json`, so there is no migration and old readers ignore them.
//
// Normalization is deliberately forgiving — a malformed list degrades to "no
// structured items" and the caller falls back to legacy behavior instead of
// failing the write. Scope enforcement lives in the Work object (K09A); this
// module only defines the shape, the limits and the counts.

export type ActionDisposition = 'included' | 'excluded' | 'conditional' | 'blocked';
export type ActionItemStatus = 'pending' | 'active' | 'done' | 'failed' | 'skipped' | 'not_run';

export type ActionItem = {
  id: string;
  label: string;
  detail?: string;
  group?: string;
  requires?: string[];
  // Plan-only fields (server-owned when seeded from an Inbox item):
  disposition?: ActionDisposition;
  condition?: string;
  status?: ActionItemStatus;
  status_note?: string;
};

export type ActionCounts = { total: number; included: number; excluded: number; conditional: number; blocked: number };

export const MAX_ACTION_ITEMS = 50;
export const MAX_ACTION_ID_LENGTH = 32;
export const MAX_ACTION_LABEL = 120;
export const MAX_ACTION_DETAIL = 240;
export const MAX_ACTION_GROUP = 24;
export const MAX_ACTION_CONDITION = 240;
export const MAX_ACTION_STATUS_NOTE = 240;
export const MAX_ACTION_REQUIRES = 8;

export const ACTION_DISPOSITIONS: readonly ActionDisposition[] = ['included', 'excluded', 'conditional', 'blocked'];
export const ACTION_ITEM_STATUSES: readonly ActionItemStatus[] = ['pending', 'active', 'done', 'failed', 'skipped', 'not_run'];

const ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/;

export function isActionItemId(value: unknown): boolean {
  return typeof value === 'string' && ACTION_ID_RE.test(value);
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function aliasText(entry: any, keys: string[], max: number): string {
  for (const key of keys) {
    const clean = cleanText(entry?.[key], max);
    if (clean) return clean;
  }
  return '';
}

function requireIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (!isActionItemId(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= MAX_ACTION_REQUIRES) break;
  }
  return out;
}

/**
 * Normalize an action-item list from untrusted JSON.
 *
 * Accepts `ActionItem[]` or `{items: [...]}`. Maps aliases (`title` → `label`,
 * `summary` → `detail`) so an agent's batch JSON file can be forwarded without a
 * bespoke transform, drops entries without a valid `id` or `label`, de-duplicates
 * ids (first wins), caps at 50, filters `requires` to ids present in the list, and
 * coerces an unknown `disposition` to `included` (an item is included unless the
 * plan says otherwise). Unknown `status` values are dropped rather than guessed.
 *
 * Absent input (`undefined`/`null`) is a valid empty list. Any other non-list value
 * — including the legacy numeric `details.items: 9` — is `ok:false` with no items,
 * and so is a list that loses more than half its entries to invalid rows, so the
 * caller can fall back to legacy behavior instead of trusting a garbled list.
 *
 * `opts.knownIds` names ids that live outside this list but still exist — a plan
 * revision that restates only some items keeps the `requires` of an item kept from
 * the prior revision (K15; DESIGN §3.4). Without it `requires` resolves inside the
 * list only, which is the right rule for a single Inbox item list.
 */
export function normalizeActionItems(
  raw: unknown,
  opts: { knownIds?: Iterable<string> } = {},
): { ok: boolean; items: ActionItem[]; dropped: number } {
  if (raw === undefined || raw === null) return { ok: true, items: [], dropped: 0 };
  let list: unknown;
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'object' && raw !== null && Array.isArray((raw as any).items)) list = (raw as any).items;
  else return { ok: false, items: [], dropped: 0 };

  const rows = list as unknown[];
  const out: ActionItem[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { invalid++; continue; }
    const e = entry as any;
    const id = typeof e.id === 'string' ? e.id.trim() : '';
    if (!isActionItemId(id)) { invalid++; continue; }
    const label = aliasText(e, ['label', 'title'], MAX_ACTION_LABEL);
    if (!label) { invalid++; continue; }
    if (seen.has(id)) { invalid++; continue; }
    seen.add(id);

    const item: ActionItem = { id, label };
    const detail = aliasText(e, ['detail', 'summary'], MAX_ACTION_DETAIL);
    if (detail) item.detail = detail;
    const group = cleanText(e.group, MAX_ACTION_GROUP);
    if (group) item.group = group;
    const requires = requireIds(e.requires);
    if (requires.length) item.requires = requires;
    if (e.disposition !== undefined && e.disposition !== null) {
      const disposition = String(e.disposition).trim().toLowerCase();
      item.disposition = (ACTION_DISPOSITIONS as readonly string[]).includes(disposition)
        ? (disposition as ActionDisposition) : 'included';
    }
    const condition = cleanText(e.condition, MAX_ACTION_CONDITION);
    if (condition) item.condition = condition;
    if (e.status !== undefined && e.status !== null) {
      const status = String(e.status).trim().toLowerCase();
      if ((ACTION_ITEM_STATUSES as readonly string[]).includes(status)) item.status = status as ActionItemStatus;
    }
    const note = cleanText(e.status_note, MAX_ACTION_STATUS_NOTE);
    if (note) item.status_note = note;
    out.push(item);
  }

  if (rows.length > 0 && invalid > rows.length / 2) return { ok: false, items: [], dropped: rows.length };

  const capped = out.slice(0, MAX_ACTION_ITEMS);
  const dropped = invalid + (out.length - capped.length);
  // `requires` resolves inside the same list (plus any caller-named known ids);
  // dangling ids are dropped.
  const ids = new Set(capped.map((item) => item.id));
  for (const extra of opts.knownIds || []) {
    if (typeof extra === 'string' && extra.trim()) ids.add(extra.trim());
  }
  for (const item of capped) {
    if (!item.requires) continue;
    const kept = item.requires.filter((id) => ids.has(id));
    if (kept.length) item.requires = kept;
    else delete item.requires;
  }
  return { ok: true, items: capped, dropped };
}

/** Disposition counts over a normalized list. An item with no disposition is included. */
export function actionItemCounts(items: ActionItem[]): ActionCounts {
  const counts: ActionCounts = { total: 0, included: 0, excluded: 0, conditional: 0, blocked: 0 };
  if (!Array.isArray(items)) return counts;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    counts.total += 1;
    const disposition = (ACTION_DISPOSITIONS as readonly string[]).includes(String(item.disposition))
      ? (item.disposition as ActionDisposition) : 'included';
    counts[disposition] += 1;
  }
  return counts;
}
