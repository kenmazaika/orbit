// 0025_files.sql — the Files tables, indexes and schema pointer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeDb } from './d1-shim.mjs';

const SQL = readFileSync(new URL('../../migrations/objects/0025_files.sql', import.meta.url), 'utf8');

test('0025 creates the three files tables and advances the schema pointer', () => {
  const db = makeDb();
  const raw = db.raw;
  // The shim applies through the newest migration (0028); 0025's pointer is historical.
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0028');
  const tables = raw.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('obj_file_blobs','obj_file_versions','obj_artifact_files') ORDER BY name",
  ).all().map((r) => r.name);
  assert.deepEqual(tables, ['obj_artifact_files', 'obj_file_blobs', 'obj_file_versions']);
});

test('0025 indexes enforce blob dedupe, version identity and legacy back-fill uniqueness', () => {
  const db = makeDb();
  const raw = db.raw;
  const indexes = raw.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_obj_%' ORDER BY name",
  ).all().map((r) => r.name);
  for (const name of [
    'idx_obj_file_blobs_key', 'idx_obj_file_versions_file', 'idx_obj_file_versions_legacy',
    'idx_obj_artifact_files_artifact', 'idx_obj_artifact_files_file', 'idx_obj_artifact_files_legacy',
  ]) {
    assert.ok(indexes.includes(name), `missing index ${name}`);
  }
  const at = new Date().toISOString();
  raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_1', 'ws_a', '${'a'.repeat(64)}', 3, 'text/plain', 'r2', 'ws/ws_a/blobs/aa/x', ?)`).run(at);
  assert.throws(() => raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_2', 'ws_a', '${'a'.repeat(64)}', 3, 'text/plain', 'r2', 'ws/ws_a/blobs/aa/x', ?)`).run(at),
  /UNIQUE|constraint/i, 'identical bytes dedupe to one blob per workspace');
  // The same bytes in another workspace are a separate blob row.
  raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_3', 'ws_b', '${'a'.repeat(64)}', 3, 'text/plain', 'r2', 'ws/ws_b/blobs/aa/x', ?)`).run(at);

  // Version identity is per (file_id, version).
  raw.prepare(`INSERT INTO obj_file_versions (id, workspace_id, file_id, version, content_hash, size, mime, text, content, created_at)
    VALUES ('fver_1', 'ws_a', 'file_1', 1, 'h1', 1, 'text/plain', 1, 'x', ?)`).run(at);
  assert.throws(() => raw.prepare(`INSERT INTO obj_file_versions (id, workspace_id, file_id, version, content_hash, size, mime, text, content, created_at)
    VALUES ('fver_2', 'ws_a', 'file_1', 1, 'h2', 1, 'text/plain', 1, 'y', ?)`).run(at),
  /UNIQUE|constraint/i);

  // legacy_asset_id is unique where present (idempotent back-fill key).
  raw.prepare(`INSERT INTO obj_artifact_files (id, workspace_id, artifact_id, file_id, legacy_asset_id, created_at)
    VALUES ('afl_1', 'ws_a', 'art_1', 'file_1', 'asset_1', ?)`).run(at);
  assert.throws(() => raw.prepare(`INSERT INTO obj_artifact_files (id, workspace_id, artifact_id, file_id, legacy_asset_id, created_at)
    VALUES ('afl_2', 'ws_a', 'art_1', 'file_2', 'asset_1', ?)`).run(at),
  /UNIQUE|constraint/i);
});

test('0025 is additive and leaves legacy obj_assets rows and objects untouched', () => {
  const db = makeDb();
  const raw = db.raw;
  const at = new Date().toISOString();
  raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, title, status, data_json, created_at, updated_at)
    VALUES ('art_keep', 'ws_a', 'orbit.artifact', 'Keep', 'active', '{}', ?, ?)`).run(at, at);
  raw.prepare(`INSERT INTO obj_assets (id, workspace_id, object_id, filename, mime, size, data, created_at)
    VALUES ('asset_keep', 'ws_a', 'art_keep', 'a.png', 'image/png', 3, X'000102', ?)`).run(at);
  raw.exec(SQL); // re-applying the additive migration itself must be safe
  assert.equal(raw.prepare("SELECT COUNT(*) c FROM obj_assets WHERE id = 'asset_keep'").get().c, 1);
  assert.equal(raw.prepare("SELECT COUNT(*) c FROM obj_objects WHERE id = 'art_keep'").get().c, 1);
});
