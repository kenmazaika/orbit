// Repairs B — O1: deletion semantics for a file referenced by an artifact.
//
// Decided contract (also written up in docs/objects/files.md):
//   * An agent credential may not delete a referenced file (409 file_in_use) — an
//     agent must not silently orphan an artifact attachment.
//   * A human may delete it: the delete is immediate (no 30-day restore window,
//     ARCHITECTURE §5.1 / D12), the attachment row is kept and flagged
//     `file_deleted: true` so the artifact history stays readable, and the blob is
//     freed promptly because no live file references it. Restore returns
//     410 restore_removed — the tombstone row is kept while the live artifact link
//     exists, so the projection never dangles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkBinary } from './files-harness.mjs';
import { createObject, createRevision } from '../../worker/objects/service.ts';

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6, 5, 4, 3, 2,
]);

async function newArtifact(db) {
  const p = { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] };
  const obj = await createObject(db, p, { kind: 'orbit.artifact', title: 'Delete semantics', externalId: 'art_delete_semantics' });
  await createRevision(db, p, obj.id, { content: '# Draft\n\nBody.\n', source: 'seed' });
  return obj;
}

test('O1: human delete of a referenced file is immediate, visible on the artifact, and frees its blob; agent delete stays blocked', async () => {
  const { db, call, agent, blobs } = await stack();
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'References');
  const img = await mkBinary(call, folder.id, 'hero.png', PNG_BYTES, 'image/png');
  const attached = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  assert.equal(attached.status, 201);
  assert.equal(blobs.blobs.size, 1, 'one blob stored');

  // Agent: blocked, nothing deleted.
  const agentDel = await call(`/files/${img.file.id}`, { method: 'DELETE', auth: agent(['files:read', 'files:write']) });
  assert.equal(agentDel.status, 409);
  assert.equal(agentDel.json.error, 'file_in_use');
  assert.deepEqual(agentDel.json.artifacts, [art.id]);
  assert.equal((await call(`/files/${img.file.id}`)).status, 200);

  // Human: 200, deleted immediately, attachment row kept and flagged (not silently gone),
  // and the unreferenced blob is freed right away (no 30-day deleted-file storage).
  const humanDel = await call(`/files/${img.file.id}`, { method: 'DELETE' });
  assert.equal(humanDel.status, 200);
  let listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments.length, 1);
  assert.equal(listed.json.attachments[0].file_id, img.file.id);
  assert.equal(listed.json.attachments[0].file_deleted, true);
  assert.equal(listed.json.attachments[0].url, null);
  const gone = await call(`/files/${img.file.id}/content`);
  assert.equal(gone.status, 404);
  assert.equal(gone.json.state, 'deleted');
  assert.equal(blobs.blobs.size, 0, 'deleted file blob is freed promptly');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM obj_file_blobs').get().c, 0);

  // Restore was removed: 410, and the file stays deleted.
  const restored = await call(`/files/${img.file.id}/restore`, { method: 'POST' });
  assert.equal(restored.status, 410);
  assert.equal(restored.json.error, 'restore_removed');
  listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments[0].file_deleted, true);
  assert.equal(listed.json.attachments[0].url, null);
  assert.equal((await call(`/files/${img.file.id}/content`)).status, 404);
});

test('O1b: an attached artifact file is protected from expiry and stays readable', async () => {
  const { db, call, env } = await stack({ ORBIT_FILES_TEMP_TTL_SECONDS: '1' });
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'References');
  const img = await mkBinary(call, folder.id, 'expiring.png', PNG_BYTES, 'image/png');
  const attached = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  assert.equal(attached.status, 201);
  const viewed = await call(`/files/${img.file.id}`);
  assert.equal(viewed.status, 200);
  assert.equal(viewed.json.file.retention_class, 'artifact', 'attached-to-artifact file is protected');
  assert.equal(viewed.json.file.expires_at, null);
  assert.equal(viewed.json.file.retention_state, 'active');
  assert.equal(viewed.json.file.content_available, true);
  // Even after the TTL passes, an attached artifact file never expires.
  const future = new Date(Date.now() + 60_000).toISOString();
  const { runFilesGc } = await import('../../worker/objects/files-gc.ts');
  const summary = await runFilesGc(db, env, { now: future });
  assert.equal(summary.files_expired, 0);
  assert.equal((await call(`/files/${img.file.id}/content`)).status, 200);
});
