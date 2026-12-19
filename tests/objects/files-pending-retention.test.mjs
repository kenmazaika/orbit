// C05B — pending-transfer max retention (unattested temp files), upload-time
// disclosure, Inbox warning before removal, safeguards and admin counters.
//
// An UNATTESTED temporary-transfer file (retention_class='temp', durable_at NULL,
// live) becomes expiry-eligible at
//   pending_deadline = max(created_at, policy_started_at) + max_retention
// (ORBIT_FILES_PENDING_MAX_DAYS default 30; ORBIT_FILES_PENDING_MAX_SECONDS for
// accelerated tests). Before the deadline GC creates at most one Inbox warning per
// (file, stage) — ORBIT_FILES_PENDING_WARN_DAYS default 7, optional final 1-day
// warning — naming the file, the removal date and both remedies (reconnect the
// agent / download). Attested files are governed only by the durable TTL +
// freshness gate (C04). Authored documents, artifact attachments, pinned items,
// protected dependencies and legacy rows (retention_class NULL) are never
// pending-expired; pre-existing rows get the full notice window from policy start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, attestRow, agentPrincipal, uploadForm } from './files-harness.mjs';
import { runFilesGc } from '../../worker/objects/files-gc.ts';
import { createObject, createRevision } from '../../worker/objects/service.ts';
import {
  retentionStateOf, pendingRetentionFrom, pendingDeadlineIso, pendingTermsFor,
  pendingPolicyText, recomputeFileRetention,
} from '../../worker/objects/files-retention.ts';

const DAY_MS = 24 * 3600 * 1000;

function bytes(n, seed) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (i * 29 + seed * 17 + 5) % 256;
  return out;
}

const count = (db, table, where = '', ...args) =>
  Number(db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get(...args).c);
const rowOf = (db, id) => db.raw.prepare('SELECT * FROM obj_objects WHERE id = ?').get(id);
const versionOf = (db, fileId) => db.raw.prepare('SELECT * FROM obj_file_versions WHERE file_id = ?').get(fileId);

function at(baseMs, plusMs) { return new Date(baseMs + plusMs).toISOString(); }

async function pendingInboxItems(db, workspaceId = 'ws_files') {
  return db.raw.prepare(
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = 'orbit.inbox'
      AND deleted_at IS NULL AND external_id LIKE 'pending-retention:%'
      ORDER BY created_at ASC, external_id ASC`,
  ).all(workspaceId);
}

async function newArtifact(db, title = 'Doc') {
  const p = { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] };
  const art = await createObject(db, p, { kind: 'orbit.artifact', title, externalId: `art_${Math.random().toString(16).slice(2, 10)}` });
  await createRevision(db, p, art.id, { content: '# Doc\n\nBody.\n', source: 'seed' });
  return art;
}

async function insertWork(db, { id, state = 'working', fileIds = [], manifest = [] }) {
  const now = new Date().toISOString();
  const data = {
    state,
    inputs: {
      folders: [], file_ids: fileIds, manifest,
      manifest_hash: 'h', captured_at: now, frozen_at: now, frozen_by_action_id: null,
    },
    outputs: [],
  };
  db.raw.prepare(
    `INSERT INTO obj_objects (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by)
     VALUES (?, 'ws_files', 'orbit.work', ?, ?, 'Work', 'active', ?, ?, ?, 'ken')`,
  ).run(id, id, id, JSON.stringify(data), now, now);
}

// ------------------------------------------------------------------ config ---

test('config defaults + env overrides: 30 days max, 7-day warning, 1-day final warning, policy start constant/override', () => {
  const d = pendingRetentionFrom({});
  assert.equal(d.max_days, 30);
  assert.equal(d.max_seconds, 30 * 86400);
  assert.equal(d.warn_days, 7);
  assert.equal(d.warn_seconds, 7 * 86400);
  assert.equal(d.final_warn_days, 1);
  assert.equal(d.final_warn_seconds, 86400);
  assert.equal(d.policy_started_at, '2026-12-19T22:45:00.000Z');
  assert.match(pendingPolicyText(d), /within 30 days, the file is removed/);
  assert.match(pendingPolicyText(d), /Connect your agent, or download the file to keep it/);

  const custom = pendingRetentionFrom({
    ORBIT_FILES_PENDING_MAX_DAYS: '14',
    ORBIT_FILES_PENDING_WARN_DAYS: '3',
    ORBIT_FILES_PENDING_FINAL_WARN_DAYS: '0',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(custom.max_days, 14);
  assert.equal(custom.max_seconds, 14 * 86400);
  assert.equal(custom.warn_days, 3);
  assert.equal(custom.warn_seconds, 3 * 86400);
  assert.equal(custom.final_warn_days, 0);
  assert.equal(custom.final_warn_seconds, 0, 'final warning disabled with 0');
  assert.equal(custom.policy_started_at, '2027-01-01T00:00:00.000Z');

  const accel = pendingRetentionFrom({
    ORBIT_FILES_PENDING_MAX_SECONDS: '30',
    ORBIT_FILES_PENDING_WARN_SECONDS: '10',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '0',
  });
  assert.equal(accel.max_seconds, 30);
  assert.equal(accel.warn_seconds, 10);
  assert.equal(accel.final_warn_seconds, 0);
  assert.equal(accel.max_days, 30, 'max_days still reports the days config');
});

test('retentionStateOf: unattested temp reads expired only past the pending deadline; legacy/deleted/attested are governed elsewhere', () => {
  const cfg = pendingRetentionFrom({ ORBIT_FILES_PENDING_MAX_SECONDS: '100', ORBIT_FILES_PENDING_POLICY_STARTED_AT: '2026-12-19T22:00:00.000Z' });
  const created = Date.parse('2026-12-19T23:00:00.000Z');
  const row = { id: 'file_0000000000000001', retention_class: 'temp', durable_at: null, expires_at: null, created_at: new Date(created).toISOString(), data_json: '{}' };
  assert.equal(retentionStateOf(row, created + 99_000, { pending: cfg }), 'active');
  assert.equal(retentionStateOf(row, created + 100_000, { pending: cfg }), 'expired');
  assert.equal(retentionStateOf(row, created + 900_000, { pending: pendingRetentionFrom({}) }), 'active', 'default 30-day max');

  const legacy = { ...row, retention_class: null };
  assert.equal(retentionStateOf(legacy, created + 500 * DAY_MS), 'active', 'legacy rows never pending-expire');
  const deleted = { ...row, deleted_at: new Date(created + 1_000).toISOString() };
  assert.equal(retentionStateOf(deleted, created + 999_000, { pending: cfg }), 'deleted');
  const attested = { ...row, durable_at: new Date(created + 1_000).toISOString(), expires_at: new Date(created + 10 * DAY_MS).toISOString() };
  assert.equal(retentionStateOf(attested, created + 5 * DAY_MS, { pending: cfg }), 'active', 'attested file ignores the pending deadline');
});

// ---------------------------------------------------- upload-time disclosure ---

test('upload response includes pending terms: pending_expires_at, max_days, policy (binary) and null deadline for authored text', async () => {
  const { call, env } = await stack();
  const folder = await mkFolder(call, 'Uploads');
  const res = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId: folder.id, filename: 'report.pdf', bytes: bytes(40, 1), mime: 'application/pdf' }),
  });
  assert.equal(res.status, 201);
  const { file, pending } = res.json;
  assert.equal(file.retention_class, 'temp');
  assert.ok(pending, 'upload response carries pending terms');
  assert.equal(pending.max_days, 30);
  assert.equal(pending.warn_days, 7);
  assert.match(pending.policy, /until your agent saves a confirmed local copy/);
  assert.match(pending.policy, /within 30 days, the file is removed/);
  assert.match(pending.policy, /Connect your agent, or download the file to keep it/);
  assert.ok(pending.pending_expires_at);
  assert.equal(Date.parse(pending.pending_expires_at) - Date.parse(file.created_at), 30 * DAY_MS);
  // GET /files/:id carries the same pending deadline for the UI (C06).
  const viewed = (await call(`/files/${file.id}`)).json.file;
  assert.equal(viewed.pending_expires_at, pending.pending_expires_at);
  assert.equal(viewed.pending_expires_at !== null, true);

  const text = await call('/files', { method: 'POST', body: { folder_id: folder.id, filename: 'notes.md', content: '# Notes\n' } });
  assert.equal(text.status, 201);
  assert.equal(text.json.file.retention_class, 'authored');
  assert.equal(text.json.pending.pending_expires_at, null, 'authored documents have no pending deadline');
  assert.equal(text.json.pending.max_days, 30);
  assert.ok(text.json.pending.policy);

  // Accelerated/custom config is reflected in the response.
  const fast = await stack({ ORBIT_FILES_PENDING_MAX_SECONDS: '45', ORBIT_FILES_PENDING_MAX_DAYS: '2', ORBIT_FILES_PENDING_WARN_DAYS: '1' });
  const f2 = await mkFolder(fast.call, 'Fast');
  const up = await mkBinary(fast.call, f2.id, 'quick.bin', bytes(10, 2), 'application/octet-stream');
  assert.equal(up.pending.max_days, 2);
  assert.equal(up.pending.warn_days, 1);
  assert.equal(Date.parse(up.pending.pending_expires_at) - Date.parse(up.file.created_at), 45_000, 'seconds override wins over days for the deadline');
  // pendingTermsFor directly: null deadline for an attested row.
  assert.equal(pendingTermsFor({ created_at: new Date().toISOString(), retention_class: 'temp', durable_at: new Date().toISOString() }, env).pending_expires_at, null);
});

// ----------------------------------------- pending expiry + bounded warnings ---

test('pending retention: warning once at the warn threshold (not duplicated), optional final warning, then pending expiry + blob collection', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, blobs, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: '20',
    ORBIT_FILES_PENDING_WARN_SECONDS: '10',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '4',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const folder = await mkFolder(call, 'Pending');
  const up = await mkBinary(call, folder.id, 'transfer.pdf', bytes(60, 3), 'application/pdf');
  const fileId = up.file.id;
  const created = Date.parse(up.file.created_at);
  const deadlineIso = up.pending.pending_expires_at;
  assert.equal(Date.parse(deadlineIso), created + 20_000, 'deadline = created_at + max_seconds');

  // Before the warning window: no warning, not expired.
  const early = await runFilesGc(db, env, { now: at(created, 5_000) });
  assert.equal(early.pending_warnings, 0);
  assert.equal(early.pending_expired, 0);
  assert.equal(early.files_expired, 0);
  assert.equal((await pendingInboxItems(db)).length, 0);

  // Warn threshold (deadline - 10s = created + 10s): one warning naming the file,
  // the removal date and both remedies, linked to the file.
  const warn1 = await runFilesGc(db, env, { now: at(created, 12_000) });
  assert.equal(warn1.pending_warnings, 1);
  assert.equal(warn1.pending_expired, 0);
  const items1 = await pendingInboxItems(db);
  assert.equal(items1.length, 1);
  const item = items1[0];
  assert.equal(item.external_id, `pending-retention:${fileId}:warn`);
  assert.equal(item.kind, 'orbit.inbox');
  const data = JSON.parse(item.data_json);
  assert.match(item.title, /transfer\.pdf/);
  assert.match(item.title, /will be removed from Orbit on/);
  assert.match(data.body, /transfer\.pdf/);
  assert.ok(data.body.includes(deadlineIso), 'body names the removal date');
  assert.match(data.body, /Reconnect your agent/);
  assert.match(data.body, /Download the file/);
  assert.equal(data.source, 'files_pending_retention');
  assert.equal(data.outcome, 'read');
  assert.equal(data.refs.length, 1);
  assert.deepEqual({ kind: data.refs[0].kind, id: data.refs[0].id }, { kind: 'file', id: fileId });
  assert.equal(data.refs[0].label, 'transfer.pdf');
  // The Inbox projection resolves the linked file.
  const inbox = await call('/inbox?scope=all');
  assert.equal(inbox.status, 200);
  const shown = inbox.json.active.find((x) => x.id === item.id);
  assert.ok(shown, 'warning is a user-visible Inbox item');
  assert.equal(shown.refs[0].state, 'ok');
  assert.equal(shown.refs[0].route, `/files/${fileId}/view?from=inbox:${item.id}`);
  // File still served; metadata active.
  assert.equal((await call(`/files/${fileId}/content`)).status, 200);

  // Same tick again: never duplicated.
  const again = await runFilesGc(db, env, { now: at(created, 13_000) });
  assert.equal(again.pending_warnings, 0);
  assert.equal((await pendingInboxItems(db)).length, 1);

  // Final warning threshold (deadline - 4s = created + 16s): a second, final item.
  const warn2 = await runFilesGc(db, env, { now: at(created, 17_000) });
  assert.equal(warn2.pending_warnings, 1);
  const items2 = await pendingInboxItems(db);
  assert.equal(items2.length, 2);
  const finalItem = items2.find((i) => i.external_id === `pending-retention:${fileId}:final`);
  assert.ok(finalItem, 'final warning created');
  assert.match(finalItem.title, /Final notice/);
  assert.match(JSON.parse(finalItem.data_json).body, /within 20|within 30|removed on/);
  const again2 = await runFilesGc(db, env, { now: at(created, 18_000) });
  assert.equal(again2.pending_warnings, 0, 'final warning not duplicated');
  assert.equal((await pendingInboxItems(db)).length, 2);

  // Past the deadline: expired, blob collected, event with the pending reason.
  const due = await runFilesGc(db, env, { now: deadlineIso });
  assert.equal(due.pending_expired, 1, 'due at the deadline (>=)');
  assert.equal(due.files_expired, 1);
  assert.equal(due.blobs_deleted, 1);
  const row = rowOf(db, fileId);
  const json = JSON.parse(row.data_json);
  assert.equal(json.retention_state, 'expired');
  assert.equal(json.expiry_reason, 'pending_retention');
  assert.equal(row.durable_at, null);
  assert.ok(versionOf(db, fileId).blob_missing_at);
  assert.equal(count(db, 'obj_file_blobs'), 0, 'the pending blob was collected');
  assert.equal(blobs.blobs.size, 0, 'R2 object collected');
  // A second sweep past the deadline creates no new warnings and no double expiry.
  const after = await runFilesGc(db, env, { now: at(created, 25_000) });
  assert.equal(after.pending_warnings, 0);
  assert.equal(after.pending_expired, 0);
  assert.equal((await pendingInboxItems(db)).length, 2);
});

test('pending expiry removes the blob and event exactly once; metadata stays and content reads expired (410)', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, blobs, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: '10',
    ORBIT_FILES_PENDING_WARN_SECONDS: '0',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '0',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const folder = await mkFolder(call, 'Expire');
  const up = await mkBinary(call, folder.id, 'gone.bin', bytes(64, 4), 'application/octet-stream');
  const fileId = up.file.id;
  const created = Date.parse(up.file.created_at);
  assert.equal(count(db, 'obj_file_blobs'), 1);

  const early = await runFilesGc(db, env, { now: at(created, 9_000) });
  assert.equal(early.pending_expired, 0);
  assert.equal(early.blobs_deleted, 0);
  assert.equal(count(db, 'obj_file_blobs'), 1);

  const due = await runFilesGc(db, env, { now: at(created, 11_000) });
  assert.equal(due.pending_expired, 1);
  assert.equal(due.files_expired, 1);
  assert.equal(due.blobs_deleted, 1);
  assert.equal(due.bytes_freed, 64);
  assert.equal(count(db, 'obj_file_blobs'), 0);
  assert.equal(blobs.blobs.size, 0, 'R2 object removed');
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.expired' AND object_id = ?", fileId), 1);
  const ev = db.raw.prepare("SELECT payload_json FROM obj_events WHERE type = 'file.expired' AND object_id = ?").get(fileId);
  const payload = JSON.parse(ev.payload_json);
  assert.equal(payload.reason, 'pending_retention_expired');
  assert.equal(payload.pending_deadline, up.pending.pending_expires_at);
  assert.equal(payload.max_days, 30);

  // Second sweep: no double expiry / double event / double decrement.
  const again = await runFilesGc(db, env, { now: at(created, 13_000) });
  assert.equal(again.pending_expired, 0);
  assert.equal(again.files_expired, 0);
  assert.equal(count(db, 'obj_events', "WHERE type = 'file.expired' AND object_id = ?", fileId), 1);

  // Metadata row stays; content is the legacy 410 (no durable copy exists anywhere).
  const meta = await call(`/files/${fileId}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.json.file.retention_state, 'expired');
  assert.equal(meta.json.file.content_available, false);
  const content = await call(`/files/${fileId}/content`);
  assert.equal(content.status, 410);
  assert.equal(content.json.error, 'file_expired');
  // No warning was configured (warn window disabled) so no inbox item exists.
  assert.equal((await pendingInboxItems(db)).length, 0);
});

// ------------------------------------------- no warning after attest / delete ---

test('no warning after attestation or deletion; an attested file is unaffected by the pending deadline', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, blobs, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: '20',
    ORBIT_FILES_PENDING_WARN_SECONDS: '10',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '4',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
    ORBIT_FILES_TEMP_TTL_SECONDS: '3600',
  });
  const folder = await mkFolder(call, 'Lifecycle');
  const kept = await mkBinary(call, folder.id, 'kept.pdf', bytes(50, 5), 'application/pdf');
  const removed = await mkBinary(call, folder.id, 'removed.pdf', bytes(51, 6), 'application/pdf');
  const created = Date.parse(kept.file.created_at);

  // Attest one, delete the other, before the warning window.
  const attested = await attestRow(call, db, kept.file.id);
  assert.ok(attested.file.expires_at);
  assert.equal((await call(`/files/${removed.file.id}`, { method: 'DELETE' })).status, 200);

  // Inside both old pending windows: neither attested nor deleted file is warned.
  const gc = await runFilesGc(db, env, { now: at(created, 12_000) });
  assert.equal(gc.pending_warnings, 0);
  assert.equal((await pendingInboxItems(db)).length, 0);

  // Past the pending deadline the attested file is NOT pending-expired (its durable
  // TTL is 1 h away) and the deleted file is not touched.
  const afterDeadline = await runFilesGc(db, env, { now: at(created, 30_000) });
  assert.equal(afterDeadline.pending_expired, 0);
  assert.equal(afterDeadline.files_expired, 0);
  assert.equal(afterDeadline.pending_warnings, 0);
  const keptRow = rowOf(db, kept.file.id);
  assert.equal(JSON.parse(keptRow.data_json).retention_state, undefined);
  assert.equal(count(db, 'obj_file_blobs', 'WHERE workspace_id = ?', 'ws_files'), 1, 'only the attested blob remains');
  assert.equal((await call(`/files/${kept.file.id}/content`)).status, 200);
  assert.equal(retentionStateOf(keptRow, created + 30_000), 'active');

  // Attested expiry still uses the durable path only: expires_at past + fresh
  // verified_at → expired with reason temp_expired, pending_expired stays 0.
  const exp = Date.parse(attested.file.expires_at);
  assert.ok(exp > created + 30_000, 'TTL 1 h');
  db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?').run(at(created, 25_000), kept.file.id);
  db.raw.prepare('UPDATE obj_file_durable SET verified_at = ? WHERE file_id = ?').run(at(created, 24_000), kept.file.id);
  const evict = await runFilesGc(db, env, { now: at(created, 26_000) });
  assert.equal(evict.pending_expired, 0, 'attested file never uses the pending rule');
  assert.equal(evict.files_expired, 1);
  assert.equal(count(db, 'obj_file_blobs'), 0);
  assert.equal(blobs.blobs.size, 0);
  const ev = db.raw.prepare("SELECT payload_json FROM obj_events WHERE type = 'file.expired' AND object_id = ?").get(kept.file.id);
  assert.equal(JSON.parse(ev.payload_json).reason, 'temp_expired');
});

// -------------------------------------------------------------- safeguards ---

test('safeguards: authored docs, artifact attachments, Work-pinned files, protected dependencies and legacy rows are never pending-expired', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: '20',
    ORBIT_FILES_PENDING_WARN_SECONDS: '10',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '4',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'Keep');

  const authored = await mkText(call, folder.id, 'doc.md', '# Authored\n');
  const attached = await mkBinary(call, folder.id, 'attached.png', bytes(20, 10), 'image/png');
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [attached.file.id] } });
  const pinned = await mkBinary(call, folder.id, 'pinned.bin', bytes(21, 11), 'application/octet-stream');
  await insertWork(db, {
    id: 'work_pending', state: 'working',
    manifest: [{ path: '/pinned.bin', file_id: pinned.file.id, version_id: pinned.version.id, content_hash: pinned.version.content_hash, size: pinned.version.size, mime: pinned.version.mime, folder_id: folder.id }],
  });
  await recomputeFileRetention(db, 'ws_files', pinned.file.id, { activity: true });
  const legacy = await mkBinary(call, folder.id, 'legacy.bin', bytes(22, 12), 'application/octet-stream');
  db.raw.prepare('UPDATE obj_objects SET retention_class = NULL, expires_at = NULL WHERE id = ?').run(legacy.file.id);

  // Protected dependency 1: a binary referenced by a live authored markdown doc.
  const depDocFile = await mkBinary(call, folder.id, 'dep-shot.png', bytes(24, 13), 'image/png');
  await mkText(call, folder.id, 'embed.md', `# Embed\n\n![shot](/api/v1/files/${depDocFile.file.id}/content)\n`);
  // Protected dependency 2: a binary referenced by a live artifact revision.
  const depArtFile = await mkBinary(call, folder.id, 'dep-art.png', bytes(25, 14), 'image/png');
  const art2 = await newArtifact(db, 'References');
  await createRevision(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art2.id, {
    content: `# Linked\n\n![art](/api/v1/files/${depArtFile.file.id}/content)\n`, source: 'seed',
  });

  // Control: a plain unattested temp transfer → the only one that may expire.
  const control = await mkBinary(call, folder.id, 'plain.zip', bytes(30, 15), 'application/octet-stream');
  const created = Date.parse(control.file.created_at);
  const blobsBefore = count(db, 'obj_file_blobs');
  assert.equal(blobsBefore, 6, 'attached, pinned, legacy, dep1, dep2, control');

  // Warning window: only the control gets warned; the dependencies are reclassified
  // as pinned (protected) and never warned.
  const warnGc = await runFilesGc(db, env, { now: at(created, 12_000) });
  assert.equal(warnGc.pending_warnings, 1, 'only the plain transfer is warned');
  const items = await pendingInboxItems(db);
  assert.equal(items.length, 1);
  assert.deepEqual(JSON.parse(items[0].data_json).refs.map((r) => r.id), [control.file.id]);
  assert.equal(warnGc.files_reclassified, 2, 'both protected dependencies reclassified to pinned');
  assert.equal(rowOf(db, depDocFile.file.id).retention_class, 'pinned');
  assert.equal(rowOf(db, depArtFile.file.id).retention_class, 'pinned');

  // Past the pending deadline: only the control is pending-expired; every protected
  // file keeps its class, its bytes and its blob.
  const gc = await runFilesGc(db, env, { now: at(created, 25_000) });
  assert.equal(gc.pending_expired, 1);
  assert.equal(gc.files_expired, 1);
  assert.equal(gc.blobs_deleted, 1);
  const expiredRow = rowOf(db, control.file.id);
  assert.equal(JSON.parse(expiredRow.data_json).retention_state, 'expired');
  for (const [id, cls] of [
    [authored.file.id, 'authored'],
    [attached.file.id, 'artifact'],
    [pinned.file.id, 'pinned'],
    [depDocFile.file.id, 'pinned'],
    [depArtFile.file.id, 'pinned'],
  ]) {
    const r = rowOf(db, id);
    assert.ok(r, 'row survives');
    assert.equal(r.retention_class, cls, `${id} keeps class ${cls}`);
    assert.equal(JSON.parse(r.data_json).retention_state === 'expired', false, `${id} not expired`);
    assert.equal(r.expires_at, null);
  }
  const legacyRow = rowOf(db, legacy.file.id);
  assert.equal(legacyRow.retention_class, null, 'legacy row untouched');
  assert.equal(JSON.parse(legacyRow.data_json).retention_state === 'expired', false);
  assert.equal(count(db, 'obj_file_blobs'), 5, 'all five protected blobs kept; only the control blob collected');
  assert.equal((await call(`/files/${depDocFile.file.id}/content`)).status, 200, 'protected dependency still served');
  for (const id of [attached.file.id, pinned.file.id, depArtFile.file.id, legacy.file.id]) {
    assert.equal((await call(`/files/${id}/content`)).status, 200, `${id} still served`);
  }
});

// ------------------------------------------------- grandfathering / existing ---

test('existing pre-policy rows are grandfathered: deadline = max(created_at, policy_start) + max retention (full notice window, never immediately due)', async () => {
  const policyStartMs = Date.parse(new Date().toISOString());
  const policyStart = new Date(policyStartMs).toISOString();
  const { db, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: '10',
    ORBIT_FILES_PENDING_WARN_SECONDS: '6',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '2',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const folder = await mkFolder(call, 'Grandfather');
  const old = await mkBinary(call, folder.id, 'old.pdf', bytes(40, 16), 'application/pdf');
  // The row existed long before the policy took effect.
  db.raw.prepare('UPDATE obj_objects SET created_at = ? WHERE id = ?').run(new Date(policyStartMs - 40 * DAY_MS).toISOString(), old.file.id);
  const row = rowOf(db, old.file.id);
  assert.equal(pendingDeadlineIso(row, pendingRetentionFrom(env)), new Date(policyStartMs + 10_000).toISOString());

  // At cutover (+1s) the pre-existing row is NOT immediately due and gets no warning.
  const cutover = await runFilesGc(db, env, { now: at(policyStartMs, 1_000) });
  assert.equal(cutover.pending_expired, 0);
  assert.equal(cutover.files_expired, 0);
  assert.equal(cutover.pending_warnings, 0);
  assert.equal(count(db, 'obj_file_blobs'), 1);

  // First warning inside the window (deadline - 6s = policyStart + 4s).
  const warned = await runFilesGc(db, env, { now: at(policyStartMs, 5_000) });
  assert.equal(warned.pending_warnings, 1);
  assert.equal((await pendingInboxItems(db)).length, 1);

  // Still active just before its own deadline; expires at it.
  assert.equal((await runFilesGc(db, env, { now: at(policyStartMs, 9_000) })).pending_expired, 0);
  const due = await runFilesGc(db, env, { now: at(policyStartMs, 11_000) });
  assert.equal(due.pending_expired, 1);
  assert.equal(due.blobs_deleted, 1);
});

// ------------------------------------------------------------ admin counters ---

test('admin/storage counters: pending files, soonest pending deadline, warnings sent, pending-expired counts + limits', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: String(20 * 86400), // 20 days in seconds, warn 7d / final 1d defaults
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const folder = await mkFolder(call, 'Counters');
  const f1 = await mkBinary(call, folder.id, 'one.bin', bytes(30, 20), 'application/octet-stream');
  const f2 = await mkBinary(call, folder.id, 'two.bin', bytes(31, 21), 'application/octet-stream');
  await mkText(call, folder.id, 'note.md', '# authored');

  const { createAdminKey } = await import('../../worker/objects/admin-keys.ts');
  const { token } = await createAdminKey(db, { label: 'Pending retention (test)' });
  const adminHeaders = { Authorization: `Bearer ${token}` };
  const created = Date.parse(f1.file.created_at);

  const before = (await call('/admin/storage', { headers: adminHeaders })).json;
  assert.equal(before.install.pending_files, 2, 'two unattested temp files; authored text excluded');
  assert.equal(before.install.pending_soonest_expires_at, f1.pending.pending_expires_at);
  assert.equal(before.install.pending_warnings_sent, 0);
  assert.equal(before.install.pending_expired_files, 0);
  assert.equal(before.install.pending_expired_total, 0);
  assert.equal(before.install.pending_max_days, 30);
  assert.equal(before.install.limits.pending_max_seconds, 20 * 86400);
  assert.equal(before.install.limits.pending_warn_days, 7);
  assert.equal(before.install.limits.pending_policy_started_at, policyStart);
  const wsBefore = before.workspaces.find((w) => w.workspace_id === 'ws_files');
  assert.equal(wsBefore.pending_files, 2);
  assert.equal(wsBefore.pending_soonest_expires_at, f1.pending.pending_expires_at);

  // Inside the 7-day warning window (20d deadline → warn at day 13): both warned once.
  const warned = await runFilesGc(db, env, { now: at(created, 14 * DAY_MS) });
  assert.equal(warned.pending_warnings, 2);
  const mid = (await call('/admin/storage', { headers: adminHeaders })).json;
  assert.equal(mid.install.pending_warnings_sent, 2);
  assert.equal(mid.install.pending_files, 2);

  // Attest one; a later sweep in the window must not warn it again (or expire it).
  await attestRow(call, db, f1.file.id);
  const later = await runFilesGc(db, env, { now: at(created, 15 * DAY_MS) });
  assert.equal(later.pending_warnings, 0, 'already-warned and now attested: nothing new');
  assert.equal(later.pending_expired, 0);
  assert.equal((await call('/admin/storage', { headers: adminHeaders })).json.install.pending_warnings_sent, 2);

  // Past the pending deadline (day 20): f2 pending-expired; f1 attested is untouched.
  const due = await runFilesGc(db, env, { now: at(created, 21 * DAY_MS) });
  assert.equal(due.pending_expired, 1);
  assert.equal(due.files_expired, 1);
  const after = (await call('/admin/storage', { headers: adminHeaders })).json;
  assert.equal(after.install.pending_files, 0);
  assert.equal(after.install.pending_soonest_expires_at, null);
  assert.equal(after.install.pending_expired_files, 1);
  assert.equal(after.install.pending_expired_total, 1);
  assert.equal(after.install.pending_warnings_sent, 2);
  const wsAfter = after.workspaces.find((w) => w.workspace_id === 'ws_files');
  assert.equal(wsAfter.pending_files, 0);
  assert.equal(wsAfter.pending_warnings_sent, 2);
  assert.equal(wsAfter.pending_expired_files, 1);
  assert.equal(rowOf(db, f1.file.id).durable_at !== null, true, 'attested file kept its durable mirror');
  assert.equal(rowOf(db, f2.file.id).durable_at, null);
});

// ------------------------------------------------ quotas unchanged under C05B ---

test('quotas unchanged: workspace quota still enforced, and pending expiry frees the bytes it accounted', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, call, env } = await stack({
    ORBIT_FILES_WORKSPACE_QUOTA: '100',
    ORBIT_FILES_PENDING_MAX_SECONDS: '10',
    ORBIT_FILES_PENDING_WARN_SECONDS: '0',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '0',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const folder = await mkFolder(call, 'Quota');
  const first = await mkBinary(call, folder.id, 'a.bin', bytes(60, 30), 'application/octet-stream');
  const blocked = await call('/files', {
    method: 'POST', body: uploadForm({ folderId: folder.id, filename: 'b.bin', bytes: bytes(60, 31), mime: 'application/octet-stream' }),
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, 'quota_exceeded');
  const created = Date.parse(first.file.created_at);

  const usage = () => db.raw.prepare("SELECT bytes_used FROM obj_storage_usage WHERE scope_type = 'workspace' AND scope_id = 'ws_files'").get();
  assert.equal(Number(usage().bytes_used), 60);

  const gc = await runFilesGc(db, env, { now: at(created, 12_000) });
  assert.equal(gc.pending_expired, 1);
  assert.equal(gc.bytes_freed, 60);
  assert.equal(Number(usage().bytes_used), 0, 'pending expiry decremented the quota counters like any eviction');

  // Room is back: the same upload now succeeds.
  const retry = await mkBinary(call, folder.id, 'b.bin', bytes(60, 31), 'application/octet-stream');
  assert.equal(retry.file.retention_class, 'temp');
  assert.ok(retry.pending.pending_expires_at);
  assert.equal(Number(usage().bytes_used), 60);
});

// ---------------------------------------------------- error-free sweep scope ---

test('workspace-scoped sweep only touches that workspace and is human-only over HTTP', async () => {
  const policyStart = new Date(Date.now() - 5_000).toISOString();
  const { db, call, env } = await stack({
    ORBIT_FILES_PENDING_MAX_SECONDS: '10',
    ORBIT_FILES_PENDING_WARN_SECONDS: '0',
    ORBIT_FILES_PENDING_FINAL_WARN_SECONDS: '0',
    ORBIT_FILES_PENDING_POLICY_STARTED_AT: policyStart,
  });
  const folder = await mkFolder(call, 'Scoped');
  const a = await mkBinary(call, folder.id, 'a.bin', bytes(20, 40), 'application/octet-stream');
  const other = agentPrincipal(['files:read', 'files:write'], 'ws_other');
  const otherFolder = await call('/folders', { method: 'POST', auth: other, body: { name: 'Other' } });
  const b = await call('/files', {
    method: 'POST', auth: other,
    body: uploadForm({ folderId: otherFolder.json.folder.id, filename: 'b.bin', bytes: bytes(21, 41), mime: 'application/octet-stream' }),
  });
  const created = Date.parse(a.file.created_at);
  const gc = await runFilesGc(db, env, { now: at(created, 12_000), workspaceId: 'ws_files' });
  assert.equal(gc.pending_expired, 1);
  assert.equal(JSON.parse(rowOf(db, a.file.id).data_json).retention_state, 'expired');
  assert.equal(JSON.parse(rowOf(db, b.json.file.id).data_json).retention_state, undefined, 'other workspace untouched');
  assert.equal(count(db, 'obj_file_blobs', 'WHERE workspace_id = ?', 'ws_other'), 1);

  // Install-wide sweep cleans the other workspace too.
  const all = await runFilesGc(db, env, { now: at(created, 13_000) });
  assert.equal(all.pending_expired, 1);
  assert.equal(count(db, 'obj_file_blobs'), 0);

  // An agent token may not run the human-only GC route.
  const { mintAgentToken } = await import('./files-harness.mjs');
  const agent = await mintAgentToken(db, ['files:read', 'files:write', 'objects:read', 'artifacts:write'], 'ws_files', 'agent_gc');
  const forbidden = await call('/migrate/files/gc', { method: 'POST', headers: agent.headers });
  assert.equal(forbidden.status, 403);
});
