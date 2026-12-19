// Durable fixed-window rate limits for Files (ARCHITECTURE §4.5, card G09).
//
// Reuses the hosted `obj_rate_limits` table (overlay migration
// `migrations/cloud/0010_rate_limits.sql`) with the same fixed 60 s window
// pattern as `cloud/cloud.js`'s `limited()`. Counters are keyed per workspace
// and per installation:
//
//   files:req:ws:<workspace_id>:<win>   files:req:install:<win>
//   files:upload:ws:<workspace_id>:<win>  files:upload:install:<win>
//
// The request bucket covers every `/files*` / `/folders*` call; the upload
// bucket additionally covers `POST /files` and `PUT /files/:id/content`.
// Separate buckets so a read burst cannot starve uploads and vice versa.
//
// Counter failures fail open (a missing table on a self-hosted install or a
// transient D1 error must never break uploads), matching the admin limiter
// added in G03. Rows are pruned by the GC sweep (G10).

import { first, run, type Db } from './repo.ts';

export type RateLimitLimits = {
  uploadPerMin: number;
  uploadInstallPerMin: number;
  requestsPerMin: number;
  requestsInstallPerMin: number;
};

export type RateLimitResult =
  | { limited: false }
  | { limited: true; bucket: 'request' | 'upload'; retry_after: number };

export function isUploadRequest(method: string, route: string): boolean {
  const m = String(method || '').toUpperCase();
  if (route === '/files' && m === 'POST') return true;
  if (m === 'POST' && /^\/files\/[^/]+\/rehydrate$/.test(route)) return true;
  return m === 'PUT' && /^\/files\/[^/]+\/content$/.test(route);
}

async function bump(db: Db, key: string, win: number): Promise<number> {
  await run(db,
    `INSERT INTO obj_rate_limits (k, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(k, window_start) DO UPDATE SET count = count + 1`, key, win);
  const row = await first(db,
    'SELECT count FROM obj_rate_limits WHERE k = ? AND window_start = ?', key, win);
  return Number(row?.count || 0);
}

export async function checkFilesRateLimit(
  db: Db, limits: RateLimitLimits, workspaceId: string,
  req: { method: string; route: string }, now: string,
): Promise<RateLimitResult> {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) return { limited: false };
  const win = Math.floor(ms / 60000);
  const retry_after = Math.max(1, 60 - Math.floor((ms / 1000) % 60));
  try {
    const wsReq = await bump(db, `files:req:ws:${workspaceId}:${win}`, win);
    const installReq = await bump(db, `files:req:install:${win}`, win);
    if (wsReq > limits.requestsPerMin || installReq > limits.requestsInstallPerMin) {
      return { limited: true, bucket: 'request', retry_after };
    }
    if (isUploadRequest(req.method, req.route)) {
      const wsUpload = await bump(db, `files:upload:ws:${workspaceId}:${win}`, win);
      const installUpload = await bump(db, `files:upload:install:${win}`, win);
      if (wsUpload > limits.uploadPerMin || installUpload > limits.uploadInstallPerMin) {
        return { limited: true, bucket: 'upload', retry_after };
      }
    }
    return { limited: false };
  } catch {
    // Fail open: a counter write error must never block a legitimate request.
    return { limited: false };
  }
}

/** Sum a bucket's install-wide counter over the last `hours` (admin report). */
export async function rateLimitWindowSum(db: Db, bucket: 'upload' | 'request', now: string, hours = 24): Promise<number> {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) return 0;
  const win = Math.floor(ms / 60000);
  const since = win - Math.max(1, Math.floor(hours * 60));
  // Key shape: files:<upload|req>:install:<window>.
  const segment = bucket === 'upload' ? 'upload' : 'req';
  try {
    const row = await first(db,
      `SELECT COALESCE(SUM(count), 0) AS n FROM obj_rate_limits
        WHERE k LIKE ? AND window_start >= ? AND window_start <= ?`,
      `files:${segment}:install:%`, since, win);
    return Number(row?.n || 0);
  } catch {
    return 0;
  }
}
