// Artifact ↔ Files integration (card 07): automatic artifact folders, shared
// file identity, relationship roles, general file types, feedback file ids and
// the agent payload.
//
//   node --test tests/objects/artifact-files.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, mintAgentToken } from './files-harness.mjs';
import { createObject, createRevision, addAsset, artifactState, submitFeedback } from '../../worker/objects/service.ts';

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
]);
/** A distinct-but-valid PNG body (different trailing byte → different sha256). */
const pngVariant = (n) => new Uint8Array([...PNG_BYTES, n]);

async function newArtifact(db, title = 'The Backup Way Into My Agent Machine') {
  const obj = await createObject(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, {
    kind: 'orbit.artifact', title, externalId: `art_${Math.random().toString(16).slice(2, 10)}`,
  });
  await createRevision(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, obj.id, {
    content: '# Draft\n\nBody paragraph.\n', source: 'seed',
  });
  return obj;
}

const count = (db, table) => db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

test('no empty folders: an artifact has no folder until its first attachment', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db);
  const listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.status, 200);
  assert.equal(listed.json.folder, null);
  assert.equal(json_folders(db).length, 0);
  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.files_folder_id, null);
  assert.deepEqual(state.files, []);
});

function json_folders(db) {
  return db.raw.prepare("SELECT id FROM obj_objects WHERE kind = 'orbit.folder'").all();
}

test('first attachment creates Artifacts/<title> lazily and links by id, not title', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db);
  const sprint = await mkFolder(call, 'Sprints');
  const img = await mkBinary(call, sprint.id, 'IMG_8492.png', PNG_BYTES, 'image/png');

  const res = await call(`/artifacts/${art.id}/files`, {
    method: 'POST', body: { file_ids: [img.file.id] },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.created, 1);
  const att = res.json.attachments[0];
  assert.equal(att.file_id, img.file.id);
  assert.equal(att.role, 'include', 'an image defaults to include');
  assert.equal(att.include_flag, 1);
  assert.equal(att.url, `/api/v1/files/${img.file.id}/content`);

  // Folder lives under a single `Artifacts` root and carries artifact_id.
  const folder = await call(`/folders/${res.json.folder_id}`);
  assert.equal(folder.status, 200);
  assert.equal(folder.json.folder.name, 'The Backup Way Into My Agent Machine');
  assert.equal(folder.json.folder.artifact_id, art.id);
  assert.equal(folder.json.folder.path, '/Artifacts/The Backup Way Into My Agent Machine');
  const roots = await call('/files?folder_id=root');
  const artifactsRoot = roots.json.folders.find((f) => f.name === 'Artifacts');
  assert.ok(artifactsRoot, 'the Artifacts root is visible in Files');

  // Rename the artifact: the association (artifact_id) and folder id do not move.
  const user = { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] };
  await db.raw.prepare("UPDATE obj_objects SET title = ? WHERE id = ?").run('A Totally New Title', art.id);
  let listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.folder.id, res.json.folder_id);
  assert.equal(listed.json.folder.name, 'The Backup Way Into My Agent Machine', 'folder title is independent');
  const state = await artifactState(db, user, art.id);
  assert.equal(state.files_folder_id, res.json.folder_id);

  // A second attachment reuses the same folder (no second folder).
  const img2 = await mkBinary(call, sprint.id, 'IMG_8491.png', pngVariant(9), 'image/png');
  const res2 = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img2.file.id] } });
  assert.equal(res2.status, 201);
  assert.equal(res2.json.folder_id, res.json.folder_id);
  listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments.length, 2);
});

test('the artifact folder is the same folder the Files listing shows, with the files in it', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db, 'Shared context');
  const folder = await call(`/artifacts/${art.id}/folder`, { method: 'POST', body: {} });
  assert.equal(folder.status, 200);
  assert.equal(folder.json.created, true);
  const img = await mkBinary(call, folder.json.folder.id, 'diagram.png', PNG_BYTES, 'image/png');
  const attached = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  assert.equal(attached.status, 201);
  const listed = await call(`/files?folder_id=${folder.json.folder.id}`);
  assert.deepEqual(listed.json.files.map((f) => f.filename), ['diagram.png']);
  // Ensure folder is idempotent.
  const again = await call(`/artifacts/${art.id}/folder`, { method: 'POST', body: {} });
  assert.equal(again.json.created, false);
  assert.equal(again.json.folder.id, folder.json.folder.id);
});

test('shared identity: reusing a file in a second artifact adds a link and zero bytes', async () => {
  const { db, call } = await stack();
  const a = await newArtifact(db, 'First article');
  const b = await newArtifact(db, 'Second article');
  const ref = await mkFolder(call, 'Reference');
  const img = await mkBinary(call, ref.id, 'shared-cover.png', PNG_BYTES, 'image/png');
  const fileRows = () => db.raw.prepare("SELECT COUNT(*) AS c FROM obj_objects WHERE kind = 'orbit.file'").get().c;
  const filesBefore = fileRows();
  const blobsBefore = count(db, 'obj_file_blobs');
  const versionsBefore = count(db, 'obj_file_versions');

  const objsBefore = count(db, 'obj_objects');
  const first = await call(`/artifacts/${a.id}/files`, { method: 'POST', body: { file_ids: [img.file.id], role: 'include' } });
  assert.equal(first.status, 201);
  assert.equal(count(db, 'obj_objects'), objsBefore + 2, 'Artifacts root + the first artifact folder');
  const second = await call(`/artifacts/${b.id}/files`, { method: 'POST', body: { file_ids: [img.file.id], role: 'reference' } });
  assert.equal(second.status, 201);
  assert.equal(second.json.created, 1);
  assert.equal(count(db, 'obj_objects'), objsBefore + 3, 'only the second artifact folder was created');
  assert.equal(fileRows(), filesBefore, 'no new file row');
  assert.equal(count(db, 'obj_file_blobs'), blobsBefore, 'no new blob');
  assert.equal(count(db, 'obj_file_versions'), versionsBefore, 'no new version');
  assert.equal(count(db, 'obj_artifact_files'), 2);

  // Roles are relationship properties, not file properties.
  const stateA = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, a.id);
  const stateB = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, b.id);
  assert.equal(stateA.files.find((f) => f.file_id === img.file.id).role, 'include');
  assert.equal(stateB.files.find((f) => f.file_id === img.file.id).role, 'reference');
  assert.equal(stateA.files[0].file_id, stateB.files[0].file_id);

  // Idempotent attach: the same file again returns the existing link.
  const again = await call(`/artifacts/${b.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  assert.equal(again.status, 201);
  assert.equal(again.json.created, 0);
  assert.equal(count(db, 'obj_artifact_files'), 2);
});

test('removing a relation never deletes the file or breaks the other artifact', async () => {
  const { db, call } = await stack();
  const a = await newArtifact(db, 'Article A');
  const b = await newArtifact(db, 'Article B');
  const ref = await mkFolder(call, 'Reference');
  const img = await mkBinary(call, ref.id, 'shared.png', PNG_BYTES, 'image/png');
  await call(`/artifacts/${a.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });
  await call(`/artifacts/${b.id}/files`, { method: 'POST', body: { file_ids: [img.file.id], role: 'reference' } });

  const detach = await call(`/artifacts/${a.id}/files/${img.file.id}`, { method: 'DELETE' });
  assert.equal(detach.status, 200);
  const file = await call(`/files/${img.file.id}`);
  assert.equal(file.status, 200, 'the file still exists');
  const content = await call(`/files/${img.file.id}/content`);
  assert.deepEqual(Array.from(content.buffer), Array.from(PNG_BYTES), 'bytes intact');
  const stateB = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, b.id);
  assert.equal(stateB.files.length, 1);
  assert.equal(stateB.files[0].file_id, img.file.id);
  const stateA = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, a.id);
  assert.equal(stateA.files.length, 0);
});

test('general file types: PDF, markdown, CSV and docx attach as reference material with bytes preserved', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db, 'Research heavy article');
  const folder = (await call(`/artifacts/${art.id}/folder`, { method: 'POST', body: {} })).json.folder;
  const pdfBytes = new TextEncoder().encode('%PDF-1.4\n% orbit test report\n%%EOF\n');
  const docxBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0x64, 0x6f, 0x63]);
  const pdf = await mkBinary(call, folder.id, 'engineering-report.pdf', pdfBytes, 'application/pdf');
  const docx = await mkBinary(call, folder.id, 'notes.docx', docxBytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const csv = await mkBinary(call, folder.id, 'metrics.csv', new TextEncoder().encode('metric,value\nlatency,42\n'), 'text/csv');
  const md = await mkText(call, folder.id, 'research-notes.md', '# Notes\n\n- Point one\n');

  const ids = [pdf.file.id, docx.file.id, csv.file.id, md.file.id];
  const res = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: ids } });
  assert.equal(res.status, 201);
  for (const a of res.json.attachments) {
    assert.equal(a.role, 'reference', `${a.filename} defaults to reference`);
    assert.equal(a.include_flag, 0);
  }
  assert.deepEqual(
    res.json.attachments.map((a) => a.file_kind).sort(),
    ['document', 'markdown', 'pdf', 'text'].sort(),
  );

  // Nothing was auto-embedded into the artifact's image list.
  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.images.length, 0);
  assert.equal(state.files.length, 4);

  // Bytes preserved and retrievable: PDF inline, docx as attachment.
  const pdfGot = await call(`/files/${pdf.file.id}/content`);
  assert.deepEqual(Array.from(pdfGot.buffer), Array.from(pdfBytes));
  assert.equal(pdfGot.headers.get('content-type'), 'application/pdf');
  assert.match(pdfGot.headers.get('content-disposition'), /^inline;/);
  const docxGot = await call(`/files/${docx.file.id}/content`);
  assert.deepEqual(Array.from(docxGot.buffer), Array.from(docxBytes));
  assert.match(docxGot.headers.get('content-disposition'), /^attachment;/);
  const pdfDownload = await call(`/files/${pdf.file.id}/content?download=1`);
  assert.match(pdfDownload.headers.get('content-disposition'), /^attachment;/);
  // The markdown is editable as text and its content is the original.
  const mdGot = await call(`/files/${md.file.id}/content`);
  assert.match(mdGot.text, /^# Notes/);
});

test('roles: include/cover are image-only; cover keeps one active masthead', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db, 'Roles');
  const folder = (await call(`/artifacts/${art.id}/folder`, { method: 'POST', body: {} })).json.folder;
  const pdf = await mkBinary(call, folder.id, 'report.pdf', new TextEncoder().encode('%PDF-1.4\n'), 'application/pdf');
  const img1 = await mkBinary(call, folder.id, 'one.png', PNG_BYTES, 'image/png');
  const img2 = await mkBinary(call, folder.id, 'two.png', pngVariant(7), 'image/png');
  const img3 = await mkBinary(call, folder.id, 'three.png', pngVariant(3), 'image/png');

  const refusedInclude = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [pdf.file.id], role: 'include' } });
  assert.equal(refusedInclude.status, 422);
  assert.equal(refusedInclude.json.error, 'role_not_allowed');
  const refusedCover = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [pdf.file.id], role: 'cover' } });
  assert.equal(refusedCover.status, 422);

  const c1 = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img1.file.id], role: 'cover' } });
  assert.equal(c1.json.attachments[0].state, 'active');
  const c2 = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img2.file.id], role: 'cover' } });
  assert.equal(c2.json.attachments[0].state, 'candidate', 'second cover is a candidate');

  const promote = await call(`/artifacts/${art.id}/files/${img2.file.id}`, { method: 'PATCH', body: { state: 'active' } });
  assert.equal(promote.status, 200);
  assert.equal(promote.json.attachment.state, 'active');
  const listed = await call(`/artifacts/${art.id}/files`);
  const states = Object.fromEntries(listed.json.cover_candidates.map((c) => [c.filename, c.state]));
  assert.equal(states['one.png'], 'historical');
  assert.equal(states['two.png'], 'active');
  assert.equal(listed.json.masthead.filename, 'two.png');
  // Covers are not in the unified `files` list, like `images` before them.
  assert.ok(listed.json.files.every((f) => f.role !== 'cover'));

  // include toggle on an image flips role <-> reference.
  const added = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img3.file.id] } });
  assert.equal(added.status, 201);
  assert.equal(added.json.attachments[0].role, 'include');
  const off = await call(`/artifacts/${art.id}/files/${img3.file.id}`, { method: 'PATCH', body: { include: false } });
  assert.equal(off.json.attachment.role, 'reference');
  assert.equal(off.json.attachment.include_flag, 0);
  const on = await call(`/artifacts/${art.id}/files/${img3.file.id}`, { method: 'PATCH', body: { include: true } });
  assert.equal(on.json.attachment.role, 'include');
  assert.equal(on.json.attachment.include_flag, 1);
  const pdfRef = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [pdf.file.id] } });
  assert.equal(pdfRef.json.attachments[0].role, 'reference');
  const pdfInclude = await call(`/artifacts/${art.id}/files/${pdf.file.id}`, { method: 'PATCH', body: { include: true } });
  assert.equal(pdfInclude.status, 422, 'a non-image cannot be included');
});

test('safe deletion: an agent cannot orphan an attachment; a human delete is soft and visible', async () => {
  const { db, call, user, agent } = await stack();
  const art = await newArtifact(db, 'Deletion semantics');
  const ref = await mkFolder(call, 'Reference');
  const img = await mkBinary(call, ref.id, 'keep.png', PNG_BYTES, 'image/png');
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [img.file.id] } });

  const agentCall = await call(`/files/${img.file.id}`, { method: 'DELETE', auth: agent(['files:write', 'files:read']) });
  assert.equal(agentCall.status, 409);
  assert.equal(agentCall.json.error, 'file_in_use');
  assert.deepEqual(agentCall.json.artifacts, [art.id]);

  const human = await call(`/files/${img.file.id}`, { method: 'DELETE', auth: user });
  assert.equal(human.status, 200);
  const listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments.length, 1);
  assert.equal(listed.json.attachments[0].file_deleted, true);
  assert.equal(listed.json.attachments[0].filename, 'keep.png');
});

test('feedback with fileIds carries attachment file ids into the action payload for the agent', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db, 'Attachments in chat');
  const folder = (await call(`/artifacts/${art.id}/folder`, { method: 'POST', body: {} })).json.folder;
  const pdfBytes = new TextEncoder().encode('%PDF-1.4\nmixed\n%%EOF\n');
  const pdf = await mkBinary(call, folder.id, 'report.pdf', pdfBytes, 'application/pdf');
  const md = await mkText(call, folder.id, 'notes.md', '# Notes\n\nUse the report.\n');
  await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: [pdf.file.id, md.file.id] } });

  const stateBefore = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  const res = await call(`/artifacts/${art.id}/feedback`, {
    method: 'POST',
    body: {
      text: 'Revise the article using the attached report and notes.',
      kind: 'feedback', baseRevisionId: stateBefore.currentRevisionId,
      idempotencyKey: 'files-fb-1', fileIds: [pdf.file.id, md.file.id],
    },
  });
  assert.equal(res.status, 200);
  const requestId = res.json.requestId;

  // Artifact state: attachments attributed to the message that carried them.
  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.files.filter((f) => f.request_id === requestId).length, 2);
  const message = state.events.find((e) => e.request_id === requestId);
  assert.equal(message.attachments.length, 2);

  // The agent's queue carries real file identities, not just filenames.
  const token = await mintAgentToken(db, ['files:read', 'files:write']);
  const queue = await call('/agent/actions?limit=5', { headers: token.headers });
  assert.equal(queue.status, 200);
  const job = queue.json.requests.find((r) => r.id === requestId);
  assert.ok(job, 'the feedback request is queued');
  assert.equal(job.files.length, 2);
  const pdfEntry = job.files.find((f) => f.filename === 'report.pdf');
  assert.equal(pdfEntry.file_id, pdf.file.id);
  assert.equal(pdfEntry.mime, 'application/pdf');
  assert.equal(pdfEntry.file_kind, 'pdf');
  assert.equal(pdfEntry.url, `/api/v1/files/${pdf.file.id}/content`);
  const stored = db.raw.prepare('SELECT input_json FROM obj_agent_actions WHERE id = ?').get(requestId);
  const storedInput = JSON.parse(stored.input_json);
  assert.equal(storedInput.file_ids.length, 2, 'the stored request also names the attachments');

  // The agent can actually retrieve the bytes for each type.
  const agentRead = await call(`/files/${pdf.file.id}/content`, { headers: token.headers });
  assert.deepEqual(Array.from(agentRead.buffer), Array.from(pdfBytes));
  const agentMd = await call(`/files/${md.file.id}/content`, { headers: token.headers });
  assert.match(agentMd.text, /Use the report/);
});

test('an existing Orbit file referencing feedback is attached idempotently (no pre-Attach step needed)', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db, 'Direct reference');
  const ref = await mkFolder(call, 'Reference');
  const md = await mkText(call, ref.id, 'notes.md', '# Notes\n\nBody.\n');
  const state0 = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  const res = await call(`/artifacts/${art.id}/feedback`, {
    method: 'POST',
    body: { text: 'Use these notes.', kind: 'feedback', baseRevisionId: state0.currentRevisionId, idempotencyKey: 'direct-1', fileIds: [md.file.id] },
  });
  assert.equal(res.status, 200);
  const listed = await call(`/artifacts/${art.id}/files`);
  assert.equal(listed.json.attachments.length, 1);
  assert.equal(listed.json.attachments[0].file_id, md.file.id);
  assert.equal(listed.json.attachments[0].role, 'reference');
  assert.ok(listed.json.folder, 'the artifact folder was created by the attach');
});

test('legacy upload route creates a file in the artifact folder instead of a new asset row', async () => {
  const { db, call } = await stack();
  const art = await newArtifact(db, 'Legacy upload');
  const b64 = Buffer.from(PNG_BYTES).toString('base64');
  const up = await call(`/artifacts/${art.id}/images`, {
    method: 'POST', body: { filename: 'upload.png', mime: 'image/png', dataBase64: b64 },
  });
  assert.equal(up.status, 200);
  assert.equal(up.json.ok, true);
  assert.match(up.json.file_id, /^file_/);
  assert.equal(count(db, 'obj_assets'), 0, 'no new legacy asset row');
  assert.equal(count(db, 'obj_artifact_files'), 1);

  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.files_folder_id !== null, true);
  assert.equal(state.images.length, 1);
  assert.equal(state.images[0].file_id, up.json.file_id);
  assert.equal(state.images[0].url, `/api/v1/files/${up.json.file_id}/content`);
  const bytes = await call(`/files/${up.json.file_id}/content`);
  assert.deepEqual(Array.from(bytes.buffer), Array.from(PNG_BYTES));

  // Masthead upload becomes the active cover.
  const mh = await call(`/artifacts/${art.id}/images`, {
    method: 'POST', body: { filename: 'hero.png', mime: 'image/png', dataBase64: b64, role: 'masthead' },
  });
  assert.equal(mh.status, 200);
  assert.equal(mh.json.role, 'cover');
  assert.equal(mh.json.state, 'active');
  const state2 = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state2.masthead.filename, 'hero.png');
  assert.equal(state2.masthead.url, `/api/v1/files/${mh.json.file_id}/content`);
});

test('scopes: inbox-only agents get neither read nor write on artifact files', async () => {
  const { db, call, agent } = await stack();
  const art = await newArtifact(db, 'Scoped');
  const inboxAgent = agent(['agent', 'inbox']);
  const read = await call(`/artifacts/${art.id}/files`, { auth: inboxAgent });
  assert.equal(read.status, 403);
  const write = await call(`/artifacts/${art.id}/files`, { method: 'POST', body: { file_ids: ['file_x'] }, auth: inboxAgent });
  assert.equal(write.status, 403);
  // artifacts:write + objects:read grandfathers an existing runner key.
  const runner = agent(['agent', 'artifacts:write', 'objects:read']);
  const listOk = await call(`/artifacts/${art.id}/files`, { auth: runner });
  assert.equal(listOk.status, 200);
});

test('unknown artifact and unknown file ids are 404s, not silent successes', async () => {
  const { call } = await stack();
  const noArt = await call('/artifacts/art_missing/files');
  assert.equal(noArt.status, 404);
  assert.equal(noArt.json.error, 'unknown_article');
  const attachUnknown = await call('/artifacts/art_missing/files', { method: 'POST', body: { file_ids: ['file_nope'] } });
  assert.equal(attachUnknown.status, 404);
});
