// Files API — /api/v1/files and /api/v1/folders routes plus the shared scope
// gate (ARCHITECTURE.md §4.1, §4.3, §4.4, §4.8).
//
// Authorization lives here, in the shared core, so self-hosted and hosted get
// the same rules. Reads require files:read (or objects:read, or *), writes
// require files:write (or artifacts:write, or *); a human session has *.

import {
  listFolderContents, createFolder, getFolder, patchFolder, deleteFolder,
  folderTree, createTextFile, createBinaryFile, getFile, fileView, patchFile, deleteFile,
  updateTextFile, replaceBinaryFile, rehydrateFile, attestDurableVersion, getFileContent, listFileRevisions,
  getFileRevision, searchFiles, resolveRef, recentFiles, zipEntries, limitsFrom,
  isFilesError, type FilesError,
} from './files.ts';
import { typeInfoFor } from './file-types.ts';
import { getFileContentStatus } from './files-rehydration.ts';
import { pendingTermsFor } from './files-retention.ts';
import { zipStream } from './zip.ts';
import { first, run } from './repo.ts';
import { nowIso, json } from './types.ts';
import { checkFilesRateLimit } from './rate-limit.ts';
import { handleArtifactFilesApi, handleFilesMigrateApi } from './files-artifacts-api.ts';
import { findWorkSession, recordWorkOutputs } from './work.ts';

type Principal = { kind: 'user' | 'agent'; id: string; workspaceId: string; scopes: string[] };

function jsonResponse(data: any, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

const err = (code: string, status = 400, extra: Record<string, any> = {}, headers: Record<string, string> = {}) =>
  jsonResponse({ error: code, ...extra }, status, headers);

function failResponse(e: FilesError) {
  return err(e.error, e.status, e.extra || {}, e.headers || {});
}

const has = (scopes: string[], scope: string) => Array.isArray(scopes) && scopes.includes(scope);

export function canReadFiles(p: Principal): boolean {
  return p.kind === 'user' || has(p.scopes, '*') || has(p.scopes, 'files:read') || has(p.scopes, 'objects:read');
}

export function canWriteFiles(p: Principal): boolean {
  return p.kind === 'user' || has(p.scopes, '*') || has(p.scopes, 'files:write') || has(p.scopes, 'artifacts:write');
}

const isFilesRoute = (route: string) =>
  route === '/files' || route.startsWith('/files/') || route === '/folders' || route.startsWith('/folders/');

function contentDisposition(mode: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function bodyJson(request: Request): Promise<{ ok: true; body: any } | { ok: false }> {
  try {
    const body = await request.json();
    return { ok: true, body: body && typeof body === 'object' ? body : {} };
  } catch {
    return { ok: false };
  }
}

export async function handleFilesApi(
  request: Request, env: any, url: URL, route: string,
  principal: Principal, agent: any,
): Promise<Response | null> {
  // Card 07 appends here: artifact attachments (/artifacts/:id/files*,
  // /artifacts/:id/folder) and the files migration routes (/migrate/files*)
  // are owned by files-artifacts-api.ts and do their own scope checks.
  const artifactFiles = await handleArtifactFilesApi(request, env, url, route, principal);
  if (artifactFiles) return artifactFiles;
  const filesMigrate = await handleFilesMigrateApi(request, env, url, route, principal);
  if (filesMigrate) return filesMigrate;

  if (!isFilesRoute(route)) return null;
  const db = env?.ORBIT_OBJECTS_DB;
  if (!db) return err('db_not_configured', 503);

  const method = request.method.toUpperCase();
  const params = url.searchParams;

  if (method === 'GET' || method === 'HEAD') {
    if (!canReadFiles(principal)) return err('insufficient_scope', 403, { need: 'files:read' });
  } else if (!canWriteFiles(principal)) {
    return err('insufficient_scope', 403, { need: 'files:write' });
  }

  // Durable fixed-window rate limits (ARCHITECTURE §4.5) for every /files and
  // /folders call, human and agent alike, before any body parsing. The request
  // bucket bounds total request volume; the upload bucket additionally bounds
  // POST /files and PUT /files/:id/content (one Class A PutObject each).
  const limits = limitsFrom(env);
  const rl = await checkFilesRateLimit(db, {
    uploadPerMin: limits.uploadPerMin,
    uploadInstallPerMin: limits.uploadInstallPerMin,
    requestsPerMin: limits.requestsPerMin,
    requestsInstallPerMin: limits.requestsInstallPerMin,
  }, principal.workspaceId, { method, route }, nowIso());
  if (rl.limited) {
    return err('rate_limited', 429, { bucket: rl.bucket, retry_after: rl.retry_after },
      { 'retry-after': String(rl.retry_after) });
  }

  // ------------------------------------------------------------- folders ---
  if (route === '/folders' && method === 'POST') {
    const parsed = await bodyJson(request);
    if (!parsed.ok) return err('bad_json');
    const result = await createFolder(db, principal, {
      parentId: parsed.body.parent_id ?? null, name: parsed.body.name,
    });
    if (isFilesError(result)) return failResponse(result);
    return jsonResponse(result, 201);
  }
  const folderOne = route.match(/^\/folders\/([^/]+)$/);
  if (folderOne) {
    const id = decodeURIComponent(folderOne[1]);
    if (method === 'GET') {
      const result = await getFolder(db, principal, id, {
        hideExpired: params.get('hide_expired') === '1' || params.get('hide_expired') === 'true',
      });
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
    if (method === 'PATCH') {
      const parsed = await bodyJson(request);
      if (!parsed.ok) return err('bad_json');
      const result = await patchFolder(db, principal, id, parsed.body);
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
    if (method === 'DELETE') {
      const recursive = params.get('recursive') === '1' || params.get('recursive') === 'true';
      const result = await deleteFolder(db, principal, id, { recursive, env });
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
  }
  // Restore was removed with the 30-day retention window (ARCHITECTURE §5.1, D12):
  // deleting is immediate, so there is nothing to restore.
  const folderRestore = route.match(/^\/folders\/([^/]+)\/restore$/);
  if (folderRestore && method === 'POST') {
    return err('restore_removed', 410, { detail: 'deleted_files_cannot_be_restored' });
  }
  const folderTreeRoute = route.match(/^\/folders\/([^/]+)\/tree$/);
  if (folderTreeRoute && method === 'GET') {
    const result = await folderTree(db, principal, decodeURIComponent(folderTreeRoute[1]), {
      maxDepth: Number(params.get('max_depth') || 12),
    });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  const folderZip = route.match(/^\/folders\/([^/]+)\/zip$/);
  if (folderZip && method === 'GET') {
    const id = decodeURIComponent(folderZip[1]);
    const result = await zipEntries(db, principal, env, id);
    if (isFilesError(result)) return failResponse(result);
    const stream = zipStream(result.entries);
    const ascii = result.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  // --------------------------------------------------------------- files ---
  if (route === '/files' && method === 'GET') {
    const folderParam = params.get('folder_id');
    const folderId = !folderParam || folderParam === 'root' ? null : folderParam;
    const result = await listFolderContents(db, principal, {
      folderId,
      limit: Number(params.get('limit') || 50),
      offset: Number(params.get('offset') || 0),
      sort: params.get('sort') || 'manual',
      hideExpired: params.get('hide_expired') === '1' || params.get('hide_expired') === 'true',
    });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  if (route === '/files/recent' && method === 'GET') {
    return jsonResponse(await recentFiles(db, principal, { limit: Number(params.get('limit') || 20) }));
  }
  if (route === '/files/search' && method === 'GET') {
    const result = await searchFiles(db, principal, {
      q: params.get('q') || '',
      kind: params.get('kind'),
      folderId: params.get('folder_id'),
      limit: Number(params.get('limit') || 20),
      offset: Number(params.get('offset') || 0),
    });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  if (route === '/files/resolve' && method === 'GET') {
    const result = await resolveRef(db, principal, { ref: params.get('ref') || '', kind: params.get('kind') });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  if (route === '/files' && method === 'POST') {
    return createFileRoute(request, env, principal, agent);
  }
  const fileOne = route.match(/^\/files\/([^/]+)$/);
  if (fileOne) {
    const id = decodeURIComponent(fileOne[1]);
    if (method === 'GET') {
      const result = await getFile(db, principal, id);
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
    if (method === 'PATCH') {
      const parsed = await bodyJson(request);
      if (!parsed.ok) return err('bad_json');
      const result = await patchFile(db, principal, id, parsed.body, env);
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
    if (method === 'DELETE') {
      const result = await deleteFile(db, principal, id, env);
      return isFilesError(result) ? failResponse(result) : jsonResponse(result);
    }
  }
  const fileRestore = route.match(/^\/files\/([^/]+)\/restore$/);
  if (fileRestore && method === 'POST') {
    return err('restore_removed', 410, { detail: 'deleted_files_cannot_be_restored' });
  }
  // Explicit rehydration (ARCHITECTURE §6, D14): reattach a fresh binary to an
  // expired file's existing metadata/id so old Inbox references work again.
  // Multipart (`file` part, same shape as PUT /content) or raw bytes. Only valid
  // while the file reads as expired, else 409 not_expired.
  const fileRehydrate = route.match(/^\/files\/([^/]+)\/rehydrate$/);
  if (fileRehydrate && method === 'POST') {
    const id = decodeURIComponent(fileRehydrate[1]);
    let bytes: Uint8Array;
    let mime: string | null;
    const ctype = (request.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('multipart/form-data')) {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        return err('bad_request', 400, { detail: 'invalid multipart body' });
      }
      const part: any = form.get('file');
      if (!part || typeof part === 'string' || typeof part.arrayBuffer !== 'function') {
        return err('bad_request', 400, { detail: 'file part required' });
      }
      bytes = new Uint8Array(await part.arrayBuffer());
      mime = part.type || null;
    } else {
      bytes = new Uint8Array(await request.arrayBuffer());
      mime = request.headers.get('content-type');
    }
    if (!bytes.length) return err('empty_file', 400);
    const link = await workLinkTarget(db, principal, params.get('work_session_id') ?? request.headers.get('x-orbit-work-session'));
    if (link && !link.ok) return err(link.error, link.status, link.extra);
    const result = await rehydrateFile(db, principal, env, id, {
      bytes, mime,
      ifMatchHash: request.headers.get('if-match') || undefined,
      source: params.get('source') || 'edit',
    });
    if (isFilesError(result)) return failResponse(result);
    const linkedWork = link && link.ok && await linkFileToWork(db, principal, link.id, result.file, env) ? link.ref : null;
    return jsonResponse(linkedWork ? { ...result, work_session_id: linkedWork } : result);
  }
  // Durable-copy attestation (ARCHITECTURE §5.4): a bridge confirms it holds the exact
  // hash-verified bytes of one version, which is what makes a temp file expiry-eligible.
  const fileDurable = route.match(/^\/files\/([^/]+)\/versions\/([^/]+)\/durable$/);
  if (fileDurable && method === 'POST') {
    const parsed = await bodyJson(request);
    if (!parsed.ok) return err('bad_json');
    const result = await attestDurableVersion(db, principal, env,
      decodeURIComponent(fileDurable[1]), decodeURIComponent(fileDurable[2]), parsed.body);
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  // Content status the UI polls while a durable-evicted file is rehydrating
  // (ARCHITECTURE §9.3, C04). Metadata-only: never enqueues a job.
  const fileContentStatus = route.match(/^\/files\/([^/]+)\/content-status$/);
  if (fileContentStatus && method === 'GET') {
    const result = await getFileContentStatus(db, principal, env, decodeURIComponent(fileContentStatus[1]));
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  const fileContent = route.match(/^\/files\/([^/]+)\/content$/);
  if (fileContent) {
    const id = decodeURIComponent(fileContent[1]);
    if (method === 'GET' || method === 'HEAD') {
      const result = await getFileContent(db, principal, env, id, {
        versionId: params.get('version'),
        reason: params.get('download') === '1' ? 'download' : 'content',
      });
      if (isFilesError(result)) return failResponse(result);
      const { file, version, bytes, typeInfo } = result;
      const etag = `"${version.content_hash}"`;
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            etag, 'cache-control': 'private, max-age=0, must-revalidate',
            'x-content-type-options': 'nosniff',
          },
        });
      }
      const download = params.get('download') === '1';
      const mode = typeInfo.inline && !download ? 'inline' : 'attachment';
      const cache = params.get('version')
        ? 'private, max-age=31536000, immutable'
        : 'private, max-age=0, must-revalidate';
      return new Response(method === 'HEAD' ? null : bytes, {
        status: 200,
        headers: {
          'content-type': typeInfo.serveMime,
          'content-length': String(bytes.length),
          'content-disposition': contentDisposition(mode, file.title),
          etag,
          'cache-control': cache,
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (method === 'PUT') {
      const raw = new Uint8Array(await request.arrayBuffer());
      const link = await workLinkTarget(db, principal, params.get('work_session_id') ?? request.headers.get('x-orbit-work-session'));
      if (link && !link.ok) return err(link.error, link.status, link.extra);
      const result = await replaceBinaryFile(db, principal, env, id, {
        bytes: raw,
        mime: request.headers.get('content-type'),
        baseVersionId: params.get('base_version_id') || undefined,
        ifMatchHash: request.headers.get('if-match') || undefined,
        source: params.get('source') || 'edit',
      });
      if (isFilesError(result)) return failResponse(result);
      const linkedWork = link && link.ok && await linkFileToWork(db, principal, link.id, result.file, env) ? link.ref : null;
      return jsonResponse(linkedWork ? { ...result, work_session_id: linkedWork } : result);
    }
  }
  const fileMarkdown = route.match(/^\/files\/([^/]+)\/markdown$/);
  if (fileMarkdown && method === 'PUT') {
    const parsed = await bodyJson(request);
    if (!parsed.ok) return err('bad_json');
    const body = parsed.body;
    const link = await workLinkTarget(db, principal,
      body.work_session_id ?? body.workSessionId ?? params.get('work_session_id'));
    if (link && !link.ok) return err(link.error, link.status, link.extra);
    const result = await updateTextFile(db, principal, decodeURIComponent(fileMarkdown[1]), {
      content: body.content,
      baseVersionId: body.base_version_id ?? body.baseVersionId ?? params.get('base_version_id') ?? undefined,
      ifMatchHash: request.headers.get('if-match') || body.if_match || undefined,
      source: body.source,
    });
    if (isFilesError(result)) return failResponse(result);
    const linkedWork = link && link.ok && await linkFileToWork(db, principal, link.id, result.file, env) ? link.ref : null;
    return jsonResponse(linkedWork ? { ...result, work_session_id: linkedWork } : result);
  }
  const fileRevs = route.match(/^\/files\/([^/]+)\/revisions$/);
  if (fileRevs && method === 'GET') {
    const result = await listFileRevisions(db, principal, decodeURIComponent(fileRevs[1]), {
      limit: Number(params.get('limit') || 50), offset: Number(params.get('offset') || 0),
    });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }
  const fileRevOne = route.match(/^\/files\/([^/]+)\/revisions\/([^/]+)$/);
  if (fileRevOne && method === 'GET') {
    const result = await getFileRevision(db, principal,
      decodeURIComponent(fileRevOne[1]), decodeURIComponent(fileRevOne[2]), {
        content: params.get('content') === '1' || params.get('content') === 'true',
      });
    return isFilesError(result) ? failResponse(result) : jsonResponse(result);
  }

  return err('not_found', 404);
}

/**
 * Optional Work-session linkage on a file write (D4). The caller names the
 * session; the workspace owns the check, so a foreign or unknown id is
 * `work_not_found` rather than a silently dropped link.
 */
async function workLinkTarget(db: any, principal: Principal, raw: any):
  Promise<{ ok: true; id: string; ref: string } | { ok: false; status: number; error: string; extra: Record<string, any> } | null> {
  const ref = String(raw ?? '').trim();
  if (!ref) return null;
  const session = await findWorkSession(db, principal, ref);
  if (!session) return { ok: false, status: 404, error: 'work_not_found', extra: { work_session_id: ref } };
  // Echo the id callers see (work_…), not the internal row id.
  return { ok: true, id: String(session.id), ref: String(session.externalId || session.id) };
}

/** Record the written file as an output of the named session; echo the id when linked. */
async function linkFileToWork(db: any, principal: Principal, workId: string, file: any, env: any = null): Promise<boolean> {
  if (!workId || !file) return false;
  const added = await recordWorkOutputs(db, principal, workId, [file], { env });
  return Boolean(added && added.length);
}

async function createFileRoute(request: Request, env: any, principal: Principal, agent: any): Promise<Response> {
  const db = env.ORBIT_OBJECTS_DB;
  const query = new URL(request.url).searchParams;
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  const idempotencyKey = String(request.headers.get('idempotency-key') || '').trim();
  const metaKey = idempotencyKey ? `file_upload:${principal.workspaceId}:${idempotencyKey.slice(0, 200)}` : '';
  if (metaKey) {
    const prior = await first(db, 'SELECT v FROM obj_meta WHERE k = ?', metaKey);
    if (prior) {
      try {
        const marker = JSON.parse(prior.v);
        const age = Date.now() - Date.parse(marker.at || 0);
        if (age < 24 * 60 * 60 * 1000 && marker.file_id) {
          const existing = await getFile(db, principal, marker.file_id);
          if (!isFilesError(existing)) {
            return jsonResponse({ ...existing, duplicate: true, pending: uploadPendingTerms(existing.file, env) }, 200);
          }
        }
      } catch { /* corrupt marker: ignore and create */ }
    }
  }

  let binary: { folderId: string | null; filename: string; bytes: Uint8Array; mime: string | null } | null = null;
  let text: { folderId: string | null; filename: any; content: any; mime: any } | null = null;
  let workRef: any = query.get('work_session_id');
  if (contentType.includes('multipart/form-data')) {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return err('bad_request', 400, { detail: 'invalid multipart body' });
    }
    const part: any = form.get('file');
    if (!part || typeof part === 'string' || typeof part.arrayBuffer !== 'function') {
      return err('bad_request', 400, { detail: 'file part required' });
    }
    const folderField = form.get('folder_id');
    const folderId = folderField == null || folderField === '' || folderField === 'root' ? null : String(folderField);
    if (folderField == null) return err('bad_request', 400, { detail: 'folder_id required' });
    const filenameField = form.get('filename');
    const filename = filenameField ? String(filenameField) : String(part.name || '');
    const bytes = new Uint8Array(await part.arrayBuffer());
    const limits = limitsFrom(env);
    if (bytes.length > limits.maxBytes) return err('file_too_large', 413, { max: limits.maxBytes });
    if (!bytes.length) return err('empty_file', 400);
    workRef = form.get('work_session_id') ?? form.get('workSessionId') ?? workRef;
    binary = { folderId, filename, bytes, mime: part.type || null };
  } else {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return err('bad_json');
    }
    if (!body || typeof body !== 'object') return err('bad_request', 400);
    const folderRaw = body.folder_id ?? body.folderId;
    const folderId = folderRaw == null || folderRaw === '' || folderRaw === 'root' ? null : String(folderRaw);
    workRef = body.work_session_id ?? body.workSessionId ?? workRef;
    text = { folderId, filename: body.filename, content: body.content, mime: body.mime };
  }
  // A named Work session is resolved before the write: an unknown or foreign id
  // answers work_not_found instead of creating a file nobody can find a link to.
  const link = await workLinkTarget(db, principal, workRef);
  if (link && !link.ok) return err(link.error, link.status, link.extra);
  const result: any = binary
    ? await createBinaryFile(db, principal, env, { ...binary, source: 'upload' })
    : await createTextFile(db, principal, { ...text!, source: 'upload' });
  if (isFilesError(result)) return failResponse(result);
  let linkedWork: string | null = null;
  if (link && link.ok && await linkFileToWork(db, principal, link.id, result.file, env)) linkedWork = link.ref;
  if (metaKey) {
    await run(db,
      `INSERT INTO obj_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      metaKey, JSON.stringify({ file_id: result.file.id, at: nowIso() }));
  }
  const pending = uploadPendingTerms(result.file, env);
  const body = { ...result, pending, ...(linkedWork ? { work_session_id: linkedWork } : {}) };
  return jsonResponse(body, 201);
}

/**
 * Upload-time disclosure (C05B): the pending-transfer terms for the freshly created
 * file — when it will be removed if no agent confirms a durable local copy, the
 * configured max days, and the plain policy statement. `pending_expires_at` is null
 * for files that cannot pending-expire (authored text, artifact/pinned, legacy).
 */
function uploadPendingTerms(file: any, env: any) {
  return pendingTermsFor({
    created_at: file?.created_at,
    retention_class: file?.retention_class === 'legacy' ? null : file?.retention_class,
    durable_at: file?.durable_at || null,
    data_json: JSON.stringify({ retention_state: file?.retention_state }),
  }, env);
}
