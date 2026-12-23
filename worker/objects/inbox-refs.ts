// Internal references on Inbox items (ARCHITECTURE.md §3, D7).
//
// An Inbox message may point at another Orbit object — a file, a folder, an
// artifact or a Work session — instead of a fragile frontend URL. Only the
// structured `{kind, id, label}` is stored; the server resolves live state on
// every read when the caller is authorized for the workspace. Nothing here
// ever produces a public or signed link.

import { first } from './repo.ts';
import type { Db } from './repo.ts';
import { KINDS } from './types.ts';
import { fileRefTarget } from './files.ts';

export type RefKind = 'file' | 'folder' | 'artifact' | 'work';
export const INBOX_REF_KINDS: readonly RefKind[] = ['file', 'folder', 'artifact', 'work'];

// `primary` marks the one reference that speaks for the item (the sprint index,
// the packet); at most one is honoured and the rest are supporting links. It is
// stored only when literally `true` so existing ref rows keep their exact shape.
export type RefInput = { kind: RefKind; id: string; label?: string; primary?: true };
export type StoredRef = { kind: RefKind; id: string; label: string; primary?: true };

export const MAX_INBOX_REFS = 10;
export const MAX_INBOX_REF_ID = 64;
export const MAX_INBOX_REF_LABEL = 120;
export const MAX_INBOX_REFS_BYTES = 4000;

const ID_RE = /^[A-Za-z0-9_:-]+$/;

export type InboxRefError = {
  error: 'invalid_ref' | 'too_many_refs' | 'bad_request';
  status: 422;
  index?: number;
  max?: number;
  detail?: string;
};

type Principal = { kind: 'user' | 'agent'; id: string; workspaceId: string; scopes: string[] };

function sanitizeLabel(value: string): string {
  // Control characters stripped, whitespace collapsed, bounded to 120 chars.
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_INBOX_REF_LABEL);
}

function prefixOk(kind: RefKind, id: string): boolean {
  if (kind === 'file') return id.startsWith('file_');
  if (kind === 'folder') return id.startsWith('fld_');
  return true;
}

/**
 * Shape validation only (no DB): kinds, id syntax, prefixes, labels, dedupe,
 * count limit. Returns refs in input order; duplicates of `(kind, id)` collapse
 * to the first occurrence.
 */
export function validateRefsInput(raw: unknown):
  | { ok: true; refs: RefInput[] }
  | ({ ok: false } & InboxRefError) {
  if (!Array.isArray(raw)) return { ok: false, error: 'bad_request', status: 422, detail: 'refs must be an array' };
  const out: RefInput[] = [];
  let primaryTaken = false;
  for (let index = 0; index < raw.length; index++) {
    const entry: any = raw[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'invalid_ref', status: 422, index };
    }
    const kind = typeof entry.kind === 'string' ? entry.kind.trim().toLowerCase() : '';
    if (!INBOX_REF_KINDS.includes(kind as RefKind)) {
      return { ok: false, error: 'invalid_ref', status: 422, index };
    }
    if (typeof entry.id !== 'string') return { ok: false, error: 'invalid_ref', status: 422, index };
    const id = entry.id.trim();
    if (!id || id.length > MAX_INBOX_REF_ID || !ID_RE.test(id) || !prefixOk(kind as RefKind, id)) {
      return { ok: false, error: 'invalid_ref', status: 422, index };
    }
    let label: string | undefined;
    if (entry.label !== undefined && entry.label !== null) {
      if (typeof entry.label !== 'string') return { ok: false, error: 'invalid_ref', status: 422, index };
      const clean = sanitizeLabel(entry.label);
      if (clean) label = clean;
    }
    const key = `${kind}:${id}`;
    // Non-boolean `primary` is ignored rather than rejected (old payloads and
    // sloppy agents stay valid); the first ref to claim it wins, later ones demote.
    const primary = entry.primary === true && !primaryTaken;
    const dup = out.findIndex((r) => `${r.kind}:${r.id}` === key);
    if (dup >= 0) {
      if (primary && !out[dup].primary) { out[dup].primary = true; primaryTaken = true; }
      continue;
    }
    const ref: RefInput = { kind: kind as RefKind, id, ...(label ? { label } : {}) };
    if (primary) { ref.primary = true; primaryTaken = true; }
    out.push(ref);
  }
  if (out.length > MAX_INBOX_REFS) {
    return { ok: false, error: 'too_many_refs', status: 422, max: MAX_INBOX_REFS };
  }
  return { ok: true, refs: out };
}

type TargetRow = {
  row: any; state: 'ok' | 'deleted' | 'expired' | 'missing'; version?: any;
  contentAvailable?: boolean; retrieval?: 'on_demand' | null;
};

async function refTarget(db: Db, principal: Principal, kind: RefKind, id: string): Promise<TargetRow | null> {
  if (kind === 'file') {
    const hit = await fileRefTarget(db, principal, id);
    return hit ? {
      row: hit.row, state: hit.state, version: hit.version,
      contentAvailable: hit.contentAvailable, retrieval: hit.retrieval,
    } : null;
  }
  if (kind === 'folder') {
    const row = await first(db,
      `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? LIMIT 1`,
      principal.workspaceId, KINDS.folder, id);
    if (!row) return null;
    return { row, state: row.deleted_at ? 'deleted' : 'ok' };
  }
  const objectKind = kind === 'artifact' ? KINDS.artifact : 'orbit.work';
  // Accept the object id or the external id (artifact slug/work_…). A live row
  // wins over a deleted tombstone with the same alias.
  const row = await first(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND (id = ? OR external_id = ? OR slug = ?)
      ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END, created_at ASC LIMIT 1`,
    principal.workspaceId, objectKind, id, id, id);
  if (!row) return null;
  return { row, state: row.deleted_at ? 'deleted' : 'ok' };
}

/**
 * Validate refs against the caller's workspace and snapshot labels.
 *
 * Unknown ids and ids belonging to another workspace are indistinguishable:
 * both return `{error:'invalid_ref', index}` (never 404), so a caller cannot
 * probe whether an id exists elsewhere.
 */
export async function prepareInboxRefs(db: Db, principal: Principal, raw: unknown):
  Promise<{ ok: true; refs: StoredRef[] } | ({ ok: false } & InboxRefError)> {
  const shape = validateRefsInput(raw);
  if (!shape.ok) return shape;
  const refs: StoredRef[] = [];
  for (let index = 0; index < shape.refs.length; index++) {
    const ref = shape.refs[index];
    const target = await refTarget(db, principal, ref.kind, ref.id);
    if (!target) return { ok: false, error: 'invalid_ref', status: 422, index };
    const label = ref.label || sanitizeLabel(String(target.row.title || '')) || ref.id;
    refs.push({ kind: ref.kind, id: ref.id, label, ...(ref.primary ? { primary: true as const } : {}) });
  }
  const serialized = JSON.stringify(refs);
  if (new TextEncoder().encode(serialized).length > MAX_INBOX_REFS_BYTES) {
    return { ok: false, error: 'too_many_refs', status: 422, max: MAX_INBOX_REFS, detail: 'refs_too_large' };
  }
  return { ok: true, refs };
}

/**
 * Resolve stored refs into `RefView[]` for the caller's workspace.
 *
 * Foreign or unknown ids resolve to `state:'missing'` with no metadata (only
 * the stored label), so a read never confirms whether an id exists elsewhere.
 */
export async function resolveInboxRefs(db: Db, principal: Principal, itemId: string, stored: unknown): Promise<any[]> {
  if (!Array.isArray(stored) || !stored.length) return [];
  const out: any[] = [];
  for (const entry of stored) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = String(entry.kind || '') as RefKind;
    const id = String(entry.id || '');
    if (!INBOX_REF_KINDS.includes(kind) || !id) continue;
    const label = sanitizeLabel(String(entry.label || '')) || id;
    const base = { kind, id, label, ...(entry.primary === true ? { primary: true } : {}) };
    const target = await refTarget(db, principal, kind, id);
    if (!target) {
      out.push({ ...base, state: 'missing', available: false, title: label, route: null });
      continue;
    }
    const state = target.state;
    const retrieval = kind === 'file' ? (target.retrieval || null) : null;
    const available = state === 'ok' && (kind !== 'file' || target.contentAvailable !== false || retrieval === 'on_demand');
    if (kind === 'file') {
      const data = (() => { try { return JSON.parse(target.row.data_json || '{}') || {}; } catch { return {}; } })();
      out.push({
        ...base,
        state,
        available,
        // On-demand retrieval (ARCHITECTURE §8.2, §9.4): a durable-attested file
        // keeps the link openable (`ok` + `retrieval:'on_demand'`) and the viewer
        // triggers retrieval; an unattested expired file stays `expired`.
        retrieval,
        title: String(target.row.title || ''),
        filename: String(target.row.title || ''),
        mime: data.mime || 'application/octet-stream',
        size: Number(data.size ?? 0),
        file_kind: data.kind || 'binary',
        retention_class: target.row.retention_class || 'legacy',
        expires_at: target.row.expires_at || null,
        content_available: state === 'ok' && target.contentAvailable === true,
        route: state === 'ok' ? `/files/${id}/view?from=inbox:${itemId}` : null,
      });
    } else if (kind === 'folder') {
      out.push({
        ...base, state, available: state === 'ok',
        title: String(target.row.title || ''),
        route: state === 'ok' ? `/files/${id}?from=inbox:${itemId}` : null,
      });
    } else if (kind === 'artifact') {
      out.push({
        ...base, state, available: state === 'ok',
        title: String(target.row.title || ''),
        route: state === 'ok' ? `/artifacts/${id}` : null,
      });
    } else {
      out.push({
        ...base, state, available: state === 'ok',
        title: String(target.row.title || ''),
        route: state === 'ok' ? `/work/${id}` : null,
      });
    }
  }
  return out;
}
