// Folder ZIP — streaming archive contents, headers, caps, deletion semantics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { stack, mkFolder, mkText, mkBinary } from './files-harness.mjs';

/** Minimal ZIP reader for assertions: returns [{name, data, method, crc}] from local headers. */
function readZip(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const decoder = new TextDecoder();
  const entries = [];
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const crc = view.getUint32(offset + 14, true);
    const compSize = view.getUint32(offset + 18, true);
    const uncompSize = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = decoder.decode(buf.slice(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    const compressed = buf.slice(dataStart, dataStart + compSize);
    const data = name.endsWith('/') ? new Uint8Array(0)
      : method === 8 ? new Uint8Array(inflateRawSync(compressed)) : compressed;
    entries.push({ name, method, crc, compSize, uncompSize, data });
    offset = dataStart + compSize;
  }
  return entries;
}

test('a folder streams as a valid ZIP with relative paths, dirs, and intact bytes', async () => {
  const { call } = await stack();
  const root = await mkFolder(call, 'Bundle');
  const docs = await mkFolder(call, 'docs', root.id);
  const empty = await mkFolder(call, 'empty', root.id);
  await mkText(call, root.id, 'README.md', '# Bundle\n' + 'lorem ipsum '.repeat(50));
  await mkText(call, docs.id, 'notes.txt', 'plain notes');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 4, 5]);
  await mkBinary(call, docs.id, 'pic.png', png, 'image/png');
  assert.ok(empty.id);

  const res = await call(`/folders/${root.id}/zip`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="Bundle\.zip"/);

  const entries = readZip(res.buffer);
  const byName = new Map(entries.map((e) => [e.name, e]));
  assert.deepEqual([...byName.keys()].sort(), [
    'README.md', 'docs/', 'docs/notes.txt', 'docs/pic.png', 'empty/',
  ]);
  assert.equal(new TextDecoder().decode(byName.get('README.md').data), '# Bundle\n' + 'lorem ipsum '.repeat(50));
  assert.equal(new TextDecoder().decode(byName.get('docs/notes.txt').data), 'plain notes');
  assert.deepEqual([...byName.get('docs/pic.png').data], [...png]);
  assert.equal(byName.get('docs/pic.png').method, 0, 'images are stored, not re-deflated');
  assert.ok(byName.get('README.md').method === 8 || byName.get('README.md').compSize <= byName.get('README.md').uncompSize);
  for (const name of byName.keys()) {
    assert.equal(name.includes('..'), false);
    assert.equal(name.startsWith('/'), false);
  }
  // The archive ends with a central directory + EOCD.
  const last = res.buffer.slice(-22);
  assert.equal(new DataView(last.buffer, last.byteOffset).getUint32(0, true), 0x06054b50);

  // Trashed folder is a 404, unknown is a 404.
  await call(`/folders/${root.id}?recursive=1`, { method: 'DELETE' });
  assert.equal((await call(`/folders/${root.id}/zip`)).status, 404);
  assert.equal((await call('/folders/fld_0000000000000000/zip')).status, 404);
});

test('zip refuses a tree over the entry cap before streaming', async () => {
  const { call, db } = await stack();
  const root = await mkFolder(call, 'Huge');
  const at = new Date().toISOString();
  // 200 empty file rows in the folder: the folder + 200 files exceeds the 200-entry cap.
  const insert = db.raw.prepare(`INSERT INTO obj_objects
    (id, workspace_id, kind, title, status, data_json, created_at, updated_at)
    VALUES (?, 'ws_files', 'orbit.file', ?, 'active', ?, ?, ?)`);
  for (let i = 0; i < 200; i++) {
    insert.run(`file_bulk${String(i).padStart(11, '0')}`, `f${i}.txt`,
      JSON.stringify({ folder_id: root.id, position: i, filename: `f${i}.txt`, kind: 'text', text: true }),
      at, at);
  }
  const res = await call(`/folders/${root.id}/zip`);
  assert.equal(res.status, 413);
  assert.equal(res.json.error, 'zip_too_large');
  assert.equal(res.json.max_entries, 200);
});
