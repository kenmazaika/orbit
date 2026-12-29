// Durable-copy attestation + expiry eligibility gating (ARCHITECTURE §5.4, §6.1,
// §6.2; corrective card C03, migration 0027).
//
// Covers: the attestation endpoint (verification, rejection, idempotency, job
// completion, cross-workspace/agent-only auth), expiry gating (an unattested temp
// file with a past expires_at is never reported expired and GC neither expires it
// nor collects its blob; an attested temp file expires per TTL; touch refresh), the
// durable mirror being cleared on a new version, deleted files never becoming a
// retrieval candidate, and migration 0027 applying cleanly + seeding persist jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { stack, mkFolder, mkText, mkBinary, attestRow, agentPrincipal, OTHER } from './files-harness.mjs';
import { MIGRATIONS } from './d1-shim.mjs';
import { runFilesGc } from '../../worker/objects/files-gc.ts';
import { retentionStateOf } from '../../worker/objects/files-retention.ts';

function bytes(n, seed) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (i * 31 + seed * 17 + 7) % 256;
  return out;
}

const count = (db, table, where = '', ...args) =>
  Number(db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get(...args).c);
const rowOf = (db, table, id) => db.raw.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
const versionOf = (db, fileId) => db.raw.prepare(
  "SELECT v.* FROM obj_file_versions v JOIN obj_objects o ON o.id = v.file_id WHERE o.id = ? ORDER BY v.version DESC LIMIT 1",
).get(fileId);

// ----------------------------------------------------------- attestation API ---

test('attestation happy path: records the durable row, mirrors durable_at, arms the temp expiry, audits the event', async () => {
  const { db, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(80, 1), 'application/pdf');
  assert.equal(f.file.durable, false);
  assert.equal(f.file.expires_at, null, 'unattested temp has no expiry');

  const res = await attestRow(call, db, f.file.id);
  assert.equal(res.duplicate, false);
  assert.equal(res.durable.file_id, f.file.id);
  assert.equal(res.durable.version_id, f.version.id);
  assert.equal(res.durable.sha256, f.version.content_hash);
  assert.equal(res.durable.bytes, 80);
  assert.equal(res.durable.bridge_id, 'agent_attest');
  assert.equal(res.durable.bridge_label, 'test:bridge');
  assert.ok(res.durable.verified_at);

  // One durable row + version/object mirrors.
  assert.equal(count(db, 'obj_file_durable', 'WHERE file_id = ?', f.file.id), 1);
  const obj = rowOf(db, 'obj_objects', f.file.id);
  assert.ok(obj.durable_at, 'row mirror set');
  assert.equal(versionOf(db, f.file.id).durable_at, obj.durable_at, 'version mirror set');
  assert.equal(res.file.durable, true);
  assert.equal(res.file.durable_at, obj.durable_at);

  // Attestation starts the eviction clock: expires_at = now + TTL.
  assert.ok(obj.expires_at);
  const ttlMs = Date.parse(obj.expires_at) - Date.now();
  assert.ok(ttlMs > 3500 * 1000 && ttlMs <= 3605 * 1000, `TTL armed from attestation (got ${ttlMs} ms)`);

  // Audit event with the bridge actor.
  const ev = db.raw.prepare("SELECT * FROM obj_events WHERE type = 'file.durable' AND object_id = ?").all(f.file.id);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor, 'bridge:agent_attest');
  const payload = JSON.parse(ev[0].payload_json);
  assert.equal(payload.sha256, f.version.content_hash);
  assert.equal(payload.bytes, 80);
  assert.equal(payload.bridge_label, 'test:bridge');
});

test('attestation rejects a wrong sha256 or byte count without writing anything', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(40, 2), 'application/pdf');
  const url = `/files/${f.file.id}/versions/${f.version.id}/durable`;
  const auth = agentPrincipal(['files:read', 'files:write']);

  const badSha = await call(url, {
    method: 'POST', auth,
    body: { sha256: 'f'.repeat(64), bytes: 40, verified_at: new Date().toISOString() },
  });
  assert.equal(badSha.status, 409);
  assert.equal(badSha.json.error, 'sha_mismatch');
  assert.equal(badSha.json.expected, f.version.content_hash);

  const badSize = await call(url, {
    method: 'POST', auth,
    body: { sha256: f.version.content_hash, bytes: 41, verified_at: new Date().toISOString() },
  });
  assert.equal(badSize.status, 409);
  assert.equal(badSize.json.error, 'size_mismatch');
  assert.equal(badSize.json.expected, 40);

  // Nothing was written and the file is still not expiry-eligible.
  assert.equal(count(db, 'obj_file_durable'), 0);
  assert.equal(rowOf(db, 'obj_objects', f.file.id).durable_at, null);
  assert.equal(rowOf(db, 'obj_objects', f.file.id).expires_at, null);
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.durable'"), 0);
});

test('attestation rejects text versions, missing blobs, unknown files and foreign workspaces', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'Docs');
  const auth = agentPrincipal(['files:read', 'files:write']);

  // Text version → not_binary.
  const md = await mkText(call, folder.id, 'notes.md', '# Notes');
  const textRes = await call(`/files/${md.file.id}/versions/${md.version.id}/durable`, {
    method: 'POST', auth, body: { sha256: md.version.content_hash, bytes: md.version.size },
  });
  assert.equal(textRes.status, 409);
  assert.equal(textRes.json.error, 'not_binary');

  // Missing blob → blob_missing (cannot attest bytes the server can no longer describe).
  const f = await mkBinary(call, folder.id, 'gone.pdf', bytes(30, 3), 'application/pdf');
  db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE id = ?')
    .run(new Date().toISOString(), f.version.id);
  const missingRes = await call(`/files/${f.file.id}/versions/${f.version.id}/durable`, {
    method: 'POST', auth, body: { sha256: f.version.content_hash, bytes: 30 },
  });
  assert.equal(missingRes.status, 409);
  assert.equal(missingRes.json.error, 'blob_missing');
  assert.equal(count(db, 'obj_file_durable'), 0);

  // Deleted/unknown file → 404.
  const unknown = await call(`/files/file_deadbeefdeadbeef/versions/${f.version.id}/durable`, {
    method: 'POST', auth, body: { sha256: f.version.content_hash, bytes: 30 },
  });
  assert.equal(unknown.status, 404);

  // Foreign workspace cannot attest this file (no existence leak).
  const foreign = await call(`/files/${f.file.id}/versions/${f.version.id}/durable`, {
    method: 'POST', auth: agentPrincipal(['files:read', 'files:write', '*'], OTHER),
    body: { sha256: f.version.content_hash, bytes: 30 },
  });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.json.error, 'not_found');
});

test('attestation is bridge-scoped: human sessions are refused and write scope is required', async () => {
  const { db, call, user } = await stack();
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(20, 4), 'application/pdf');
  const url = `/files/${f.file.id}/versions/${f.version.id}/durable`;
  const body = { sha256: f.version.content_hash, bytes: 20 };

  const human = await call(url, { method: 'POST', auth: user, body });
  assert.equal(human.status, 403);
  assert.equal(human.json.error, 'agent_only');
  assert.equal(count(db, 'obj_file_durable'), 0);

  const ro = await call(url, { method: 'POST', auth: agentPrincipal(['files:read']), body });
  assert.equal(ro.status, 403);
  assert.equal(ro.json.error, 'insufficient_scope');

  // An agent in another workspace with write scope still cannot touch it.
  const other = await call(url, { method: 'POST', auth: agentPrincipal(['*'], OTHER), body });
  assert.equal(other.status, 404);
  assert.equal(count(db, 'obj_file_durable'), 0);
});

test('attestation is idempotent: repeat returns duplicate:true with one row; a conflicting stored hash is already_attested', async () => {
  const { db, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '60' });
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(28, 5), 'application/pdf');
  const first = await attestRow(call, db, f.file.id);
  assert.equal(first.duplicate, false);
  const firstRow = db.raw.prepare('SELECT * FROM obj_file_durable WHERE file_id = ?').get(f.file.id);
  assert.ok(firstRow.created_at);
  const expiryBefore = rowOf(db, 'obj_objects', f.file.id).expires_at;
  const durableBefore = rowOf(db, 'obj_objects', f.file.id).durable_at;

  const second = await attestRow(call, db, f.file.id);
  assert.equal(second.duplicate, true);
  assert.equal(count(db, 'obj_file_durable', 'WHERE file_id = ?', f.file.id), 1, 'still one attestation row');
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.durable'"), 1, 'no duplicate audit event');
  assert.equal(rowOf(db, 'obj_objects', f.file.id).durable_at, durableBefore);
  assert.ok(expiryBefore);

  // A stored row whose sha no longer matches the submitted/verified hash is a conflict.
  db.raw.prepare("UPDATE obj_file_durable SET sha256 = ? WHERE file_id = ?").run('0'.repeat(64), f.file.id);
  const conflict = await attestRow(call, db, f.file.id).catch((e) => e);
  assert.ok(conflict instanceof Error);
  const direct = await call(`/files/${f.file.id}/versions/${f.version.id}/durable`, {
    method: 'POST', auth: agentPrincipal(['files:read', 'files:write']),
    body: { sha256: f.version.content_hash, bytes: 28 },
  });
  assert.equal(direct.status, 409);
  assert.equal(direct.json.error, 'already_attested');
});

test('optional job_id must be a matching persist job and is completed by the attestation', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(24, 6), 'application/pdf');
  const now = new Date().toISOString();
  // C04: the upload itself now creates the persist job for the new binary version.
  const persistJob = db.raw.prepare(
    "SELECT id FROM obj_file_jobs WHERE kind = 'persist' AND version_id = ? AND state IN ('pending','claimed')",
  ).get(f.version.id);
  assert.ok(persistJob?.id, 'upload created a persist job');
  db.raw.prepare(
    `INSERT INTO obj_file_jobs (id, workspace_id, kind, file_id, version_id, sha256, bytes, mime, state, requested_by, created_at, updated_at)
     VALUES ('fjob_wrong', 'ws_files', 'rehydrate', ?, ?, ?, 24, 'application/pdf', 'pending', 'system', ?, ?)`,
  ).run(f.file.id, f.version.id, f.version.content_hash, now, now);

  const mismatch = await call(`/files/${f.file.id}/versions/${f.version.id}/durable`, {
    method: 'POST', auth: agentPrincipal(['files:read', 'files:write']),
    body: { sha256: f.version.content_hash, bytes: 24, job_id: 'fjob_wrong' },
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.error, 'job_mismatch');
  assert.equal(count(db, 'obj_file_durable'), 0);

  const ok = await attestRow(call, db, f.file.id, { extra: { job_id: persistJob.id } });
  assert.equal(ok.duplicate, false);
  const job = rowOf(db, 'obj_file_jobs', persistJob.id);
  assert.equal(job.state, 'done');
  assert.ok(job.completed_at);
});

// ------------------------------------------------------------ gating + GC ---

test('unattested temp file: a past expires_at is inert (only the pending-transfer deadline governs); GC leaves it until that deadline, then pending-expires and collects it', async () => {
  const { db, blobs, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const folder = await mkFolder(call, 'Legacy');
  const f = await mkBinary(call, folder.id, 'stale.pdf', bytes(50, 7), 'application/pdf');
  assert.equal(count(db, 'obj_file_blobs'), 1);

  // Simulate a pre-gating row: temp with a past expires_at but no durable_at.
  const past = new Date(Date.now() - 60_000).toISOString();
  db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?').run(past, f.file.id);
  const row = rowOf(db, 'obj_objects', f.file.id);
  assert.equal(row.durable_at, null);
  assert.equal(retentionStateOf(row), 'active', 'past expires_at on an unattested row is inert');

  const meta = await call(`/files/${f.file.id}`);
  assert.equal(meta.json.file.retention_state, 'active');
  assert.equal(meta.json.file.content_available, true);
  assert.equal((await call(`/files/${f.file.id}/content`)).status, 200, 'bytes still served');

  // Before the pending-transfer deadline (30 d default, C05B) GC leaves it alone.
  const soon = new Date(Date.now() + 60_000).toISOString();
  const early = await runFilesGc(db, env, { now: soon });
  assert.equal(early.files_expired, 0);
  assert.equal(early.pending_expired, 0);
  assert.equal(early.blobs_deleted, 0);
  assert.equal(count(db, 'obj_file_blobs'), 1, 'blob kept');
  assert.equal(blobs.blobs.size, 1, 'R2 object kept');

  // Past the pending deadline an unattested transfer is removed (C05B: it must not
  // accumulate in R2 forever when no agent ever confirms a durable copy).
  const far = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  const summary = await runFilesGc(db, env, { now: far });
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.pending_expired, 1);
  assert.equal(summary.blobs_deleted, 1);
  assert.equal(count(db, 'obj_file_blobs'), 0, 'blob collected');
  assert.equal(blobs.blobs.size, 0, 'R2 object collected');
  const after = rowOf(db, 'obj_objects', f.file.id);
  assert.equal(JSON.parse(after.data_json).retention_state, 'expired');
  assert.equal(JSON.parse(after.data_json).expiry_reason, 'pending_retention');
  assert.equal(after.expires_at, past);
  assert.ok(versionOf(db, f.file.id).blob_missing_at);
});

test('attested temp file expires per TTL: GC marks it expired and collects its blob', async () => {
  const { db, blobs, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const folder = await mkFolder(call, 'Temp');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(70, 8), 'application/pdf');
  const attested = await attestRow(call, db, f.file.id);
  const expiry = Date.parse(attested.file.expires_at);
  assert.ok(expiry > Date.now() - 1000 && expiry <= Date.now() + 3000, 'TTL from env');

  const early = await runFilesGc(db, env, { now: new Date(expiry - 1000).toISOString() });
  assert.equal(early.files_expired, 0);
  assert.equal(count(db, 'obj_file_blobs'), 1);

  const summary = await runFilesGc(db, env, { now: new Date(expiry + 1000).toISOString() });
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.blobs_deleted, 1);
  assert.equal(summary.bytes_freed, 70);
  assert.equal(count(db, 'obj_file_blobs'), 0);
  assert.equal(blobs.blobs.size, 0);
  const row = rowOf(db, 'obj_objects', f.file.id);
  assert.equal(JSON.parse(row.data_json).retention_state, 'expired');
  assert.equal(row.durable_at !== null, true, 'durable_at is kept on an evicted-but-retrievable file');
  const ev = db.raw.prepare("SELECT payload_json FROM obj_events WHERE type = 'file.expired' AND object_id = ?").get(f.file.id);
  const payload = JSON.parse(ev.payload_json);
  assert.ok(payload.durable_at);
  assert.equal(payload.sha256, f.version.content_hash);
  // C04: an attested (durable) evicted file is retrieved on demand — 202 rehydrating
  // and a queued rehydrate job — instead of the legacy 410 file_expired.
  const content = await call(`/files/${f.file.id}/content`);
  assert.equal(content.status, 202);
  assert.equal(content.json.error, 'rehydrating');
  assert.equal(content.json.state, 'rehydrating');
  assert.equal(count(db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 1);
});

test('activity touch refreshes expiry only for an attested temp file', async () => {
  const { db, call } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '600' });
  const folder = await mkFolder(call, 'Reads');
  const f = await mkBinary(call, folder.id, 'file.bin', bytes(12, 9), 'application/octet-stream');
  await attestRow(call, db, f.file.id);

  // Backdate last_accessed_at past the 1 h throttle and pull the expiry in.
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const soonExpiry = new Date(Date.now() + 120_000).toISOString();
  db.raw.prepare('UPDATE obj_objects SET last_accessed_at = ?, expires_at = ? WHERE id = ?')
    .run(twoHoursAgo, soonExpiry, f.file.id);
  assert.equal((await call(`/files/${f.file.id}/content`)).status, 200);
  const after = rowOf(db, 'obj_objects', f.file.id);
  assert.ok(Date.parse(after.expires_at) > Date.parse(soonExpiry) + 300 * 1000, 'read refreshed expires_at');

  // An unattested temp file is never given an expiry by a read.
  const unattested = await mkBinary(call, folder.id, 'plain.bin', bytes(13, 10), 'application/octet-stream');
  await call(`/files/${unattested.file.id}/content`);
  assert.equal(rowOf(db, 'obj_objects', unattested.file.id).expires_at, null);
});

test('a new version clears the durable mirror: the new bytes are not evictable until attested', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(40, 11), 'application/pdf');
  await attestRow(call, db, f.file.id);
  assert.ok(rowOf(db, 'obj_objects', f.file.id).expires_at);

  const replacement = bytes(44, 12);
  const res = await call(`/files/${f.file.id}/content?base_version_id=${f.version.id}`, {
    method: 'PUT', body: replacement, headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.file.durable, false);
  assert.equal(res.json.file.expires_at, null);
  assert.equal(rowOf(db, 'obj_objects', f.file.id).durable_at, null);

  // Old attestation row no longer makes the row expiry-eligible: within the
  // pending-transfer window (C05B, 30 d default) the new unattested bytes stay.
  const soon = new Date(Date.now() + 60_000).toISOString();
  const gc = await runFilesGc(db, env, { now: soon });
  assert.equal(gc.files_expired, 0);
  assert.equal(((await call(`/files/${f.file.id}/content`)).status), 200);

  // Attesting the new version re-arms the clock.
  const again = await attestRow(call, db, f.file.id);
  assert.equal(again.durable.sha256, res.json.version.content_hash);
  assert.ok(again.file.expires_at);
  assert.equal(count(db, 'obj_file_durable', 'WHERE file_id = ?', f.file.id), 2, 'one row per version');
});

test('a deleted file is never a retrieval candidate: no rehydrate, no bytes kept, attestation cleaned with the tombstone', async () => {
  const { db, blobs, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2', ORBIT_FILES_TOMBSTONE_HOURS: '1' });
  const folder = await mkFolder(call, 'Docs');
  const f = await mkBinary(call, folder.id, 'report.pdf', bytes(45, 13), 'application/pdf');
  await attestRow(call, db, f.file.id);

  assert.equal((await call(`/files/${f.file.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(count(db, 'obj_file_blobs'), 0, 'blob collected on delete');
  assert.equal(blobs.blobs.size, 0);
  assert.equal(retentionStateOf(rowOf(db, 'obj_objects', f.file.id)), 'deleted');

  // Deleted is terminal: content is 404 deleted, rehydrate refuses, nothing queues.
  const content = await call(`/files/${f.file.id}/content`);
  assert.equal(content.status, 404);
  assert.equal(content.json.state, 'deleted');
  const rehyd = await call(`/files/${f.file.id}/rehydrate`, {
    method: 'POST', body: bytes(10, 14), headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(rehyd.status, 404);
  assert.equal(count(db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 0, 'deleted file never queued for rehydration');
  assert.equal(count(db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'purge'", f.file.id), 1, 'deletion enqueues a purge job for the durable copy');

  // GC keeps the tombstone until the window, then removes attestation + jobs with it.
  const early = await runFilesGc(db, env, { now: new Date(Date.now() + 1000).toISOString() });
  assert.equal(early.files_expired, 0);
  assert.equal(early.blobs_deleted, 0);

  const afterWindow = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const summary = await runFilesGc(db, env, { now: afterWindow });
  assert.equal(summary.tombstones_deleted, 1);
  assert.equal(count(db, 'obj_objects', 'WHERE id = ?', f.file.id), 0);
  assert.equal(count(db, 'obj_file_durable', 'WHERE file_id = ?', f.file.id), 0);
  assert.equal(count(db, 'obj_file_versions', 'WHERE file_id = ?', f.file.id), 0);
});

// --------------------------------------------------------------- migration ---

test('0027 applies cleanly to a pre-0027 database, creates the durable/job tables + mirrors, and seeds one persist job per live binary blob version', () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF');
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  }
  for (const file of MIGRATIONS.filter((m) => m !== '0027_durable_retrieval.sql' && m !== '0028_pending_retention.sql' && m !== '0029_measurements.sql')) {
    raw.exec(readFileSync(new URL(`../../migrations/objects/${file}`, import.meta.url), 'utf8'));
  }
  const at = new Date().toISOString();
  const sha = 'a'.repeat(64);
  // Live binary version with a blob (becomes 1 persist job).
  raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, title, status, data_json, created_at, updated_at, retention_class, expires_at, last_accessed_at)
    VALUES ('file_bin', 'ws_a', 'orbit.file', 'report.pdf', 'active', ?, ?, ?, 'temp', ?, ?)`)
    .run(JSON.stringify({ current_version_id: 'fver_bin', content_hash: sha, size: 10, text: false }), at, at, '2036-01-01T00:00:00.000Z', at);
  raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_bin', 'ws_a', ?, 10, 'application/pdf', 'r2', 'ws/ws_a/blobs/aa/x', ?)`).run(sha, at);
  raw.prepare(`INSERT INTO obj_file_versions (id, workspace_id, file_id, version, content_hash, size, mime, text, content, blob_id, source, actor, created_at)
    VALUES ('fver_bin', 'ws_a', 'file_bin', 1, ?, 10, 'application/pdf', 0, NULL, 'blob_bin', 'upload', 'ken', ?)`).run(sha, at);
  // Live inline text version (never gets a job).
  raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, title, status, data_json, created_at, updated_at, retention_class)
    VALUES ('file_txt', 'ws_a', 'orbit.file', 'notes.md', 'active', ?, ?, ?, 'authored')`)
    .run(JSON.stringify({ current_version_id: 'fver_txt', content_hash: 'b'.repeat(64), size: 5, text: true }), at, at);
  raw.prepare(`INSERT INTO obj_file_versions (id, workspace_id, file_id, version, content_hash, size, mime, text, content, blob_id, source, actor, created_at)
    VALUES ('fver_txt', 'ws_a', 'file_txt', 1, ?, 5, 'text/markdown', 1, '# hi', NULL, 'upload', 'ken', ?)`).run('b'.repeat(64), at);
  // Deleted binary version (never gets a job).
  raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, title, status, data_json, created_at, updated_at, retention_class, deleted_at)
    VALUES ('file_del', 'ws_a', 'orbit.file', 'gone.pdf', 'deleted', ?, ?, ?, 'temp', ?)`)
    .run(JSON.stringify({ current_version_id: 'fver_del', content_hash: 'c'.repeat(64), size: 3, text: false }), at, at, at);
  raw.prepare(`INSERT INTO obj_file_versions (id, workspace_id, file_id, version, content_hash, size, mime, text, content, blob_id, source, actor, created_at)
    VALUES ('fver_del', 'ws_a', 'file_del', 1, ?, 3, 'application/pdf', 0, NULL, 'blob_del', 'upload', 'ken', ?)`).run('c'.repeat(64), at);

  const sql = readFileSync(new URL('../../migrations/objects/0027_durable_retrieval.sql', import.meta.url), 'utf8');
  raw.exec(sql);

  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0027');
  const tables = raw.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('obj_file_durable','obj_file_jobs') ORDER BY name",
  ).all().map((r) => r.name);
  assert.deepEqual(tables, ['obj_file_durable', 'obj_file_jobs']);
  const objCols = raw.prepare('PRAGMA table_info(obj_objects)').all().map((r) => r.name);
  const verCols = raw.prepare('PRAGMA table_info(obj_file_versions)').all().map((r) => r.name);
  assert.ok(objCols.includes('durable_at'));
  assert.ok(verCols.includes('durable_at'));

  // Exactly one persist job, for the live binary blob version.
  const jobs = raw.prepare('SELECT * FROM obj_file_jobs').all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'persist');
  assert.equal(jobs[0].file_id, 'file_bin');
  assert.equal(jobs[0].version_id, 'fver_bin');
  assert.equal(jobs[0].sha256, sha);
  assert.equal(jobs[0].bytes, 10);
  assert.equal(jobs[0].state, 'pending');

  // Existing rows untouched: no durable_at/expires_at/retention_class rewrite.
  const bin = raw.prepare("SELECT * FROM obj_objects WHERE id = 'file_bin'").get();
  assert.equal(bin.retention_class, 'temp');
  assert.equal(bin.expires_at, '2036-01-01T00:00:00.000Z');
  assert.equal(bin.durable_at, null);
  assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM obj_file_durable').get().c, 0);

  // The partial unique index dedupes a live job per (workspace, kind, version).
  assert.throws(() => raw.prepare(
    `INSERT INTO obj_file_jobs (id, workspace_id, kind, file_id, version_id, sha256, bytes, state, created_at, updated_at)
     VALUES ('fjob_dup', 'ws_a', 'persist', 'file_bin', 'fver_bin', ?, 10, 'pending', ?, ?)`,
  ).run(sha, at, at), /UNIQUE|constraint/i);
});
