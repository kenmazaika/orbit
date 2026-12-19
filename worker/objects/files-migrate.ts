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

import { first, all, run, type Db } from './repo.ts';
import { KINDS, nowIso, FILES_LEGACY_GRACE_DAYS } from './types.ts';
import { assetBytes, type Principal } from './service.ts';
import { ensureArtifactFolder } from './files-artifacts.ts';
import { newFileId, sha256Hex, fail, type FilesError } from './files.ts';
import { typeInfoFor, sanitizeFilename } from './file-types.ts';
import {
  fileProtection, proposedClass, parseData, workReferenceSets, tempTtlFrom, type RetentionClass,
} from './files-retention.ts';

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

// --------------------------------------------------- retention transition ---
//
// PROMPT §5 / ARCHITECTURE §5.4: do NOT silently expire existing production files
// under the new temporary-file policy. Pre-0026 rows have retention_class NULL
// (= legacy) and GC never expires them. This audit reports what an operator would
// change and what is protected; `applyLegacyRetention` is the explicit, human-only,
// confirm-gated transition that stamps classes and gives `temp` files a grace period
// (ORBIT_FILES_LEGACY_GRACE_DAYS + TTL) before they can expire.
//
// Run order at deploy time (G15 runbook): audit -> review -> apply (recorded decision).

function legacyGraceDaysFrom(env: any): number {
  const n = Number(env?.ORBIT_FILES_LEGACY_GRACE_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : FILES_LEGACY_GRACE_DAYS;
}

async function versionIdsByFile(db: Db, workspaceId: string): Promise<Map<string, string[]>> {
  const rows = await all(db,
    'SELECT id, file_id FROM obj_file_versions WHERE workspace_id = ?', workspaceId);
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const fid = String(r.file_id);
    if (!map.has(fid)) map.set(fid, []);
    map.get(fid)!.push(String(r.id));
  }
  return map;
}

async function inboxReferencedFileIds(db: Db, workspaceId: string): Promise<Set<string>> {
  const out = new Set<string>();
  let rows: any[] = [];
  try {
    rows = await all(db,
      `SELECT data_json FROM obj_objects
        WHERE workspace_id = ? AND kind IN ('orbit.inbox', 'orbit.decision') AND deleted_at IS NULL
          AND json_extract(data_json, '$.refs') IS NOT NULL`, workspaceId);
  } catch { return out; }
  for (const row of rows) {
    const refs = parseData(row).refs;
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      if (ref && ref.kind === 'file' && ref.id) out.add(String(ref.id));
    }
  }
  return out;
}

export async function retentionAudit(db: Db, principal: Principal, opts: { now?: string; env?: any } = {}) {
  const ws = principal.workspaceId;
  const now = opts.now || nowIso();
  const nowMs = Date.parse(now);
  const ttlSeconds = tempTtlFrom(opts.env);
  const graceDays = legacyGraceDaysFrom(opts.env);
  const graceSeconds = graceDays * 86400;
  const scheduledExpiry = new Date(nowMs + (graceSeconds + ttlSeconds) * 1000).toISOString();

  const files = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC`, ws, FILE);
  const versions = await versionIdsByFile(db, ws);
  const sets = await workReferenceSets(db, ws);
  const inboxRefs = await inboxReferencedFileIds(db, ws);

  const zero = () => ({ files: 0, bytes: 0 });
  const proposed: Record<string, { files: number; bytes: number }> = {
    temp: zero(), authored: zero(), artifact: zero(), pinned: zero(), legacy: zero(),
  };
  const protectedCounts = {
    artifact_attached: 0, artifact_folder: 0, work_pinned: 0,
    live_execution: 0, authored: 0, dependency: 0, inbox_referenced: 0,
  };
  let legacyUnclassified = 0;
  let alreadyClassified = 0;
  const legacyWouldTemp: { file_id: string; filename: string; bytes: number; expires_at: string; protected_by: string[] }[] = [];

  for (const row of files) {
    const data = parseData(row);
    const bytes = Number(data.size ?? 0);
    const p = await fileProtection(db, ws, { id: row.id, data_json: row.data_json }, {
      versionIds: versions.get(String(row.id)) || [], sets,
    });
    const cls = proposedClass(p);
    if (row.retention_class == null) {
      legacyUnclassified += 1;
      const reasons: string[] = [];
      if (p.artifact) { protectedCounts.artifact_attached += 1; reasons.push('artifact_attached'); }
      if (p.artifactFolder) { protectedCounts.artifact_folder += 1; reasons.push('artifact_folder'); }
      if (p.pinned) { protectedCounts.work_pinned += 1; reasons.push('work_pinned'); }
      if (p.liveWork) { protectedCounts.live_execution += 1; reasons.push('live_execution'); }
      if (p.authored) { protectedCounts.authored += 1; reasons.push('authored'); }
      if (p.dependency) { protectedCounts.dependency += 1; reasons.push('dependency'); }
      if (inboxRefs.has(String(row.id))) { protectedCounts.inbox_referenced += 1; reasons.push('inbox_referenced'); }
      proposed[cls].files += 1;
      proposed[cls].bytes += bytes;
      if (cls === 'temp' && legacyWouldTemp.length < 10) {
        legacyWouldTemp.push({
          file_id: String(row.id), filename: String(row.title), bytes,
          expires_at: scheduledExpiry, protected_by: reasons,
        });
      }
    } else {
      alreadyClassified += 1;
    }
  }

  const totalBytes = files.reduce((n: number, r: any) => n + Number(parseData(r).size ?? 0), 0);
  return {
    generated_at: now,
    workspace_id: ws,
    dry_run: true,
    totals: {
      files: files.length, bytes: totalBytes,
      legacy_unclassified: legacyUnclassified, already_classified: alreadyClassified,
    },
    proposed,
    protected: protectedCounts,
    would_expire: {
      files: proposed.temp.files, bytes: proposed.temp.bytes,
      ttl_seconds: ttlSeconds, grace_days: graceDays, grace_seconds: graceSeconds,
      expires_at: scheduledExpiry,
      note: 'legacy files proposed temp get expires_at = now + grace + ttl when the policy is applied; nothing is applied by this audit',
    },
    sample: legacyWouldTemp,
    apply: {
      endpoint: 'POST /api/v1/migrate/files/retention/apply',
      body: { confirm: true },
      requires: 'human session + confirm:true; touches only live legacy rows (retention_class IS NULL)',
    },
  };
}

export async function applyLegacyRetention(db: Db, principal: Principal, opts: {
  now?: string; confirm?: boolean; env?: any;
} = {}): Promise<Record<string, any> | FilesError> {
  if (opts.confirm !== true) return fail('confirm_required', 400, { detail: 'send {confirm:true}' });
  const ws = principal.workspaceId;
  const now = opts.now || nowIso();
  const nowMs = Date.parse(now);
  const ttlSeconds = tempTtlFrom(opts.env);
  const graceDays = legacyGraceDaysFrom(opts.env);
  const tempExpiry = new Date(nowMs + (graceDays * 86400 + ttlSeconds) * 1000).toISOString();

  const files = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND retention_class IS NULL ORDER BY created_at ASC, id ASC`, ws, FILE);
  const versions = await versionIdsByFile(db, ws);
  const sets = await workReferenceSets(db, ws);

  const byClass: Record<string, number> = { temp: 0, authored: 0, artifact: 0, pinned: 0 };
  for (const row of files) {
    const p = await fileProtection(db, ws, { id: row.id, data_json: row.data_json }, {
      versionIds: versions.get(String(row.id)) || [], sets,
    });
    const cls = proposedClass(p) as Exclude<RetentionClass, 'legacy'>;
    // Only an attested version is expiry-eligible; an unattested legacy temp row
    // keeps expires_at NULL (never evict the only copy).
    const expiresAt = cls === 'temp' && row.durable_at ? tempExpiry : null;
    await run(db,
      `UPDATE obj_objects SET retention_class = ?, expires_at = ?, last_accessed_at = ?
        WHERE id = ? AND workspace_id = ? AND retention_class IS NULL`,
      cls, expiresAt, now, row.id, ws);
    byClass[cls] += 1;
  }
  const left = await first(db,
    `SELECT COUNT(*) AS n FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL AND retention_class IS NULL`,
    ws, FILE);
  return {
    generated_at: now,
    applied: files.length,
    by_class: byClass,
    temp_expires_at: tempExpiry,
    grace_days: graceDays,
    ttl_seconds: ttlSeconds,
    files_left_legacy: Number(left?.n || 0),
  };
}
