// Files service — folders, files, versions, blobs, quota, paths, search,
// resolve, soft delete/restore, tree and ZIP manifest (ARCHITECTURE.md §1, §4).
//
// Folders and files are ordinary obj_objects rows (kinds orbit.folder /
// orbit.file) plus the three 0025 tables. Everything here is workspace-scoped
// from the principal; a foreign id is not_found, never forbidden.

import { first, all, run, batch, stmt, type Db } from './repo.ts';
import {
  KINDS, FILES_MAX_BYTES, FILES_TEXT_MAX, FILES_QUOTA, FILES_INSTALL_QUOTA,
  FILES_RATE_UPLOAD_PER_MIN, FILES_RATE_UPLOAD_INSTALL_PER_MIN,
  FILES_RATE_REQUESTS_PER_MIN, FILES_RATE_REQUESTS_INSTALL_PER_MIN,
  FILES_MAX_CONCURRENT_UPLOADS, FILES_RESERVATION_TTL_SECONDS,
  FILES_TEMP_TTL_SECONDS, FILES_TOMBSTONE_HOURS, FILES_LEGACY_GRACE_DAYS,
  FILES_ZIP_MAX_ENTRIES, FILES_ZIP_MAX_BYTES,
  nowIso, json,
} from './types.ts';
import { recordEvent, assetBytes, type Principal } from './service.ts';
import {
  typeInfoFor, isTextFileKind, sanitizeFilename, sanitizeFolderName, parseRefPath,
  type FileKind,
} from './file-types.ts';
import { resolveBlobStore } from './blob-store.ts';
import { storageUsage } from './storage-quota.ts';
import { pinnedWorkInputVersions } from './work-inputs.ts';
import {
  retentionStateOf, recomputeFileRetention, touchFileActivity, tempTtlFrom,
  pendingDeadlineIso, isPendingTransferRow,
} from './files-retention.ts';
import { collectUnreferencedBlobs } from './files-gc.ts';
import {
  putBlob, fileStateOf, isDurableVersion, ensureRehydrationJob, activeRehydrateJobsByVersion,
  activeRehydrateJob, rehydratingError, rehydrationUnavailableError,
  ensurePersistJob, cancelActiveJobsForFile, enqueuePurgeForDeletedFile,
} from './files-rehydration.ts';

const FOLDER = KINDS.folder;
const FILE = KINDS.file;
const MAX_VERSION_HISTORY = 100;
const KEEP_EDIT_VERSIONS = 50;

export type FileRecord = Record<string, any>;

// ------------------------------------------------------------------ ids ---

export type IdPrefix = 'fld' | 'file' | 'fver' | 'blob' | 'afl' | 'fdr';

export function newFileId(prefix: IdPrefix): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function limitsFrom(env: any) {
  const num = (value: any, fallback: number) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  const maxBytes = Number(env?.ORBIT_FILES_MAX_BYTES);
  const quota = Number(env?.ORBIT_FILES_WORKSPACE_QUOTA);
  return {
    maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : FILES_MAX_BYTES,
    textMax: FILES_TEXT_MAX,
    quota: Number.isFinite(quota) && quota > 0 ? quota : FILES_QUOTA,
    installQuota: num(env?.ORBIT_FILES_INSTALL_QUOTA, FILES_INSTALL_QUOTA),
    uploadPerMin: num(env?.ORBIT_FILES_RATE_UPLOAD_PER_MIN, FILES_RATE_UPLOAD_PER_MIN),
    uploadInstallPerMin: num(env?.ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN, FILES_RATE_UPLOAD_INSTALL_PER_MIN),
    requestsPerMin: num(env?.ORBIT_FILES_RATE_REQUESTS_PER_MIN, FILES_RATE_REQUESTS_PER_MIN),
    requestsInstallPerMin: num(env?.ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN, FILES_RATE_REQUESTS_INSTALL_PER_MIN),
    maxConcurrentUploads: num(env?.ORBIT_FILES_MAX_CONCURRENT_UPLOADS, FILES_MAX_CONCURRENT_UPLOADS),
    reservationTtlSeconds: num(env?.ORBIT_FILES_RESERVATION_TTL_SECONDS, FILES_RESERVATION_TTL_SECONDS),
    tempTtlSeconds: num(env?.ORBIT_FILES_TEMP_TTL_SECONDS, FILES_TEMP_TTL_SECONDS),
    tombstoneHours: num(env?.ORBIT_FILES_TOMBSTONE_HOURS, FILES_TOMBSTONE_HOURS),
    legacyGraceDays: num(env?.ORBIT_FILES_LEGACY_GRACE_DAYS, FILES_LEGACY_GRACE_DAYS),
  };
}

// --------------------------------------------------------------- errors ---

export type FilesError = { error: string; status: number; extra?: Record<string, any>; headers?: Record<string, string> };

export const fail = (error: string, status: number, extra: Record<string, any> = {}, headers: Record<string, string> = {}): FilesError =>
  ({ error, status, extra, headers });

export const isFilesError = (v: any): v is FilesError =>
  Boolean(v && typeof v === 'object' && typeof v.error === 'string' && typeof v.status === 'number');

// ------------------------------------------------------------ row helpers ---

type Row = Record<string, any>;

function dataOf(row: Row): Record<string, any> {
  return json(row.data_json, {});
}

async function rowById(db: Db, workspaceId: string, id: string, kind: string,
  includeDeleted = false): Promise<Row | null> {
  const row = await first(db,
    `SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
    id, workspaceId, kind);
  return row || null;
}

export async function liveTree(db: Db, principal: Principal) {
  const folders = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
     ORDER BY COALESCE(CAST(json_extract(data_json,'$.position') AS INTEGER), 0) ASC, lower(title) ASC, id ASC`,
    principal.workspaceId, FOLDER);
  const files = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
     ORDER BY COALESCE(CAST(json_extract(data_json,'$.position') AS INTEGER), 0) ASC, lower(title) ASC, id ASC`,
    principal.workspaceId, FILE);
  const folderById = new Map<string, Row>();
  for (const f of folders) folderById.set(f.id, f);
  return { folders, files, folderById };
}

type Tree = Awaited<ReturnType<typeof liveTree>>;

function parentOfFolder(row: Row): string | null {
  const p = dataOf(row).parent_id;
  return typeof p === 'string' && p ? p : null;
}

function folderOfFile(row: Row): string | null {
  const p = dataOf(row).folder_id;
  return typeof p === 'string' && p ? p : null;
}

function folderPath(tree: Tree, id: string | null): string {
  const parts: string[] = [];
  let cur = id;
  const seen = new Set<string>();
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const row = tree.folderById.get(cur);
    if (!row) break;
    parts.unshift(row.title);
    cur = parentOfFolder(row);
  }
  return '/' + parts.join('/');
}

function folderPathWith(tree: Tree, row: Row): string {
  return folderPath(tree, row.id);
}

function filePath(tree: Tree, row: Row): string {
  const fid = folderOfFile(row);
  const base = fid ? folderPath(tree, fid) : '';
  return `${base}/${row.title}`;
}

function descendants(tree: Tree, folderId: string): { folders: Row[]; files: Row[] } {
  const out = { folders: [] as Row[], files: [] as Row[] };
  const queue = [folderId];
  const seen = new Set<string>([folderId]);
  while (queue.length) {
    const current = queue.shift()!;
    for (const f of tree.folders) {
      if (parentOfFolder(f) === current && !seen.has(f.id)) {
        seen.add(f.id);
        out.folders.push(f);
        queue.push(f.id);
      }
    }
    for (const file of tree.files) {
      if (folderOfFile(file) === current) out.files.push(file);
    }
  }
  return out;
}

// ---------------------------------------------------------------- views ---

export function folderView(row: Row, tree: Tree): Record<string, any> {
  const data = dataOf(row);
  const kids = descendants(tree, row.id);
  const directFolders = tree.folders.filter((f) => parentOfFolder(f) === row.id).length;
  return {
    id: row.id,
    kind: 'folder',
    name: row.title,
    parent_id: parentOfFolder(row),
    position: Number(data.position ?? 0),
    artifact_id: data.artifact_id || null,
    path: folderPathWith(tree, row),
    file_count: kids.files.length,
    folder_count: directFolders,
    updated_at: row.updated_at,
    created_at: row.created_at,
  };
}

export function fileView(row: Row, tree: Tree, currentVersion?: number | null, opts: {
  blobMissing?: boolean; version?: Row | null; activeJob?: Row | null;
} = {}): Record<string, any> {
  const data = dataOf(row);
  const hash = String(data.content_hash || '');
  // Local-first (ARCHITECTURE §6): content is available only while the retention
  // state is active AND the current version's binary is present. A version whose
  // blob was already collected (blob_missing_at) reads as expired even before the
  // row-level marker lands.
  const state = retentionStateOf(row);
  const missing = opts.blobMissing === true;
  const effectiveState = state === 'active' && missing ? 'expired' : state;
  // On-demand retrieval (ARCHITECTURE §8.2, C04): `state` is the derived field
  // (active|evicted|rehydrating|expired|deleted); `retention_state` stays
  // active|expired|deleted for compatibility.
  const derived = fileStateOf(row, opts.version ?? null, {
    blobMissing: missing, activeJob: opts.activeJob ?? null,
  });
  return {
    id: row.id,
    kind: 'file',
    filename: row.title,
    folder_id: folderOfFile(row),
    path: filePath(tree, row),
    mime: data.mime || 'application/octet-stream',
    file_kind: (data.kind || 'binary') as FileKind,
    text: data.text === true,
    size: Number(data.size ?? 0),
    content_hash: hash,
    etag: `"${hash}"`,
    current_version_id: data.current_version_id || null,
    current_version: currentVersion === undefined ? null : currentVersion,
    artifact_id: data.artifact_id || null,
    position: Number(data.position ?? 0),
    // Retention (ARCHITECTURE §5.6, §6): NULL retention_class = pre-0026 legacy row.
    retention_class: row.retention_class || 'legacy',
    expires_at: row.expires_at || null,
    durable_at: row.durable_at || null,
    durable: Boolean(row.durable_at),
    // C05B: an unattested temporary transfer is pending until an agent confirms a
    // durable local copy; past this deadline GC removes it (null for protected /
    // attested / legacy rows). Uses the in-code default config (30 d / policy start);
    // the upload response and /admin/storage carry the env-configured values.
    pending_expires_at: isPendingTransferRow(row) ? pendingDeadlineIso(row) : null,
    retention_state: effectiveState,
    state: derived,
    content_available: derived === 'active',
    retrieval: derived === 'evicted' || derived === 'rehydrating' ? 'on_demand' : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function versionView(row: Row): Record<string, any> {
  return {
    id: row.id,
    version: Number(row.version),
    content_hash: row.content_hash,
    size: Number(row.size),
    mime: row.mime,
    text: Boolean(row.text),
    source: row.source,
    actor: row.actor || null,
    base_version_id: row.base_version_id || null,
    durable: Boolean(row.durable_at),
    durable_at: row.durable_at || null,
    created_at: row.created_at,
  };
}

/**
 * Live-state classification shared by Inbox references and content serving
 * (ARCHITECTURE.md §3.1, D11/D14). Expired means the live row is retained but
 * the current version's binary is gone or the temp TTL has passed.
 */
export function fileExpired(row: Row, version: Row | null, now = Date.now()): boolean {
  if (retentionStateOf(row, now) === 'expired') return true;
  if (version && version.blob_missing_at) return true;
  return false;
}

/**
 * Resolve a file id for an Inbox reference: workspace-scoped, tombstones
 * included (a reference may outlive its target), and the current version's
 * readability is checked so the view can say `deleted` / `expired` honestly.
 */
export async function fileRefTarget(db: Db, principal: Principal, id: string): Promise<{
  row: Row; version: Row | null; state: 'ok' | 'deleted' | 'expired'; contentAvailable: boolean;
  retrieval: 'on_demand' | null; durable: boolean;
} | null> {
  const row = await rowById(db, principal.workspaceId, id, FILE, true);
  if (!row) return null;
  const data = dataOf(row);
  const version = data.current_version_id
    ? await getVersionRow(db, principal.workspaceId, id, String(data.current_version_id))
    : null;
  const durable = await isDurableVersion(db, principal.workspaceId, row, version);
  if (row.deleted_at) {
    return { row, version, state: 'deleted', contentAvailable: false, retrieval: null, durable };
  }
  let contentAvailable = false;
  let blobPresent = false;
  if (version) {
    if (version.text) { contentAvailable = true; blobPresent = true; }
    else if (version.blob_id) {
      const blob = await first(db,
        'SELECT id FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', version.blob_id, principal.workspaceId);
      contentAvailable = Boolean(blob);
      blobPresent = Boolean(blob) && !version.blob_missing_at;
    } else if (version.legacy_asset_id) {
      contentAvailable = true;
      blobPresent = true;
    }
  }
  const derived = fileStateOf(row, version, {
    blobPresent, blobMissing: Boolean(version?.blob_missing_at), activeJob: null,
  });
  if (derived === 'active' && contentAvailable) {
    return { row, version, state: 'ok', contentAvailable: true, retrieval: null, durable };
  }
  // On-demand retrieval (ARCHITECTURE §8.2, §9.4): a durable-attested file is
  // always openable — the viewer triggers retrieval — while an unattested
  // expired file keeps the legacy dead-link state.
  if (durable) {
    return { row, version, state: 'ok', contentAvailable: false, retrieval: 'on_demand', durable };
  }
  if (derived !== 'active' || !contentAvailable) {
    return { row, version, state: 'expired', contentAvailable: false, retrieval: null, durable };
  }
  return { row, version, state: 'ok', contentAvailable, retrieval: null, durable };
}

async function fileViewFor(db: Db, principal: Principal, row: Row): Promise<Record<string, any>> {
  const tree = await liveTree(db, principal);
  const version = await first(db,
    'SELECT * FROM obj_file_versions WHERE id = ? AND workspace_id = ?',
    dataOf(row).current_version_id || '', principal.workspaceId);
  const activeJob = version ? await activeRehydrateJob(db, principal.workspaceId, String(version.id)) : null;
  return fileView(row, tree, version ? Number(version.version) : null,
    { blobMissing: Boolean(version?.blob_missing_at), version: version || null, activeJob });
}

async function folderViewFor(db: Db, principal: Principal, row: Row): Promise<Record<string, any>> {
  const tree = await liveTree(db, principal);
  return folderView(row, tree);
}

// ------------------------------------------------------- name uniqueness ---

/**
 * Names are unique (case-insensitive) among live siblings in one container.
 * Folders and files share the namespace so a resolved path is deterministic.
 */
async function siblingNameTaken(db: Db, workspaceId: string, container: string | null,
  name: string, excludeId: string | null = null): Promise<string | null> {
  const key = container || '';
  const row = await first(db,
    `SELECT id FROM obj_objects
      WHERE workspace_id = ? AND deleted_at IS NULL AND kind IN (?, ?)
        AND lower(title) = lower(?)
        AND (
          (kind = ? AND COALESCE(json_extract(data_json,'$.parent_id'), '') = ?)
          OR (kind = ? AND COALESCE(json_extract(data_json,'$.folder_id'), '') = ?)
        )
        AND id != ?
      LIMIT 1`,
    workspaceId, FOLDER, FILE, name, FOLDER, key, FILE, key, excludeId || '');
  return row ? row.id : null;
}

async function nextPosition(db: Db, workspaceId: string, container: string | null): Promise<number> {
  const key = container || '';
  const row = await first(db,
    `SELECT MAX(COALESCE(CAST(json_extract(data_json,'$.position') AS INTEGER), 0)) AS max_pos
       FROM obj_objects
      WHERE workspace_id = ? AND deleted_at IS NULL AND kind IN (?, ?)
        AND (
          (kind = ? AND COALESCE(json_extract(data_json,'$.parent_id'), '') = ?)
          OR (kind = ? AND COALESCE(json_extract(data_json,'$.folder_id'), '') = ?)
        )`,
    workspaceId, FOLDER, FILE, FOLDER, key, FILE, key);
  return row && row.max_pos != null ? Number(row.max_pos) + 1 : 0;
}

async function artifactIdForFolder(db: Db, workspaceId: string, folderId: string | null): Promise<string | null> {
  let cur = folderId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const row = await first(db,
      'SELECT data_json FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?',
      cur, workspaceId, FOLDER);
    if (!row) return null;
    const data = json(row.data_json, {});
    if (data.artifact_id) return String(data.artifact_id);
    cur = data.parent_id || null;
  }
  return null;
}

// -------------------------------------------------------------- folders ---

export async function createFolder(db: Db, principal: Principal, input: {
  parentId?: string | null; name: unknown;
}): Promise<Record<string, any> | FilesError> {
  const clean = sanitizeFolderName(input.name);
  if (!clean.ok) return fail('invalid_name', 400);
  const parentId = input.parentId ?? null;
  if (parentId) {
    const parent = await rowById(db, principal.workspaceId, String(parentId), FOLDER);
    if (!parent) return fail('parent_not_found', 404);
  } else if (typeof input.parentId === 'string' && input.parentId === '') {
    // empty string is not a folder id
    return fail('parent_not_found', 404);
  }
  const taken = await siblingNameTaken(db, principal.workspaceId, parentId, clean.name);
  if (taken) return fail('name_taken', 409, { existing_id: taken });

  const id = newFileId('fld');
  const at = nowIso();
  const position = await nextPosition(db, principal.workspaceId, parentId);
  const data = { parent_id: parentId, position };
  await run(db,
    `INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
     VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, ?, NULL)`,
    id, principal.workspaceId, FOLDER, clean.name, JSON.stringify(data), at, at, principal.id);
  await recordEvent(db, principal, {
    objectId: id, type: 'folder.created', payload: { id, parent_id: parentId, name: clean.name },
  });
  const row = await rowById(db, principal.workspaceId, id, FOLDER);
  return { folder: await folderViewFor(db, principal, row!) };
}

/**
 * GET /files?folder_id=... — one folder level (or the root). Pagination applies
 * to folders + files together, in the requested sort order.
 */
export async function listFolderContents(db: Db, principal: Principal, opts: {
  folderId?: string | null; limit?: number; offset?: number; sort?: string; hideExpired?: boolean;
}): Promise<Record<string, any> | FilesError> {
  const tree = await liveTree(db, principal);
  const folderId = opts.folderId || null;
  let folderRow: Row | null = null;
  const path: { id: string; name: string }[] = [];
  if (folderId) {
    folderRow = tree.folderById.get(folderId) || null;
    if (!folderRow) return fail('folder_not_found', 404);
    let cur: string | null = folderId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const r = tree.folderById.get(cur);
      if (!r) break;
      path.unshift({ id: r.id, name: r.title });
      cur = parentOfFolder(r);
    }
  }
  const versionRows = await all(db,
    `SELECT v.* FROM obj_file_versions v
      JOIN obj_objects o ON o.id = v.file_id
     WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL`,
    principal.workspaceId, FILE);
  const versionMap = new Map<string, Row>(versionRows.map((v: any) => [String(v.id), v]));
  const activeJobs = await activeRehydrateJobsByVersion(db, principal.workspaceId);
  const viewOf = (row: Row) => {
    const v = versionMap.get(String(dataOf(row).current_version_id || '')) || null;
    return fileView(row, tree, v ? Number(v.version) : null, {
      blobMissing: Boolean(v?.blob_missing_at), version: v,
      activeJob: v ? activeJobs.get(String(v.id)) || null : null,
    });
  };

  const folders = tree.folders.filter((f) => parentOfFolder(f) === folderId);
  // Local-first (ARCHITECTURE §6): expired files stay in the listing (metadata + stable id
  // survive expiry, so the person can see it and re-upload) unless ?hide_expired=1.
  let files = tree.files.filter((f: Row) => folderOfFile(f) === folderId);
  if (opts.hideExpired) {
    files = files.filter((f: Row) => viewOf(f).content_available === true);
  }
  const sort = String(opts.sort || 'manual');
  const sortRows = (rows: Row[]) => {
    if (sort === 'name') return [...rows].sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
    if (sort === 'updated') return [...rows].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    return rows; // manual: position order from liveTree
  };
  const combined: SortedRow[] = [
    ...sortRows(folders).map((row) => ({ kind: 'folder' as const, row, key: sortKey(row) })),
    ...sortRows(files).map((row) => ({ kind: 'file' as const, row, key: sortKey(row) })),
  ];
  if (sort === 'manual') {
    combined.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  const limit = Math.min(Math.max(Number(opts.limit ?? 50) || 50, 1), 100);
  const offset = Math.max(Number(opts.offset ?? 0) || 0, 0);
  const total = combined.length;
  const page = combined.slice(offset, offset + limit);
  const outFolders = page.filter((p) => p.kind === 'folder').map((p) => folderView(p.row, tree));
  const outFiles = page.filter((p) => p.kind === 'file').map((p) => viewOf(p.row));
  return {
    folder: folderRow ? folderView(folderRow, tree) : null,
    path,
    folders: outFolders,
    files: outFiles,
    limit, offset, total,
    next_offset: offset + limit < total ? offset + limit : null,
  };
}

type SortedRow = { kind: 'folder' | 'file'; row: Row; key: string };

function sortKey(row: Row): string {
  const pos = Number(dataOf(row).position ?? 0);
  return `${String(pos).padStart(8, '0')}:${row.title.toLowerCase()}:${row.id}`;
}

export async function getFolder(db: Db, principal: Principal, id: string, opts: { hideExpired?: boolean } = {}):
  Promise<{ folder: Record<string, any>; path: { id: string; name: string }[];
    folders: Record<string, any>[]; files: Record<string, any>[]; artifact: { id: string; title: string } | null } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FOLDER);
  if (!row) return fail('not_found', 404);
  const tree = await liveTree(db, principal);
  const view = folderView(row, tree);
  const path: { id: string; name: string }[] = [];
  let cur: string | null = row.id;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const r = tree.folderById.get(cur);
    if (!r) break;
    path.unshift({ id: r.id, name: r.title });
    cur = parentOfFolder(r);
  }
  const versionRows = await all(db,
    `SELECT v.* FROM obj_file_versions v
      JOIN obj_objects o ON o.id = v.file_id
     WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL`,
    principal.workspaceId, FILE);
  const versionMap = new Map<string, Row>(versionRows.map((v: any) => [String(v.id), v]));
  const activeJobs = await activeRehydrateJobsByVersion(db, principal.workspaceId);
  const folders = tree.folders.filter((f) => parentOfFolder(f) === row.id).map((f) => folderView(f, tree));
  let files = tree.files.filter((f: Row) => folderOfFile(f) === row.id)
    .map((f: Row) => {
      const v = versionMap.get(String(dataOf(f).current_version_id || '')) || null;
      return fileView(f, tree, v ? Number(v.version) : null, {
        blobMissing: Boolean(v?.blob_missing_at), version: v,
        activeJob: v ? activeJobs.get(String(v.id)) || null : null,
      });
    });
  if (opts.hideExpired) files = files.filter((f: Record<string, any>) => f.content_available === true);
  let artifact: { id: string; title: string } | null = null;
  const artifactId = dataOf(row).artifact_id;
  if (artifactId) {
    const art = await first(db,
      'SELECT id, title FROM obj_objects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
      artifactId, principal.workspaceId);
    if (art) artifact = { id: art.id, title: art.title };
  }
  return { folder: view, path, folders, files, artifact };
}

export async function patchFolder(db: Db, principal: Principal, id: string, patch: {
  name?: unknown; parent_id?: string | null; position?: unknown;
}): Promise<{ folder: Record<string, any> } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FOLDER);
  if (!row) return fail('not_found', 404);
  const data = dataOf(row);
  let title = row.title;
  let changedName = false;
  let changedMove = false;
  let changedPosition = false;

  if (patch.name !== undefined) {
    const clean = sanitizeFolderName(patch.name);
    if (!clean.ok) return fail('invalid_name', 400);
    if (clean.name !== row.title) {
      const taken = await siblingNameTaken(db, principal.workspaceId, parentOfFolder(row), clean.name, row.id);
      if (taken) return fail('name_taken', 409, { existing_id: taken });
      title = clean.name;
      changedName = true;
    }
  }

  if (patch.parent_id !== undefined) {
    const newParent = patch.parent_id === null || patch.parent_id === '' ? null : String(patch.parent_id);
    if (newParent !== parentOfFolder(row)) {
      if (newParent) {
        if (newParent === row.id) return fail('cycle', 409);
        const parent = await rowById(db, principal.workspaceId, newParent, FOLDER);
        if (!parent) return fail('parent_not_found', 404);
        // Walking up from the new parent must never reach this folder.
        let cur: string | null = newParent;
        const seen = new Set<string>();
        while (cur && !seen.has(cur)) {
          if (cur === row.id) return fail('cycle', 409);
          seen.add(cur);
          const r = await first(db,
            'SELECT data_json FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?',
            cur, principal.workspaceId, FOLDER);
          if (!r) break;
          cur = json(r.data_json, {}).parent_id || null;
        }
      }
      const taken = await siblingNameTaken(db, principal.workspaceId, newParent, title, row.id);
      if (taken) return fail('name_taken', 409, { existing_id: taken });
      data.parent_id = newParent;
      if (patch.position === undefined) data.position = await nextPosition(db, principal.workspaceId, newParent);
      changedMove = true;
    }
  }

  if (patch.position !== undefined) {
    const pos = Number(patch.position);
    if (!Number.isFinite(pos) || pos < 0) return fail('bad_request', 400);
    data.position = Math.floor(pos);
    changedPosition = true;
  }

  if (!changedName && !changedMove && !changedPosition) {
    return { folder: await folderViewFor(db, principal, row) };
  }
  const at = nowIso();
  await run(db,
    `UPDATE obj_objects SET title = ?, data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`,
    title, JSON.stringify(data), at, row.id, principal.workspaceId);
  if (changedName) await recordEvent(db, principal, { objectId: row.id, type: 'folder.renamed', payload: { id: row.id, name: title } });
  if (changedMove) await recordEvent(db, principal, { objectId: row.id, type: 'folder.moved', payload: { id: row.id, parent_id: data.parent_id ?? null } });
  const updated = await rowById(db, principal.workspaceId, row.id, FOLDER);
  return { folder: await folderViewFor(db, principal, updated!) };
}

export async function deleteFolder(db: Db, principal: Principal, id: string, opts: { recursive?: boolean; env?: any } = {}):
  Promise<{ ok: true; deleted_files: number; deleted_folders: number } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FOLDER);
  if (!row) return fail('not_found', 404);
  const tree = await liveTree(db, principal);
  const kids = descendants(tree, id);
  if ((kids.folders.length || kids.files.length) && !opts.recursive) {
    return fail('not_empty', 409);
  }
  const at = nowIso();
  const updates = [];
  const markDeleted = (r: Row, extra: Record<string, any> = {}) => {
    const data = { ...dataOf(r), deleted_by: principal.id, trashed_root_id: id, ...extra };
    updates.push(stmt(db,
      `UPDATE obj_objects SET status = 'deleted', deleted_at = ?, data_json = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
      at, JSON.stringify(data), at, r.id, principal.workspaceId));
  };
  markDeleted(row);
  for (const f of kids.folders) markDeleted(f);
  for (const f of kids.files) markDeleted(f);
  await batch(db, updates);
  await recordEvent(db, principal, {
    objectId: id, type: 'folder.deleted',
    payload: { id, deleted_folders: kids.folders.length + 1, deleted_files: kids.files.length },
  });
  // Deletion wins over retrieval (ARCHITECTURE §12): cancel pending work for every
  // deleted file and tell the bridge to purge their durable copies.
  if (kids.files.length) {
    for (const f of kids.files) {
      await enqueuePurgeForDeletedFile(db, principal, String(f.id), at).catch(() => {});
    }
  }
  // Deletion is immediate (no 30-day window, ARCHITECTURE §5.1): free any blob that
  // just became unreferenced; the hourly GC completes anything left behind.
  if (opts.env) {
    await collectUnreferencedBlobs(db, opts.env, principal.workspaceId, { now: at, limit: 50 }).catch(() => {});
  }
  return { ok: true, deleted_files: kids.files.length, deleted_folders: kids.folders.length + 1 };
}

export async function folderTree(db: Db, principal: Principal, id: string, opts: { maxDepth?: number } = {}):
  Promise<Record<string, any> | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FOLDER);
  if (!row) return fail('not_found', 404);
  const maxDepth = Math.min(Math.max(Number(opts.maxDepth ?? 12) || 12, 1), 12);
  const tree = await liveTree(db, principal);
  const folderPathAbs = folderPathWith(tree, row);
  const folders: { id: string; path: string }[] = [];
  const files: Record<string, any>[] = [];
  let truncated = false;

  const walk = (folderId: string, relPath: string, depth: number) => {
    const childFolders = tree.folders.filter((f) => parentOfFolder(f) === folderId);
    const childFiles = tree.files.filter((f) => folderOfFile(f) === folderId);
    for (const f of childFiles) {
      const data = dataOf(f);
      files.push({
        path: relPath ? `${relPath}/${f.title}` : f.title,
        file_id: f.id,
        version_id: data.current_version_id || null,
        content_hash: data.content_hash || null,
        size: Number(data.size ?? 0),
        mime: data.mime || 'application/octet-stream',
        file_kind: data.kind || 'binary',
        updated_at: f.updated_at,
      });
    }
    for (const f of childFolders) {
      const sub = relPath ? `${relPath}/${f.title}` : f.title;
      if (depth + 1 > maxDepth) { truncated = true; continue; }
      folders.push({ id: f.id, path: sub });
      walk(f.id, sub, depth + 1);
    }
  };
  walk(row.id, '', 0);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  folders.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    folder: { id: row.id, name: row.title, path: folderPathAbs },
    folders, files, truncated,
  };
}

// ---------------------------------------------------------------- files ---

async function insertVersion(db: Db, principal: Principal, input: {
  fileId: string; version: number; contentHash: string; size: number; mime: string;
  text: boolean; content?: string | null; blobId?: string | null; source: string;
  baseVersionId?: string | null; at: string;
}) {
  const id = newFileId('fver');
  await run(db,
    `INSERT INTO obj_file_versions
      (id, workspace_id, file_id, version, content_hash, size, mime, text, content, blob_id,
       legacy_asset_id, source, actor, base_version_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    id, principal.workspaceId, input.fileId, input.version, input.contentHash, input.size,
    input.mime, input.text ? 1 : 0, input.content ?? null, input.blobId ?? null,
    input.source, principal.id, input.baseVersionId ?? null, input.at);
  return id;
}

async function currentVersionNumber(db: Db, workspaceId: string, fileId: string): Promise<number> {
  const row = await first(db,
    'SELECT MAX(version) AS max_version FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?',
    fileId, workspaceId);
  return row && row.max_version != null ? Number(row.max_version) : 0;
}

async function getVersionRow(db: Db, workspaceId: string, fileId: string, versionId: string): Promise<Row | null> {
  const row = await first(db,
    'SELECT * FROM obj_file_versions WHERE id = ? AND file_id = ? AND workspace_id = ?',
    versionId, fileId, workspaceId);
  return row || null;
}

async function pruneVersions(db: Db, workspaceId: string, fileId: string) {
  const rows = await all(db,
    'SELECT id, version, source FROM obj_file_versions WHERE file_id = ? AND workspace_id = ? ORDER BY version DESC',
    fileId, workspaceId);
  if (rows.length <= MAX_VERSION_HISTORY) return;
  const keep = new Set<string>();
  rows.forEach((r: any, i: number) => { if (i < KEEP_EDIT_VERSIONS) keep.add(r.id); });
  for (const r of rows) if (r.source !== 'edit') keep.add(r.id);
  // A version pinned by a Work input manifest is a recorded input: never pruned.
  const pinned = await pinnedWorkInputVersions(db, workspaceId);
  for (const r of rows) if (pinned.versionIds.has(String(r.id))) keep.add(r.id);
  const drop = rows.filter((r: any) => !keep.has(r.id)).map((r: any) => r.id);
  if (!drop.length) return;
  await batch(db, drop.map((vid) => stmt(db,
    'DELETE FROM obj_file_versions WHERE id = ? AND file_id = ? AND workspace_id = ?', vid, fileId, workspaceId)));
}

export async function createTextFile(db: Db, principal: Principal, input: {
  folderId?: string | null; filename: unknown; content: unknown; mime?: unknown; source?: string;
}): Promise<{ file: Record<string, any>; version: Record<string, any> } | FilesError> {
  const clean = sanitizeFilename(input.filename);
  if (!clean.ok) return fail('invalid_name', 400);
  const folderId = input.folderId ? String(input.folderId) : null;
  if (folderId) {
    const folder = await rowById(db, principal.workspaceId, folderId, FOLDER);
    if (!folder) return fail('folder_not_found', 404);
  }
  const info = typeInfoFor(input.mime, clean.name);
  if (!info.text || !isTextFileKind(info.kind)) {
    return fail('unsupported_type', 400, { allowed: ['markdown', 'text', 'data'] });
  }
  const content = typeof input.content === 'string' ? input.content : null;
  if (content === null) return fail('bad_request', 400, { detail: 'content must be a string' });
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > FILES_TEXT_MAX) return fail('content_too_large', 413, { max: FILES_TEXT_MAX });
  const taken = await siblingNameTaken(db, principal.workspaceId, folderId, clean.name);
  if (taken) return fail('name_taken', 409, { existing_id: taken });

  const fileId = newFileId('file');
  const at = nowIso();
  const hash = await sha256Hex(bytes);
  const position = await nextPosition(db, principal.workspaceId, folderId);
  const artifactId = await artifactIdForFolder(db, principal.workspaceId, folderId);
  const versionId = await insertVersion(db, principal, {
    fileId, version: 1, contentHash: hash, size: bytes.length, mime: info.mime, text: true,
    content, source: input.source || 'upload', at,
  });
  const data: Record<string, any> = {
    folder_id: folderId, position, filename: clean.name, mime: info.mime, size: bytes.length,
    kind: info.kind, text: true, content_hash: hash, current_version_id: versionId,
  };
  if (artifactId) data.artifact_id = artifactId;
  await run(db,
    `INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
     VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, ?, NULL)`,
    fileId, principal.workspaceId, FILE, clean.name, JSON.stringify(data), at, at, principal.id);
  await recordEvent(db, principal, {
    objectId: fileId, type: 'file.created',
    payload: { id: fileId, folder_id: folderId, filename: clean.name, content_hash: hash, version_id: versionId },
  });
  // Retention class: authored unless the folder belongs to a live artifact.
  await recomputeFileRetention(db, principal.workspaceId, fileId, { now: at, activity: true, newFile: true });
  const tree = await liveTree(db, principal);
  const row = tree.files.find((f) => f.id === fileId)!;
  const ver = await getVersionRow(db, principal.workspaceId, fileId, versionId);
  return { file: fileView(row, tree, 1), version: versionView(ver!) };
}

export async function workspaceUsage(db: Db, principal: Principal): Promise<number> {
  // Counters in obj_storage_usage are the source of truth (seeded in 0026 from
  // obj_file_blobs). Fall back to the blob table only when the counter row has
  // never been written (an install that skipped the 0026 seed).
  const usage = await storageUsage(db, 'workspace', principal.workspaceId);
  const row = await first(db,
    'SELECT bytes_used FROM obj_storage_usage WHERE scope_type = ? AND scope_id = ?',
    'workspace', principal.workspaceId);
  if (row) return usage.bytes_used;
  const sum = await first(db,
    'SELECT COALESCE(SUM(size), 0) AS used FROM obj_file_blobs WHERE workspace_id = ?', principal.workspaceId);
  return sum ? Number(sum.used) : 0;
}

export async function createBinaryFile(db: Db, principal: Principal, env: any, input: {
  folderId?: string | null; filename: unknown; bytes: Uint8Array; mime?: unknown; source?: string;
}): Promise<{ file: Record<string, any>; version: Record<string, any> } | FilesError> {
  const clean = sanitizeFilename(input.filename);
  if (!clean.ok) return fail('invalid_name', 400);
  const folderId = input.folderId ? String(input.folderId) : null;
  if (folderId) {
    const folder = await rowById(db, principal.workspaceId, folderId, FOLDER);
    if (!folder) return fail('folder_not_found', 404);
  }
  const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(0);
  if (!bytes.length) return fail('empty_file', 400);
  const limits = limitsFrom(env);
  if (bytes.length > limits.maxBytes) return fail('file_too_large', 413, { max: limits.maxBytes });
  const taken = await siblingNameTaken(db, principal.workspaceId, folderId, clean.name);
  if (taken) return fail('name_taken', 409, { existing_id: taken });
  const info = typeInfoFor(input.mime, clean.name);
  const position = await nextPosition(db, principal.workspaceId, folderId);
  const artifactId = await artifactIdForFolder(db, principal.workspaceId, folderId);

  // A text-kind upload (.md/.txt/.csv/.json via multipart) is stored inline as a
  // text version, matching the type table (text: yes) — the editor can then
  // update it through the markdown endpoint. Bytes that are not valid UTF-8
  // fall back to a binary octet-stream file.
  let textContent: string | null = null;
  let textInfo = info;
  if (info.text) {
    try {
      textContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      textContent = null;
      textInfo = { kind: 'binary', mime: 'application/octet-stream', serveMime: 'application/octet-stream', text: false, inline: false };
    }
  }

  const fileId = newFileId('file');
  const at = nowIso();
  if (textContent !== null) {
    if (bytes.length > FILES_TEXT_MAX) return fail('content_too_large', 413, { max: FILES_TEXT_MAX });
    const hash = await sha256Hex(bytes);
    const versionId = await insertVersion(db, principal, {
      fileId, version: 1, contentHash: hash, size: bytes.length, mime: textInfo.mime, text: true,
      content: textContent, source: input.source || 'upload', at,
    });
    const data: Record<string, any> = {
      folder_id: folderId, position, filename: clean.name, mime: textInfo.mime, size: bytes.length,
      kind: textInfo.kind, text: true, content_hash: hash, current_version_id: versionId,
    };
    if (artifactId) data.artifact_id = artifactId;
    await run(db,
      `INSERT INTO obj_objects
        (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
       VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, ?, NULL)`,
      fileId, principal.workspaceId, FILE, clean.name, JSON.stringify(data), at, at, principal.id);
    await recordEvent(db, principal, {
      objectId: fileId, type: 'file.created',
      payload: { id: fileId, folder_id: folderId, filename: clean.name, content_hash: hash, version_id: versionId },
    });
    await recomputeFileRetention(db, principal.workspaceId, fileId, {
      now: at, tempTtlSeconds: limits.tempTtlSeconds, activity: true, newFile: true,
    });
    const tree = await liveTree(db, principal);
    const row = tree.files.find((f) => f.id === fileId)!;
    const ver = await getVersionRow(db, principal.workspaceId, fileId, versionId);
    return { file: fileView(row, tree, 1), version: versionView(ver!) };
  }

  const blob = await putBlob(db, principal, env, bytes, textInfo.mime);
  if (isFilesError(blob)) return blob;
  const hash = await sha256Hex(bytes);
  const versionId = await insertVersion(db, principal, {
    fileId, version: 1, contentHash: hash, size: bytes.length, mime: textInfo.mime, text: false,
    blobId: blob.blobId, source: input.source || 'upload', at,
  });
  const data: Record<string, any> = {
    folder_id: folderId, position, filename: clean.name, mime: textInfo.mime, size: bytes.length,
    kind: textInfo.kind, text: false, content_hash: hash, current_version_id: versionId,
  };
  if (artifactId) data.artifact_id = artifactId;
  await run(db,
    `INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
     VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, ?, NULL)`,
    fileId, principal.workspaceId, FILE, clean.name, JSON.stringify(data), at, at, principal.id);
  await recordEvent(db, principal, {
    objectId: fileId, type: 'file.created',
    payload: { id: fileId, folder_id: folderId, filename: clean.name, content_hash: hash, version_id: versionId },
  });
  await recomputeFileRetention(db, principal.workspaceId, fileId, {
    now: at, tempTtlSeconds: limits.tempTtlSeconds, activity: true, newFile: true,
  });
  // Automatic persistence (ARCHITECTURE §5.1, C04): every binary version gets a
  // persist job so the bridge downloads, hash-verifies and durably stores it.
  await ensurePersistJob(db, principal, {
    fileId, versionId, sha256: hash, bytes: bytes.length, mime: textInfo.mime, now: at,
  });
  const tree = await liveTree(db, principal);
  const row = tree.files.find((f) => f.id === fileId)!;
  const ver = await getVersionRow(db, principal.workspaceId, fileId, versionId);
  return { file: fileView(row, tree, 1), version: versionView(ver!) };
}

export async function getFile(db: Db, principal: Principal, id: string):
  Promise<{ file: Record<string, any> } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  return { file: await fileViewFor(db, principal, row) };
}

export async function patchFile(db: Db, principal: Principal, id: string, patch: {
  filename?: unknown; folder_id?: string | null; position?: unknown;
}, env: any = null): Promise<{ file: Record<string, any> } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  const data = dataOf(row);
  let title = row.title;
  let changedName = false;
  let changedMove = false;
  let changedPosition = false;

  if (patch.filename !== undefined) {
    const clean = sanitizeFilename(patch.filename);
    if (!clean.ok) return fail('invalid_name', 400);
    if (clean.name !== row.title) {
      const taken = await siblingNameTaken(db, principal.workspaceId, folderOfFile(row), clean.name, row.id);
      if (taken) return fail('name_taken', 409, { existing_id: taken });
      title = clean.name;
      data.filename = clean.name;
      changedName = true;
    }
  }
  if (patch.folder_id !== undefined) {
    const newFolder = patch.folder_id === null || patch.folder_id === '' ? null : String(patch.folder_id);
    if (newFolder !== folderOfFile(row)) {
      if (newFolder) {
        const folder = await rowById(db, principal.workspaceId, newFolder, FOLDER);
        if (!folder) return fail('folder_not_found', 404);
      }
      const taken = await siblingNameTaken(db, principal.workspaceId, newFolder, title, row.id);
      if (taken) return fail('name_taken', 409, { existing_id: taken });
      data.folder_id = newFolder;
      if (patch.position === undefined) data.position = await nextPosition(db, principal.workspaceId, newFolder);
      const artifactId = await artifactIdForFolder(db, principal.workspaceId, newFolder);
      if (artifactId) data.artifact_id = artifactId; else delete data.artifact_id;
      changedMove = true;
    }
  }
  if (patch.position !== undefined) {
    const pos = Number(patch.position);
    if (!Number.isFinite(pos) || pos < 0) return fail('bad_request', 400);
    data.position = Math.floor(pos);
    changedPosition = true;
  }
  if (!changedName && !changedMove && !changedPosition) {
    return { file: await fileViewFor(db, principal, row) };
  }
  const at = nowIso();
  await run(db,
    'UPDATE obj_objects SET title = ?, data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
    title, JSON.stringify(data), at, row.id, principal.workspaceId);
  if (changedName) await recordEvent(db, principal, { objectId: row.id, type: 'file.renamed', payload: { id: row.id, filename: title } });
  if (changedMove) await recordEvent(db, principal, { objectId: row.id, type: 'file.moved', payload: { id: row.id, folder_id: data.folder_id ?? null } });
  // Rename / move is activity: refreshes last_accessed_at (and expiry for attested temp
  // files); a move into/out of an artifact folder can change the retention class.
  await recomputeFileRetention(db, principal.workspaceId, row.id, {
    now: at, tempTtlSeconds: tempTtlFrom(env), activity: true,
  });
  const updated = await rowById(db, principal.workspaceId, row.id, FILE);
  return { file: await fileViewFor(db, principal, updated!) };
}

export async function deleteFile(db: Db, principal: Principal, id: string, env: any = null):
  Promise<{ ok: true; id: string } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  if (principal.kind !== 'user') {
    const links = await all(db,
      `SELECT DISTINCT l.artifact_id FROM obj_artifact_files l
        WHERE l.workspace_id = ? AND l.file_id = ?
          AND EXISTS (SELECT 1 FROM obj_objects a WHERE a.id = l.artifact_id
                       AND a.workspace_id = l.workspace_id AND a.deleted_at IS NULL)`,
      principal.workspaceId, id);
    if (links.length) {
      return fail('file_in_use', 409, { artifacts: links.map((l: any) => l.artifact_id) });
    }
  }
  const at = nowIso();
  const data = { ...dataOf(row), deleted_by: principal.id };
  await run(db,
    `UPDATE obj_objects SET status = 'deleted', deleted_at = ?, data_json = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?`,
    at, JSON.stringify(data), at, id, principal.workspaceId);
  await recordEvent(db, principal, { objectId: id, type: 'file.deleted', payload: { id } });
  // Deletion wins over retrieval (ARCHITECTURE §12): cancel pending jobs for the
  // file and enqueue purge jobs for its durably-attested versions.
  await enqueuePurgeForDeletedFile(db, principal, id, at).catch(() => {});
  // No restore window (ARCHITECTURE §5.1, D12): the logical delete is immediate and any
  // blob that is now unreferenced is freed right away (protected Work inputs stay).
  if (env) {
    await collectUnreferencedBlobs(db, env, principal.workspaceId, { now: at, limit: 50 }).catch(() => {});
  }
  return { ok: true, id };
}

export function normalizeEtag(value: unknown): string {
  return String(value || '').trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

export async function updateTextFile(db: Db, principal: Principal, id: string, input: {
  content: unknown; baseVersionId?: unknown; ifMatchHash?: unknown; source?: string;
}): Promise<{ file: Record<string, any>; version: Record<string, any>; duplicate: boolean } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  const data = dataOf(row);
  if (!isTextFileKind(data.kind) || data.text !== true) return fail('not_text', 415);
  const currentVersionId = String(data.current_version_id || '');
  const currentHash = String(data.content_hash || '');
  const baseVersionId = input.baseVersionId ? String(input.baseVersionId) : '';
  const ifMatch = input.ifMatchHash != null ? normalizeEtag(input.ifMatchHash) : '';
  if (!baseVersionId && !ifMatch) return fail('precondition_required', 428);
  const currentVersion = await getVersionRow(db, principal.workspaceId, id, currentVersionId);

  const mismatch = (baseVersionId && baseVersionId !== currentVersionId)
    || (ifMatch && ifMatch !== currentHash);
  if (mismatch) {
    return fail('conflict', 409, {
      current_version_id: currentVersionId,
      current_content_hash: currentHash,
      current_content: currentVersion?.content ?? '',
    });
  }
  const content = typeof input.content === 'string' ? input.content : null;
  if (content === null) return fail('bad_request', 400, { detail: 'content must be a string' });
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > FILES_TEXT_MAX) return fail('content_too_large', 413, { max: FILES_TEXT_MAX });
  const hash = await sha256Hex(bytes);
  if (hash === currentHash) {
    const tree = await liveTree(db, principal);
    const liveRow = tree.files.find((f) => f.id === id);
    return {
      file: fileView(liveRow || row, tree, currentVersion ? Number(currentVersion.version) : null),
      version: versionView(currentVersion!),
      duplicate: true,
    };
  }
  const at = nowIso();
  const nextVersion = (await currentVersionNumber(db, principal.workspaceId, id)) + 1;
  const mime = data.mime || 'text/plain';
  const versionId = await insertVersion(db, principal, {
    fileId: id, version: nextVersion, contentHash: hash, size: bytes.length, mime,
    text: true, content, source: input.source === 'agent' ? 'agent' : 'edit',
    baseVersionId: currentVersionId, at,
  });
  data.content_hash = hash;
  data.size = bytes.length;
  data.current_version_id = versionId;
  await run(db,
    'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
    JSON.stringify(data), at, id, principal.workspaceId);
  await pruneVersions(db, principal.workspaceId, id);
  await recordEvent(db, principal, {
    objectId: id, type: 'file.version',
    payload: { id, version_id: versionId, version: nextVersion, content_hash: hash, base_version_id: currentVersionId },
  });
  await recomputeFileRetention(db, principal.workspaceId, id, { now: at, activity: true });
  const tree = await liveTree(db, principal);
  const liveRow = tree.files.find((f) => f.id === id)!;
  const ver = await getVersionRow(db, principal.workspaceId, id, versionId);
  return { file: fileView(liveRow, tree, nextVersion), version: versionView(ver!), duplicate: false };
}

export async function replaceBinaryFile(db: Db, principal: Principal, env: any, id: string, input: {
  bytes: Uint8Array; mime?: unknown; baseVersionId?: unknown; ifMatchHash?: unknown; source?: string;
}): Promise<{ file: Record<string, any>; version: Record<string, any>; duplicate: boolean } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  const data = dataOf(row);
  if (isTextFileKind(data.kind) || data.text === true) return fail('is_text', 415);
  const currentVersionId = String(data.current_version_id || '');
  const currentHash = String(data.content_hash || '');
  const baseVersionId = input.baseVersionId ? String(input.baseVersionId) : '';
  const ifMatch = input.ifMatchHash != null ? normalizeEtag(input.ifMatchHash) : '';
  if (!baseVersionId && !ifMatch) return fail('precondition_required', 428);
  const mismatch = (baseVersionId && baseVersionId !== currentVersionId)
    || (ifMatch && ifMatch !== currentHash);
  if (mismatch) {
    return fail('conflict', 409, {
      current_version_id: currentVersionId,
      current_content_hash: currentHash,
    });
  }
  const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(0);
  if (!bytes.length) return fail('empty_file', 400);
  const limits = limitsFrom(env);
  if (bytes.length > limits.maxBytes) return fail('file_too_large', 413, { max: limits.maxBytes });
  const hash = await sha256Hex(bytes);
  const currentVersion = await getVersionRow(db, principal.workspaceId, id, currentVersionId);
  // Local-first (ARCHITECTURE §6): a re-upload to an expired file IS the explicit
  // rehydration path. Re-uploading the exact same bytes is not a no-op while the
  // current blob is gone — the bytes must be stored again and a new version created.
  const wasExpired = fileExpired(row, currentVersion);
  if (hash === currentHash && !wasExpired) {
    const tree = await liveTree(db, principal);
    const liveRow = tree.files.find((f) => f.id === id)!;
    return {
      file: fileView(liveRow, tree, currentVersion ? Number(currentVersion.version) : null),
      version: versionView(currentVersion!),
      duplicate: true,
    };
  }
  const info = typeInfoFor(input.mime, row.title);
  const blob = await putBlob(db, principal, env, bytes, info.mime);
  if (isFilesError(blob)) return blob;
  const at = nowIso();
  const nextVersion = (await currentVersionNumber(db, principal.workspaceId, id)) + 1;
  const versionId = await insertVersion(db, principal, {
    fileId: id, version: nextVersion, contentHash: hash, size: bytes.length, mime: info.mime,
    text: false, blobId: blob.blobId, source: input.source === 'agent' ? 'agent' : 'edit',
    baseVersionId: currentVersionId, at,
  });
  data.content_hash = hash;
  data.size = bytes.length;
  data.mime = info.mime;
  data.current_version_id = versionId;
  await run(db,
    // A new version is unattested by definition: clear the row-level durable mirror so
    // the superseded version's attestation can never make the new bytes evictable.
    'UPDATE obj_objects SET data_json = ?, durable_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?',
    JSON.stringify(data), at, id, principal.workspaceId);
  // A superseded version's pending rehydration/persist work is stale: cancel it
  // (the new version gets its own persist job below). Pending purge jobs are kept
  // so the bridge can still drop the durable copy of a pruned version.
  await cancelActiveJobsForFile(db, principal.workspaceId, id, 'superseded', at, ['persist', 'rehydrate']);
  await pruneVersions(db, principal.workspaceId, id);
  await ensurePersistJob(db, principal, {
    fileId: id, versionId, sha256: hash, bytes: bytes.length, mime: info.mime, now: at,
  });
  await recordEvent(db, principal, {
    objectId: id, type: 'file.version',
    payload: { id, version_id: versionId, version: nextVersion, content_hash: hash, base_version_id: currentVersionId },
  });
  // New bytes replace the binary: clear an expired marker and restart the temp clock.
  const retention = await recomputeFileRetention(db, principal.workspaceId, id, {
    now: at, tempTtlSeconds: limits.tempTtlSeconds, clearExpired: true, activity: true,
  });
  // Local-first: re-uploading to an expired file restores availability under the
  // same file id (so existing Inbox refs flip from `expired` back to `ok`). Record
  // it as its own event for the audit trail.
  if (wasExpired) {
    await recordEvent(db, principal, {
      objectId: id, type: 'file.rehydrated',
      payload: {
        id, version_id: versionId, version: nextVersion, previous_version_id: currentVersionId,
        content_hash: hash, expires_at: retention.expires_at, retention_class: retention.retention_class,
      },
    });
  }
  const tree = await liveTree(db, principal);
  const liveRow = tree.files.find((f) => f.id === id)!;
  const ver = await getVersionRow(db, principal.workspaceId, id, versionId);
  return { file: fileView(liveRow, tree, nextVersion), version: versionView(ver!), duplicate: false };
}

/**
 * Explicit rehydration (ARCHITECTURE §6, D14): reattach a fresh binary to an
 * expired file's existing metadata / stable id. Only valid while the file reads
 * as expired (`retention_state:'expired'` or the current version's blob is gone);
 * otherwise `409 not_expired`. On success it is the same shape as a re-upload:
 * version N+1, expired marker cleared, class `temp` with `expires_at = now + TTL`,
 * `file.rehydrated` event, normal quota + rate-limit rules.
 */
export async function rehydrateFile(db: Db, principal: Principal, env: any, id: string, input: {
  bytes: Uint8Array; mime?: unknown; ifMatchHash?: unknown; source?: string;
}): Promise<{ file: Record<string, any>; version: Record<string, any>; duplicate: false; rehydrated: true } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE, true);
  if (!row) return fail('not_found', 404);
  if (row.deleted_at) {
    // Deleted is terminal: a tombstone keeps its metadata for refs, but deletion
    // is immediate (D12) and cannot be undone by re-uploading.
    return fail('not_found', 404, { state: 'deleted', detail: 'file_deleted', file_id: id });
  }
  const data = dataOf(row);
  const currentVersionId = String(data.current_version_id || '');
  const currentVersion = await getVersionRow(db, principal.workspaceId, id, currentVersionId);
  if (!fileExpired(row, currentVersion)) {
    return fail('not_expired', 409, {
      retention_state: retentionStateOf(row), content_available: true,
      current_version_id: currentVersionId || null,
    });
  }
  if (isTextFileKind(data.kind) || data.text === true) {
    return fail('not_text', 415, { detail: 'text files cannot expire; use PUT /files/:id/markdown' });
  }
  const result = await replaceBinaryFile(db, principal, env, id, {
    bytes: input.bytes, mime: input.mime, baseVersionId: currentVersionId,
    ifMatchHash: input.ifMatchHash, source: input.source === 'agent' ? 'agent' : 'edit',
  });
  if (isFilesError(result)) return result;
  return { ...result, duplicate: false, rehydrated: true };
}

// -------------------------------------------------------- durable attestation ---

function durableView(row: Row): Record<string, any> {
  return {
    file_id: row.file_id,
    version_id: row.version_id,
    sha256: row.sha256,
    bytes: Number(row.bytes),
    verified_at: row.verified_at,
    client_verified_at: row.client_verified_at || null,
    bridge_id: row.bridge_id,
    bridge_label: row.bridge_label || null,
  };
}

/**
 * POST /api/v1/files/:file_id/versions/:version_id/durable — record that a bridge
 * has hash-verified and durably stored the exact bytes of this version
 * (ARCHITECTURE §5.4, §6.1). The server never trusts the submitted hash: it must
 * equal the version row's content_hash/size, and the live blob row must still
 * exist. Attestation is per (workspace, file, version), idempotent for the same
 * (sha256, bytes), and the only thing that makes a temp file expiry-eligible.
 */
export async function attestDurableVersion(db: Db, principal: Principal, env: any,
  fileId: string, versionId: string, input: any):
  Promise<{ durable: Record<string, any>; duplicate: boolean; file: Record<string, any> } | FilesError> {
  if (!principal || principal.kind !== 'agent') {
    return fail('agent_only', 403, { need: 'agent' });
  }
  const body = input && typeof input === 'object' ? input : {};
  const submittedSha = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
  const submittedBytes = Number(body.bytes);

  const row = await rowById(db, principal.workspaceId, fileId, FILE);
  if (!row) return fail('not_found', 404, { detail: 'file_not_found' });
  const version = await getVersionRow(db, principal.workspaceId, fileId, versionId);
  if (!version) return fail('not_found', 404, { detail: 'version_not_found' });
  if (Number(version.text) === 1 || version.text === true) return fail('not_binary', 409);

  // The blob must still exist on the server side: attesting bytes the server can no
  // longer describe would let a lost file be "confirmed" from an unverifiable claim.
  let blobExists = false;
  if (!version.blob_missing_at && version.blob_id) {
    const blob = await first(db,
      'SELECT id FROM obj_file_blobs WHERE id = ? AND workspace_id = ?',
      version.blob_id, principal.workspaceId);
    blobExists = Boolean(blob);
  }
  if (!blobExists) return fail('blob_missing', 409, { file_id: fileId, version_id: versionId });

  if (submittedSha !== String(version.content_hash || '')) {
    return fail('sha_mismatch', 409, {
      submitted: submittedSha || null, expected: version.content_hash || null,
      file_id: fileId, version_id: versionId,
    });
  }
  if (!Number.isFinite(submittedBytes) || submittedBytes !== Number(version.size)) {
    return fail('size_mismatch', 409, {
      submitted: Number.isFinite(submittedBytes) ? submittedBytes : null,
      expected: Number(version.size),
      file_id: fileId, version_id: versionId,
    });
  }

  // Optional job_id must be a persist job for this exact version in this workspace.
  let job: Row | null = null;
  if (body.job_id !== undefined && body.job_id !== null && body.job_id !== '') {
    job = await first(db,
      'SELECT * FROM obj_file_jobs WHERE id = ? AND workspace_id = ?',
      String(body.job_id), principal.workspaceId);
    if (!job || job.kind !== 'persist' || job.file_id !== fileId || job.version_id !== versionId) {
      return fail('job_mismatch', 409, { job_id: String(body.job_id), file_id: fileId, version_id: versionId });
    }
  }

  const at = nowIso();
  const bridgeLabel = body?.bridge && typeof body.bridge === 'object' && body.bridge.label
    ? String(body.bridge.label).slice(0, 200)
    : (typeof body.bridge === 'string' ? body.bridge.slice(0, 200) : null);
  const clientVerifiedAt = typeof body.verified_at === 'string' && body.verified_at
    ? body.verified_at : null;

  const completeJob = async () => {
    if (job && job.state !== 'done') {
      await run(db,
        `UPDATE obj_file_jobs SET state = 'done', completed_at = ?, updated_at = ?,
            lease_owner = NULL, lease_expires_at = NULL, claim_token_hash = NULL
          WHERE id = ? AND workspace_id = ?`,
        at, at, job.id, principal.workspaceId);
    }
  };

  // Idempotent refresh (Addendum A.2): re-attesting the same sha updates
  // verified_at (so the freshness gate keeps allowing eviction) and restarts the
  // eviction clock, without adding a second row or rewriting durable_at (the
  // first-attestation mirror) and without a second `file.durable` event.
  const refreshAttestation = async (rec: Row) => {
    await run(db,
      `UPDATE obj_file_durable
          SET verified_at = ?,
              client_verified_at = COALESCE(?, client_verified_at),
              bridge_label = COALESCE(?, bridge_label)
        WHERE id = ? AND workspace_id = ?`,
      at, clientVerifiedAt, bridgeLabel, rec.id, principal.workspaceId);
    await recomputeFileRetention(db, principal.workspaceId, fileId, {
      now: at, tempTtlSeconds: tempTtlFrom(env), activity: true,
    });
    await recordEvent(db, principal, {
      objectId: fileId, type: 'file.durable_refreshed', actor: `bridge:${principal.id}`,
      payload: {
        file_id: fileId, version_id: versionId, sha256: submittedSha, bytes: submittedBytes,
        bridge_label: bridgeLabel, job_id: job?.id || null, refreshed_at: at,
      },
    });
  };

  const existing = await first(db,
    'SELECT * FROM obj_file_durable WHERE workspace_id = ? AND file_id = ? AND version_id = ?',
    principal.workspaceId, fileId, versionId);
  if (existing) {
    if (existing.sha256 !== submittedSha || Number(existing.bytes) !== submittedBytes) {
      return fail('already_attested', 409, {
        file_id: fileId, version_id: versionId,
        attested_sha256: existing.sha256, attested_bytes: Number(existing.bytes),
      });
    }
    await completeJob();
    await refreshAttestation(existing);
    const refreshed = await first(db, 'SELECT * FROM obj_file_durable WHERE id = ? AND workspace_id = ?', existing.id, principal.workspaceId);
    const fresh = await rowById(db, principal.workspaceId, fileId, FILE);
    return { durable: durableView(refreshed || existing), duplicate: true, file: await fileViewFor(db, principal, fresh!) };
  }

  const durableId = newFileId('fdr');
  const inserted = await run(db,
    `INSERT INTO obj_file_durable
      (id, workspace_id, file_id, version_id, sha256, bytes, bridge_id, bridge_label,
       client_verified_at, verified_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, file_id, version_id) DO NOTHING`,
    durableId, principal.workspaceId, fileId, versionId, submittedSha, submittedBytes,
    principal.id, bridgeLabel, clientVerifiedAt, at, at);
  if (Number((inserted as any)?.meta?.changes ?? 1) === 0) {
    // Lost a concurrent attestation race: re-read and apply the same idempotency rule.
    const raced = await first(db,
      'SELECT * FROM obj_file_durable WHERE workspace_id = ? AND file_id = ? AND version_id = ?',
      principal.workspaceId, fileId, versionId);
    if (!raced || raced.sha256 !== submittedSha || Number(raced.bytes) !== submittedBytes) {
      return fail('already_attested', 409, { file_id: fileId, version_id: versionId });
    }
    await completeJob();
    await refreshAttestation(raced);
    const refreshedRaced = await first(db, 'SELECT * FROM obj_file_durable WHERE id = ? AND workspace_id = ?', raced.id, principal.workspaceId);
    const fresh = await rowById(db, principal.workspaceId, fileId, FILE);
    return { durable: durableView(refreshedRaced || raced), duplicate: true, file: await fileViewFor(db, principal, fresh!) };
  }

  const data = dataOf(row);
  const isCurrent = String(data.current_version_id || '') === versionId;
  const statements = [
    stmt(db, 'UPDATE obj_file_versions SET durable_at = ? WHERE id = ? AND file_id = ? AND workspace_id = ?',
      at, versionId, fileId, principal.workspaceId),
  ];
  if (isCurrent) {
    statements.push(stmt(db,
      'UPDATE obj_objects SET durable_at = ? WHERE id = ? AND workspace_id = ?',
      at, fileId, principal.workspaceId));
  }
  await batch(db, statements);

  // The eviction clock starts now: an attested temp file gets expires_at = now + TTL;
  // protected/legacy classes still keep expires_at NULL.
  await recomputeFileRetention(db, principal.workspaceId, fileId, {
    now: at, tempTtlSeconds: tempTtlFrom(env), activity: true,
  });
  await recordEvent(db, principal, {
    objectId: fileId, type: 'file.durable', actor: `bridge:${principal.id}`,
    payload: {
      file_id: fileId, version_id: versionId, sha256: submittedSha, bytes: submittedBytes,
      bridge_label: bridgeLabel, job_id: job?.id || null,
    },
  });
  await completeJob();

  const durableRow = await first(db,
    'SELECT * FROM obj_file_durable WHERE id = ? AND workspace_id = ?', durableId, principal.workspaceId);
  const fresh = await rowById(db, principal.workspaceId, fileId, FILE);
  return { durable: durableView(durableRow), duplicate: false, file: await fileViewFor(db, principal, fresh!) };
}

// ------------------------------------------------------------- content ---

export async function readVersionBytes(db: Db, env: any, workspaceId: string, version: Row):
  Promise<Uint8Array | null> {
  if (version.text) {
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

export async function getFileContent(db: Db, principal: Principal, env: any, id: string, opts: {
  versionId?: string | null; reason?: string;
} = {}): Promise<{ file: Row; version: Row; bytes: Uint8Array; typeInfo: ReturnType<typeof typeInfoFor> } | FilesError> {
  // An explicit version is an immutable recorded input (a Work manifest pins
  // file_id + version_id), so it stays readable even after the live file is
  // moved to the trash. Without a version only the live file is readable.
  const row = await rowById(db, principal.workspaceId, id, FILE, Boolean(opts.versionId));
  if (!row) {
    // A tombstoned file (deleted) keeps its metadata row; answer with a clean,
    // friendly 404 instead of pretending it never existed.
    const tomb = await rowById(db, principal.workspaceId, id, FILE, true);
    if (tomb && tomb.deleted_at) return fail('not_found', 404, { state: 'deleted', detail: 'file_deleted', file_id: id });
    return fail('not_found', 404);
  }
  const data = dataOf(row);
  const versionId = opts.versionId ? String(opts.versionId) : String(data.current_version_id || '');
  const version = await getVersionRow(db, principal.workspaceId, id, versionId);
  if (!version) return fail('not_found', 404);
  const reason = opts.reason || 'content';
  const durable = await isDurableVersion(db, principal.workspaceId, row, version);
  // Is the version's cloud copy actually still present? (ARCHITECTURE §8.2: a blob
  // row that is present and unflagged reads active even before the GC sweep lands
  // an expired marker — the bytes are servable right now.)
  const blobPresent = version.text ? true : await (async () => {
    if (version.legacy_asset_id) return true;
    if (!version.blob_id || version.blob_missing_at) return false;
    const blob = await first(db,
      'SELECT id FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', version.blob_id, principal.workspaceId);
    return Boolean(blob);
  })();
  const stateNow = fileStateOf(row, version, {
    blobPresent, blobMissing: Boolean(version.blob_missing_at), activeJob: null,
  });

  // On-demand retrieval (ARCHITECTURE §9.1, §9.3): a version whose cloud bytes are
  // gone but which has a durable attestation enqueues (or reuses) a rehydration
  // job and answers 202. Every byte-serving consumer goes through this function.
  const rehydrateResponse = async (): Promise<FilesError | null> => {
    const res = await ensureRehydrationJob(db, principal, env, row, version, { reason });
    if (res.skipped === 'deleted') {
      return fail('not_found', 404, { state: 'deleted', detail: 'file_deleted', file_id: id });
    }
    if (res.skipped === 'missing' || res.skipped === 'no_version'
      || res.skipped === 'not_binary' || res.skipped === 'unattested') return null;
    if (res.skipped === 'failed_cooldown') {
      return rehydrationUnavailableError(row, version, res.unavailable_reason || 'durable_copy_unavailable') as FilesError;
    }
    if (res.skipped === 'queue_cap') {
      return fail('rehydrating', 202, {
        state: 'rehydrating', file_id: id, version_id: version.id, job_id: null, retry_after_ms: 3000,
      }, { 'retry-after': '3' });
    }
    return rehydratingError(row, version, res.job) as FilesError;
  };

  if (!opts.versionId) {
    // A live file whose content is gone is retained metadata with no binary: 410
    // (not 404) so the viewer can explain that the agent can re-upload it — but
    // only for an unattested file. A durable-attested file is retrieved instead.
    if (stateNow !== 'active') {
      if (!version.text && durable) {
        const resp = await rehydrateResponse();
        if (resp) return resp;
      }
      return fail('file_expired', 410, {
        state: 'expired', file_id: id, expires_at: row.expires_at || null,
        can_reupload: true,
        file: {
          id: row.id, filename: row.title, size: Number(data.size ?? 0),
          mime: data.mime || 'application/octet-stream',
          retention_class: row.retention_class || 'legacy',
          expires_at: row.expires_at || null,
        },
      });
    }
  } else if (!version.text && durable && stateNow !== 'active') {
    // Explicit revision read: that version's own durable attestation restores it.
    const resp = await rehydrateResponse();
    if (resp) return resp;
  }

  const bytes = await readVersionBytes(db, env, principal.workspaceId, version);
  if (bytes === null) {
    if (!version.text && durable) {
      const resp = await rehydrateResponse();
      if (resp) return resp;
    }
    return fail('not_found', 404, { detail: 'content_unavailable' });
  }
  // Reading the current version is activity: extend a temp file's expiry (throttled
  // to one write/hour, ARCHITECTURE §5.3). Never touches expired/pinned versions.
  if (!opts.versionId) {
    await touchFileActivity(db, principal.workspaceId, row, {
      now: nowIso(), tempTtlSeconds: tempTtlFrom(env),
    }).catch(() => {});
  }
  // Effective type comes from the stored kind (presentation hint fixed at creation)
  // and the current mime; an old version keeps its own mime.
  const info = typeInfoFor(data.mime, row.title);
  return { file: row, version, bytes, typeInfo: info };
}

export async function listFileRevisions(db: Db, principal: Principal, id: string, opts: {
  limit?: number; offset?: number;
} = {}): Promise<{ revisions: Record<string, any>[]; limit: number; offset: number; total: number } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  const limit = Math.min(Math.max(Number(opts.limit ?? 50) || 50, 1), 100);
  const offset = Math.max(Number(opts.offset ?? 0) || 0, 0);
  const total = await first(db,
    'SELECT COUNT(*) AS n FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?', id, principal.workspaceId);
  const rows = await all(db,
    `SELECT * FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?
      ORDER BY version DESC LIMIT ? OFFSET ?`, id, principal.workspaceId, limit, offset);
  return { revisions: rows.map(versionView), limit, offset, total: Number(total?.n || 0) };
}

export async function getFileRevision(db: Db, principal: Principal, id: string, versionRef: string, opts: {
  content?: boolean;
} = {}): Promise<{ version: Record<string, any>; content?: string } | FilesError> {
  const row = await rowById(db, principal.workspaceId, id, FILE);
  if (!row) return fail('not_found', 404);
  let version: Row | null = null;
  if (/^\d+$/.test(versionRef)) {
    version = await first(db,
      'SELECT * FROM obj_file_versions WHERE file_id = ? AND version = ? AND workspace_id = ?',
      id, Number(versionRef), principal.workspaceId);
  } else {
    version = await getVersionRow(db, principal.workspaceId, id, versionRef);
  }
  if (!version) return fail('not_found', 404);
  const out: { version: Record<string, any>; content?: string } = { version: versionView(version) };
  if (opts.content && version.text) out.content = version.content ?? '';
  return out;
}

// --------------------------------------------------------------- search ---

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => '\\' + m);
}

export async function searchFiles(db: Db, principal: Principal, opts: {
  q?: string; kind?: string | null; folderId?: string | null; limit?: number; offset?: number;
}): Promise<{ results: Record<string, any>[]; total: number; limit: number; offset: number; next_offset: number | null } | FilesError> {
  const q = String(opts.q ?? '').trim();
  if (q.length < 1 || q.length > 200) return fail('bad_request', 400, { detail: 'q must be 1–200 chars' });
  const kindFilter = opts.kind && ['folder', 'file'].includes(opts.kind) ? opts.kind : null;
  const limit = Math.min(Math.max(Number(opts.limit ?? 20) || 20, 1), 100);
  const offset = Math.max(Number(opts.offset ?? 0) || 0, 0);
  const tree = await liveTree(db, principal);
  const needle = q.toLowerCase();

  let scopeFolderIds: Set<string> | null = null;
  if (opts.folderId) {
    const folder = await rowById(db, principal.workspaceId, String(opts.folderId), FOLDER);
    if (!folder) return fail('not_found', 404);
    scopeFolderIds = new Set<string>([folder.id, ...descendants(tree, folder.id).folders.map((f) => f.id)]);
  }
  const inScopeFolder = (fid: string | null) => {
    if (!scopeFolderIds) return true;
    return fid != null && scopeFolderIds.has(fid);
  };

  // Current text content for content-hit matching.
  const textRows = await all(db,
    `SELECT o.id AS file_id, v.content AS content
       FROM obj_objects o
       JOIN obj_file_versions v ON v.id = json_extract(o.data_json,'$.current_version_id')
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL AND v.text = 1`,
    principal.workspaceId, FILE);
  const contentByFile = new Map<string, string>();
  for (const r of textRows) contentByFile.set(r.file_id, String(r.content || '').toLowerCase());
  const searchVersions = await all(db,
    `SELECT v.id, v.file_id, v.version, v.blob_missing_at, v.durable_at, v.text
       FROM obj_file_versions v
       JOIN obj_objects o ON o.id = v.file_id AND o.workspace_id = v.workspace_id
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        AND v.id = json_extract(o.data_json,'$.current_version_id')`,
    principal.workspaceId, FILE);
  const searchVersionByFile = new Map<string, Row>((searchVersions as Row[]).map((v) => [String(v.file_id), v]));
  const searchActiveJobs = await activeRehydrateJobsByVersion(db, principal.workspaceId);

  const scored: { score: number[]; at: string; item: Record<string, any> }[] = [];
  if (kindFilter !== 'file') {
    for (const folder of tree.folders) {
      if (!inScopeFolder(parentOfFolder(folder))) continue;
      const name = folder.title.toLowerCase();
      const idx = name.indexOf(needle);
      if (idx < 0) continue;
      scored.push({
        score: [0, idx === 0 ? 0 : 1],
        at: folder.updated_at,
        item: { kind: 'folder', id: folder.id, name: folder.title, path: folderPath(tree, folder.id), updated_at: folder.updated_at },
      });
    }
  }
  if (kindFilter !== 'folder') {
    for (const file of tree.files) {
      if (!inScopeFolder(folderOfFile(file))) continue;
      const data = dataOf(file);
      const name = file.title.toLowerCase();
      const idx = name.indexOf(needle);
      let matchRank = -1;
      if (idx === 0) matchRank = 0;
      else if (idx > 0) matchRank = 1;
      else if (contentByFile.get(file.id)?.includes(needle)) matchRank = 2;
      if (matchRank < 0) continue;
      scored.push({
        score: [1, matchRank],
        at: file.updated_at,
        item: {
          kind: 'file', id: file.id, name: file.title, path: filePath(tree, file),
          mime: data.mime || 'application/octet-stream', size: Number(data.size ?? 0),
          file_kind: data.kind || 'binary', updated_at: file.updated_at,
          state: fileStateOf(file, searchVersionByFile.get(String(file.id)) || null, {
            blobMissing: Boolean(searchVersionByFile.get(String(file.id))?.blob_missing_at),
            activeJob: (() => {
              const v = searchVersionByFile.get(String(file.id));
              return v ? searchActiveJobs.get(String(v.id)) || null : null;
            })(),
          }),
        },
      });
    }
  }
  scored.sort((a, b) => {
    if (a.score[0] !== b.score[0]) return a.score[0] - b.score[0];
    if (a.score[1] !== b.score[1]) return a.score[1] - b.score[1];
    if (a.at !== b.at) return a.at < b.at ? 1 : -1;
    return a.item.name.localeCompare(b.item.name);
  });
  const total = scored.length;
  const page = scored.slice(offset, offset + limit).map((s) => s.item);
  const next = offset + limit < total ? offset + limit : null;
  return { results: page, total, limit, offset, next_offset: next };
}

// -------------------------------------------------------------- resolve ---

async function resolvedFolder(db: Db, principal: Principal, row: Row) {
  const tree = await liveTree(db, principal);
  return { kind: 'folder' as const, id: row.id, folder: folderView(row, tree), path: folderPath(tree, row.id) };
}

async function resolvedFile(db: Db, principal: Principal, row: Row) {
  const tree = await liveTree(db, principal);
  const version = await first(db,
    'SELECT * FROM obj_file_versions WHERE id = ? AND workspace_id = ?',
    dataOf(row).current_version_id || '', principal.workspaceId);
  const activeJob = version ? await activeRehydrateJob(db, principal.workspaceId, String(version.id)) : null;
  return {
    kind: 'file' as const, id: row.id,
    file: fileView(row, tree, version ? Number(version.version) : null,
      { blobMissing: Boolean(version?.blob_missing_at), version: version || null, activeJob }),
    path: filePath(tree, row),
  };
}

export async function resolveRef(db: Db, principal: Principal, opts: {
  ref?: string; kind?: string | null;
}): Promise<Record<string, any> | FilesError> {
  const ref = String(opts.ref ?? '').trim();
  if (!ref || ref.length > 500) return fail('bad_request', 400);
  const kindFilter = ['folder', 'file'].includes(String(opts.kind || '')) ? String(opts.kind) : null;

  // 1. exact id
  if (/^(fld|file)_[0-9a-f]{16}$/.test(ref) || /^(fld|file)_/.test(ref)) {
    if (ref.startsWith('fld_')) {
      if (kindFilter === 'file') return fail('not_found', 404);
      const row = await rowById(db, principal.workspaceId, ref, FOLDER);
      if (!row) return fail('not_found', 404);
      return resolvedFolder(db, principal, row);
    }
    if (ref.startsWith('file_')) {
      if (kindFilter === 'folder') return fail('not_found', 404);
      const row = await rowById(db, principal.workspaceId, ref, FILE);
      if (!row) return fail('not_found', 404);
      return resolvedFile(db, principal, row);
    }
  }

  // 2. absolute path walk (any ref containing a slash)
  if (ref.includes('/')) {
    const normalized = ref.startsWith('/') ? ref : '/' + ref;
    const parsed = parseRefPath(normalized);
    if (!parsed.ok) return fail('invalid_path', 400);
    const tree = await liveTree(db, principal);
    let container: string | null = null;
    for (let i = 0; i < parsed.segments.length; i++) {
      const seg = parsed.segments[i].toLowerCase();
      const last = i === parsed.segments.length - 1;
      const folders = tree.folders.filter((f) => parentOfFolder(f) === container && f.title.toLowerCase() === seg);
      const files = tree.files.filter((f) => folderOfFile(f) === container && f.title.toLowerCase() === seg);
      if (!last) {
        if (folders.length !== 1) return fail('not_found', 404);
        container = folders[0].id;
        continue;
      }
      const candidates: { kind: 'folder' | 'file'; row: Row }[] = [
        ...folders.map((row) => ({ kind: 'folder' as const, row })),
        ...files.map((row) => ({ kind: 'file' as const, row })),
      ].filter((c) => !kindFilter || c.kind === kindFilter);
      if (candidates.length === 0) return fail('not_found', 404);
      if (candidates.length > 1) {
        return fail('ambiguous', 409, {
          candidates: candidates.map((c) => ({
            id: c.row.id, kind: c.kind,
            path: c.kind === 'folder' ? folderPath(tree, c.row.id) : filePath(tree, c.row),
          })),
        });
      }
      return candidates[0].kind === 'folder'
        ? resolvedFolder(db, principal, candidates[0].row)
        : resolvedFile(db, principal, candidates[0].row);
    }
  }

  // 3. bare name: root first, then workspace-wide; more than one match is ambiguous.
  const name = ref.toLowerCase();
  const tree = await liveTree(db, principal);
  const collect = (rootOnly: boolean) => {
    const out: { kind: 'folder' | 'file'; row: Row; path: string }[] = [];
    if (kindFilter !== 'file') {
      for (const f of tree.folders) {
        if (rootOnly && parentOfFolder(f) !== null) continue;
        if (f.title.toLowerCase() === name) out.push({ kind: 'folder', row: f, path: folderPath(tree, f.id) });
      }
    }
    if (kindFilter !== 'folder') {
      for (const f of tree.files) {
        if (rootOnly && folderOfFile(f) !== null) continue;
        if (f.title.toLowerCase() === name) out.push({ kind: 'file', row: f, path: filePath(tree, f) });
      }
    }
    return out;
  };
  for (const rootOnly of [true, false]) {
    const matches = collect(rootOnly);
    if (matches.length === 1) {
      const m = matches[0];
      return m.kind === 'folder' ? resolvedFolder(db, principal, m.row) : resolvedFile(db, principal, m.row);
    }
    if (matches.length > 1) {
      return fail('ambiguous', 409, {
        candidates: matches.map((m) => ({ id: m.row.id, kind: m.kind, path: m.path })),
      });
    }
  }
  return fail('not_found', 404);
}

// --------------------------------------------------------------- recent ---

export async function recentFiles(db: Db, principal: Principal, opts: { limit?: number } = {}):
  Promise<{ files: Record<string, any>[] }> {
  const limit = Math.min(Math.max(Number(opts.limit ?? 20) || 20, 1), 100);
  const tree = await liveTree(db, principal);
  const versionRows = await all(db,
    `SELECT v.* FROM obj_file_versions v
      JOIN obj_objects o ON o.id = v.file_id
     WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL`,
    principal.workspaceId, FILE);
  const versionMap = new Map<string, Row>(versionRows.map((v: any) => [String(v.id), v]));
  const activeJobs = await activeRehydrateJobsByVersion(db, principal.workspaceId);
  const files = [...tree.files]
    .sort((a: Row, b: Row) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
    .slice(0, limit)
    .map((f) => {
      const v = versionMap.get(String(dataOf(f).current_version_id || '')) || null;
      return fileView(f, tree, v ? Number(v.version) : null, {
        blobMissing: Boolean(v?.blob_missing_at), version: v,
        activeJob: v ? activeJobs.get(String(v.id)) || null : null,
      });
    });
  return { files };
}

// ------------------------------------------------------------------ zip ---

export type ZipEntry = {
  name: string;
  directory?: boolean;
  bytes?: Uint8Array;
  compressible?: boolean;
};

export async function zipEntries(db: Db, principal: Principal, env: any, folderId: string):
  Promise<{ entries: ZipEntry[]; filename: string } | FilesError> {
  const root = await rowById(db, principal.workspaceId, folderId, FOLDER);
  if (!root) return fail('not_found', 404);
  const tree = await liveTree(db, principal);

  // Count first, stream second: refuse over the caps before any bytes are produced.
  const allFolders: { row: Row; rel: string }[] = [{ row: root, rel: '' }];
  const allFiles: { row: Row; rel: string }[] = [];
  const walk = (folderId: string, rel: string) => {
    for (const f of tree.files.filter((x) => folderOfFile(x) === folderId)) {
      allFiles.push({ row: f, rel: rel ? `${rel}/${f.title}` : f.title });
    }
    for (const f of tree.folders.filter((x) => parentOfFolder(x) === folderId)) {
      const sub = rel ? `${rel}/${f.title}` : f.title;
      allFolders.push({ row: f, rel: sub });
      walk(f.id, sub);
    }
  };
  walk(root.id, '');
  if (allFolders.length + allFiles.length > FILES_ZIP_MAX_ENTRIES) {
    return fail('zip_too_large', 413, { max_entries: FILES_ZIP_MAX_ENTRIES });
  }
  let total = 0;
  const entries: ZipEntry[] = [];
  for (const f of allFolders.slice(1)) {
    entries.push({ name: `${f.rel}/`, directory: true });
  }
  // On-demand retrieval (ARCHITECTURE §9.4): if any entry's bytes are gone but its
  // version is durably attested, enqueue rehydration for every such entry and
  // answer 202 with the list; once all are active the normal streaming zip runs.
  const needing: { file_id: string; state: string }[] = [];
  for (const { row } of allFiles) {
    const data = dataOf(row);
    const version = await getVersionRow(db, principal.workspaceId, row.id, String(data.current_version_id || ''));
    if (!version || Number(version.text) === 1 || version.text === true) continue;
    const markerExpired = data.retention_state === 'expired' || row.status === 'expired';
    let blobPresent = false;
    if (version.blob_id && !version.blob_missing_at) {
      const blob = await first(db,
        'SELECT id FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', version.blob_id, principal.workspaceId);
      blobPresent = Boolean(blob);
    }
    const gone = !blobPresent || markerExpired;
    if (!gone) continue;
    if (!(await isDurableVersion(db, principal.workspaceId, row, version))) continue;
    const res = await ensureRehydrationJob(db, principal, env, row, version, { reason: 'zip' });
    needing.push({
      file_id: row.id,
      state: res.skipped === 'failed_cooldown' ? 'evicted' : 'rehydrating',
    });
  }
  if (needing.length) {
    return fail('rehydrating', 202, {
      state: 'rehydrating', files: needing, retry_after_ms: 1500,
    }, { 'retry-after': '2' });
  }
  for (const { row, rel } of allFiles) {
    const data = dataOf(row);
    const version = await getVersionRow(db, principal.workspaceId, row.id, String(data.current_version_id || ''));
    if (!version) continue;
    const bytes = await readVersionBytes(db, env, principal.workspaceId, version);
    if (bytes === null) return fail('not_found', 404, { detail: 'content_unavailable', file_id: row.id });
    total += bytes.length;
    if (total > FILES_ZIP_MAX_BYTES) {
      return fail('zip_too_large', 413, { max_bytes: FILES_ZIP_MAX_BYTES });
    }
    const info = typeInfoFor(data.mime, row.title);
    entries.push({ name: rel, bytes, compressible: info.text });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, filename: `${sanitizeFilename(root.title).ok ? sanitizeFilename(root.title).name : 'folder'}.zip` };
}

// ------------------------------------------------------ work-file helper ---

/** Files in a folder subtree (used by card 08's folder snapshot input). */
export async function folderManifest(db: Db, principal: Principal, folderId: string):
  Promise<{ folder_id: string; path: string; files: Record<string, any>[] } | FilesError> {
  const tree = await folderTree(db, principal, folderId);
  if (isFilesError(tree)) return tree;
  return { folder_id: folderId, path: tree.folder.path, files: tree.files };
}
