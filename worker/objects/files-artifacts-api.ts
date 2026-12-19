// HTTP surface for artifact ↔ file attachments (ARCHITECTURE.md §4.5) and the
// files migration routes (§3.2–§3.4): `/artifacts/:id/files*`,
// `/artifacts/:id/folder`, `/migrate/files`, `/migrate/files/reconcile`,
// `/migrate/files/purge`.
//
// Mounted from files-api.ts (card 07 appends one call there, per the ownership
// map §8.1). Scope rules match the Files API: reads need files:read (or
// objects:read); writes need files:write (or artifacts:write); a human session
// has `*`. The purge route is human-only.

import { first } from './repo.ts';
import { nowIso } from './types.ts';
import {
  artifactAttachments, attachFiles, patchAttachment, detachFile, ensureArtifactFolder,
} from './files-artifacts.ts';
import { backfillFiles, reconcileFiles, retentionAudit, applyLegacyRetention } from './files-migrate.ts';
import { runFilesGc } from './files-gc.ts';
import { isFilesError, type FilesError } from './files.ts';
import { resolveArtifact } from './service.ts';

type Principal = { kind: 'user' | 'agent'; id: string; workspaceId: string; scopes: string[] };

function jsonResponse(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
const err = (code: string, status = 400, extra: Record<string, any> = {}) =>
  jsonResponse({ error: code, ...extra }, status);
const failResponse = (e: FilesError) => err(e.error, e.status, e.extra || {});

const has = (scopes: string[], scope: string) => Array.isArray(scopes) && scopes.includes(scope);
const canRead = (p: Principal) => p.kind === 'user' || has(p.scopes, '*') || has(p.scopes, 'files:read') || has(p.scopes, 'objects:read');
const canWrite = (p: Principal) => p.kind === 'user' || has(p.scopes, '*') || has(p.scopes, 'files:write') || has(p.scopes, 'artifacts:write');

export function isArtifactFilesRoute(route: string): boolean {
  return /^\/artifacts\/[^/]+\/(files(\/[^/]+)?|folder)$/.test(route);
}

export function isFilesMigrateRoute(route: string): boolean {
  return route === '/migrate/files'
    || route === '/migrate/files/reconcile'
    || route === '/migrate/files/gc'
    || route === '/migrate/files/retention/audit'
    || route === '/migrate/files/retention/apply';
}

async function bodyJson(request: Request): Promise<{ ok: true; body: any } | { ok: false }> {
  try {
    const body = await request.json();
    return { ok: true, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { ok: false };
  }
}

export async function handleArtifactFilesApi(
  request: Request, env: any, url: URL, route: string, principal: Principal,
): Promise<Response | null> {
  if (!isArtifactFilesRoute(route)) return null;
  const db = env?.ORBIT_OBJECTS_DB;
  if (!db) return err('db_not_configured', 503);
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    if (!canRead(principal)) return err('insufficient_scope', 403, { need: 'files:read' });
  } else if (!canWrite(principal)) {
    return err('insufficient_scope', 403, { need: 'files:write' });
  }
  await ensureWorkspaceRow(db, principal);

  const listRoute = route.match(/^\/artifacts\/([^/]+)\/files$/);
  if (listRoute) {
    const artifactId = decodeURIComponent(listRoute[1]);
    if (method === 'GET') {
      const artifact = await resolveArtifact(db, principal, artifactId);
      if (!artifact) return err('unknown_article', 404);
      const projection = await artifactAttachments(db, principal, artifact.id);
      return jsonResponse({
        folder: projection.folder,
        attachments: projection.attachments,
        files: projection.files,
        legacy_assets: projection.legacy_assets,
        masthead: projection.masthead,
        cover_candidates: projection.mastheadCandidates,
      });
    }
    if (method === 'POST') {
      const parsed = await bodyJson(request);
      if (!parsed.ok) return err('bad_json');
      const body = parsed.body;
      const fileIds = body.file_ids ?? body.fileIds;
      const result = await attachFiles(db, principal, artifactId, {
        fileIds, role: body.role, revisionId: body.revision_id ?? body.revisionId,
      }, env);
      return isFilesError(result) ? failResponse(result) : jsonResponse(result, 201);
    }
    return err('method_not_allowed', 405);
  }

  const oneRoute = route.match(/^\/artifacts\/([^/]+)\/files\/([^/]+)$/);
  if (oneRoute) {
    const artifactId = decodeURIComponent(oneRoute[1]);
    const fileRef = decodeURIComponent(oneRoute[2]);
    if (method === 'PATCH') {
      const parsed = await bodyJson(request);
      if (!parsed.ok) return err('bad_json');
      const body = parsed.body;
      const result = await patchAttachment(db, principal, artifactId, fileRef, {
        role: body.role, include: body.include, position: body.position,
        revisionId: body.revision_id ?? body.revisionId, state: body.state,
      });
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
    if (method === 'DELETE') {
      const result = await detachFile(db, principal, artifactId, fileRef, env);
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
    return err('method_not_allowed', 405);
  }

  const folderRoute = route.match(/^\/artifacts\/([^/]+)\/folder$/);
  if (folderRoute && method === 'POST') {
    const result = await ensureArtifactFolder(db, principal, decodeURIComponent(folderRoute[1]));
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }

  return err('not_found', 404);
}

export async function handleFilesMigrateApi(
  request: Request, env: any, url: URL, route: string, principal: Principal,
): Promise<Response | null> {
  if (!isFilesMigrateRoute(route)) return null;
  const db = env?.ORBIT_OBJECTS_DB;
  if (!db) return err('db_not_configured', 503);
  const method = request.method.toUpperCase();
  const dryRun = url.searchParams.get('dryRun') === '1' || url.searchParams.get('dry_run') === '1';

  if (route === '/migrate/files' && method === 'POST') {
    if (!canWrite(principal)) return err('insufficient_scope', 403, { need: 'files:write' });
    await ensureWorkspaceRow(db, principal);
    return jsonResponse(await backfillFiles(db, principal, { dryRun }));
  }
  if (route === '/migrate/files/reconcile' && method === 'GET') {
    if (!canRead(principal)) return err('insufficient_scope', 403, { need: 'files:read' });
    return jsonResponse(await reconcileFiles(db, principal));
  }
  // GC + retention transition (ARCHITECTURE §5.4–§5.5). Human-only: retention is an
  // operator decision, never an agent's, and the install-wide sweep is the scheduled
  // handler's job (never an HTTP route).
  if (route === '/migrate/files/gc' && method === 'POST') {
    if (principal.kind !== 'user') return err('forbidden', 403);
    if (url.searchParams.get('all') === '1') return err('forbidden', 403, { detail: 'install_sweep_is_scheduled_only' });
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    body = body && typeof body === 'object' ? body : {};
    const dryRunBody = body.dryRun === true || body.dry_run === true || dryRun;
    const limit = Number(body.limit ?? url.searchParams.get('limit') ?? 200);
    const summary = await runFilesGc(db, env, {
      now: nowIso(), workspaceId: principal.workspaceId, limit, dryRun: dryRunBody,
    });
    return jsonResponse(summary);
  }
  if (route === '/migrate/files/retention/audit' && method === 'GET') {
    if (principal.kind !== 'user') return err('forbidden', 403);
    return jsonResponse(await retentionAudit(db, principal, { env }));
  }
  if (route === '/migrate/files/retention/apply' && method === 'POST') {
    if (principal.kind !== 'user') return err('forbidden', 403);
    let body: any = {};
    try { body = await request.json(); } catch { body = {}; }
    body = body && typeof body === 'object' ? body : {};
    const result = await applyLegacyRetention(db, principal, { confirm: body.confirm === true, env });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  return err('not_found', 404);
}

/** The files service assumes the workspace row exists (api.ts calls
 *  ensureWorkspace for the generic surface after the files mount). */
async function ensureWorkspaceRow(db: any, principal: Principal) {
  const row = await first(db, 'SELECT id FROM obj_workspaces WHERE id = ?', principal.workspaceId);
  if (row) return;
  const at = nowIso();
  try {
    await first(db,
      `INSERT INTO obj_workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`, principal.workspaceId, principal.workspaceId, principal.workspaceId, at);
  } catch { /* older schemas: nothing to guarantee here */ }
}
