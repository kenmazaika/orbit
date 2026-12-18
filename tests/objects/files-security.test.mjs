// Files security — names, paths, traversal, MIME/inline safety, limits,
// quota, storage-unavailable, cross-workspace isolation, agent delete guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, uploadForm, userPrincipal, agentPrincipal, OTHER } from './files-harness.mjs';

test('filenames are sanitized: traversal segments, control chars, reserved names, length', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Safe');
  const create = (filename) => call('/files', {
    method: 'POST', body: { folder_id: folder.id, filename, content: 'x' },
  });

  const evil = await create('../../etc/passwd.md');
  assert.equal(evil.status, 201);
  assert.equal(evil.json.file.filename, 'passwd.md');
  assert.equal(evil.json.file.path, '/Safe/passwd.md');

  const win = await create('..\\..\\secret.txt');
  assert.equal(win.json.file.filename, 'secret.txt');

  const ctrl = await create('na\u0000me\u0007.md');
  assert.equal(ctrl.json.file.filename, 'name.md');

  for (const bad of ['', '...', '   ', '///', '\u0000\u0001']) {
    const res = await create(bad);
    assert.equal(res.status, 400, `filename ${JSON.stringify(bad)} must be invalid`);
    assert.equal(res.json.error, 'invalid_name');
  }

  const reserved = await create('CON.txt');
  assert.equal(reserved.json.file.filename, '_CON.txt');

  const long = await call('/files', {
    method: 'POST',
    body: { folder_id: folder.id, filename: `${'a'.repeat(250)}.md`, content: 'x', mime: 'text/markdown' },
  });
  assert.equal(long.json.file.filename.length, 200);

  const longFolder = await call('/folders', { method: 'POST', body: { name: 'b'.repeat(250) } });
  assert.equal(longFolder.json.folder.name.length, 120);

  const badFolder = await call('/folders', { method: 'POST', body: { name: '..' } });
  assert.equal(badFolder.status, 400);
  assert.equal(badFolder.json.error, 'invalid_name');
});

test('path resolution rejects traversal and malformed paths', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Paths');
  await mkText(call, folder.id, 'ok.md', 'x');

  for (const ref of [
    '/../Paths/ok.md', '/Paths/../ok.md', '/Paths//ok.md', '/Paths/./ok.md',
    '/Paths\\ok.md', `/${Array(14).fill('a').join('/')}`, `/${'b'.repeat(121)}`, '/Paths/ok.md\u0000',
  ]) {
    const res = await call(`/files/resolve?ref=${encodeURIComponent(ref)}`);
    assert.equal(res.status, 400, `ref ${JSON.stringify(ref)} must be invalid_path`);
    assert.equal(res.json.error, 'invalid_path');
  }
  // A traversal-looking name never resolves to another folder's file.
  assert.equal((await call('/files/resolve?ref=/Paths/ok.md')).status, 200);
  assert.equal((await call('/files/resolve?ref=/Nope/ok.md')).status, 404);
});

test('unsafe MIME types are stored as octet-stream and served as attachments', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Mime');

  for (const [name, mime] of [['evil.html', 'text/html'], ['logo.svg', 'image/svg+xml'], ['app.js', 'application/javascript']]) {
    const up = await mkBinary(call, folder.id, name, new TextEncoder().encode('<script>alert(1)</script>'), mime);
    assert.equal(up.file.mime, 'application/octet-stream', `${name} stored as octet-stream`);
    assert.equal(up.file.file_kind, 'binary');
    const dl = await call(`/files/${up.file.id}/content`);
    assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
    assert.match(dl.headers.get('content-disposition'), /^attachment;/);
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  }

  // Safe binaries are inline; documents are attachments.
  const pdf = await mkBinary(call, folder.id, 'doc.pdf', new TextEncoder().encode('%PDF-1.4'), 'application/pdf');
  assert.equal(pdf.file.file_kind, 'pdf');
  const pdfDl = await call(`/files/${pdf.file.id}/content`);
  assert.equal(pdfDl.headers.get('content-type'), 'application/pdf');
  assert.match(pdfDl.headers.get('content-disposition'), /^inline;/);

  const doc = await mkBinary(call, folder.id, 'letter.docx',
    new TextEncoder().encode('PK'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(doc.file.file_kind, 'document');
  const docDl = await call(`/files/${doc.file.id}/content`);
  assert.match(docDl.headers.get('content-disposition'), /^attachment;/);

  // Unknown mime with unknown extension -> binary, octet-stream.
  const blob = await mkBinary(call, folder.id, 'thing.xyz', new Uint8Array([1, 2, 3]), 'application/x-weird');
  assert.equal(blob.file.mime, 'application/octet-stream');
  assert.equal(blob.file.file_kind, 'binary');

  // Empty upload is refused.
  const emptyForm = new FormData();
  emptyForm.set('folder_id', folder.id);
  emptyForm.set('file', new Blob([], { type: 'text/plain' }), 'empty.txt');
  const empty = await call('/files', { method: 'POST', body: emptyForm });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error, 'empty_file');

  // Non-text mime on the JSON text route is refused.
  const wrong = await call('/files', {
    method: 'POST', body: { folder_id: folder.id, filename: 'x.png', content: 'not a png', mime: 'image/png' },
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.error, 'unsupported_type');
});

test('oversized uploads are rejected with 413 and the workspace quota with 429', async () => {
  const { call } = await stack({ ORBIT_FILES_MAX_BYTES: '1000', ORBIT_FILES_WORKSPACE_QUOTA: '20' });
  const folder = await mkFolder(call, 'Limits');
  const big = new Uint8Array(1001);
  const form = uploadForm({ folderId: folder.id, filename: 'big.bin', bytes: big });
  const res = await call('/files', { method: 'POST', body: form });
  assert.equal(res.status, 413);
  assert.equal(res.json.error, 'file_too_large');
  assert.equal(res.json.max, 1000);

  const fine = await mkBinary(call, folder.id, 'a.bin', new Uint8Array(15).fill(1));
  assert.equal(fine.file.size, 15);
  const over = await call('/files', {
    method: 'POST', body: uploadForm({ folderId: folder.id, filename: 'b.bin', bytes: new Uint8Array(10).fill(2) }),
  });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'quota_exceeded');
  assert.equal(over.json.limit, 20);
  assert.equal(over.json.used, 15);

  // Identical bytes dedupe to the existing blob: no new quota, upload succeeds.
  const dedupe = await mkBinary(call, folder.id, 'a-copy.bin', new Uint8Array(15).fill(1));
  assert.equal(dedupe.file.content_hash, fine.file.content_hash);
});

test('binary uploads fail closed with storage_unavailable when no blob store is bound', async () => {
  const { call, env } = await stack();
  const folder = await mkFolder(call, 'NoStore');
  const envNoStore = { ...env, ORBIT_FILES_BLOB_STORE: undefined, ORBIT_FILES_BUCKET: undefined };
  const res = await call('/files', {
    method: 'POST', env: envNoStore,
    body: uploadForm({ folderId: folder.id, filename: 'a.bin', bytes: new Uint8Array([1, 2]) }),
  });
  assert.equal(res.status, 503);
  assert.equal(res.json.error, 'storage_unavailable');
  // Text files do not need blob storage.
  const txt = await call('/files', {
    method: 'POST', env: envNoStore,
    body: { folder_id: folder.id, filename: 'note.md', content: 'ok' },
  });
  assert.equal(txt.status, 201);
});

test('cross-workspace ids never resolve, for humans and agents alike', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Private');
  const file = await mkText(call, folder.id, 'secret.md', 'classified');
  const png = await mkBinary(call, folder.id, 'chart.png', new Uint8Array([1, 2, 3, 4]), 'image/png');
  await mkFolder(call, 'PrivateChild', folder.id);

  const otherHuman = userPrincipal(OTHER);
  const otherAgent = agentPrincipal(['agent', 'files:read', 'files:write'], OTHER);

  for (const auth of [otherHuman, otherAgent]) {
    assert.equal((await call(`/files/${file.file.id}`, { auth })).status, 404);
    assert.equal((await call(`/files/${file.file.id}/content`, { auth })).status, 404);
    assert.equal((await call(`/files/${png.file.id}/content`, { auth })).status, 404);
    assert.equal((await call(`/folders/${folder.id}`, { auth })).status, 404);
    assert.equal((await call(`/folders/${folder.id}/tree`, { auth })).status, 404);
    assert.equal((await call(`/folders/${folder.id}/zip`, { auth })).status, 404);
    assert.equal((await call(`/files/${file.file.id}`, { method: 'PATCH', auth, body: { filename: 'x.md' } })).status, 404);
    assert.equal((await call(`/files/${file.file.id}`, { method: 'DELETE', auth })).status, 404);
    assert.equal((await call(`/files/${file.file.id}/markdown`, {
      method: 'PUT', auth, body: { content: 'pwn', base_version_id: file.version.id },
    })).status, 404);
    assert.equal((await call(`/files/${file.file.id}/revisions`, { auth })).status, 404);
    assert.equal((await call(`/folders/${folder.id}`, { method: 'PATCH', auth, body: { name: 'Mine' } })).status, 404);
    assert.equal((await call(`/folders/${folder.id}?recursive=1`, { method: 'DELETE', auth })).status, 404);
    assert.equal((await call('/files/resolve?ref=/Private/secret.md', { auth })).status, 404);
    assert.equal((await call('/files/resolve?ref=secret.md', { auth })).status, 404);
    const root = await call('/files', { auth });
    assert.equal(root.status, 200);
    assert.equal(root.json.folders.length, 0);
    assert.equal(root.json.files.length, 0);
    const search = await call('/files/search?q=secret', { auth });
    assert.equal(search.json.total, 0);
    const recent = await call('/files/recent', { auth });
    assert.equal(recent.json.files.length, 0);
  }

  // The owner still sees everything untouched.
  const mine = await call(`/files/${file.file.id}`);
  assert.equal(mine.status, 200);
  assert.equal(mine.json.file.filename, 'secret.md');
  // A workspace cannot attach another workspace's folder as parent.
  const foreignParent = await call('/folders', { method: 'POST', auth: otherHuman, body: { name: 'X', parent_id: folder.id } });
  assert.equal(foreignParent.status, 404);
  const foreignFile = await call('/files', {
    method: 'POST', auth: otherHuman, body: { folder_id: folder.id, filename: 'y.md', content: 'y' },
  });
  assert.equal(foreignFile.status, 404);
});

test('an agent may not delete a file that has a live artifact attachment', async () => {
  const { call, db } = await stack();
  const folder = await mkFolder(call, 'Linked');
  const file = await mkText(call, folder.id, 'hero.md', 'body');
  const at = new Date().toISOString();
  db.raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, title, status, data_json, created_at, updated_at)
    VALUES ('art_1', 'ws_files', 'orbit.artifact', 'Post', 'active', '{}', ?, ?)`).run(at, at);
  db.raw.prepare(`INSERT INTO obj_artifact_files (id, workspace_id, artifact_id, file_id, role, include_flag, position, created_at)
    VALUES ('afl_0000000000000001', 'ws_files', 'art_1', ?, 'reference', 0, 0, ?)`).run(file.file.id, at);

  const agent = agentPrincipal(['agent', 'files:read', 'files:write']);
  const res = await call(`/files/${file.file.id}`, { method: 'DELETE', auth: agent });
  assert.equal(res.status, 409);
  assert.equal(res.json.error, 'file_in_use');
  assert.deepEqual(res.json.artifacts, ['art_1']);

  // A human may still soft-delete it.
  const human = await call(`/files/${file.file.id}`, { method: 'DELETE' });
  assert.equal(human.status, 200);
  assert.equal(human.json.ok, true);
});
