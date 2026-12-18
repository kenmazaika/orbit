// Back-fill of legacy `obj_assets` into Files + artifact folders, the
// reconcile read, and the 30-day purge path (ARCHITECTURE.md §1.9, §3.2–§3.4).
//
// Idempotent by construction: the key is `legacy_asset_id` on the link row
// (plus unique partial indexes on the file version and the link). Re-running
// resumes at the first asset without a link and never duplicates.
//
// Nothing here deletes legacy data: `obj_assets` rows and BLOBs stay exactly as
// they were so published content (`/api/v1/images/:id`) keeps resolving, and a
// Worker rollback sees the same world it left.

import { first, all, run, batch, stmt, type Db } from './repo.ts';
import { pinnedWorkInputVersions } from './work-inputs.ts';
import { KINDS, nowIso, json } from './types.ts';
import { assetBytes, type Principal } from './service.ts';
import { ensureArtifactFolder } from './files-artifacts.ts';
import { newFileId, sha256Hex } from './files.ts';
import { typeInfoFor, sanitizeFilename } from './file-types.ts';

const FOLDER = KINDS.folder;
const FILE = KINDS.file;
const ARTIFACT = KINDS.artifact;

const ASSET_COLUMNS = `id, workspace_id, object_id, request_id, filename, mime, size, include_flag,
  instruction, created_at, role, resolved_role, asset_state, revision_id, provider, reference_asset_id`;

function roleForAsset(asset: Record<string, any>): { role: string; includeFlag: number; state: string | null } {
  if (asset.role === 'masthead') {
    return { role: 'cover', includeFlag: 0, state: asset.asset_state || 'active' };
  }
  if (asset.include_flag) return { role: 'include', includeFlag: 1, state: null };
  return { role: 'reference', includeFlag: 0, state: null };
}

/**
 * POST /api/v1/migrate/files — per workspace, map every live obj_assets row on
 * an artifact into: artifact folder → orbit.file → obj_file_versions (v1,
 * legacy_asset_id, no byte copy) → obj_artifact_files (legacy_asset_id).
 */
export async function backfillFiles(db: Db, principal: Principal, opts: { dryRun?: boolean } = {}) {
  const ws = principal.workspaceId;
  const assets = await all(db,
    `SELECT ${ASSET_COLUMNS} FROM obj_assets WHERE workspace_id = ?
      ORDER BY object_id ASC, created_at ASC, id ASC`, ws);

  const report: any = {
    generated_at: nowIso(),
    dry_run: Boolean(opts.dryRun),
    counts: {
      assets: assets.length,
      pending: 0, existing: 0, skipped: 0,
    },
    written: { folders: 0, files: 0, versions: 0, links: 0 },
    skipped: [] as { asset_id: string; object_id: string | null; reason: string }[],
    sample: [] as any[],
  };

  // Folder positions follow artifact creation order.
  const folderPosition = new Map<string, number>();
  for (const asset of assets) {
    const aid = asset.object_id;
    if (aid && !folderPosition.has(aid)) folderPosition.set(aid, folderPosition.size);
  }
  const perArtifactPos = new Map<string, number>();
  const filePositionByFolder = new Map<string, number>();

  for (const asset of assets) {
    const link = await first(db,
      'SELECT id FROM obj_artifact_files WHERE workspace_id = ? AND legacy_asset_id = ?', ws, asset.id);
    if (link) { report.counts.existing += 1; continue; }

    const artifact = await first(db,
      'SELECT id, title, created_at FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
      asset.object_id, ws, ARTIFACT);
    if (!artifact) {
      report.counts.skipped += 1;
      report.skipped.push({ asset_id: asset.id, object_id: asset.object_id || null, reason: 'orphan_asset' });
      continue;
    }

    // The same asset row could already have a file/version from an interrupted
    // run that failed before writing its link. Reuse rather than duplicate.
    const existingVersion = await first(db,
      'SELECT * FROM obj_file_versions WHERE workspace_id = ? AND legacy_asset_id = ?', ws, asset.id);
    const existingFileId = existingVersion
      ? existingVersion.file_id
      : (await first(db,
          `SELECT id FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
             AND json_extract(data_json, '$.legacy_asset_id') = ? LIMIT 1`, ws, FILE, asset.id))?.id || null;

    report.counts.pending += 1;
    if (report.sample.length < 5) {
      report.sample.push({
        asset_id: asset.id, artifact_id: artifact.id, filename: asset.filename, role: roleForAsset(asset).role,
      });
    }
    if (opts.dryRun) continue;

    const folderRes = await ensureArtifactFolder(db, principal, artifact.id);
    if ('error' in folderRes) {
      report.counts.skipped += 1;
      report.skipped.push({ asset_id: asset.id, object_id: asset.object_id || null, reason: folderRes.error });
      continue;
    }
    const folderId = folderRes.folder.id;
    if (folderRes.created) report.written.folders += 1;

    let fileId = existingFileId;
    let versionId: string | null = existingVersion?.id || null;
    let contentHash = existingVersion?.content_hash || null;

    // Hash the legacy bytes only when this asset has no file/version yet.
    if (!contentHash) {
      const blobRow: any = await first(db, 'SELECT data FROM obj_assets WHERE id = ? AND workspace_id = ?', asset.id, ws);
      const bytes = assetBytes(blobRow?.data);
      contentHash = bytes ? await sha256Hex(bytes) : null;
    }

    const cleanName = sanitizeFilename(asset.filename || 'image');
    const filename = cleanName.ok ? cleanName.name : `asset-${String(asset.id).slice(0, 8)}.png`;
    const info = typeInfoFor(asset.mime, filename);
    const at = nowIso();
    const createdAt = asset.created_at || at;

    if (!fileId) {
      fileId = newFileId('file');
      const fpos = filePositionByFolder.get(folderId) ?? 0;
      filePositionByFolder.set(folderId, fpos + 1);
      const versionSeed = newFileId('fver');
      if (!versionId) versionId = versionSeed;
      const data = {
        folder_id: folderId, position: fpos, filename, mime: asset.mime || info.mime,
        size: Number(asset.size ?? 0), kind: info.kind, text: false,
        content_hash: contentHash, current_version_id: versionId,
        artifact_id: artifact.id, legacy_asset_id: asset.id,
      };
      await run(db,
        `INSERT INTO obj_objects
          (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
         VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, 'system', 'obj_assets')`,
        fileId, ws, FILE, filename, JSON.stringify(data), createdAt, at);
      report.written.files += 1;
    }

    if (!versionId) {
      versionId = newFileId('fver');
    }
    if (!existingVersion) {
      await run(db,
        `INSERT INTO obj_file_versions
          (id, workspace_id, file_id, version, content_hash, size, mime, text, content, blob_id,
           legacy_asset_id, source, actor, base_version_id, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, 0, NULL, NULL, ?, 'import', ?, NULL, ?)`,
        versionId, ws, fileId, contentHash || '', Number(asset.size ?? 0),
        asset.mime || info.mime, asset.id, principal.id, createdAt);
      report.written.versions += 1;
    }

    const { role, includeFlag, state } = roleForAsset(asset);
    const position = perArtifactPos.get(artifact.id) ?? 0;
    perArtifactPos.set(artifact.id, position + 1);
    const linkId = newFileId('afl');
    await run(db,
      `INSERT INTO obj_artifact_files
        (id, workspace_id, artifact_id, file_id, role, include_flag, position, revision_id, state,
         resolved_role, placement_json, instruction, legacy_asset_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(artifact_id, file_id) DO NOTHING`,
      linkId, ws, artifact.id, fileId, role, includeFlag, position,
      asset.revision_id || null, state, asset.resolved_role || null, null,
      asset.instruction || null, asset.id, 'migration', createdAt);
    report.written.links += 1;
  }

  return report;
}

/**
 * GET /api/v1/migrate/files/reconcile — the §3.4 verification facts as JSON.
 * Read-only: nothing here writes.
 */
export async function reconcileFiles(db: Db, principal: Principal) {
  const ws = principal.workspaceId;
  const num = async (sql: string, ...args: any[]) => {
    const row = await first(db, sql, ...args);
    const v = row ? Object.values(row)[0] : 0;
    return Number(v ?? 0);
  };

  const legacyAssets = await num('SELECT COUNT(*) AS n FROM obj_assets WHERE workspace_id = ?', ws);
  const legacyLinks = await num(
    'SELECT COUNT(*) AS n FROM obj_artifact_files WHERE workspace_id = ? AND legacy_asset_id IS NOT NULL', ws);
  const legacyFiles = await num(
    `SELECT COUNT(*) AS n FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.legacy_asset_id') IS NOT NULL`, ws, FILE);
  const legacyVersions = await num(
    'SELECT COUNT(*) AS n FROM obj_file_versions WHERE workspace_id = ? AND legacy_asset_id IS NOT NULL', ws);

  const orphanAssets = await all(db,
    `SELECT a.id, a.object_id FROM obj_assets a
      WHERE a.workspace_id = ?
        AND NOT EXISTS (SELECT 1 FROM obj_objects o WHERE o.id = a.object_id AND o.workspace_id = a.workspace_id
                          AND o.kind = ? AND o.deleted_at IS NULL)`, ws, ARTIFACT);

  const artifactsWithAssetsWithoutFolder = await num(`
    SELECT COUNT(*) AS n FROM (
      SELECT DISTINCT object_id FROM obj_assets WHERE workspace_id = ?
    ) a JOIN obj_objects art ON art.id = a.object_id AND art.kind = ? AND art.workspace_id = ?
    WHERE NOT EXISTS (SELECT 1 FROM obj_objects f WHERE f.kind = ? AND f.workspace_id = art.workspace_id
                        AND f.deleted_at IS NULL AND json_extract(f.data_json,'$.artifact_id') = art.id)`, ws, ARTIFACT, ws, FOLDER);

  const filesWithoutVersion = await all(db,
    `SELECT o.id FROM obj_objects o
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM obj_file_versions v
                          WHERE v.id = json_extract(o.data_json, '$.current_version_id') AND v.file_id = o.id)`, ws, FILE);

  const brokenCurrent = await all(db,
    `SELECT o.id FROM obj_objects o
      JOIN obj_file_versions v ON v.id = json_extract(o.data_json, '$.current_version_id')
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        AND (v.file_id != o.id OR v.content_hash != json_extract(o.data_json, '$.content_hash'))`, ws, FILE);

  const linksWithoutFile = await all(db,
    `SELECT l.id, l.file_id FROM obj_artifact_files l
      LEFT JOIN obj_objects f ON f.id = l.file_id AND f.workspace_id = l.workspace_id AND f.kind = ?
      WHERE l.workspace_id = ? AND f.id IS NULL`, FILE, ws);

  const linksWithoutArtifact = await all(db,
    `SELECT l.id, l.artifact_id FROM obj_artifact_files l
      LEFT JOIN obj_objects a ON a.id = l.artifact_id AND a.workspace_id = l.workspace_id AND a.kind = ?
      WHERE l.workspace_id = ? AND a.id IS NULL`, ARTIFACT, ws);

  const foldersWithoutArtifact = await all(db,
    `SELECT f.id, json_extract(f.data_json,'$.artifact_id') AS artifact_id FROM obj_objects f
      WHERE f.workspace_id = ? AND f.kind = ? AND f.deleted_at IS NULL
        AND json_extract(f.data_json,'$.artifact_id') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM obj_objects a WHERE a.id = json_extract(f.data_json,'$.artifact_id')
                          AND a.workspace_id = f.workspace_id)`, ws, FOLDER);

  const duplicateSiblings = await all(db,
    `SELECT workspace_id, COALESCE(json_extract(data_json,'$.parent_id'),'root') AS parent, lower(title) AS name, COUNT(*) AS c
       FROM obj_objects WHERE workspace_id = ? AND kind IN (?, ?) AND deleted_at IS NULL
      GROUP BY 1, 2, 3 HAVING c > 1`, ws, FOLDER, FILE);

  const unmigratedAssets = await all(db,
    `SELECT a.id FROM obj_assets a
      WHERE a.workspace_id = ?
        AND NOT EXISTS (SELECT 1 FROM obj_artifact_files l WHERE l.workspace_id = a.workspace_id AND l.legacy_asset_id = a.id)`, ws);

  const counts = {
    legacy_assets: legacyAssets, legacy_links: legacyLinks, legacy_files: legacyFiles, legacy_versions: legacyVersions,
    orphan_assets: orphanAssets.length,
    artifacts_with_assets_without_folder: artifactsWithAssetsWithoutFolder,
    files_without_version: filesWithoutVersion.length,
    broken_current: brokenCurrent.length,
    links_without_file: linksWithoutFile.length,
    links_without_artifact: linksWithoutArtifact.length,
    folders_without_artifact: foldersWithoutArtifact.length,
    duplicate_siblings: duplicateSiblings.length,
    unmigrated_assets: unmigratedAssets.length,
  };
  return {
    generated_at: nowIso(),
    counts,
    orphan_assets: orphanAssets,
    files_without_version: filesWithoutVersion.map((r: any) => r.id),
    broken_current: brokenCurrent.map((r: any) => r.id),
    links_without_file: linksWithoutFile,
    links_without_artifact: linksWithoutArtifact,
    folders_without_artifact: foldersWithoutArtifact,
    duplicate_siblings: duplicateSiblings,
    unmigrated_assets: unmigratedAssets.map((r: any) => r.id),
    ok: counts.orphan_assets === 0
      && counts.artifacts_with_assets_without_folder === 0
      && counts.files_without_version === 0
      && counts.broken_current === 0
      && counts.links_without_file === 0
      && counts.links_without_artifact === 0
      && counts.folders_without_artifact === 0
      && counts.duplicate_siblings === 0
      && counts.unmigrated_assets === 0
      && legacyAssets === legacyLinks && legacyAssets === legacyFiles && legacyAssets === legacyVersions,
  };
}

/**
 * POST /api/v1/migrate/files/purge?dryRun=1 — human-only, explicit.
 * Hard-deletes trashed files/folders older than 30 days, then drops blobs no
 * version references. Legacy `obj_assets` rows are never touched here.
 */
export async function purgeFiles(db: Db, principal: Principal, env: any, opts: { dryRun?: boolean } = {}) {
  const ws = principal.workspaceId;
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const trashedFilesAll = await all(db,
    `SELECT id, data_json FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NOT NULL AND deleted_at < ?`, ws, FILE, cutoff);
  const trashedFolders = await all(db,
    `SELECT id FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NOT NULL AND deleted_at < ?`, ws, FOLDER, cutoff);
  // A file whose version is pinned by a Work input manifest is a recorded input
  // (§4.6.1): the purge path skips it, and its blob stays referenced.
  const pinned = await pinnedWorkInputVersions(db, ws);
  const trashedFiles = trashedFilesAll.filter((f: any) => !pinned.fileIds.has(String(f.id)));

  const plan = {
    files: trashedFiles.map((f: any) => f.id),
    folders: trashedFolders.map((f: any) => f.id),
    blobs: [] as string[],
    pinned_kept: trashedFilesAll.filter((f: any) => pinned.fileIds.has(String(f.id))).map((f: any) => f.id),
  };

  const stillReferenced = new Set<string>();
  for (const f of trashedFiles) stillReferenced.add(f.id);
  const candidateBlobs = await all(db,
    `SELECT b.id, b.storage_key FROM obj_file_blobs b
      WHERE b.workspace_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM obj_file_versions v
            JOIN obj_objects o ON o.id = v.file_id AND o.workspace_id = v.workspace_id
           WHERE v.blob_id = b.id AND o.deleted_at IS NULL)`, ws);
  // A blob is collectable only when every version that points at it belongs to a
  // file we are about to purge (or to a file that is already gone).
  for (const blob of candidateBlobs) {
    const refs = await all(db,
      `SELECT v.file_id, v.legacy_asset_id, o.deleted_at FROM obj_file_versions v
         LEFT JOIN obj_objects o ON o.id = v.file_id AND o.workspace_id = v.workspace_id
        WHERE v.blob_id = ? AND v.workspace_id = ?`, blob.id, ws);
    const allPurged = refs.every((r: any) => r.legacy_asset_id || (r.file_id && plan.files.includes(r.file_id)));
    if (allPurged) plan.blobs.push(blob.id);
  }

  if (opts.dryRun) return { generated_at: nowIso(), dry_run: true, cutoff, ...plan, deleted: { files: 0, folders: 0, blobs: 0 } };

  const store = env?.ORBIT_FILES_BUCKET || env?.ORBIT_FILES_BLOB_STORE || null;
  let deletedBlobs = 0;
  for (const blobId of plan.blobs) {
    const row: any = await first(db, 'SELECT storage_key FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', blobId, ws);
    if (row && store && typeof store.delete === 'function' && typeof row.storage_key === 'string') {
      try { await store.delete(row.storage_key); } catch { /* row removal below still bounds the quota */ }
    }
    await run(db, 'DELETE FROM obj_file_blobs WHERE id = ? AND workspace_id = ?', blobId, ws);
    deletedBlobs += 1;
  }
  for (const id of plan.files) {
    await batch(db, [
      stmt(db, 'DELETE FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?', id, ws),
      stmt(db, 'DELETE FROM obj_artifact_files WHERE file_id = ? AND workspace_id = ?', id, ws),
      stmt(db, 'DELETE FROM obj_relationships WHERE workspace_id = ? AND to_object_id IN (SELECT id FROM obj_artifact_files WHERE file_id = ?)', ws, id),
      stmt(db, 'DELETE FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?', id, ws, FILE),
    ]);
  }
  for (const id of plan.folders) {
    await run(db, 'DELETE FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?', id, ws, FOLDER);
  }
  return {
    generated_at: nowIso(), dry_run: false, cutoff,
    files: plan.files, folders: plan.folders, blobs: plan.blobs,
    deleted: { files: plan.files.length, folders: plan.folders.length, blobs: deletedBlobs },
  };
}
