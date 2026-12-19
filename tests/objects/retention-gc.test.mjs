// File retention + garbage collection (ARCHITECTURE §5, card G10).
//
// Covers: retention classes on create/attach/detach, immediate logical delete with
// prompt blob cleanup, unreferenced-blob collection (shared blobs, artifact links,
// Work manifests, live executions), temp expiry (accelerated TTL via
// ORBIT_FILES_TEMP_TTL_SECONDS, never a real 7-day wait), expiry ordering + bounds,
// activity touch, tombstone window, legacy audit/apply transition, GC summary and
// rate-limit/reservation pruning. Never touches production storage: in-memory D1
// shim + blob store double only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, uploadForm, attestRow } from './files-harness.mjs';
import { createObject, createRevision } from '../../worker/objects/service.ts';
import { runFilesGc } from '../../worker/objects/files-gc.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6, 5, 4, 3, 2]);

function bytes(n, seed) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (i * 31 + seed * 17 + 7) % 256;
  return out;
}

const count = (db, table, where = '', ...args) =>
  Number(db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get(...args).c);

const fileRow = (db, id) => db.raw.prepare('SELECT * FROM obj_objects WHERE id = ?').get(id);

async function newArtifact(db) {
  const p = { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] };
  const art = await createObject(db, p, { kind: 'orbit.artifact', title: 'Retention test', externalId: `art_${Math.random().toString(16).slice(2, 10)}` });
  await createRevision(db, p, art.id, { content: '# Doc\n\nBody.\n', source: 'seed' });
  return art;
}

async function insertWork(db, { id, state = 'working', fileIds = [], outputIds = [], manifest = [] }) {
  const now = new Date().toISOString();
  const data = {
    state,
    inputs: {
      folders: [], file_ids: fileIds, manifest,
      manifest_hash: 'h', captured_at: now, frozen_at: now, frozen_by_action_id: null,
    },
    outputs: outputIds.map((fid) => ({ file_id: fid, path: `/x/${fid}`, filename: 'x', version_id: null, content_hash: null, size: 1, mime: 'application/octet-stream', action_id: null, at: now })),
  };
  db.raw.prepare(
    `INSERT INTO obj_objects (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by)
     VALUES (?, 'ws_files', 'orbit.work', ?, ?, 'Work', 'active', ?, ?, ?, 'ken')`,
  ).run(id, id, id, JSON.stringify(data), now, now);
  return data;
}

function manifestEntry(file, version) {
  return {
    path: `/${file.filename}`, file_id: file.id, version_id: version.id,
    content_hash: version.content_hash, size: version.size, mime: version.mime, folder_id: file.folder_id,
  };
}

// ------------------------------------------------------------------ classes ---

test('new files get a retention class: authored markdown/text never expire, binaries are temp with a 7-day default expiry', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'Docs');
  const md = await mkText(call, folder.id, 'notes.md', '# Notes');
  assert.equal(md.file.retention_class, 'authored');
  assert.equal(md.file.expires_at, null);
  assert.equal(md.file.retention_state, 'active');
  assert.equal(md.file.content_available, true);

  const txt = await mkText(call, folder.id, 'data.csv', 'a,b\n1,2\n', 'text/csv');
  assert.equal(txt.file.retention_class, 'authored');

  const pdf = await mkBinary(call, folder.id, 'report.pdf', bytes(64, 1), 'application/pdf');
  assert.equal(pdf.file.retention_class, 'temp');
  assert.equal(pdf.file.expires_at, null, 'unattested temp file has no expiry');
  assert.equal(pdf.file.durable, false);
  // Attesting (durable copy confirmed by a bridge) arms the eviction clock.
  const attested = await attestRow(call, db, pdf.file.id);
  assert.ok(attested.file.expires_at, 'attested temp file has expires_at');
  const ttlMs = Date.parse(attested.file.expires_at) - Date.now();
  assert.ok(ttlMs > 6.9 * 24 * 3600 * 1000 && ttlMs <= 7 * 24 * 3600 * 1000 + 5000, 'default TTL is 7 days');

  const img = await mkBinary(call, folder.id, 'shot.png', PNG, 'image/png');
  assert.equal(img.file.retention_class, 'temp');
  assert.equal(img.file.expires_at, null);

  // Env accelerates the TTL for tests.
  const acc = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const f2 = await mkFolder(acc.call, 'Fast');
  const fast = await mkBinary(acc.call, f2.id, 'quick.bin', bytes(10, 2), 'application/octet-stream');
  assert.equal(fast.file.retention_class, 'temp');
  const fastAttested = await attestRow(acc.call, acc.db, fast.file.id);
  const delta = Date.parse(fastAttested.file.expires_at) - Date.now();
  assert.ok(delta > 0 && delta <= 3000, `accelerated TTL applied (got ${delta} ms)`);
  assert.equal(count(db, 'obj_file_blobs'), 2, 'two binary blobs stored');
});

test('artifact attachment protects, detach returns the file to temp with a fresh expiry', async () => {
  const { db, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'Shots');
  const img = await mkBinary(call, folder.id, 'hero.png', PNG, 'image/png');
  assert.equal(img.file.retention_class, 'temp');
  await attestRow(call, db, img.file.id);

  const attached = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  assert.equal(attached.status, 201);
  let f = (await call(`/files/${img.file.id}`)).json.file;
  assert.equal(f.retention_class, 'artifact');
  assert.equal(f.expires_at, null);

  // Detaching: an attested file returns to temp, expiry = now + TTL.
  const det = await call(`/artifacts/${art.id}/files/${img.file.id}`, { method: 'DELETE' });
  assert.equal(det.status, 200);
  f = (await call(`/files/${img.file.id}`)).json.file;
  assert.equal(f.retention_class, 'temp');
  assert.ok(f.expires_at);
  assert.ok(Date.parse(f.expires_at) > Date.now() + 3500 * 1000, 'detach sets expiry = now + TTL');
});

// ----------------------------------------------------------------- deletion ---

test('delete is immediate: unreferenced blob is freed right away, shared blobs and live files keep theirs', async () => {
  const { db, blobs, call } = await stack();
  const folder = await mkFolder(call, 'Transfer');

  const solo = await mkBinary(call, folder.id, 'solo.bin', bytes(32, 3), 'application/octet-stream');
  assert.equal(blobs.blobs.size, 1);
  const del = await call(`/files/${solo.file.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(blobs.blobs.size, 0, 'blob freed immediately on delete');
  assert.equal(count(db, 'obj_file_blobs'), 0);
  assert.equal(count(db, 'obj_file_versions'), 1, 'version metadata stays until the tombstone window');
  // Storage counters were decremented by the prompt cleanup.
  const usage = db.raw.prepare("SELECT bytes_used FROM obj_storage_usage WHERE scope_type='install' AND scope_id='install'").get();
  assert.equal(Number(usage.bytes_used), 0);

  // Two files, identical bytes → one shared blob; deleting one keeps the bytes.
  const bytesShared = bytes(40, 4);
  const a = await mkBinary(call, folder.id, 'a.bin', bytesShared, 'application/octet-stream');
  const b = await mkBinary(call, folder.id, 'b.bin', bytesShared, 'application/octet-stream');
  assert.equal(count(db, 'obj_file_blobs'), 1, 'content-addressed dedupe: one blob row');
  await call(`/files/${a.file.id}`, { method: 'DELETE' });
  assert.equal(count(db, 'obj_file_blobs'), 1, 'shared blob kept while the other file is live');
  assert.equal((await call(`/files/${b.file.id}/content`)).status, 200);
  await call(`/files/${b.file.id}`, { method: 'DELETE' });
  assert.equal(count(db, 'obj_file_blobs'), 0, 'last referencing file deleted → blob freed');
  assert.equal(blobs.blobs.size, 0);
});

test('folder delete frees the blobs of its files; shared blobs survive', async () => {
  const { db, blobs, call } = await stack();
  const folder = await mkFolder(call, 'Sprint');
  const shared = bytes(24, 5);
  const bin = await mkBinary(call, folder.id, 'shot.bin', shared, 'application/octet-stream');
  await mkText(call, folder.id, 'notes.md', 'authored');
  const elsewhere = await mkBinary(call, null, 'keep.bin', shared, 'application/octet-stream');
  assert.equal(count(db, 'obj_file_blobs'), 1);

  const del = await call(`/folders/${folder.id}?recursive=1`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(count(db, 'obj_file_blobs'), 1, 'blob shared with the root file is kept');
  assert.equal(blobs.blobs.size, 1);
  await call(`/files/${elsewhere.file.id}`, { method: 'DELETE' });
  assert.equal(count(db, 'obj_file_blobs'), 0);
  assert.equal(bin.file.id.length > 0, true);
});

test('restore is gone: 410 restore_removed on files and folders; UI-facing 30-day claim removed', async () => {
  const { call } = await stack();
  const f = await mkBinary(call, null, 'x.bin', bytes(8, 6), 'application/octet-stream');
  await call(`/files/${f.file.id}`, { method: 'DELETE' });
  const r1 = await call(`/files/${f.file.id}/restore`, { method: 'POST' });
  assert.equal(r1.status, 410);
  assert.equal(r1.json.error, 'restore_removed');
  const folder = await mkFolder(call, 'F');
  await call(`/folders/${folder.id}`, { method: 'DELETE' });
  const r2 = await call(`/folders/${folder.id}/restore`, { method: 'POST' });
  assert.equal(r2.status, 410);
  assert.equal(r2.json.error, 'restore_removed');
});

// ------------------------------------------------------------------- expiry ---

test('GC expires a due temp file: blob_missing_at, retention_state=expired, file.expired event, 202 rehydrate on content, metadata kept', async () => {
  const { db, blobs, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const folder = await mkFolder(call, 'Temp');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(100, 7), 'application/pdf');
  const attested = await attestRow(call, db, f.file.id);
  const before = Date.parse(attested.file.expires_at);
  assert.equal(count(db, 'obj_file_blobs'), 1);

  // Before the TTL passes: nothing expires.
  const early = await runFilesGc(db, env, { now: new Date(before - 1000).toISOString() });
  assert.equal(early.files_expired, 0);
  assert.equal(count(db, 'obj_file_blobs'), 1);

  const now = new Date(before + 1000).toISOString();
  const summary = await runFilesGc(db, env, { now });
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.blobs_deleted, 1);
  assert.equal(summary.bytes_freed, 100);
  assert.equal(summary.scope, 'install');
  assert.equal(summary.dry_run, false);

  const row = fileRow(db, f.file.id);
  assert.equal(JSON.parse(row.data_json).retention_state, 'expired');
  assert.equal(row.retention_class, 'temp');
  const version = db.raw.prepare('SELECT blob_missing_at FROM obj_file_versions WHERE file_id = ?').get(f.file.id);
  assert.ok(version.blob_missing_at, 'current version binary marked missing');
  assert.equal(count(db, 'obj_file_blobs'), 0);
  assert.equal(blobs.blobs.size, 0);
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.expired' AND object_id = ?", f.file.id), 1);
  assert.equal(count(db, 'obj_objects', "WHERE id = ?", f.file.id), 1, 'metadata row kept');

  // Metadata stays readable; content is 202 rehydrating (C04: durable-evicted files
  // are retrieved on demand instead of 410); revisions still list.
  const meta = await call(`/files/${f.file.id}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.json.file.retention_state, 'expired');
  assert.equal(meta.json.file.state, 'evicted');
  assert.equal(meta.json.file.retrieval, 'on_demand');
  assert.equal(meta.json.file.content_available, false);
  assert.ok(meta.json.file.expires_at);
  const content = await call(`/files/${f.file.id}/content`);
  assert.equal(content.status, 202);
  assert.equal(content.json.error, 'rehydrating');
  assert.equal(content.json.state, 'rehydrating');
  assert.equal(count(db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 1);
  assert.equal((await call(`/files/${f.file.id}/revisions`)).status, 200);

  // Re-running GC is a no-op (no double expiry, no double event).
  const again = await runFilesGc(db, env, { now });
  assert.equal(again.files_expired, 0);
  assert.equal(again.blobs_deleted, 0);
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.expired'"), 1);
});

test('GC expiry is bounded and ordered by expires_at; dryRun reports without writing', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '10' });
  const folder = await mkFolder(call, 'Temp');
  const f1 = await mkBinary(call, folder.id, 'a.bin', bytes(10, 11), 'application/octet-stream');
  const f2 = await mkBinary(call, folder.id, 'b.bin', bytes(11, 12), 'application/octet-stream');
  const f3 = await mkBinary(call, folder.id, 'c.bin', bytes(12, 13), 'application/octet-stream');
  // Only attested temp files can expire, so attest all three first.
  await attestRow(call, db, f1.file.id);
  await attestRow(call, db, f2.file.id);
  await attestRow(call, db, f3.file.id);
  // Deterministic, ordered expiries: a < b < c.
  const base = Date.now() + 100_000;
  const set = (id, offset) => db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?')
    .run(new Date(base + offset).toISOString(), id);
  set(f1.file.id, 0); set(f2.file.id, 1000); set(f3.file.id, 2000);
  const now = new Date(base + 5000).toISOString();

  const dry = await runFilesGc(db, env, { now, limit: 2, dryRun: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.files_expired, 2);
  assert.equal(dry.blobs_deleted, 2);
  assert.equal(count(db, 'obj_file_blobs'), 3, 'dry run removes nothing');
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.expired'"), 0);
  assert.equal(count(db, 'obj_meta', "WHERE k = 'gc:last_run'"), 0);

  const run1 = await runFilesGc(db, env, { now, limit: 2 });
  assert.equal(run1.files_expired, 2, 'bounded to 2 (oldest first)');
  assert.equal(fileRow(db, f1.file.id).data_json.includes('expired'), true);
  assert.equal(fileRow(db, f2.file.id).data_json.includes('expired'), true);
  assert.equal(fileRow(db, f3.file.id).data_json.includes('expired'), false);
  const run2 = await runFilesGc(db, env, { now, limit: 2 });
  assert.equal(run2.files_expired, 1);
  assert.equal(fileRow(db, f3.file.id).data_json.includes('expired'), true);
  assert.equal(count(db, 'obj_file_blobs'), 0);
});

test('class exemptions: authored, artifact-attached, Work-pinned, live Work output and legacy rows never expire', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '1' });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'Keep');
  const authored = await mkText(call, folder.id, 'doc.md', '# stays');
  const attached = await mkBinary(call, folder.id, 'attached.png', PNG, 'image/png');
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [attached.file.id] } });
  const pinned = await mkBinary(call, folder.id, 'pinned.bin', bytes(20, 21), 'application/octet-stream');
  const produced = await mkBinary(call, folder.id, 'produced.bin', bytes(21, 22), 'application/octet-stream');
  await insertWork(db, {
    id: 'work_pin', state: 'working',
    manifest: [manifestEntry(pinned.file, pinned.version)],
    outputIds: [produced.file.id],
  });
  // Recompute produced retention by simulating recordWorkOutputs state: produced_by_work
  db.raw.prepare("UPDATE obj_objects SET data_json = json_set(data_json, '$.produced_by_work', 'work_pin') WHERE id = ?").run(produced.file.id);
  const { recomputeFileRetention } = await import('../../worker/objects/files-retention.ts');
  await recomputeFileRetention(db, 'ws_files', pinned.file.id, { activity: true });
  await recomputeFileRetention(db, 'ws_files', produced.file.id, { activity: true });
  // A legacy row: pre-0026 file (retention_class NULL, expires_at NULL).
  const legacy = await mkBinary(call, folder.id, 'legacy.bin', bytes(22, 23), 'application/octet-stream');
  db.raw.prepare('UPDATE obj_objects SET retention_class = NULL, expires_at = NULL WHERE id = ?').run(legacy.file.id);
  // A plain (attested) temp file to prove the sweep still runs.
  const temp = await mkBinary(call, folder.id, 'temp.bin', bytes(23, 24), 'application/octet-stream');
  await attestRow(call, db, temp.file.id);

  const pinnedView = (await call(`/files/${pinned.file.id}`)).json.file;
  assert.equal(pinnedView.retention_class, 'pinned');
  assert.equal(pinnedView.expires_at, null);
  const producedView = (await call(`/files/${produced.file.id}`)).json.file;
  assert.equal(producedView.retention_class, 'pinned');
  assert.equal(producedView.expires_at, null);
  const legacyView = (await call(`/files/${legacy.file.id}`)).json.file;
  assert.equal(legacyView.retention_class, 'legacy');
  assert.equal(legacyView.expires_at, null);

  const now = new Date(Date.now() + 60_000).toISOString();
  const summary = await runFilesGc(db, env, { now });
  assert.equal(summary.files_expired, 1, 'only the plain temp file expires');
  assert.equal(fileRow(db, temp.file.id).data_json.includes('expired'), true);
  for (const id of [authored.file.id, attached.file.id, pinned.file.id, produced.file.id, legacy.file.id]) {
    const row = fileRow(db, id);
    assert.ok(row, 'row survives');
    assert.equal(JSON.parse(row.data_json).retention_state === 'expired', false, `${id} did not expire`);
    assert.equal(row.expires_at, null);
  }
  // Protected blobs were not collected.
  assert.equal(count(db, 'obj_file_blobs'), 4, 'authored has no blob; attached/pinned/produced/legacy blobs kept');
  assert.equal((await call(`/files/${pinned.file.id}/content?version=${pinned.version.id}`)).status, 200);
});

test('GC defensively re-classifies a due temp file that became protected instead of expiring it', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'Race');
  const img = await mkBinary(call, folder.id, 'late.png', PNG, 'image/png');
  await attestRow(call, db, img.file.id);
  // Force the row back to temp with an already-passed expiry, then attach it.
  db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 5000).toISOString(), img.file.id);
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  // Simulate a stale class (the attach happened while the row was temp in an old writer).
  db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 5000).toISOString(), img.file.id);
  const now = new Date(Date.now() + 60_000).toISOString();
  const summary = await runFilesGc(db, env, { now });
  assert.equal(summary.files_expired, 0);
  assert.equal(summary.files_reclassified, 1);
  assert.equal(summary.blobs_deleted, 0);
  const row = fileRow(db, img.file.id);
  assert.equal(row.retention_class, 'artifact');
  assert.equal(row.expires_at, null);
  assert.equal(count(db, 'obj_file_blobs'), 1);
  assert.equal((await call(`/files/${img.file.id}/content`)).status, 200);
});

test('blob collection protects Work-pinned versions and live-execution inputs even when the file was deleted', async () => {
  const { db, blobs, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2', ORBIT_FILES_TOMBSTONE_HOURS: '1' });
  const folder = await mkFolder(call, 'Pinned');
  const pinned = await mkBinary(call, folder.id, 'input.png', PNG, 'image/png');
  const liveOnly = await mkBinary(call, folder.id, 'live.png', bytes(30, 30), 'image/png');
  await insertWork(db, { id: 'work_keep', state: 'working', fileIds: [liveOnly.file.id], manifest: [manifestEntry(pinned.file, pinned.version)] });

  await call(`/files/${pinned.file.id}`, { method: 'DELETE' });
  await call(`/files/${liveOnly.file.id}`, { method: 'DELETE' });
  assert.equal(count(db, 'obj_file_blobs'), 2, 'delete cleanup respects Work protection');
  assert.equal(blobs.blobs.size, 2);

  const now = new Date(Date.now() + 3600 * 1000).toISOString();
  const summary = await runFilesGc(db, env, { now });
  assert.equal(summary.blobs_deleted, 0, 'neither pinned nor live-execution blob is collectable');
  assert.equal(count(db, 'obj_file_blobs'), 2);

  // Close the session (completed): recorded input stays pinned, but the produced/output
  // file falls back to temp with expiry = close + TTL; only then can its blob be freed.
  await call('/work/work_keep/close', { method: 'POST' });
  const after = await call(`/files/${liveOnly.file.id}`, { headers: {} });
  assert.equal(after.status, 404, 'deleted tombstone stays hidden');
  // Run GC after the close+TTL window: the live-execution-only file's blob is collectable
  // once the tombstone ages past the window (its file is deleted, no manifest pin).
  const afterClose = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const gc2 = await runFilesGc(db, env, { now: afterClose });
  assert.equal(gc2.blobs_deleted, 1, 'live-only blob freed after the session closed (tombstone window passed)');
  assert.equal(gc2.tombstones_deleted, 1, 'its tombstone row is hard-deleted');
  assert.equal(count(db, 'obj_file_blobs'), 1, 'manifest-pinned blob stays');
  assert.equal(fileRow(db, pinned.file.id) !== undefined, true);
});

test('Work close reclassifies a produced file to temp with expiry = close + TTL', async () => {
  const { db, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const folder = await mkFolder(call, 'Out');
  const out = await mkBinary(call, folder.id, 'out.bin', bytes(18, 41), 'application/octet-stream');
  // Attested before pinning so the reclassify-to-temp step arms its expiry clock.
  await attestRow(call, db, out.file.id);
  // Simulate an output recorded by a live session.
  await insertWork(db, { id: 'work_out', state: 'working', outputIds: [out.file.id] });
  db.raw.prepare("UPDATE obj_objects SET data_json = json_set(data_json, '$.produced_by_work', 'work_out') WHERE id = ?").run(out.file.id);
  const { recomputeFileRetention } = await import('../../worker/objects/files-retention.ts');
  await recomputeFileRetention(db, 'ws_files', out.file.id, { activity: true });
  assert.equal((await call(`/files/${out.file.id}`)).json.file.retention_class, 'pinned');
  assert.equal((await call(`/files/${out.file.id}`)).json.file.expires_at, null);

  const closed = await call('/work/work_out/close', { method: 'POST' });
  assert.equal(closed.status, 401 <= 200 ? 200 : 200);
  const f = (await call(`/files/${out.file.id}`)).json.file;
  assert.equal(f.retention_class, 'temp');
  assert.ok(f.expires_at);
  assert.ok(Date.parse(f.expires_at) > Date.now(), 'expiry is close + TTL');
});

// ----------------------------------------------------------------- activity ---

test('reading content extends a temp file expiry (throttled) and rename/move refreshes activity', async () => {
  const { db, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '600' });
  const folder = await mkFolder(call, 'Reads');
  const f = await mkBinary(call, folder.id, 'file.bin', bytes(12, 51), 'application/octet-stream');
  await attestRow(call, db, f.file.id);
  const originalExpiry = fileRow(db, f.file.id).expires_at;

  // Backdate last_accessed_at past the 1 h throttle and pull the expiry in (still in the future).
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const soonExpiry = new Date(Date.now() + 120_000).toISOString();
  db.raw.prepare('UPDATE obj_objects SET last_accessed_at = ?, expires_at = ? WHERE id = ?').run(twoHoursAgo, soonExpiry, f.file.id);

  const read = await call(`/files/${f.file.id}/content`);
  assert.equal(read.status, 200);
  const afterRead = fileRow(db, f.file.id);
  assert.ok(Date.parse(afterRead.expires_at) > Date.parse(soonExpiry) + 300 * 1000, 'content read refreshed expires_at = now + TTL');
  assert.ok(Date.parse(afterRead.last_accessed_at) > Date.now() - 5000);

  // Second read inside the throttle window does not rewrite last_accessed_at.
  const firstAccess = afterRead.last_accessed_at;
  const read2 = await call(`/files/${f.file.id}/content`);
  assert.equal(read2.status, 200);
  assert.equal(fileRow(db, f.file.id).last_accessed_at, firstAccess, 'throttled: no write inside 1 h');

  // Rename is activity too.
  db.raw.prepare('UPDATE obj_objects SET last_accessed_at = ? WHERE id = ?').run(twoHoursAgo, f.file.id);
  const renamed = await call(`/files/${f.file.id}`, { method: 'PATCH', body: { filename: 'renamed.bin' } });
  assert.equal(renamed.status, 200);
  assert.ok(Date.parse(fileRow(db, f.file.id).last_accessed_at) > Date.now() - 5000, 'rename touched activity');
  assert.ok(originalExpiry);
});

test('reading an evicted file is 202 rehydrating and does not resurrect or extend it', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const f = await mkBinary(call, null, 'gone.bin', bytes(15, 61), 'application/octet-stream');
  await attestRow(call, db, f.file.id);
  const later = new Date(Date.now() + 60_000).toISOString();
  await runFilesGc(db, env, { now: later });
  const before = fileRow(db, f.file.id);
  const res = await call(`/files/${f.file.id}/content`);
  assert.equal(res.status, 202);
  assert.equal(res.json.error, 'rehydrating');
  const after = fileRow(db, f.file.id);
  assert.equal(after.expires_at, before.expires_at);
  assert.equal(after.last_accessed_at, before.last_accessed_at);
  // An unattested expired file keeps the legacy 410 behaviour and no job.
  const legacy = await mkBinary(call, null, 'legacy.bin', bytes(9, 62), 'application/octet-stream');
  db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ?, data_json = json_set(data_json, '$.retention_state', 'expired') WHERE id = ?")
    .run('2020-01-01T00:00:00.000Z', legacy.file.id);
  db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE file_id = ?').run(later, legacy.file.id);
  const legacyRes = await call(`/files/${legacy.file.id}/content`);
  assert.equal(legacyRes.status, 410);
  assert.equal(legacyRes.json.error, 'file_expired');
  assert.equal(count(db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", legacy.file.id), 0);
});

// ---------------------------------------------------------------- tombstones ---

test('tombstone rows are hard-deleted after the window unless a live artifact link or Work manifest references them', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TOMBSTONE_HOURS: '1' });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'T');
  const plain = await mkBinary(call, folder.id, 'plain.bin', bytes(10, 71), 'application/octet-stream');
  const linked = await mkBinary(call, folder.id, 'linked.png', PNG, 'image/png');
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [linked.file.id] } });
  const pinned = await mkBinary(call, folder.id, 'pinned.bin', bytes(11, 72), 'application/octet-stream');
  await insertWork(db, { id: 'work_tomb', state: 'working', manifest: [manifestEntry(pinned.file, pinned.version)] });

  await call(`/files/${plain.file.id}`, { method: 'DELETE' });
  await call(`/files/${linked.file.id}`, { method: 'DELETE' });
  await call(`/files/${pinned.file.id}`, { method: 'DELETE' });

  const now = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const summary = await runFilesGc(db, env, { now });
  assert.equal(summary.tombstones_deleted, 1, 'only the unreferenced tombstone is hard-deleted');
  assert.equal(count(db, 'obj_objects', 'WHERE id = ?', plain.file.id), 0);
  assert.equal(count(db, 'obj_file_versions', 'WHERE file_id = ?', plain.file.id), 0);
  assert.equal(count(db, 'obj_objects', 'WHERE id = ?', linked.file.id), 1, 'artifact-linked tombstone kept');
  assert.equal(count(db, 'obj_objects', 'WHERE id = ?', pinned.file.id), 1, 'Work-pinned tombstone kept');
  // The artifact projection still reports the deleted link (no dangling attachment).
  const listed = await call(`/artifacts/${art.id}/files`);
  const att = listed.json.attachments.find((a) => a.file_id === linked.file.id);
  assert.equal(att.file_deleted, true);
  assert.equal(att.url, null);
  // A deleted folder with children still present is kept; once empty it is removed.
  const sub = await mkFolder(call, 'Empty');
  await call(`/folders/${sub.id}`, { method: 'DELETE' });
  db.raw.prepare('UPDATE obj_objects SET deleted_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 3600 * 1000).toISOString(), sub.id);
  const gc2 = await runFilesGc(db, env, { now });
  assert.equal(gc2.tombstones_deleted, 1);
  assert.equal(count(db, 'obj_objects', 'WHERE id = ?', sub.id), 0);
});

// -------------------------------------------------------------- GC mechanics ---

test('GC summary is stored in obj_meta gc:last_run; workspace-scoped run stays scoped; stale reservations + rate limits pruned', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  db.raw.exec(`CREATE TABLE IF NOT EXISTS obj_rate_limits (
    k TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (k, window_start))`);
  const now = new Date().toISOString();
  const oldWin = Math.floor((Date.now() - 72 * 3600 * 1000) / 60000);
  const newWin = Math.floor(Date.now() / 60000);
  db.raw.prepare('INSERT INTO obj_rate_limits (k, window_start, count) VALUES (?, ?, 1)').run('files:req:ws:ws_files:old', oldWin);
  db.raw.prepare('INSERT INTO obj_rate_limits (k, window_start, count) VALUES (?, ?, 1)').run('files:req:ws:ws_files:new', newWin);
  // Stale reservation in another workspace and a fresh one in this workspace.
  db.raw.prepare(`INSERT INTO obj_upload_reservations (id, workspace_id, bytes, state, expires_at, created_at, updated_at)
    VALUES ('resv_stale', 'ws_other', 5, 'reserved', ?, ?, ?)`).run(new Date(Date.now() - 60_000).toISOString(), now, now);
  db.raw.prepare(`INSERT INTO obj_upload_reservations (id, workspace_id, bytes, state, expires_at, created_at, updated_at)
    VALUES ('resv_fresh', 'ws_files', 5, 'reserved', ?, ?, ?)`).run(new Date(Date.now() + 600_000).toISOString(), now, now);
  db.raw.prepare(`INSERT INTO obj_upload_reservations (id, workspace_id, bytes, state, expires_at, created_at, updated_at)
    VALUES ('resv_done_old', 'ws_files', 5, 'committed', ?, ?, ?)`).run(now, new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString(), new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString());

  const folder = await mkFolder(call, 'G');
  const f = await mkBinary(call, folder.id, 't.bin', bytes(9, 81), 'application/octet-stream');
  // Attest so the file is expiry-eligible, then make it due now (the route runs GC at
  // the real current time).
  await attestRow(call, db, f.file.id);
  db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), f.file.id);

  const nowScoped = new Date(Date.now() + 60_000).toISOString();
  const wsSummary = await call('/migrate/files/gc', { method: 'POST' });
  assert.equal(wsSummary.status, 200);
  assert.equal(wsSummary.json.scope, 'workspace');
  assert.equal(wsSummary.json.workspace_id, 'ws_files');
  assert.equal(wsSummary.json.files_expired, 1);
  assert.equal(wsSummary.json.rate_limits_pruned, 1);
  assert.equal(wsSummary.json.reservations_pruned, 1);
  assert.equal(wsSummary.json.reservations_released, 0, 'ws_other stale reservation is out of scope');
  assert.equal(count(db, 'obj_upload_reservations', "WHERE id = 'resv_stale'"), 1);
  assert.equal(count(db, 'obj_upload_reservations', "WHERE id = 'resv_fresh'"), 1);
  assert.equal(count(db, 'obj_upload_reservations', "WHERE id = 'resv_done_old'"), 0);
  assert.equal(count(db, 'obj_rate_limits', 'WHERE window_start = ?', oldWin), 0, 'old rate-limit window pruned');
  assert.equal(count(db, 'obj_rate_limits', 'WHERE window_start = ?', newWin) >= 1, true, 'current window kept');
  assert.equal(count(db, 'obj_meta', "WHERE k = 'gc:last_ws:ws_files'"), 1);
  assert.equal(count(db, 'obj_meta', "WHERE k = 'gc:last_run'"), 0);
  assert.equal(wsSummary.json.dry_run, false);
  assert.ok(fileRow(db, f.file.id));

  const inst = await runFilesGc(db, env, { now: nowScoped });
  assert.equal(inst.scope, 'install');
  assert.equal(inst.reservations_released, 1);
  const meta = JSON.parse(db.raw.prepare("SELECT v FROM obj_meta WHERE k = 'gc:last_run'").get().v);
  assert.equal(meta.scope, 'install');
  assert.equal(meta.at, nowScoped);
  for (const key of ['workspaces', 'files_expired', 'blobs_deleted', 'bytes_freed', 'tombstones_deleted', 'reservations_released', 'rate_limits_pruned']) {
    assert.ok(key in meta, `gc:last_run carries ${key}`);
  }
});

// ------------------------------------------------------- legacy transition ---

test('legacy transition: pre-0026 rows never expire under GC; audit reports classes/protections; apply needs confirm and adds a grace period', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '60', ORBIT_FILES_LEGACY_GRACE_DAYS: '14' });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'Legacy');
  const md = await mkText(call, folder.id, 'note.md', 'authored');
  const pdf = await mkBinary(call, folder.id, 'report.pdf', bytes(20, 91), 'application/pdf');
  const img = await mkBinary(call, folder.id, 'attached.png', PNG, 'image/png');
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  const pinned = await mkBinary(call, folder.id, 'pinned.bin', bytes(21, 92), 'application/octet-stream');
  await insertWork(db, { id: 'work_legacy', state: 'working', manifest: [manifestEntry(pinned.file, pinned.version)] });
  // The pdf gets a durable attestation so the legacy transition can arm its expiry;
  // an unattested legacy temp row would keep expires_at NULL.
  await attestRow(call, db, pdf.file.id);

  // Replay the pre-0026 state: class NULL, no expiry (legacy semantics).
  for (const row of [md.file, pdf.file, img.file, pinned.file]) {
    db.raw.prepare('UPDATE obj_objects SET retention_class = NULL, expires_at = NULL WHERE id = ?').run(row.id);
  }

  // GC never expires a legacy row, even far in the future.
  const far = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  const gc = await runFilesGc(db, env, { now: far });
  assert.equal(gc.files_expired, 0);
  assert.equal(count(db, 'obj_file_blobs'), 3);
  for (const row of [md.file, pdf.file, img.file, pinned.file]) {
    assert.equal(fileRow(db, row.id).retention_class, null);
    assert.equal(fileRow(db, row.id).expires_at, null);
  }

  // Audit: dry run, counts + bytes + protections, nothing written.
  const audit = await call('/migrate/files/retention/audit');
  assert.equal(audit.status, 200);
  const a = audit.json;
  assert.equal(a.dry_run, true);
  assert.equal(a.totals.legacy_unclassified, 4);
  assert.equal(a.totals.already_classified, 0);
  assert.equal(a.proposed.authored.files, 1);
  assert.equal(a.proposed.artifact.files, 1);
  assert.equal(a.proposed.pinned.files, 1);
  assert.equal(a.proposed.temp.files, 1);
  assert.equal(a.proposed.temp.bytes, 20);
  assert.ok(a.protected.artifact_attached >= 1);
  assert.ok(a.protected.authored >= 1);
  assert.ok(a.protected.work_pinned >= 1);
  assert.equal(a.would_expire.files, 1);
  assert.equal(a.would_expire.grace_days, 14);
  assert.equal(a.would_expire.ttl_seconds, 60);
  const expectedExpiry = Date.now() + (14 * 86400 + 60) * 1000;
  assert.ok(Math.abs(Date.parse(a.would_expire.expires_at) - expectedExpiry) < 10000);
  assert.equal(a.sample.length, 1);
  assert.equal(a.sample[0].file_id, pdf.file.id);
  assert.equal(count(db, 'obj_objects', "WHERE retention_class IS NOT NULL"), 0, 'audit writes nothing');

  // Apply requires confirm:true.
  const noConfirm = await call('/migrate/files/retention/apply', { method: 'POST', body: {} });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.error, 'confirm_required');
  assert.equal(count(db, 'obj_objects', "WHERE retention_class IS NOT NULL"), 0);

  const applied = await call('/migrate/files/retention/apply', { method: 'POST', body: { confirm: true } });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.applied, 4);
  assert.deepEqual(applied.json.by_class, { temp: 1, authored: 1, artifact: 1, pinned: 1 });
  assert.equal(applied.json.files_left_legacy, 0);

  const pdfRow = fileRow(db, pdf.file.id);
  assert.equal(pdfRow.retention_class, 'temp');
  assert.ok(pdfRow.expires_at);
  assert.ok(Math.abs(Date.parse(pdfRow.expires_at) - expectedExpiry) < 10000, 'grace period = legacy_grace_days + TTL');
  for (const row of [md.file, img.file, pinned.file]) {
    assert.equal(fileRow(db, row.id).retention_class === 'temp', false);
    assert.equal(fileRow(db, row.id).expires_at, null);
  }

  // Idempotent: a second apply touches nothing; GC after the grace expiry expires only the temp one.
  const again = await call('/migrate/files/retention/apply', { method: 'POST', body: { confirm: true } });
  assert.equal(again.json.applied, 0);
  const afterGrace = new Date(Date.parse(pdfRow.expires_at) + 1000).toISOString();
  // A reconciling bridge refreshes verified_at inside the freshness window
  // (Addendum A.2); a stale attestation would block eviction instead.
  db.raw.prepare('UPDATE obj_file_durable SET verified_at = ? WHERE file_id = ?')
    .run(new Date(Date.parse(afterGrace) - 3600 * 1000).toISOString(), pdf.file.id);
  const gc2 = await runFilesGc(db, env, { now: afterGrace });
  assert.equal(gc2.files_expired, 1);
  assert.equal(fileRow(db, pdf.file.id).data_json.includes('expired'), true);
  assert.equal((await call(`/files/${img.file.id}/content`)).status, 200, 'artifact file with grace class never expires');
  assert.equal((await call(`/files/${pinned.file.id}/content?version=${pinned.version.id}`)).status, 200);
});

test('legacy safety: ordinary activity (rename, new version) never turns a pre-0026 file into an expiring temp file', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '60' });
  const folder = await mkFolder(call, 'Legacy2');
  const pdf = await mkBinary(call, folder.id, 'old.pdf', bytes(30, 200), 'application/pdf');
  db.raw.prepare('UPDATE obj_objects SET retention_class = NULL, expires_at = NULL WHERE id = ?').run(pdf.file.id);

  const renamed = await call(`/files/${pdf.file.id}`, { method: 'PATCH', body: { filename: 'old-renamed.pdf' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.file.retention_class, 'legacy');
  assert.equal(renamed.json.file.expires_at, null);
  assert.equal(fileRow(db, pdf.file.id).retention_class, null);

  const replaced = await call(`/files/${pdf.file.id}/content?base_version_id=${pdf.version.id}`, {
    method: 'PUT', body: bytes(31, 201), headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.json.file.retention_class, 'legacy');
  assert.equal(fileRow(db, pdf.file.id).retention_class, null, 'new version of a legacy file stays legacy');
  assert.equal(fileRow(db, pdf.file.id).expires_at, null);

  const far = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  const gc = await runFilesGc(db, env, { now: far });
  assert.equal(gc.files_expired, 0, 'legacy file never expires under GC');
  assert.equal((await call(`/files/${pdf.file.id}/content`)).status, 200);

  const audit = await call('/migrate/files/retention/audit');
  assert.equal(audit.status, 200);
  assert.equal(audit.json.totals.legacy_unclassified, 1);
  assert.equal(audit.json.proposed.temp.files, 1, 'the audit proposes it as temp (operator decision, not silent)');
});

test('apply refuses an agent principal; audit is human-only', async () => {
  const { call, db } = await stack();
  const { mintAgentToken } = await import('./files-harness.mjs');
  const agent = await mintAgentToken(db, ['files:read', 'files:write', 'objects:read', 'artifacts:write'], 'ws_files', 'agent_r');
  assert.equal((await call('/migrate/files/retention/audit', { headers: agent.headers })).status, 403);
  assert.equal((await call('/migrate/files/retention/apply', { method: 'POST', body: { confirm: true }, headers: agent.headers })).status, 403);
  assert.equal((await call('/migrate/files/gc', { method: 'POST', headers: agent.headers })).status, 403);
  // Install-wide sweep is never an HTTP route.
  const all = await call('/migrate/files/gc?all=1', { method: 'POST' });
  assert.equal(all.status, 403);
});

test('delete + GC never touches another workspace\'s files or blobs', async () => {
  const { db, env, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const { userPrincipal, OTHER } = await import('./files-harness.mjs');
  const other = userPrincipal(OTHER);
  // A file in ws_other with the same byte pattern (separate blob row per workspace).
  const otherUpload = await call('/files', {
    method: 'POST', auth: other,
    body: uploadForm({ folderId: null, filename: 'other.bin', bytes: bytes(20, 100), mime: 'application/octet-stream' }),
  });
  assert.equal(otherUpload.status, 201);

  const folder = await mkFolder(call, 'Mine');
  const mine = await mkBinary(call, folder.id, 'mine.bin', bytes(20, 101), 'application/octet-stream');
  await attestRow(call, db, mine.file.id);
  assert.equal(count(db, 'obj_file_blobs'), 2);

  // Workspace-scoped GC only expires ws_files' file.
  const later = new Date(Date.now() + 60_000).toISOString();
  const summary = await runFilesGc(db, env, { now: later, workspaceId: 'ws_files' });
  assert.equal(summary.files_expired, 1);
  assert.equal(fileRow(db, mine.file.id).data_json.includes('expired'), true);
  const otherRow = db.raw.prepare('SELECT * FROM obj_objects WHERE id = ?').get(otherUpload.json.file.id);
  assert.equal(JSON.parse(otherRow.data_json).retention_state === 'expired', false, 'other workspace untouched');
  assert.equal(count(db, 'obj_file_blobs'), 1, 'only ws_files blob was collected');
});
