// D4 — a file upload can name the Work session it belongs to.
//
// `orbit files push <path> <folder> --work-session <work-id>` (and the
// ORBIT_WORK_SESSION the bridge sets during a Work turn) sends work_session_id
// with the write. The server records the file as an output of that session
// (data.outputs + `produced` relationship + data_json.produced_by_work) so the
// agent no longer has to drop the linkage or re-declare outputs at result time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, uploadForm, mintAgentToken } from './files-harness.mjs';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 3, 2, 1]);

async function startWork(call, folderId) {
  const res = await call('/work', {
    method: 'POST',
    body: {
      message: 'Write a result into the folder.',
      genesis: { type: 'folder', ref: folderId, title: 'Handoff' },
      idempotencyKey: `test:${Math.random().toString(16).slice(2)}`,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.work.id;
}

test('a text upload that names a Work session is recorded as its output', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Handoff');
  await mkText(call, folder.id, 'notes.md', '# Notes\n');
  const workId = await startWork(call, folder.id);

  const res = await call('/files', {
    method: 'POST',
    body: { folder_id: folder.id, filename: 'result.md', content: '# Result\n', work_session_id: workId },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.work_session_id, workId);

  const work = (await call(`/work/${workId}`)).json;
  assert.equal(work.outputs.length, 1);
  assert.equal(work.outputs[0].file_id, res.json.file.id);
  assert.equal(work.outputs[0].version_id, res.json.file.current_version_id);
  assert.equal(work.outputs[0].path, '/Handoff/result.md');
  assert.equal(work.outputs[0].action_id, null, 'a push is not an action');

  // the outputs are not inputs: the manifest still holds only the folder's files
  assert.ok(!(work.inputs.manifest || []).some((e) => e.file_id === res.json.file.id));

  const rels = (await call(`/objects/${work.work.objectId}/relations`)).json.relations;
  assert.ok(rels.some((r) => r.relation === 'produced' && r.to_object_id === res.json.file.id));
});

test('a multipart upload that names a Work session is recorded as its output', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'Handoff');
  const workId = await startWork(call, folder.id);
  const form = uploadForm({ folderId: folder.id, filename: 'mockup.png', bytes: PNG, mime: 'image/png' });
  form.set('work_session_id', workId);

  const res = await call('/files', { method: 'POST', body: form });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.work_session_id, workId);

  const work = (await call(`/work/${workId}`)).json;
  assert.deepEqual(work.outputs.map((o) => o.file_id), [res.json.file.id]);

  const row = db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(res.json.file.id);
  assert.equal(JSON.parse(row.data_json).produced_by_work, workId,
    'the file records the session that produced it');
});

test('an agent credential with files:write can link its push to the session', async () => {
  const { db, call } = await stack();
  const folder = await mkFolder(call, 'Handoff');
  const workId = await startWork(call, folder.id);
  const tok = await mintAgentToken(db, ['files:read', 'files:write']);
  const res = await call('/files', {
    method: 'POST', auth: null, headers: tok.headers,
    body: { folder_id: folder.id, filename: 'agent-result.md', content: '# By the agent\n', work_session_id: workId },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.work_session_id, workId);
  const work = (await call(`/work/${workId}`)).json;
  assert.equal(work.outputs[0].file_id, res.json.file.id);
});

test('an unknown or foreign Work session is work_not_found and writes no file', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Handoff');
  for (const ref of ['work_0000000000000000', 'work_someone_else']) {
    const res = await call('/files', {
      method: 'POST',
      body: { folder_id: folder.id, filename: `nope-${ref}.md`, content: 'x', work_session_id: ref },
    });
    assert.equal(res.status, 404, JSON.stringify(res.json));
    assert.equal(res.json.error, 'work_not_found');
    assert.equal(res.json.work_session_id, ref);
  }
  const folderState = (await call(`/folders/${folder.id}`)).json;
  assert.equal(folderState.files.length, 0, 'nothing was created for the refused links');
});

test('replacing a file within a Work session records the new version once', async () => {
  const { call } = await stack();
  const folder = await mkFolder(call, 'Handoff');
  const workId = await startWork(call, folder.id);
  const made = await mkText(call, folder.id, 'draft.md', 'first\n');
  const put = await call(`/files/${made.file.id}/markdown`, {
    method: 'PUT',
    body: { content: 'second\n', base_version_id: made.version.id, source: 'agent', work_session_id: workId },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.work_session_id, workId);
  const work = (await call(`/work/${workId}`)).json;
  assert.equal(work.outputs.length, 1);
  assert.equal(work.outputs[0].version_id, put.json.version.id);

  // The same version reported again is not duplicated.
  const again = await call(`/files/${made.file.id}/markdown`, {
    method: 'PUT',
    body: { content: 'second\n', base_version_id: put.json.version.id, source: 'agent', work_session_id: workId },
  });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  const after = (await call(`/work/${workId}`)).json;
  assert.equal(after.outputs.length, 1, 'a duplicate result does not add a second output');
});
