// Shared harness for the files-*.test.mjs suites: in-memory D1 shim + blob
// store double, API call helper, and workspace/principal fixtures.
import { makeDb, makeBlobStore } from './d1-shim.mjs';
import { ensureWorkspace } from '../../worker/objects/service.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

export const WS = 'ws_files';
export const OTHER = 'ws_other';

export const userPrincipal = (workspaceId = WS) =>
  ({ kind: 'user', id: 'ken', workspaceId, scopes: ['*'] });

export const agentPrincipal = (scopes, workspaceId = WS, id = 'agent_files') =>
  ({ kind: 'agent', id, workspaceId, scopes });

export async function stack(extraEnv = {}) {
  const db = makeDb();
  await ensureWorkspace(db, { id: WS, slug: 'files', name: 'Files' });
  await ensureWorkspace(db, { id: OTHER, slug: 'other', name: 'Other' });
  const blobs = makeBlobStore();
  const env = {
    ORBIT_OBJECTS_DB: db,
    ORBIT_STORAGE_ARTIFACTS: 'objects',
    ORBIT_FILES_BLOB_STORE: blobs,
    ...extraEnv,
  };

  async function call(path, opts = {}) {
    const { method = 'GET', body, auth = userPrincipal(), headers = {}, env: callEnv = env } = opts;
    const url = new URL('http://orbit.test/api/v1' + path);
    const init = { method, headers: { ...headers } };
    if (body instanceof FormData) {
      init.body = body;
    } else if (body instanceof Uint8Array) {
      init.body = body;
      if (!init.headers['content-type']) init.headers['content-type'] = 'application/octet-stream';
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['content-type'] = 'application/json';
    }
    const req = new Request(url, init);
    const res = await handleObjectsApi(req, callEnv, url, { authed: Boolean(auth), principal: auth });
    const type = res.headers.get('content-type') || '';
    let json = null;
    let buffer = null;
    let text = null;
    if (type.includes('application/json')) json = await res.json().catch(() => null);
    else {
      buffer = new Uint8Array(await res.arrayBuffer());
      if (type.startsWith('text/')) text = new TextDecoder().decode(buffer);
    }
    return { status: res.status, json, buffer, text, headers: res.headers, res };
  }

  return { db, blobs, env, call, user: userPrincipal(), agent: (scopes, ws) => agentPrincipal(scopes, ws) };
}

/** Build a multipart body for POST /files. */
export function uploadForm({ folderId, filename, bytes, mime = 'application/octet-stream' }) {
  const form = new FormData();
  if (folderId !== undefined) form.set('folder_id', folderId === null ? '' : folderId);
  if (filename !== undefined) form.set('filename', filename);
  const blob = new Blob([bytes], { type: mime });
  form.set('file', blob, filename || 'upload.bin');
  return form;
}

export async function mkFolder(call, name, parentId = null) {
  const res = await call('/folders', { method: 'POST', body: { name, parent_id: parentId } });
  if (res.status !== 201) throw new Error(`mkFolder failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.folder;
}

export async function mkText(call, folderId, filename, content, mime) {
  const res = await call('/files', {
    method: 'POST',
    body: { folder_id: folderId, filename, content, ...(mime ? { mime } : {}) },
  });
  if (res.status !== 201) throw new Error(`mkText failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

export async function mkBinary(call, folderId, filename, bytes, mime = 'application/octet-stream') {
  const res = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId, filename, bytes, mime }),
  });
  if (res.status !== 201) throw new Error(`mkBinary failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

/**
 * Attest a file's current version through the real durable endpoint as a workspace
 * agent. Looks up the version row from the DB so callers can pass just the file id.
 * Returns the response json ({ durable, duplicate, file }).
 */
export async function attestRow(call, db, fileId, opts = {}) {
  const row = db.raw.prepare('SELECT * FROM obj_objects WHERE id = ?').get(fileId);
  if (!row) throw new Error(`attestRow: unknown file ${fileId}`);
  const data = JSON.parse(row.data_json || '{}');
  const version = db.raw.prepare('SELECT * FROM obj_file_versions WHERE id = ?').get(data.current_version_id);
  if (!version) throw new Error(`attestRow: unknown version for ${fileId}`);
  const res = await call(`/files/${fileId}/versions/${version.id}/durable`, {
    method: 'POST',
    auth: agentPrincipal(['files:read', 'files:write'], opts.workspaceId || row.workspace_id, opts.agentId || 'agent_attest'),
    body: {
      sha256: version.content_hash,
      bytes: Number(version.size),
      verified_at: new Date().toISOString(),
      bridge: { label: 'test:bridge' },
      ...(opts.extra || {}),
    },
  });
  if (res.status !== 200) throw new Error(`attestRow failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

/**
 * Mint a real workspace agent token in `obj_api_tokens` and return the
 * Authorization header for it. Routes that check `agent` (the /agent/actions
 * queue) authenticate through the Bearer header, not through ctx.principal.
 */
export async function mintAgentToken(db, scopes = ['files:read', 'files:write'], workspaceId = WS, id = `agent_${Math.random().toString(16).slice(2, 8)}`) {
  const { createHash } = await import('node:crypto');
  const token = `tok_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
  const hash = createHash('sha256').update(token).digest('hex');
  db.raw.prepare(
    `INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, workspaceId, 'Test agent', hash, Array.isArray(scopes) ? scopes.join(',') : String(scopes), new Date().toISOString());
  return { token, id, headers: { authorization: `Bearer ${token}` } };
}
