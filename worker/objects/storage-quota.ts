// Concurrency-safe storage accounting for Files (ARCHITECTURE §4.3–§4.4, §4.8).
//
// Every binary upload goes reserve → put → commit:
//   reserve(): one atomic D1 batch inserts/updates the workspace + install
//              counters (`obj_storage_usage`) with the quota and concurrency
//              conditions in the SQL WHERE clause, then records a reservation.
//   put:       the blob bytes go to R2 (content-addressed key).
//   commit():  one atomic batch adds the bytes to `bytes_used`, releases the
//              reservation counters and marks the reservation `committed`.
//   release(): idempotent undo of a reservation on failure (or a stale sweep).
//
// All arithmetic is in SQL; there is no read-then-check. D1 executes a batch
// as one transaction and serialises writes, so two concurrent uploads cannot
// both pass the same conditional UPDATE.
//
// `releaseStaleReservations` and `releaseBlobBytes` are the hooks the GC card
// (G10) calls: stale/orphan reservations are freed by the hourly sweep, and
// deleting a blob row decrements the same counters.

import { first, all, batch, stmt, type Db } from './repo.ts';
import { resolveBlobStore } from './blob-store.ts';

type QuotaError = { error: string; status: number; extra?: Record<string, any> };

export type QuotaLimits = {
  quota: number;
  installQuota: number;
  maxConcurrentUploads: number;
  reservationTtlSeconds: number;
};

export type Reservation = {
  id: string;
  workspaceId: string;
  bytes: number;
  storageKey: string;
  sha256: string;
};

const changes = (result: any) => Number(result?.meta?.changes ?? 0);

function resvId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return 'resv_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isoPlusSeconds(now: string, seconds: number): string {
  return new Date(Date.parse(now) + seconds * 1000).toISOString();
}

export async function storageUsage(db: Db, scopeType: 'workspace' | 'install', scopeId: string) {
  const row = await first(db,
    'SELECT bytes_used, bytes_reserved, inflight_uploads FROM obj_storage_usage WHERE scope_type = ? AND scope_id = ?',
    scopeType, scopeId);
  return {
    bytes_used: Number(row?.bytes_used || 0),
    bytes_reserved: Number(row?.bytes_reserved || 0),
    inflight_uploads: Number(row?.inflight_uploads || 0),
  };
}

/**
 * Reserve `bytes` for one upload. Returns the reservation or a FilesError
 * (`quota_exceeded` scope workspace|install, `too_many_concurrent_uploads`).
 */
export async function reserveUpload(db: Db, input: {
  workspaceId: string;
  principalId?: string | null;
  bytes: number;
  sha256: string;
  storageKey: string;
  limits: QuotaLimits;
  now: string;
}): Promise<{ ok: true; reservation: Reservation } | { ok: false; error: QuotaError }> {
  const { workspaceId, bytes, limits, now } = input;
  const n = Math.max(0, Math.floor(Number(bytes)));
  const id = resvId();
  const expiresAt = isoPlusSeconds(now, Math.max(1, limits.reservationTtlSeconds));

  const results = await batch(db, [
    stmt(db,
      `INSERT OR IGNORE INTO obj_storage_usage
         (scope_type, scope_id, bytes_used, bytes_reserved, inflight_uploads, updated_at)
       VALUES ('workspace', ?, 0, 0, 0, ?)`, workspaceId, now),
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_reserved = bytes_reserved + ?, inflight_uploads = inflight_uploads + 1, updated_at = ?
        WHERE scope_type = 'workspace' AND scope_id = ?
          AND bytes_used + bytes_reserved + ? <= ?
          AND inflight_uploads < ?`, n, now, workspaceId, n, limits.quota, limits.maxConcurrentUploads),
    stmt(db,
      `INSERT OR IGNORE INTO obj_storage_usage
         (scope_type, scope_id, bytes_used, bytes_reserved, inflight_uploads, updated_at)
       VALUES ('install', 'install', 0, 0, 0, ?)`, now),
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_reserved = bytes_reserved + ?, inflight_uploads = inflight_uploads + 1, updated_at = ?
        WHERE scope_type = 'install' AND scope_id = 'install'
          AND bytes_used + bytes_reserved + ? <= ?`, n, now, n, limits.installQuota),
    stmt(db,
      `INSERT INTO obj_upload_reservations
         (id, workspace_id, principal_id, bytes, sha256, storage_key, state, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
      id, workspaceId, input.principalId ?? null, n, input.sha256, input.storageKey, expiresAt, now, now),
  ]);

  const wsOk = changes(results[1]) === 1;
  const installOk = changes(results[3]) === 1;
  if (wsOk && installOk) {
    return {
      ok: true,
      reservation: { id, workspaceId, bytes: n, storageKey: input.storageKey, sha256: input.sha256 },
    };
  }

  // Compensate whatever the batch incremented before reporting the refusal:
  // D1 has no way to abort a batch conditionally on a previous statement's
  // row count, so the undo runs as its own idempotent batch.
  const undo: any[] = [];
  if (wsOk) {
    undo.push(stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_reserved = MAX(0, bytes_reserved - ?), inflight_uploads = MAX(0, inflight_uploads - 1), updated_at = ?
        WHERE scope_type = 'workspace' AND scope_id = ?`, n, now, workspaceId));
  }
  if (installOk) {
    undo.push(stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_reserved = MAX(0, bytes_reserved - ?), inflight_uploads = MAX(0, inflight_uploads - 1), updated_at = ?
        WHERE scope_type = 'install' AND scope_id = 'install'`, n, now));
  }
  undo.push(stmt(db,
    `UPDATE obj_upload_reservations SET state = 'released', updated_at = ? WHERE id = ? AND state = 'reserved'`,
    now, id));
  await batch(db, undo);

  if (!wsOk) {
    const row = await first(db,
      'SELECT bytes_used, bytes_reserved, inflight_uploads FROM obj_storage_usage WHERE scope_type = ? AND scope_id = ?',
      'workspace', workspaceId);
    const used = Number(row?.bytes_used || 0) + Number(row?.bytes_reserved || 0);
    const inflight = Number(row?.inflight_uploads || 0);
    if (inflight >= limits.maxConcurrentUploads) {
      return { ok: false, error: { error: 'too_many_concurrent_uploads', status: 429, extra: { max: limits.maxConcurrentUploads } } };
    }
    return {
      ok: false,
      error: { error: 'quota_exceeded', status: 429, extra: { scope: 'workspace', limit: limits.quota, used } },
    };
  }
  // Workspace reserved, installation refused.
  const row = await first(db,
    'SELECT bytes_used, bytes_reserved FROM obj_storage_usage WHERE scope_type = ? AND scope_id = ?',
    'install', 'install');
  const used = Number(row?.bytes_used || 0) + Number(row?.bytes_reserved || 0);
  return {
    ok: false,
    error: { error: 'quota_exceeded', status: 429, extra: { scope: 'install', limit: limits.installQuota, used } },
  };
}

/**
 * Commit a reservation once the blob row is stored. Idempotent: the counter
 * updates only apply while the reservation is still `reserved`, so a retried
 * commit cannot double-charge. Returns true when this call committed.
 */
export async function commitUploadReservation(db: Db, resv: Reservation, now: string): Promise<boolean> {
  const n = resv.bytes;
  const results = await batch(db, [
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_used = bytes_used + ?, bytes_reserved = MAX(0, bytes_reserved - ?),
              inflight_uploads = MAX(0, inflight_uploads - 1), updated_at = ?
        WHERE scope_type = 'workspace' AND scope_id = ?
          AND EXISTS (SELECT 1 FROM obj_upload_reservations WHERE id = ? AND state = 'reserved')`,
      n, n, now, resv.workspaceId, resv.id),
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_used = bytes_used + ?, bytes_reserved = MAX(0, bytes_reserved - ?),
              inflight_uploads = MAX(0, inflight_uploads - 1), updated_at = ?
        WHERE scope_type = 'install' AND scope_id = 'install'
          AND EXISTS (SELECT 1 FROM obj_upload_reservations WHERE id = ? AND state = 'reserved')`,
      n, n, now, resv.id),
    stmt(db,
      `UPDATE obj_upload_reservations SET state = 'committed', updated_at = ? WHERE id = ? AND state = 'reserved'`,
      now, resv.id),
  ]);
  return changes(results[2]) === 1;
}

/**
 * Release a reservation without charging bytes (failure path, loser of a
 * duplicate race, stale sweep). Idempotent: only the first caller sees
 * `state='reserved'` inside the atomic batch, so counters move once.
 */
export async function releaseUploadReservation(db: Db, reservationId: string, now: string): Promise<boolean> {
  const row = await first(db, 'SELECT * FROM obj_upload_reservations WHERE id = ?', reservationId);
  if (!row || row.state !== 'reserved') return false;
  const n = Number(row.bytes || 0);
  const results = await batch(db, [
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_reserved = MAX(0, bytes_reserved - ?), inflight_uploads = MAX(0, inflight_uploads - 1), updated_at = ?
        WHERE scope_type = 'workspace' AND scope_id = ?
          AND EXISTS (SELECT 1 FROM obj_upload_reservations WHERE id = ? AND state = 'reserved')`,
      n, now, row.workspace_id, reservationId),
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_reserved = MAX(0, bytes_reserved - ?), inflight_uploads = MAX(0, inflight_uploads - 1), updated_at = ?
        WHERE scope_type = 'install' AND scope_id = 'install'
          AND EXISTS (SELECT 1 FROM obj_upload_reservations WHERE id = ? AND state = 'reserved')`,
      n, now, reservationId),
    stmt(db,
      `UPDATE obj_upload_reservations SET state = 'released', updated_at = ? WHERE id = ? AND state = 'reserved'`,
      now, reservationId),
  ]);
  return changes(results[2]) === 1;
}

/**
 * GC hook (G10, ARCHITECTURE §4.8): sweep reservations that expired while
 * still `reserved` (worker died between reserve and commit) and delete any R2
 * object that was written but never got an `obj_file_blobs` row.
 *
 * Returns `{ reservations_released, orphans_deleted, bytes_freed }`.
 */
export async function releaseStaleReservations(db: Db, env: any, opts: {
  now?: string; limit?: number; store?: any; workspaceId?: string | null;
} = {}): Promise<{ reservations_released: number; orphans_deleted: number; bytes_freed: number }> {
  const now = opts.now ?? new Date().toISOString();
  const limit = Math.min(Math.max(Number(opts.limit ?? 200) || 200, 1), 1000);
  const wsFilter = opts.workspaceId ? 'AND workspace_id = ?' : '';
  const wsArgs = opts.workspaceId ? [opts.workspaceId] : [];
  const rows = await all(db,
    `SELECT * FROM obj_upload_reservations
      WHERE state = 'reserved' AND expires_at <= ? ${wsFilter}
      ORDER BY expires_at ASC LIMIT ?`, now, ...wsArgs, limit);
  const store = opts.store ?? resolveBlobStore(env);
  const summary = { reservations_released: 0, orphans_deleted: 0, bytes_freed: 0 };
  for (const row of rows) {
    const key = row.storage_key ? String(row.storage_key) : '';
    let orphan = false;
    if (key) {
      const blob = await first(db, 'SELECT id FROM obj_file_blobs WHERE workspace_id = ? AND storage_key = ?',
        row.workspace_id, key);
      orphan = !blob;
      if (orphan && store) {
        try { await store.delete(key); } catch { /* best effort: DeleteObject is free and idempotent */ }
      }
    }
    const released = await releaseUploadReservation(db, String(row.id), now);
    if (released) {
      summary.reservations_released += 1;
      summary.bytes_freed += Number(row.bytes || 0);
    }
    if (orphan && store) summary.orphans_deleted += 1;
  }
  return summary;
}

/**
 * GC hook (G10): decrement the committed byte counters when a blob row is
 * deleted (`obj_file_blobs` was the source the counters were seeded from).
 * Guards against negative counters; never throws on a missing row.
 */
export async function releaseBlobBytes(db: Db, workspaceId: string, size: number, now: string): Promise<void> {
  const n = Math.max(0, Number(size) || 0);
  await batch(db, [
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_used = MAX(0, bytes_used - ?), updated_at = ?
        WHERE scope_type = 'workspace' AND scope_id = ?`, n, now, workspaceId),
    stmt(db,
      `UPDATE obj_storage_usage
          SET bytes_used = MAX(0, bytes_used - ?), updated_at = ?
        WHERE scope_type = 'install' AND scope_id = 'install'`, n, now),
  ]);
}

/** Helper for the admin report: cross-check counters against the blob table. */
export async function blobBytesSum(db: Db): Promise<number> {
  const row = await first(db, 'SELECT COALESCE(SUM(size), 0) AS used FROM obj_file_blobs');
  return Number(row?.used || 0);
}
