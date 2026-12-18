// Scope gate for the Files surface (ARCHITECTURE.md D12, §4.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, agentPrincipal } from './files-harness.mjs';

async function fixture(call) {
  const folder = await mkFolder(call, 'Scoped');
  const file = await mkText(call, folder.id, 'a.md', 'hello');
  return { folder, file };
}

test('a human session has full files read/write', async () => {
  const { call } = await stack();
  const { folder, file } = await fixture(call);
  assert.equal((await call(`/files/${file.file.id}`)).status, 200);
  assert.equal((await call(`/files/${file.file.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call(`/folders/${folder.id}`, { method: 'GET' })).status, 200);
});

test('an agent with no files scopes is denied both read and write', async () => {
  const { call } = await stack();
  const { folder, file } = await fixture(call);
  const plain = agentPrincipal(['agent']);
  const inbox = agentPrincipal(['agent', 'inbox']);

  for (const auth of [plain, inbox]) {
    const read = await call(`/files/${file.file.id}`, { auth });
    assert.equal(read.status, 403);
    assert.equal(read.json.error, 'insufficient_scope');
    assert.equal(read.json.need, 'files:read');

    const write = await call('/folders', { method: 'POST', auth, body: { name: 'Nope', parent_id: null } });
    assert.equal(write.status, 403);
    assert.equal(write.json.error, 'insufficient_scope');
    assert.equal(write.json.need, 'files:write');

    assert.equal((await call(`/files/${file.file.id}/content`, { auth })).status, 403);
    assert.equal((await call(`/files/${file.file.id}/revisions`, { auth })).status, 403);
    assert.equal((await call('/files/search?q=a', { auth })).status, 403);
    assert.equal((await call('/files/resolve?ref=a.md', { auth })).status, 403);
    assert.equal((await call(`/folders/${folder.id}/zip`, { auth })).status, 403);
    assert.equal((await call(`/files/${file.file.id}`, { method: 'DELETE', auth })).status, 403);
  }
});

test('files:read alone is read-only; files:write alone cannot read', async () => {
  const { call } = await stack();
  const { folder, file } = await fixture(call);

  const reader = agentPrincipal(['agent', 'files:read']);
  assert.equal((await call(`/files/${file.file.id}`, { auth: reader })).status, 200);
  assert.equal((await call('/files', { auth: reader })).status, 200);
  assert.equal((await call(`/files/${file.file.id}/content`, { auth: reader })).status, 200);
  const w = await call('/folders', { method: 'POST', auth: reader, body: { name: 'R', parent_id: folder.id } });
  assert.equal(w.status, 403);
  assert.equal(w.json.need, 'files:write');

  const writer = agentPrincipal(['agent', 'files:write']);
  const made = await call('/files', {
    method: 'POST', auth: writer, body: { folder_id: folder.id, filename: 'w.md', content: 'x' },
  });
  assert.equal(made.status, 201);
  const r = await call(`/files/${made.json.file.id}`, { auth: writer });
  assert.equal(r.status, 403);
  assert.equal(r.json.need, 'files:read');
  assert.equal((await call('/files', { auth: writer })).status, 403);
});

test('objects:read grandfathers read and artifacts:write grandfathers write', async () => {
  const { call } = await stack();
  const { folder, file } = await fixture(call);

  const legacyReader = agentPrincipal(['agent', 'objects:read']);
  assert.equal((await call(`/files/${file.file.id}`, { auth: legacyReader })).status, 200);
  assert.equal((await call(`/folders/${folder.id}/tree`, { auth: legacyReader })).status, 200);
  assert.equal((await call(`/files/${file.file.id}`, { method: 'PATCH', auth: legacyReader, body: { filename: 'b.md' } })).status, 403);

  const legacyWriter = agentPrincipal(['agent', 'artifacts:write']);
  const made = await call('/files', {
    method: 'POST', auth: legacyWriter, body: { folder_id: folder.id, filename: 'legacy.md', content: 'x' },
  });
  assert.equal(made.status, 201);
  assert.equal((await call(`/files/${file.file.id}`, { auth: legacyWriter })).status, 403);

  const star = agentPrincipal(['*']);
  assert.equal((await call(`/files/${file.file.id}`, { auth: star })).status, 200);
  const madeStar = await call('/files', {
    method: 'POST', auth: star, body: { folder_id: folder.id, filename: 'star.md', content: 'x' },
  });
  assert.equal(madeStar.status, 201);
});

test('the inbox token gets neither files scope', async () => {
  const { call, env } = await stack({ ORBIT_INBOX_TOKEN: 'inbox-secret-token' });
  const { file } = await fixture(call);
  const header = { Authorization: 'Bearer inbox-secret-token' };
  // The inbox token authenticates as an agent with ['agent','inbox'] inside handleObjectsApi.
  const read = await call(`/files/${file.file.id}`, { auth: null, headers: header, env });
  assert.equal(read.status, 403);
  assert.equal(read.json.error, 'insufficient_scope');
  assert.equal(read.json.need, 'files:read');
});
