// Bridge-facing files endpoints (ARCHITECTURE §5.2, §5.3, §7.2; corrective C04).
//
// The bridge process polls these endpoints on its existing loop — no LLM, no Work
// session, no approval. Auth is the workspace's agent credential
// (`principal.kind === 'agent'`) with files:read for GET and files:write for
// POST/PUT; every query is bound to `principal.workspaceId`, so a bridge only
// ever sees its own workspace's jobs. A human session is rejected (403 agent_only).
//
//   GET  /bridge/files/jobs?limit=&kinds=               list due jobs
//   POST /bridge/files/jobs/:id/claim                   lease a job → claim_token
//   POST /bridge/files/jobs/:id/complete                complete a purge job
//   POST /bridge/files/jobs/:id/fail                    record failure + backoff
//   GET  /bridge/files/:file/versions/:v/blob           download bytes for an active job
//   PUT  /bridge/files/:file/versions/:v/blob           upload restored bytes for a claimed rehydrate job
//
// The handler is mounted before handleFilesApi; `/bridge/*` is not matched by the
// user-facing `/files` rate limiter. It owns a generous per-workspace bucket
// (600 requests/min) that fails open.

import { first, run } from './repo.ts';
import { nowIso } from './types.ts';
import { canReadFiles, canWriteFiles } from './files-api.ts';
import {
  listBridgeJobs, claimBridgeJob, failBridgeJob, completeBridgeJob,
  getBridgeBlob, restoreVersionBlob, isRehydrationError,
} from './files-rehydration.ts';

type Principal = { kind: 'user' | 'agent'; id: string; workspaceId: string; scopes: string[]; name?: string };

const BRIDGE_RATE_PER_MIN = 600;

function jsonResponse(data: any, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

const err = (code: string, status = 400, extra: Record<string, any> = {}, headers: Record<string, string> = {}) =>
  jsonResponse({ error: code, ...extra }, status, headers);

const failResponse = (e: { error: string; status: number; extra?: Record<string, any>; headers?: Record<string, string> }) =>
  err(e.error, e.status, e.extra || {}, e.headers || {});

async function bodyJson(request: Request): Promise<{ ok: true; body: any } | { ok: false }> {
  try {
    const body = await request.json();
    return { ok: true, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { ok: false };
  }
}

/** Generous per-workspace bridge request bucket; fails open on counter errors. */
async function bridgeRateLimited(db: any, workspaceId: string, now: string): Promise<number | null> {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) return null;
  const win = Math.floor(ms / 60000);
  const retryAfter = Math.max(1, 60 - Math.floor((ms / 1000) % 60));
  try {
    const key = `bridge:req:ws:${workspaceId}:${win}`;
    await run(db,
      `INSERT INTO obj_rate_limits (k, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(k, window_start) DO UPDATE SET count = count + 1`, key, win);
    const row = await first(db,
      'SELECT count FROM obj_rate_limits WHERE k = ? AND window_start = ?', key, win);
    return Number(row?.count || 0) > BRIDGE_RATE_PER_MIN ? retryAfter : null;
  } catch {
    return null;
  }
}

export async function handleBridgeFilesApi(
  request: Request, env: any, _url: URL, route: string, principal: Principal, _agent: any,
): Promise<Response | null> {
  if (route !== '/bridge' && !route.startsWith('/bridge/')) return null;
  const db = env?.ORBIT_OBJECTS_DB;
  if (!db) return err('db_not_configured', 503);
  // Only an agent credential may drive the durable-job protocol (D7, §7.2).
  if (!principal || principal.kind !== 'agent') return err('agent_only', 403, { need: 'agent' });

  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    if (!canReadFiles(principal)) return err('insufficient_scope', 403, { need: 'files:read' });
  } else if (!canWriteFiles(principal)) {
    return err('insufficient_scope', 403, { need: 'files:write' });
  }

  const now = nowIso();
  const limited = await bridgeRateLimited(db, principal.workspaceId, now);
  if (limited !== null) {
    return err('rate_limited', 429, { bucket: 'bridge', retry_after: limited },
      { 'retry-after': String(limited) });
  }

  // ------------------------------------------------------------ list jobs ---
  if (route === '/bridge/files/jobs' && (method === 'GET' || method === 'HEAD')) {
    const params = new URL(_url.toString()).searchParams;
    const kinds = (params.get('kinds') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const out = await listBridgeJobs(db, principal, {
      limit: Number(params.get('limit') || 5), kinds, now,
    });
    return jsonResponse(out);
  }

  // ------------------------------------------------------ claim/complete/fail ---
  const claim = route.match(/^\/bridge\/files\/jobs\/([^/]+)\/claim$/);
  if (claim && method === 'POST') {
    const parsed = await bodyJson(request);
    if (!parsed.ok) return err('bad_json');
    const result = await claimBridgeJob(db, principal, decodeURIComponent(claim[1]), parsed.body, now);
    return isRehydrationError(result) ? failResponse(result) : jsonResponse(result);
  }
  const complete = route.match(/^\/bridge\/files\/jobs\/([^/]+)\/complete$/);
  if (complete && method === 'POST') {
    const parsed = await bodyJson(request);
    if (!parsed.ok) return err('bad_json');
    const result = await completeBridgeJob(db, principal, decodeURIComponent(complete[1]), parsed.body, now);
    return isRehydrationError(result) ? failResponse(result) : jsonResponse(result);
  }
  const fail = route.match(/^\/bridge\/files\/jobs\/([^/]+)\/fail$/);
  if (fail && method === 'POST') {
    const parsed = await bodyJson(request);
    if (!parsed.ok) return err('bad_json');
    const result = await failBridgeJob(db, principal, decodeURIComponent(fail[1]), parsed.body, now);
    return isRehydrationError(result) ? failResponse(result) : jsonResponse(result);
  }

  // ------------------------------------------------------------ job bytes ---
  const blobRoute = route.match(/^\/bridge\/files\/([^/]+)\/versions\/([^/]+)\/blob$/);
  if (blobRoute) {
    const fileId = decodeURIComponent(blobRoute[1]);
    const versionId = decodeURIComponent(blobRoute[2]);
    if (method === 'GET' || method === 'HEAD') {
      const result = await getBridgeBlob(db, env, principal, fileId, versionId);
      if (isRehydrationError(result)) return failResponse(result);
      return new Response(method === 'HEAD' ? null : (result.bytes as any), {
        status: 200,
        headers: {
          'content-type': result.mime,
          'content-length': String(result.bytes.length),
          etag: `"${result.sha256}"`,
          'x-orbit-sha256': result.sha256,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (method === 'PUT') {
      const bytes = new Uint8Array(await request.arrayBuffer());
      const result = await restoreVersionBlob(db, principal, env, fileId, versionId, {
        bytes,
        jobId: request.headers.get('x-orbit-job'),
        claimToken: request.headers.get('x-orbit-claim-token'),
        sha256Header: request.headers.get('x-orbit-sha256'),
        now,
      });
      return isRehydrationError(result) ? failResponse(result) : jsonResponse(result);
    }
    return err('method_not_allowed', 405);
  }

  return err('not_found', 404);
}
