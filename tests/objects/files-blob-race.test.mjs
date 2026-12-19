// D1 — concurrent FIRST-TIME uploads of identical bytes.
//
// putBlob() reads obj_file_blobs, then stores the bytes, then inserts the blob
// row. Two requests that both miss the read race to INSERT into
// UNIQUE(workspace_id, sha256); before the insert-or-share fix the loser threw
// and POST /files answered 500. Every concurrent upload must return 201 and all
// of them must share the single blob row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stack, mkFolder, uploadForm } from './files-harness.mjs';
import { makeBlobStore } from './d1-shim.mjs';

const N = 8;

/** Bytes the workspace has never stored, distinct per round. */
function freshBytes(round) {
  const bytes = new Uint8Array(512);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + round * 7 + 13) % 256;
  const salt = new TextEncoder().encode(`#D1 round ${round}`);
  bytes.set(salt, bytes.length - salt.length);
  return bytes;
}

test('concurrent first-time identical uploads all return 201 and share one blob', async () => {
  // Concurrency for the blob-row race: 8 in-flight uploads in one workspace.
  // The per-workspace concurrent-upload limiter (default 4) has its own suite
  // (storage-limits.test.mjs); this suite isolates the duplicate-row race.
  const { db, call } = await stack({ ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '16' });
  for (let round = 1; round <= 4; round += 1) {
    const folder = await mkFolder(call, `Race ${round}`);
    const bytes = freshBytes(round);
    const results = await Promise.all(Array.from({ length: N }, (_, i) =>
      call('/files', { method: 'POST', body: uploadForm({ folderId: folder.id, filename: `race-${i}.png`, bytes, mime: 'image/png' }) })));
    assert.deepEqual(results.map((r) => r.status), Array.from({ length: N }, () => 201),
      `round ${round} statuses: ${JSON.stringify(results.map((r) => [r.status, r.json?.error || null]))}`);

    const hashes = new Set(results.map((r) => r.json.file.content_hash));
    assert.equal(hashes.size, 1, 'every copy is the same bytes');
    const [hash] = [...hashes];
    const blobRows = db.raw.prepare(
      'SELECT id FROM obj_file_blobs WHERE workspace_id = ? AND sha256 = ?').all('ws_files', hash);
    assert.equal(blobRows.length, 1, `round ${round}: one blob row shared by ${N} files`);

    const versionBlobs = db.raw.prepare(
      `SELECT DISTINCT v.blob_id AS blob_id FROM obj_file_versions v
        JOIN obj_objects o ON o.id = v.file_id
       WHERE o.workspace_id = ? AND v.content_hash = ?`).all('ws_files', hash);
    assert.deepEqual(versionBlobs.map((r) => r.blob_id), [blobRows[0].id],
      'every version points at the shared blob row');

    // The shared blob is readable: download one of the racing files and compare bytes.
    const got = await call(`/files/${results[0].json.file.id}/content`);
    assert.equal(got.status, 200);
    assert.deepEqual(new Uint8Array(got.buffer), bytes);
  }
});

test('a loser of the blob INSERT race shares the winner row instead of failing', async () => {
  // Deterministic form of the race: while this upload sits between its SELECT
  // and its INSERT (inside the store.put await) another request inserts the row
  // for the same sha. The INSERT here must hit ON CONFLICT, re-select, and use
  // the winner's blob id.
  const base = makeBlobStore();
  let raced = false;
  const dbRef = {};
  const { db, call } = await stack({
    ORBIT_FILES_BLOB_STORE: {
      ...base,
      async put(key, bytes, mime) {
        await base.put(key, bytes, mime);
        if (raced) return;
        raced = true;
        const hash = createHash('sha256').update(bytes).digest('hex');
        const hit = dbRef.db.raw.prepare(
          'SELECT id FROM obj_file_blobs WHERE workspace_id = ? AND sha256 = ?').get('ws_files', hash);
        if (hit) return;
        dbRef.db.raw.prepare(
          `INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          'blob_winner00000000', 'ws_files', hash, bytes.length, mime, 'r2', key, '2026-01-01T00:00:00.000Z');
      },
    },
  });
  dbRef.db = db;
  const folder = await mkFolder(call, 'Race deterministic');
  const bytes = new TextEncoder().encode('D1 deterministic race bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');

  const res = await call('/files', {
    method: 'POST', body: uploadForm({ folderId: folder.id, filename: 'raced.png', bytes, mime: 'image/png' }),
  });
  assert.equal(raced, true, 'the race hook ran during the upload');
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const rows = db.raw.prepare(
    'SELECT id FROM obj_file_blobs WHERE workspace_id = ? AND sha256 = ?').all('ws_files', hash);
  assert.deepEqual(rows.map((r) => r.id), ['blob_winner00000000'], 'one blob row, the winner');
  const ver = db.raw.prepare(
    'SELECT blob_id FROM obj_file_versions WHERE id = ?').get(res.json.version.id);
  assert.equal(ver.blob_id, 'blob_winner00000000', 'the version points at the winner blob row');
});

test('concurrent first-time uploads survive an R2 10058 concurrent-put rejection', async () => {
  // R2 refuses overlapping writes to the same key with
  // "put: Reduce your concurrent request rate for the same object. (10058)".
  // Simulate a store where the first put for a key holds it open briefly and
  // every overlapping writer gets that rejection, while the first put still
  // writes the (identical, content-addressed) bytes.
  const base = makeBlobStore();
  const inFlight = new Set();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let rejections = 0;
  const store = {
    ...base,
    async put(key, bytes, mime) {
      if (inFlight.has(key)) {
        rejections += 1;
        throw new Error('put: Reduce your concurrent request rate for the same object. (10058)');
      }
      inFlight.add(key);
      try {
        await sleep(20);
        await base.put(key, bytes, mime);
      } finally {
        inFlight.delete(key);
      }
    },
  };
  const { db, call } = await stack({
    ORBIT_FILES_BLOB_STORE: store,
    ORBIT_FILES_MAX_CONCURRENT_UPLOADS: '16',
  });
  const folder = await mkFolder(call, 'R2 10058 race');
  const bytes = freshBytes(99);
  const results = await Promise.all(Array.from({ length: N }, (_, i) =>
    call('/files', { method: 'POST', body: uploadForm({ folderId: folder.id, filename: `r2-race-${i}.png`, bytes, mime: 'image/png' }) })));

  assert.ok(rejections > 0, 'the store really did reject overlapping writers with 10058');
  assert.deepEqual(results.map((r) => r.status), Array.from({ length: N }, () => 201),
    `statuses: ${JSON.stringify(results.map((r) => [r.status, r.json?.error || null]))}`);

  const hashes = new Set(results.map((r) => r.json.file.content_hash));
  assert.equal(hashes.size, 1, 'every copy is the same bytes');
  const [hash] = [...hashes];
  const blobRows = db.raw.prepare(
    'SELECT id FROM obj_file_blobs WHERE workspace_id = ? AND sha256 = ?').all('ws_files', hash);
  assert.equal(blobRows.length, 1, `one blob row shared by ${N} files`);

  const got = await call(`/files/${results[0].json.file.id}/content`);
  assert.equal(got.status, 200);
  assert.deepEqual(new Uint8Array(got.buffer), bytes, 'the shared object holds the exact uploaded bytes');
});
