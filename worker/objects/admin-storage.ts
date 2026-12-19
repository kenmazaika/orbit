// Admin storage report (ARCHITECTURE §4.6, card G09).
//
// GET /api/v1/admin/storage — read-only operational counters for the storage
// safeguards: installation totals, per-workspace usage, effective limits, the
// last 24 h upload/request volumes and the last GC summary. No file content,
// no titles, no emails — only counters and workspace ids.

import { first, all, type Db } from './repo.ts';
import { json } from './types.ts';
import { limitsFrom } from './files.ts';
import { durableFreshnessFrom, pendingRetentionFrom, pendingDeadlineMs } from './files-retention.ts';
import { rateLimitWindowSum } from './rate-limit.ts';
import { storageUsage, blobBytesSum } from './storage-quota.ts';

const WORKSPACE_ROWS_CAP = 200;

export async function buildStorage(db: Db, env: any, opts: { now?: string } = {}) {
  const now = opts.now ?? new Date().toISOString();
  const since24 = new Date(Date.parse(now) - 24 * 3600 * 1000).toISOString();
  const limits = limitsFrom(env);
  const freshnessSeconds = durableFreshnessFrom(env);
  const freshCutoff = new Date(Date.parse(now) - freshnessSeconds * 1000).toISOString();
  const install = await storageUsage(db, 'install', 'install');

  const blobTotals = await first(db,
    `SELECT COUNT(*) AS blob_count, COALESCE(SUM(size), 0) AS blob_bytes FROM obj_file_blobs`);
  const fileTotals = await first(db,
    `SELECT COUNT(*) AS file_count FROM obj_objects WHERE kind = 'orbit.file' AND deleted_at IS NULL`);
  // On-demand retrieval counters (ARCHITECTURE §10.1, C04): durable attestations,
  // evicted-but-retrievable files, and the rehydration queue.
  const durableTotals = await first(db,
    `SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM obj_file_durable`);
  // Addendum A.2: attestations whose verified_at is older than the freshness
  // window are not expiry-eligible until the bridge re-verifies them.
  const durableStale = await first(db,
    `SELECT COUNT(*) AS n FROM obj_file_durable WHERE verified_at < ?`, freshCutoff);
  const evictedTotals = await first(db,
    `SELECT COUNT(*) AS n FROM obj_objects o
      WHERE o.kind = 'orbit.file' AND o.deleted_at IS NULL
        AND o.retention_class = 'temp' AND o.durable_at IS NOT NULL
        AND (COALESCE(json_extract(o.data_json,'$.retention_state'),'') = 'expired'
             OR EXISTS (SELECT 1 FROM obj_file_versions v
                         WHERE v.file_id = o.id AND v.workspace_id = o.workspace_id
                           AND v.blob_missing_at IS NOT NULL))`);
  const rehydrateQueue = await first(db,
    `SELECT
       SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN state = 'claimed' THEN 1 ELSE 0 END) AS claimed
     FROM obj_file_jobs WHERE kind = 'rehydrate'`);
  const rehydrateFailed24 = await first(db,
    `SELECT COUNT(*) AS n FROM obj_file_jobs
      WHERE kind = 'rehydrate' AND state = 'failed' AND updated_at >= ?`, since24);
  const rehydrateDone24 = await first(db,
    `SELECT COUNT(*) AS n FROM obj_file_jobs
      WHERE kind = 'rehydrate' AND state = 'done' AND completed_at >= ?`, since24);

  // C05B pending-transfer retention counters: unattested live temp files (pending),
  // the soonest pending deadline, Inbox warnings sent, and pending-expired files.
  const pendingCfg = pendingRetentionFrom(env);
  const policyStart = pendingCfg.policy_started_at;
  const pendingTotals = await first(db,
    `SELECT COUNT(*) AS n,
            MIN(CASE WHEN created_at > ? THEN created_at ELSE ? END) AS soonest_base
       FROM obj_objects o
      WHERE o.kind = 'orbit.file' AND o.deleted_at IS NULL
        AND o.retention_class = 'temp' AND o.durable_at IS NULL
        AND COALESCE(json_extract(o.data_json,'$.retention_state'),'') != 'expired'
        AND NOT EXISTS (SELECT 1 FROM obj_file_durable d
                         WHERE d.workspace_id = o.workspace_id AND d.file_id = o.id
                           AND d.version_id = json_extract(o.data_json,'$.current_version_id'))`,
    policyStart, policyStart);
  const pendingSoonest = pendingTotals?.soonest_base
    ? new Date(pendingDeadlineMs({ created_at: String(pendingTotals.soonest_base) }, pendingCfg)).toISOString()
    : null;
  const pendingWarningsSent = await first(db,
    `SELECT COUNT(*) AS n FROM obj_objects
      WHERE kind = 'orbit.inbox' AND deleted_at IS NULL
        AND external_id LIKE 'pending-retention:%'`);
  const pendingExpiredFiles = await first(db,
    `SELECT COUNT(*) AS n FROM obj_objects
      WHERE kind = 'orbit.file' AND deleted_at IS NULL
        AND retention_class = 'temp' AND durable_at IS NULL
        AND COALESCE(json_extract(data_json,'$.retention_state'),'') = 'expired'`);
  const pendingExpiredTotal = await first(db,
    `SELECT COUNT(*) AS n FROM obj_events
      WHERE type = 'file.expired' AND json_extract(payload_json,'$.reason') = 'pending_retention_expired'`);

  const workspaceRows = await all(db,
    `SELECT u.scope_id AS workspace_id, u.bytes_used, u.bytes_reserved, u.inflight_uploads,
            COALESCE(b.blob_count, 0) AS blob_count, COALESCE(f.file_count, 0) AS file_count,
            COALESCE(d.durable_count, 0) AS durable_attested_versions,
            COALESCE(d.durable_bytes, 0) AS durable_bytes_attested,
            COALESCE(e.evicted_count, 0) AS evicted_files,
            COALESCE(q.pending, 0) AS rehydration_pending,
            COALESCE(q.claimed, 0) AS rehydration_claimed,
            COALESCE(q.done_24h, 0) AS rehydration_completed_24h,
            COALESCE(q.failed_24h, 0) AS rehydration_failures_24h,
            COALESCE(p.pending_count, 0) AS pending_files,
            p.soonest_base AS pending_soonest_base,
            COALESCE(w.warnings_sent, 0) AS pending_warnings_sent,
            COALESCE(px.pending_expired, 0) AS pending_expired_files
       FROM obj_storage_usage u
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS blob_count FROM obj_file_blobs GROUP BY workspace_id) b
              ON b.workspace_id = u.scope_id
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS file_count FROM obj_objects
                   WHERE kind = 'orbit.file' AND deleted_at IS NULL GROUP BY workspace_id) f
              ON f.workspace_id = u.scope_id
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS durable_count, COALESCE(SUM(bytes), 0) AS durable_bytes
                    FROM obj_file_durable GROUP BY workspace_id) d
              ON d.workspace_id = u.scope_id
       LEFT JOIN (SELECT o.workspace_id, COUNT(*) AS evicted_count FROM obj_objects o
                   WHERE o.kind = 'orbit.file' AND o.deleted_at IS NULL
                     AND o.retention_class = 'temp' AND o.durable_at IS NOT NULL
                     AND (COALESCE(json_extract(o.data_json,'$.retention_state'),'') = 'expired'
                          OR EXISTS (SELECT 1 FROM obj_file_versions v
                                      WHERE v.file_id = o.id AND v.workspace_id = o.workspace_id
                                        AND v.blob_missing_at IS NOT NULL))
                   GROUP BY o.workspace_id) e
              ON e.workspace_id = u.scope_id
       LEFT JOIN (SELECT o.workspace_id, COUNT(*) AS pending_count,
                         MIN(CASE WHEN o.created_at > ? THEN o.created_at ELSE ? END) AS soonest_base
                    FROM obj_objects o
                   WHERE o.kind = 'orbit.file' AND o.deleted_at IS NULL
                     AND o.retention_class = 'temp' AND o.durable_at IS NULL
                     AND COALESCE(json_extract(o.data_json,'$.retention_state'),'') != 'expired'
                   GROUP BY o.workspace_id) p
              ON p.workspace_id = u.scope_id
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS warnings_sent FROM obj_objects
                   WHERE kind = 'orbit.inbox' AND deleted_at IS NULL
                     AND external_id LIKE 'pending-retention:%'
                   GROUP BY workspace_id) w
              ON w.workspace_id = u.scope_id
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS pending_expired FROM obj_objects
                   WHERE kind = 'orbit.file' AND deleted_at IS NULL
                     AND retention_class = 'temp' AND durable_at IS NULL
                     AND COALESCE(json_extract(data_json,'$.retention_state'),'') = 'expired'
                   GROUP BY workspace_id) px
              ON px.workspace_id = u.scope_id
       LEFT JOIN (SELECT workspace_id,
                    SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
                    SUM(CASE WHEN state = 'claimed' THEN 1 ELSE 0 END) AS claimed,
                    SUM(CASE WHEN state = 'done' AND completed_at >= ? THEN 1 ELSE 0 END) AS done_24h,
                    SUM(CASE WHEN state = 'failed' AND updated_at >= ? THEN 1 ELSE 0 END) AS failed_24h
                    FROM obj_file_jobs WHERE kind = 'rehydrate' GROUP BY workspace_id) q
              ON q.workspace_id = u.scope_id
      WHERE u.scope_type = 'workspace'
      ORDER BY u.bytes_used DESC, u.scope_id ASC
      LIMIT ?`, policyStart, policyStart, since24, since24, WORKSPACE_ROWS_CAP);

  let gc = { last_run_at: null as string | null, last_summary: null as Record<string, any> | null };
  try {
    const row = await first(db, `SELECT v FROM obj_meta WHERE k = 'gc:last_run'`);
    if (row?.v) {
      const parsed = json(row.v, null);
      if (parsed && typeof parsed === 'object') {
        gc = { last_run_at: parsed.at ?? null, last_summary: parsed };
      }
    }
  } catch { /* obj_meta is core; absent meta is simply "no GC run yet" */ }

  return {
    schema_version: 1,
    generated_at: now,
    install: {
      bytes_used: install.bytes_used,
      bytes_reserved: install.bytes_reserved,
      inflight_uploads: install.inflight_uploads,
      blob_count: Number(blobTotals?.blob_count || 0),
      file_count: Number(fileTotals?.file_count || 0),
      bytes_blobs_sum: await blobBytesSum(db),
      quota_bytes: limits.installQuota,
      limits: {
        max_file_bytes: limits.maxBytes,
        workspace_quota_bytes: limits.quota,
        upload_per_min: limits.uploadInstallPerMin,
        requests_per_min: limits.requestsInstallPerMin,
        max_concurrent_uploads: limits.maxConcurrentUploads,
        durable_freshness_seconds: freshnessSeconds,
        pending_max_days: pendingCfg.max_days,
        pending_max_seconds: pendingCfg.max_seconds,
        pending_warn_days: pendingCfg.warn_days,
        pending_final_warn_days: pendingCfg.final_warn_days,
        pending_policy_started_at: pendingCfg.policy_started_at,
      },
      uploads_24h: await rateLimitWindowSum(db, 'upload', now, 24),
      requests_24h: await rateLimitWindowSum(db, 'request', now, 24),
      // On-demand retrieval counters (ARCHITECTURE §10.1, C04).
      durable_attested_versions: Number(durableTotals?.n || 0),
      durable_bytes_attested: Number(durableTotals?.bytes || 0),
      durable_stale_versions: Number(durableStale?.n || 0),
      durable_freshness_seconds: freshnessSeconds,
      evicted_files: Number(evictedTotals?.n || 0),
      rehydration_queue: {
        pending: Number(rehydrateQueue?.pending || 0),
        claimed: Number(rehydrateQueue?.claimed || 0),
        failed_24h: Number(rehydrateFailed24?.n || 0),
      },
      rehydration_completed_24h: Number(rehydrateDone24?.n || 0),
      rehydration_failures_24h: Number(rehydrateFailed24?.n || 0),
      // Pending-transfer retention counters (C05B).
      pending_files: Number(pendingTotals?.n || 0),
      pending_soonest_expires_at: pendingSoonest,
      pending_warnings_sent: Number(pendingWarningsSent?.n || 0),
      pending_expired_files: Number(pendingExpiredFiles?.n || 0),
      pending_expired_total: Number(pendingExpiredTotal?.n || 0),
      pending_max_days: pendingCfg.max_days,
      pending_policy_started_at: pendingCfg.policy_started_at,
      gc,
    },
    workspaces: workspaceRows.map((row: any) => ({
      workspace_id: row.workspace_id,
      bytes_used: Number(row.bytes_used || 0),
      bytes_reserved: Number(row.bytes_reserved || 0),
      inflight_uploads: Number(row.inflight_uploads || 0),
      blob_count: Number(row.blob_count || 0),
      file_count: Number(row.file_count || 0),
      durable_attested_versions: Number(row.durable_attested_versions || 0),
      durable_bytes_attested: Number(row.durable_bytes_attested || 0),
      evicted_files: Number(row.evicted_files || 0),
      rehydration_queue: {
        pending: Number(row.rehydration_pending || 0),
        claimed: Number(row.rehydration_claimed || 0),
      },
      rehydration_completed_24h: Number(row.rehydration_completed_24h || 0),
      rehydration_failures_24h: Number(row.rehydration_failures_24h || 0),
      pending_files: Number(row.pending_files || 0),
      pending_soonest_expires_at: row.pending_soonest_base
        ? new Date(pendingDeadlineMs({ created_at: String(row.pending_soonest_base) }, pendingCfg)).toISOString()
        : null,
      pending_warnings_sent: Number(row.pending_warnings_sent || 0),
      pending_expired_files: Number(row.pending_expired_files || 0),
      quota_bytes: limits.quota,
    })),
  };
}
