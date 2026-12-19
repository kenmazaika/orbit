// Admin storage report (ARCHITECTURE §4.6, card G09).
//
// GET /api/v1/admin/storage — read-only operational counters for the storage
// safeguards: installation totals, per-workspace usage, effective limits, the
// last 24 h upload/request volumes and the last GC summary. No file content,
// no titles, no emails — only counters and workspace ids.

import { first, all, type Db } from './repo.ts';
import { json } from './types.ts';
import { limitsFrom } from './files.ts';
import { rateLimitWindowSum } from './rate-limit.ts';
import { storageUsage, blobBytesSum } from './storage-quota.ts';

const WORKSPACE_ROWS_CAP = 200;

export async function buildStorage(db: Db, env: any, opts: { now?: string } = {}) {
  const now = opts.now ?? new Date().toISOString();
  const limits = limitsFrom(env);
  const install = await storageUsage(db, 'install', 'install');

  const blobTotals = await first(db,
    `SELECT COUNT(*) AS blob_count, COALESCE(SUM(size), 0) AS blob_bytes FROM obj_file_blobs`);
  const fileTotals = await first(db,
    `SELECT COUNT(*) AS file_count FROM obj_objects WHERE kind = 'orbit.file' AND deleted_at IS NULL`);

  const workspaceRows = await all(db,
    `SELECT u.scope_id AS workspace_id, u.bytes_used, u.bytes_reserved, u.inflight_uploads,
            COALESCE(b.blob_count, 0) AS blob_count, COALESCE(f.file_count, 0) AS file_count
       FROM obj_storage_usage u
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS blob_count FROM obj_file_blobs GROUP BY workspace_id) b
              ON b.workspace_id = u.scope_id
       LEFT JOIN (SELECT workspace_id, COUNT(*) AS file_count FROM obj_objects
                   WHERE kind = 'orbit.file' AND deleted_at IS NULL GROUP BY workspace_id) f
              ON f.workspace_id = u.scope_id
      WHERE u.scope_type = 'workspace'
      ORDER BY u.bytes_used DESC, u.scope_id ASC
      LIMIT ?`, WORKSPACE_ROWS_CAP);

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
      },
      uploads_24h: await rateLimitWindowSum(db, 'upload', now, 24),
      requests_24h: await rateLimitWindowSum(db, 'request', now, 24),
      gc,
    },
    workspaces: workspaceRows.map((row: any) => ({
      workspace_id: row.workspace_id,
      bytes_used: Number(row.bytes_used || 0),
      bytes_reserved: Number(row.bytes_reserved || 0),
      inflight_uploads: Number(row.inflight_uploads || 0),
      blob_count: Number(row.blob_count || 0),
      file_count: Number(row.file_count || 0),
      quota_bytes: limits.quota,
    })),
  };
}
