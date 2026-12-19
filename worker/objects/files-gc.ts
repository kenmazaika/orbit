// Files garbage collection + retention expiry (ARCHITECTURE §5.2–§5.5, D12/D13).
//
// `runFilesGc(db, env, opts)` is the hourly sweep (hosted scheduled handler, overlay
// card G12) and the human-only `POST /api/v1/migrate/files/gc` route. Each phase is
// bounded by `limit` (default 200) so one run stays well inside the Workers scheduled
// wall-time budget; a backlog drains over successive runs.
//
// Phases:
//   1. release stale upload reservations (+ orphan R2 objects) — storage-quota.ts hook
//   2. expire due temp files (retention_class='temp' AND durable_at IS NOT NULL AND
//      expires_at <= now), re-checking protections first — a file that became
//      artifact/pinned/authored is re-classified, never expired. An unattested
//      temp file is never expiry-eligible by the durable TTL path (R2 may hold the
//      only copy); instead phase 2a applies the pending-transfer rule (C05B): warn
//      inside ORBIT_FILES_PENDING_WARN_DAYS and expire at max(created_at,
//      policy_start) + ORBIT_FILES_PENDING_MAX_DAYS, still re-checking protections
//      (authored/artifact/pinned/dependencies/legacy are never pending-expired).
//   3. collect obj_file_blobs that no live, non-expired file references and no protected
//      Work reference pins — DeleteObject is free on R2; counters are decremented
//   4. hard-delete unreferenced tombstone file/folder rows older than the tombstone window
//      (rows with a live artifact link or a Work manifest pin stay as tombstones)
//   5. prune rate-limit windows (> 48 h) and finished upload reservations (> 7 d)
//
// The summary is stored in obj_meta `gc:last_run` (install sweep) / `gc:last_ws:<ws>`
// (workspace-scoped run) for `GET /api/v1/admin/storage`.
//
// LEGACY SAFETY: only rows with retention_class='temp' expire. Pre-0026 rows have NULL
// (= legacy) and are never touched by GC until an operator runs the explicit retention
// audit/apply transition (files-migrate.ts, ARCHITECTURE §5.4).

import { first, all, run, batch, stmt, type Db } from './repo.ts';
import {
  KINDS, nowIso,
  FILES_TEMP_TTL_SECONDS, FILES_TOMBSTONE_HOURS,
} from './types.ts';
import { resolveBlobStore } from './blob-store.ts';
import { releaseStaleReservations, releaseBlobBytes } from './storage-quota.ts';
import {
  workReferenceSets, fileProtection, proposedClass, parseData,
  durableFreshnessFrom, pendingRetentionFrom, pendingDeadlineMs, pendingPolicyText,
  type ReferenceSets, type PendingRetentionConfig,
} from './files-retention.ts';

const FILE = KINDS.file;
const FOLDER = KINDS.folder;

export type GcSummary = {
  at: string;
  scope: 'install' | 'workspace';
  workspace_id: string | null;
  workspaces: number;
  files_expired: number;
  // C05B pending-transfer retention: unattested temp files expired at their
  // pending deadline (subset of files_expired) and Inbox warnings created.
  pending_expired: number;
  pending_warnings: number;
  files_reclassified: number;
  blobs_deleted: number;
  bytes_freed: number;
  tombstones_deleted: number;
  reservations_released: number;
  orphans_deleted: number;
  rate_limits_pruned: number;
  reservations_pruned: number;
  jobs_pruned: number;
  leases_released: number;
  dry_run: boolean;
};

function numEnv(value: any, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function gcLimitsFrom(env: any) {
  return {
    tempTtlSeconds: numEnv(env?.ORBIT_FILES_TEMP_TTL_SECONDS, FILES_TEMP_TTL_SECONDS),
    tombstoneHours: numEnv(env?.ORBIT_FILES_TOMBSTONE_HOURS, FILES_TOMBSTONE_HOURS),
    durableFreshnessSeconds: durableFreshnessFrom(env),
  };
}

function setsFor(cache: Map<string, Promise<ReferenceSets>>, db: Db, workspaceId: string): Promise<ReferenceSets> {
  const hit = cache.get(workspaceId);
  if (hit) return hit;
  const pending = workReferenceSets(db, workspaceId);
  cache.set(workspaceId, pending);
  return pending;
}

/** True when a Work manifest pin or a live session protects this file's versions. */
function workProtected(sets: ReferenceSets, fileId: string, versionIds: string[]): boolean {
  if (sets.pinnedFileIds.has(fileId) || sets.liveFileIds.has(fileId)) return true;
  for (const v of versionIds) {
    if (sets.pinnedVersionIds.has(v) || sets.liveVersionIds.has(v)) return true;
  }
  return false;
}

/**
 * Delete blobs that no live, non-expired file references, skipping anything a Work
 * manifest pins or a live Work session needs. Returns `{ blobs_deleted, bytes_freed }`.
 */
async function collectBlobs(db: Db, env: any, opts: {
  workspaceId: string | null; now: string; limit: number; dryRun?: boolean; store?: any;
  setsCache?: Map<string, Promise<ReferenceSets>>;
}): Promise<{ blobs_deleted: number; bytes_freed: number; workspaces: Set<string> }> {
  const { workspaceId, now, limit } = opts;
  const setsCache = opts.setsCache || new Map<string, Promise<ReferenceSets>>();
  const store = opts.store !== undefined ? opts.store : resolveBlobStore(env);
  const out = { blobs_deleted: 0, bytes_freed: 0, workspaces: new Set<string>() };

  const args: any[] = [];
  let wsClause = '';
  if (workspaceId) { wsClause = 'AND b.workspace_id = ?'; args.push(workspaceId); }
  const freshCutoff = new Date(Date.parse(now) - durableFreshnessFrom(env) * 1000).toISOString();
  args.push(now, freshCutoff, Math.min(Math.max(limit * 4, limit), 1000));
  const candidates = await all(db,
    `SELECT b.id, b.workspace_id, b.size, b.storage_key
       FROM obj_file_blobs b
      WHERE 1 = 1 ${wsClause}
        AND NOT EXISTS (
          SELECT 1 FROM obj_file_versions v
            JOIN obj_objects o ON o.id = v.file_id AND o.workspace_id = v.workspace_id
           WHERE v.blob_id = b.id AND v.workspace_id = b.workspace_id
             AND o.deleted_at IS NULL
             AND COALESCE(json_extract(o.data_json,'$.retention_state'),'') != 'expired'
             -- Due temp files are collectable only when their attestation is FRESH
             -- (Addendum A.2): a stale verification blocks eviction just like GC phase 2.
             AND NOT (o.retention_class = 'temp' AND o.durable_at IS NOT NULL
                      AND o.expires_at IS NOT NULL AND o.expires_at <= ?
                      AND EXISTS (SELECT 1 FROM obj_file_durable d
                                   WHERE d.workspace_id = o.workspace_id AND d.file_id = o.id
                                     AND d.version_id = json_extract(o.data_json,'$.current_version_id')
                                     AND d.verified_at >= ?))
        )
        -- Belt and braces: a version whose file is marked expired but never had a
        -- durable copy confirmed must keep its bytes (it cannot be re-retrieved).
        AND NOT EXISTS (
          SELECT 1 FROM obj_file_versions v2
            JOIN obj_objects o2 ON o2.id = v2.file_id AND o2.workspace_id = v2.workspace_id
           WHERE v2.blob_id = b.id AND v2.workspace_id = b.workspace_id
             AND o2.deleted_at IS NULL
             AND COALESCE(json_extract(o2.data_json,'$.retention_state'),'') = 'expired'
             AND v2.durable_at IS NULL
             -- C05B: a pending-retention expiry (unattested transfer past its max
             -- retention) is final; its blob IS collectable. Only an expired row that
             -- claimed a durable copy (or legacy expiry) keeps its bytes.
             AND COALESCE(json_extract(o2.data_json,'$.expiry_reason'),'') != 'pending_retention'
        )
      ORDER BY b.created_at ASC
      LIMIT ?`, ...args);

  for (const blob of candidates) {
    if (out.blobs_deleted >= limit) break;
    const ws = String(blob.workspace_id);
    const refs: any[] = await all(db,
      'SELECT id, file_id FROM obj_file_versions WHERE blob_id = ? AND workspace_id = ?',
      blob.id, ws);
    const versionIds: string[] = refs.map((r: any) => String(r.id)).concat(refs.map((r: any) => String(r.file_id)));
    const sets = await setsFor(setsCache, db, ws);
    if (workProtected(sets, String(refs[0]?.file_id || ''), versionIds)) continue;
    // Re-check the SQL predicate in JS for the per-file protections the SQL cannot see
    // (a file that is pinned by a manifest or referenced by a live session keeps its bytes
    // even when the file itself is deleted/expired).
    const fileIds = [...new Set(refs.map((r: any) => String(r.file_id)))];
    let protectedByWork = false;
    for (const fid of fileIds) {
      if (sets.pinnedFileIds.has(fid) || sets.liveFileIds.has(fid)) { protectedByWork = true; break; }
    }
    if (protectedByWork) continue;

    out.workspaces.add(ws);
    if (opts.dryRun) {
      out.blobs_deleted += 1;
      out.bytes_freed += Number(blob.size || 0);
      continue;
    }
    if (store && typeof blob.storage_key === 'string' && blob.storage_key) {
      try { await store.delete(blob.storage_key); } catch { /* best effort: DeleteObject is free + idempotent */ }
    }
    const deleted = await run(db, 'DELETE FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', blob.id, ws);
    if (Number((deleted as any)?.meta?.changes ?? 1) === 0) continue;
    await releaseBlobBytes(db, ws, Number(blob.size || 0), now);
    out.blobs_deleted += 1;
    out.bytes_freed += Number(blob.size || 0);
  }
  return out;
}

/**
 * Prompt blob cleanup after a logical delete (DELETE /files/:id, folder delete).
 * Best-effort: frees blobs that became unreferenced by that delete; anything left
 * behind is completed by the next GC run.
 */
export async function collectUnreferencedBlobs(db: Db, env: any, workspaceId: string, opts: {
  now?: string; limit?: number; store?: any;
} = {}): Promise<{ blobs_deleted: number; bytes_freed: number }> {
  const res = await collectBlobs(db, env, {
    workspaceId,
    now: opts.now || nowIso(),
    limit: Math.min(Math.max(Number(opts.limit ?? 50) || 50, 1), 200),
    store: opts.store,
  });
  return { blobs_deleted: res.blobs_deleted, bytes_freed: res.bytes_freed };
}

/**
 * Scheduled-entry helper: reads the objects binding from the env and runs the
 * install-wide sweep. The self-hosted worker entry (worker/index.js) imports this so
 * it never references the D1 binding name directly (production-guards test).
 */
export async function runFilesGcFromEnv(env: any, opts: { now?: string; limit?: number } = {}): Promise<GcSummary | null> {
  const db = env?.ORBIT_OBJECTS_DB;
  if (!db) return null;
  return runFilesGc(db, env, opts);
}

export function pendingWarningContent(row: any, deadlineIso: string, stage: string, cfg: PendingRetentionConfig) {
  const filename = String(row?.title || 'file');
  const title = stage === 'final'
    ? `Final notice: "${filename}" will be removed from Orbit on ${deadlineIso.slice(0, 10)}`
    : `"${filename}" will be removed from Orbit on ${deadlineIso.slice(0, 10)}`;
  const summary = 'No agent has saved a confirmed local copy of this file yet. Reconnect your agent or download the file to keep it.';
  const body = [
    `Orbit Files keeps a file only until your agent saves a confirmed local copy. No agent has confirmed one for "${filename}" yet, so this temporary transfer will be removed on ${deadlineIso}.`,
    '',
    'To keep it, do either:',
    '- Reconnect your agent — its bridge saves and verifies a local copy automatically, which clears this deadline.',
    '- Download the file from Orbit and keep your own copy.',
    '',
    pendingPolicyText(cfg),
  ].join('\n');
  return { title, summary, body };
}

/**
 * Create at most one Inbox warning per (file, stage) — dedicated external id
 * `pending-retention:<file_id>:<stage>` (the existing Inbox create path is
 * idempotent on external id, so a retried sweep never duplicates). Returns true
 * when a new item would be / was created.
 */
async function ensurePendingWarning(
  db: Db, workspaceId: string, row: any, stage: string, deadlineIso: string,
  now: string, cfg: PendingRetentionConfig, dryRun: boolean,
): Promise<boolean> {
  const externalId = `pending-retention:${row.id}:${stage}`;
  const existing = await first(db,
    `SELECT id FROM obj_objects WHERE workspace_id = ? AND deleted_at IS NULL
       AND kind IN (?, ?) AND external_id = ? LIMIT 1`,
    workspaceId, KINDS.inbox, KINDS.decision, externalId);
  if (existing) return false;
  if (dryRun) return true;
  // Lazy import: service.ts pulls files-artifacts -> files -> files-gc, so a
  // top-level import here would be a module cycle.
  const { createInboxItem } = await import('./service.ts');
  const principal = {
    kind: 'agent' as const, id: 'orbit-files-pending', workspaceId,
    scopes: ['inbox:write', 'objects:write'],
  };
  const content = pendingWarningContent(row, deadlineIso, stage, cfg);
  const res: any = await createInboxItem(db, principal, {
    type: 'message',
    outcome: 'read',
    label: 'Files',
    title: content.title,
    summary: content.summary,
    body: content.body,
    refs: [{ kind: 'file', id: String(row.id), label: String(row.title || row.id) }],
    source: 'files_pending_retention',
    externalId,
  });
  if (!res || res.error) return false;
  const itemId = res.item?.id || null;
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'file.pending_warning', 'system', ?, ?)`,
    crypto.randomUUID(), workspaceId, row.id,
    JSON.stringify({
      file_id: row.id, stage, pending_expires_at: deadlineIso,
      inbox_item_id: itemId, max_days: cfg.max_days,
    }), now);
  return true;
}

/**
 * The GC sweep. `workspaceId` scopes every phase to one workspace; omit it for the
 * install-wide sweep (scheduled cron, admin/storage `gc:last_run`).
 */
export async function runFilesGc(db: Db, env: any, opts: {
  now?: string; workspaceId?: string | null; limit?: number; dryRun?: boolean; store?: any;
} = {}): Promise<GcSummary> {
  const now = opts.now || nowIso();
  const nowMs = Date.parse(now);
  const workspaceId = opts.workspaceId || null;
  const limit = Math.min(Math.max(Number(opts.limit ?? 200) || 200, 1), 1000);
  const dryRun = Boolean(opts.dryRun);
  const store = opts.store !== undefined ? opts.store : resolveBlobStore(env);
  const { tombstoneHours } = gcLimitsFrom(env);
  const setsCache = new Map<string, Promise<ReferenceSets>>();
  const wsFilter = workspaceId ? 'AND workspace_id = ?' : '';
  const wsArgs = workspaceId ? [workspaceId] : [];
  const touched = new Set<string>();

  const summary: GcSummary = {
    at: now,
    scope: workspaceId ? 'workspace' : 'install',
    workspace_id: workspaceId,
    workspaces: 0,
    files_expired: 0,
    pending_expired: 0,
    pending_warnings: 0,
    files_reclassified: 0,
    blobs_deleted: 0,
    bytes_freed: 0,
    tombstones_deleted: 0,
    reservations_released: 0,
    orphans_deleted: 0,
    rate_limits_pruned: 0,
    reservations_pruned: 0,
    jobs_pruned: 0,
    leases_released: 0,
    dry_run: dryRun,
  };

  // --- Phase 1: stale upload reservations (+ orphan R2 objects) ---
  if (dryRun) {
    const stale = await first(db,
      `SELECT COUNT(*) AS n FROM obj_upload_reservations
        WHERE state = 'reserved' AND expires_at <= ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
      ...([now, ...(workspaceId ? [workspaceId] : [])] as any[]));
    summary.reservations_released = Number(stale?.n || 0);
  } else {
    const res = await releaseStaleReservations(db, env, { now, limit, store, workspaceId });
    summary.reservations_released = res.reservations_released;
    summary.orphans_deleted = res.orphans_deleted;
  }

  // --- Phase 2a: pending-transfer retention (C05B) ---
  // An UNATTESTED temporary-transfer file never confirmed by an agent's durable copy
  // is warned about before, and removed at, pending_deadline =
  // max(created_at, policy_started_at) + max_retention. Attested files are handled by
  // the durable TTL + freshness gate below, never by this deadline. Authored /
  // artifact / pinned files and protected dependencies are reclassified, never expired.
  const pendingCfg = pendingRetentionFrom(env);
  const noticeHorizon = Math.max(pendingCfg.warn_seconds, pendingCfg.final_warn_seconds, 0);
  const pendingCutoff = new Date(
    nowMs - pendingCfg.max_seconds * 1000 + noticeHorizon * 1000,
  ).toISOString();
  const pendingRows = await all(db,
    `SELECT * FROM obj_objects
      WHERE kind = ? AND deleted_at IS NULL AND retention_class = 'temp' AND durable_at IS NULL
        AND COALESCE(json_extract(data_json,'$.retention_state'),'') != 'expired'
        AND NOT EXISTS (SELECT 1 FROM obj_file_durable d
                         WHERE d.workspace_id = obj_objects.workspace_id AND d.file_id = obj_objects.id
                           AND d.version_id = json_extract(obj_objects.data_json,'$.current_version_id'))
        AND (CASE WHEN created_at > ? THEN created_at ELSE ? END) <= ?
        ${wsFilter}
      ORDER BY created_at ASC LIMIT ?`,
    FILE, pendingCfg.policy_started_at, pendingCfg.policy_started_at, pendingCutoff, ...wsArgs, limit);
  for (const row of pendingRows) {
    const ws = String(row.workspace_id);
    const deadlineMs = pendingDeadlineMs(row, pendingCfg);
    const deadlineIso = new Date(deadlineMs).toISOString();
    const versionIds: string[] = (await all(db,
      'SELECT id FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?', row.id, ws,
    )).map((r: any) => String(r.id));
    const sets = await setsFor(setsCache, db, ws);
    const protection = await fileProtection(db, ws, { id: row.id, data_json: row.data_json }, { versionIds, sets });
    const cls = proposedClass(protection);
    if (cls !== 'temp') {
      // Safeguard: authored docs, artifacts, pinned items and protected dependencies
      // are never pending-expired — reclassify and keep.
      summary.files_reclassified += 1;
      touched.add(ws);
      if (!dryRun) {
        await run(db,
          `UPDATE obj_objects SET retention_class = ?, expires_at = NULL WHERE id = ? AND workspace_id = ?`,
          cls, row.id, ws);
      }
      continue;
    }
    if (deadlineMs > nowMs) {
      const stages: string[] = [];
      if (pendingCfg.warn_seconds > 0 && nowMs >= deadlineMs - pendingCfg.warn_seconds * 1000) stages.push('warn');
      if (pendingCfg.final_warn_seconds > 0 && nowMs >= deadlineMs - pendingCfg.final_warn_seconds * 1000) stages.push('final');
      for (const stage of stages) {
        try {
          const made = await ensurePendingWarning(db, ws, row, stage, deadlineIso, now, pendingCfg, dryRun);
          if (made) { summary.pending_warnings += 1; touched.add(ws); }
        } catch { /* an Inbox failure must never block the sweep or the expiry rule */ }
      }
      continue;
    }
    // Past the deadline with no confirmed durable copy: expire + collect the blob.
    summary.pending_expired += 1;
    summary.files_expired += 1;
    touched.add(ws);
    if (dryRun) continue;
    await batch(db, [
      stmt(db,
        `UPDATE obj_file_versions SET blob_missing_at = ?
          WHERE file_id = ? AND workspace_id = ? AND blob_id IS NOT NULL AND blob_missing_at IS NULL`,
        now, row.id, ws),
      stmt(db,
        `UPDATE obj_objects SET data_json = json_set(data_json, '$.retention_state', 'expired',
                                                      '$.expiry_reason', 'pending_retention',
                                                      '$.pending_expired_at', ?)
          WHERE id = ? AND workspace_id = ?`,
        now, row.id, ws),
    ]);
    await run(db,
      `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
       VALUES (?, ?, ?, 'file.expired', 'system', ?, ?)`,
      crypto.randomUUID(), ws, row.id,
      JSON.stringify({
        id: row.id, reason: 'pending_retention_expired', pending_deadline: deadlineIso,
        created_at: row.created_at, retention_class: 'temp', durable_at: null,
        sha256: parseData(row).content_hash || null,
        policy_started_at: pendingCfg.policy_started_at, max_days: pendingCfg.max_days,
      }), now);
  }

  // --- Phase 2: expire due temp files ---
  // Expiry eligibility = temp + durable attestation + RECENT verification
  // (Addendum A.2: verified_at within ORBIT_FILES_DURABLE_FRESHNESS_SECONDS).
  const freshCutoff = new Date(nowMs - durableFreshnessFrom(env) * 1000).toISOString();
  const due = await all(db,
    `SELECT * FROM obj_objects
      WHERE kind = ? AND deleted_at IS NULL AND retention_class = 'temp'
        AND durable_at IS NOT NULL
        AND expires_at IS NOT NULL AND expires_at <= ?
        AND COALESCE(json_extract(data_json,'$.retention_state'),'') != 'expired'
        AND EXISTS (SELECT 1 FROM obj_file_durable d
                     WHERE d.workspace_id = obj_objects.workspace_id AND d.file_id = obj_objects.id
                       AND d.version_id = json_extract(obj_objects.data_json,'$.current_version_id')
                       AND d.verified_at >= ?)
        ${wsFilter}
      ORDER BY expires_at ASC LIMIT ?`,
    FILE, now, freshCutoff, ...wsArgs, limit);
  for (const row of due) {
    const ws = String(row.workspace_id);
    touched.add(ws);
    const versionIds: string[] = (await all(db,
      'SELECT id FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?', row.id, ws,
    )).map((r: any) => String(r.id));
    const sets = await setsFor(setsCache, db, ws);
    const protection = await fileProtection(db, ws, { id: row.id, data_json: row.data_json }, { versionIds, sets });
    const cls = proposedClass(protection);
    if (cls !== 'temp') {
      // Defensive re-classification: a due temp file that is now attached/pinned/
      // authored is never expired.
      summary.files_reclassified += 1;
      if (!dryRun) {
        await run(db,
          `UPDATE obj_objects SET retention_class = ?, expires_at = NULL WHERE id = ? AND workspace_id = ?`,
          cls, row.id, ws);
      }
      continue;
    }
    summary.files_expired += 1;
    if (dryRun) continue;
    await batch(db, [
      stmt(db,
        `UPDATE obj_file_versions SET blob_missing_at = ?
          WHERE file_id = ? AND workspace_id = ? AND blob_id IS NOT NULL AND blob_missing_at IS NULL`,
        now, row.id, ws),
      stmt(db,
        `UPDATE obj_objects SET data_json = json_set(data_json, '$.retention_state', 'expired')
          WHERE id = ? AND workspace_id = ?`,
        row.id, ws),
    ]);
    await run(db,
      `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
       VALUES (?, ?, ?, 'file.expired', 'system', ?, ?)`,
      crypto.randomUUID(), ws, row.id,
      JSON.stringify({
        id: row.id, reason: 'temp_expired', expires_at: row.expires_at, retention_class: 'temp',
        durable_at: row.durable_at || null, sha256: parseData(row).content_hash || null,
      }), now);
  }

  // --- Phase 3: collect unreferenced blobs ---
  const blobs = await collectBlobs(db, env, { workspaceId, now, limit, dryRun, store, setsCache });
  summary.blobs_deleted = blobs.blobs_deleted;
  summary.bytes_freed = blobs.bytes_freed;
  for (const ws of blobs.workspaces) touched.add(ws);

  // --- Phase 4: hard-delete unreferenced tombstones ---
  const cutoff = new Date(nowMs - tombstoneHours * 3600 * 1000).toISOString();
  const tombFiles = await all(db,
    `SELECT * FROM obj_objects WHERE kind = ? AND deleted_at IS NOT NULL AND deleted_at < ?
       ${wsFilter} ORDER BY deleted_at ASC LIMIT ?`,
    FILE, cutoff, ...wsArgs, limit);
  for (const row of tombFiles) {
    const ws = String(row.workspace_id);
    const sets = await setsFor(setsCache, db, ws);
    if (sets.pinnedFileIds.has(String(row.id)) || sets.liveFileIds.has(String(row.id))) continue;
    const liveLink = await first(db,
      `SELECT l.id FROM obj_artifact_files l
         JOIN obj_objects a ON a.id = l.artifact_id AND a.workspace_id = l.workspace_id
          AND a.kind = ? AND a.deleted_at IS NULL
        WHERE l.workspace_id = ? AND l.file_id = ? LIMIT 1`,
      KINDS.artifact, ws, row.id);
    if (liveLink) continue; // tombstone kept: artifacts keep rendering file_deleted
    touched.add(ws);
    summary.tombstones_deleted += 1;
    if (dryRun) continue;
    await batch(db, [
      stmt(db,
        `DELETE FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?`, row.id, ws),
      stmt(db,
        `DELETE FROM obj_file_durable WHERE file_id = ? AND workspace_id = ?`, row.id, ws),
      stmt(db,
        `DELETE FROM obj_file_jobs WHERE file_id = ? AND workspace_id = ? AND state IN ('pending','claimed')`, row.id, ws),
      stmt(db,
        `DELETE FROM obj_artifact_files WHERE file_id = ? AND workspace_id = ?`, row.id, ws),
      stmt(db,
        `DELETE FROM obj_relationships WHERE workspace_id = ? AND to_object_id = ?`, ws, row.id),
      stmt(db,
        `DELETE FROM obj_objects WHERE id = ? AND workspace_id = ?`, row.id, ws),
    ]);
  }
  // Deleted folders: only once every child row is gone.
  const tombFolders = await all(db,
    `SELECT * FROM obj_objects WHERE kind = ? AND deleted_at IS NOT NULL AND deleted_at < ?
       ${wsFilter} ORDER BY deleted_at ASC LIMIT ?`,
    FOLDER, cutoff, ...wsArgs, limit);
  for (const row of tombFolders) {
    const ws = String(row.workspace_id);
    const child = await first(db,
      `SELECT id FROM obj_objects
        WHERE workspace_id = ? AND kind IN (?, ?)
          AND (json_extract(data_json,'$.parent_id') = ? OR json_extract(data_json,'$.folder_id') = ?)
        LIMIT 1`, ws, FOLDER, FILE, row.id, row.id);
    if (child) continue;
    touched.add(ws);
    summary.tombstones_deleted += 1;
    if (dryRun) continue;
    await run(db, 'DELETE FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?', row.id, ws, FOLDER);
  }

  // --- Phase 5: prune old rate-limit windows + finished reservations + finished job rows ---
  // Release claimed jobs whose lease expired so a restarted/crashed bridge retries them.
  const staleLease = await first(db,
    `SELECT COUNT(*) AS n FROM obj_file_jobs
      WHERE state = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
    ...([now, ...(workspaceId ? [workspaceId] : [])] as any[]));
  summary.leases_released = Number(staleLease?.n || 0);
  if (!dryRun && summary.leases_released > 0) {
    await run(db,
      `UPDATE obj_file_jobs
          SET state = 'pending', lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL,
              next_attempt_at = NULL, updated_at = ?
        WHERE state = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
      ...([now, now, ...(workspaceId ? [workspaceId] : [])] as any[]));
  }
  const jobCutoff = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
  if (dryRun) {
    const n = await first(db,
      `SELECT COUNT(*) AS n FROM obj_file_jobs
        WHERE state IN ('done','failed') AND updated_at < ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
      ...([jobCutoff, ...(workspaceId ? [workspaceId] : [])] as any[]));
    summary.jobs_pruned = Number(n?.n || 0);
  } else {
    const res = await run(db,
      `DELETE FROM obj_file_jobs
        WHERE state IN ('done','failed') AND updated_at < ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
      ...([jobCutoff, ...(workspaceId ? [workspaceId] : [])] as any[]));
    summary.jobs_pruned = Number((res as any)?.meta?.changes ?? 0);
  }
  const rlTable = await first(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='obj_rate_limits'");
  if (rlTable) {
    const cutoffMinute = Math.floor((nowMs - 48 * 3600 * 1000) / 60000);
    if (dryRun) {
      const n = await first(db, 'SELECT COUNT(*) AS n FROM obj_rate_limits WHERE window_start < ?', cutoffMinute);
      summary.rate_limits_pruned = Number(n?.n || 0);
    } else {
      const res = await run(db, 'DELETE FROM obj_rate_limits WHERE window_start < ?', cutoffMinute);
      summary.rate_limits_pruned = Number((res as any)?.meta?.changes ?? 0);
    }
  }
  const resvCutoff = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
  if (dryRun) {
    const n = await first(db,
      `SELECT COUNT(*) AS n FROM obj_upload_reservations
        WHERE state IN ('committed','released') AND updated_at < ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
      ...([resvCutoff, ...(workspaceId ? [workspaceId] : [])] as any[]));
    summary.reservations_pruned = Number(n?.n || 0);
  } else {
    const res = await run(db,
      `DELETE FROM obj_upload_reservations
        WHERE state IN ('committed','released') AND updated_at < ? ${workspaceId ? 'AND workspace_id = ?' : ''}`,
      ...([resvCutoff, ...(workspaceId ? [workspaceId] : [])] as any[]));
    summary.reservations_pruned = Number((res as any)?.meta?.changes ?? 0);
  }

  summary.workspaces = touched.size;
  if (!dryRun) {
    const key = workspaceId ? `gc:last_ws:${workspaceId}` : 'gc:last_run';
    try {
      await run(db,
        `INSERT INTO obj_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
        key, JSON.stringify(summary));
    } catch { /* obj_meta absent in an ancient schema: the summary is still returned/logged */ }
  }
  return summary;
}
