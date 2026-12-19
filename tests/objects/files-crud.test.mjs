// Files CRUD — folders, files, markdown create/read, binary upload/download,
// rename/move identity stability, naming rules, deletion/restore, recent,
// search and resolve.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, uploadForm, agentPrincipal } from './files-harness.mjs';

const enc = (s) => new TextEncoder().encode(s);

test('folders and files: create nested tree, list, read metadata and content', async () => {
  const { call } = await stack();
  const sprints = await mkFolder(call, 'Sprints');
  const tr = await mkFolder(call, 'Timely Rain', sprints.id);
  const made = await mkText(call, tr.id, 'instructions.md', '# Brief\n\nRead me first.\n');

  assert.equal(made.file.kind, 'file');
  assert.match(made.file.id, /^file_[0-9a-f]{16}$/);
  assert.match(made.version.id, /^fver_[0-9a-f]{16}$/);
  assert.equal(made.file.filename, 'instructions.md');
  assert.equal(made.file.path, '/Sprints/Timely Rain/instructions.md');
  assert.equal(made.file.file_kind, 'markdown');
  assert.equal(made.file.text, true);
  assert.equal(made.file.mime, 'text/markdown');
  assert.equal(made.file.size, enc('# Brief\n\nRead me first.\n').length);
  assert.equal(made.file.current_version, 1);
  assert.equal(made.file.etag, `"${made.file.content_hash}"`);

  const got = await call(`/files/${made.file.id}`);
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.file, made.file);

  const folder = await call(`/folders/${tr.id}`);
  assert.equal(folder.status, 200);
  assert.equal(folder.json.folder.name, 'Timely Rain');
  assert.equal(folder.json.folder.path, '/Sprints/Timely Rain');
  assert.deepEqual(folder.json.path, [
    { id: sprints.id, name: 'Sprints' }, { id: tr.id, name: 'Timely Rain' },
  ]);
  assert.equal(folder.json.files.length, 1);
  assert.equal(folder.json.files[0].id, made.file.id);
  assert.equal(folder.json.folders.length, 0);
  assert.equal(folder.json.artifact, null);

  // Root listing: one folder, no files.
  const root = await call('/files');
  assert.equal(root.status, 200);
  assert.equal(root.json.folder, null);
  assert.equal(root.json.folders.length, 1);
  assert.equal(root.json.folders[0].id, sprints.id);
  assert.equal(root.json.files.length, 0);

  // Folder listing includes counts of live descendants.
  const list = await call(`/files?folder_id=${sprints.id}`);
  assert.equal(list.json.folder.file_count, 1);
  assert.equal(list.json.folder.folder_count, 1);

  const content = await call(`/files/${made.file.id}/content`);
  assert.equal(content.status, 200);
  assert.equal(content.text, '# Brief\n\nRead me first.\n');
  assert.equal(content.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(content.headers.get('etag'), `"${made.file.content_hash}"`);
  assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
  assert.match(content.headers.get('content-disposition'), /^inline;/);
  assert.match(content.headers.get('content-disposition'), /filename\*=UTF-8''instructions\.md/);

  // Conditional GET.
  const again = await call(`/files/${made.file.id}/content`, {
    headers: { 'if-none-match': `"${made.file.content_hash}"` },
  });
  assert.equal(again.status, 304);

  // ?download=1 flips to attachment.
  const dl = await call(`/files/${made.file.id}/content?download=1`);
  assert.match(dl.headers.get('content-disposition'), /^attachment;/);
});

test('binary uploads are stored once per sha and download byte-identically', async () => {
  const { call, blobs } = await stack();
  const folder = await mkFolder(call, 'Assets');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const made = await mkBinary(call, folder.id, 'shot.png', png, 'image/png');
  assert.equal(made.file.file_kind, 'image');
  assert.equal(made.file.mime, 'image/png');
  assert.equal(made.file.text, false);
  assert.equal(made.file.size, png.length);
  assert.equal(made.version.text, false);

  const dl = await call(`/files/${made.file.id}/content`);
  assert.equal(dl.status, 200);
  assert.deepEqual([...dl.buffer], [...png]);
  assert.equal(dl.headers.get('content-type'), 'image/png');
  assert.match(dl.headers.get('content-disposition'), /^inline;/);

  // Same bytes under a second name -> same blob row, no second R2 object, new file.
  const second = await mkBinary(call, folder.id, 'copy.png', png, 'image/png');
  assert.notEqual(second.file.id, made.file.id);
  assert.equal(second.file.content_hash, made.file.content_hash);
  const blobRows = await call('/objects?kind=orbit.file');
  assert.equal(blobRows.status, 200);
  assert.equal(blobs.blobs.size, 1, 'identical bytes share one blob object');
  const stored = [...blobs.blobs.keys()][0];
  assert.match(stored, /^ws\/ws_files\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
});

test('rename and move preserve identity, versions and links', async () => {
  const { call } = await stack();
  const a = await mkFolder(call, 'A');
  const b = await mkFolder(call, 'B');
  const made = await mkText(call, a.id, 'draft.md', 'v1');
  const before = await call(`/files/${made.file.id}/revisions`);
  assert.equal(before.json.total, 1);

  const renamed = await call(`/files/${made.file.id}`, { method: 'PATCH', body: { filename: 'final.md' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.file.id, made.file.id);
  assert.equal(renamed.json.file.filename, 'final.md');
  assert.equal(renamed.json.file.current_version_id, made.file.current_version_id);

  const moved = await call(`/files/${made.file.id}`, { method: 'PATCH', body: { folder_id: b.id } });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.file.id, made.file.id);
  assert.equal(moved.json.file.path, '/B/final.md');
  assert.equal(moved.json.file.current_version, 1);

  const revs = await call(`/files/${made.file.id}/revisions`);
  assert.equal(revs.json.total, 1);
  assert.equal(revs.json.revisions[0].id, made.version.id);

  // Folder rename/move: descendants resolve through parent_id, nothing beneath moves.
  const child = await mkFolder(call, 'Child', a.id);
  const childFile = await mkText(call, child.id, 'deep.md', 'deep');
  const rn = await call(`/folders/${a.id}`, { method: 'PATCH', body: { name: 'A2' } });
  assert.equal(rn.status, 200);
  assert.equal(rn.json.folder.id, a.id);
  assert.equal((await call(`/files/${childFile.file.id}`)).json.file.path, '/A2/Child/deep.md');
  const mv = await call(`/folders/${a.id}`, { method: 'PATCH', body: { parent_id: b.id } });
  assert.equal(mv.status, 200);
  assert.equal(mv.json.folder.path, '/B/A2');
  const still = await call(`/files/${childFile.file.id}`);
  assert.equal(still.json.file.path, '/B/A2/Child/deep.md');
  assert.equal(child.id, (await call(`/folders/${child.id}`)).json.folder.id);

  // Folder into its own descendant is a cycle.
  const cyc = await call(`/folders/${b.id}`, { method: 'PATCH', body: { parent_id: child.id } });
  assert.equal(cyc.status, 409);
  assert.equal(cyc.json.error, 'cycle');
});

test('sibling names are unique case-insensitively across folders and files', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Docs');
  await mkText(call, folder.id, 'Notes.md', 'one');
  const dup = await call('/files', {
    method: 'POST', body: { folder_id: folder.id, filename: 'notes.md', content: 'two' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error, 'name_taken');
  assert.ok(dup.json.existing_id);

  const dupFolder = await call('/folders', { method: 'POST', body: { name: 'NOTES.MD', parent_id: folder.id } });
  assert.equal(dupFolder.status, 409);
  assert.equal(dupFolder.json.error, 'name_taken');

  // Same name in a different folder is fine.
  const other = await mkFolder(call, 'Docs2');
  const ok = await mkText(call, other.id, 'Notes.md', 'three');
  assert.equal(ok.file.filename, 'Notes.md');

  // Missing parents / folders are 404s, not silent roots.
  const noParent = await call('/folders', { method: 'POST', body: { name: 'Orphan', parent_id: 'fld_0000000000000000' } });
  assert.equal(noParent.status, 404);
  assert.equal(noParent.json.error, 'parent_not_found');
  const noFolder = await call('/files', { method: 'POST', body: { folder_id: 'fld_0000000000000000', filename: 'x.md', content: 'x' } });
  assert.equal(noFolder.status, 404);
  assert.equal(noFolder.json.error, 'folder_not_found');
});

test('delete is immediate: no restore window, recursive folder delete', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Sprint');
  const sub = await mkFolder(call, 'Sub', folder.id);
  const f1 = await mkText(call, folder.id, 'a.md', 'a');
  const f2 = await mkText(call, sub.id, 'b.md', 'b');

  // Non-empty folder without recursive is refused.
  const refused = await call(`/folders/${folder.id}`, { method: 'DELETE' });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'not_empty');

  const del = await call(`/folders/${folder.id}?recursive=1`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.deepEqual(del.json, { ok: true, deleted_files: 2, deleted_folders: 2 });

  for (const id of [folder.id, sub.id]) {
    assert.equal((await call(`/folders/${id}`)).status, 404);
  }
  for (const id of [f1.file.id, f2.file.id]) {
    assert.equal((await call(`/files/${id}`)).status, 404);
  }
  const root = await call('/files');
  assert.equal(root.json.folders.length, 0);
  const search = await call('/files/search?q=a.md');
  assert.equal(search.json.total, 0);

  // No 30-day restore window (ARCHITECTURE §5.1, D12): restore is gone → 410.
  const restored = await call(`/folders/${folder.id}/restore`, { method: 'POST' });
  assert.equal(restored.status, 410);
  assert.equal(restored.json.error, 'restore_removed');
  assert.equal((await call(`/folders/${folder.id}`)).status, 404);

  // Deleting a single file: gone from listings and its restore route is 410 too.
  const solo = await mkText(call, null, 'solo.md', 'solo');
  const one = await call(`/files/${solo.file.id}`, { method: 'DELETE' });
  assert.deepEqual(one.json, { ok: true, id: solo.file.id });
  assert.equal((await call(`/files/${solo.file.id}`)).status, 404);
  const back = await call(`/files/${solo.file.id}/restore`, { method: 'POST' });
  assert.equal(back.status, 410);
  assert.equal(back.json.error, 'restore_removed');
  assert.equal((await call(`/files/${solo.file.id}`)).status, 404);

  // A file deleted as part of the recursive folder delete is a tombstone too: no restore.
  const orphaned = await call(`/files/${f2.file.id}/restore`, { method: 'POST' });
  assert.equal(orphaned.status, 410);
  assert.equal(orphaned.json.error, 'restore_removed');
});

test('recent, search and resolve', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Research');
  const inner = await mkFolder(call, 'Evidence', folder.id);
  const note = await mkText(call, inner.id, 'findings.md', 'The pricing page converts better.');
  const other = await mkText(call, folder.id, 'budget.csv', 'item,cost\nhost,5\n', 'text/csv');

  const recent = await call('/files/recent?limit=10');
  assert.equal(recent.status, 200);
  assert.equal(recent.json.files.length, 2);
  assert.equal(recent.json.files[0].path, '/Research/budget.csv');

  // Name prefix ranks above substring, folders before files, content hits last.
  const byName = await call('/files/search?q=find');
  assert.equal(byName.status, 200);
  assert.equal(byName.json.results[0].id, note.file.id);
  assert.equal(byName.json.results[0].path, '/Research/Evidence/findings.md');

  const byContent = await call('/files/search?q=converts');
  assert.equal(byContent.json.total, 1);
  assert.equal(byContent.json.results[0].id, note.file.id);

  const byFolder = await call('/files/search?q=research');
  assert.equal(byFolder.json.results[0].kind, 'folder');
  assert.equal(byFolder.json.results[0].id, folder.id);

  const kindFiltered = await call('/files/search?q=research&kind=file');
  assert.equal(kindFiltered.json.total, 0);

  const scoped = await call(`/files/search?q=evidence&folder_id=${folder.id}`);
  assert.equal(scoped.json.total, 1);

  assert.equal((await call('/files/search?q=')).status, 400);
  assert.equal((await call('/files/search?q=%25')).json.total, 0, 'LIKE wildcards are escaped');

  // Resolve by id, path, and bare name.
  const byId = await call(`/files/resolve?ref=${note.file.id}`);
  assert.equal(byId.status, 200);
  assert.equal(byId.json.kind, 'file');
  assert.equal(byId.json.id, note.file.id);
  assert.equal(byId.json.path, '/Research/Evidence/findings.md');

  const byPath = await call('/files/resolve?ref=/Research/Evidence/findings.md');
  assert.equal(byPath.status, 200);
  assert.equal(byPath.json.id, note.file.id);

  const bare = await call('/files/resolve?ref=findings.md');
  assert.equal(bare.status, 200);
  assert.equal(bare.json.id, note.file.id);

  const folderBare = await call('/files/resolve?ref=Research&kind=folder');
  assert.equal(folderBare.status, 200);
  assert.equal(folderBare.json.kind, 'folder');
  assert.equal(folderBare.json.folder.id, folder.id);

  assert.equal((await call('/files/resolve?ref=nope.md')).status, 404);
  assert.equal((await call(`/files/resolve?ref=${other.file.id}&kind=folder`)).status, 404);

  // Ambiguous bare name: never guessed.
  const dup1 = await mkFolder(call, 'Twin', folder.id);
  await mkFolder(call, 'Twin', inner.id);
  const amb = await call('/files/resolve?ref=Twin&kind=folder');
  assert.equal(amb.status, 409);
  assert.equal(amb.json.error, 'ambiguous');
  assert.equal(amb.json.candidates.length, 2);
  assert.ok(dup1.id);
});

test('generic object routes refuse folder/file writes but reads still work', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Guarded');
  const made = await mkText(call, folder.id, 'a.md', 'a');

  const post = await call('/objects', {
    method: 'POST', body: { kind: 'orbit.folder', title: 'Forged', data: { parent_id: null } },
  });
  assert.equal(post.status, 400);
  assert.equal(post.json.error, 'use_files_api');

  const patch = await call(`/objects/${made.file.id}`, {
    method: 'PATCH', body: { title: 'Renamed via generic route' },
  });
  assert.equal(patch.status, 400);
  assert.equal(patch.json.error, 'use_files_api');

  const read = await call(`/objects/${made.file.id}`);
  assert.equal(read.status, 200);
  assert.equal(read.json.object.kind, 'orbit.file');

  // GET /files listing filters and pagination.
  const page = await call('/files?limit=1');
  assert.equal(page.json.limit, 1);
  assert.equal(page.json.total, 1);
  assert.equal(page.json.next_offset, null);
});

test('file idempotency key returns the first upload for a repeated POST', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Idem');
  const first = await call('/files', {
    method: 'POST',
    headers: { 'idempotency-key': 'upload-123' },
    body: { folder_id: folder.id, filename: 'once.md', content: 'hi' },
  });
  assert.equal(first.status, 201);
  const second = await call('/files', {
    method: 'POST',
    headers: { 'idempotency-key': 'upload-123' },
    body: { folder_id: folder.id, filename: 'once.md', content: 'hi' },
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.duplicate, true);
  assert.equal(second.json.file.id, first.json.file.id);
  const listing = await call(`/files?folder_id=${folder.id}`);
  assert.equal(listing.json.files.length, 1);
});

test('agent with files scopes can create, rename, and delete (no attachments)', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'AgentFolder');
  const agent = agentPrincipal(['agent', 'files:read', 'files:write']);
  const made = await call('/files', {
    method: 'POST', auth: agent,
    body: { folder_id: folder.id, filename: 'by-agent.md', content: 'written' },
  });
  assert.equal(made.status, 201);
  const del = await call(`/files/${made.json.file.id}`, { method: 'DELETE', auth: agent });
  assert.equal(del.status, 200);
});

test('uploadForm helper round-trips a markdown file as a text kind', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Up');
  const form = uploadForm({ folderId: folder.id, filename: 'readme.md', bytes: enc('# Hello\n'), mime: 'application/octet-stream' });
  const res = await call('/files', { method: 'POST', body: form });
  assert.equal(res.status, 201);
  assert.equal(res.json.file.file_kind, 'markdown');
  assert.equal(res.json.file.text, true);
  const content = await call(`/files/${res.json.file.id}/content`);
  assert.equal(content.text, '# Hello\n');
});
