// Administrative API keys (ARCHITECTURE §1.1–1.5).
//
// Deliberately separate from why ordinary workspace credentials exist: these keys
// have no workspace, their own table (`obj_admin_keys`), their own scope namespace
// (`admin:*`) and their own audit table (`obj_admin_audit`). Only the SHA-256 hex
// of a token is stored; the plaintext is returned once by the operator CLI and
// never persisted or logged.

import { batch, first, stmt, type Db } from './repo.ts';
import { clampText, nowIso } from './types.ts';

export const ADMIN_KEY_ENV = Object.freeze({ live: 'orb_admin_live_', test: 'orb_admin_test_' });
export const ADMIN_SCOPES = Object.freeze(['admin:analytics:read']);
export const ADMIN_DEFAULT_SCOPE = 'admin:analytics:read';

export type AdminKeyEnv = 'live' | 'test';

export type AdminPrincipal = {
  kind: 'admin';
  keyId: string;
  scopes: string[];
  prefix: string;
  keyEnv: string;
  label: string;
};

export type AdminKeyInput = {
  label: string;
  keyEnv?: AdminKeyEnv;
  scopes?: string[] | string;
  createdBy?: string;
  expiresAt?: string | null;
  rotatedFrom?: string | null;
  now?: string;
};

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function randomBytes(n: number) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

function randomHex(bytes: number) {
  return [...randomBytes(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(value: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseAdminScopes(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return list.map((s) => String(s).trim()).filter(Boolean);
}

function publicKey(row: any) {
  return {
    id: row.id,
    label: row.label,
    prefix: row.prefix,
    scopes: parseAdminScopes(row.scopes),
    key_env: row.key_env,
    created_by: row.created_by,
    created_at: row.created_at,
    expires_at: row.expires_at ?? null,
    revoked_at: row.revoked_at ?? null,
    revoked_by: row.revoked_by ?? null,
    revoked_reason: row.revoked_reason ?? null,
    last_used_at: row.last_used_at ?? null,
    rotated_from: row.rotated_from ?? null,
  };
}

function auditRow({ keyId, action, method = null, route = null, status = null, detail = {}, at }: {
  keyId: string | null; action: string; method?: string | null; route?: string | null;
  status?: number | null; detail?: Record<string, any>; at: string;
}) {
  return {
    id: 'evt_' + crypto.randomUUID(),
    keyId, action, method, route, status,
    detail: JSON.stringify(detail || {}),
    at,
  };
}

function auditStmt(db: Db, row: ReturnType<typeof auditRow>) {
  return stmt(db,
    `INSERT INTO obj_admin_audit (id, key_id, action, method, route, status, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.keyId, row.action, row.method, row.route, row.status, row.detail, row.at);
}

/** Best-effort audit write for an API call (never fails the request). */
export async function auditAdminEvent(db: Db, entry: {
  keyId: string | null; action?: string; method?: string | null; route?: string | null;
  status?: number | null; detail?: Record<string, any>; now?: string;
}) {
  if (!db) return;
  try {
    const row = auditRow({
      keyId: entry.keyId ?? null, action: entry.action || 'api.call',
      method: entry.method ?? null, route: entry.route ?? null, status: entry.status ?? null,
      detail: entry.detail || {}, at: entry.now || nowIso(),
    });
    await auditStmt(db, row).run();
  } catch (e: any) {
    // Audit must never fail the request (same rule as auditAgentWrite).
    console.error('admin audit:', e?.message || e);
  }
}

export async function listAdminKeys(db: Db) {
  const rows = (await db.prepare(
    `SELECT id, label, prefix, scopes, key_env, created_by, created_at, expires_at,
            revoked_at, revoked_by, revoked_reason, last_used_at, rotated_from
       FROM obj_admin_keys ORDER BY created_at DESC, id DESC`,
  ).all())?.results || [];
  return rows.map(publicKey);
}

export async function createAdminKey(db: Db, input: AdminKeyInput) {
  const label = clampText(String(input?.label || '').trim(), 120);
  if (!label) return { error: 'label_required' as const };
  const keyEnv: AdminKeyEnv = input?.keyEnv === 'test' ? 'test' : 'live';
  const scopes = parseAdminScopes(input?.scopes && (Array.isArray(input.scopes) ? input.scopes.join(',') : input.scopes) || ADMIN_DEFAULT_SCOPE);
  if (!scopes.length) return { error: 'invalid_scope' as const, bad: [] as string[] };
  const bad = scopes.filter((s) => !ADMIN_SCOPES.includes(s));
  if (bad.length) return { error: 'invalid_scope' as const, bad };
  const createdBy = clampText(String(input?.createdBy || 'operator:cli'), 120);
  const at = input?.now || nowIso();
  const id = 'admk_' + randomHex(8);
  const token = ADMIN_KEY_ENV[keyEnv] + b64url(randomBytes(32));
  const keyHash = await sha256Hex(token);
  const prefix = token.slice(0, 20);
  const expiresAt = input?.expiresAt || null;
  const rotatedFrom = input?.rotatedFrom || null;

  const row = {
    id, label, key_hash: keyHash, prefix, scopes: scopes.join(','), key_env: keyEnv,
    created_by: createdBy, created_at: at, expires_at: expiresAt,
    revoked_at: null, revoked_by: null, revoked_reason: null,
    last_used_at: null, rotated_from: rotatedFrom,
  };

  await batch(db, [
    stmt(db,
      `INSERT INTO obj_admin_keys
         (id, label, key_hash, prefix, scopes, key_env, created_by, created_at,
          expires_at, revoked_at, revoked_by, revoked_reason, last_used_at, rotated_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`,
      row.id, row.label, row.key_hash, row.prefix, row.scopes, row.key_env, row.created_by,
      row.created_at, row.expires_at, row.rotated_from),
    auditStmt(db, auditRow({
      keyId: id, action: 'key.created', detail: {
        label, prefix, scopes, key_env: keyEnv, rotated_from: rotatedFrom, created_by: createdBy,
      }, at,
    })),
  ]);

  return { token, key: publicKey(row) };
}

export async function revokeAdminKey(db: Db, id: string, opts: {
  by?: string; reason?: string; now?: string;
} = {}) {
  const existing: any = await first(db, 'SELECT * FROM obj_admin_keys WHERE id = ?', id);
  if (!existing) return { error: 'not_found' as const };
  if (existing.revoked_at) return { key: publicKey(existing), already: true };

  const at = opts.now || nowIso();
  const by = clampText(String(opts.by || 'operator:cli'), 120);
  const reason = clampText(String(opts.reason || ''), 200) || null;

  await batch(db, [
    stmt(db,
      `UPDATE obj_admin_keys SET revoked_at = ?, revoked_by = ?, revoked_reason = ?
        WHERE id = ? AND revoked_at IS NULL`, at, by, reason, id),
    auditStmt(db, auditRow({
      keyId: id, action: 'key.revoked', detail: { reason, revoked_by: by }, at,
    })),
  ]);

  return {
    key: publicKey({ ...existing, revoked_at: at, revoked_by: by, revoked_reason: reason }),
    already: false,
  };
}

export async function rotateAdminKey(db: Db, id: string, opts: {
  by?: string; label?: string; keyEnv?: AdminKeyEnv; scopes?: string[] | string;
  expiresAt?: string | null; now?: string;
} = {}) {
  const existing: any = await first(db, 'SELECT * FROM obj_admin_keys WHERE id = ?', id);
  if (!existing) return { error: 'not_found' as const };
  if (existing.revoked_at) return { error: 'key_revoked' as const };

  const at = opts.now || nowIso();
  const by = clampText(String(opts.by || 'operator:cli'), 120);
  const keyEnv: AdminKeyEnv = opts.keyEnv === 'test' ? 'test'
    : opts.keyEnv === 'live' ? 'live'
      : existing.key_env === 'test' ? 'test' : 'live';
  const scopes = parseAdminScopes(
    opts.scopes && (Array.isArray(opts.scopes) ? opts.scopes.join(',') : opts.scopes) || existing.scopes,
  );
  if (!scopes.length) return { error: 'invalid_scope' as const, bad: [] as string[] };
  const bad = scopes.filter((s) => !ADMIN_SCOPES.includes(s));
  if (bad.length) return { error: 'invalid_scope' as const, bad };
  const label = clampText(String(opts.label || existing.label), 120);
  const expiresAt = opts.expiresAt === undefined ? existing.expires_at : (opts.expiresAt || null);

  const newId = 'admk_' + randomHex(8);
  const token = ADMIN_KEY_ENV[keyEnv] + b64url(randomBytes(32));
  const keyHash = await sha256Hex(token);
  const prefix = token.slice(0, 20);
  const row = {
    id: newId, label, key_hash: keyHash, prefix, scopes: scopes.join(','), key_env: keyEnv,
    created_by: by, created_at: at, expires_at: expiresAt,
    revoked_at: null, revoked_by: null, revoked_reason: null,
    last_used_at: null, rotated_from: id,
  };

  const results = await batch(db, [
    stmt(db,
      `INSERT INTO obj_admin_keys
         (id, label, key_hash, prefix, scopes, key_env, created_by, created_at,
          expires_at, revoked_at, revoked_by, revoked_reason, last_used_at, rotated_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`,
      row.id, row.label, row.key_hash, row.prefix, row.scopes, row.key_env, row.created_by,
      row.created_at, row.expires_at, row.rotated_from),
    stmt(db,
      `UPDATE obj_admin_keys SET revoked_at = ?, revoked_by = ?, revoked_reason = 'rotated'
        WHERE id = ? AND revoked_at IS NULL`, at, by, id),
    auditStmt(db, auditRow({
      keyId: newId, action: 'key.created',
      detail: { label, prefix, scopes, key_env: keyEnv, rotated_from: id, created_by: by }, at,
    })),
    auditStmt(db, auditRow({
      keyId: id, action: 'key.revoked', detail: { reason: 'rotated', revoked_by: by, rotated_to: newId }, at,
    })),
    auditStmt(db, auditRow({
      keyId: newId, action: 'key.rotated', detail: { rotated_from: id, new_key_id: newId, prefix }, at,
    })),
  ]);
  // D1 batches are transactional. If the old key was revoked concurrently the
  // conditional UPDATE changes 0 rows; report that rather than leaving two live keys
  // silently unreconciled (the new row is still committed atomically in the batch).
  const changed = Number(results?.[1]?.meta?.changes ?? 1);
  if (changed === 0) return { error: 'key_revoked' as const };

  return { token, key: publicKey(row), rotated_from: id };
}

/**
 * Verify a bearer token as an admin credential (ARCHITECTURE §1.2).
 * Returns null for any non-admin or invalid/revoked/expired token.
 */
export async function verifyAdminKey(db: Db, token: string, now?: string): Promise<AdminPrincipal | null> {
  if (typeof token !== 'string' || !token) return null;
  if (!token.startsWith(ADMIN_KEY_ENV.live) && !token.startsWith(ADMIN_KEY_ENV.test)) return null;
  if (!db) return null;
  const hash = await sha256Hex(token);
  const row: any = await first(db,
    'SELECT * FROM obj_admin_keys WHERE key_hash = ? AND revoked_at IS NULL', hash);
  if (!row) return null;
  const at = now || nowIso();
  if (row.expires_at && Date.parse(row.expires_at) <= Date.parse(at)) return null;
  const scopes = parseAdminScopes(row.scopes);
  // Throttled last-used stamp: at most one D1 write per key per minute.
  try {
    const cutoff = new Date(Date.parse(at) - 60_000).toISOString();
    await stmt(db,
      `UPDATE obj_admin_keys SET last_used_at = ?
        WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`, at, row.id, cutoff).run();
  } catch (e: any) {
    console.error('admin key last_used_at:', e?.message || e);
  }
  return { kind: 'admin', keyId: row.id, scopes, prefix: row.prefix, keyEnv: row.key_env, label: row.label };
}
