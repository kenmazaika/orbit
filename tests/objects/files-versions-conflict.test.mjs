// Revisions and optimistic conflict detection (ARCHITECTURE.md D7/D8, §1.8, §4.4).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, uploadForm } from './files-harness.mjs';

test('markdown updates require a precondition and never silently overwrite', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Revisions');
  const made = await mkText(call, folder.id, 'note.md', 'v1');
  const id = made.file.id;
  const v1 = made.version.id;

  const missing = await call(`/files/${id}/markdown`, { method: 'PUT', body: { content: 'v2' } });
  assert.equal(missing.status, 428);
  assert.equal(missing.json.error, 'precondition_required');

  const v2 = await call(`/files/${id}/markdown`, {
    method: 'PUT', body: { content: 'v2', base_version_id: v1 },
  });
  assert.equal(v2.status, 200);
  assert.equal(v2.json.duplicate, false);
  assert.equal(v2.json.version.version, 2);
  assert.equal(v2.json.version.base_version_id, v1);
  assert.equal(v2.json.version.source, 'edit');
  assert.equal(v2.json.file.current_version, 2);
  assert.equal(v2.json.file.content_hash, v2.json.version.content_hash);
  assert.notEqual(v2.json.file.content_hash, made.file.content_hash);

  // Stale base: 409 with the current state, and the stored file is untouched.
  const stale = await call(`/files/${id}/markdown`, {
    method: 'PUT', body: { content: 'lost write', base_version_id: v1 },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'conflict');
  assert.equal(stale.json.current_version_id, v2.json.version.id);
  assert.equal(stale.json.current_content_hash, v2.json.file.content_hash);
  assert.equal(stale.json.current_content, 'v2');
  const current = await call(`/files/${id}/content`);
  assert.equal(current.text, 'v2');

  // If-Match works instead of base_version_id (both directions).
  const staleEtag = await call(`/files/${id}/markdown`, {
    method: 'PUT', headers: { 'if-match': `"${made.file.content_hash}"` }, body: { content: 'nope' },
  });
  assert.equal(staleEtag.status, 409);
  const v3 = await call(`/files/${id}/markdown`, {
    method: 'PUT', headers: { 'if-match': `"${v2.json.file.content_hash}"` },
    body: { content: 'v3', source: 'agent' },
  });
  assert.equal(v3.status, 200);
  assert.equal(v3.json.version.version, 3);
  assert.equal(v3.json.version.source, 'agent');

  // Identical content: 200 duplicate, no new version row.
  const dup = await call(`/files/${id}/markdown`, {
    method: 'PUT', body: { content: 'v3', base_version_id: v3.json.version.id },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.version.id, v3.json.version.id);

  const revs = await call(`/files/${id}/revisions`);
  assert.equal(revs.status, 200);
  assert.equal(revs.json.total, 3);
  assert.deepEqual(revs.json.revisions.map((r) => r.version), [3, 2, 1]);

  // Old version content is retrievable and immutable.
  const old = await call(`/files/${id}/revisions/${v1}?content=1`);
  assert.equal(old.status, 200);
  assert.equal(old.json.version.version, 1);
  assert.equal(old.json.content, 'v1');
  const oldMeta = await call(`/files/${id}/revisions/${v1}`);
  assert.equal(oldMeta.json.content, undefined);

  const byNumber = await call(`/files/${id}/revisions/2?content=1`);
  assert.equal(byNumber.json.version.id, v2.json.version.id);
  assert.equal(byNumber.json.content, 'v2');

  // Content endpoint ?version= returns historical bytes.
  const oldBytes = await call(`/files/${id}/content?version=${v1}`);
  assert.equal(oldBytes.text, 'v1');
  assert.equal(oldBytes.headers.get('cache-control'), 'private, max-age=31536000, immutable');

  // Revisions paginate.
  const paged = await call(`/files/${id}/revisions?limit=1&offset=1`);
  assert.equal(paged.json.revisions.length, 1);
  assert.equal(paged.json.revisions[0].version, 2);
});

test('text body cap and type guards on the update endpoints', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Caps');
  const md = await mkText(call, folder.id, 'big.md', 'x');
  const tooBig = 'a'.repeat(1024 * 1024 + 1);
  const res = await call(`/files/${md.file.id}/markdown`, {
    method: 'PUT', body: { content: tooBig, base_version_id: md.version.id },
  });
  assert.equal(res.status, 413);
  assert.equal(res.json.error, 'content_too_large');

  const png = await mkBinary(call, folder.id, 'a.png', new Uint8Array([1, 2, 3]), 'image/png');
  const notText = await call(`/files/${png.file.id}/markdown`, {
    method: 'PUT', body: { content: 'x', base_version_id: png.version.id },
  });
  assert.equal(notText.status, 415);
  assert.equal(notText.json.error, 'not_text');

  const isText = await call(`/files/${md.file.id}/content`, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain', 'if-match': `"${md.file.content_hash}"` },
    body: new TextEncoder().encode('binary replace'),
  });
  assert.equal(isText.status, 415);
  assert.equal(isText.json.error, 'is_text');
});

test('binary content replacement creates a new version, keeps the old bytes', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Bin');
  const made = await mkBinary(call, folder.id, 'pic.png', new Uint8Array([9, 9, 9]), 'image/png');
  const id = made.file.id;

  const missing = await call(`/files/${id}/content`, {
    method: 'PUT', headers: { 'content-type': 'image/png' }, body: new Uint8Array([8, 8]),
  });
  assert.equal(missing.status, 428);

  const stale = await call(`/files/${id}/content`, {
    method: 'PUT', headers: { 'content-type': 'image/png', 'if-match': '"deadbeef"' },
    body: new Uint8Array([8, 8]),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'conflict');
  assert.equal(stale.json.current_version_id, made.version.id);

  const ok = await call(`/files/${id}/content`, {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'if-match': `"${made.file.content_hash}"` },
    body: new Uint8Array([8, 8]),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.file.current_version, 2);
  assert.equal(ok.json.version.version, 2);
  assert.deepEqual([...((await call(`/files/${id}/content`)).buffer)], [8, 8]);

  // Old version is still served by ?version=.
  const oldBytes = await call(`/files/${id}/content?version=${made.version.id}`);
  assert.deepEqual([...oldBytes.buffer], [9, 9, 9]);

  // Duplicate bytes are a no-op.
  const dup = await call(`/files/${id}/content`, {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'if-match': `"${ok.json.file.content_hash}"` },
    body: new Uint8Array([8, 8]),
  });
  assert.equal(dup.json.duplicate, true);
  assert.equal((await call(`/files/${id}/revisions`)).json.total, 2);

  // base_version_id in the query string works too.
  const viaQuery = await call(`/files/${id}/content?base_version_id=${ok.json.version.id}`, {
    method: 'PUT', headers: { 'content-type': 'image/png' }, body: new Uint8Array([7]),
  });
  assert.equal(viaQuery.status, 200);
  assert.equal(viaQuery.json.version.version, 3);
});

test('history pruning keeps all non-edit versions and the newest 50 edits beyond 100', async () => {
  const { call, db } = await stack();
  const folder = await mkFolder(call, 'History');
  const made = await mkText(call, folder.id, 'long.md', 'seed');
  const id = made.file.id;
  const at = new Date().toISOString();
  // Seed 110 historical edit versions directly; latest becomes current.
  for (let v = 2; v <= 111; v++) {
    const vid = `fver_seed${String(v).padStart(11, '0')}`;
    db.raw.prepare(`INSERT INTO obj_file_versions
      (id, workspace_id, file_id, version, content_hash, size, mime, text, content, source, actor, created_at)
      VALUES (?, 'ws_files', ?, ?, ?, 4, 'text/markdown', 1, ?, 'edit', 'ken', ?)`)
      .run(vid, id, v, `h${v}`, `c${v}`, at);
  }
  const last = db.raw.prepare(`INSERT INTO obj_file_versions
    (id, workspace_id, file_id, version, content_hash, size, mime, text, content, source, actor, created_at)
    VALUES ('fver_import0000000001', 'ws_files', ?, 112, 'himport', 4, 'application/json', 1, '{}', 'import', 'ken', ?)`)
    .run(id, at);
  assert.ok(last);
  const row = db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(id);
  const data = JSON.parse(row.data_json);
  data.content_hash = 'himport';
  data.current_version_id = 'fver_import0000000001';
  db.raw.prepare('UPDATE obj_objects SET data_json = ? WHERE id = ?').run(JSON.stringify(data), id);

  const next = await call(`/files/${id}/markdown`, {
    method: 'PUT', body: { content: 'fresh', base_version_id: 'fver_import0000000001' },
  });
  assert.equal(next.status, 200);
  const revs = await call(`/files/${id}/revisions?limit=100`);
  assert.ok(revs.json.total <= 100, `history is pruned to <= 100, got ${revs.json.total}`);
  assert.ok(revs.json.total >= 50, 'newest edits are kept');
  assert.equal(revs.json.revisions[0].version, 113);
  // Non-edit versions are never pruned.
  assert.ok(revs.json.revisions.some((r) => r.source === 'import'));
});

test('upload of markdown via multipart is editable afterwards', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Edit');
  const form = uploadForm({
    folderId: folder.id, filename: 'draft.md', bytes: new TextEncoder().encode('hello'), mime: 'text/markdown',
  });
  const up = await call('/files', { method: 'POST', body: form });
  assert.equal(up.status, 201);
  const upd = await call(`/files/${up.json.file.id}/markdown`, {
    method: 'PUT', body: { content: 'hello world', base_version_id: up.json.version.id },
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.file.current_version, 2);
});
