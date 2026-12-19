// 08 — Work from a folder: a folder is an explicit input to a Work session and
// the input snapshot (manifest) is recorded at execution start.
//
//   node --test tests/objects/work-from-folder.test.mjs
//
// What is pinned:
//   * POST /work with genesis {type:'folder'} resolves the live folder, records
//     the manifest (path, file_id, version_id, content_hash, size, mime) and a
//     model-facing genesis index — it never writes to the folder;
//   * the snapshot is frozen when the first work.* action is claimed (execution
//     start) and never changes afterwards;
//   * editing / adding / deleting files in the live folder leaves the recorded
//     snapshot untouched, and the pinned versions stay readable;
//   * an existing session can attach folders/files (before execution starts);
//     a frozen snapshot refuses changes unless a human re-freezes while nothing
//     is running;
//   * one folder can be referenced by several sessions and an artifact; each
//     session's snapshot is its own;
//   * creating or uploading a file never initiates agent execution;
//   * produced files are recorded as outputs, separate from the input manifest.

import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, uploadForm, mintAgentToken } from './files-harness.mjs';
import { runFilesGc } from '../../worker/objects/files-gc.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);

const count = (db, table, where = '') =>
  db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get().c;

async function seedFolder(call) {
  const sprints = await mkFolder(call, 'Sprints');
  const folder = await mkFolder(call, 'Timely Rain', sprints.id);
  const a = await mkText(call, folder.id, 'instructions.md', '# Timely Rain\n\nShip the folder handoff.\n');
  const b = await mkText(call, folder.id, 'notes.txt', 'Working notes.\n');
  const img = await mkBinary(call, folder.id, 'mock.png', PNG, 'image/png');
  const sub = await mkFolder(call, 'mockups', folder.id);
  const c = await mkText(call, sub.id, 'index.md', '# Mockups\n\nOne screen.\n');
  return { sprints, folder, sub, files: { a, b, img, c } };
}

async function startFromFolder(call, folderId, extra = {}) {
  const res = await call('/work', {
    method: 'POST',
    body: {
      message: 'Review the instructions and propose the next step.',
      genesis: { type: 'folder', ref: folderId, title: 'Timely Rain' },
      idempotencyKey: `test:${Math.random().toString(16).slice(2)}`,
      ...extra,
    },
  });
  return res;
}

async function claimWith(call, db, actionId) {
  const tok = await mintAgentToken(db, ['*']);
  const res = await call(`/agent/actions/${actionId}/claim`, {
    method: 'POST', body: { worker: 'test-bridge' }, auth: null, headers: tok.headers,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  return res.json;
}

function manifestOf(state) {
  return state.inputs.manifest;
}

// ----------------------------------------------------------------- creation ---

test('POST /work from a folder records the input manifest and a genesis index', async () => {
  const { db, call } = await stack();
  const { folder, files } = await seedFolder(call);
  const res = await startFromFolder(call, folder.id);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.work.title, 'Timely Rain');

  const state = (await call(`/work/${res.json.work.id}`)).json;
  const inputs = state.inputs;
  assert.ok(inputs, 'inputs present');
  assert.equal(inputs.frozen, false);
  assert.equal(inputs.frozen_at, null);
  assert.equal(inputs.folders.length, 1);
  assert.equal(inputs.folders[0].folder_id, folder.id);
  assert.equal(inputs.folders[0].path, '/Sprints/Timely Rain');
  assert.deepEqual(inputs.folders[0].folders.map((f) => f.path), ['mockups']);

  // folder-relative paths, sorted by code point; version + hash pinned.
  const paths = inputs.manifest.map((e) => e.path);
  assert.deepEqual(paths, ['instructions.md', 'mock.png', 'mockups/index.md', 'notes.txt']);
  const entry = inputs.manifest.find((e) => e.path === 'instructions.md');
  assert.equal(entry.file_id, files.a.file.id);
  assert.equal(entry.version_id, files.a.version.id);
  assert.equal(entry.content_hash, files.a.version.content_hash);
  assert.equal(entry.size, files.a.version.size);
  assert.equal(entry.mime, 'text/markdown');
  assert.equal(entry.folder_id, folder.id);
  // every folder file is listed exactly once
  assert.equal(inputs.manifest.length, 4);
  assert.match(inputs.manifest_hash, /^[0-9a-f]{64}$/);

  // genesis: folder identity + the model-facing index, capped at 8 000 chars.
  const g = state.work.genesis;
  assert.equal(g.type, 'folder');
  assert.equal(g.ref, folder.id);
  assert.equal(g.folder_id, folder.id);
  assert.equal(g.folder_path, '/Sprints/Timely Rain');
  assert.equal(g.manifest_hash, inputs.manifest_hash);
  assert.equal(g.folder_files, 4);
  assert.equal(g.url, `http://orbit.test/files/${folder.id}`, 'the live folder link comes from the request origin');
  assert.ok(g.snapshot.length <= 8000);
  assert.match(g.snapshot, /Input folder: Timely Rain/);
  assert.match(g.snapshot, /Sprints\/Timely Rain/);
  assert.match(g.snapshot, /orbit files pull fld_/);
  assert.ok(g.snapshot.includes('mockups/index.md'));
  assert.ok(g.snapshot.includes(files.a.version.id), 'pinned version id is in the index');
  assert.match(g.snapshot, /not authorization/i);
  assert.equal(g.snapshot_hash.length, 64);

  // starting Work never writes to the folder
  assert.equal(count(db, 'obj_file_versions'), 4);
});

test('the folder can be addressed by path; an unknown folder is 404 folder_not_found', async () => {
  const { call } = await stack();
  const { folder } = await seedFolder(call);
  const byPath = await startFromFolder(call, '/Sprints/Timely Rain');
  assert.equal(byPath.status, 201, JSON.stringify(byPath.json));
  const state = (await call(`/work/${byPath.json.work.id}`)).json;
  assert.equal(state.inputs.folders[0].folder_id, folder.id);

  const missing = await startFromFolder(call, 'fld_0000000000000000');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, 'folder_not_found');
  const empty = await call('/work', { method: 'POST', body: { message: 'hi', genesis: { type: 'folder', ref: '' } } });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error, 'folder_required');
});

test('a workflow can be chosen when starting from a folder (existing registry)', async () => {
  const { db, call } = await stack();
  const { folder } = await seedFolder(call);
  db.raw.prepare(`INSERT INTO obj_workflows
    (workspace_id, skill, workflow, label, description, path, result_kind, version, content_hash, active, synced_at)
    VALUES ('ws_files', 'review-sprint', 'artifact', 'Review sprint', 'Reads a folder', '/skills/review-sprint', 'other', NULL, NULL, 1, ?)`)
    .run(new Date().toISOString());
  const res = await startFromFolder(call, folder.id, { workflow: 'review-sprint' });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.work.workflow, 'review-sprint');
  const bad = await startFromFolder(call, folder.id, { workflow: 'not-installed' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_workflow');
});

test('explore sessions carry the same input snapshot', async () => {
  const { db, call } = await stack();
  const { folder } = await seedFolder(call);
  const res = await startFromFolder(call, folder.id, { mode: 'explore' });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.work.mode, 'explore');
  const state = (await call(`/work/${res.json.work.id}`)).json;
  assert.equal(state.inputs.manifest.length, 4);
  assert.equal(state.inputs.frozen_at, null);
});

// ---------------------------------------------------------------- freezing ---

test('the snapshot is frozen when execution starts (first claimed work.* action)', async () => {
  const { db, call } = await stack();
  const { folder } = await seedFolder(call);
  const created = await startFromFolder(call, folder.id);
  const workId = created.json.work.id;
  const before = (await call(`/work/${workId}`)).json;
  assert.equal(before.inputs.frozen_at, null);
  assert.equal(before.activeAction.status, 'pending');
  const hashAtCreation = before.inputs.manifest_hash;

  await claimWith(call, db, before.activeAction.id);
  const frozen = (await call(`/work/${workId}`)).json;
  assert.ok(frozen.inputs.frozen_at, 'frozen_at is set at claim');
  assert.equal(frozen.inputs.frozen_by_action_id, before.activeAction.id);
  assert.equal(frozen.inputs.frozen, true);
  // nothing in the folder changed between creation and dispatch → same manifest
  assert.equal(frozen.inputs.manifest_hash, hashAtCreation);
  assert.deepEqual(manifestOf(frozen), manifestOf(before));

  const events = frozen.events.filter((e) => e.type === 'work.inputs_frozen');
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.action_id, before.activeAction.id);
  assert.equal(events[0].payload.manifest_hash, hashAtCreation);
});

test('editing the live folder after the freeze leaves the snapshot unchanged', async () => {
  const { db, call } = await stack();
  const { folder, files } = await seedFolder(call);
  const created = await startFromFolder(call, folder.id);
  const workId = created.json.work.id;
  const pre = (await call(`/work/${workId}`)).json;
  await claimWith(call, db, pre.activeAction.id);
  const frozen = (await call(`/work/${workId}`)).json;
  const snapshot = manifestOf(frozen);
  const snapshotHash = frozen.inputs.manifest_hash;
  const frozenAt = frozen.inputs.frozen_at;

  // live edits: change a file, add a file, delete a file, rename the folder
  const edited = await call(`/files/${files.a.file.id}/markdown`, {
    method: 'PUT', body: { content: '# Rewritten\n\nNew live text.\n', base_version_id: files.a.version.id },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  const added = await mkText(call, folder.id, 'added-later.md', '# Added after start\n');
  const del = await call(`/files/${files.b.file.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  const renamed = await call(`/folders/${folder.id}`, { method: 'PATCH', body: { name: 'Timely Rain (live)' } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));

  const after = (await call(`/work/${workId}`)).json;
  assert.deepEqual(manifestOf(after), snapshot, 'recorded manifest is byte-identical');
  assert.equal(after.inputs.manifest_hash, snapshotHash);
  assert.equal(after.inputs.frozen_at, frozenAt);

  // the agent can still read the pinned version even though the live file moved on
  const old = await call(`/files/${files.a.file.id}/content?version=${files.a.version.id}`);
  assert.equal(old.status, 200);
  assert.match(old.text, /Ship the folder handoff/);
  const live = await call(`/files/${files.a.file.id}/content`);
  assert.match(live.text, /New live text/);
  const pinned = after.inputs.manifest.find((e) => e.file_id === files.a.file.id);
  assert.equal(pinned.version_id, files.a.version.id, 'snapshot still pins the version it started with');
  assert.notEqual(edited.json.file.current_version_id, pinned.version_id);

  // the live folder has moved on and the view says so without touching the snapshot
  assert.equal(after.inputs.live.changed, true);
  assert.notEqual(after.inputs.live.manifest_hash, snapshotHash);
  assert.equal(after.inputs.live.files, 4, 'one added, one deleted → still 4 live files');
  // a trashed live file cannot be read as live, but its pinned version still can
  assert.equal((await call(`/files/${files.b.file.id}/content`)).status, 404);
  const pinnedDeleted = await call(`/files/${files.b.file.id}/content?version=${files.b.version.id}`);
  assert.equal(pinnedDeleted.status, 200);
  assert.equal(pinnedDeleted.text, 'Working notes.\n');
  assert.ok(added.file.id);
});

test('the frozen manifest stays put across later live edits and further dispatches', async () => {
  const { db, call } = await stack();
  const { folder } = await seedFolder(call);
  const workId = (await startFromFolder(call, folder.id)).json.work.id;
  const pre = (await call(`/work/${workId}`)).json;
  await claimWith(call, db, pre.activeAction.id);
  const frozen = (await call(`/work/${workId}`)).json;

  await mkText(call, folder.id, 'second.md', '# Second\n');
  const after = (await call(`/work/${workId}`)).json;
  assert.deepEqual(manifestOf(after), manifestOf(frozen));
  assert.equal(after.inputs.frozen_at, frozen.inputs.frozen_at);
  assert.equal(count(db, 'obj_events', "WHERE type = 'work.inputs_frozen'"), 1);
});

test('edits made before the first dispatch are the versions execution consumes', async () => {
  const { db, call } = await stack();
  const { folder, files } = await seedFolder(call);
  const workId = (await startFromFolder(call, folder.id)).json.work.id;
  const captured = (await call(`/work/${workId}`)).json;
  const capturedAt = captured.inputs.captured_at;

  // the person keeps editing while the agent has not picked the session up
  const edited = await call(`/files/${files.a.file.id}/markdown`, {
    method: 'PUT', body: { content: '# Final instructions\n', base_version_id: files.a.version.id },
  });
  assert.equal(edited.status, 200);
  const preClaim = (await call(`/work/${workId}`)).json;
  assert.equal(preClaim.inputs.frozen_at, null);
  assert.equal(preClaim.inputs.live.changed, true);
  // before the freeze the recorded manifest is still the one captured at creation
  assert.equal(preClaim.inputs.manifest.find((e) => e.file_id === files.a.file.id).version_id, files.a.version.id);

  await claimWith(call, db, preClaim.activeAction.id);
  const frozen = (await call(`/work/${workId}`)).json;
  const pin = frozen.inputs.manifest.find((e) => e.file_id === files.a.file.id);
  assert.equal(pin.version_id, edited.json.version.id, 'execution start pins the version that exists then');
  assert.equal(pin.content_hash, edited.json.version.content_hash);
  assert.equal(frozen.inputs.captured_at, capturedAt, 'the creation capture time is preserved');
  assert.ok(frozen.inputs.frozen_at);
  assert.equal(frozen.inputs.live.changed, false);
  const ev = frozen.events.filter((e) => e.type === 'work.inputs_frozen').at(-1);
  assert.equal(ev.payload.previous_hash, captured.inputs.manifest_hash);
  assert.notEqual(ev.payload.manifest_hash, captured.inputs.manifest_hash);
});

// ------------------------------------------------ existing session + inputs ---

test('an existing session can reference folders and files; frozen inputs refuse change until a human re-freezes', async () => {
  const { db, call } = await stack();
  const { folder, files, sub } = await seedFolder(call);
  const other = await mkFolder(call, 'Reference');
  const ref = await mkText(call, other.id, 'house-style.md', '# House style\n');

  const created = await call('/work', {
    method: 'POST', body: { message: 'Draft a piece using these materials.', idempotencyKey: 'ws-ref-test' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const workId = created.json.work.id;
  assert.equal((await call(`/work/${workId}`)).json.inputs, null);

  // nothing running yet: attach a folder and a loose file
  const added = await call(`/work/${workId}/inputs`, {
    method: 'POST', body: { folder_ids: [folder.id], file_ids: [ref.file.id] },
  });
  assert.equal(added.status, 200, JSON.stringify(added.json));
  assert.equal(added.json.inputs.folders.length, 1);
  assert.equal(added.json.inputs.frozen_at, null);
  const paths = added.json.inputs.manifest.map((e) => e.path);
  assert.ok(paths.includes('instructions.md'));
  assert.ok(paths.includes('/Reference/house-style.md'), 'loose files are listed by absolute path');
  assert.equal(added.json.inputs.file_ids[0], ref.file.id);
  // the manifest change is also a system note the bridge prompt carries
  const state = (await call(`/work/${workId}`)).json;
  const note = state.messages.filter((m) => m.role === 'system' && m.kind === 'inputs').at(-1);
  assert.ok(note, 'system note recorded');
  assert.match(note.text, /Inputs updated/);
  assert.ok(note.text.includes('instructions.md'));

  // adding a second folder before the freeze accumulates
  const more = await call(`/work/${workId}/inputs`, { method: 'POST', body: { folder_ids: [sub.id] } });
  assert.equal(more.status, 200, JSON.stringify(more.json));
  assert.equal(more.json.inputs.folders.length, 2);

  // duplicate ids are idempotent, an unknown file is 404
  const dup = await call(`/work/${workId}/inputs`, { method: 'POST', body: { folder_ids: [folder.id] } });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.inputs.folders.length, 2);
  const missing = await call(`/work/${workId}/inputs`, { method: 'POST', body: { file_ids: ['file_0000000000000000'] } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, 'file_not_found');
  const none = await call(`/work/${workId}/inputs`, { method: 'POST', body: {} });
  assert.equal(none.status, 400);
  assert.equal(none.json.error, 'inputs_required');

  // execution starts: the action is claimed and the snapshot freezes
  const pre = (await call(`/work/${workId}`)).json;
  const preClaimed = await claimWith(call, db, pre.activeAction.id);
  const preClaimToken = preClaimed.token;
  const frozen = (await call(`/work/${workId}`)).json;
  assert.ok(frozen.inputs.frozen_at);

  // a frozen snapshot refuses new inputs…
  const refused = await call(`/work/${workId}/inputs`, { method: 'POST', body: { folder_ids: [other.id] } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'inputs_frozen');
  assert.equal(refused.json.frozen_at, frozen.inputs.frozen_at);
  assert.deepEqual(manifestOf((await call(`/work/${workId}`)).json), manifestOf(frozen));

  // …and refuses a re-freeze while the claimed action is still running
  const busy = await call(`/work/${workId}/inputs`, { method: 'POST', body: { refreeze: true } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error, 'action_active');

  // once the action is finished a human may re-freeze; it picks up the live folder
  const tok = await mintAgentToken(db, ['*']);
  const fail = await call(`/agent/actions/${pre.activeAction.id}/fail`, {
    method: 'POST', body: { error: 'test finished', retryable: false, token: preClaimToken }, auth: null, headers: tok.headers,
  });
  assert.equal(fail.status, 200, JSON.stringify(fail.json));
  const editRef = await call(`/files/${ref.file.id}/markdown`, {
    method: 'PUT', body: { content: '# House style v2\n', base_version_id: ref.version.id },
  });
  assert.equal(editRef.status, 200);
  const refrozen = await call(`/work/${workId}/inputs`, { method: 'POST', body: { refreeze: true } });
  assert.equal(refrozen.status, 200, JSON.stringify(refrozen.json));
  assert.equal(refrozen.json.inputs.frozen_at, null);
  assert.equal(refrozen.json.inputs.manifest.find((e) => e.file_id === ref.file.id).version_id, editRef.json.version.id);
});

// ------------------------------------------------- multi-reference / artifacts ---

test('one folder may be referenced by several sessions and an artifact, each with its own snapshot', async () => {
  const { db, call } = await stack();
  const { folder, files } = await seedFolder(call);

  // an artifact references files from the same folder
  const art = await call('/objects', {
    method: 'POST', body: { kind: 'orbit.artifact', title: 'Sprint write-up', external_id: 'art_wff_1' },
  });
  assert.equal(art.status, 201, JSON.stringify(art.json));
  await call(`/objects/${art.json.object.id}/revisions`, {
    method: 'POST', body: { content: '# Sprint write-up\n\nDraft.\n', source: 'seed' },
  });
  const attached = await call(`/artifacts/${art.json.object.id}/files`, {
    method: 'POST', body: { file_ids: [files.a.file.id] },
  });
  assert.equal(attached.status, 201, JSON.stringify(attached.json));

  // two sessions start from the same folder
  const first = (await startFromFolder(call, folder.id)).json.work.id;
  const second = (await startFromFolder(call, folder.id, { message: 'Second pass on the same folder.' })).json.work.id;
  assert.notEqual(first, second);
  const s1 = (await call(`/work/${first}`)).json;
  const s2 = (await call(`/work/${second}`)).json;
  assert.equal(s1.inputs.manifest_hash, s2.inputs.manifest_hash);

  // session 1 starts executing and freezes at version 1
  await claimWith(call, db, s1.activeAction.id);
  const s1Frozen = (await call(`/work/${first}`)).json;
  const v1 = s1Frozen.inputs.manifest.find((e) => e.file_id === files.a.file.id).version_id;

  // the folder changes, then session 2 starts executing: it freezes at version 2
  const edited = await call(`/files/${files.a.file.id}/markdown`, {
    method: 'PUT', body: { content: '# Timely Rain v2\n', base_version_id: files.a.version.id },
  });
  assert.equal(edited.status, 200);
  await claimWith(call, db, s2.activeAction.id);
  const s2Frozen = (await call(`/work/${second}`)).json;
  const v2 = s2Frozen.inputs.manifest.find((e) => e.file_id === files.a.file.id).version_id;
  assert.equal(v1, files.a.version.id);
  assert.equal(v2, edited.json.version.id);
  assert.notEqual(s1Frozen.inputs.manifest_hash, s2Frozen.inputs.manifest_hash);

  // session 1's snapshot never moved; both versions remain readable
  const s1Again = (await call(`/work/${first}`)).json;
  assert.equal(s1Again.inputs.manifest.find((e) => e.file_id === files.a.file.id).version_id, v1);
  assert.equal((await call(`/files/${files.a.file.id}/content?version=${v1}`)).status, 200);
  assert.equal((await call(`/files/${files.a.file.id}/content?version=${v2}`)).status, 200);

  // the artifact link is a separate relationship, untouched by the sessions
  const artFiles = (await call(`/artifacts/${art.json.object.id}/files`)).json;
  assert.equal(artFiles.attachments.length, 1);
  assert.equal(artFiles.attachments[0].file_id, files.a.file.id);
});

// ------------------------------------------------- effects do not trigger work ---

test('creating or uploading a file never initiates agent execution', async () => {
  const { db, call } = await stack();
  const { folder } = await seedFolder(call);
  const workId = (await startFromFolder(call, folder.id)).json.work.id;
  const pre = (await call(`/work/${workId}`)).json;
  const claimed = await claimWith(call, db, pre.activeAction.id);
  // finish the claimed turn so nothing is in flight
  const tok = await mintAgentToken(db, ['*']);
  const fail = await call(`/agent/actions/${pre.activeAction.id}/fail`, {
    method: 'POST', body: { error: 'done', retryable: false, token: claimed.token }, auth: null, headers: tok.headers,
  });
  assert.equal(fail.status, 200, JSON.stringify(fail.json));
  const settled = (await call(`/work/${workId}`)).json;
  assert.equal(settled.activeAction, null);
  const actionsBefore = count(db, 'obj_agent_actions');
  const actionsAfterSettle = count(db, 'obj_agent_actions');
  assert.equal(actionsBefore, actionsAfterSettle);

  // create markdown, upload a binary, edit an existing file, restore a deleted one
  await mkText(call, folder.id, 'new-note.md', '# New note\n');
  await mkBinary(call, folder.id, 'upload.png', PNG, 'image/png');
  const list = (await call(`/folders/${folder.id}`)).json;
  const target = list.files.find((f) => f.filename === 'notes.txt');
  const edited = await call(`/files/${target.id}/markdown`, {
    method: 'PUT', body: { content: 'Edited after the session started.\n', base_version_id: target.current_version_id },
  });
  assert.equal(edited.status, 200);

  assert.equal(count(db, 'obj_agent_actions'), actionsBefore, 'no action was created by file activity');
  const after = (await call(`/work/${workId}`)).json;
  assert.equal(after.activeAction, null);
  assert.equal(after.work.state, settled.work.state, 'session state is unchanged');
  assert.equal(after.events.filter((e) => e.type === 'work.action').length,
    settled.events.filter((e) => e.type === 'work.action').length);
  // the snapshot is still the frozen one
  assert.deepEqual(manifestOf(after), manifestOf(settled));
});

// ------------------------------------------------------------------ outputs ---

test('produced files are recorded as outputs (separate from the input manifest)', async () => {
  const { db, call } = await stack();
  const { folder, files } = await seedFolder(call);
  const workId = (await startFromFolder(call, folder.id)).json.work.id;
  const pre = (await call(`/work/${workId}`)).json;
  const tok = await mintAgentToken(db, ['*']);
  const claimed = await claimWith(call, db, pre.activeAction.id);
  const frozen = (await call(`/work/${workId}`)).json;
  const snapshot = manifestOf(frozen);

  // the agent writes a report back into the folder and returns its id + the raw result
  const report = await mkText(call, folder.id, 'report.md', '# Report\n\nDone.\n');
  const result = await call(`/work/${workId}/agent-result`, {
    method: 'POST', auth: null, headers: tok.headers,
    body: {
      actionId: pre.activeAction.id, token: claimed.token,
      reply: 'Wrote the report back into the folder.',
      result: { summary: 'Report written', links: [], verified: ['report.md'] },
      outputs: { file_ids: [report.file.id, 'file_0000000000000000'] },
      state: 'awaiting_feedback',
    },
  });
  assert.equal(result.status, 200, JSON.stringify(result.json));

  const after = (await call(`/work/${workId}`)).json;
  assert.equal(after.outputs.length, 1, 'unknown ids are ignored, known ones recorded once');
  const out = after.outputs[0];
  assert.equal(out.file_id, report.file.id);
  assert.equal(out.path, '/Sprints/Timely Rain/report.md');
  assert.equal(out.version_id, report.file.current_version_id);
  assert.equal(out.action_id, pre.activeAction.id);
  // outputs are not inputs: the recorded manifest is unchanged
  assert.deepEqual(manifestOf(after), snapshot);
  assert.ok(!manifestOf(after).some((e) => e.file_id === report.file.id));
  // a `produced` relationship links the session to the file
  const rels = (await call(`/objects/${after.work.objectId}/relations`)).json.relations;
  assert.ok(rels.some((r) => r.relation === 'produced' && r.to_object_id === report.file.id));
  // and the produced file is distinct from the inputs (the live folder gained one file)
  assert.equal(after.inputs.live.files, snapshot.length + 1);
  assert.ok(files.img.file.id);
});

test('GC keeps a file whose version is pinned by a Work manifest, even after delete + tombstone window', async () => {
  const { db, env, call } = await stack();
  const { folder, files } = await seedFolder(call);
  const workId = (await startFromFolder(call, folder.id)).json.work.id;
  const pre = (await call(`/work/${workId}`)).json;
  await claimWith(call, db, pre.activeAction.id);

  // The pinned image is protected while the session is live: retention_class='pinned'.
  const pinned = await call(`/files/${files.img.file.id}`);
  assert.equal(pinned.json.file.retention_class, 'pinned');
  assert.equal(pinned.json.file.expires_at, null);

  // The live folder drops the image and the tombstone ages past the tombstone window.
  assert.equal((await call(`/files/${files.img.file.id}`, { method: 'DELETE' })).status, 200);
  const old = new Date(Date.now() - 40 * 60 * 60 * 1000).toISOString();
  db.raw.prepare('UPDATE obj_objects SET deleted_at = ? WHERE id = ?').run(old, files.img.file.id);
  assert.equal(count(db, 'obj_file_blobs'), 1, 'the pinned input blob is not freed by the delete');

  const now = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const dry = await runFilesGc(db, env, { now, dryRun: true });
  assert.equal(dry.tombstones_deleted, 0, 'a Work-manifest pinned tombstone is held back');
  assert.equal(dry.blobs_deleted, 0);

  const real = await runFilesGc(db, env, { now });
  assert.equal(real.tombstones_deleted, 0);
  const still = db.raw.prepare('SELECT id FROM obj_objects WHERE id = ?').get(files.img.file.id);
  assert.ok(still, 'the file row survives GC');
  assert.equal(count(db, 'obj_file_blobs'), 1, 'the pinned blob survives GC');
  const content = await call(`/files/${files.img.file.id}/content?version=${files.img.version.id}`);
  assert.equal(content.status, 200);
});
