// Storage safeguards (ARCHITECTURE §4, card G09): per-file/workspace/install
// quotas, concurrency-safe reservation accounting, upload + request rate
// limits, abandoned-upload sweep hooks, and the /admin/storage report.
//
// Every limit is enforced in the shared core (files.ts / storage-quota.ts /
// rate-limit.ts), so human sessions and agent tokens go through the same path.
// Rate-limit tests create the hosted `obj_rate_limits` table (overlay
// migration 0010, already in prod/staging); core-only installs without that
// table fail open, which the quota tests below exercise implicitly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stack, mkFolder, mkBinary, uploadForm, agentPrincipal, OTHER } from './files-harness.mjs';
import { makeBlobStore } from './d1-shim.mjs';
import { createAdminKey, sha256Hex } from '../../worker/objects/admin-keys.ts';
import {
  releaseStaleReservations, releaseBlobBytes, storageUsage,
} from '../../worker/objects/storage-quota.ts';

const WS = 'ws_files';

/** Distinct bytes for a given (length, seed) pair: never dedupes across calls. */
function distinctBytes(length, seed) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + seed * 101 + 11) % 256;
  const tag = new TextEncoder().encode(`#seed:${seed}`);
  if (length >= tag.length) bytes.set(tag, length - tag.length);
  return bytes;
}

/** The hosted rate-limit table the shared core expects (overlay 0010). */
function hostedRateLimitTable(db) {
  db.raw.exec(`CREATE TABLE IF NOT EXISTS obj_rate_limits (
    k TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (k, window_start)
  )`);
}

const usageRow = (db, scopeType, scopeId) =>
  db.raw.prepare('SELECT * FROM obj_storage_usage WHERE scope_type = ? AND scope_id = ?').get(scopeType, scopeId)
  || { bytes_used: 0, bytes_reserved: 0, inflight_uploads: 0 };

const blobSum = (db, ws) => {
  const row = ws
    ? db.raw.prepare('SELECT COALESCE(SUM(size),0) AS n FROM obj_file_blobs WHERE workspace_id = ?').get(ws)
    : db.raw.prepare('SELECT COALESCE(SUM(size),0) AS n FROM obj_file_blobs').get();
  return Number(row.n);
};

const reservationStates = (db) =>
  db.raw.prepare('SELECT state, COUNT(*) AS n FROM obj_upload_reservations GROUP BY state').all()
    .reduce((acc, r) => ({ ...acc, [r.state]: Number(r.n) }), {});

function assertCountersConsistent(db, { workspaceId = WS, expectUsed } = {}) {
  const ws = usageRow(db, 'workspace', workspaceId);
  const install = usageRow(db, 'install', 'install');
  assert.equal(ws.bytes_reserved, 0, 'no reservation left outstanding (workspace)');
  assert.equal(ws.inflight_uploads, 0, 'no inflight upload left (workspace)');
  assert.equal(install.bytes_reserved, 0, 'no reservation left outstanding (install)');
  assert.equal(install.inflight_uploads, 0, 'no inflight upload left (install)');
  assert.ok(ws.bytes_used >= 0 && install.bytes_used >= 0, 'counters never go negative');
  assert.equal(ws.bytes_used, blobSum(db, workspaceId), 'workspace bytes_used == SUM(blobs)');
  assert.equal(install.bytes_used, blobSum(db), 'install bytes_used == SUM(blobs)');
  if (expectUsed !== undefined) assert.equal(ws.bytes_used, expectUsed);
}

// ---------------------------------------------------------------------------
// Per-file limit (human + agent)
// ---------------------------------------------------------------------------

test('per-file limit: 413 file_too_large for human and agent uploads alike', async () => {
  const { call } = await stack({ ORBIT_FILES_MAX_BYTES: '1000' });
  const folder = await mkFolder(call, 'PerFile');
  const agent = agentPrincipal(['files:read', 'files:write']);

  for (const [i, auth] of [undefined, agent].entries()) {
    const big = await call('/files', {
      method: 'POST', auth,
      body: uploadForm({ folderId: folder.id, filename: `big-${i}.bin`, bytes: distinctBytes(1001, 1) }),
    });
    assert.equal(big.status, 413);
    assert.equal(big.json.error, 'file_too_large');
    assert.equal(big.json.max, 1000);

    const ok = await call('/files', {
      method: 'POST', auth,
      body: uploadForm({ folderId: folder.id, filename: `ok-${i}.bin`, bytes: distinctBytes(1000, 2) }),
    });
    assert.equal(ok.status, 201);
  }
});

// ---------------------------------------------------------------------------
// Workspace quota + counters
// ---------------------------------------------------------------------------

test('workspace quota enforced in SQL: 429 quota_exceeded with scope, limit and used', async () => {
  const { db, call } = await stack({ ORBIT_FILES_WORKSPACE_QUOTA: '1500', ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8' });
  const folder = await mkFolder(call, 'Quota');
  await mkBinary(call, folder.id, 'a.bin', distinctBytes(600, 10));
  await mkBinary(call, folder.id, 'b.bin', distinctBytes(600, 11));

  const over = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId: folder.id, filename: 'c.bin', bytes: distinctBytes(600, 12) }),
  });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'quota_exceeded');
  assert.equal(over.json.scope, 'workspace');
  assert.equal(over.json.limit, 1500);
  assert.equal(over.json.used, 1200);

  // Counters: 2 committed uploads, the refused attempt left no trace.
  assertCountersConsistent(db, { expectUsed: 1200 });
  assert.deepEqual(reservationStates(db), { committed: 2, released: 1 });
  const install = usageRow(db, 'install', 'install');
  assert.equal(install.bytes_used, 1200);
});

// ---------------------------------------------------------------------------
// Installation quota (simulated across workspaces)
// ---------------------------------------------------------------------------

test('installation quota caps total bytes across workspaces (scope install)', async () => {
  const { db, call } = await stack({
    ORBIT_FILES_INSTALL_QUOTA: '1000', ORBIT_FILES_WORKSPACE_QUOTA: '100000',
  });
  const mine = await mkFolder(call, 'Mine');
  const other = agentPrincipal(['files:read', 'files:write'], OTHER);
  const theirsRes = await call('/folders', { method: 'POST', auth: other, body: { name: 'Theirs' } });
  assert.equal(theirsRes.status, 201);
  const theirs = theirsRes.json.folder;
  await mkBinary(call, mine.id, 'a.bin', distinctBytes(700, 20));

  const over = await call('/files', {
    method: 'POST', auth: other,
    body: uploadForm({ folderId: theirs.id, filename: 'b.bin', bytes: distinctBytes(400, 21) }),
  });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'quota_exceeded');
  assert.equal(over.json.scope, 'install');
  assert.equal(over.json.limit, 1000);
  assert.equal(over.json.used, 700);

  // The other workspace was not charged, and the install counter was compensated
  // back to the 700 committed bytes.
  assert.equal(usageRow(db, 'workspace', OTHER).bytes_used, 0);
  assert.equal(usageRow(db, 'workspace', OTHER).bytes_reserved, 0);
  assert.equal(usageRow(db, 'workspace', OTHER).inflight_uploads, 0);
  assert.equal(usageRow(db, 'install', 'install').bytes_used, 700);
  assert.equal(usageRow(db, 'install', 'install').bytes_reserved, 0);
  assert.equal(usageRow(db, 'install', 'install').inflight_uploads, 0);
  // Only the winning upload's blob row exists.
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_file_blobs').get().n, 1);
});

// ---------------------------------------------------------------------------
// Concurrency: quota cannot be overshot by parallel uploads
// ---------------------------------------------------------------------------

test('concurrent same-workspace uploads cannot overshoot the workspace quota', async () => {
  // Quota fits exactly 3 uploads of 100 bytes; 10 race simultaneously.
  const { db, call } = await stack({
    ORBIT_FILES_WORKSPACE_QUOTA: '300',
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '20',
  });
  const folder = await mkFolder(call, 'RaceQuota');
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    call('/files', {
      method: 'POST',
      body: uploadForm({ folderId: folder.id, filename: `race-${i}.bin`, bytes: distinctBytes(100, 100 + i) }),
    })));

  const created = results.filter((r) => r.status === 201);
  const refused = results.filter((r) => r.status === 429);
  assert.equal(created.length, 3, `statuses: ${JSON.stringify(results.map((r) => [r.status, r.json?.error || null]))}`);
  assert.equal(refused.length, 7);
  for (const r of refused) {
    assert.equal(r.json.error, 'quota_exceeded');
    assert.equal(r.json.scope, 'workspace');
  }

  // Exactly 3 blobs / 300 bytes, no reservation or inflight leak, no overshoot.
  assertCountersConsistent(db, { expectUsed: 300 });
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_file_blobs WHERE workspace_id = ?').get(WS).n, 3);
  assert.equal(db.raw.prepare(
    `SELECT COUNT(*) AS n FROM obj_objects WHERE workspace_id = ? AND kind = 'orbit.file' AND deleted_at IS NULL`,
  ).get(WS).n, 3);
  assert.deepEqual(reservationStates(db), { committed: 3, released: 7 });
  const install = usageRow(db, 'install', 'install');
  assert.equal(install.bytes_used, 300);
});

test('concurrent uploads beyond the per-workspace limit answer 429 too_many_concurrent_uploads', async () => {
  // Hold the two allowed puts open on a barrier. While they are in flight, the
  // remaining requests must be refused by the concurrency gate; only then is
  // the barrier released (no wall-clock sleep, so this cannot flake under load).
  const base = makeBlobStore();
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  let started = 0;
  const store = {
    ...base,
    async put(key, bytes, mime) {
      started += 1;
      await barrier;
      await base.put(key, bytes, mime);
    },
  };
  const { db, call } = await stack({
    ORBIT_FILES_BLOB_STORE: store,
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '2',
    ORBIT_FILES_WORKSPACE_QUOTA: '100000',
  });
  const folder = await mkFolder(call, 'Concurrency');
  const results = new Array(5);
  let refused = 0;
  let threeRefused;
  const refusedThree = new Promise((resolve) => { threeRefused = resolve; });
  const calls = Array.from({ length: 5 }, (_, i) =>
    call('/files', {
      method: 'POST',
      body: uploadForm({ folderId: folder.id, filename: `c-${i}.bin`, bytes: distinctBytes(200, 200 + i) }),
    }).then((res) => {
      results[i] = res;
      if (res.status === 429) {
        refused += 1;
        if (refused === 3) threeRefused();
      }
      return res;
    }));

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: started=${started} refused=${refused}`)), 5000);
  });
  await Promise.race([refusedThree, timeout]);
  clearTimeout(timer);
  assert.equal(started, 2, 'only two uploads got an R2 put slot');
  assert.equal(refused, 3, 'three uploads were refused while the two slots were held');
  releaseBarrier();
  await Promise.all(calls);

  const created = results.filter((r) => r.status === 201);
  const refusedAll = results.filter((r) => r.status === 429);
  assert.equal(created.length, 2, `statuses: ${JSON.stringify(results.map((r) => [r.status, r.json?.error || null]))}`);
  assert.equal(refusedAll.length, 3);
  for (const r of refusedAll) {
    assert.equal(r.json.error, 'too_many_concurrent_uploads');
    assert.equal(r.json.max, 2);
  }
  assertCountersConsistent(db, { expectUsed: 400 });
  assert.deepEqual(reservationStates(db), { committed: 2, released: 3 });
});

// ---------------------------------------------------------------------------
// Replacement + dedupe + duplicate request
// ---------------------------------------------------------------------------

test('file replacement charges the new blob, cannot dodge the quota, and identical bytes stay free', async () => {
  const { db, call } = await stack({ ORBIT_FILES_WORKSPACE_QUOTA: '1000', ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8' });
  const folder = await mkFolder(call, 'Replace');
  const first = await mkBinary(call, folder.id, 'doc.bin', distinctBytes(600, 300));
  assertCountersConsistent(db, { expectUsed: 600 });

  // Replace with new 300-byte content: new blob charged, old blob still counted
  // (it stays until the GC frees unreferenced blobs).
  const second = await call(`/files/${first.file.id}/content`, {
    method: 'PUT',
    body: distinctBytes(300, 301),
    headers: { 'content-type': 'application/octet-stream', 'if-match': `"${first.file.content_hash}"` },
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.duplicate, false);
  assertCountersConsistent(db, { expectUsed: 900 });

  // Replacing with identical bytes hits the duplicate short-circuit: no charge.
  const dup = await call(`/files/${first.file.id}/content`, {
    method: 'PUT',
    body: distinctBytes(300, 301),
    headers: { 'content-type': 'application/octet-stream', 'if-match': `"${second.json.file.content_hash}"` },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assertCountersConsistent(db, { expectUsed: 900 });
  assert.equal(reservationStates(db).committed, 2, 'duplicate replacement created no reservation');

  // Replacement with 200 new bytes would be 900 + 200 > 1000: quota still applies.
  const over = await call(`/files/${first.file.id}/content`, {
    method: 'PUT',
    body: distinctBytes(200, 302),
    headers: { 'content-type': 'application/octet-stream', 'if-match': `"${second.json.file.content_hash}"` },
  });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'quota_exceeded');
  assert.equal(over.json.scope, 'workspace');
  assert.equal(over.json.used, 900);
  assertCountersConsistent(db, { expectUsed: 900 });
});

test('duplicate request with the same Idempotency-Key is not charged twice', async () => {
  const { db, call } = await stack({ ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8' });
  const folder = await mkFolder(call, 'Idem');
  const bytes = distinctBytes(512, 400);
  const headers = { 'idempotency-key': 'upload-1' };
  const one = await call('/files', {
    method: 'POST', headers,
    body: uploadForm({ folderId: folder.id, filename: 'once.bin', bytes }),
  });
  assert.equal(one.status, 201);
  const two = await call('/files', {
    method: 'POST', headers,
    body: uploadForm({ folderId: folder.id, filename: 'once.bin', bytes }),
  });
  assert.equal(two.status, 200);
  assert.equal(two.json.duplicate, true);
  assert.equal(two.json.file.id, one.json.file.id);

  assertCountersConsistent(db, { expectUsed: 512 });
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_file_blobs').get().n, 1);
  assert.equal(reservationStates(db).committed, 1, 'the replay never took a reservation');
  assert.equal(reservationStates(db).released, undefined);
});

test('a failed R2 put releases its reservation and leaks no accounting', async () => {
  const failingStore = {
    async put() { throw new Error('r2 down'); },
    async get() { return null; },
    async delete() {},
  };
  const { db, call } = await stack({ ORBIT_FILES_BLOB_STORE: failingStore });
  const folder = await mkFolder(call, 'Failed');
  const res = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId: folder.id, filename: 'lost.bin', bytes: distinctBytes(256, 500) }),
  });
  assert.equal(res.status, 503);
  assert.equal(res.json.error, 'storage_unavailable');
  assert.equal(res.json.retryable, true);

  assertCountersConsistent(db, { expectUsed: 0 });
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_file_blobs').get().n, 0);
  assert.deepEqual(reservationStates(db), { released: 1 });
});

// ---------------------------------------------------------------------------
// Agent-token path
// ---------------------------------------------------------------------------

test('agent tokens hit the same quota and rate limits as human sessions', async () => {
  const { db, call } = await stack({
    ORBIT_FILES_WORKSPACE_QUOTA: '1000',
    ORBIT_FILES_RATE_UPLOAD_PER_MIN: '2',
    ORBIT_FILES_RATE_REQUESTS_PER_MIN: '100',
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8',
  });
  hostedRateLimitTable(db);
  const folder = await mkFolder(call, 'Agent');
  const agent = agentPrincipal(['files:read', 'files:write']);

  // First two uploads pass (upload bucket limit is 2/min).
  const a = await call('/files', {
    method: 'POST', auth: agent,
    body: uploadForm({ folderId: folder.id, filename: 'agent-a.bin', bytes: distinctBytes(600, 600) }),
  });
  assert.equal(a.status, 201);
  const b = await call('/files', {
    method: 'POST', auth: agent,
    body: uploadForm({ folderId: folder.id, filename: 'agent-b.bin', bytes: distinctBytes(300, 601) }),
  });
  assert.equal(b.status, 201);

  // Third upload: rate-limited before quota is even consulted.
  const c = await call('/files', {
    method: 'POST', auth: agent,
    body: uploadForm({ folderId: folder.id, filename: 'agent-c.bin', bytes: distinctBytes(300, 602) }),
  });
  assert.equal(c.status, 429);
  assert.equal(c.json.error, 'rate_limited');
  assert.equal(c.json.bucket, 'upload');
  assert.ok(Number(c.headers.get('retry-after')) >= 1, 'Retry-After header present');

  // A human upload in the same workspace shares the workspace upload bucket.
  const human = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId: folder.id, filename: 'human-c.bin', bytes: distinctBytes(50, 603) }),
  });
  assert.equal(human.status, 429);
  assert.equal(human.json.error, 'rate_limited');

  // Quota itself still applies to the agent path (new workspace: fresh bucket).
  const { call: call2 } = await stack({
    ORBIT_FILES_WORKSPACE_QUOTA: '1000', ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8',
  });
  const folder2 = await mkFolder(call2, 'AgentQuota');
  const agent2 = agentPrincipal(['files:read', 'files:write']);
  const ok = await call2('/files', {
    method: 'POST', auth: agent2,
    body: uploadForm({ folderId: folder2.id, filename: 'a.bin', bytes: distinctBytes(700, 610) }),
  });
  assert.equal(ok.status, 201);
  const over = await call2('/files', {
    method: 'POST', auth: agent2,
    body: uploadForm({ folderId: folder2.id, filename: 'b.bin', bytes: distinctBytes(400, 611) }),
  });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'quota_exceeded');
  assert.equal(over.json.scope, 'workspace');
  assert.equal(over.json.limit, 1000);
  assert.equal(over.json.used, 700);
});

// ---------------------------------------------------------------------------
// Rate limits: upload and request buckets (per workspace and install-wide)
// ---------------------------------------------------------------------------

test('upload rate limit is per workspace per minute and separate from the request bucket', async () => {
  const { db, call } = await stack({
    ORBIT_FILES_RATE_UPLOAD_PER_MIN: '2',
    ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN: '100',
    ORBIT_FILES_RATE_REQUESTS_PER_MIN: '100',
    ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN: '1000',
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8',
  });
  hostedRateLimitTable(db);
  const folder = await mkFolder(call, 'RateUpload');

  const one = await mkBinary(call, folder.id, 'a.bin', distinctBytes(40, 700));
  const two = await mkBinary(call, folder.id, 'b.bin', distinctBytes(40, 701));
  assert.ok(one.file.id && two.file.id);
  const third = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId: folder.id, filename: 'c.bin', bytes: distinctBytes(40, 702) }),
  });
  assert.equal(third.status, 429);
  assert.equal(third.json.error, 'rate_limited');
  assert.equal(third.json.bucket, 'upload');

  // Reads are not rate-limited by the upload bucket.
  const read = await call('/files');
  assert.equal(read.status, 200);

  // Another workspace has its own upload bucket.
  const other = agentPrincipal(['files:read', 'files:write'], OTHER);
  const otherFolder = await call('/folders', { method: 'POST', auth: other, body: { name: 'OtherRate' } });
  const otherUpload = await mkBinary(
    (path, opts = {}) => call(path, { ...opts, auth: other }),
    otherFolder.json.folder.id, 'o.bin', distinctBytes(40, 703),
  );
  assert.equal(otherUpload.file.size, 40);
});

test('request-volume limit bounds all /files,/folders calls and is per workspace', async () => {
  const { db, call } = await stack({
    ORBIT_FILES_RATE_REQUESTS_PER_MIN: '3',
    ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN: '100',
    ORBIT_FILES_RATE_UPLOAD_PER_MIN: '100',
    ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN: '100',
  });
  hostedRateLimitTable(db);

  for (let i = 0; i < 3; i += 1) {
    const ok = await call('/files');
    assert.equal(ok.status, 200);
  }
  const limited = await call('/files');
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error, 'rate_limited');
  assert.equal(limited.json.bucket, 'request');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);

  // A read burst does not touch the upload bucket; another workspace is unaffected.
  const other = agentPrincipal(['files:read'], OTHER);
  assert.equal((await call('/files', { auth: other })).status, 200);
});

test('installation-wide upload limit applies across workspaces', async () => {
  const { db, call } = await stack({
    ORBIT_FILES_RATE_UPLOAD_PER_MIN: '100',
    ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN: '2',
    ORBIT_FILES_RATE_REQUESTS_PER_MIN: '100',
    ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN: '1000',
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8',
  });
  hostedRateLimitTable(db);
  const mine = await mkFolder(call, 'InstallMine');
  await mkBinary(call, mine.id, 'a.bin', distinctBytes(30, 800));
  await mkBinary(call, mine.id, 'b.bin', distinctBytes(30, 801));

  const other = agentPrincipal(['files:read', 'files:write'], OTHER);
  const otherFolder = await call('/folders', { method: 'POST', auth: other, body: { name: 'InstallOther' } });
  const third = await call('/files', {
    method: 'POST', auth: other,
    body: uploadForm({ folderId: otherFolder.json.folder.id, filename: 'c.bin', bytes: distinctBytes(30, 802) }),
  });
  assert.equal(third.status, 429);
  assert.equal(third.json.error, 'rate_limited');
  assert.equal(third.json.bucket, 'upload');
});

// ---------------------------------------------------------------------------
// Abandoned uploads: stale reservation + orphan R2 object sweep (GC hooks)
// ---------------------------------------------------------------------------

test('releaseStaleReservations frees expired reservations and deletes orphan R2 objects', async () => {
  const { db, blobs, call } = await stack({ ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '8' });
  const folder = await mkFolder(call, 'Abandoned');
  await mkBinary(call, folder.id, 'kept.bin', distinctBytes(100, 900));
  assertCountersConsistent(db, { expectUsed: 100 });

  // Simulate a worker that reserved 500 bytes, wrote the R2 object, then died
  // before committing or releasing: the reservation is expired and no
  // obj_file_blobs row references the key.
  const orphanKey = 'ws/ws_files/blobs/ab/' + 'ab'.repeat(32);
  await blobs.put(orphanKey, new Uint8Array(500), 'application/octet-stream');
  const past = new Date(Date.now() - 60_000).toISOString();
  const now = new Date().toISOString();
  db.raw.prepare(
    `INSERT INTO obj_upload_reservations
       (id, workspace_id, principal_id, bytes, sha256, storage_key, state, expires_at, created_at, updated_at)
     VALUES ('resv_orphan0000000001', ?, 'agent', 500, ?, ?, 'reserved', ?, ?, ?)`,
  ).run(WS, 'ab'.repeat(32), orphanKey, past, past, past);
  db.raw.prepare(
    `UPDATE obj_storage_usage SET bytes_reserved = bytes_reserved + 500, inflight_uploads = inflight_uploads + 1
      WHERE scope_type = 'workspace' AND scope_id = ?`, WS).run(WS);
  db.raw.prepare(
    `UPDATE obj_storage_usage SET bytes_reserved = bytes_reserved + 500, inflight_uploads = inflight_uploads + 1
      WHERE scope_type = 'install' AND scope_id = 'install'`).run();
  assert.equal(usageRow(db, 'workspace', WS).bytes_reserved, 500);

  const summary = await releaseStaleReservations(db, { ORBIT_FILES_BLOB_STORE: blobs }, { now });
  assert.equal(summary.reservations_released, 1);
  assert.equal(summary.orphans_deleted, 1);
  assert.equal(summary.bytes_freed, 500);
  assert.equal(blobs.blobs.has(orphanKey), false, 'orphan R2 object deleted');
  assert.equal(db.raw.prepare(`SELECT state FROM obj_upload_reservations WHERE id = 'resv_orphan0000000001'`).get().state, 'released');
  assertCountersConsistent(db, { expectUsed: 100 });

  // Idempotent: a second sweep finds nothing to do.
  const again = await releaseStaleReservations(db, { ORBIT_FILES_BLOB_STORE: blobs }, { now });
  assert.deepEqual(again, { reservations_released: 0, orphans_deleted: 0, bytes_freed: 0 });

  // A live (unexpired) reservation is never swept.
  db.raw.prepare(
    `INSERT INTO obj_upload_reservations
       (id, workspace_id, principal_id, bytes, sha256, storage_key, state, expires_at, created_at, updated_at)
     VALUES ('resv_active0000000002', ?, 'agent', 10, ?, ?, 'reserved', ?, ?, ?)`,
  ).run(WS, 'cd'.repeat(32), 'ws/ws_files/blobs/cd/' + 'cd'.repeat(32),
    new Date(Date.now() + 60_000).toISOString(), now, now);
  const active = await releaseStaleReservations(db, { ORBIT_FILES_BLOB_STORE: blobs }, { now });
  assert.equal(active.reservations_released, 0);
});

test('releaseStaleReservations keeps an object that a committed blob row references', async () => {
  const { db, blobs, call } = await stack();
  const folder = await mkFolder(call, 'OrphanRef');
  const uploaded = await mkBinary(call, folder.id, 'live.bin', distinctBytes(80, 950));
  const blob = db.raw.prepare('SELECT storage_key, sha256 FROM obj_file_blobs WHERE workspace_id = ?').get(WS);
  assert.ok(blobs.blobs.has(blob.storage_key));
  // An expired reservation pointing at an already-committed blob's key: the
  // object must not be deleted, only the reservation released.
  const past = new Date(Date.now() - 60_000).toISOString();
  const now = new Date().toISOString();
  db.raw.prepare(
    `INSERT INTO obj_upload_reservations
       (id, workspace_id, principal_id, bytes, sha256, storage_key, state, expires_at, created_at, updated_at)
     VALUES ('resv_keep00000000003', ?, 'agent', 80, ?, ?, 'reserved', ?, ?, ?)`,
  ).run(WS, blob.sha256, blob.storage_key, past, past, past);
  db.raw.prepare(
    `UPDATE obj_storage_usage SET bytes_reserved = bytes_reserved + 80, inflight_uploads = inflight_uploads + 1
      WHERE scope_type = 'workspace' AND scope_id = ?`, WS).run(WS);
  db.raw.prepare(
    `UPDATE obj_storage_usage SET bytes_reserved = bytes_reserved + 80, inflight_uploads = inflight_uploads + 1
      WHERE scope_type = 'install' AND scope_id = 'install'`).run();

  const summary = await releaseStaleReservations(db, { ORBIT_FILES_BLOB_STORE: blobs }, { now });
  assert.equal(summary.reservations_released, 1);
  assert.equal(summary.orphans_deleted, 0);
  assert.equal(blobs.blobs.has(blob.storage_key), true, 'referenced object is kept');
  assert.equal(usageRow(db, 'workspace', WS).bytes_reserved, 0);
  assert.equal(usageRow(db, 'install', 'install').bytes_reserved, 0);
  assert.equal(uploaded.file.size, 80);
});

test('releaseBlobBytes decrements counters when GC deletes a blob row', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'GcHook');
  const a = await mkBinary(call, folder.id, 'a.bin', distinctBytes(300, 970));
  await mkBinary(call, folder.id, 'b.bin', distinctBytes(200, 971));
  assertCountersConsistent(db, { expectUsed: 500 });

  const blob = db.raw.prepare('SELECT id, size FROM obj_file_blobs WHERE sha256 = ?')
    .get(createHash('sha256').update(distinctBytes(300, 970)).digest('hex'));
  db.raw.prepare('DELETE FROM obj_file_blobs WHERE id = ?').run(blob.id);
  await releaseBlobBytes(db, WS, Number(blob.size), new Date().toISOString());

  assertCountersConsistent(db, { expectUsed: 200 });
  assert.equal(usageRow(db, 'install', 'install').bytes_used, 200);
  const usage = await storageUsage(db, 'workspace', WS);
  assert.equal(usage.bytes_used, 200);
  assert.ok(a.file.id);
});

// ---------------------------------------------------------------------------
// GET /api/v1/admin/storage
// ---------------------------------------------------------------------------

test('GET /admin/storage reports installation + per-workspace counters, limits and GC state', async () => {
  const { db, call } = await stack({
    ORBIT_FILES_INSTALL_QUOTA: '5000',
    ORBIT_FILES_WORKSPACE_QUOTA: '2000',
    ORBIT_FILES_MAX_BYTES: '1500',
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '3',
    ORBIT_FILES_RATE_UPLOAD_INSTALL_PER_MIN: '77',
    ORBIT_FILES_RATE_REQUESTS_INSTALL_PER_MIN: '333',
  });
  hostedRateLimitTable(db);
  const folder = await mkFolder(call, 'AdminStorage');
  await mkBinary(call, folder.id, 'a.bin', distinctBytes(300, 1000));
  await mkBinary(call, folder.id, 'b.bin', distinctBytes(200, 1001));
  const other = agentPrincipal(['files:read', 'files:write'], OTHER);
  const otherFolder = await call('/folders', { method: 'POST', auth: other, body: { name: 'AdminOther' } });
  await call('/files', {
    method: 'POST', auth: other,
    body: uploadForm({ folderId: otherFolder.json.folder.id, filename: 'c.bin', bytes: distinctBytes(100, 1002) }),
  });

  const now = new Date().toISOString();
  db.raw.prepare(`INSERT INTO obj_meta (k, v) VALUES ('gc:last_run', ?)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v`)
    .run(JSON.stringify({ at: now, blobs_deleted: 2, files_expired: 1, reservations_released: 0 }));

  const { token } = await createAdminKey(db, { label: 'Hermes storage (test)' });
  const adminHeaders = { Authorization: `Bearer ${token}` };

  const res = await call('/admin/storage', { headers: adminHeaders });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = res.json;
  assert.equal(body.schema_version, 1);
  assert.ok(body.generated_at);

  // Installation totals: 300 + 200 + 100 bytes across two workspaces, 3 blobs, 3 live files.
  assert.equal(body.install.bytes_used, 600);
  assert.equal(body.install.bytes_blobs_sum, 600);
  assert.equal(body.install.bytes_reserved, 0);
  assert.equal(body.install.inflight_uploads, 0);
  assert.equal(body.install.blob_count, 3);
  assert.equal(body.install.file_count, 3);
  assert.equal(body.install.quota_bytes, 5000);
  assert.deepEqual(body.install.limits, {
    max_file_bytes: 1500,
    workspace_quota_bytes: 2000,
    upload_per_min: 77,
    requests_per_min: 333,
    max_concurrent_uploads: 3,
    durable_freshness_seconds: 259200,
    pending_max_days: 30,
    pending_max_seconds: 2592000,
    pending_warn_days: 7,
    pending_final_warn_days: 1,
    pending_policy_started_at: '2026-12-19T22:45:00.000Z',
  });
  assert.equal(body.install.uploads_24h, 3);
  assert.ok(body.install.requests_24h >= 3);
  assert.deepEqual(body.install.gc, {
    last_run_at: now,
    last_summary: { at: now, blobs_deleted: 2, files_expired: 1, reservations_released: 0 },
  });

  // Per-workspace rows ordered by bytes_used DESC; counters only, no names/emails.
  assert.equal(body.workspaces.length, 2);
  assert.equal(body.workspaces[0].workspace_id, WS);
  assert.equal(body.workspaces[0].bytes_used, 500);
  assert.equal(body.workspaces[0].blob_count, 2);
  assert.equal(body.workspaces[0].file_count, 2);
  assert.equal(body.workspaces[0].quota_bytes, 2000);
  assert.equal(body.workspaces[1].workspace_id, OTHER);
  assert.equal(body.workspaces[1].bytes_used, 100);
  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes('AdminStorage'), 'no file titles in the report');
  assert.ok(!serialized.includes('@'), 'no emails in the report');

  // Boundary: no credential -> 401, workspace credential -> 403, non-GET -> 405.
  const anon = await call('/admin/storage', { auth: null });
  assert.equal(anon.status, 401);
  const wsOnly = await call('/admin/storage');
  assert.equal(wsOnly.status, 403);
  assert.equal(wsOnly.json.error, 'admin_required');
  const post = await call('/admin/storage', { method: 'POST', headers: adminHeaders });
  assert.equal(post.status, 405);
  assert.equal(post.json.error, 'method_not_allowed');

  // Workspace tokens are still refused on the new admin route.
  const wsToken = 'orb_live_' + 's'.repeat(43);
  db.raw.prepare(`INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
    VALUES ('key_ws_storage', ?, 'Runner', ?, 'files:read', ?)`)
    .run(WS, await sha256Hex(wsToken), now);
  const ordinary = await call('/admin/storage', { headers: { Authorization: `Bearer ${wsToken}` } });
  assert.equal(ordinary.status, 403);
  assert.equal(ordinary.json.error, 'admin_required');
});
