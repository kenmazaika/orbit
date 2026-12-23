// Inbox internal references + read-only file preview (ARCHITECTURE.md §3, D7/D8).
// Covers: create/resolve with file refs scoped to one workspace, cross-workspace
// rejection without existence leaks, deleted/expired graceful states, preview
// headers, and patch/clear validation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, uploadForm, mkFolder, mkText, attestRow } from './files-harness.mjs';
import { createObject } from '../../worker/objects/service.ts';

const VID = 'file_00000000000000ab';
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]); // %PDF-1.7

async function mkPdf(call, folderId, name = 'sprint-report.pdf') {
  const res = await call('/files', {
    method: 'POST',
    body: uploadForm({ folderId, filename: name, bytes: PDF, mime: 'application/pdf' }),
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.file;
}

test('an inbox message carries file and folder refs, resolves them, and stores no URL', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Sprints');
  const pdf = await mkPdf(s.call, folder.id);

  const made = await s.call('/inbox', {
    method: 'POST',
    body: {
      type: 'message',
      title: 'Sprint complete',
      body: 'The report is ready.',
      refs: [
        { kind: 'file', id: pdf.id, label: 'View sprint report' },
        { kind: 'folder', id: folder.id },
      ],
    },
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const item = made.json.item;
  assert.equal(item.refs.length, 2);

  const [fileRef, folderRef] = item.refs;
  assert.deepEqual(
    { kind: fileRef.kind, id: fileRef.id, label: fileRef.label, state: fileRef.state, available: fileRef.available },
    { kind: 'file', id: pdf.id, label: 'View sprint report', state: 'ok', available: true },
  );
  assert.equal(fileRef.title, 'sprint-report.pdf');
  assert.equal(fileRef.filename, 'sprint-report.pdf');
  assert.equal(fileRef.mime, 'application/pdf');
  assert.equal(fileRef.size, PDF.length);
  assert.equal(fileRef.file_kind, 'pdf');
  assert.equal(fileRef.content_available, true);
  assert.equal(fileRef.route, `/files/${pdf.id}/view?from=inbox:${item.object_id}`);
  assert.equal(folderRef.kind, 'folder');
  assert.equal(folderRef.state, 'ok');
  assert.equal(folderRef.label, 'Sprints'); // absent label snapshots the target name
  assert.equal(folderRef.route, `/files/${folder.id}?from=inbox:${item.object_id}`);

  // Stored shape is kind + id + label only — never a built URL or R2 key.
  const row = s.db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(item.object_id);
  const stored = JSON.parse(row.data_json).refs;
  assert.equal(stored.length, 2);
  for (const r of stored) assert.deepEqual(Object.keys(r).sort(), ['id', 'kind', 'label']);
  assert.ok(!JSON.stringify(stored).includes('/files/'));
  assert.ok(!JSON.stringify(stored).includes('http'));

  // GET and list both resolve the same refs; no route is ever absolute.
  const shown = await s.call(`/inbox/${item.id}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.json.item.refs[0].state, 'ok');
  assert.equal(shown.json.item.refs[0].route, fileRef.route);
  const list = await s.call('/inbox?scope=active');
  assert.equal(list.json.items[0].refs.length, 2);
  assert.ok(list.json.items[0].refs[0].route.startsWith('/files/'));

  // An item with no refs reports an empty array.
  const plain = await s.call('/inbox', { method: 'POST', body: { type: 'message', title: 'No refs', body: 'x' } });
  assert.deepEqual(plain.json.item.refs, []);
});

test('cross-workspace refs are rejected on create and never leak existence', async () => {
  const s = await stack();
  const otherAuth = { kind: 'user', id: 'other', workspaceId: 'ws_other', scopes: ['*'] };
  const otherCall = (p, o = {}) => s.call(p, { ...o, auth: otherAuth });
  // A file that exists in the OTHER workspace.
  const otherFolder = await mkFolder(otherCall, 'Other');
  const otherFile = await mkPdf(otherCall, otherFolder.id, 'secret.pdf');

  // Foreign id and a never-existing id are indistinguishable.
  const foreign = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Leak?', body: 'x', refs: [{ kind: 'file', id: otherFile.id }] },
  });
  const unknown = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Leak?', body: 'x', refs: [{ kind: 'file', id: 'file_ffffffffffffffff' }] },
  });
  assert.equal(foreign.status, 422);
  assert.equal(unknown.status, 422);
  assert.deepEqual(foreign.json, { error: 'invalid_ref', index: 0 });
  assert.deepEqual(unknown.json, { error: 'invalid_ref', index: 0 });
  // Nothing was created by the rejected writes.
  assert.equal((await s.call('/inbox?scope=active')).json.count, 0);

  // A legitimately created ref to a WS file is not readable as an item by OTHER.
  const folder = await mkFolder(s.call, 'Mine');
  const pdf = await mkPdf(s.call, folder.id);
  const item = (await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Mine', body: 'x', refs: [{ kind: 'file', id: pdf.id }] },
  })).json.item;
  const asOther = await s.call(`/inbox/${item.id}`, { auth: otherAuth });
  assert.equal(asOther.status, 404);
  // And the file bytes themselves stay workspace-scoped.
  const contentAsOther = await s.call(`/files/${pdf.id}/content`, { auth: otherAuth });
  assert.equal(contentAsOther.status, 404);

  // A stored ref that points at another workspace's file resolves to `missing`
  // with no metadata (defence in depth if data is ever forged/migrated).
  s.db.raw.prepare('UPDATE obj_objects SET data_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...JSON.parse(s.db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(item.object_id).data_json), refs: [{ kind: 'file', id: otherFile.id, label: 'Nope' }] }), item.object_id);
  const forged = await s.call(`/inbox/${item.id}`);
  assert.equal(forged.status, 200);
  assert.deepEqual(forged.json.item.refs, [{
    kind: 'file', id: otherFile.id, label: 'Nope', state: 'missing', available: false, title: 'Nope', route: null,
  }]);
});

test('deleted and expired files keep the notification graceful', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Reports');
  const pdf = await mkPdf(s.call, folder.id);
  const made = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Report ready', body: 'x', refs: [{ kind: 'file', id: pdf.id, label: 'View report' }] },
  });
  const item = made.json.item;

  // Deleted: the ref reports `deleted` with snapshotted metadata, no route.
  const del = await s.call(`/files/${pdf.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const afterDelete = await s.call(`/inbox/${item.id}`);
  const refDeleted = afterDelete.json.item.refs[0];
  assert.equal(refDeleted.state, 'deleted');
  assert.equal(refDeleted.available, false);
  assert.equal(refDeleted.content_available, false);
  assert.equal(refDeleted.route, null);
  assert.equal(refDeleted.filename, 'sprint-report.pdf');
  assert.equal(refDeleted.label, 'View report');
  // Opening the content directly is a clean 404 with a friendly state.
  const deadContent = await s.call(`/files/${pdf.id}/content`);
  assert.equal(deadContent.status, 404);
  assert.equal(deadContent.json.error, 'not_found');
  assert.equal(deadContent.json.state, 'deleted');

  // Creating a new notification that references an already-deleted file is allowed.
  const late = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Late notice', body: 'x', refs: [{ kind: 'file', id: pdf.id }] },
  });
  assert.equal(late.status, 201);
  assert.equal(late.json.item.refs[0].state, 'deleted');

  // Expired: an attested temp file whose blob was evicted (C04) is retrieved on
  // demand — the link stays openable (`ok` + retrieval:'on_demand`) and content
  // answers 202 rehydrating. The legacy 410 path is covered by the unattested file below.
  const pdf2 = await mkPdf(s.call, folder.id, 'temp-report.pdf');
  await attestRow(s.call, s.db, pdf2.id);
  const made2 = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Temp ready', body: 'x', refs: [{ kind: 'file', id: pdf2.id }] },
  });
  const item2 = made2.json.item;
  s.db.raw.prepare("UPDATE obj_objects SET retention_class = 'temp', expires_at = ?, data_json = json_set(data_json, '$.retention_state', 'expired') WHERE id = ?")
    .run('2020-01-01T00:00:00.000Z', pdf2.id);
  s.db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE file_id = ?')
    .run(new Date().toISOString(), pdf2.id);
  const evictedRef = (await s.call(`/inbox/${item2.id}`)).json.item.refs[0];
  assert.equal(evictedRef.state, 'ok');
  assert.equal(evictedRef.available, true);
  assert.equal(evictedRef.retrieval, 'on_demand');
  assert.equal(evictedRef.content_available, false);
  assert.equal(evictedRef.retention_class, 'temp');
  assert.ok(evictedRef.route);
  const evictedContent = await s.call(`/files/${pdf2.id}/content`);
  assert.equal(evictedContent.status, 202);
  assert.equal(evictedContent.json.error, 'rehydrating');
  assert.equal(evictedContent.json.state, 'rehydrating');

  // blob_missing_at without any durable attestation is the legacy terminal state:
  // the ref is `expired` and content is 410 file_expired with no queued job.
  const pdf3 = await mkPdf(s.call, folder.id, 'gone-report.pdf');
  const item3 = (await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Gone', body: 'x', refs: [{ kind: 'file', id: pdf3.id }] },
  })).json.item;
  s.db.raw.prepare('UPDATE obj_file_versions SET blob_missing_at = ? WHERE file_id = ?')
    .run(new Date().toISOString(), pdf3.id);
  assert.equal((await s.call(`/inbox/${item3.id}`)).json.item.refs[0].state, 'expired');
  const legacyContent = await s.call(`/files/${pdf3.id}/content`);
  assert.equal(legacyContent.status, 410);
  assert.equal(legacyContent.json.error, 'file_expired');
  assert.equal(
    Number(s.db.raw.prepare("SELECT COUNT(*) AS c FROM obj_file_jobs WHERE file_id = ? AND kind = 'rehydrate'").get(pdf3.id).c), 0,
    'unattested expired file never queued',
  );
});

test('file preview serves inline read-only content and download=1 forces attachment', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Reports');
  const pdf = await mkPdf(s.call, folder.id);

  const preview = await s.call(`/files/${pdf.id}/content`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'application/pdf');
  assert.match(preview.headers.get('content-disposition'), /^inline;/);
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  assert.match(preview.headers.get('cache-control'), /private/);
  assert.deepEqual([...preview.buffer], [...PDF]);

  const download = await s.call(`/files/${pdf.id}/content?download=1`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.match(download.headers.get('content-disposition'), /sprint-report\.pdf/);

  // Read-only surface: preview is GET/HEAD only; there is no preview mutation.
  const head = await s.call(`/files/${pdf.id}/content`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  const post = await s.call(`/files/${pdf.id}/content`, { method: 'POST', body: {} });
  assert.ok([404, 405].includes(post.status), `unexpected ${post.status}`);

  // A text file previews inline as text.
  const note = await mkText(s.call, folder.id, 'note.md', '# Note\nbody\n');
  const text = await s.call(`/files/${note.file.id}/content`);
  assert.equal(text.status, 200);
  assert.match(text.headers.get('content-type'), /^text\//);
  assert.match(text.headers.get('content-disposition'), /^inline;/);
});

test('artifact and work refs resolve against their own routes and workspace', async () => {
  const s = await stack();
  const artifact = await createObject(s.db, s.user, {
    kind: 'orbit.artifact', title: 'Sprint write-up', externalId: 'sprint-write-up',
  });
  const work = await createObject(s.db, s.user, {
    kind: 'orbit.work', title: 'Explore report layout', externalId: 'work_abc123456789',
  });
  const made = await s.call('/inbox', {
    method: 'POST',
    body: {
      type: 'message', title: 'Objects', body: 'x',
      refs: [
        { kind: 'artifact', id: 'sprint-write-up' },
        { kind: 'work', id: 'work_abc123456789' },
      ],
    },
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const [a, w] = made.json.item.refs;
  assert.equal(a.state, 'ok');
  assert.equal(a.title, 'Sprint write-up');
  assert.equal(a.route, '/artifacts/sprint-write-up');
  assert.equal(w.state, 'ok');
  assert.equal(w.title, 'Explore report layout');
  assert.equal(w.route, '/work/work_abc123456789');

  // Deleted artifacts show `deleted`; deleted targets are still allowed on create.
  s.db.raw.prepare('UPDATE obj_objects SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), artifact.id);
  assert.equal((await s.call(`/inbox/${made.json.item.id}`)).json.item.refs[0].state, 'deleted');
  // Unknown object id is rejected on create.
  const bad = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'message', title: 'Bad', body: 'x', refs: [{ kind: 'work', id: 'work_missing00000' }] },
  });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.json, { error: 'invalid_ref', index: 0 });
});

test('shape validation: kinds, prefixes, dedupe, count limit, labels, patch/clear', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Reports');
  const pdf = await mkPdf(s.call, folder.id);

  const post = (refs) => s.call('/inbox', { method: 'POST', body: { type: 'message', title: 'T', body: 'x', refs } });

  assert.deepEqual((await post('nope')).json, { error: 'bad_request', detail: 'refs must be an array' });
  assert.equal((await post('nope')).status, 422);
  assert.deepEqual((await post([{ kind: 'doc', id: pdf.id }])).json, { error: 'invalid_ref', index: 0 });
  assert.deepEqual((await post([{ kind: 'file', id: folder.id }])).json, { error: 'invalid_ref', index: 0 });
  assert.deepEqual((await post([{ kind: 'folder', id: 'nope_1' }])).json, { error: 'invalid_ref', index: 0 });
  assert.deepEqual((await post([{ kind: 'file', id: 'file_bad id!' }])).json, { error: 'invalid_ref', index: 0 });
  assert.deepEqual((await post([{ kind: 'file', id: pdf.id, label: 7 }])).json, { error: 'invalid_ref', index: 0 });
  // Second entry is invalid -> index 1.
  assert.deepEqual((await post([{ kind: 'file', id: pdf.id }, { kind: 'file', id: 'file_00000000000000zz' }])).json, { error: 'invalid_ref', index: 1 });
  // Over the count limit.
  const many = Array.from({ length: 11 }, (_, i) => ({ kind: 'file', id: `file_${String(i).padStart(16, '0')}` }));
  assert.deepEqual((await post(many)).json, { error: 'too_many_refs', max: 10 });

  // Duplicates collapse; labels are sanitised and bounded.
  const dedup = await post([
    { kind: 'file', id: pdf.id, label: '  View\n\t the   report  ' },
    { kind: 'file', id: pdf.id, label: 'Second label ignored' },
    { kind: 'file', id: pdf.id },
  ]);
  assert.equal(dedup.status, 201);
  assert.equal(dedup.json.item.refs.length, 1);
  assert.equal(dedup.json.item.refs[0].label, 'View the report');
  const long = await post([{ kind: 'file', id: pdf.id, label: 'x'.repeat(500) }]);
  assert.equal(long.json.item.refs[0].label.length, 120);

  // PATCH replaces refs, [] clears, invalid rejected, submitted items are locked.
  const item = dedup.json.item;
  const patched = await s.call(`/inbox/${item.id}`, { method: 'PATCH', body: { refs: [{ kind: 'folder', id: folder.id }] } });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.item.refs.length, 1);
  assert.equal(patched.json.item.refs[0].kind, 'folder');
  const badPatch = await s.call(`/inbox/${item.id}`, { method: 'PATCH', body: { refs: [{ kind: 'file', id: 'file_ffffffffffffffff' }] } });
  assert.equal(badPatch.status, 422);
  const cleared = await s.call(`/inbox/${item.id}`, { method: 'PATCH', body: { refs: [] } });
  assert.deepEqual(cleared.json.item.refs, []);

  // A submitted decision rejects refs edits with the existing 409 rule.
  const decision = await s.call('/inbox', {
    method: 'POST',
    body: { type: 'decision', title: 'Approve?', body: 'x', choices: ['Yes', 'No'] },
  });
  const did = decision.json.item.id;
  const sel = await s.call(`/inbox/${did}/selections`, { method: 'PATCH', body: { choices: ['Yes'], instruction: '' } });
  assert.equal(sel.status, 200);
  const submitted = await s.call(`/inbox/${did}/submit`, { method: 'POST', body: { choices: ['Yes'], idempotencyKey: 'k1' } });
  assert.equal(submitted.status, 200);
  const locked = await s.call(`/inbox/${did}`, { method: 'PATCH', body: { refs: [{ kind: 'folder', id: folder.id }] } });
  assert.equal(locked.status, 409);
  assert.equal(locked.json.error, 'already_submitted');
});

test('a ref may be primary: stored only when true, first wins, legacy refs keep their exact shape', async () => {
  const s = await stack();
  const folder = await mkFolder(s.call, 'Sprints');
  const index = await mkText(s.call, folder.id, '00-START-HERE.md', '# Sprint\nindex\n');
  const pdf = await mkPdf(s.call, folder.id, 'report.pdf');

  const made = await s.call('/inbox', {
    method: 'POST',
    body: {
      type: 'message',
      title: 'Sprint complete',
      body: 'The sprint package is ready.',
      details: {
        kind: 'sprint-completion',
        items: [
          { id: 'B1-01', title: 'Analytics', summary: 'Three settings' },
          { id: 'B1-02', label: 'Email plumbing' },
        ],
      },
      refs: [
        { kind: 'file', id: index.file.id, label: 'Open 00-START-HERE.md', primary: true },
        // A second primary is demoted, not rejected.
        { kind: 'file', id: pdf.id, primary: true },
        // Non-boolean `primary` is ignored rather than an error.
        { kind: 'folder', id: folder.id, primary: 'yes' },
      ],
    },
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const item = made.json.item;

  // Stored shape: primary only on the first, and only when literally true.
  const row = s.db.raw.prepare('SELECT data_json FROM obj_objects WHERE id = ?').get(item.object_id);
  const stored = JSON.parse(row.data_json);
  assert.equal(stored.refs[0].primary, true);
  assert.deepEqual(stored.refs[1], { kind: 'file', id: pdf.id, label: 'report.pdf' });
  assert.deepEqual(stored.refs[2], { kind: 'folder', id: folder.id, label: 'Sprints' });
  assert.equal(stored.details.kind, 'sprint-completion');
  assert.equal(stored.details.items[0].title, 'Analytics');

  // Resolved view: primary present on that entry only, absent from the others.
  assert.equal(item.refs[0].primary, true);
  assert.equal('primary' in item.refs[1], false);
  assert.equal('primary' in item.refs[2], false);
  const shown = await s.call(`/inbox/${item.id}`);
  assert.equal(shown.json.item.refs[0].primary, true);
  assert.equal('primary' in shown.json.item.refs[1], false);
  // A ref that became unavailable keeps its primary flag (the UI decides visibility).
  await s.call(`/files/${pdf.id}`, { method: 'DELETE' });
  const afterDelete = await s.call(`/inbox/${item.id}`);
  assert.equal('primary' in afterDelete.json.item.refs[1], false);

  // Projection: normalized items + counts alongside the structured details.
  assert.deepEqual(item.items, [
    { id: 'B1-01', label: 'Analytics', detail: 'Three settings' },
    { id: 'B1-02', label: 'Email plumbing' },
  ]);
  assert.equal(item.items_count, 2);
  assert.equal(item.items_valid, true);
  assert.equal(item.summary_derived, true);

  // `primary` does not change the content hash: an equivalent ref without it
  // hashes identically, so feedback stays bound to the content the person saw.
  const plain = await s.call('/inbox', {
    method: 'POST',
    body: {
      type: 'message',
      title: 'Sprint complete',
      body: 'The sprint package is ready.',
      details: stored.details,
      refs: [{ kind: 'file', id: index.file.id, label: 'Open 00-START-HERE.md' }],
    },
  });
  const primary = await s.call('/inbox', {
    method: 'POST',
    body: {
      type: 'message',
      title: 'Sprint complete',
      body: 'The sprint package is ready.',
      details: stored.details,
      refs: [{ kind: 'file', id: index.file.id, label: 'Open 00-START-HERE.md', primary: true }],
    },
  });
  assert.equal(plain.json.item.content_hash, primary.json.item.content_hash);

  // PATCH refs replaces primary too: [] clears it, re-posted refs carry it.
  const repatched = await s.call(`/inbox/${item.id}`, {
    method: 'PATCH', body: { refs: [{ kind: 'folder', id: folder.id, primary: true }] },
  });
  assert.equal(repatched.status, 200, JSON.stringify(repatched.json));
  assert.equal(repatched.json.item.refs[0].primary, true);
  const cleared = await s.call(`/inbox/${item.id}`, { method: 'PATCH', body: { refs: [] } });
  assert.deepEqual(cleared.json.item.refs, []);
});
