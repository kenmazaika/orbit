// Artifact ↔ Files integration (ARCHITECTURE.md §1.6, §1.9, §4.5).
//
// - ensureArtifactFolder: the canonical `Artifacts/<title>` folder is created
//   lazily, the first time an artifact receives an attachment. The association
//   is the folder's data_json.artifact_id (an id) — never the title — so a
//   rename of the artifact can never break the link.
// - obj_artifact_files rows are the relationship; the file (orbit.file) owns
//   identity, versions and bytes. One file can be attached to many artifacts
//   with zero copies. Removing a relationship never deletes the file.
// - artifactAttachments() is the single projection `artifactState`,
//   `/artifacts/:id/files` and the agent payload all read, so the legacy
//   `images` list and the unified `files` list can never disagree.

import { first, all, run, batch, stmt, type Db } from './repo.ts';
import { KINDS, ARTIFACT_FILE_ROLES, nowIso, json } from './types.ts';
import { recordEvent, assetBytes, resolveArtifact, type Principal } from './service.ts';
import {
  newFileId, fail, isFilesError, liveTree, folderView, createBinaryFile, type FilesError,
} from './files.ts';
import { recomputeFileRetention, tempTtlFrom } from './files-retention.ts';
import { typeInfoFor, sanitizeFilename, sanitizeFolderName } from './file-types.ts';

const FOLDER = KINDS.folder;
const FILE = KINDS.file;
const ARTIFACT = KINDS.artifact;
const ARTIFACTS_ROOT_TITLE = 'Artifacts';
const MAX_ATTACH_BATCH = 50;

type Row = Record<string, any>;
const dataOf = (row: Row | null | undefined): Record<string, any> => json(row?.data_json, {});

// ----------------------------------------------------------- folder lookup ---

export async function artifactFolderRow(db: Db, workspaceId: string, artifactId: string): Promise<Row | null> {
  return (await first(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND json_extract(data_json, '$.artifact_id') = ?
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    workspaceId, FOLDER, artifactId)) || null;
}

async function liveSiblingNamed(db: Db, workspaceId: string, parentId: string | null, name: string): Promise<Row | null> {
  return (await first(db,
    `SELECT id FROM obj_objects
      WHERE workspace_id = ? AND deleted_at IS NULL AND kind IN (?, ?)
        AND lower(title) = lower(?)
        AND (
          (kind = ? AND COALESCE(json_extract(data_json,'$.parent_id'), '') = ?)
          OR (kind = ? AND COALESCE(json_extract(data_json,'$.folder_id'), '') = ?)
        )
      LIMIT 1`,
    workspaceId, FOLDER, FILE, name, FOLDER, parentId || '', FILE, parentId || '')) || null;
}

async function nextSiblingPosition(db: Db, workspaceId: string, parentId: string | null): Promise<number> {
  const row = await first(db,
    `SELECT MAX(COALESCE(CAST(json_extract(data_json,'$.position') AS INTEGER), 0)) AS max_pos
       FROM obj_objects
      WHERE workspace_id = ? AND deleted_at IS NULL AND kind IN (?, ?)
        AND (
          (kind = ? AND COALESCE(json_extract(data_json,'$.parent_id'), '') = ?)
          OR (kind = ? AND COALESCE(json_extract(data_json,'$.folder_id'), '') = ?)
        )`,
    workspaceId, FOLDER, FILE, FOLDER, parentId || '', FILE, parentId || '');
  return row && row.max_pos != null ? Number(row.max_pos) + 1 : 0;
}

/** `name`, then `name (2)`, `name (3)`… until it is free among live siblings. */
async function uniqueSiblingName(db: Db, workspaceId: string, parentId: string | null, wanted: string): Promise<string> {
  const base = wanted.slice(0, 110);
  if (!(await liveSiblingNamed(db, workspaceId, parentId, base))) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base} (${n})`.slice(0, 120);
    if (!(await liveSiblingNamed(db, workspaceId, parentId, candidate))) return candidate;
  }
  return `${base} (${Date.now()})`.slice(0, 120);
}

async function insertFolderRow(db: Db, principal: Principal, input: {
  title: string; parentId: string | null; position: number; artifactId?: string | null; system?: string | null;
}): Promise<string> {
  const id = newFileId('fld');
  const at = nowIso();
  const data: Record<string, any> = { parent_id: input.parentId, position: input.position };
  if (input.artifactId) data.artifact_id = input.artifactId;
  if (input.system) data.system = input.system;
  await run(db,
    `INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
     VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, ?, NULL)`,
    id, principal.workspaceId, FOLDER, input.title, JSON.stringify(data), at, at, principal.id);
  await recordEvent(db, principal, {
    objectId: id, type: 'folder.created',
    payload: { id, parent_id: input.parentId, name: input.title, ...(input.artifactId ? { artifact_id: input.artifactId } : {}) },
  });
  return id;
}

/**
 * Idempotent get-or-create of the artifact's canonical folder under `Artifacts/`.
 * Called on the first attachment (upload / attach / back-fill) — never on
 * artifact creation, so no empty folders exist.
 */
export async function ensureArtifactFolder(db: Db, principal: Principal, artifactId: string):
  Promise<{ folder: Record<string, any>; created: boolean } | FilesError> {
  const artifact = await first(db,
    'SELECT id, title, data_json FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
    artifactId, principal.workspaceId, ARTIFACT);
  if (!artifact) return fail('unknown_article', 404);

  const existing = await artifactFolderRow(db, principal.workspaceId, artifactId);
  if (existing) {
    const tree = await liveTree(db, principal);
    return { folder: folderView(existing, tree), created: false };
  }

  // One well-known root folder `Artifacts` per workspace: adopt an existing
  // top-level folder of that name rather than ever creating a second one.
  let root = await first(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND COALESCE(json_extract(data_json,'$.parent_id'), '') = ''
        AND lower(title) = lower(?)
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    principal.workspaceId, FOLDER, ARTIFACTS_ROOT_TITLE);
  if (!root) {
    const rootId = await insertFolderRow(db, principal, {
      title: ARTIFACTS_ROOT_TITLE, parentId: null, position: 0, system: 'artifacts_root',
    });
    root = await first(db, 'SELECT * FROM obj_objects WHERE id = ?', rootId);
  } else if (dataOf(root).system !== 'artifacts_root') {
    // Adopted: mark it as the artifacts root so the Files index can present it
    // consistently. The row keeps its id, title and children.
    const data = { ...dataOf(root), system: 'artifacts_root' };
    await run(db, 'UPDATE obj_objects SET data_json = ? WHERE id = ? AND workspace_id = ?',
      JSON.stringify(data), root.id, principal.workspaceId);
  }

  const clean = sanitizeFolderName(artifact.title);
  const wanted = clean.ok ? clean.name : 'Artifact';
  const title = await uniqueSiblingName(db, principal.workspaceId, root.id, wanted);
  const position = await nextSiblingPosition(db, principal.workspaceId, root.id);
  const folderId = await insertFolderRow(db, principal, {
    title, parentId: root.id, position, artifactId,
  });
  const row = await first(db, 'SELECT * FROM obj_objects WHERE id = ?', folderId);
  const tree = await liveTree(db, principal);
  return { folder: folderView(row!, tree), created: true };
}

// -------------------------------------------------------- attachment rows ---

/** Relationship rows for one artifact, with the request that carried each one. */
export async function listAttachmentRows(db: Db, workspaceId: string, artifactId: string): Promise<Row[]> {
  return all(db,
    `SELECT l.*,
            (SELECT r.from_object_id FROM obj_relationships r
              WHERE r.workspace_id = l.workspace_id AND r.to_object_id = l.id
                AND r.relation = 'attached_in_request'
              ORDER BY r.created_at DESC LIMIT 1) AS request_id
       FROM obj_artifact_files l
      WHERE l.workspace_id = ? AND l.artifact_id = ?
      ORDER BY l.position ASC, l.created_at ASC, l.id ASC`,
    workspaceId, artifactId);
}

async function attachmentsFor(db: Db, workspaceId: string, artifactId: string) {
  const links = await listAttachmentRows(db, workspaceId, artifactId);
  const assets = await all(db,
    `SELECT id, object_id, request_id, filename, mime, size, include_flag, instruction, created_at,
            role, resolved_role, asset_state, revision_id, provider, reference_asset_id
       FROM obj_assets WHERE workspace_id = ? AND object_id = ?
      ORDER BY created_at ASC, id ASC`, workspaceId, artifactId);
  return { links, assets };
}

function imageLikeAttachment(a: Record<string, any>, kind: string): boolean {
  return kind === 'image' || String(a.mime || '').startsWith('image/');
}

function attachmentView(link: Row, file: Row | null, asset: Row | null): Record<string, any> {
  const fdata = dataOf(file);
  const legacy = link.legacy_asset_id || null;
  const deleted = file ? Boolean(file.deleted_at) : false;
  const filename = file ? file.title : (asset?.filename || 'file');
  const mime = file ? (fdata.mime || 'application/octet-stream') : (asset?.mime || 'application/octet-stream');
  const kind = file ? (fdata.kind || typeInfoFor(mime, filename).kind) : typeInfoFor(mime, filename).kind;
  const size = file ? Number(fdata.size ?? 0) : Number(asset?.size ?? 0);
  return {
    id: link.id,
    artifact_id: link.artifact_id,
    file_id: link.file_id || null,
    filename,
    mime,
    file_kind: kind,
    size,
    role: link.role || 'reference',
    include_flag: Number(link.include_flag ?? 0),
    position: Number(link.position ?? 0),
    revision_id: link.revision_id || null,
    state: link.state || null,
    resolved_role: link.resolved_role || null,
    instruction: link.instruction || null,
    legacy_asset_id: legacy,
    url: file && !deleted
      ? `/api/v1/files/${encodeURIComponent(file.id)}/content`
      : (legacy ? `/api/v1/images/${encodeURIComponent(legacy)}` : null),
    file_deleted: deleted,
    content_hash: file ? (fdata.content_hash || null) : null,
    current_version_id: file ? (fdata.current_version_id || null) : null,
    request_id: link.request_id || null,
    created_at: link.created_at || null,
    legacy: Boolean(legacy),
    backfilled: true,
  };
}

/** Un-backfilled obj_assets rows, projected as attachments so pre-migration
 *  artifacts keep rendering (and keep working) until (or without) a back-fill. */
function legacyAttachmentView(asset: Row, index: number): Record<string, any> {
  const mime = asset.mime || 'application/octet-stream';
  const kind = typeInfoFor(mime, asset.filename || 'image').kind;
  const isCover = asset.role === 'masthead';
  return {
    id: asset.id,
    artifact_id: asset.object_id,
    file_id: null,
    filename: asset.filename,
    mime,
    file_kind: kind,
    size: Number(asset.size ?? 0),
    role: isCover ? 'cover' : (asset.include_flag ? 'include' : 'reference'),
    include_flag: Number(asset.include_flag ?? 0),
    position: 1000 + index,
    revision_id: asset.revision_id || null,
    state: isCover ? (asset.asset_state || 'active') : null,
    resolved_role: asset.resolved_role || null,
    instruction: asset.instruction || null,
    legacy_asset_id: asset.id,
    url: `/api/v1/images/${encodeURIComponent(asset.id)}`,
    file_deleted: false,
    content_hash: null,
    current_version_id: null,
    request_id: asset.request_id || null,
    created_at: asset.created_at || null,
    legacy: true,
    backfilled: false,
    legacy_role: asset.role || 'auto',
  };
}

/** The legacy `images` entry shape (assetView) derived from the unified list. */
function imageEntry(a: Record<string, any>, asset: Row | null): Record<string, any> {
  const legacy = Boolean(a.legacy_asset_id);
  const isCover = a.role === 'cover';
  const legacyRole = a.legacy_role || asset?.role || null;
  return {
    id: legacy ? a.legacy_asset_id : (a.file_id || a.id),
    attachment_id: a.id,
    file_id: a.file_id || null,
    filename: a.filename,
    mime: a.mime,
    size: a.size,
    role: isCover ? 'masthead' : (legacy ? (legacyRole || 'auto') : (a.role || 'auto')),
    resolved_role: a.resolved_role || null,
    state: isCover ? (a.state || 'active') : (legacy ? (asset?.asset_state || 'inline') : 'inline'),
    provider: asset?.provider || null,
    reference_asset_id: asset?.reference_asset_id || null,
    revision_id: a.revision_id || null,
    include_flag: a.include_flag,
    instruction: a.instruction || null,
    request_id: a.request_id || null,
    created_at: a.created_at,
    url: a.url,
    legacy,
    legacy_asset_id: a.legacy_asset_id || null,
  };
}

export type ArtifactAttachments = {
  files_folder_id: string | null;
  folder: Record<string, any> | null;
  attachments: Record<string, any>[];
  files: Record<string, any>[];
  images: Record<string, any>[];
  masthead: Record<string, any> | null;
  mastheadCandidates: Record<string, any>[];
  legacy_assets: Record<string, any>[];
};

/**
 * Full projection for one artifact. `files` is the unified list without covers
 * (matches how `images` always excluded mastheads); `images` is the legacy
 * image-only subset with the same field names as before; cover rows live in
 * `masthead` / `mastheadCandidates`.
 */
export async function artifactAttachments(db: Db, principal: Principal, artifactId: string): Promise<ArtifactAttachments> {
  const ws = principal.workspaceId;
  const { links, assets } = await attachmentsFor(db, ws, artifactId);

  const fileIds = [...new Set(links.map((l) => l.file_id).filter(Boolean))];
  const fileRows = new Map<string, Row>();
  for (const id of fileIds) {
    const row = await first(db, 'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?', id, ws, FILE);
    if (row) fileRows.set(id, row);
  }
  const assetById = new Map<string, Row>();
  for (const a of assets) assetById.set(a.id, a);

  const linkedLegacy = new Set(links.map((l) => l.legacy_asset_id).filter(Boolean));
  // An asset that was back-filled has a durable version row keyed by its
  // legacy_asset_id. If its link was later detached it must NOT reappear as a
  // synthetic legacy attachment — the detach is a real removal from the artifact.
  const backfilledRows = await all(db,
    'SELECT DISTINCT legacy_asset_id FROM obj_file_versions WHERE workspace_id = ? AND legacy_asset_id IS NOT NULL', ws);
  const backfilledLegacy = new Set(backfilledRows.map((r: any) => r.legacy_asset_id));
  const attachments: Record<string, any>[] = [];
  for (const link of links) {
    const file = link.file_id ? (fileRows.get(link.file_id) || null) : null;
    const asset = link.legacy_asset_id ? (assetById.get(link.legacy_asset_id) || null) : null;
    attachments.push(attachmentView(link, file, asset));
  }
  const unbackfilled = assets.filter((a: any) => !linkedLegacy.has(a.id) && !backfilledLegacy.has(a.id));
  unbackfilled.forEach((asset: any, i: number) => attachments.push(legacyAttachmentView(asset, i)));

  const images = attachments
    .filter((a: any) => a.role !== 'cover' && imageLikeAttachment(a, a.file_kind))
    .map((a: any) => imageEntry(a, a.legacy_asset_id ? assetById.get(a.legacy_asset_id) || null : null));

  const covers = attachments.filter((a: any) => a.role === 'cover');
  const coverEntries = covers.map((a: any) => {
    const entry = imageEntry(a, a.legacy_asset_id ? assetById.get(a.legacy_asset_id) || null : null);
    return {
      ...entry,
      role: 'masthead' as const,
      state: a.state || 'active',
      url: a.url,
    };
  });
  const masthead = coverEntries.find((c) => c.state === 'active') || null;

  const folderRow = await artifactFolderRow(db, ws, artifactId);
  let folder: Record<string, any> | null = null;
  if (folderRow) {
    const tree = await liveTree(db, principal);
    const live = tree.folderById.get(folderRow.id);
    folder = live ? folderView(live, tree) : null;
  }

  const legacyAssets = assets.map((a) => ({
    id: a.id, filename: a.filename, mime: a.mime, role: a.role || 'auto',
    include_flag: a.include_flag, asset_state: a.asset_state || null,
    url: `/api/v1/images/${encodeURIComponent(a.id)}`,
    backfilled: linkedLegacy.has(a.id),
  }));

  return {
    files_folder_id: folderRow ? folderRow.id : null,
    folder,
    attachments,
    files: attachments.filter((a) => a.role !== 'cover'),
    images,
    masthead,
    mastheadCandidates: coverEntries,
    legacy_assets: legacyAssets,
  };
}

// ----------------------------------------------------------- attach / patch ---

async function kindOfFile(db: Db, workspaceId: string, link: Row): Promise<{ kind: string; mime: string; file: Row | null }> {
  const file = link.file_id
    ? await first(db, 'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?', link.file_id, workspaceId, FILE)
    : null;
  if (file) {
    const d = dataOf(file);
    const mime = d.mime || 'application/octet-stream';
    return { kind: d.kind || typeInfoFor(mime, file.title).kind, mime, file };
  }
  if (link.legacy_asset_id) {
    const asset = await first(db, 'SELECT filename, mime FROM obj_assets WHERE id = ? AND workspace_id = ?', link.legacy_asset_id, workspaceId);
    if (asset) return { kind: typeInfoFor(asset.mime, asset.filename).kind, mime: asset.mime, file: null };
  }
  return { kind: 'binary', mime: 'application/octet-stream', file: null };
}

export async function attachFiles(db: Db, principal: Principal, artifactId: string, input: {
  fileIds?: unknown; role?: unknown; revisionId?: unknown; instruction?: unknown; state?: unknown;
}, env: any = null): Promise<Record<string, any> | FilesError> {
  const ws = principal.workspaceId;
  const artifact = await resolveArtifact(db, principal, artifactId);
  if (!artifact) return fail('unknown_article', 404);
  const ids = (Array.isArray(input.fileIds) ? input.fileIds : [])
    .filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 128)
    .slice(0, MAX_ATTACH_BATCH);
  if (!ids.length) return fail('bad_request', 400, { detail: 'file_ids required' });
  const requestedRole = input.role === undefined || input.role === null || input.role === '' ? null : String(input.role);
  if (requestedRole && !(ARTIFACT_FILE_ROLES as readonly string[]).includes(requestedRole)) {
    return fail('bad_request', 400, { allowed: [...ARTIFACT_FILE_ROLES] });
  }

  let created = 0;
  const attachmentIds: string[] = [];
  let folderId: string | null = null;

  for (const fileId of ids) {
    const file = await first(db,
      'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
      fileId, ws, FILE);
    if (!file) return fail('not_found', 404, { file_id: fileId });
    const fdata = dataOf(file);
    const mime = fdata.mime || 'application/octet-stream';
    const kind = fdata.kind || typeInfoFor(mime, file.title).kind;

    const existing = await first(db,
      'SELECT * FROM obj_artifact_files WHERE workspace_id = ? AND artifact_id = ? AND file_id = ?',
      ws, artifact.id, fileId);
    if (existing) {
      attachmentIds.push(existing.id);
      continue;
    }

    const role = requestedRole || (kind === 'image' ? 'include' : 'reference');
    if ((role === 'include' || role === 'cover') && kind !== 'image') {
      return fail('role_not_allowed', 422, { allowed: ['reference'], file_id: fileId });
    }

    const folder = await ensureArtifactFolder(db, principal, artifact.id);
    if (isFilesError(folder)) return folder;
    folderId = folder.folder.id;

    const maxRow = await first(db,
      'SELECT MAX(position) AS m FROM obj_artifact_files WHERE workspace_id = ? AND artifact_id = ?', ws, artifact.id);
    const position = maxRow && maxRow.m != null ? Number(maxRow.m) + 1 : 0;
    let state: string | null = null;
    if (role === 'cover') {
      const active = await first(db,
        `SELECT id FROM obj_artifact_files WHERE workspace_id = ? AND artifact_id = ? AND role = 'cover' AND state = 'active' LIMIT 1`,
        ws, artifact.id);
      state = active ? 'candidate' : 'active';
      if (input.state === 'candidate') state = 'candidate';
    }
    const id = newFileId('afl');
    const at = nowIso();
    await run(db,
      `INSERT INTO obj_artifact_files
        (id, workspace_id, artifact_id, file_id, role, include_flag, position, revision_id, state,
         resolved_role, placement_json, instruction, legacy_asset_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
      id, ws, artifact.id, fileId, role, role === 'include' ? 1 : 0, position,
      input.revisionId ? String(input.revisionId) : null, state,
      input.instruction ? String(input.instruction).slice(0, 500) : null, principal.id, at);
    await recordEvent(db, principal, {
      objectId: artifact.id, type: 'artifact.file_attached',
      payload: { attachment_id: id, file_id: fileId, role },
    });
    attachmentIds.push(id);
    created += 1;
    // Attachment protects the file from expiry: retention_class='artifact', expires_at NULL.
    await recomputeFileRetention(db, ws, fileId, { tempTtlSeconds: tempTtlFrom(env), activity: true });
  }

  const projection = await artifactAttachments(db, principal, artifact.id);
  const byId = new Map(projection.attachments.map((a) => [a.id, a]));
  const ordered = attachmentIds.map((id) => byId.get(id)).filter(Boolean);
  return {
    attachments: ordered,
    created,
    folder_id: projection.files_folder_id || folderId,
  };
}

async function findLink(db: Db, ws: string, artifactId: string, fileRef: string): Promise<Row | null> {
  return (await first(db,
    `SELECT * FROM obj_artifact_files
      WHERE workspace_id = ? AND artifact_id = ?
        AND (file_id = ? OR id = ? OR legacy_asset_id = ?)
      LIMIT 1`, ws, artifactId, fileRef, fileRef, fileRef)) || null;
}

export async function patchAttachment(db: Db, principal: Principal, artifactId: string, fileRef: string, patch: {
  role?: unknown; include?: unknown; position?: unknown; revisionId?: unknown; state?: unknown;
}): Promise<Record<string, any> | FilesError> {
  const ws = principal.workspaceId;
  const artifact = await resolveArtifact(db, principal, artifactId);
  if (!artifact) return fail('unknown_article', 404);
  const link = await findLink(db, ws, artifact.id, fileRef);
  if (!link) return fail('not_found', 404);
  const { kind } = await kindOfFile(db, ws, link);
  const isImage = kind === 'image';

  let role = String(link.role || 'reference');
  let includeFlag = Number(link.include_flag ?? 0);
  let position = Number(link.position ?? 0);
  let state: string | null = link.state || null;
  let revisionId: string | null = link.revision_id || null;

  const roleNotAllowed = () => fail('role_not_allowed', 422, { allowed: isImage ? [...ARTIFACT_FILE_ROLES] : ['reference'] });

  if (patch.role !== undefined) {
    const next = String(patch.role);
    if (!(ARTIFACT_FILE_ROLES as readonly string[]).includes(next)) return fail('bad_request', 400, { allowed: [...ARTIFACT_FILE_ROLES] });
    if ((next === 'include' || next === 'cover') && !isImage) return roleNotAllowed();
    role = next;
    includeFlag = next === 'include' ? 1 : 0;
    if (next === 'cover') {
      state = state || 'candidate';
    } else if (state) {
      state = null;
    }
  }
  if (patch.include !== undefined) {
    const include = patch.include === true || patch.include === 1 || patch.include === 'true';
    if (include) {
      if (!isImage || role === 'cover') return roleNotAllowed();
      role = 'include';
      includeFlag = 1;
    } else {
      includeFlag = 0;
      if (role === 'include') role = 'reference';
    }
  }
  if (patch.position !== undefined) {
    const pos = Number(patch.position);
    if (!Number.isFinite(pos) || pos < 0) return fail('bad_request', 400);
    position = Math.floor(pos);
  }
  if (patch.revisionId !== undefined) {
    revisionId = patch.revisionId === null || patch.revisionId === '' ? null : String(patch.revisionId);
  }
  if (patch.state !== undefined) {
    if (role !== 'cover') return fail('bad_request', 400, { detail: 'state applies to cover attachments only' });
    const nextState = patch.state === null ? null : String(patch.state);
    if (nextState !== null && !['active', 'candidate', 'historical'].includes(nextState)) {
      return fail('bad_request', 400, { allowed: ['active', 'candidate', 'historical'] });
    }
    state = nextState;
    if (state === 'active') {
      await run(db,
        `UPDATE obj_artifact_files SET state = 'historical'
          WHERE workspace_id = ? AND artifact_id = ? AND role = 'cover' AND state = 'active' AND id != ?`,
        ws, artifact.id, link.id);
    }
  }

  await run(db,
    `UPDATE obj_artifact_files
        SET role = ?, include_flag = ?, position = ?, state = ?, revision_id = ?
      WHERE id = ? AND workspace_id = ?`,
    role, includeFlag, position, state, revisionId, link.id, ws);

  const projection = await artifactAttachments(db, principal, artifact.id);
  const updated = projection.attachments.find((a) => a.id === link.id);
  return { attachment: updated || null };
}

export async function detachFile(db: Db, principal: Principal, artifactId: string, fileRef: string, env: any = null):
  Promise<{ ok: true } | FilesError> {
  const ws = principal.workspaceId;
  const artifact = await resolveArtifact(db, principal, artifactId);
  if (!artifact) return fail('unknown_article', 404);
  const link = await findLink(db, ws, artifact.id, fileRef);
  if (!link) return fail('not_found', 404);
  await batch(db, [
    stmt(db, `DELETE FROM obj_relationships WHERE workspace_id = ? AND to_object_id = ? AND relation = 'attached_in_request'`, ws, link.id),
    stmt(db, 'DELETE FROM obj_artifact_files WHERE id = ? AND workspace_id = ?', link.id, ws),
  ]);
  await recordEvent(db, principal, {
    objectId: artifact.id, type: 'artifact.file_detached',
    payload: { attachment_id: link.id, file_id: link.file_id || null },
  });
  // On detach a file that is no longer attached (and not pinned/authored) becomes a
  // temp file again with expires_at = now + TTL (ARCHITECTURE §5.3).
  if (link.file_id) {
    await recomputeFileRetention(db, ws, String(link.file_id), { tempTtlSeconds: tempTtlFrom(env), activity: true });
  }
  return { ok: true };
}

// ----------------------------------------------- service-level helpers ---

/**
 * Resolve a feedback request's file references to attachment ids.
 * Accepts an attachment id (`afl_…`), a file id (`file_…`) or a legacy asset
 * id. An existing live file that is not yet attached is attached here (idempotent,
 * default role) so the person's attachment is never silently dropped.
 */
export async function resolveFeedbackFiles(db: Db, principal: Principal, artifactId: string, refs: string[]):
  Promise<{ attachmentIds: string[]; attachedRequestIds?: string[] }> {
  const ws = principal.workspaceId;
  const out: string[] = [];
  for (const ref of refs.slice(0, 16)) {
    if (typeof ref !== 'string' || !ref) continue;
    const link = await findLink(db, ws, artifactId, ref);
    if (link) { out.push(link.id); continue; }
    const file = await first(db,
      'SELECT id, data_json FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
      ref, ws, FILE);
    if (file) {
      const res = await attachFiles(db, principal, artifactId, { fileIds: [file.id] });
      if (!isFilesError(res) && res.attachments?.[0]) out.push(res.attachments[0].id);
    }
  }
  return { attachmentIds: out };
}

/** Record that an attachment was carried by a request (message) — one row per pair. */
export async function markAttachmentsInRequest(db: Db, principal: Principal, actionId: string, attachmentIds: string[]) {
  if (!attachmentIds.length) return;
  const at = nowIso();
  const stmts = attachmentIds.map((aid) => stmt(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 'attached_in_request', '{}', ?)
     ON CONFLICT(from_object_id, to_object_id, relation) DO NOTHING`,
    `rel_att_${actionId}_${aid}`, principal.workspaceId, actionId, aid, at));
  await batch(db, stmts);
}

/** Attachment ids carried by one request. */
export async function attachmentIdsForRequest(db: Db, workspaceId: string, actionId: string): Promise<string[]> {
  const rows = await all(db,
    `SELECT to_object_id FROM obj_relationships
      WHERE workspace_id = ? AND from_object_id = ? AND relation = 'attached_in_request'`,
    workspaceId, actionId);
  return rows.map((r: any) => r.to_object_id);
}

/**
 * Plain list for the agent payload (queueForBridge): every live attachment with
 * its file identity so an agent can fetch the bytes via `GET /files/:id/content`
 * or `orbit files read|download <file_id>`.
 */
export async function artifactFileManifest(db: Db, workspaceId: string, artifactId: string):
  Promise<Record<string, any>[]> {
  const projection = await artifactAttachments(db, { kind: 'agent', id: 'system', workspaceId, scopes: [] } as Principal, artifactId);
  return projection.attachments
    .filter((a) => !a.file_deleted)
    .map((a) => ({
      attachment_id: a.id,
      file_id: a.file_id || null,
      filename: a.filename,
      mime: a.mime,
      file_kind: a.file_kind,
      size: a.size,
      role: a.role,
      include_flag: a.include_flag,
      url: a.url,
      legacy_asset_id: a.legacy_asset_id || null,
    }));
}

// -------------------------------------- legacy POST /artifacts/:id/images ---

/**
 * Backward-compatible image upload route (ARCHITECTURE.md §4.5): implemented over
 * Files — create the image in the artifact's canonical folder, then attach it
 * with the role the legacy caller asked for. No new obj_assets row is written.
 */
export async function addArtifactImageFile(db: Db, principal: Principal, env: any, artifactId: string, input: {
  filename?: unknown; mime?: unknown; bytes: Uint8Array; instruction?: unknown;
  role?: unknown; assetState?: unknown; revisionId?: unknown;
}): Promise<Record<string, any> | FilesError> {
  const artifact = await resolveArtifact(db, principal, artifactId);
  if (!artifact) return fail('unknown_article', 404);
  const isMasthead = input.role === 'masthead';
  const folderRes = await ensureArtifactFolder(db, principal, artifact.id);
  if (isFilesError(folderRes)) return folderRes;
  const folderId = folderRes.folder.id;

  const wantedName = (() => {
    const clean = sanitizeFilename(input.filename || 'image');
    return clean.ok ? clean.name : 'image';
  })();
  const filename = await uniqueSiblingName(db, principal.workspaceId, folderId, wantedName);

  const created = await createBinaryFile(db, principal, env, {
    folderId, filename, bytes: input.bytes, mime: input.mime, source: 'upload',
  });
  if (isFilesError(created)) return created;

  const role = isMasthead ? 'cover' : 'include';
  const attached = await attachFiles(db, principal, artifact.id, {
    fileIds: [created.file.id], role, revisionId: input.revisionId,
    instruction: input.instruction,
    state: isMasthead && input.assetState === 'candidate' ? 'candidate' : undefined,
  });
  if (isFilesError(attached)) return attached;
  const attachment = attached.attachments[0];
  if (isMasthead) {
    await recordEvent(db, principal, {
      objectId: artifact.id,
      type: attachment.state === 'active' ? 'masthead.generated' : 'masthead.candidate',
      payload: { attachment_id: attachment.id, file_id: created.file.id },
    });
  }
  return {
    ok: true,
    id: created.file.id,
    file_id: created.file.id,
    attachment_id: attachment.id,
    filename: created.file.filename,
    mime: created.file.mime,
    size: created.file.size,
    role: attachment.role,
    state: attachment.state || 'inline',
  };
}

// Re-export for files-migrate.ts / the API router (same error contract as files.ts).
export { assetBytes, isFilesError };
