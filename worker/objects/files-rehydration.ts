// On-demand retrieval protocol (C04, ARCHITECTURE §5, §7–§9, §12).
//
// R2 is a temporary cache for binary file versions whose exact bytes a bridge has
// hash-verified and durably stored. When a read path finds that a version's cloud
// blob is missing (evicted) and a durable attestation exists, it enqueues a
// `rehydrate` job in `obj_file_jobs` and answers 202 `rehydrating`. The bridge
// polls `GET /api/v1/bridge/files/jobs`, claims it, and PUTs the restored bytes
// back through `PUT /api/v1/bridge/files/:file_id/versions/:version_id/blob`,
// which restores the SAME version in place (same id, same hash) and returns the
// file to `active`.
//
// Unattested expired files keep the legacy behaviour (410 file_expired / manual
// re-upload): nothing here ever queues a version with no durable attestation.
// Deleted files are never queued or restored.
//
// This module deliberately imports nothing from files.ts (files.ts imports it),
// so the read-path helpers and the bridge operations share one state machine
// without a circular dependency.

import { first, all, run, batch, stmt, type Db } from './repo.ts';
import {
  KINDS, nowIso, json,
  FILES_MAX_BYTES, FILES_QUOTA, FILES_INSTALL_QUOTA,
  FILES_MAX_CONCURRENT_UPLOADS, FILES_RESERVATION_TTL_SECONDS,
} from './types.ts';
import { recordEvent, assetBytes, type Principal } from './service.ts';
import { resolveBlobStore, blobStorageKey, blobStorageKind, putBlobOnce } from './blob-store.ts';
import { reserveUpload, commitUploadReservation, releaseUploadReservation } from './storage-quota.ts';
import { recomputeFileRetention, tempTtlFrom } from './files-retention.ts';

const FILE = KINDS.file;

export const JOB_KINDS: readonly string[] = ['persist', 'rehydrate', 'purge'];
export const REHYDRATE_MAX_ATTEMPTS = 5;
export const JOB_LEASE_SECONDS = 120;
export const REHYDRATE_RETRY_AFTER_MS = 1500;
export const WORKSPACE_PENDING_JOB_CAP = 500;
export const FAILED_JOB_RETRY_COOLDOWN_MS = 10 * 60 * 1000;

export type Row = Record<string, any>;

export type RehydrationError = { error: string; status: number; extra?: Record<string, any>; headers?: Record<string, string> };

const fail = (error: string, status: number, extra: Record<string, any> = {}, headers: Record<string, string> = {}): RehydrationError =>
  ({ error, status, extra, headers });

export const isRehydrationError = (v: any): v is RehydrationError =>
  Boolean(v && typeof v === 'object' && typeof v.error === 'string' && typeof v.status === 'number');

export type FileState = 'active' | 'evicted' | 'rehydrating' | 'expired' | 'deleted' | 'missing';

// ---------------------------------------------------------------- helpers ---

function dataOf(row: Row | null | undefined): Record<string, any> {
  return json(row?.data_json, {});
}

async function rowById(db: Db, workspaceId: string, id: string, kind: string, includeDeleted = false): Promise<Row | null> {
  const row = await first(db,
    `SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
    id, workspaceId, kind);
  return row || null;
}

async function getVersionRow(db: Db, workspaceId: string, fileId: string, versionId: string): Promise<Row | null> {
  const row = await first(db,
    'SELECT * FROM obj_file_versions WHERE id = ? AND file_id = ? AND workspace_id = ?',
    versionId, fileId, workspaceId);
  return row || null;
}

async function blobRowPresent(db: Db, workspaceId: string, blobId: string | null | undefined): Promise<boolean> {
  if (!blobId) return false;
  const row = await first(db,
    'SELECT id FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', blobId, workspaceId);
  return Boolean(row);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newJobId(): string {
  return `fjob_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function newHexToken(bytes = 16): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function clampInt(value: any, fallback: number, lo: number, hi: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), lo), hi);
}

function addSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

function numEnv(value: any, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function limitsFrom(env: any) {
  return {
    maxBytes: numEnv(env?.ORBIT_FILES_MAX_BYTES, FILES_MAX_BYTES),
  };
}

/** Quota/concurrency limits for reserveUpload (same defaults as files.ts limitsFrom). */
function quotaLimitsFrom(env: any) {
  return {
    quota: numEnv(env?.ORBIT_FILES_WORKSPACE_QUOTA, FILES_QUOTA),
    installQuota: numEnv(env?.ORBIT_FILES_INSTALL_QUOTA, FILES_INSTALL_QUOTA),
    maxConcurrentUploads: numEnv(env?.ORBIT_FILES_MAX_CONCURRENT_UPLOADS, FILES_MAX_CONCURRENT_UPLOADS),
    reservationTtlSeconds: numEnv(env?.ORBIT_FILES_RESERVATION_TTL_SECONDS, FILES_RESERVATION_TTL_SECONDS),
  };
}

// ---------------------------------------------------------- state machine ---

/**
 * True when this exact version has a durable attestation. A superseded version is
 * judged only by its own mirror row; the row-level `durable_at` mirrors the current
 * version only (ARCHITECTURE §8.2).
 */
export async function isDurableVersion(db: Db, workspaceId: string, row: Row | null | undefined, version: Row | null | undefined): Promise<boolean> {
  if (!row || !version) return false;
  if (version.durable_at) return true;
  const isCurrent = String(dataOf(row).current_version_id || '') === String(version.id || '');
  if (isCurrent && row.durable_at) return true;
  if (!version.id) return false;
  const d = await first(db,
    'SELECT id FROM obj_file_durable WHERE workspace_id = ? AND file_id = ? AND version_id = ?',
    workspaceId, row.id, version.id);
  return Boolean(d);
}

/**
 * Derived per-file state (ARCHITECTURE §8.2), first matching condition wins:
 *   deleted → text version active → blob present & live → durable+activeJob rehydrating
 *   → durable evicted → expired (legacy / unattested).
 *
 * `blobPresent` defaults to true because every metadata caller that does not pass
 * version info only knows whether the current version's blob is flagged missing.
 */
export function fileStateOf(
  row: Row | null | undefined,
  version: Row | null | undefined,
  ctx: { blobPresent?: boolean; blobMissing?: boolean; activeJob?: Row | null } = {},
): FileState {
  if (!row) return 'missing';
  if (row.deleted_at) return 'deleted';
  const data = dataOf(row);
  const markerExpired = data.retention_state === 'expired' || row.status === 'expired';
  // Inline text is normally always readable, but an explicit expiry marker (the
  // GC sweep / legacy expiry) still reads `expired` so the 410 contract holds.
  if (version && (Number(version.text) === 1 || version.text === true)) return markerExpired ? 'expired' : 'active';
  const blobPresent = ctx.blobPresent !== undefined ? ctx.blobPresent : true;
  const blobMissing = ctx.blobMissing === true || Boolean(version?.blob_missing_at);
  if (blobPresent && !blobMissing && !markerExpired) return 'active';
  const durable = Boolean(version?.durable_at) || (Boolean(row.durable_at)
    && (!version?.id || String(data.current_version_id || '') === String(version.id)));
  if (!durable) return 'expired';
  return ctx.activeJob ? 'rehydrating' : 'evicted';
}

/** Map of version_id → active (pending|claimed) rehydrate job for a workspace. */
export async function activeRehydrateJobsByVersion(db: Db, workspaceId: string): Promise<Map<string, Row>> {
  const rows = await all(db,
    `SELECT * FROM obj_file_jobs
      WHERE workspace_id = ? AND kind = 'rehydrate' AND state IN ('pending', 'claimed')`,
    workspaceId);
  const map = new Map<string, Row>();
  for (const r of rows as Row[]) map.set(String(r.version_id), r);
  return map;
}

export async function activeRehydrateJob(db: Db, workspaceId: string, versionId: string): Promise<Row | null> {
  const row = await first(db,
    `SELECT * FROM obj_file_jobs
      WHERE workspace_id = ? AND kind = 'rehydrate' AND version_id = ? AND state IN ('pending', 'claimed')
      ORDER BY created_at ASC LIMIT 1`,
    workspaceId, versionId);
  return row || null;
}

export async function latestRehydrateJob(db: Db, workspaceId: string, versionId: string): Promise<Row | null> {
  const row = await first(db,
    `SELECT * FROM obj_file_jobs
      WHERE workspace_id = ? AND kind = 'rehydrate' AND version_id = ?
      ORDER BY created_at DESC LIMIT 1`,
    workspaceId, versionId);
  return row || null;
}

// ------------------------------------------------------------- job views ---

export function jobView(job: Row): Record<string, any> {
  return {
    id: job.id,
    kind: job.kind,
    file_id: job.file_id,
    version_id: job.version_id,
    sha256: job.sha256,
    bytes: Number(job.bytes),
    mime: job.mime || null,
    filename: job.filename ?? undefined,
    reason: job.reason || null,
    state: job.state,
    attempts: Number(job.attempts || 0),
    max_attempts: Number(job.max_attempts || REHYDRATE_MAX_ATTEMPTS),
    last_error: job.last_error || null,
    next_attempt_at: job.next_attempt_at || null,
    lease_owner: job.lease_owner || null,
    lease_expires_at: job.lease_expires_at || null,
    created_at: job.created_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at || null,
  };
}

function publicJob(job: Row): Record<string, any> {
  const v = jobView(job);
  delete v.lease_owner;
  delete v.lease_expires_at;
  return v;
}

// -------------------------------------------------------- job enqueueing ---

export type EnsureJobResult = {
  job?: Row | null;
  created?: boolean;
  skipped?: 'missing' | 'deleted' | 'no_version' | 'not_binary' | 'unattested'
    | 'failed_cooldown' | 'queue_cap';
  unavailable_reason?: string | null;
};

/**
 * Create (or reuse) the single active rehydration job for a version
 * (ARCHITECTURE §9.1). Never queues a deleted file, a text version, or a version
 * with no durable attestation. Deduped by the partial unique index
 * (workspace, kind, version) WHERE state IN ('pending','claimed').
 */
export async function ensureRehydrationJob(
  db: Db, principal: Principal, _env: any, row: Row | null, version: Row | null,
  opts: { reason?: string; now?: string } = {},
): Promise<EnsureJobResult> {
  if (!row) return { skipped: 'missing' };
  if (row.deleted_at) return { skipped: 'deleted' };
  if (!version) return { skipped: 'no_version' };
  if (Number(version.text) === 1 || version.text === true) return { skipped: 'not_binary' };
  const now = opts.now || nowIso();
  const ws = principal.workspaceId;

  if (!(await isDurableVersion(db, ws, row, version))) return { skipped: 'unattested' };

  const active = await activeRehydrateJob(db, ws, String(version.id));
  if (active) return { job: active, created: false };

  const failed = await latestRehydrateJob(db, ws, String(version.id));
  if (failed && failed.state === 'failed') {
    const endedAt = Date.parse(failed.completed_at || failed.updated_at || '') || 0;
    if (endedAt && Date.parse(now) - endedAt < FAILED_JOB_RETRY_COOLDOWN_MS) {
      // A terminal failure (non-retryable, or attempts exhausted) does not spin:
      // the read answers 503 rehydration_unavailable until the cooldown passes.
      return {
        skipped: 'failed_cooldown', job: failed,
        unavailable_reason: failed.last_error || 'durable_copy_unavailable',
      };
    }
  }

  const pending = await first(db,
    `SELECT COUNT(*) AS n FROM obj_file_jobs
      WHERE workspace_id = ? AND kind = 'rehydrate' AND state IN ('pending', 'claimed')`, ws);
  if (Number(pending?.n || 0) >= WORKSPACE_PENDING_JOB_CAP) return { skipped: 'queue_cap' };

  const id = newJobId();
  try {
    await run(db,
      `INSERT INTO obj_file_jobs
        (id, workspace_id, kind, file_id, version_id, sha256, bytes, mime, reason,
         state, attempts, max_attempts, requested_by, created_at, updated_at)
       VALUES (?, ?, 'rehydrate', ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      id, ws, row.id, version.id, version.content_hash, Number(version.size), version.mime || null,
      opts.reason || 'content', REHYDRATE_MAX_ATTEMPTS, principal.id, now, now);
  } catch (error) {
    // Lost the insert race against a concurrent reader: reuse the winner.
    const raced = await activeRehydrateJob(db, ws, String(version.id));
    if (raced) return { job: raced, created: false };
    throw error;
  }
  const job = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', id, ws);
  await recordEvent(db, principal, {
    objectId: String(row.id),
    type: 'file.rehydrate_requested',
    actor: `${principal.kind}:${principal.id}`,
    payload: {
      file_id: row.id, version_id: version.id, sha256: version.content_hash,
      reason: opts.reason || 'content', job_id: id,
    },
    createdAt: now,
  });
  return { job, created: true };
}

/**
 * 202 response object for a read path that found a durable-but-missing version
 * (or an existing pending job). Callers return this as a FilesError.
 */
export function rehydratingError(row: Row, version: Row | null, job: Row | null | undefined, extra: Record<string, any> = {}): RehydrationError {
  return fail('rehydrating', 202, {
    state: 'rehydrating',
    file_id: row.id,
    version_id: version?.id || null,
    job_id: job?.id || null,
    retry_after_ms: REHYDRATE_RETRY_AFTER_MS,
    ...extra,
  }, { 'retry-after': '2' });
}

export function rehydrationUnavailableError(row: Row, version: Row | null, reason: string, extra: Record<string, any> = {}): RehydrationError {
  return fail('rehydration_unavailable', 503, {
    state: 'evicted',
    file_id: row.id,
    version_id: version?.id || null,
    unavailable_reason: reason || 'durable_copy_unavailable',
    retry_after_ms: REHYDRATE_RETRY_AFTER_MS,
    ...extra,
  }, { 'retry-after': '30' });
}

/**
 * Enqueue a `persist` job for a freshly written binary version (ARCHITECTURE
 * §5.1). Text versions never get one. Idempotent through the partial unique index.
 */
export async function ensurePersistJob(db: Db, principal: Principal, input: {
  fileId: string; versionId: string; sha256: string; bytes: number; mime?: string | null; now?: string;
}): Promise<string | null> {
  const now = input.now || nowIso();
  const id = newJobId();
  await run(db,
    `INSERT OR IGNORE INTO obj_file_jobs
      (id, workspace_id, kind, file_id, version_id, sha256, bytes, mime, state, attempts, max_attempts, requested_by, created_at, updated_at)
     VALUES (?, ?, 'persist', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    id, principal.workspaceId, input.fileId, input.versionId, input.sha256, input.bytes,
    input.mime || null, REHYDRATE_MAX_ATTEMPTS, principal.id, now, now);
  const row = await first(db,
    `SELECT id FROM obj_file_jobs
      WHERE workspace_id = ? AND kind = 'persist' AND version_id = ? AND state IN ('pending', 'claimed')`,
    principal.workspaceId, input.versionId);
  return row ? String(row.id) : null;
}

/** Cancel non-terminal jobs for a file (superseded version, explicit deletion). */
export async function cancelActiveJobsForFile(db: Db, workspaceId: string, fileId: string, reason: string, now = nowIso(),
  kinds: string[] = ['persist', 'rehydrate', 'purge']): Promise<number> {
  const kindList = kinds.filter((k) => JOB_KINDS.includes(k));
  const placeholders = kindList.map(() => '?').join(', ');
  const res = await run(db,
    `UPDATE obj_file_jobs
        SET state = 'failed', last_error = ?, completed_at = ?, updated_at = ?,
            lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
      WHERE workspace_id = ? AND file_id = ? AND state IN ('pending', 'claimed')
        AND kind IN (${placeholders})`,
    reason, now, now, workspaceId, fileId, ...kindList);
  return Number((res as any)?.meta?.changes ?? 0);
}

/**
 * Explicit deletion (ARCHITECTURE §12): cancel the file's non-terminal jobs and
 * enqueue one `purge` job per durably-attested version so the bridge drops its
 * local copy too. Deleted files are never retrieved.
 */
export async function enqueuePurgeForDeletedFile(db: Db, principal: Principal, fileId: string, now = nowIso()): Promise<number> {
  const ws = principal.workspaceId;
  await cancelActiveJobsForFile(db, ws, fileId, 'file_deleted', now);
  const versions = await all(db,
    `SELECT v.id, v.content_hash, v.size, v.mime FROM obj_file_versions v
      WHERE v.workspace_id = ? AND v.file_id = ?
        AND (v.durable_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM obj_file_durable d
           WHERE d.workspace_id = v.workspace_id AND d.file_id = v.file_id AND d.version_id = v.id))`,
    ws, fileId);
  let created = 0;
  for (const v of versions as Row[]) {
    const id = newJobId();
    const res = await run(db,
      `INSERT OR IGNORE INTO obj_file_jobs
        (id, workspace_id, kind, file_id, version_id, sha256, bytes, mime, state, attempts, max_attempts, requested_by, created_at, updated_at)
       VALUES (?, ?, 'purge', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      id, ws, fileId, v.id, v.content_hash, Number(v.size), v.mime || null,
      REHYDRATE_MAX_ATTEMPTS, principal.id, now, now);
    if (Number((res as any)?.meta?.changes ?? 0) > 0) created += 1;
  }
  return created;
}

// ------------------------------------------------------------ blob upload ---

/**
 * Store content-addressed bytes with quota reservation (the same path as a normal
 * upload; ARCHITECTURE §4.4). Shared by files.ts (uploads) and the restore path.
 */
export async function putBlob(db: Db, principal: Principal, env: any, bytes: Uint8Array, mime: string):
  Promise<{ blobId: string; storageKey: string } | RehydrationError> {
  const hash = await sha256Hex(bytes);
  // Content-addressed dedupe short-circuit: identical bytes already stored in
  // this workspace cost no new blob, so no reservation and no quota charge.
  const existing = await first(db,
    'SELECT * FROM obj_file_blobs WHERE workspace_id = ? AND sha256 = ?', principal.workspaceId, hash);
  if (existing) return { blobId: existing.id, storageKey: existing.storage_key };
  const store = resolveBlobStore(env);
  if (!store) return fail('storage_unavailable', 503);
  const key = blobStorageKey(principal.workspaceId, hash);
  const reserved = await reserveUpload(db, {
    workspaceId: principal.workspaceId,
    principalId: principal.id,
    bytes: bytes.length,
    sha256: hash,
    storageKey: key,
    limits: quotaLimitsFrom(env),
    now: nowIso(),
  });
  if (!reserved.ok) return fail(reserved.error.error, reserved.error.status, reserved.error.extra);
  const resv = reserved.reservation;

  let blobInserted = false;
  try {
    // A concurrent first-time upload of the same bytes writes the same key; R2
    // rejects the overlapping put with 10058 (D1-R). putBlobOnce treats that as
    // success only once the object exists with these exact bytes.
    const stored = await putBlobOnce(store, key, bytes, mime, hash);
    if (stored === 'failed') {
      await releaseUploadReservation(db, resv.id, nowIso());
      return fail('storage_unavailable', 503, { retryable: true });
    }
    const blobId = `blob_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const at = nowIso();
    // Insert-or-share: two first-time uploads of the same bytes can both miss the
    // SELECT above and reach here. obj_file_blobs is UNIQUE(workspace_id, sha256),
    // so the loser of that race shares the winner's row instead of throwing
    // (D1) — and releases its own reservation instead of charging the bytes twice.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const inserted = await run(db,
        `INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, sha256) DO NOTHING`,
        blobId, principal.workspaceId, hash, bytes.length, mime, blobStorageKind(env), key, at);
      if (Number(inserted?.meta?.changes ?? 1) > 0) {
        blobInserted = true;
        // Commit moves the reserved bytes into bytes_used (idempotent).
        await commitUploadReservation(db, resv, nowIso());
        return { blobId, storageKey: key };
      }
      const winner = await first(db,
        'SELECT id, storage_key FROM obj_file_blobs WHERE workspace_id = ? AND sha256 = ?',
        principal.workspaceId, hash);
      if (winner) {
        // The winner's bytes are already charged; this upload shares them.
        await releaseUploadReservation(db, resv.id, nowIso());
        return { blobId: winner.id, storageKey: winner.storage_key };
      }
    }
    // The row neither stayed ours nor became readable: report rather than hand
    // back a blob id that no version can resolve.
    await releaseUploadReservation(db, resv.id, nowIso());
    return fail('blob_conflict', 500, { retryable: true });
  } catch (error) {
    // Any exception after the reservation is taken must not leak accounting:
    // commit if our blob row landed, otherwise release the reservation.
    if (blobInserted) await commitUploadReservation(db, resv, nowIso()).catch(() => {});
    else await releaseUploadReservation(db, resv.id, nowIso()).catch(() => {});
    throw error;
  }
}

// ----------------------------------------------------------- bridge: jobs ---

/**
 * Due jobs for a bridge's workspace (ARCHITECTURE §5.2): pending jobs whose
 * backoff has elapsed, plus claimed jobs whose lease expired (reclaimable).
 * Order: rehydrate (a person is waiting) → purge → persist, then oldest first.
 */
export async function listBridgeJobs(db: Db, principal: Principal, opts: {
  limit?: number; kinds?: string[]; now?: string;
} = {}): Promise<{ jobs: Record<string, any>[]; server_time: string }> {
  const now = opts.now || nowIso();
  const limit = clampInt(opts.limit ?? 5, 5, 1, 50);
  const kinds = (opts.kinds && opts.kinds.length ? opts.kinds : [...JOB_KINDS])
    .filter((k) => JOB_KINDS.includes(k));
  const kindList = kinds.length ? kinds : [...JOB_KINDS];
  const placeholders = kindList.map(() => '?').join(', ');
  const rows = await all(db,
    `SELECT j.*, o.title AS filename
       FROM obj_file_jobs j
       LEFT JOIN obj_objects o ON o.id = j.file_id AND o.workspace_id = j.workspace_id
      WHERE j.workspace_id = ?
        AND j.kind IN (${placeholders})
        AND (
          (j.state = 'pending' AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?))
          OR (j.state = 'claimed' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at <= ?)
        )
      ORDER BY CASE j.kind WHEN 'rehydrate' THEN 0 WHEN 'purge' THEN 1 ELSE 2 END,
               j.created_at ASC, j.id ASC
      LIMIT ?`,
    principal.workspaceId, ...kindList, now, now, limit);
  return { jobs: (rows as Row[]).map(publicJob), server_time: now };
}

function claimableClause(): string {
  return `((state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
        OR (state = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))`;
}

/**
 * Atomically lease one due job to this bridge (ARCHITECTURE §5.2). Returns the raw
 * claim token once; only its sha256 is ever stored.
 */
export async function claimBridgeJob(db: Db, principal: Principal, jobId: string, body: any, now = nowIso()):
  Promise<{ job: Record<string, any>; claim_token: string; lease_expires_at: string } | RehydrationError> {
  const job = await first(db,
    'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, principal.workspaceId);
  if (!job) return fail('not_found', 404);
  const due = (job.state === 'pending' && (!job.next_attempt_at || job.next_attempt_at <= now))
    || (job.state === 'claimed' && job.lease_expires_at && job.lease_expires_at <= now);
  if (!due) return fail('not_claimable', 409, { job_id: jobId, state: job.state });

  const token = newHexToken(16);
  const tokenHash = await sha256Hex(new TextEncoder().encode(token));
  const leaseExpiresAt = addSeconds(now, JOB_LEASE_SECONDS);
  const worker = typeof body?.worker === 'string' && body.worker.trim()
    ? body.worker.trim().slice(0, 120)
    : (typeof (principal as any).name === 'string' ? (principal as any).name.slice(0, 120) : String(principal.id));
  const res = await run(db,
    `UPDATE obj_file_jobs
        SET state = 'claimed', lease_owner = ?, lease_expires_at = ?, claim_token_hash = ?,
            attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND workspace_id = ? AND (${claimableClause()})`,
    worker, leaseExpiresAt, tokenHash, now, jobId, principal.workspaceId, now, now);
  if (Number((res as any)?.meta?.changes ?? 0) === 0) {
    return fail('not_claimable', 409, { job_id: jobId });
  }
  const fresh = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, principal.workspaceId);
  return { job: publicJob(fresh!), claim_token: token, lease_expires_at: leaseExpiresAt };
}

async function claimTokenOk(job: Row, token: string | null | undefined, now: string): Promise<{ ok: boolean; viaLease: boolean }> {
  const leaseExpired = Boolean(job.lease_expires_at && job.lease_expires_at <= now);
  if (token && job.claim_token_hash) {
    const hash = await sha256Hex(new TextEncoder().encode(String(token)));
    if (hash === job.claim_token_hash) return { ok: true, viaLease: false };
  }
  if (leaseExpired) return { ok: true, viaLease: true };
  return { ok: false, viaLease: false };
}

/**
 * Record a failure (ARCHITECTURE §5.2): retryable failures with attempts left go
 * back to pending with exponential backoff (30 s · 2^attempts, capped at 1 h);
 * anything else is terminal `failed` so content-status can report a clear reason.
 */
export async function failBridgeJob(db: Db, principal: Principal, jobId: string, body: any, now = nowIso()):
  Promise<{ job: Record<string, any> } | RehydrationError> {
  const job = await first(db,
    'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, principal.workspaceId);
  if (!job) return fail('not_found', 404);
  if (job.state === 'done' || job.state === 'failed') {
    return { job: publicJob(job) }; // idempotent repeat
  }
  if (job.state !== 'claimed') return fail('not_claimed', 409, { job_id: jobId, state: job.state });
  const token = body?.claim_token ?? body?.claimToken ?? null;
  const auth = await claimTokenOk(job, token, now);
  if (!auth.ok) return fail('claim_lost', 409, { job_id: jobId });

  const message = String(body?.error ?? body?.message ?? 'failed').slice(0, 500) || 'failed';
  const retryable = body?.retryable !== false;
  const attempts = Number(job.attempts || 0);
  const max = Number(job.max_attempts || REHYDRATE_MAX_ATTEMPTS);
  if (retryable && attempts < max) {
    const delaySeconds = Math.min(30 * 2 ** attempts, 3600);
    const nextAttemptAt = addSeconds(now, delaySeconds);
    await run(db,
      `UPDATE obj_file_jobs
          SET state = 'pending', last_error = ?, next_attempt_at = ?,
              lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
      message, nextAttemptAt, now, jobId, principal.workspaceId);
  } else {
    await run(db,
      `UPDATE obj_file_jobs
          SET state = 'failed', last_error = ?, completed_at = ?, next_attempt_at = NULL,
              lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
      message, now, now, jobId, principal.workspaceId);
  }
  const fresh = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, principal.workspaceId);
  return { job: publicJob(fresh!) };
}

/**
 * Complete a `purge` job (ARCHITECTURE §5.2). `persist` and `rehydrate` jobs are
 * completed by the attestation endpoint and the restore upload respectively.
 */
export async function completeBridgeJob(db: Db, principal: Principal, jobId: string, body: any, now = nowIso()):
  Promise<{ ok: true; job: Record<string, any>; duplicate?: boolean } | RehydrationError> {
  const job = await first(db,
    'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, principal.workspaceId);
  if (!job) return fail('not_found', 404);
  if (job.state === 'done') return { ok: true, job: publicJob(job), duplicate: true };
  if (job.kind !== 'purge') {
    return fail('complete_via_attestation', 409, { job_id: jobId, kind: job.kind });
  }
  if (job.state !== 'claimed' && job.state !== 'pending') return fail('not_claimable', 409, { job_id: jobId, state: job.state });
  const token = body?.claim_token ?? body?.claimToken ?? null;
  if (job.state === 'claimed') {
    const auth = await claimTokenOk(job, token, now);
    if (!auth.ok) return fail('claim_lost', 409, { job_id: jobId });
  }
  await run(db,
    `UPDATE obj_file_jobs
        SET state = 'done', completed_at = ?, updated_at = ?, last_error = NULL,
            lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
      WHERE id = ? AND workspace_id = ?`,
    now, now, jobId, principal.workspaceId);
  const fresh = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, principal.workspaceId);
  return { ok: true, job: publicJob(fresh!) };
}

// --------------------------------------------------- bridge: bytes in/out ---

async function readVersionBytesFor(db: Db, env: any, workspaceId: string, version: Row): Promise<Uint8Array | null> {
  if (Number(version.text) === 1 || version.text === true) {
    return new TextEncoder().encode(version.content ?? '');
  }
  if (version.blob_id) {
    const blob = await first(db,
      'SELECT storage_key FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', version.blob_id, workspaceId);
    if (!blob) return null;
    const store = resolveBlobStore(env);
    if (!store) return null;
    return store.get(blob.storage_key);
  }
  if (version.legacy_asset_id) {
    const asset = await first(db,
      'SELECT data FROM obj_assets WHERE id = ? AND workspace_id = ?', version.legacy_asset_id, workspaceId);
    if (!asset) return null;
    return assetBytes(asset.data);
  }
  return null;
}

/**
 * GET /api/v1/bridge/files/:file_id/versions/:version_id/blob — download bytes for
 * a version the bridge has an outstanding persist/rehydrate job for. This is not a
 * general content endpoint: without a job it answers 409 no_job (ARCHITECTURE §5.3).
 */
export async function getBridgeBlob(db: Db, env: any, principal: Principal, fileId: string, versionId: string):
  Promise<{ bytes: Uint8Array; version: Row; mime: string; sha256: string } | RehydrationError> {
  const row = await rowById(db, principal.workspaceId, fileId, FILE);
  if (!row) return fail('not_found', 404);
  const version = await getVersionRow(db, principal.workspaceId, fileId, versionId);
  if (!version) return fail('not_found', 404);
  const job = await first(db,
    `SELECT id FROM obj_file_jobs
      WHERE workspace_id = ? AND file_id = ? AND version_id = ? AND kind IN ('persist', 'rehydrate')
        AND state IN ('pending', 'claimed')
      LIMIT 1`,
    principal.workspaceId, fileId, versionId);
  if (!job) {
    // Reconcile repair (Addendum A.1): a bridge that already attested this exact
    // version may re-fetch R2 bytes to repair/verify its durable copy without a
    // pending job. Any other version still needs an outstanding job.
    const durable = await first(db,
      'SELECT id FROM obj_file_durable WHERE workspace_id = ? AND file_id = ? AND version_id = ?',
      principal.workspaceId, fileId, versionId);
    if (!durable) return fail('no_job', 409, { file_id: fileId, version_id: versionId });
  }
  if (Number(version.text) === 1 || version.text === true) return fail('not_binary', 409);
  const bytes = await readVersionBytesFor(db, env, principal.workspaceId, version);
  if (bytes === null) return fail('content_unavailable', 410, { file_id: fileId, version_id: versionId });
  return { bytes, version, mime: version.mime || 'application/octet-stream', sha256: String(version.content_hash) };
}

/**
 * PUT /api/v1/bridge/files/:file_id/versions/:version_id/blob — restore the exact
 * bytes of one version for a claimed rehydrate job (ARCHITECTURE §9.2).
 * Restores the SAME version id in place; a new version is never created, so every
 * stable id (Inbox ref, artifact link, Work manifest) keeps working.
 */
export async function restoreVersionBlob(db: Db, principal: Principal, env: any, fileId: string, versionId: string, input: {
  bytes: Uint8Array; jobId?: string | null; claimToken?: string | null; sha256Header?: string | null; now?: string;
}): Promise<{ ok: true; file: Record<string, any>; version: Record<string, any>; job: Record<string, any>; duplicate?: boolean } | RehydrationError> {
  const now = input.now || nowIso();
  const ws = principal.workspaceId;
  const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(0);

  const row = await rowById(db, ws, fileId, FILE);
  if (!row) {
    const tomb = await rowById(db, ws, fileId, FILE, true);
    if (tomb) return fail('not_found', 404, { state: 'deleted', detail: 'file_deleted', file_id: fileId });
    return fail('not_found', 404);
  }
  const version = await getVersionRow(db, ws, fileId, versionId);
  if (!version) return fail('not_found', 404, { detail: 'version_not_found' });
  if (Number(version.text) === 1 || version.text === true) return fail('not_binary', 409);

  const jobId = String(input.jobId || '').trim();
  if (!jobId) return fail('job_required', 400, { detail: 'x-orbit-job header required' });
  const job = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, ws);
  if (!job) return fail('job_not_found', 404, { job_id: jobId });
  if (job.kind !== 'rehydrate' || String(job.file_id) !== fileId || String(job.version_id) !== versionId) {
    return fail('job_mismatch', 409, { job_id: jobId, kind: job.kind, file_id: fileId, version_id: versionId });
  }

  const blobPresent = await blobRowPresent(db, ws, version.blob_id);
  const markerExpired = dataOf(row).retention_state === 'expired' || row.status === 'expired';
  if (blobPresent && !version.blob_missing_at && !markerExpired) {
    // Double upload after a restore (or lease reclaim): idempotent, discard bytes.
    if (job.state !== 'done') {
      await run(db,
        `UPDATE obj_file_jobs
            SET state = 'done', completed_at = ?, updated_at = ?, last_error = NULL,
                lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
          WHERE id = ? AND workspace_id = ?`, now, now, jobId, ws);
    }
    const freshJob = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, ws);
    return fail('already_active', 409, {
      state: 'active', file_id: fileId, version_id: versionId, job_id: jobId,
      job: publicJob(freshJob!),
    });
  }

  if (job.state !== 'claimed') {
    return fail('claim_lost', 409, { job_id: jobId, state: job.state });
  }
  const auth = await claimTokenOk(job, input.claimToken ?? null, now);
  if (!auth.ok) return fail('claim_lost', 409, { job_id: jobId });

  const limits = limitsFrom(env);
  if (bytes.length > limits.maxBytes) return fail('file_too_large', 413, { max: limits.maxBytes });
  const sha = await sha256Hex(bytes);
  const failJob = async (reason: string) => {
    await run(db,
      `UPDATE obj_file_jobs
          SET state = 'failed', last_error = ?, completed_at = ?, updated_at = ?, next_attempt_at = NULL,
              lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
        WHERE id = ? AND workspace_id = ?`, reason, now, now, jobId, ws);
  };
  if (input.sha256Header && String(input.sha256Header).trim().toLowerCase() !== sha) {
    await failJob('sha_mismatch');
    return fail('sha_mismatch', 409, { submitted: sha, header: String(input.sha256Header).trim().toLowerCase() });
  }
  if (sha !== String(version.content_hash) || sha !== String(job.sha256)) {
    await failJob('sha_mismatch');
    return fail('sha_mismatch', 409, { submitted: sha, expected: version.content_hash, file_id: fileId, version_id: versionId });
  }
  if (bytes.length !== Number(version.size) || bytes.length !== Number(job.bytes)) {
    await failJob('size_mismatch');
    return fail('size_mismatch', 409, { submitted: bytes.length, expected: Number(version.size), file_id: fileId, version_id: versionId });
  }

  // Store the restored bytes through the normal quota reservation path.
  const stored = await putBlob(db, principal, env, bytes, version.mime || 'application/octet-stream');
  if (isRehydrationError(stored)) {
    const retryable = stored.error === 'storage_unavailable' || stored.error === 'quota_exceeded'
      || stored.error === 'too_many_concurrent_uploads';
    if (retryable) {
      // Put the job back with backoff so the restore succeeds once space exists.
      const attempts = Number(job.attempts || 0);
      const max = Number(job.max_attempts || REHYDRATE_MAX_ATTEMPTS);
      const delaySeconds = Math.min(30 * 2 ** Math.max(attempts, 1), 3600);
      if (attempts >= max) {
        await run(db,
          `UPDATE obj_file_jobs
              SET state = 'failed', last_error = ?, completed_at = ?, next_attempt_at = NULL, updated_at = ?,
                  lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
            WHERE id = ? AND workspace_id = ?`,
          stored.error, now, now, jobId, ws);
      } else {
        await run(db,
          `UPDATE obj_file_jobs
              SET state = 'pending', last_error = ?, next_attempt_at = ?, updated_at = ?,
                  lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
            WHERE id = ? AND workspace_id = ?`,
          stored.error, addSeconds(now, delaySeconds), now, jobId, ws);
      }
    }
    return stored;
  }

  const isCurrentVersion = String(dataOf(row).current_version_id || '') === versionId;
  const statements = [
    stmt(db,
      `UPDATE obj_file_versions SET blob_id = ?, blob_missing_at = NULL
        WHERE id = ? AND file_id = ? AND workspace_id = ?`,
      stored.blobId, versionId, fileId, ws),
    stmt(db,
      `UPDATE obj_file_jobs
          SET state = 'done', completed_at = ?, updated_at = ?, last_error = NULL, next_attempt_at = NULL,
              lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
        WHERE id = ? AND workspace_id = ?`,
      now, now, jobId, ws),
  ];
  if (isCurrentVersion) {
    // Only the live version clears the row-level eviction marker; restoring a
    // superseded revision must not pretend the current version is available.
    statements.splice(1, 0, stmt(db,
      `UPDATE obj_objects SET data_json = json_remove(data_json, '$.retention_state')
        WHERE id = ? AND workspace_id = ?`,
      fileId, ws));
  }
  await batch(db, statements);

  // Reading the restored current version is activity: an attested temp file goes
  // back on its TTL clock; protected classes stay without an expiry.
  const retention = isCurrentVersion
    ? await recomputeFileRetention(db, ws, fileId, {
      now, tempTtlSeconds: tempTtlFrom(env), clearExpired: true, activity: true,
    })
    : { retention_class: row.retention_class ?? null, expires_at: row.expires_at ?? null };
  await recordEvent(db, principal, {
    objectId: fileId, type: 'file.rehydrated', actor: `bridge:${principal.id}`,
    payload: {
      file_id: fileId, version_id: versionId, sha256: sha, bytes: bytes.length,
      job_id: jobId, restored_version: Number(version.version), via: 'bridge',
      retention_class: retention.retention_class, expires_at: retention.expires_at,
    },
    createdAt: now,
  });

  const freshRow = await rowById(db, ws, fileId, FILE);
  const freshVersion = await getVersionRow(db, ws, fileId, versionId);
  const freshJob = await first(db, 'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?', jobId, ws);
  const freshData = dataOf(freshRow);
  const freshState = isCurrentVersion
    ? 'active'
    : (freshData.retention_state === 'expired' || freshRow!.status === 'expired' ? 'evicted' : 'active');
  return {
    ok: true,
    file: {
      id: fileId,
      filename: freshRow!.title,
      state: freshState,
      content_available: freshState === 'active',
      retention_class: freshRow!.retention_class || 'legacy',
      expires_at: freshRow!.expires_at || null,
      durable: true,
      durable_at: freshRow!.durable_at || null,
      current_version_id: freshData.current_version_id || null,
      content_hash: freshData.content_hash || null,
      size: Number(freshData.size ?? bytes.length),
      mime: freshData.mime || 'application/octet-stream',
    },
    version: {
      id: freshVersion!.id,
      version: Number(freshVersion!.version),
      content_hash: freshVersion!.content_hash,
      size: Number(freshVersion!.size),
      mime: freshVersion!.mime,
      text: false,
      source: freshVersion!.source,
      created_at: freshVersion!.created_at,
    },
    job: publicJob(freshJob!),
  };
}

// -------------------------------------------------- status + liveness info ---

export async function bridgeLastSeenAt(db: Db, workspaceId: string): Promise<string | null> {
  let latest: string | null = null;
  try {
    const row = await first(db,
      'SELECT MAX(last_used_at) AS t FROM obj_runner_activity WHERE workspace_id = ?', workspaceId);
    if (row?.t) latest = String(row.t);
  } catch { /* table absent on some editions */ }
  try {
    // Hosted keeps runner-key liveness in obj_api_tokens.last_used_at (a column the
    // shared schema does not have; the query is expected to fail there).
    const row = await first(db,
      `SELECT MAX(last_used_at) AS t FROM obj_api_tokens
        WHERE workspace_id = ? AND revoked_at IS NULL AND last_used_at IS NOT NULL`, workspaceId);
    if (row?.t && (!latest || String(row.t) > latest)) latest = String(row.t);
  } catch { /* no last_used_at column on this edition */ }
  return latest;
}

/**
 * GET /api/v1/files/:id/content-status — the status object the UI polls while a
 * file is rehydrating (ARCHITECTURE §9.3).
 */
export async function getFileContentStatus(db: Db, principal: Principal, _env: any, id: string):
  Promise<Record<string, any> | RehydrationError> {
  const ws = principal.workspaceId;
  const row = await rowById(db, ws, id, FILE, true);
  if (!row) return fail('not_found', 404);
  const data = dataOf(row);
  const version = data.current_version_id
    ? await getVersionRow(db, ws, id, String(data.current_version_id))
    : null;
  const blobPresent = version && !version.text ? await blobRowPresent(db, ws, version.blob_id) : false;
  const activeJob = version ? await activeRehydrateJob(db, ws, String(version.id)) : null;
  const latestJob = version ? await latestRehydrateJob(db, ws, String(version.id)) : null;
  const durableRow = version
    ? await first(db,
      'SELECT * FROM obj_file_durable WHERE workspace_id = ? AND file_id = ? AND version_id = ?',
      ws, id, version.id)
    : null;
  const job = activeJob || latestJob;
  const state = fileStateOf(row, version, {
    blobPresent: version && !version.text ? blobPresent : true,
    blobMissing: Boolean(version?.blob_missing_at),
    activeJob,
  });

  let unavailableReason: string | null = null;
  if (state === 'evicted' && latestJob && latestJob.state === 'failed') {
    const endedAt = Date.parse(latestJob.completed_at || latestJob.updated_at || '') || 0;
    if (endedAt && Date.now() - endedAt < FAILED_JOB_RETRY_COOLDOWN_MS) {
      unavailableReason = latestJob.last_error || 'durable_copy_unavailable';
    }
  }

  const pending = state === 'rehydrating' || state === 'evicted';
  const statusJob = job ? {
    id: job.id,
    state: job.state,
    attempts: Number(job.attempts || 0),
    max_attempts: Number(job.max_attempts || REHYDRATE_MAX_ATTEMPTS),
    reason: job.reason || null,
    created_at: job.created_at,
    last_error: job.last_error || null,
    next_attempt_at: job.next_attempt_at || null,
    completed_at: job.completed_at || null,
  } : null;

  return {
    file_id: id,
    version_id: version?.id || null,
    state,
    content_available: state === 'active',
    retention_state: row.deleted_at ? 'deleted' : (data.retention_state === 'expired' || row.status === 'expired' ? 'expired' : 'active'),
    expires_at: row.expires_at || null,
    durable: {
      attested: Boolean(durableRow) || Boolean(version?.durable_at) || Boolean(row.durable_at),
      attested_at: durableRow?.verified_at || version?.durable_at || row.durable_at || null,
      bytes: durableRow ? Number(durableRow.bytes) : (version ? Number(version.size) : null),
      sha256: durableRow?.sha256 || version?.content_hash || data.content_hash || null,
    },
    job: statusJob,
    retry_after_ms: pending ? REHYDRATE_RETRY_AFTER_MS : null,
    bridge_last_seen_at: await bridgeLastSeenAt(db, ws),
    unavailable_reason: unavailableReason,
    retrieval: pending ? 'on_demand' : null,
  };
}
