// Administrative API surface (ARCHITECTURE §1.3, §2, §4.6).
//
// Read-only by construction: any non-GET /admin/* is 405. No admin write HTTP
// route exists; key issuance/revocation/rotation lives in the operator CLI
// (`scripts/admin-keys.mjs`, hosted overlay), never reachable over HTTP.
//
// G03 implements auth + audit + GET /admin/keys. G04 appends /admin/kpis and
// /admin/insights; G09 appends /admin/storage.

import { auditAdminEvent, ADMIN_DEFAULT_SCOPE, listAdminKeys, type AdminPrincipal } from './admin-keys.ts';
import { buildInsights, buildKpis } from './admin-metrics.ts';
import { buildStorage } from './admin-storage.ts';
import { first, run, type Db } from './repo.ts';
import { nowIso } from './types.ts';

const ADMIN_PREFIX = '/admin';

export function isAdminRoute(route: string) {
  return route === ADMIN_PREFIX || route.startsWith(ADMIN_PREFIX + '/');
}

function json(data: any, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

const err = (code: string, status = 400, extra: Record<string, any> = {}, headers: Record<string, string> = {}) =>
  json({ error: code, ...extra }, status, headers);

/**
 * Light per-key rate limit (60/min default), best-effort. `obj_rate_limits` is a
 * hosted-only table; on an edition without it (or on any counter error) this fails
 * open, matching the existing hosted `limited()` helper's tolerance.
 */
async function overAdminRateLimit(db: Db, env: any, keyId: string, now: string) {
  const configured = Number(env?.ORBIT_ADMIN_RATE_PER_MIN);
  const limit = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 60;
  const ms = Date.parse(now);
  const win = Math.floor(ms / 60000);
  try {
    const k = `admin:${keyId}`;
    await run(db,
      `INSERT INTO obj_rate_limits (k, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(k, window_start) DO UPDATE SET count = count + 1`, k, win);
    const row: any = await first(db,
      'SELECT count FROM obj_rate_limits WHERE k = ? AND window_start = ?', k, win);
    const count = Number(row?.count || 0);
    if (count > limit) return { limited: true, retry_after: Math.max(1, 60 - Math.floor((ms / 1000) % 60)) };
    return { limited: false };
  } catch {
    return { limited: false };
  }
}

export type AdminSurfaceOptions = {
  /** True when the caller authenticated as a human session (hosted). */
  sessionAuthed?: boolean;
};

/**
 * Dispatch an admin API call for an authenticated admin principal and record one
 * `api.call` audit row. Always returns a Response for a /admin* route.
 */
export async function handleAdminApi(
  request: Request, env: any, url: URL, route: string,
  admin: AdminPrincipal, db: Db,
): Promise<Response> {
  const method = String(request.method || 'GET').toUpperCase();
  const now = nowIso();
  let res: Response;

  if (method !== 'GET') {
    res = err('method_not_allowed', 405, {}, { allow: 'GET' });
  } else if (!Array.isArray(admin.scopes) || !admin.scopes.includes(ADMIN_DEFAULT_SCOPE)) {
    res = err('insufficient_scope', 403, { need: ADMIN_DEFAULT_SCOPE });
  } else {
    const limit = await overAdminRateLimit(db, env, admin.keyId, now);
    if (limit.limited) {
      res = err('rate_limited', 429, { retry_after: limit.retry_after }, { 'retry-after': String(limit.retry_after) });
    } else if (route === '/admin/keys') {
      res = json({
        schema_version: 1,
        generated_at: now,
        keys: await listAdminKeys(db),
      });
    } else if (route === '/admin/kpis') {
      res = json(await buildKpis(db, env, { now }));
    } else if (route === '/admin/insights') {
      res = json(await buildInsights(db, env, { now }));
    } else if (route === '/admin/storage') {
      res = json(await buildStorage(db, env, { now }));
    } else {
      res = err('not_found', 404);
    }
  }

  const queryKeys = [...new Set([...url.searchParams.keys()])].sort();
  await auditAdminEvent(db, {
    keyId: admin.keyId, action: 'api.call', method, route,
    status: res.status, detail: { query_keys: queryKeys }, now,
  });
  return res;
}

/** Audit a failed admin auth attempt (no key identity), best-effort. */
export async function auditAdminAuthFailure(db: Db, url: URL, method: string, route: string, status = 401) {
  const queryKeys = [...new Set([...url.searchParams.keys()])].sort();
  await auditAdminEvent(db, {
    keyId: null, action: 'api.call', method, route, status,
    detail: { query_keys: queryKeys, reason: status === 403 ? 'admin_required' : 'unauthorized' },
  });
}
