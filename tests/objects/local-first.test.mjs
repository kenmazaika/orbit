// Local-first file availability (ARCHITECTURE §6, D14, card G11).
//
// Covers: metadata + stable ids survive temp expiry (listing shows the expired
// state, opening explains it, Inbox refs resolve `expired`), the explicit
// rehydration path (POST /files/:id/rehydrate and PUT /files/:id/content on an
// expired file) restores availability under the same file id so old references
// work again, and authorization/validation on that path. Never touches production
// storage: in-memory D1 shim + blob store double only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, uploadForm, agentPrincipal, OTHER, attestRow } from './files-harness.mjs';
import { runFilesGc } from '../../worker/objects/files-gc.ts';

function bytes(n, seed) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = (i * 31 + seed * 17 + 7) % 256;
  return out;
}

const count = (db, table, where = '', ...args) =>
  Number(db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get(...args).c);

/**
 * Expire a temp file through the real GC sweep (accelerated TTL, no waiting).
 * Only an attested (durable) temp file is expiry-eligible, so attest first, then
 * pull its expires_at into the past and run the sweep.
 */
async function expireViaGc(s, fileId, opts = {}) {
  await attestRow(s.call, s.db, fileId);
  const past = new Date(Date.now() - 5000).toISOString();
  s.db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?').run(past, fileId);
  return runFilesGc(s.db, s.env, { now: new Date().toISOString(), ...opts });
}

test('expiry keeps metadata + stable id: GET /files/:id, listings, revisions and Inbox refs show expired', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '2' });
  const folder = await mkFolder(s.call, 'Reports');
  const pdf = await mkBinary(s.call, folder.id, 'sprint-report.pdf', bytes(120, 1), 'application/pdf');
  const md = await mkText(s.call, folder.id, 'notes.md', '# Notes');

  // Inbox notification referencing the PDF (the primary local-first use case).
  const made = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Sprint complete', body: 'Report ready', refs: [{ kind: 'file', id: pdf.file.id, label: 'View report' }] },
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const item = made.json.item;
  assert.equal(item.refs[0].state, 'ok');
  assert.equal(item.refs[0].content_available, true);

  const summary = await expireViaGc(s, pdf.file.id);
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.blobs_deleted, 1);

  // Metadata + stable id survive: the file row, its version history and the fields all stay.
  const meta = await s.call(`/files/${pdf.file.id}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.json.file.id, pdf.file.id);
  assert.equal(meta.json.file.filename, 'sprint-report.pdf');
  assert.equal(meta.json.file.size, 120);
  assert.equal(meta.json.file.retention_class, 'temp');
  assert.equal(meta.json.file.retention_state, 'expired');
  assert.equal(meta.json.file.content_available, false);
  assert.ok(meta.json.file.expires_at);
  assert.equal(count(s.db, 'obj_objects', 'WHERE id = ?', pdf.file.id), 1, 'row kept');

  const revs = await s.call(`/files/${pdf.file.id}/revisions`);
  assert.equal(revs.status, 200);
  assert.equal(revs.json.total, 1, 'revision metadata stays listable');

  // The listing keeps the expired file visible with its state...
  const listed = await s.call(`/files?folder_id=${folder.id}`);
  assert.equal(listed.status, 200);
  const listedFile = listed.json.files.find((f) => f.id === pdf.file.id);
  assert.ok(listedFile, 'expired file still listed');
  assert.equal(listedFile.retention_state, 'expired');
  assert.equal(listedFile.content_available, false);

  // ...unless the caller asks to hide expired entries.
  const hidden = await s.call(`/files?folder_id=${folder.id}&hide_expired=1`);
  assert.ok(!hidden.json.files.some((f) => f.id === pdf.file.id), 'hide_expired=1 drops it');
  assert.ok(hidden.json.files.some((f) => f.id === md.file.id), 'live files stay');
  const folderHidden = await s.call(`/folders/${folder.id}?hide_expired=1`);
  assert.equal(folderHidden.status, 200);
  assert.ok(!folderHidden.json.files.some((f) => f.id === pdf.file.id));
  assert.ok(folderHidden.json.files.some((f) => f.id === md.file.id));

  // Opening the file: an attested (durable) evicted file is retrieved on demand —
  // 202 rehydrating with the job id — instead of the legacy 410 + re-upload hint.
  const content = await s.call(`/files/${pdf.file.id}/content`);
  assert.equal(content.status, 202);
  assert.equal(content.json.error, 'rehydrating');
  assert.equal(content.json.state, 'rehydrating');
  assert.equal(content.json.file_id, pdf.file.id);
  assert.ok(content.json.job_id);
  assert.equal(content.headers.get('retry-after'), '2');

  // The Inbox reference stays openable: `ok` with retrieval:'on_demand' so the
  // viewer opens and triggers retrieval; content_available is false until restored.
  const ref = (await s.call(`/inbox/${item.id}`)).json.item.refs[0];
  assert.equal(ref.kind, 'file');
  assert.equal(ref.id, pdf.file.id);
  assert.equal(ref.state, 'ok');
  assert.equal(ref.available, true);
  assert.equal(ref.retrieval, 'on_demand');
  assert.equal(ref.content_available, false);
  assert.equal(ref.route.startsWith(`/files/${pdf.file.id}/view?from=inbox:`), true);
  assert.equal(ref.filename, 'sprint-report.pdf');
});

test('POST /files/:id/rehydrate restores the same file id (new version, fresh expiry) and the old Inbox ref works again', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Reports');
  const original = bytes(200, 3);
  const pdf = await mkBinary(s.call, folder.id, 'sprint-report.pdf', original, 'application/pdf');
  const item = (await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Sprint complete', body: 'Report ready', refs: [{ kind: 'file', id: pdf.file.id, label: 'View report' }] },
  })).json.item;

  await expireViaGc(s, pdf.file.id);
  // C04: the evicted attested file answers 202 rehydrating (and queues a job).
  const evicted = await s.call(`/files/${pdf.file.id}/content`);
  assert.equal(evicted.status, 202);
  assert.equal(evicted.json.error, 'rehydrating');
  assert.equal(count(s.db, 'obj_file_blobs'), 0);

  // Rehydrate with a fresh binary through the explicit endpoint (multipart `file`).
  const fresh = bytes(240, 9);
  const res = await s.call(`/files/${pdf.file.id}/rehydrate`, {
    method: 'POST',
    body: uploadForm({ filename: 'sprint-report.pdf', bytes: fresh, mime: 'application/pdf' }),
    auth: agentPrincipal(['files:read', 'files:write']),
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.rehydrated, true);
  assert.equal(res.json.duplicate, false);
  assert.equal(res.json.file.id, pdf.file.id, 'same stable id');
  assert.equal(res.json.file.filename, 'sprint-report.pdf');
  assert.equal(res.json.file.retention_class, 'temp');
  assert.equal(res.json.file.retention_state, 'active');
  assert.equal(res.json.file.content_available, true);
  assert.equal(res.json.version.version, 2, 'version N+1');
  assert.equal(res.json.version.size, 240);
  assert.equal(res.json.version.base_version_id, pdf.file.current_version_id);
  // The new version is unattested: no expiry until a bridge attests the new bytes.
  assert.equal(res.json.file.durable, false);
  assert.equal(res.json.file.expires_at, null);

  // Availability is back under the same id; bytes are the new ones; one blob stored.
  const content = await s.call(`/files/${pdf.file.id}/content`);
  assert.equal(content.status, 200);
  assert.deepEqual([...content.buffer], [...fresh]);
  assert.equal(count(s.db, 'obj_file_blobs'), 1);
  assert.equal(count(s.db, 'obj_file_versions', 'WHERE file_id = ?', pdf.file.id), 2, 'expired version metadata kept as history');

  // The OLD Inbox reference now resolves `ok` and opens again — same link.
  const ref = (await s.call(`/inbox/${item.id}`)).json.item.refs[0];
  assert.equal(ref.id, pdf.file.id);
  assert.equal(ref.state, 'ok');
  assert.equal(ref.available, true);
  assert.equal(ref.content_available, true);
  assert.equal(ref.route, `/files/${pdf.file.id}/view?from=inbox:${item.object_id}`);

  // Audit trail: file.rehydrated recorded once with the new version + expiry.
  const events = s.db.raw.prepare("SELECT payload_json FROM obj_events WHERE type = 'file.rehydrated' AND object_id = ?").all(pdf.file.id);
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0].payload_json);
  assert.equal(payload.id, pdf.file.id);
  assert.equal(payload.version, 2);
  assert.equal(payload.version_id, res.json.version.id);
  assert.equal(payload.previous_version_id, pdf.file.current_version_id);
  assert.equal(payload.expires_at, res.json.file.expires_at);

  // The rehydrated file behaves like any live temp file: a later GC sweep before
  // expiry leaves it alone; the superseded (blob-missing) version stays metadata-only.
  const noop = await runFilesGc(s.db, s.env, { now: new Date().toISOString() });
  assert.equal(noop.files_expired, 0);
  assert.equal((await s.call(`/files/${pdf.file.id}/content`)).status, 200);
  const oldVersion = s.db.raw.prepare('SELECT blob_missing_at FROM obj_file_versions WHERE id = ?').get(pdf.file.current_version_id);
  assert.ok(oldVersion.blob_missing_at, 'superseded expired version keeps its missing marker');

  // A second rehydrate is refused with 409 not_expired.
  const again = await s.call(`/files/${pdf.file.id}/rehydrate`, {
    method: 'POST',
    body: uploadForm({ filename: 'sprint-report.pdf', bytes: bytes(10, 4), mime: 'application/pdf' }),
  });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'not_expired');
  assert.equal(again.json.retention_state, 'active');
});

test('re-uploading the same bytes to an expired file is a real rehydration, not a duplicate no-op', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Reports');
  const original = bytes(150, 5);
  const pdf = await mkBinary(s.call, folder.id, 'same.pdf', original, 'application/pdf');
  await expireViaGc(s, pdf.file.id);

  const res = await s.call(`/files/${pdf.file.id}/content?base_version_id=${pdf.file.current_version_id}`, {
    method: 'PUT',
    body: original,
    headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.duplicate, false, 'same bytes still restore the binary');
  assert.equal(res.json.version.version, 2);
  assert.equal(res.json.file.content_available, true);
  assert.equal(res.json.file.retention_state, 'active');
  assert.equal((await s.call(`/files/${pdf.file.id}/content`)).status, 200);
  assert.equal(count(s.db, 'obj_file_blobs'), 1);
  assert.equal(count(s.db, 'obj_events', "WHERE type = 'file.rehydrated' AND object_id = ?", pdf.file.id), 1);
});

test('PUT /files/:id/content (base_version_id) on an expired file is the documented re-upload alias', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Reports');
  const pdf = await mkBinary(s.call, folder.id, 'alias.pdf', bytes(80, 6), 'application/pdf');
  const item = (await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Ready', body: 'x', refs: [{ kind: 'file', id: pdf.file.id }] },
  })).json.item;
  await expireViaGc(s, pdf.file.id);

  const replacement = bytes(90, 7);
  const res = await s.call(`/files/${pdf.file.id}/content?base_version_id=${pdf.file.current_version_id}`, {
    method: 'PUT',
    body: replacement,
    headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.file.id, pdf.file.id);
  assert.equal(res.json.file.retention_state, 'active');
  assert.equal(res.json.file.content_available, true);
  assert.equal(res.json.version.version, 2);
  assert.deepEqual([...(await s.call(`/files/${pdf.file.id}/content`)).buffer], [...replacement]);
  assert.equal((await s.call(`/inbox/${item.id}`)).json.item.refs[0].state, 'ok');

  // A stale base_version_id on an expired file still conflicts (precondition unchanged).
  await expireViaGc(s, pdf.file.id);
  const stale = await s.call(`/files/${pdf.file.id}/content?base_version_id=${pdf.file.current_version_id}`, {
    method: 'PUT',
    body: bytes(91, 8),
    headers: { 'content-type': 'application/pdf' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'conflict');
});

test('rehydrate authorization and validation: workspace-scoped, write scope required, live/deleted/text files refused', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Reports');
  const pdf = await mkBinary(s.call, folder.id, 'guarded.pdf', bytes(60, 2), 'application/pdf');
  const md = await mkText(s.call, folder.id, 'notes.md', '# Notes');
  const form = (n = 10) => uploadForm({ filename: 'x.pdf', bytes: bytes(n, 11), mime: 'application/pdf' });

  // A non-expired file is not rehydrated (409 not_expired).
  const live = await s.call(`/files/${pdf.file.id}/rehydrate`, { method: 'POST', body: form() });
  assert.equal(live.status, 409);
  assert.equal(live.json.error, 'not_expired');

  // A text file (authored, never expires) is refused too.
  const text = await s.call(`/files/${md.file.id}/rehydrate`, { method: 'POST', body: form() });
  assert.equal(text.status, 409);
  assert.equal(text.json.error, 'not_expired');

  await expireViaGc(s, pdf.file.id);

  // Read-only agent scope cannot rehydrate (write scope required).
  const ro = await s.call(`/files/${pdf.file.id}/rehydrate`, {
    method: 'POST', body: form(), auth: agentPrincipal(['files:read']),
  });
  assert.equal(ro.status, 403);
  assert.equal(ro.json.error, 'insufficient_scope');

  // Another workspace cannot see or rehydrate this file (404, no existence leak).
  const foreign = await s.call(`/files/${pdf.file.id}/rehydrate`, {
    method: 'POST', body: form(), auth: agentPrincipal(['*'], OTHER),
  });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.json.error, 'not_found');
  assert.equal((await s.call(`/files/${pdf.file.id}`, { auth: agentPrincipal(['files:read'], OTHER) })).status, 404);

  // Missing file part / empty bytes are bad requests.
  const noPart = await s.call(`/files/${pdf.file.id}/rehydrate`, { method: 'POST', body: new FormData() });
  assert.equal(noPart.status, 400);
  const empty = await s.call(`/files/${pdf.file.id}/rehydrate`, {
    method: 'POST', body: uploadForm({ filename: 'x.pdf', bytes: new Uint8Array(0), mime: 'application/pdf' }),
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error, 'empty_file');

  // Still expired after all the refused attempts.
  assert.equal((await s.call(`/files/${pdf.file.id}`)).json.file.retention_state, 'expired');

  // Deleted is terminal: a tombstone cannot be rehydrated back to life.
  await s.call(`/files/${pdf.file.id}`, { method: 'DELETE' });
  const dead = await s.call(`/files/${pdf.file.id}/rehydrate`, {
    method: 'POST', body: form(), auth: agentPrincipal(['*']),
  });
  assert.equal(dead.status, 404);
  assert.equal(dead.json.error, 'not_found');
  assert.equal(dead.json.state, 'deleted');
});
