// On-demand retrieval protocol + bridge API (C04; ARCHITECTURE §5, §7–§9, §12).
//
// Covers: missing blob + durable attestation → 202 rehydrating, one deduped
// rehydrate job and a file.rehydrate_requested event → bridge poll/claim →
// restore upload (sha/size verified, same version id restored in place) →
// content 200 with identical bytes; status endpoint states; dedupe; unattested
// legacy expired keeps 410 with no job; deleted stays 404; claim/lease/reclaim/
// token checks; failure backoff + 503 unavailable; zip 202; Inbox ref
// ok/on_demand; persist job on upload; admin counters; cross-workspace and auth
// boundaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stack, mkFolder, mkText, mkBinary, attestRow, agentPrincipal, uploadForm, OTHER,
} from './files-harness.mjs';
import { runFilesGc } from '../../worker/objects/files-gc.ts';
import { buildStorage } from '../../worker/objects/admin-storage.ts';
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
  'SELECT * FROM obj_file_versions WHERE file_id = ? ORDER BY version DESC LIMIT 1',
).get(fileId);

const bridge = (workspaceId, id = 'bridge_1') =>
  agentPrincipal(['files:read', 'files:write'], workspaceId, id);

/** Attest a temp file, pull its expiry into the past and run the real GC sweep. */
async function evictViaGc(s, fileId) {
  await attestRow(s.call, s.db, fileId);
  const past = new Date(Date.now() - 5000).toISOString();
  s.db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?').run(past, fileId);
  return runFilesGc(s.db, s.env, { now: new Date().toISOString() });
}

/** Poll → claim → PUT the original bytes for a pending rehydrate job. */
async function restoreViaBridge(s, fileId, versionId, payload, opts = {}) {
  const auth = opts.auth || bridge('ws_files');
  const list = await s.call('/bridge/files/jobs?kinds=rehydrate', { auth });
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const job = list.json.jobs.find((j) => j.file_id === fileId && j.version_id === versionId);
  assert.ok(job, 'rehydrate job offered to the bridge');
  const claim = await s.call(`/bridge/files/jobs/${job.id}/claim`, {
    method: 'POST', auth, body: { worker: 'test-bridge' },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  const put = await s.call(`/bridge/files/${fileId}/versions/${versionId}/blob`, {
    method: 'PUT', auth, body: payload,
    headers: {
      'x-orbit-job': job.id,
      'x-orbit-claim-token': claim.json.claim_token,
      'x-orbit-sha256': opts.sha256 || rowOf(s.db, 'obj_file_versions', versionId).content_hash,
      'content-type': 'application/pdf',
    },
  });
  return { job, claim: claim.json, put };
}

// --------------------------------------------------------------- lifecycle ---

test('on-demand retrieval lifecycle: evict → 202 rehydrating → bridge claim + restore → 200 identical bytes, same version id', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Reports');
  const payload = bytes(180, 11);
  const f = await mkBinary(s.call, folder.id, 'sprint-report.pdf', payload, 'application/pdf');

  // Upload created a persist job (automatic persistence, ARCHITECTURE §5.1).
  const persist = s.db.raw.prepare(
    "SELECT * FROM obj_file_jobs WHERE file_id = ? AND kind = 'persist'",
  ).get(f.file.id);
  assert.ok(persist, 'binary upload queued a persist job for the bridge');
  assert.equal(persist.version_id, f.version.id);
  assert.equal(persist.sha256, f.version.content_hash);

  const summary = await evictViaGc(s, f.file.id);
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.blobs_deleted, 1);
  assert.equal(count(s.db, 'obj_file_blobs'), 0);

  // Missing blob + durable attestation → 202 rehydrating + exactly one job.
  const first = await s.call(`/files/${f.file.id}/content`);
  assert.equal(first.status, 202);
  assert.equal(first.json.error, 'rehydrating');
  assert.equal(first.json.state, 'rehydrating');
  assert.equal(first.json.file_id, f.file.id);
  assert.equal(first.json.version_id, f.version.id);
  assert.ok(first.json.job_id);
  assert.equal(first.json.retry_after_ms, 1500);
  assert.equal(first.headers.get('retry-after'), '2');
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 1);

  // Audit event recorded once with reason + job id.
  const ev = s.db.raw.prepare(
    "SELECT * FROM obj_events WHERE type = 'file.rehydrate_requested' AND object_id = ?",
  ).all(f.file.id);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor, 'user:ken');
  const evPayload = JSON.parse(ev[0].payload_json);
  assert.equal(evPayload.file_id, f.file.id);
  assert.equal(evPayload.version_id, f.version.id);
  assert.equal(evPayload.sha256, f.version.content_hash);
  assert.equal(evPayload.reason, 'content');
  assert.equal(evPayload.job_id, first.json.job_id);
  assert.equal(ev[0].created_at.length > 10, true);

  // Status endpoint: rehydrating with the pending job + durable attestation.
  const status = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(status.status, 200);
  assert.equal(status.json.state, 'rehydrating');
  assert.equal(status.json.content_available, false);
  assert.equal(status.json.file_id, f.file.id);
  assert.equal(status.json.version_id, f.version.id);
  assert.equal(status.json.durable.attested, true);
  assert.equal(status.json.durable.sha256, f.version.content_hash);
  assert.equal(status.json.durable.bytes, 180);
  assert.equal(status.json.job.id, first.json.job_id);
  assert.equal(status.json.job.state, 'pending');
  assert.equal(status.json.retry_after_ms, 1500);
  assert.equal(status.json.unavailable_reason, null);

  // Metadata endpoints stay 200 and expose the derived state.
  const meta = await s.call(`/files/${f.file.id}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.json.file.state, 'rehydrating');
  assert.equal(meta.json.file.retention_state, 'expired');
  assert.equal(meta.json.file.durable, true);
  assert.equal(meta.json.file.retrieval, 'on_demand');

  // GET /files/:id/content?download=1 and HEAD also answer 202 (no duplicate job).
  const dl = await s.call(`/files/${f.file.id}/content?download=1`);
  assert.equal(dl.status, 202);
  const head = await s.call(`/files/${f.file.id}/content`, { method: 'HEAD' });
  assert.equal(head.status, 202);
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 1);

  // Bridge lists the job (rehydrate first) with the metadata it needs — no tokens/secrets.
  const list = await s.call('/bridge/files/jobs?limit=5', { auth: bridge('ws_files') });
  assert.equal(list.status, 200);
  const listed = list.json.jobs.find((j) => j.id === first.json.job_id);
  assert.ok(listed, 'job visible to its workspace bridge');
  assert.equal(listed.kind, 'rehydrate');
  assert.equal(listed.sha256, f.version.content_hash);
  assert.equal(listed.bytes, 180);
  assert.equal(listed.filename, 'sprint-report.pdf');
  assert.equal(listed.reason, 'content');
  assert.equal(listed.attempts, 0);
  assert.equal(listed.claim_token, undefined);
  assert.equal(listed.claim_token_hash, undefined);
  assert.equal(listed.storage_key, undefined);
  assert.ok(list.json.server_time);

  // Claim → lease + one-time raw token; a second claim is refused.
  const claim = await s.call(`/bridge/files/jobs/${first.json.job_id}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'prod:felix:the-rig' },
  });
  assert.equal(claim.status, 200);
  assert.equal(claim.json.job.state, 'claimed');
  assert.equal(claim.json.job.attempts, 1);
  assert.match(claim.json.claim_token, /^[0-9a-f]{32}$/);
  assert.ok(claim.json.lease_expires_at);
  const storedJob = rowOf(s.db, 'obj_file_jobs', first.json.job_id);
  assert.equal(storedJob.lease_owner, 'prod:felix:the-rig');
  assert.notEqual(storedJob.claim_token_hash, claim.json.claim_token, 'raw token never stored');
  assert.equal(storedJob.claim_token_hash.length, 64);

  const secondClaim = await s.call(`/bridge/files/jobs/${first.json.job_id}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'other-bridge' },
  });
  assert.equal(secondClaim.status, 409);
  assert.equal(secondClaim.json.error, 'not_claimable');

  // Restore upload: correct job, token, sha and size → same version restored in place.
  const put = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: payload,
    headers: {
      'x-orbit-job': first.json.job_id,
      'x-orbit-claim-token': claim.json.claim_token,
      'x-orbit-sha256': f.version.content_hash,
      'content-type': 'application/pdf',
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.ok, true);
  assert.equal(put.json.file.state, 'active');
  assert.equal(put.json.file.content_available, true);
  assert.equal(put.json.file.id, f.file.id);
  assert.equal(put.json.version.id, f.version.id, 'same version id restored in place');
  assert.equal(put.json.version.version, 1, 'no new version created');
  assert.equal(put.json.job.state, 'done');
  assert.ok(put.json.job.completed_at);

  // After restore: blob row + R2 object back, version active, job done, event.
  assert.equal(count(s.db, 'obj_file_blobs', 'WHERE workspace_id = ?', 'ws_files'), 1);
  assert.equal(s.blobs.blobs.size, 1);
  const version = rowOf(s.db, 'obj_file_versions', f.version.id);
  assert.equal(version.blob_missing_at, null);
  assert.ok(version.blob_id);
  assert.ok(version.durable_at, 'durable mirror kept');
  const row = rowOf(s.db, 'obj_objects', f.file.id);
  assert.equal(JSON.parse(row.data_json).retention_state, undefined, 'expired marker cleared');
  assert.equal(row.retention_class, 'temp');
  assert.ok(row.expires_at && Date.parse(row.expires_at) > Date.now() + 3000 * 1000, 'TTL re-armed');

  const rehydrated = s.db.raw.prepare(
    "SELECT * FROM obj_events WHERE type = 'file.rehydrated' AND object_id = ?",
  ).all(f.file.id);
  assert.equal(rehydrated.length, 1);
  assert.equal(rehydrated[0].actor, 'bridge:bridge_1');
  const rp = JSON.parse(rehydrated[0].payload_json);
  assert.equal(rp.file_id, f.file.id);
  assert.equal(rp.version_id, f.version.id);
  assert.equal(rp.sha256, f.version.content_hash);
  assert.equal(rp.bytes, 180);
  assert.equal(rp.job_id, first.json.job_id);
  assert.equal(rp.restored_version, 1);
  assert.equal(rp.via, 'bridge');

  // Content now 200 with identical bytes, metadata active, status active.
  const content = await s.call(`/files/${f.file.id}/content`);
  assert.equal(content.status, 200);
  assert.deepEqual([...content.buffer], [...payload]);
  const metaAfter = await s.call(`/files/${f.file.id}`);
  assert.equal(metaAfter.status, 200);
  assert.equal(metaAfter.json.file.state, 'active');
  assert.equal(metaAfter.json.file.content_available, true);
  assert.equal(metaAfter.json.file.retrieval, null);
  const statusAfter = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(statusAfter.json.state, 'active');
  assert.equal(statusAfter.json.content_available, true);
  assert.equal(statusAfter.json.job.state, 'done');
  assert.equal(statusAfter.json.retry_after_ms, null);

  // Double upload after restore → 409 already_active, bytes discarded, job stays done.
  const again = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: bytes(180, 99),
    headers: {
      'x-orbit-job': first.json.job_id,
      'x-orbit-claim-token': claim.json.claim_token,
      'x-orbit-sha256': f.version.content_hash,
    },
  });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'already_active');
  assert.equal(count(s.db, 'obj_file_blobs'), 1);
  assert.equal(s.blobs.blobs.size, 1);
});

// ------------------------------------------------------------------ dedupe ---

test('concurrent reads dedupe onto one rehydrate job (partial unique index) and reuse it', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(64, 2), 'application/pdf');
  await evictViaGc(s, f.file.id);

  const reads = await Promise.all([
    s.call(`/files/${f.file.id}/content`),
    s.call(`/files/${f.file.id}/content`),
    s.call(`/files/${f.file.id}/content?download=1`),
  ]);
  for (const r of reads) {
    assert.equal(r.status, 202);
    assert.equal(r.json.error, 'rehydrating');
  }
  const jobs = s.db.raw.prepare("SELECT * FROM obj_file_jobs WHERE file_id = ? AND kind = 'rehydrate'").all(f.file.id);
  assert.equal(jobs.length, 1, 'three concurrent reads collapsed onto one job');
  const ids = new Set(reads.map((r) => r.json.job_id));
  assert.deepEqual([...ids], [jobs[0].id]);
  const events = s.db.raw.prepare(
    "SELECT COUNT(*) AS c FROM obj_events WHERE type = 'file.rehydrate_requested' AND object_id = ?",
  ).get(f.file.id);
  assert.equal(Number(events.c), 1, 'one request event for one job');
});

// ----------------------------------------------------- unattested / deleted ---

test('unattested expired file keeps the legacy 410 + manual re-upload path and never queues a job', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'legacy.pdf', bytes(50, 3), 'application/pdf');
  // Simulate the legacy expired state (no obj_file_durable row).
  s.db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ?, data_json = json_set(data_json, '$.retention_state', 'expired') WHERE id = ?")
    .run('2020-01-01T00:00:00.000Z', f.file.id);
  s.db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE file_id = ?')
    .run(new Date().toISOString(), f.file.id);

  const content = await s.call(`/files/${f.file.id}/content`);
  assert.equal(content.status, 410);
  assert.equal(content.json.error, 'file_expired');
  assert.equal(content.json.state, 'expired');
  assert.equal(content.json.can_reupload, true);
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 0);

  const status = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(status.status, 200);
  assert.equal(status.json.state, 'expired');
  assert.equal(status.json.content_available, false);
  assert.equal(status.json.durable.attested, false);
  assert.equal(status.json.retrieval, null);

  const meta = await s.call(`/files/${f.file.id}`);
  assert.equal(meta.json.file.state, 'expired');
  assert.equal(meta.json.file.retrieval, null);

  // Manual rehydrate primitive still works as the legacy fallback.
  const rehyd = await s.call(`/files/${f.file.id}/rehydrate`, {
    method: 'POST', body: uploadForm({ filename: 'legacy.pdf', bytes: bytes(50, 4), mime: 'application/pdf' }),
  });
  assert.equal(rehyd.status, 200);
  assert.equal(rehyd.json.version.version, 2);
  assert.equal((await s.call(`/files/${f.file.id}/content`)).status, 200);
});

test('deleted files stay deleted: content 404, never queued, pending work cancelled and a purge job enqueued', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(72, 5), 'application/pdf');
  await evictViaGc(s, f.file.id);
  const pending = await s.call(`/files/${f.file.id}/content`);
  assert.equal(pending.status, 202);
  const jobId = pending.json.job_id;

  assert.equal((await s.call(`/files/${f.file.id}`, { method: 'DELETE' })).status, 200);

  const content = await s.call(`/files/${f.file.id}/content`);
  assert.equal(content.status, 404);
  assert.equal(content.json.state, 'deleted');
  const status = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(status.status, 200);
  assert.equal(status.json.state, 'deleted');
  assert.equal(status.json.content_available, false);

  // Pending rehydrate was cancelled; one purge job exists for the durable copy.
  const pendingJob = rowOf(s.db, 'obj_file_jobs', jobId);
  assert.equal(pendingJob.state, 'failed');
  assert.equal(pendingJob.last_error, 'file_deleted');
  const purge = s.db.raw.prepare("SELECT * FROM obj_file_jobs WHERE file_id = ? AND kind = 'purge'").all(f.file.id);
  assert.equal(purge.length, 1);
  assert.equal(purge[0].state, 'pending');
  assert.equal(purge[0].version_id, f.version.id);
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate' AND state IN ('pending','claimed')", f.file.id), 0);

  // Bridge can claim + complete the purge job.
  const list = await s.call('/bridge/files/jobs?kinds=purge', { auth: bridge('ws_files') });
  assert.ok(list.json.jobs.some((j) => j.id === purge[0].id));
  const claim = await s.call(`/bridge/files/jobs/${purge[0].id}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  assert.equal(claim.status, 200);
  const done = await s.call(`/bridge/files/jobs/${purge[0].id}/complete`, {
    method: 'POST', auth: bridge('ws_files'), body: { claim_token: claim.json.claim_token },
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.job.state, 'done');
  // Completing a non-purge job via /complete is refused (persist/rehydrate complete via attest/blob).
  const persistJob = s.db.raw.prepare("SELECT * FROM obj_file_jobs WHERE file_id = ? AND kind = 'persist'").get(f.file.id);
  if (persistJob) {
    const bad = await s.call(`/bridge/files/jobs/${persistJob.id}/complete`, {
      method: 'POST', auth: bridge('ws_files'), body: {},
    });
    assert.equal(bad.status, 409);
    assert.equal(bad.json.error, 'complete_via_attestation');
  }

  // A deleted evicted file is never re-enqueued even by a direct status poll.
  const afterDelete = await s.call(`/files/${f.file.id}/content`);
  assert.equal(afterDelete.status, 404);
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 1, 'no new rehydrate job after delete');
});

// ---------------------------------------------------- claim / lease / fail ---

test('claim lease: expired lease is reclaimable, attempts increment, bad tokens are refused', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(40, 6), 'application/pdf');
  await evictViaGc(s, f.file.id);
  const read = await s.call(`/files/${f.file.id}/content`);
  const jobId = read.json.job_id;

  const claim1 = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'bridge-a' },
  });
  assert.equal(claim1.status, 200);
  assert.equal(claim1.json.job.attempts, 1);

  // While the lease is live the job is not listed and not claimable.
  const listedLive = await s.call('/bridge/files/jobs', { auth: bridge('ws_files') });
  assert.equal(listedLive.json.jobs.some((j) => j.id === jobId), false);
  const claimAgain = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'bridge-b' },
  });
  assert.equal(claimAgain.status, 409);
  assert.equal(claimAgain.json.error, 'not_claimable');

  // While the lease is live a wrong claim token is refused on fail and on PUT.
  const wrongTokenFail = await s.call(`/bridge/files/jobs/${jobId}/fail`, {
    method: 'POST', auth: bridge('ws_files'), body: { error: 'x', claim_token: 'deadbeef' },
  });
  assert.equal(wrongTokenFail.status, 409);
  assert.equal(wrongTokenFail.json.error, 'claim_lost');
  const wrongTokenPut = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: bytes(40, 6),
    headers: { 'x-orbit-job': jobId, 'x-orbit-claim-token': 'deadbeef' },
  });
  assert.equal(wrongTokenPut.status, 409);
  assert.equal(wrongTokenPut.json.error, 'claim_lost');

  // Expire the lease: the job is reclaimable and the old token no longer works.
  s.db.raw.prepare('UPDATE obj_file_jobs SET lease_expires_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 1000).toISOString(), jobId);
  const listed = await s.call('/bridge/files/jobs', { auth: bridge('ws_files') });
  assert.equal(listed.json.jobs.some((j) => j.id === jobId), true, 'expired lease is listed for reclaim');

  const claim2 = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'bridge-b' },
  });
  assert.equal(claim2.status, 200);
  assert.equal(claim2.json.job.attempts, 2);
  assert.notEqual(claim2.json.claim_token, claim1.json.claim_token);

  const staleTokenFail = await s.call(`/bridge/files/jobs/${jobId}/fail`, {
    method: 'POST', auth: bridge('ws_files'), body: { error: 'nope', claim_token: claim1.json.claim_token },
  });
  assert.equal(staleTokenFail.status, 409);
  assert.equal(staleTokenFail.json.error, 'claim_lost');

  const staleTokenPut = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: bytes(40, 6),
    headers: { 'x-orbit-job': jobId, 'x-orbit-claim-token': claim1.json.claim_token },
  });
  assert.equal(staleTokenPut.status, 409);
  assert.equal(staleTokenPut.json.error, 'claim_lost');
});

test('failure handling: retryable backoff → pending, non-retryable → failed → 503 unavailable_reason → cooldown then re-queue', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(52, 7), 'application/pdf');
  await evictViaGc(s, f.file.id);
  const read = await s.call(`/files/${f.file.id}/content`);
  const jobId = read.json.job_id;

  // Retryable failure → pending with exponential backoff (not listed until due).
  const claim = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  const retry = await s.call(`/bridge/files/jobs/${jobId}/fail`, {
    method: 'POST', auth: bridge('ws_files'),
    body: { error: 'r2_timeout', retryable: true, claim_token: claim.json.claim_token },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.job.state, 'pending');
  assert.ok(retry.json.job.next_attempt_at && Date.parse(retry.json.job.next_attempt_at) > Date.now());
  assert.equal(retry.json.job.last_error, 'r2_timeout');

  const notDue = await s.call('/bridge/files/jobs', { auth: bridge('ws_files') });
  assert.equal(notDue.json.jobs.some((j) => j.id === jobId), false, 'backoff respected');
  const tooEarly = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  assert.equal(tooEarly.status, 409);

  // Make it due, reclaim, then fail non-retryably (bridge lost its local copy).
  s.db.raw.prepare('UPDATE obj_file_jobs SET next_attempt_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 1000).toISOString(), jobId);
  const claim2 = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  assert.equal(claim2.status, 200);
  const terminal = await s.call(`/bridge/files/jobs/${jobId}/fail`, {
    method: 'POST', auth: bridge('ws_files'),
    body: { error: 'durable_copy_missing', retryable: false, claim_token: claim2.json.claim_token },
  });
  assert.equal(terminal.status, 200);
  assert.equal(terminal.json.job.state, 'failed');
  assert.ok(terminal.json.job.completed_at);

  // Content read now answers 503 rehydration_unavailable with the reason (no spin).
  const unavailable = await s.call(`/files/${f.file.id}/content`);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.json.error, 'rehydration_unavailable');
  assert.equal(unavailable.json.state, 'evicted');
  assert.equal(unavailable.json.unavailable_reason, 'durable_copy_missing');
  assert.equal(unavailable.headers.get('retry-after'), '30');
  const status = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(status.json.state, 'evicted');
  assert.equal(status.json.unavailable_reason, 'durable_copy_missing');
  assert.equal(status.json.job.state, 'failed');
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 1, 'no immediate re-queue during cooldown');

  // After the 10-minute cooldown a new explicit read re-queues a fresh job.
  s.db.raw.prepare("UPDATE obj_file_jobs SET completed_at = ?, updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), new Date(Date.now() - 11 * 60 * 1000).toISOString(), jobId);
  const requeued = await s.call(`/files/${f.file.id}/content`);
  assert.equal(requeued.status, 202);
  assert.notEqual(requeued.json.job_id, jobId);
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 2);
});

test('restore upload validation: sha/size mismatch fail the job and store nothing; oversized is 413', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600', ORBIT_FILES_MAX_BYTES: '1024' });
  const folder = await mkFolder(s.call, 'Docs');
  const payload = bytes(50, 8);
  const f = await mkBinary(s.call, folder.id, 'report.pdf', payload, 'application/pdf');
  await evictViaGc(s, f.file.id);
  const read = await s.call(`/files/${f.file.id}/content`);
  const jobId = read.json.job_id;

  const claim = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  const headers = (job, token, sha) => ({
    'x-orbit-job': job, 'x-orbit-claim-token': token, ...(sha ? { 'x-orbit-sha256': sha } : {}),
  });

  // Wrong body (sha mismatch) → 409 and the job is failed non-retryable.
  const wrongSha = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: bytes(50, 77),
    headers: headers(jobId, claim.json.claim_token, f.version.content_hash),
  });
  assert.equal(wrongSha.status, 409);
  assert.equal(wrongSha.json.error, 'sha_mismatch');
  const failedJob = rowOf(s.db, 'obj_file_jobs', jobId);
  assert.equal(failedJob.state, 'failed');
  assert.equal(failedJob.last_error, 'sha_mismatch');
  assert.equal(count(s.db, 'obj_file_blobs'), 0, 'no blob stored on rejected restore');
  assert.equal(s.blobs.blobs.size, 0);
  assert.equal(versionOf(s.db, f.file.id).blob_missing_at !== null, true, 'version stays evicted');

  // Fresh job: wrong size (correct hash impossible for changed bytes but length check comes first? sha is checked first) —
  // send a body whose sha matches nothing → sha_mismatch; test size separately by tampering the job's expected bytes.
  s.db.raw.prepare("UPDATE obj_file_jobs SET completed_at = ?, updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), new Date(Date.now() - 11 * 60 * 1000).toISOString(), jobId);
  const read2 = await s.call(`/files/${f.file.id}/content`);
  assert.equal(read2.status, 202);
  const job2 = read2.json.job_id;
  const claim2 = await s.call(`/bridge/files/jobs/${job2}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  // Tamper the job's expected size so the same bytes trip size_mismatch.
  s.db.raw.prepare('UPDATE obj_file_jobs SET bytes = ? WHERE id = ?').run(999, job2);
  const wrongSize = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: payload,
    headers: headers(job2, claim2.json.claim_token, f.version.content_hash),
  });
  assert.equal(wrongSize.status, 409);
  assert.equal(wrongSize.json.error, 'size_mismatch');
  assert.equal(rowOf(s.db, 'obj_file_jobs', job2).state, 'failed');

  // Oversized body is refused before any hash comparison.
  s.db.raw.prepare("UPDATE obj_file_jobs SET completed_at = ?, updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), new Date(Date.now() - 11 * 60 * 1000).toISOString(), job2);
  const read3 = await s.call(`/files/${f.file.id}/content`);
  const job3 = read3.json.job_id;
  const claim3 = await s.call(`/bridge/files/jobs/${job3}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  const tooBig = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: bytes(2048, 1),
    headers: headers(job3, claim3.json.claim_token),
  });
  assert.equal(tooBig.status, 413);
  assert.equal(count(s.db, 'obj_file_blobs'), 0);

  // A missing / unknown job header is refused.
  const noJob = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: bridge('ws_files'), body: payload, headers: {},
  });
  assert.equal(noJob.status, 400);
  assert.equal(noJob.json.error, 'job_required');
});

// ----------------------------------------------- cross-workspace + auth -------

test('cross-workspace isolation: another workspace bridge cannot see, claim or restore this job', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(60, 9), 'application/pdf');
  await evictViaGc(s, f.file.id);
  const read = await s.call(`/files/${f.file.id}/content`);
  const jobId = read.json.job_id;
  const otherAuth = bridge(OTHER, 'bridge_other');

  // Job is invisible to the other workspace's bridge.
  const otherList = await s.call('/bridge/files/jobs', { auth: otherAuth });
  assert.equal(otherList.status, 200);
  assert.equal(otherList.json.jobs.some((j) => j.id === jobId), false);
  assert.equal(otherList.json.jobs.some((j) => j.file_id === f.file.id), false);

  // It cannot claim the job, fail it, or read its bytes.
  const claimForeign = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: otherAuth, body: { worker: 'evil' },
  });
  assert.equal(claimForeign.status, 404);
  const failForeign = await s.call(`/bridge/files/jobs/${jobId}/fail`, {
    method: 'POST', auth: otherAuth, body: { error: 'x', retryable: false },
  });
  assert.equal(failForeign.status, 404);
  const blobForeign = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    auth: otherAuth,
  });
  assert.equal(blobForeign.status, 404);

  // Own bridge claims it, but the other workspace still cannot upload the restore.
  const claim = await s.call(`/bridge/files/jobs/${jobId}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'own' },
  });
  assert.equal(claim.status, 200);
  const putForeign = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, {
    method: 'PUT', auth: otherAuth, body: bytes(60, 9),
    headers: { 'x-orbit-job': jobId, 'x-orbit-claim-token': claim.json.claim_token },
  });
  assert.equal(putForeign.status, 404);

  // No cross-workspace job row was ever created or modified.
  const jobs = s.db.raw.prepare('SELECT workspace_id FROM obj_file_jobs WHERE id = ?').all(jobId);
  assert.deepEqual(jobs.map((j) => j.workspace_id), ['ws_files']);
  assert.equal(rowOf(s.db, 'obj_file_jobs', jobId).lease_owner, 'own');

  // A foreign user cannot read the file's status/content either (404, no leak).
  const foreignUser = { kind: 'user', id: 'other', workspaceId: OTHER, scopes: ['*'] };
  assert.equal((await s.call(`/files/${f.file.id}/content-status`, { auth: foreignUser })).status, 404);
  assert.equal((await s.call(`/files/${f.file.id}/content`, { auth: foreignUser })).status, 404);
});

test('auth boundaries: human sessions are refused on /bridge/*, scopes are enforced, persisted job bytes need a job', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(48, 10), 'application/pdf');
  await evictViaGc(s, f.file.id);
  const read = await s.call(`/files/${f.file.id}/content`);
  const jobId = read.json.job_id;

  // Human session → 403 agent_only on every bridge route.
  const humanList = await s.call('/bridge/files/jobs');
  assert.equal(humanList.status, 403);
  assert.equal(humanList.json.error, 'agent_only');
  const humanClaim = await s.call(`/bridge/files/jobs/${jobId}/claim`, { method: 'POST', body: {} });
  assert.equal(humanClaim.status, 403);
  assert.equal(humanClaim.json.error, 'agent_only');

  // Agent with read-only scope can list but cannot claim/put.
  const readOnly = agentPrincipal(['files:read'], 'ws_files', 'ro_agent');
  assert.equal((await s.call('/bridge/files/jobs', { auth: readOnly })).status, 200);
  const roClaim = await s.call(`/bridge/files/jobs/${jobId}/claim`, { method: 'POST', auth: readOnly, body: {} });
  assert.equal(roClaim.status, 403);
  assert.equal(roClaim.json.error, 'insufficient_scope');
  assert.equal(roClaim.json.need, 'files:write');

  // Agent with write-only scope cannot list jobs.
  const writeOnly = agentPrincipal(['files:write'], 'ws_files', 'wo_agent');
  const woList = await s.call('/bridge/files/jobs', { auth: writeOnly });
  assert.equal(woList.status, 403);
  assert.equal(woList.json.need, 'files:read');

  // Unrelated-scope agent is refused on both.
  const noScope = agentPrincipal(['inbox:read'], 'ws_files', 'noscope');
  assert.equal((await s.call('/bridge/files/jobs', { auth: noScope })).status, 403);

  // Content-status requires files:read for agents.
  const statusNoScope = await s.call(`/files/${f.file.id}/content-status`, { auth: noScope });
  assert.equal(statusNoScope.status, 403);
  const statusOk = await s.call(`/files/${f.file.id}/content-status`, { auth: readOnly });
  assert.equal(statusOk.status, 200);

  // GET blob bytes requires an outstanding persist/rehydrate job (not a general exfiltration path).
  const freshBytes = bytes(44, 19);
  const fresh = await mkBinary(s.call, folder.id, 'fresh.pdf', freshBytes, 'application/pdf');
  const persistJob = s.db.raw.prepare("SELECT * FROM obj_file_jobs WHERE file_id = ? AND kind = 'persist'").get(fresh.file.id);
  assert.equal(persistJob.state, 'pending');
  const okBytes = await s.call(`/bridge/files/${fresh.file.id}/versions/${fresh.version.id}/blob`, { auth: readOnly });
  assert.equal(okBytes.status, 200);
  assert.deepEqual([...okBytes.buffer], [...freshBytes]);
  assert.equal(okBytes.headers.get('x-orbit-sha256'), fresh.version.content_hash);
  // A version with no job at all answers 409 no_job.
  const md = await mkText(s.call, folder.id, 'notes.md', '# Notes');
  const noJob = await s.call(`/bridge/files/${md.file.id}/versions/${md.version.id}/blob`, { auth: readOnly });
  assert.equal(noJob.status, 409);
  assert.equal(noJob.json.error, 'no_job');
});

// ------------------------------------------------------------- consumers ---

test('zip download enqueues retrieval for durable-evicted entries and answers 202 until restored', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Bundle');
  await mkText(s.call, folder.id, 'README.md', '# Bundle');
  const pdf = await mkBinary(s.call, folder.id, 'report.pdf', bytes(90, 12), 'application/pdf');
  await evictViaGc(s, pdf.file.id);

  const zip = await s.call(`/folders/${folder.id}/zip`);
  assert.equal(zip.status, 202);
  assert.equal(zip.json.error, 'rehydrating');
  assert.equal(zip.json.state, 'rehydrating');
  assert.deepEqual(zip.json.files.map((x) => x.file_id), [pdf.file.id]);
  assert.equal(zip.json.files[0].state, 'rehydrating');
  assert.equal(zip.headers.get('retry-after'), '2');
  const job = s.db.raw.prepare("SELECT * FROM obj_file_jobs WHERE file_id = ? AND kind = 'rehydrate'").get(pdf.file.id);
  assert.equal(job.reason, 'zip');
  assert.equal(job.state, 'pending');

  const restored = await restoreViaBridge(s, pdf.file.id, pdf.version.id, bytes(90, 12));
  assert.equal(restored.put.status, 200);

  const zip2 = await s.call(`/folders/${folder.id}/zip`);
  assert.equal(zip2.status, 200);
  assert.ok(zip2.buffer.length > 0, 'zip stream produced after restore');
});

test('artifact attachment images and explicit revision reads route through the same rehydrate logic', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const art = await s.call('/artifacts', { method: 'POST', body: { title: 'Piece' } });
  const artifactId = art.json.artifact?.id || art.json.id;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
  const img = await mkBinary(s.call, folder.id, 'cover.png', png, 'image/png');
  await attestRow(s.call, s.db, img.file.id);
  if (artifactId) {
    const attach = await s.call(`/artifacts/${artifactId}/files`, {
      method: 'POST', body: { file_ids: [img.file.id] },
    });
    assert.equal(attach.status, 201, JSON.stringify(attach.json));
  }
  await evictViaGc(s, img.file.id);

  // Artifact attachment content URL is GET /files/:id/content → same 202 contract.
  const content = await s.call(`/files/${img.file.id}/content`);
  assert.equal(content.status, 202);
  assert.equal(content.json.error, 'rehydrating');
  if (artifactId) {
    const listed = await s.call(`/artifacts/${artifactId}/files`);
    assert.equal(listed.status, 200);
    // Metadata and the attachment link stay readable while the blob is evicted.
    assert.ok(listed.json.files.some((f) => f.id === img.file.id));
  }
  await restoreViaBridge(s, img.file.id, img.version.id, png);
  const back = await s.call(`/files/${img.file.id}/content`, { auth: userPrincipalFix() });
  assert.equal(back.status, 200);
  assert.deepEqual([...back.buffer], [...png]);
});

function userPrincipalFix() {
  return { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] };
}

test('explicit revision read (?version=) of an evicted durable version enqueues and restores that version', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const v1 = bytes(64, 21);
  const v2 = bytes(80, 22);
  const f = await mkBinary(s.call, folder.id, 'report.pdf', v1, 'application/pdf');
  const v1Id = f.version.id;
  const v1Hash = f.version.content_hash;
  await attestRow(s.call, s.db, f.file.id);

  // Replace with a new version; the superseded v1 keeps its attestation.
  const replace = await s.call(`/files/${f.file.id}/content`, {
    method: 'PUT', body: v2, headers: { 'content-type': 'application/pdf', 'if-match': v1Hash },
  });
  assert.equal(replace.status, 200, JSON.stringify(replace.json));
  const v2Id = replace.json.version.id;
  // Simulate eviction of the superseded v1 blob only.
  s.db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE id = ?')
    .run(new Date().toISOString(), v1Id);

  // Current version still serves 200.
  const current = await s.call(`/files/${f.file.id}/content`);
  assert.equal(current.status, 200);
  assert.deepEqual([...current.buffer], [...v2]);

  const rev = await s.call(`/files/${f.file.id}/content?version=${v1Id}`);
  assert.equal(rev.status, 202);
  assert.equal(rev.json.error, 'rehydrating');
  assert.equal(rev.json.version_id, v1Id);
  const job = s.db.raw.prepare("SELECT * FROM obj_file_jobs WHERE version_id = ? AND kind = 'rehydrate'").get(v1Id);
  assert.ok(job, 'job keyed by the explicit version');
  assert.equal(job.sha256, v1Hash);

  const restored = await restoreViaBridge(s, f.file.id, v1Id, v1);
  assert.equal(restored.put.status, 200, JSON.stringify(restored.put.json));
  const revBack = await s.call(`/files/${f.file.id}/content?version=${v1Id}`);
  assert.equal(revBack.status, 200);
  assert.deepEqual([...revBack.buffer], [...v1]);
  assert.notEqual(v1Id, v2Id);
});

// ----------------------------------------------------- status + counters ---

test('content-status reports active / evicted / rehydrating / deleted / missing states', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(30, 13), 'application/pdf');

  const active = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(active.status, 200);
  assert.equal(active.json.state, 'active');
  assert.equal(active.json.content_available, true);
  assert.equal(active.json.durable.attested, false);
  assert.equal(active.json.job, null);
  assert.equal(active.json.retry_after_ms, null);

  await evictViaGc(s, f.file.id);
  const evicted = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(evicted.json.state, 'evicted');
  assert.equal(evicted.json.content_available, false);
  assert.equal(evicted.json.durable.attested, true);
  assert.equal(evicted.json.retrieval, 'on_demand');
  assert.equal(evicted.json.retry_after_ms, 1500);
  assert.equal(evicted.json.durable.attested_at !== null, true);

  // Status polls are metadata-only: no job is created by polling.
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind = 'rehydrate'", f.file.id), 0);

  await s.call(`/files/${f.file.id}/content`);
  const rehydrating = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(rehydrating.json.state, 'rehydrating');
  assert.equal(rehydrating.json.job.state, 'pending');

  // Unknown / foreign ids → 404.
  assert.equal((await s.call('/files/file_0000000000000000/content-status')).status, 404);
  const foreign = { kind: 'user', id: 'o', workspaceId: OTHER, scopes: ['*'] };
  assert.equal((await s.call(`/files/${f.file.id}/content-status`, { auth: foreign })).status, 404);

  // Deleted → deleted state.
  await s.call(`/files/${f.file.id}`, { method: 'DELETE' });
  const deleted = await s.call(`/files/${f.file.id}/content-status`);
  assert.equal(deleted.json.state, 'deleted');
  assert.equal(deleted.json.content_available, false);
});

test('admin storage exposes durable/evicted/rehydration counters', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(64, 14), 'application/pdf');
  await evictViaGc(s, f.file.id);

  let storage = await buildStorage(s.db, s.env);
  assert.equal(storage.install.durable_attested_versions, 1);
  assert.equal(storage.install.durable_bytes_attested, 64);
  assert.equal(storage.install.evicted_files, 1);
  assert.equal(storage.install.rehydration_queue.pending, 0);
  assert.equal(storage.install.rehydration_completed_24h, 0);
  const ws = storage.workspaces.find((w) => w.workspace_id === 'ws_files');
  assert.equal(ws.durable_attested_versions, 1);
  assert.equal(ws.durable_bytes_attested, 64);
  assert.equal(ws.evicted_files, 1);
  assert.equal(ws.rehydration_queue.pending, 0);

  await s.call(`/files/${f.file.id}/content`);
  storage = await buildStorage(s.db, s.env);
  assert.equal(storage.install.rehydration_queue.pending, 1);
  assert.equal(storage.workspaces.find((w) => w.workspace_id === 'ws_files').rehydration_queue.pending, 1);

  const restored = await restoreViaBridge(s, f.file.id, f.version.id, bytes(64, 14));
  assert.equal(restored.put.status, 200);
  storage = await buildStorage(s.db, s.env);
  assert.equal(storage.install.rehydration_queue.pending, 0);
  assert.equal(storage.install.rehydration_completed_24h, 1);
  assert.equal(storage.install.evicted_files, 0);
  assert.equal(storage.install.rehydration_failures_24h, 0);

  // A failed restore is counted as a failure.
  const f2 = await mkBinary(s.call, folder.id, 'second.pdf', bytes(40, 15), 'application/pdf');
  await evictViaGc(s, f2.file.id);
  const read = await s.call(`/files/${f2.file.id}/content`);
  const claim = await s.call(`/bridge/files/jobs/${read.json.job_id}/claim`, {
    method: 'POST', auth: bridge('ws_files'), body: { worker: 'b' },
  });
  await s.call(`/bridge/files/jobs/${read.json.job_id}/fail`, {
    method: 'POST', auth: bridge('ws_files'),
    body: { error: 'durable_copy_missing', retryable: false, claim_token: claim.json.claim_token },
  });
  storage = await buildStorage(s.db, s.env);
  assert.equal(storage.install.rehydration_queue.failed_24h, 1);
  assert.equal(storage.install.rehydration_failures_24h, 1);
});

// -------------------------------------------------- persist (phone upload) ---

test('a fresh binary upload queues a persist job the bridge can download, hash and attest', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Uploads');
  const payload = bytes(110, 16);
  const upload = await s.call('/files', {
    method: 'POST', body: uploadForm({ folderId: folder.id, filename: 'phone.pdf', bytes: payload, mime: 'application/pdf' }),
  });
  assert.equal(upload.status, 201);
  assert.equal(upload.json.file.durable, false);
  const fileId = upload.json.file.id;
  const versionId = upload.json.version.id;

  const auth = bridge('ws_files');
  const list = await s.call('/bridge/files/jobs?kinds=persist', { auth });
  const job = list.json.jobs.find((j) => j.file_id === fileId);
  assert.ok(job, 'persist job offered');
  assert.equal(job.kind, 'persist');
  assert.equal(job.sha256, upload.json.version.content_hash);
  assert.equal(job.bytes, 110);

  const claim = await s.call(`/bridge/files/jobs/${job.id}/claim`, {
    method: 'POST', auth, body: { worker: 'b' },
  });
  assert.equal(claim.status, 200);

  const bytesResp = await s.call(`/bridge/files/${fileId}/versions/${versionId}/blob`, { auth });
  assert.equal(bytesResp.status, 200);
  assert.deepEqual([...bytesResp.buffer], [...payload]);
  assert.equal(bytesResp.headers.get('x-orbit-sha256'), upload.json.version.content_hash);
  assert.equal(bytesResp.headers.get('cache-control'), 'no-store');

  // Text versions never get a job.
  const md = await mkText(s.call, folder.id, 'note.md', '# hi');
  assert.equal(count(s.db, 'obj_file_jobs', 'WHERE file_id = ?', md.file.id), 0);

  // Attestation with the job id completes the persist job.
  const attest = await s.call(`/files/${fileId}/versions/${versionId}/durable`, {
    method: 'POST', auth,
    body: { sha256: upload.json.version.content_hash, bytes: 110, job_id: job.id },
  });
  assert.equal(attest.status, 200, JSON.stringify(attest.json));
  assert.equal(rowOf(s.db, 'obj_file_jobs', job.id).state, 'done');
  assert.equal(attest.json.file.durable, true);
});

// -------------------------------------------------- freshness gate (A.2) ---

test('freshness gate: a stale attestation blocks eviction past expires_at; re-attesting the same sha refreshes verified_at', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const payload = bytes(80, 30);
  const f = await mkBinary(s.call, folder.id, 'report.pdf', payload, 'application/pdf');
  await attestRow(s.call, s.db, f.file.id);

  const stale = new Date(Date.now() - 80 * 3600 * 1000).toISOString();
  s.db.raw.prepare('UPDATE obj_file_durable SET verified_at = ?, created_at = ? WHERE file_id = ?')
    .run(stale, stale, f.file.id);
  s.db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 5000).toISOString(), f.file.id);

  // Pure state helper: stale verification is not expiry-eligible; fresh is.
  const row = rowOf(s.db, 'obj_objects', f.file.id);
  assert.equal(retentionStateOf(row, Date.now(), { verifiedAt: stale, freshnessSeconds: 259200 }), 'active');
  assert.equal(retentionStateOf(row, Date.now(), { verifiedAt: new Date().toISOString(), freshnessSeconds: 259200 }), 'expired');

  // GC must NOT evict: stale verification (bridge not reconciling) blocks eviction.
  const blocked = await runFilesGc(s.db, s.env, { now: new Date().toISOString() });
  assert.equal(blocked.files_expired, 0);
  assert.equal(blocked.blobs_deleted, 0);
  assert.equal(count(s.db, 'obj_file_blobs'), 1);
  assert.equal(s.blobs.blobs.size, 1);
  assert.equal((await s.call(`/files/${f.file.id}/content`)).status, 200);
  assert.equal((await s.call(`/files/${f.file.id}`)).json.file.state, 'active');

  // Admin storage surfaces the freshness window and the stale count.
  const storage = await buildStorage(s.db, s.env);
  assert.equal(storage.install.durable_freshness_seconds, 259200);
  assert.equal(storage.install.limits.durable_freshness_seconds, 259200);
  assert.equal(storage.install.durable_stale_versions, 1);

  // Re-attesting the same sha refreshes verified_at (idempotent: one row, one
  // file.durable event, plus a file.durable_refreshed audit event).
  const before = rowOf(s.db, 'obj_objects', f.file.id).durable_at;
  const refresh = await attestRow(s.call, s.db, f.file.id);
  assert.equal(refresh.duplicate, true);
  assert.equal(count(s.db, 'obj_file_durable', 'WHERE file_id = ?', f.file.id), 1, 'no duplicate attestation row');
  assert.equal(count(s.db, 'obj_events', "WHERE type = 'file.durable'"), 1, 'no duplicate file.durable event');
  assert.equal(count(s.db, 'obj_events', "WHERE type = 'file.durable_refreshed'"), 1);
  const durableRow = s.db.raw.prepare('SELECT * FROM obj_file_durable WHERE file_id = ?').get(f.file.id);
  assert.ok(Date.parse(durableRow.verified_at) > Date.parse(stale), 'verified_at refreshed');
  assert.ok(Date.now() - Date.parse(durableRow.verified_at) < 60_000);
  assert.equal(refresh.durable.verified_at, durableRow.verified_at);
  assert.equal(rowOf(s.db, 'obj_objects', f.file.id).durable_at, before, 'durable_at mirror unchanged on refresh');
  // Refresh restarts the eviction clock.
  assert.ok(Date.parse(rowOf(s.db, 'obj_objects', f.file.id).expires_at) > Date.now() + 3000 * 1000);
  assert.equal((await buildStorage(s.db, s.env)).install.durable_stale_versions, 0);

  // Once verified_at is fresh again, expiry can resume: pull expires_at past and GC evicts.
  s.db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 5000).toISOString(), f.file.id);
  const summary = await runFilesGc(s.db, s.env, { now: new Date().toISOString() });
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.blobs_deleted, 1);
  const read = await s.call(`/files/${f.file.id}/content`);
  assert.equal(read.status, 202);
  assert.equal(read.json.error, 'rehydrating');
});

test('freshness window is configurable via ORBIT_FILES_DURABLE_FRESHNESS_SECONDS', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600', ORBIT_FILES_DURABLE_FRESHNESS_SECONDS: '60' });
  const folder = await mkFolder(s.call, 'Docs');
  const f = await mkBinary(s.call, folder.id, 'report.pdf', bytes(32, 31), 'application/pdf');
  await attestRow(s.call, s.db, f.file.id);
  s.db.raw.prepare('UPDATE obj_objects SET expires_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 5000).toISOString(), f.file.id);

  // 120 s old > 60 s window → stale → eviction blocked.
  const stale = new Date(Date.now() - 120_000).toISOString();
  s.db.raw.prepare('UPDATE obj_file_durable SET verified_at = ? WHERE file_id = ?').run(stale, f.file.id);
  assert.equal((await runFilesGc(s.db, s.env, { now: new Date().toISOString() })).files_expired, 0);
  assert.equal((await buildStorage(s.db, s.env)).install.durable_freshness_seconds, 60);

  // 30 s old < 60 s window → fresh → eviction proceeds.
  const fresh = new Date(Date.now() - 30_000).toISOString();
  s.db.raw.prepare('UPDATE obj_file_durable SET verified_at = ? WHERE file_id = ?').run(fresh, f.file.id);
  const summary = await runFilesGc(s.db, s.env, { now: new Date().toISOString() });
  assert.equal(summary.files_expired, 1);
  assert.equal(summary.blobs_deleted, 1);
});

test('a bridge can re-fetch R2 bytes for an already-attested version (reconcile repair path) without a pending job', async () => {
  const s = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '3600' });
  const folder = await mkFolder(s.call, 'Docs');
  const payload = bytes(56, 32);
  const f = await mkBinary(s.call, folder.id, 'report.pdf', payload, 'application/pdf');
  const persist = s.db.raw.prepare("SELECT id FROM obj_file_jobs WHERE file_id = ? AND kind = 'persist'").get(f.file.id);
  await attestRow(s.call, s.db, f.file.id, { extra: { job_id: persist.id } });

  // Persist job is done; no rehydrate job exists — the attestation alone permits the fetch.
  assert.equal(count(s.db, 'obj_file_jobs', "WHERE file_id = ? AND kind IN ('persist','rehydrate') AND state IN ('pending','claimed')", f.file.id), 0);
  const auth = bridge('ws_files');
  const bytesResp = await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, { auth });
  assert.equal(bytesResp.status, 200);
  assert.deepEqual([...bytesResp.buffer], [...payload]);
  assert.equal(bytesResp.headers.get('x-orbit-sha256'), f.version.content_hash);
  // A foreign workspace still sees nothing.
  assert.equal((await s.call(`/bridge/files/${f.file.id}/versions/${f.version.id}/blob`, { auth: bridge(OTHER) })).status, 404);
});
