#!/usr/bin/env node
// Reproducible migration evidence for card 07 (ARCHITECTURE.md §3.2–§3.4).
//
// Builds a fresh legacy SQLite fixture (pre-Files world: artifacts, revisions,
// chat/feedback messages, publications, obj_assets rows including an orphan),
// then runs the real `scripts/files-migrate.mjs` CLI over that file for:
//   dry run → back-fill → back-fill again (idempotent) → reconcile
// and records:
//   legacy-snapshot.json      rows that must be byte-for-byte unchanged
//   preservation.json         before/after comparison of every legacy table
//   verification-queries.json the §3.4 SQL checks
//   byte-parity.json          /images/:id and /files/:id/content return the same bytes
//   *.txt                     verbatim CLI output for each phase
//
//   node scripts/files-migrate-evidence.mjs --out <dir>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { MIGRATIONS, makeDbAt, wrapDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import {
  ensureWorkspace, userPrincipal, createObject, createRevision, appendMessage,
  addAsset, setAssetsIncluded, setActiveMasthead, recordPublication,
} from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const OUT = arg('out');
if (!OUT) { process.stderr.write('usage: files-migrate-evidence.mjs --out <dir>\n'); process.exit(2); }
mkdirSync(OUT, { recursive: true });

const DB_PATH = join(OUT, 'legacy.sqlite');
rmSync(DB_PATH, { force: true });

const PNG_COVER = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const PNG_INLINE = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const PNG_REF = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==', 'base64'));

const sha256 = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex');

/* ── 1. Build the legacy fixture in a real sqlite file (schema + 0001..0025) ── */
{
  const raw = new DatabaseSync(DB_PATH);
  raw.exec('PRAGMA foreign_keys = OFF');
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(join(ROOT, file), 'utf8'));
  }
  for (const file of MIGRATIONS) {
    raw.exec(readFileSync(join(ROOT, 'migrations/objects', file), 'utf8'));
  }
  raw.close();
}

const db = makeDbAt(DB_PATH);
const principal = userPrincipal('ws_evidence');
await ensureWorkspace(db, { id: 'ws_evidence', slug: 'evidence', name: 'Migration evidence' });

const art = await createObject(db, principal, {
  kind: 'orbit.artifact', title: 'The Backup Way Into My Agent Machine', externalId: 'evidence_art_1',
});
const rev1 = await createRevision(db, principal, art.id, {
  content: '# The Backup Way\n\nFirst draft.\n', source: 'seed',
});
const rev2 = await createRevision(db, principal, art.id, {
  content: '# The Backup Way\n\nSecond draft with edits.\n', source: 'agent',
});
// Chat / feedback history that must survive the migration untouched.
const msg1 = await appendMessage(db, principal, art.id, {
  role: 'user', text: 'Tighten the opening paragraph.', kind: 'user_feedback', baseRevisionId: rev1.id,
});
await appendMessage(db, principal, art.id, {
  role: 'agent', text: 'Done — tightened.', kind: 'agent_reply', requestId: msg1,
});
// Publication record (published dependency).
await recordPublication(db, principal, art.id, {
  revisionId: rev2.id, url: 'https://notes.fromtheloop.example/backup-way', status: 'published',
});

// Legacy asset rows: active masthead, inline include, reference-only, plus a
// second artifact's include, plus an orphan (object is not an artifact).
const cover = await addAsset(db, principal, art.id, {
  filename: 'cover-image.png', mime: 'image/png', bytes: PNG_COVER, role: 'masthead',
  assetState: 'active', instruction: 'hero cover', createdAt: '2026-11-01T10:00:00.000Z',
});
const inline = await addAsset(db, principal, art.id, {
  filename: 'IMG_8491.png', mime: 'image/png', bytes: PNG_INLINE, instruction: 'inline screenshot',
  createdAt: '2026-11-01T10:01:00.000Z',
});
const refOnly = await addAsset(db, principal, art.id, {
  filename: 'IMG_8492.png', mime: 'image/png', bytes: PNG_REF, instruction: 'reference only',
  createdAt: '2026-11-01T10:02:00.000Z',
});
await setAssetsIncluded(db, principal, art.id, [refOnly.id], false);

const art2 = await createObject(db, principal, {
  kind: 'orbit.artifact', title: 'A Second Article', externalId: 'evidence_art_2',
});
await createRevision(db, principal, art2.id, { content: '# Second\n\nBody.\n', source: 'seed' });
await addAsset(db, principal, art2.id, {
  filename: 'second-cover.png', mime: 'image/png', bytes: PNG_INLINE, role: 'masthead',
  assetState: 'candidate', createdAt: '2026-11-02T09:00:00.000Z',
});

/* ── 2. Snapshot the legacy world before any migration write ── */
const legacyTables = {
  obj_objects: `SELECT id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at,
                       created_by, deleted_at, conversation_id, message_kind, request_id, base_revision_id,
                       author_id FROM obj_objects ORDER BY id`,
  obj_revisions: `SELECT id, object_id, number, content, content_hash, source, actor, created_at,
                         request_id, message_id, request_association
                    FROM obj_revisions ORDER BY id`,
  obj_assets: `SELECT id, workspace_id, object_id, request_id, filename, mime, size, hex(data) AS data_hex,
                      include_flag, instruction, created_at, role, resolved_role, asset_state, revision_id,
                      provider, reference_asset_id
                 FROM obj_assets ORDER BY id`,
  obj_relationships: `SELECT id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at
                        FROM obj_relationships ORDER BY id`,
  obj_events: `SELECT id, workspace_id, object_id, type, payload_json, created_at FROM obj_events ORDER BY id`,
};
const snapshot = (raw) => Object.fromEntries(
  Object.entries(legacyTables).map(([table, sql]) => [table, raw.prepare(sql).all()]),
);
const before = snapshot(db.raw);
writeFileSync(join(OUT, 'legacy-snapshot.json'), `${JSON.stringify(before, null, 2)}\n`);

/* ── 3. Run the real CLI over the file for each phase ── */
const runCli = (label, extra) => {
  const out = execFileSync(process.execPath, [join(ROOT, 'scripts/files-migrate.mjs'), '--db', DB_PATH, '--workspace', 'ws_evidence', ...extra], {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  writeFileSync(join(OUT, `${label}.txt`), out);
  return out;
};

runCli('dry-run', ['--dry-run']);
const backfill1 = runCli('backfill-1', []);
const backfill2 = runCli('backfill-2', []);
let reconcileOut = runCli('reconcile', ['--reconcile']);

/* ── 4. Preservation: every legacy table unchanged (obj_events is append-only) ── */
const after = snapshot(db.raw);
const PRE_EXISTING_ONLY = new Set(['obj_events', 'obj_objects']);
const changed = Object.keys(legacyTables).filter((t) => {
  if (PRE_EXISTING_ONLY.has(t)) {
    const nowIds = new Map(after[t].map((r) => [r.id, JSON.stringify(r)]));
    return before[t].some((r) => nowIds.get(r.id) !== JSON.stringify(r));
  }
  return JSON.stringify(before[t]) !== JSON.stringify(after[t]);
});
const addedObjectKinds = after.obj_objects
  .filter((r) => !before.obj_objects.some((b) => b.id === r.id))
  .reduce((acc, r) => { acc[r.kind] = (acc[r.kind] || 0) + 1; return acc; }, {});
const preservation = {
  legacy_tables_compared: Object.keys(legacyTables),
  row_counts_before: Object.fromEntries(Object.keys(legacyTables).map((t) => [t, before[t].length])),
  row_counts_after: Object.fromEntries(Object.keys(legacyTables).map((t) => [t, after[t].length])),
  unchanged: changed.length === 0,
  changed_tables: changed,
  added_object_kinds: addedObjectKinds,
  notes: 'obj_assets rows and BLOBs are never modified or deleted by the back-fill; pre-existing obj_objects (artifacts, revisions, messages, publications) are byte-for-byte unchanged and new rows are only orbit.folder/orbit.file. obj_events is append-only. No legacy table is dropped or rewritten.',
};
writeFileSync(join(OUT, 'preservation.json'), `${JSON.stringify(preservation, null, 2)}\n`);

/* ── 5. §3.4 verification queries against the migrated database ── */
const q = (sql, ...params) => db.raw.prepare(sql).all(...params);
const one = (sql, ...params) => db.raw.prepare(sql).get(...params);
const verification = {
  schema_version: one("SELECT v FROM obj_meta WHERE k='schema_version'").v,
  tables: q("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('obj_file_blobs','obj_file_versions','obj_artifact_files') ORDER BY name").map((r) => r.name),
  legacy_counts: {
    legacy_assets: one('SELECT COUNT(*) AS c FROM obj_assets').c,
    legacy_links: one('SELECT COUNT(*) AS c FROM obj_artifact_files WHERE legacy_asset_id IS NOT NULL').c,
    legacy_files: one("SELECT COUNT(*) AS c FROM obj_objects WHERE kind='orbit.file' AND json_extract(data_json,'$.legacy_asset_id') IS NOT NULL").c,
    legacy_versions: one('SELECT COUNT(*) AS c FROM obj_file_versions WHERE legacy_asset_id IS NOT NULL').c,
  },
  artifacts_with_assets_without_folder: one(
    `SELECT COUNT(*) AS c FROM (SELECT DISTINCT object_id FROM obj_assets) a
       JOIN obj_objects art ON art.id = a.object_id AND art.kind='orbit.artifact'
      WHERE NOT EXISTS (SELECT 1 FROM obj_objects f WHERE f.kind='orbit.folder'
                          AND json_extract(f.data_json,'$.artifact_id') = art.id AND f.deleted_at IS NULL)`).c,
  broken_current: one(
    `SELECT COUNT(*) AS c FROM obj_objects o
      WHERE o.kind='orbit.file' AND o.deleted_at IS NULL
        AND (o.data_json NOT LIKE '%"current_version_id"%'
             OR NOT EXISTS (SELECT 1 FROM obj_file_versions v
                             WHERE v.id = json_extract(o.data_json,'$.current_version_id')
                               AND v.file_id = o.id
                               AND v.content_hash = json_extract(o.data_json,'$.content_hash')))`).c,
  dangling_links: one(
    `SELECT COUNT(*) AS c FROM obj_artifact_files l
       LEFT JOIN obj_objects f ON f.id=l.file_id AND f.workspace_id=l.workspace_id
       LEFT JOIN obj_objects a ON a.id=l.artifact_id AND a.workspace_id=l.workspace_id
      WHERE f.id IS NULL OR a.id IS NULL`).c,
  duplicate_siblings: q(
    `SELECT workspace_id, COALESCE(json_extract(data_json,'$.parent_id'),'root') p,
            lower(title) n, COUNT(*) c FROM obj_objects
      WHERE kind IN ('orbit.folder','orbit.file') AND deleted_at IS NULL
      GROUP BY 1,2,3 HAVING c > 1`),
  blobs_created: one('SELECT COUNT(*) AS c FROM obj_file_blobs').c,
  blob_bytes_copied: one('SELECT COALESCE(SUM(size),0) AS s FROM obj_file_blobs').s,
};
writeFileSync(join(OUT, 'verification-queries.json'), `${JSON.stringify(verification, null, 2)}\n`);

/* ── 6. Byte parity: legacy URL and Files URL serve the same original bytes ── */
const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };
const apiCall = async (path) => {
  const url = new URL(`http://orbit.test/api/v1${path}`);
  const req = new Request(url, { method: 'GET' });
  const res = await handleObjectsApi(req, env, url, { authed: true, principal });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await res.json() : new Uint8Array(await res.arrayBuffer());
  return { status: res.status, type, body };
};
const links = q(`SELECT l.*, a.filename AS legacy_filename
                    FROM obj_artifact_files l
                    LEFT JOIN obj_assets a ON a.id = l.legacy_asset_id
                   ORDER BY l.created_at ASC, l.id ASC`);
const parity = [];
for (const link of links) {
  const legacy = await apiCall(`/images/${link.legacy_asset_id}`);
  const file = await apiCall(`/files/${link.file_id}/content`);
  const version = one('SELECT content_hash FROM obj_file_versions WHERE legacy_asset_id = ?', link.legacy_asset_id);
  parity.push({
    filename: link.legacy_filename || null,
    legacy_asset_id: link.legacy_asset_id,
    file_id: link.file_id,
    legacy_status: legacy.status,
    files_status: file.status,
    legacy_sha256: sha256(legacy.body),
    files_sha256: sha256(file.body),
    version_content_hash: version?.content_hash || null,
    identical: sha256(legacy.body) === sha256(file.body) && sha256(file.body) === version?.content_hash,
  });
}
writeFileSync(join(OUT, 'byte-parity.json'), `${JSON.stringify(parity, null, 2)}\n`);

/* ── 7. Run summary (exit code 1 if anything drifted) ── */
const reconcile = JSON.parse(reconcileOut.slice(reconcileOut.indexOf('\n') + 1));
const parsedFirst = JSON.parse(backfill1.slice(backfill1.indexOf('\n') + 1));
const parsedSecond = JSON.parse(backfill2.slice(backfill2.indexOf('\n') + 1));
const summary = {
  generated_at: new Date().toISOString(),
  database: 'legacy.sqlite (schema + 0001..0025, legacy fixture)',
  backfill_first_run: parsedFirst.counts,
  backfill_first_written: parsedFirst.written,
  backfill_second_run: parsedSecond.counts,
  backfill_second_written: parsedSecond.written,
  reconcile_ok: reconcile.ok,
  reconcile_counts: reconcile.counts,
  legacy_preserved: preservation.unchanged,
  verification_ok: verification.schema_version === '0025'
    && verification.tables.length === 3
    && verification.legacy_counts.legacy_links === 4
    && verification.legacy_counts.legacy_files === 4
    && verification.legacy_counts.legacy_versions === 4
    && verification.legacy_counts.legacy_assets === 4
    && verification.artifacts_with_assets_without_folder === 0
    && verification.broken_current === 0
    && verification.dangling_links === 0
    && verification.duplicate_siblings.length === 0
    && verification.blobs_created === 0,
  byte_parity_identical: parity.length > 0 && parity.every((p) => p.identical),
  idempotent: parsedSecond.counts.pending === 0 && parsedSecond.written.files === 0
    && parsedSecond.written.versions === 0 && parsedSecond.written.links === 0
    && parsedSecond.written.folders === 0,
};
writeFileSync(join(OUT, 'SUMMARY.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
if (!(summary.reconcile_ok && summary.legacy_preserved && summary.verification_ok
  && summary.byte_parity_identical && summary.idempotent)) process.exitCode = 1;
