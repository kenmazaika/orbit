// File retention model (ARCHITECTURE §5, D11/D12/D14).
//
// Every orbit.file row carries a retention class (obj_objects.retention_class):
//
//   authored  text-kind file owned by the user (markdown/text/data, text=1) — never auto-expires
//   artifact  attached to a live artifact (link) or living in an artifact folder — never while attached
//   pinned    a version is a recorded Work input (manifest) or the file is used/produced by a live
//             Work session — never while pinned; re-evaluated when the session closes
//   temp      everything else (PDFs, images, screenshots, reports, transfers) — expires after
//             ORBIT_FILES_TEMP_TTL_SECONDS (default 7 d) of inactivity
//   legacy    files that existed before migration 0026 (retention_class IS NULL) — never expires
//             until an operator explicitly applies the retention policy (files-migrate.ts)
//
// Authored files that also belong to an artifact are classed `artifact`; both never expire.
// This module owns classification + the activity touch; files-gc.ts owns the sweep and
// files-migrate.ts owns the legacy audit/apply transition.

import { first, all, run } from './repo.ts';
import {
  KINDS, json,
  FILES_TEMP_TTL_SECONDS, FILES_ACCESS_TOUCH_SECONDS,
  FILES_DURABLE_FRESHNESS_SECONDS,
  FILES_PENDING_MAX_DAYS, FILES_PENDING_WARN_DAYS, FILES_PENDING_FINAL_WARN_DAYS,
  FILES_PENDING_POLICY_STARTED_AT,
} from './types.ts';

export type RetentionClass = 'temp' | 'authored' | 'artifact' | 'pinned' | 'legacy';

export const RETENTION_CLASSES: readonly RetentionClass[] = ['temp', 'authored', 'artifact', 'pinned', 'legacy'];

const WORK_KIND = 'orbit.work';

// Work session states that count as an active execution (ARCHITECTURE §5.2).
export const LIVE_WORK_STATES: readonly string[] = [
  'preparing', 'awaiting_direction', 'working', 'exploring', 'awaiting_feedback',
  'awaiting_authorization', 'awaiting_manual', 'blocked',
];

const TEXT_KINDS = ['markdown', 'text', 'data'];

export type ReferenceSets = {
  pinnedFileIds: Set<string>;
  pinnedVersionIds: Set<string>;
  liveFileIds: Set<string>;
  liveVersionIds: Set<string>;
  liveSessionIds: Set<string>;
  // Protected dependencies (C05B): file ids mentioned by a live authored document
  // or a live artifact revision (e.g. an embedded `/api/v1/files/<id>/content`
  // link). Such a file is never pending-expired.
  dependencyFileIds: Set<string>;
};

export type FileProtection = {
  artifact: boolean;        // live obj_artifact_files link to a live artifact
  artifactFolder: boolean;  // lives in a folder of a live artifact (data_json.artifact_id)
  authored: boolean;        // inline text/markdown/data content
  pinned: boolean;          // recorded Work input (manifest pins file or version)
  liveWork: boolean;        // used/produced by a live Work session
  dependency: boolean;      // referenced by a live authored doc / artifact revision / pinned item / work manifest
};

export function parseData(row: any): Record<string, any> {
  return json(row?.data_json, {}) || {};
}

export function isAuthoredData(data: Record<string, any>): boolean {
  return data?.text === true && TEXT_KINDS.includes(String(data?.kind || ''));
}

/**
 * Derived lifecycle state of a file row: deleted > expired > active.
 *
 * Two independent expiry paths, both only for `retention_class = 'temp'`:
 *  1. ATTESTED (durable_at set): expires_at has passed AND the attestation is fresh
 *     (Addendum A.2 freshness gate). An unattested row with a stale/past expires_at
 *     (written before the gating or by an un-plumbed call site) is never reported
 *     expired by this path: R2 may hold the only copy.
 *  2. PENDING TRANSFER (durable_at NULL, C05B): the transfer was never confirmed by
 *     an agent's durable copy. Past `pending_deadline = max(created_at,
 *     policy_start) + max_retention` the row reads expired (GC sweeps it and collects
 *     the blob). This keeps an unattested file from accumulating in R2 forever when
 *     an agent is disconnected, uninstalled, or never configured. Legacy rows
 *     (retention_class IS NULL) are never subject to this rule.
 */
export function retentionStateOf(row: any, nowMs = Date.now(), opts: {
  durable?: boolean; verifiedAt?: string | null; freshnessSeconds?: number;
  pending?: PendingRetentionConfig;
} = {}): 'deleted' | 'expired' | 'active' {
  if (!row) return 'active';
  if (row.deleted_at) return 'deleted';
  const data = parseData(row);
  if (data.retention_state === 'expired' || row.status === 'expired') return 'expired';
  const durable = opts.durable !== undefined ? Boolean(opts.durable) : Boolean(row.durable_at);
  if (row.retention_class === 'temp' && durable && row.expires_at) {
    const exp = Date.parse(row.expires_at);
    if (Number.isFinite(exp) && exp <= nowMs) {
      // Freshness gate (Addendum A.2): a stale verification is NOT expiry-eligible,
      // even when expires_at has passed. Callers that know verified_at pass it.
      if (opts.verifiedAt !== undefined) {
        const window = opts.freshnessSeconds ?? FILES_DURABLE_FRESHNESS_SECONDS;
        if (!isVerificationFresh(opts.verifiedAt, nowMs, window)) return 'active';
      }
      return 'expired';
    }
  }
  if (row.retention_class === 'temp' && !durable) {
    const cfg = opts.pending || pendingRetentionFrom(null);
    if (nowMs >= pendingDeadlineMs(row, cfg)) return 'expired';
  }
  return 'active';
}

export function isExpiredRow(row: any, nowMs = Date.now()): boolean {
  return retentionStateOf(row, nowMs) === 'expired';
}

// ------------------------------------------------- pending-transfer retention ---
// C05B: configurable maximum retention for UNATTESTED temporary transfers.

export type PendingRetentionConfig = {
  max_days: number;
  max_seconds: number;
  warn_days: number;
  warn_seconds: number;
  final_warn_days: number;
  final_warn_seconds: number;
  policy_started_at: string;
  policy_started_at_ms: number;
};

function finiteNumber(value: any): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Non-negative number allowed (0 disables a warning stage), invalid → fallback. */
function numEnvAllowZero(value: any, fallback: number): number {
  const n = finiteNumber(value);
  return n === null || n < 0 ? fallback : n;
}

/**
 * Pending-transfer config from env:
 *   ORBIT_FILES_PENDING_MAX_DAYS (default 30) — max retention for pending transfers
 *   ORBIT_FILES_PENDING_MAX_SECONDS — accelerated-test override for the max retention
 *   ORBIT_FILES_PENDING_WARN_DAYS (default 7) — first Inbox warning window
 *   ORBIT_FILES_PENDING_FINAL_WARN_DAYS (default 1; 0 disables) — optional final warning
 *   ORBIT_FILES_PENDING_WARN_SECONDS / ORBIT_FILES_PENDING_FINAL_WARN_SECONDS —
 *     accelerated-test overrides for the warning windows
 *   ORBIT_FILES_PENDING_POLICY_STARTED_AT — prospective policy effective timestamp
 */
export function pendingRetentionFrom(env: any): PendingRetentionConfig {
  const maxDaysEnv = finiteNumber(env?.ORBIT_FILES_PENDING_MAX_DAYS);
  const maxDays = maxDaysEnv !== null && maxDaysEnv > 0 ? maxDaysEnv : FILES_PENDING_MAX_DAYS;
  const maxSecondsEnv = finiteNumber(env?.ORBIT_FILES_PENDING_MAX_SECONDS);
  const maxSeconds = maxSecondsEnv !== null && maxSecondsEnv > 0 ? maxSecondsEnv : maxDays * 86400;
  const warnDays = numEnvAllowZero(env?.ORBIT_FILES_PENDING_WARN_DAYS, FILES_PENDING_WARN_DAYS);
  const warnSecondsEnv = finiteNumber(env?.ORBIT_FILES_PENDING_WARN_SECONDS);
  const warnSeconds = warnSecondsEnv !== null && warnSecondsEnv >= 0 ? warnSecondsEnv : warnDays * 86400;
  const finalDays = numEnvAllowZero(env?.ORBIT_FILES_PENDING_FINAL_WARN_DAYS, FILES_PENDING_FINAL_WARN_DAYS);
  const finalSecondsEnv = finiteNumber(env?.ORBIT_FILES_PENDING_FINAL_WARN_SECONDS);
  const finalSeconds = finalSecondsEnv !== null && finalSecondsEnv >= 0 ? finalSecondsEnv : finalDays * 86400;
  const startedRaw = env?.ORBIT_FILES_PENDING_POLICY_STARTED_AT;
  let startedAt = String(startedRaw || '').trim() || FILES_PENDING_POLICY_STARTED_AT;
  let startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) {
    startedAt = FILES_PENDING_POLICY_STARTED_AT;
    startedMs = Date.parse(startedAt);
  }
  return {
    max_days: maxDays,
    max_seconds: maxSeconds,
    warn_days: warnDays,
    warn_seconds: warnSeconds,
    final_warn_days: finalDays,
    final_warn_seconds: finalSeconds,
    policy_started_at: new Date(startedMs).toISOString(),
    policy_started_at_ms: startedMs,
  };
}

/**
 * Pending deadline (epoch ms) for an unattested temp row:
 *   max(created_at, policy_started_at) + max_retention
 * Using the later of the two means a row created before the policy took effect gets
 * the FULL notice window starting at cutover (nothing pre-existing is immediately due).
 */
export function pendingDeadlineMs(row: any, cfg: PendingRetentionConfig = pendingRetentionFrom(null)): number {
  const created = Date.parse(String(row?.created_at || ''));
  const base = Math.max(Number.isFinite(created) ? created : 0, cfg.policy_started_at_ms);
  return base + cfg.max_seconds * 1000;
}

export function pendingDeadlineIso(row: any, cfg: PendingRetentionConfig = pendingRetentionFrom(null)): string {
  return new Date(pendingDeadlineMs(row, cfg)).toISOString();
}

/** True when this row is an unattested live temp row subject to pending retention. */
export function isPendingTransferRow(row: any): boolean {
  if (!row) return false;
  if (row.deleted_at) return false;
  if (row.retention_class !== 'temp') return false;
  if (row.durable_at) return false;
  const data = parseData(row);
  if (data.retention_state === 'expired' || row.status === 'expired') return false;
  return true;
}

/** Human-readable policy stated at upload time and in the Inbox warning. */
export function pendingPolicyText(cfg: PendingRetentionConfig): string {
  const days = Number.isInteger(cfg.max_days) ? cfg.max_days : Number(cfg.max_days.toFixed(2));
  return `Orbit Files keeps a file until your agent saves a confirmed local copy. If no agent confirms it within ${days} days, the file is removed. Connect your agent, or download the file to keep it.`;
}

/**
 * Upload-time pending terms (C05B): included in the POST /files response (and echoed
 * by the CLI). `pending_expires_at` is null for files that can never pending-expire
 * (authored / artifact / pinned / already durable).
 */
export function pendingTermsFor(row: any, env: any = null): {
  pending_expires_at: string | null; max_days: number; warn_days: number; policy: string;
} {
  const cfg = pendingRetentionFrom(env);
  const pending = isPendingTransferRow(row);
  return {
    pending_expires_at: pending ? pendingDeadlineIso(row, cfg) : null,
    max_days: cfg.max_days,
    warn_days: cfg.warn_days,
    policy: pendingPolicyText(cfg),
  };
}

/**
 * Work references for one workspace:
 *  - pinned*: any live work object's recorded input manifest (frozen or not) — recorded inputs
 *    stay readable forever, including manifests of completed sessions;
 *  - live*: sessions in an active state (plus files they produced) — expiry/collection protection.
 */
export async function workReferenceSets(db: any, workspaceId: string): Promise<ReferenceSets> {
  const sets: ReferenceSets = {
    pinnedFileIds: new Set(), pinnedVersionIds: new Set(),
    liveFileIds: new Set(), liveVersionIds: new Set(), liveSessionIds: new Set(),
    dependencyFileIds: new Set(),
  };
  let rows: any[] = [];
  try {
    rows = await all(db,
      `SELECT id, external_id, data_json FROM obj_objects
        WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        ORDER BY updated_at DESC LIMIT 500`, workspaceId, WORK_KIND);
  } catch { rows = []; }
  for (const row of rows) {
    const data = parseData(row);
    const inputs = data.inputs && typeof data.inputs === 'object' ? data.inputs : null;
    const manifest = inputs && Array.isArray(inputs.manifest) ? inputs.manifest : [];
    const fileIds: string[] = inputs && Array.isArray(inputs.file_ids) ? inputs.file_ids.map(String) : [];
    const live = LIVE_WORK_STATES.includes(String(data.state || ''));
    for (const e of manifest) {
      if (e?.file_id) sets.pinnedFileIds.add(String(e.file_id));
      if (e?.version_id) sets.pinnedVersionIds.add(String(e.version_id));
    }
    if (!live) continue;
    sets.liveSessionIds.add(String(row.id));
    if (row.external_id) sets.liveSessionIds.add(String(row.external_id));
    for (const fid of fileIds) sets.liveFileIds.add(fid);
    for (const e of manifest) {
      if (e?.file_id) sets.liveFileIds.add(String(e.file_id));
      if (e?.version_id) sets.liveVersionIds.add(String(e.version_id));
    }
    if (Array.isArray(data.outputs)) {
      for (const o of data.outputs) {
        if (o?.file_id) sets.liveFileIds.add(String(o.file_id));
        if (o?.version_id) sets.liveVersionIds.add(String(o.version_id));
      }
    }
  }
  sets.dependencyFileIds = await dependencyReferenceFileIds(db, workspaceId);
  return sets;
}

const FILE_ID_TOKEN_RE = /file_[0-9a-f]{16}/g;

/**
 * Protected dependencies (C05B): file ids referenced by a live authored document
 * (inline text/markdown/data file) or by a live artifact's revision markdown — e.g.
 * an embedded `/api/v1/files/<file_id>/content` link or an explicit file id. Bounded
 * per workspace. Artifact attachments (`obj_artifact_files`), artifact folders and
 * Work manifests / live sessions are covered separately by fileProtection.
 */
export async function dependencyReferenceFileIds(db: any, workspaceId: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const docs = await all(db,
      `SELECT v.content AS content FROM obj_file_versions v
         JOIN obj_objects o ON o.id = v.file_id AND o.workspace_id = v.workspace_id
        WHERE v.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
          AND v.text = 1 AND v.content IS NOT NULL
        ORDER BY v.created_at DESC LIMIT 1000`, workspaceId, KINDS.file);
    for (const d of docs) {
      for (const m of String(d.content || '').matchAll(FILE_ID_TOKEN_RE)) out.add(m[0]);
    }
    const revs = await all(db,
      `SELECT r.content AS content FROM obj_revisions r
         JOIN obj_objects o ON o.id = r.object_id
        WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
        ORDER BY r.created_at DESC LIMIT 1000`, workspaceId, KINDS.artifact);
    for (const r of revs) {
      for (const m of String(r.content || '').matchAll(FILE_ID_TOKEN_RE)) out.add(m[0]);
    }
  } catch { /* older schemas without revisions: no dependency protection */ }
  return out;
}

export async function artifactLinkLive(db: any, workspaceId: string, fileId: string): Promise<boolean> {
  const row = await first(db,
    `SELECT l.id FROM obj_artifact_files l
       JOIN obj_objects a ON a.id = l.artifact_id AND a.workspace_id = l.workspace_id
        AND a.kind = ? AND a.deleted_at IS NULL
      WHERE l.workspace_id = ? AND l.file_id = ? LIMIT 1`,
    KINDS.artifact, workspaceId, fileId);
  return Boolean(row);
}

async function artifactFolderLive(db: any, workspaceId: string, artifactId: string): Promise<boolean> {
  if (!artifactId) return false;
  const row = await first(db,
    'SELECT id FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ? AND deleted_at IS NULL',
    artifactId, workspaceId, KINDS.artifact);
  return Boolean(row);
}

/** Classify one file's protections from its data + the workspace reference sets. */
export async function fileProtection(db: any, workspaceId: string, file: {
  id: string; data_json?: string; data?: Record<string, any>;
}, opts: { versionIds?: string[]; sets?: ReferenceSets; artifactLink?: boolean } = {}): Promise<FileProtection> {
  const data = file.data || parseData(file);
  const fileId = String(file.id);
  const versionIds = opts.versionIds || (await all(db,
    'SELECT id FROM obj_file_versions WHERE file_id = ? AND workspace_id = ?', fileId, workspaceId,
  )).map((r: any) => String(r.id));
  const sets = opts.sets || await workReferenceSets(db, workspaceId);
  const artifact = opts.artifactLink !== undefined ? opts.artifactLink : await artifactLinkLive(db, workspaceId, fileId);
  const artifactFolder = Boolean(data.artifact_id) && await artifactFolderLive(db, workspaceId, String(data.artifact_id));
  const pinned = sets.pinnedFileIds.has(fileId) || versionIds.some((v: string) => sets.pinnedVersionIds.has(v));
  const producedBy = data.produced_by_work ? String(data.produced_by_work) : '';
  const liveWork = sets.liveFileIds.has(fileId)
    || versionIds.some((v: string) => sets.liveVersionIds.has(v))
    || (producedBy !== '' && sets.liveSessionIds.has(producedBy));
  const dependency = Boolean(sets.dependencyFileIds?.has(fileId));
  return { artifact, artifactFolder, authored: isAuthoredData(data), pinned, liveWork, dependency };
}

export function proposedClass(p: FileProtection): Exclude<RetentionClass, 'legacy'> {
  if (p.artifact || p.artifactFolder) return 'artifact';
  if (p.authored) return 'authored';
  if (p.pinned || p.liveWork || p.dependency) return 'pinned';
  return 'temp';
}

/**
 * Expiry timestamp for a file. Only an attested temp file may carry one: an
 * unattested cloud copy can never be evicted (ARCHITECTURE §6.1).
 */
export function expiresAtFor(cls: RetentionClass, nowIso: string, ttlSeconds: number, durable = false): string | null {
  if (cls !== 'temp' || !durable) return null;
  return new Date(Date.parse(nowIso) + Math.max(1, ttlSeconds) * 1000).toISOString();
}

export function tempTtlFrom(env: any): number {
  const n = Number(env?.ORBIT_FILES_TEMP_TTL_SECONDS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : FILES_TEMP_TTL_SECONDS;
}

/** Freshness window for a durable attestation's verified_at (Addendum A.2). */
export function durableFreshnessFrom(env: any): number {
  const n = Number(env?.ORBIT_FILES_DURABLE_FRESHNESS_SECONDS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : FILES_DURABLE_FRESHNESS_SECONDS;
}

export function isVerificationFresh(verifiedAt: string | null | undefined, nowMs: number, freshnessSeconds: number): boolean {
  const t = Date.parse(String(verifiedAt || ''));
  if (!Number.isFinite(t)) return false;
  return nowMs - t <= Math.max(1, freshnessSeconds) * 1000;
}

/**
 * Recompute a live file's retention class / expires_at from current state.
 * Never touches updated_at (retention is derived metadata) and never resurrects an
 * expired file unless `clearExpired` is set (a re-upload / new version clears expiry).
 */
export async function recomputeFileRetention(db: any, workspaceId: string, fileId: string, opts: {
  now?: string; tempTtlSeconds?: number; clearExpired?: boolean; activity?: boolean; sets?: ReferenceSets;
  newFile?: boolean;
} = {}): Promise<{ changed: boolean; retention_class: string | null; expires_at: string | null }> {
  const row = await first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?',
    fileId, workspaceId, KINDS.file);
  if (!row || row.deleted_at) return { changed: false, retention_class: row?.retention_class ?? null, expires_at: row?.expires_at ?? null };
  const data = parseData(row);
  const now = opts.now || new Date().toISOString();
  if (data.retention_state === 'expired' && !opts.clearExpired) {
    return { changed: false, retention_class: row.retention_class ?? null, expires_at: row.expires_at ?? null };
  }
  const ttl = opts.tempTtlSeconds ?? FILES_TEMP_TTL_SECONDS;
  const protection = await fileProtection(db, workspaceId, { id: fileId, data_json: row.data_json }, { sets: opts.sets });
  const cls = proposedClass(protection);
  // Legacy safety: a pre-0026 row (retention_class NULL) is never silently turned into a
  // temp file by ordinary activity (rename, new version, attach/detach). It stays legacy
  // until the explicit operator transition (files-migrate.ts) — except that it may be
  // upgraded to a non-expiring protected class (authored/artifact/pinned) on attach/pin.
  if (row.retention_class == null && cls === 'temp' && !opts.newFile) {
    return { changed: false, retention_class: null, expires_at: null };
  }
  const lastAccessed = opts.activity ? now : (row.last_accessed_at || now);
  // Expiry only ever applies to an attested temp file (ARCHITECTURE §6.1): the
  // eviction clock starts when the durable copy is confirmed, never before.
  const durable = Boolean(row.durable_at);
  const expiresAt = cls === 'temp'
    ? expiresAtFor('temp', opts.activity || !row.last_accessed_at ? now : lastAccessed, ttl, durable)
    : null;
  const nextData = { ...data };
  if (opts.clearExpired && cls !== 'temp') delete nextData.retention_state;
  if (opts.clearExpired && cls === 'temp') delete nextData.retention_state;
  const dataChanged = JSON.stringify(nextData) !== String(row.data_json || '{}');
  const same = row.retention_class === cls && (row.expires_at || null) === expiresAt
    && (!opts.activity || row.last_accessed_at === now) && !dataChanged;
  if (!same) {
    await run(db,
      `UPDATE obj_objects SET retention_class = ?, expires_at = ?, last_accessed_at = ?, data_json = ?
        WHERE id = ? AND workspace_id = ? AND kind = ?`,
      cls, expiresAt, lastAccessed, JSON.stringify(nextData), fileId, workspaceId, KINDS.file);
  }
  return { changed: !same, retention_class: cls, expires_at: expiresAt };
}

/**
 * Activity touch on read/download: throttled (default 1 h) write of last_accessed_at and,
 * for temp files, a refreshed expires_at = now + TTL. No-op for expired files.
 */
export async function touchFileActivity(db: any, workspaceId: string, row: any, opts: {
  now?: string; tempTtlSeconds?: number; touchSeconds?: number; force?: boolean;
} = {}): Promise<boolean> {
  if (!row || row.deleted_at) return false;
  const data = parseData(row);
  if (data.retention_state === 'expired' || row.status === 'expired') return false;
  const now = opts.now || new Date().toISOString();
  const nowMs = Date.parse(now);
  const last = row.last_accessed_at ? Date.parse(row.last_accessed_at) : NaN;
  const intervalMs = (opts.touchSeconds ?? FILES_ACCESS_TOUCH_SECONDS) * 1000;
  if (!opts.force && Number.isFinite(last) && nowMs - last < intervalMs) return false;
  const ttl = opts.tempTtlSeconds ?? FILES_TEMP_TTL_SECONDS;
  // Only an attested temp file has an expiry clock to reset; an unattested row
  // stays expires_at NULL even if a legacy trigger wrote a value.
  const expiresAt = row.retention_class === 'temp' && row.durable_at
    ? new Date(nowMs + Math.max(1, ttl) * 1000).toISOString()
    : null;
  await run(db,
    'UPDATE obj_objects SET last_accessed_at = ?, expires_at = ? WHERE id = ? AND workspace_id = ?',
    now, expiresAt, row.id, workspaceId);
  return true;
}

/**
 * Re-evaluate every file referenced by a Work session (inputs manifest, loose file ids,
 * outputs). Called when a session closes/cancels so pinned/produced files fall back to
 * their own class (temp with expires_at = close + TTL) once the execution is over.
 */
export async function reclassifyWorkSessionFiles(db: any, workspaceId: string, sessionData: any, env: any = null): Promise<number> {
  const ids = new Set<string>();
  const inputs = sessionData?.inputs && typeof sessionData.inputs === 'object' ? sessionData.inputs : null;
  for (const fid of (Array.isArray(inputs?.file_ids) ? inputs!.file_ids : [])) ids.add(String(fid));
  for (const e of (Array.isArray(inputs?.manifest) ? inputs!.manifest : [])) if (e?.file_id) ids.add(String(e.file_id));
  for (const o of (Array.isArray(sessionData?.outputs) ? sessionData.outputs : [])) if (o?.file_id) ids.add(String(o.file_id));
  if (!ids.size) return 0;
  const sets = await workReferenceSets(db, workspaceId);
  const now = new Date().toISOString();
  const ttl = tempTtlFrom(env);
  let changed = 0;
  for (const fileId of ids) {
    const res = await recomputeFileRetention(db, workspaceId, fileId, { now, tempTtlSeconds: ttl, sets, activity: false });
    if (res.changed) changed += 1;
  }
  return changed;
}
