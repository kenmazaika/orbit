// Files tree — nested folders, recursive manifest, depth limits, counts, sorting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary } from './files-harness.mjs';

test('a nested folder tree has stable paths, counts, and a recursive manifest', async () => {
  const { call } = await stack();
  const root = await mkFolder(call, 'Project');
  const docs = await mkFolder(call, 'docs', root.id);
  const deep = await mkFolder(call, 'deep', docs.id);
  const empty = await mkFolder(call, 'empty', root.id);
  const readme = await mkText(call, root.id, 'README.md', '# Project\n');
  const guide = await mkText(call, docs.id, 'guide.md', '# Guide\n');
  const png = await mkBinary(call, deep.id, 'chart.png', new Uint8Array([1, 2, 3, 4]), 'image/png');

  const tree = await call(`/folders/${root.id}/tree`);
  assert.equal(tree.status, 200);
  assert.deepEqual(tree.json.folder, { id: root.id, name: 'Project', path: '/Project' });
  assert.equal(tree.json.truncated, false);
  assert.deepEqual(tree.json.folders.map((f) => f.path), ['docs', 'docs/deep', 'empty']);
  assert.deepEqual(tree.json.files.map((f) => f.path), ['README.md', 'docs/deep/chart.png', 'docs/guide.md']);

  const guideEntry = tree.json.files.find((f) => f.file_id === guide.file.id);
  assert.deepEqual({
    path: guideEntry.path, version_id: guideEntry.version_id, content_hash: guideEntry.content_hash,
    size: guideEntry.size, mime: guideEntry.mime, file_kind: guideEntry.file_kind,
  }, {
    path: 'docs/guide.md', version_id: guide.version.id, content_hash: guide.file.content_hash,
    size: guide.file.size, mime: 'text/markdown', file_kind: 'markdown',
  });
  const pngEntry = tree.json.files.find((f) => f.file_id === png.file.id);
  assert.equal(pngEntry.mime, 'image/png');
  assert.equal(pngEntry.file_kind, 'image');
  assert.ok(readme.file.id && empty.id);

  // Root of the tree: file_count counts recursive descendants, folder_count direct children.
  const rootView = await call(`/folders/${root.id}`);
  assert.equal(rootView.json.folder.file_count, 3);
  assert.equal(rootView.json.folder.folder_count, 2);
  const docsView = await call(`/folders/${docs.id}`);
  assert.equal(docsView.json.folder.file_count, 2);
  assert.equal(docsView.json.folder.folder_count, 1);
  const emptyView = await call(`/folders/${empty.id}`);
  assert.equal(emptyView.json.folder.file_count, 0);
  assert.equal(emptyView.json.folder.folder_count, 0);

  // max_depth truncates deeper entries and flags it.
  const shallow = await call(`/folders/${root.id}/tree?max_depth=1`);
  assert.equal(shallow.status, 200);
  assert.equal(shallow.json.truncated, true);
  assert.deepEqual(shallow.json.folders.map((f) => f.path), ['docs', 'empty']);
  assert.equal(shallow.json.files.some((f) => f.path.includes('deep/')), false);

  // Trashed folder has no tree.
  await call(`/folders/${root.id}?recursive=1`, { method: 'DELETE' });
  assert.equal((await call(`/folders/${root.id}/tree`)).status, 404);
});

test('folder listing paginates and sorts by name, updated, or manual position', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'List');
  await mkText(call, folder.id, 'c.md', 'c');
  await mkText(call, folder.id, 'a.md', 'a');
  await mkText(call, folder.id, 'b.md', 'b');

  const manual = await call(`/files?folder_id=${folder.id}&sort=manual`);
  assert.deepEqual(manual.json.files.map((f) => f.filename), ['c.md', 'a.md', 'b.md']);

  const byName = await call(`/files?folder_id=${folder.id}&sort=name`);
  assert.deepEqual(byName.json.files.map((f) => f.filename), ['a.md', 'b.md', 'c.md']);

  const page = await call(`/files?folder_id=${folder.id}&sort=name&limit=2&offset=0`);
  assert.equal(page.json.total, 3);
  assert.deepEqual(page.json.files.map((f) => f.filename), ['a.md', 'b.md']);
  assert.equal(page.json.next_offset, 2);

  const page2 = await call(`/files?folder_id=${folder.id}&sort=name&limit=2&offset=2`);
  assert.deepEqual(page2.json.files.map((f) => f.filename), ['c.md']);
  assert.equal(page2.json.next_offset, null);

  // Reorder via position.
  const target = byName.json.files[2];
  const reorder = await call(`/files/${target.id}`, { method: 'PATCH', body: { position: 0 } });
  assert.equal(reorder.status, 200);
  const after = await call(`/files?folder_id=${folder.id}&sort=manual`);
  assert.equal(after.json.files[0].id, target.id);

  const updated = await call(`/files?folder_id=${folder.id}&sort=updated`);
  assert.equal(updated.json.files.length, 3);
  assert.equal((await call('/files?folder_id=fld_0000000000000000')).status, 404);
});
