// End-to-end integration test for PROMPT §3 — an agent completes a task,
// generates a PDF report locally, uploads it into an Orbit folder, notifies
// Inbox with an internal file reference, and the workspace user opens/downloads
// it from the notification. Cross-workspace access fails.
//
// This is the actual workflow the feature exists for, exercised through the
// real /api/v1 handler over the node:sqlite D1 shim + in-memory blob store (the
// same stack as tests/objects/files-*.test.mjs and scripts/files-stack.mjs):
//
//   1. complete a task        POST /work → claim /agent/actions/:id → complete
//   2. generate the document  a small real PDF fixture written to a local file
//   3. upload into a folder   POST /files (multipart, linked to the Work)
//   4. notify through Inbox   POST /inbox with refs [{kind:'file', id, label}]
//   5. open as the user       GET /inbox, GET /files/:id, GET /files/:id/content
//                             (inline preview) and ?download=1 (attachment)
//   6. other workspace        every read fails (404) and a foreign ref is 422
//
//   node --test tests/objects/inbox-to-file-e2e.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stack, uploadForm, mkFolder, mkText, mintAgentToken, attestRow } from './files-harness.mjs';

/** A minimal, valid single-page PDF (an xref table included) for the report. */
function makePdf(title) {
  const text = String(title || 'Great Sage').replace(/[()\\]/g, '');
  const objects = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length 74>>stream\nBT /F1 18 Tf 72 700 Td (${text}) Tj ET\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (const obj of objects) {
    offsets.push(out.length);
    out += obj + '\n';
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const RUNNER_SCOPES = [
  'agent:run', 'objects:read', 'objects:write', 'inbox:write',
  'artifacts:write', 'work:write', 'files:read', 'files:write',
];

/** Start a Work session, claim its queued action as the agent, and complete it. */
async function completeTask(s, folderId, title) {
  const started = await s.call('/work', {
    method: 'POST',
    body: {
      message: `Produce the ${title} report and upload it to the folder.`,
      title,
      mode: 'execute',
      genesis: { type: 'folder', ref: folderId, title: 'Great Sage' },
      idempotencyKey: `e2e:${Math.random().toString(16).slice(2)}`,
    },
  });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const workId = started.json.work.id;

  const state = await s.call(`/work/${workId}`);
  assert.equal(state.status, 200, JSON.stringify(state.json));
  const actionId = state.json.activeAction?.id;
  assert.ok(actionId, 'starting Work queues an agent action');

  const agent = await mintAgentToken(s.db, RUNNER_SCOPES);
  const claim = await s.call(`/agent/actions/${actionId}/claim`, {
    method: 'POST', auth: null, headers: agent.headers, body: { worker: 'e2e-bridge' },
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  const done = await s.call(`/agent/actions/${actionId}/complete`, {
    method: 'POST', auth: null, headers: agent.headers,
    body: { reply: `${title} complete — report uploaded.`, token: claim.json.token },
  });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  return { workId, actionId, agent };
}

test('PROMPT §3 workflow: complete task → local PDF → upload → Inbox link → open/download → cross-workspace denied', async () => {
  const s = await stack();
  const otherAuth = { kind: 'user', id: 'other', workspaceId: 'ws_other', scopes: ['*'] };
  const otherCall = (p, o = {}) => s.call(p, { ...o, auth: otherAuth });
  const local = mkdtempSync(join(tmpdir(), 'orbit-e2e-pdf-'));

  try {
    // 0. The sprint folder exists in the workspace.
    const sprints = await mkFolder(s.call, 'Sprints');
    const folder = await mkFolder(s.call, 'Great Sage', sprints.id);

    // 1. Complete a task (the agent finishes a Work session; the session then
    //    waits for the person to review the delivered work).
    const task = await completeTask(s, folder.id, 'Great Sage');
    const work = await s.call(`/work/${task.workId}`);
    assert.equal(work.status, 200);
    assert.equal(work.json.work.state, 'awaiting_feedback', JSON.stringify(work.json.work.state));

    // 2. Generate a document locally (a real PDF written to the agent's disk).
    const localPath = join(local, 'great-sage-report.pdf');
    const bytes = makePdf('Great Sage sprint report');
    writeFileSync(localPath, bytes);
    const localBytes = new Uint8Array(readFileSync(localPath));
    assert.ok(localBytes.length > 100);

    // 3. Upload it into the Orbit folder through the API, linked to the Work.
    const form = uploadForm({
      folderId: folder.id, filename: 'great-sage-report.pdf', bytes: localBytes, mime: 'application/pdf',
    });
    form.set('work_session_id', task.workId);
    const uploaded = await s.call('/files', { method: 'POST', body: form });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.json));
    const file = uploaded.json.file;
    assert.equal(file.filename, 'great-sage-report.pdf');
    assert.equal(file.mime, 'application/pdf');
    assert.equal(file.file_kind, 'pdf');
    assert.equal(file.size, localBytes.length);
    assert.equal(uploaded.json.work_session_id, task.workId, 'the upload is recorded as the Work output');

    // 4. Create the Inbox notification referencing the file — structured ref,
    //    never an HTML body or a built URL.
    const notified = await s.call('/inbox', {
      method: 'POST',
      body: {
        type: 'message',
        title: 'Great Sage sprint completed',
        body: 'All planned changes were deployed successfully. The final implementation report is ready for review.',
        refs: [{ kind: 'file', id: file.id, label: 'View sprint report' }],
      },
    });
    assert.equal(notified.status, 201, JSON.stringify(notified.json));
    const item = notified.json.item;
    assert.equal(item.refs.length, 1);
    const ref = item.refs[0];
    assert.deepEqual(
      { kind: ref.kind, id: ref.id, label: ref.label, state: ref.state, available: ref.available },
      { kind: 'file', id: file.id, label: 'View sprint report', state: 'ok', available: true },
    );
    assert.equal(ref.filename, 'great-sage-report.pdf');
    assert.equal(ref.mime, 'application/pdf');
    assert.equal(ref.file_kind, 'pdf');
    assert.equal(ref.content_available, true);
    assert.equal(ref.route, `/files/${file.id}/view?from=inbox:${item.object_id}`);
    // Stored form stays kind + id + label: no URL, no R2 key.
    const storedRow = s.db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(item.object_id);
    const storedRefs = JSON.parse(storedRow.data_json).refs;
    assert.deepEqual(storedRefs, [{ kind: 'file', id: file.id, label: 'View sprint report' }]);
    assert.ok(!JSON.stringify(storedRefs).includes('/files/'));
    assert.ok(!JSON.stringify(storedRefs).includes('http'));

    // 5. The workspace user opens it from the notification.
    const inbox = await s.call('/inbox?scope=active');
    assert.equal(inbox.status, 200);
    const listed = inbox.json.items.find((i) => i.id === item.id || i.orbit_id === item.orbit_id);
    assert.ok(listed, 'the notification is in the active Inbox');
    assert.equal(listed.refs[0].route, ref.route);

    const opened = await s.call(`/inbox/${item.id}`);
    assert.equal(opened.status, 200);
    assert.equal(opened.json.item.refs[0].state, 'ok');

    const meta = await s.call(`/files/${file.id}`);
    assert.equal(meta.status, 200, JSON.stringify(meta.json));
    assert.equal(meta.json.file.filename, 'great-sage-report.pdf');
    assert.equal(meta.json.file.file_kind, 'pdf');
    assert.equal(meta.json.file.size, localBytes.length);

    // Inline preview — the viewer's iframe target.
    const preview = await s.call(`/files/${file.id}/content`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'application/pdf');
    assert.match(preview.headers.get('content-disposition'), /^inline;/);
    assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual([...preview.buffer], [...localBytes], 'the preview is byte-identical to the local PDF');

    // Download — the viewer's download action.
    const download = await s.call(`/files/${file.id}/content?download=1`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    assert.match(download.headers.get('content-disposition'), /great-sage-report\.pdf/);
    assert.deepEqual([...download.buffer], [...localBytes]);

    // The Work session lists the uploaded report as its output.
    const outputs = (await s.call(`/work/${task.workId}`)).json.outputs || [];
    assert.ok(outputs.some((o) => o.file_id === file.id), 'the report is the Work session output');

    // 6. Cross-workspace access fails at every layer.
    assert.equal((await otherCall(`/inbox/${item.id}`)).status, 404, 'foreign workspace cannot read the notification');
    assert.equal((await otherCall(`/files/${file.id}`)).status, 404, 'foreign workspace cannot read the file metadata');
    const otherContent = await otherCall(`/files/${file.id}/content`);
    assert.equal(otherContent.status, 404, 'foreign workspace cannot read the bytes');
    const otherDownload = await otherCall(`/files/${file.id}/content?download=1`);
    assert.equal(otherDownload.status, 404, 'foreign workspace cannot download the bytes');
    const otherList = await otherCall('/inbox?scope=active');
    assert.equal(otherList.json.items.length, 0, 'the notification does not appear in another workspace');
    // And an inbox item in the other workspace cannot reference the file.
    const foreignRef = await otherCall('/inbox', {
      method: 'POST',
      body: {
        type: 'message', title: 'Leak?', body: 'x',
        refs: [{ kind: 'file', id: file.id, label: 'Nope' }],
      },
    });
    assert.equal(foreignRef.status, 422);
    assert.deepEqual(foreignRef.json, { error: 'invalid_ref', index: 0 });
  } finally {
    rmSync(local, { recursive: true, force: true });
  }
});

test('PROMPT §3 workflow stays graceful when the linked file is deleted or expires', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Sprints');
  const pdfBytes = makePdf('Retention report');
  const upload = async (name) => {
    const res = await s.call('/files', {
      method: 'POST',
      body: uploadForm({ folderId: folder.id, filename: name, bytes: new Uint8Array(pdfBytes), mime: 'application/pdf' }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.file;
  };
  const notify = async (fileId, title) => {
    const res = await s.call('/inbox', {
      method: 'POST',
      body: { type: 'message', title, body: 'Report ready.', refs: [{ kind: 'file', id: fileId, label: 'View report' }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.item;
  };

  // Deleted after the notification was sent: the ref shows a deleted state and
  // no route; the content read is a clean 404 (no bytes, no crash).
  const deletedFile = await upload('deleted-report.pdf');
  const deletedItem = await notify(deletedFile.id, 'Report deleted');
  assert.equal((await s.call(`/files/${deletedFile.id}`, { method: 'DELETE' })).status, 200);
  const afterDelete = (await s.call(`/inbox/${deletedItem.id}`)).json.item.refs[0];
  assert.equal(afterDelete.state, 'deleted');
  assert.equal(afterDelete.available, false);
  assert.equal(afterDelete.route, null);
  assert.equal(afterDelete.filename, 'deleted-report.pdf');
  assert.equal(afterDelete.label, 'View report');
  const deadContent = await s.call(`/files/${deletedFile.id}/content`);
  assert.equal(deadContent.status, 404);
  assert.equal(deadContent.json.state, 'deleted');

  // Expired after the notification was sent: an attested temp file whose cloud blob
  // was evicted (C04) stays openable (`ok`, retrieval:'on_demand') and its content
  // read answers 202 rehydrating instead of a dead link.
  const expiredFile = await upload('expired-report.pdf');
  await attestRow(s.call, s.db, expiredFile.id);
  const expiredItem = await notify(expiredFile.id, 'Report expired');
  s.db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ?, data_json = json_set(data_json, '$.retention_state', 'expired') WHERE id = ?")
    .run('2020-01-01T00:00:00.000Z', expiredFile.id);
  s.db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE file_id = ?')
    .run(new Date().toISOString(), expiredFile.id);
  const afterExpiry = (await s.call(`/inbox/${expiredItem.id}`)).json.item.refs[0];
  assert.equal(afterExpiry.state, 'ok');
  assert.equal(afterExpiry.available, true);
  assert.equal(afterExpiry.retrieval, 'on_demand');
  assert.ok(afterExpiry.route);
  assert.equal(afterExpiry.content_available, false);
  const expiredContent = await s.call(`/files/${expiredFile.id}/content`);
  assert.equal(expiredContent.status, 202);
  assert.equal(expiredContent.json.error, 'rehydrating');
  assert.equal(expiredContent.json.state, 'rehydrating');

  // Legacy unattested expiry (no durable copy): the ref shows expired and the
  // content read is the old 410 file_expired (manual re-upload path).
  const legacyFile = await upload('legacy-report.pdf');
  const legacyItem = await notify(legacyFile.id, 'Report expired (legacy)');
  s.db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ?, data_json = json_set(data_json, '$.retention_state', 'expired') WHERE id = ?")
    .run('2020-01-01T00:00:00.000Z', legacyFile.id);
  s.db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE file_id = ?')
    .run(new Date().toISOString(), legacyFile.id);
  const legacyRef = (await s.call(`/inbox/${legacyItem.id}`)).json.item.refs[0];
  assert.equal(legacyRef.state, 'expired');
  assert.equal(legacyRef.available, false);
  assert.equal(legacyRef.route, null);
  assert.equal(legacyRef.content_available, false);
  const legacyContent = await s.call(`/files/${legacyFile.id}/content`);
  assert.equal(legacyContent.status, 410);
  assert.equal(legacyContent.json.error, 'file_expired');
  assert.equal(legacyContent.json.state, 'expired');

  // A still-live sibling file in the same notification workflow keeps working.
  const liveFile = await upload('live-report.pdf');
  const liveItem = await notify(liveFile.id, 'Report live');
  assert.equal((await s.call(`/inbox/${liveItem.id}`)).json.item.refs[0].state, 'ok');
  assert.equal((await s.call(`/files/${liveFile.id}/content`)).status, 200);

  // A markdown document referenced the same way previews inline as text.
  const note = await mkText(s.call, folder.id, 'summary.md', '# Summary\n\nThe report is attached.\n');
  const noteItem = await notify(note.file.id, 'Summary ready');
  const noteRef = (await s.call(`/inbox/${noteItem.id}`)).json.item.refs[0];
  assert.equal(noteRef.state, 'ok');
  assert.equal(noteRef.file_kind, 'markdown');
  assert.equal(noteRef.route, `/files/${note.file.id}/view?from=inbox:${noteItem.object_id}`);
  const noteText = await s.call(`/files/${note.file.id}/content`);
  assert.equal(noteText.status, 200);
  assert.match(noteText.headers.get('content-type'), /^text\//);
});
