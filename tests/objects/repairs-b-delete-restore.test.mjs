// Repairs B — O1: deletion semantics for a file referenced by an artifact.
//
// Decided contract (also written up in docs/files-deletion-semantics.md):
//   * An agent credential may not delete a referenced file (409 file_in_use) —
//     an agent must not silently orphan an artifact attachment.
//   * A human may delete it: the delete is a soft delete, the attachment row is
//     kept and flagged `file_deleted: true` so the artifact history stays
//     readable, and restoring the file makes the same attachment work again.
//     Nothing is permanently dangling.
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

test('O1: human delete of a referenced file is soft, visible, and reversible; agent delete stays blocked', async () => {
  const { db, call, agent } = await stack();
  const art = await newArtifact(db);
  const folder = await mkFolder(call, 'References');
  const img = await mkBinary(call, folder.id, 'hero.png', PNG_BYTES, 'image/png');
  const attached = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  assert.equal(attached.status, 201);

  // Agent: blocked, nothing deleted.
  const agentDel = await call(`/files/${img.file.id}`, { method: 'DELETE', auth: agent(['files:read', 'files:write']) });
  assert.equal(agentDel.status, 409);
  assert.equal(agentDel.json.error, 'file_in_use');
  assert.deepEqual(agentDel.json.artifacts, [art.id]);
  assert.equal((await call(`/files/${img.file.id}`)).status, 200);

  // Human: 200, soft-deleted, attachment row kept and flagged (not silently gone).
  const humanDel = await call(`/files/${img.file.id}`, { method: 'DELETE' });
  assert.equal(humanDel.status, 200);
  let listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments.length, 1);
  assert.equal(listed.json.attachments[0].file_id, img.file.id);
  assert.equal(listed.json.attachments[0].file_deleted, true);
  assert.equal(listed.json.attachments[0].url, null);
  assert.equal((await call(`/files/${img.file.id}/content`)).status, 404);

  // Restore: the same attachment resolves again — the row was never orphaned.
  const restored = await call(`/files/${img.file.id}/restore`, { method: 'POST' });
  assert.equal(restored.status, 200);
  listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments.length, 1);
  assert.equal(listed.json.attachments[0].file_deleted, false);
  assert.equal(listed.json.attachments[0].url, `/api/v1/files/${img.file.id}/content`);
  assert.equal((await call(`/files/${img.file.id}/content`)).status, 200);
});
