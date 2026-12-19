// Files migration (card 07): idempotent back-fill of legacy obj_assets into
// files + artifact folders, reconcile, legacy guards, purge, and rollback
// invariance (legacy data is never deleted by the migration).
//
//   node --test tests/objects/artifact-files-migrate.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkFolder, mkText, mkBinary, mintAgentToken } from './files-harness.mjs';
import {
  createObject, createRevision, addAsset, artifactState, deleteAsset, setAssetsIncluded,
  setActiveMasthead,
} from '../../worker/objects/service.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const PNG2 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function legacyArtifact(db) {
  const user = { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] };
  const art = await createObject(db, user, {
    kind: 'orbit.artifact', title: 'Legacy article', externalId: 'legacy_art_1',
  });
  const rev = await createRevision(db, user, art.id, { content: '# Legacy\n\nBody.\n', source: 'seed', id: 'rev_legacy_1' });
  await createRevision(db, user, art.id, { content: '# Legacy\n\nBody v2.\n', source: 'agent', id: 'rev_legacy_2' });
  const cover = await addAsset(db, user, art.id, {
    filename: 'cover.png', mime: 'image/png', bytes: PNG, role: 'masthead', assetState: 'active',
    instruction: 'hero image',
  });
  const inline = await addAsset(db, user, art.id, {
    filename: 'inline.png', mime: 'image/png', bytes: PNG2, include_flag: 1,
  });
  return { art, user, rev, cover, inline };
}

const count = (db, table) => db.raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

test('migration dry run writes nothing and reports the plan', async () => {
  const { db, call } = await stack();
  await legacyArtifact(db);
  const before = {
    objs: count(db, 'obj_objects'), files: count(db, 'obj_objects'),
    versions: count(db, 'obj_file_versions'), links: count(db, 'obj_artifact_files'),
  };
  const res = await call('/migrate/files?dryRun=1', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.json.dry_run, true);
  assert.equal(res.json.counts.assets, 2);
  assert.equal(res.json.counts.pending, 2);
  assert.equal(res.json.sample.length, 2);
  assert.equal(count(db, 'obj_objects'), before.objs);
  assert.equal(count(db, 'obj_file_versions'), before.versions);
  assert.equal(count(db, 'obj_artifact_files'), before.links);
});

test('back-fill maps every legacy asset to a file, a version and a link — no byte copy', async () => {
  const { db, call } = await stack();
  const { art } = await legacyArtifact(db);

  const res = await call('/migrate/files', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.json.counts.assets, 2);
  assert.equal(res.json.counts.pending, 2);
  assert.equal(res.json.written.files, 2);
  assert.equal(res.json.written.versions, 2);
  assert.equal(res.json.written.links, 2);
  assert.equal(res.json.written.folders, 1, 'the artifact folder (the Artifacts root is created inside ensureArtifactFolder)');

  // Every legacy asset has exactly one file, version and link keyed by legacy_asset_id.
  assert.equal(count(db, 'obj_assets'), 2, 'legacy rows untouched');
  assert.equal(count(db, 'obj_file_blobs'), 0, 'no blob copy: versions point at the legacy asset');
  const links = db.raw.prepare('SELECT * FROM obj_artifact_files ORDER BY created_at ASC').all();
  assert.equal(links.length, 2);
  for (const l of links) {
    assert.ok(l.legacy_asset_id, 'link carries legacy_asset_id');
    const v = db.raw.prepare('SELECT * FROM obj_file_versions WHERE legacy_asset_id = ?').get(l.legacy_asset_id);
    assert.ok(v, 'version carries legacy_asset_id');
    assert.equal(v.blob_id, null);
    assert.equal(v.source, 'import');
    assert.equal(v.text, 0);
    assert.equal(v.file_id, l.file_id);
    assert.equal(v.content_hash.length, 64, 'sha256 of the legacy bytes');
    const file = db.raw.prepare("SELECT * FROM obj_objects WHERE id = ? AND kind = 'orbit.file'").get(l.file_id);
    assert.ok(file);
    assert.equal(file.created_by, 'system');
  }

  // Roles preserved: masthead → cover/active, include_flag → include.
  const byLegacy = Object.fromEntries(links.map((l) => [l.legacy_asset_id, l]));
  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.images.length, 1, 'the inline image is still one inline image');
  assert.equal(state.images[0].filename, 'inline.png');
  assert.equal(state.images[0].include_flag, 1);
  assert.equal(state.masthead.filename, 'cover.png');
  assert.equal(state.masthead.state, 'active');
  assert.equal(state.masthead.legacy, true);
  assert.ok(state.files_folder_id, 'the artifact folder was created by the back-fill');
  const coverLink = links.find((l) => l.role === 'cover');
  assert.ok(coverLink, 'masthead mapped to cover');
  assert.equal(coverLink.state, 'active');
  assert.equal(coverLink.instruction, 'hero image');

  // Bytes still resolve through BOTH the legacy URL and the files URL.
  assert.equal(byLegacy[links[0].legacy_asset_id].legacy_asset_id, links[0].legacy_asset_id);
  const coverAssetId = state.masthead.legacy_asset_id;
  const legacyImg = await call(`/images/${coverAssetId}`);
  assert.deepEqual(Array.from(legacyImg.buffer), Array.from(PNG));
  const fileContent = await call(`/files/${state.masthead.file_id}/content`);
  assert.deepEqual(Array.from(fileContent.buffer), Array.from(PNG));

  // Revisions, ids and publication records untouched.
  assert.equal(state.currentNumber, 2);
  assert.equal(state.article.id, 'legacy_art_1');
  assert.equal(count(db, 'obj_revisions'), 2);
});

test('back-fill is idempotent: a second run adds nothing', async () => {
  const { db, call } = await stack();
  await legacyArtifact(db);
  const first = await call('/migrate/files', { method: 'POST' });
  const objs = count(db, 'obj_objects');
  const links = count(db, 'obj_artifact_files');
  const versions = count(db, 'obj_file_versions');
  const second = await call('/migrate/files', { method: 'POST' });
  assert.equal(second.status, 200);
  assert.equal(second.json.counts.existing, 2);
  assert.equal(second.json.counts.pending, 0);
  assert.equal(second.json.written.files, 0);
  assert.equal(second.json.written.links, 0);
  assert.equal(count(db, 'obj_objects'), objs);
  assert.equal(count(db, 'obj_artifact_files'), links);
  assert.equal(count(db, 'obj_file_versions'), versions);
  assert.equal(first.json.written.links, 2);
});

test('an interrupted back-fill resumes without duplicating', async () => {
  const { db, call } = await stack();
  const { art } = await legacyArtifact(db);
  await call('/migrate/files', { method: 'POST' });
  // Simulate a crash between the link and the version: remove one link + its version.
  const link = db.raw.prepare("SELECT * FROM obj_artifact_files WHERE role = 'include'").get();
  db.raw.prepare('DELETE FROM obj_artifact_files WHERE id = ?').run(link.id);
  db.raw.prepare('DELETE FROM obj_file_versions WHERE file_id = ?').run(link.file_id);
  const resumed = await call('/migrate/files', { method: 'POST' });
  assert.equal(resumed.json.counts.existing, 1);
  assert.equal(resumed.json.counts.pending, 1);
  assert.equal(count(db, 'obj_artifact_files'), 2);
  // The file row already existed and was reused (not duplicated).
  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.files.length, 1);
  assert.equal(count(db, 'obj_file_versions'), 2);
});

test('orphan assets (no live artifact) are skipped and reported, never linked', async () => {
  const { db, call } = await stack();
  const { user } = await legacyArtifact(db);
  // An asset pointing at an object that is not an artifact.
  db.raw.prepare(
    `INSERT INTO obj_assets (id, workspace_id, object_id, filename, mime, size, data, include_flag, created_at, role)
     VALUES ('asset_orphan', 'ws_files', 'not_an_artifact', 'orphan.png', 'image/png', ?, ?, 1, ?, 'auto')`,
  ).run(PNG.length, PNG, new Date().toISOString());
  const res = await call('/migrate/files', { method: 'POST' });
  assert.equal(res.json.counts.skipped, 1);
  assert.deepEqual(res.json.skipped.map((s) => [s.asset_id, s.reason]), [['asset_orphan', 'orphan_asset']]);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM obj_artifact_files WHERE legacy_asset_id = 'asset_orphan'").get().c, 0);

  const rec = await call('/migrate/files/reconcile');
  assert.equal(rec.status, 200);
  assert.equal(rec.json.counts.orphan_assets, 1);
  assert.equal(rec.json.ok, false, 'an orphan asset is drift to look at, not a silent pass');
});

test('reconcile is clean after a full back-fill and catches drift', async () => {
  const { db, call } = await stack();
  const { art } = await legacyArtifact(db);
  await call('/migrate/files', { method: 'POST' });
  const rec = await call('/migrate/files/reconcile');
  assert.equal(rec.status, 200);
  assert.equal(rec.json.ok, true, JSON.stringify(rec.json.counts));
  assert.equal(rec.json.counts.legacy_assets, 2);
  assert.equal(rec.json.counts.legacy_links, 2);
  assert.equal(rec.json.counts.legacy_files, 2);
  assert.equal(rec.json.counts.legacy_versions, 2);
  assert.equal(rec.json.counts.artifacts_with_assets_without_folder, 0);

  // Break a current pointer: reconcile must notice, not paper over it.
  const link = db.raw.prepare("SELECT * FROM obj_artifact_files WHERE role = 'include'").get();
  db.raw.prepare("UPDATE obj_objects SET data_json = json_set(data_json, '$.content_hash', 'deadbeef') WHERE id = ?").run(link.file_id);
  const broken = await call('/migrate/files/reconcile');
  assert.equal(broken.json.ok, false);
  assert.equal(broken.json.counts.broken_current, 1);
  assert.deepEqual(broken.json.broken_current, [link.file_id]);
});

test('legacy endpoints stay coherent after the back-fill (guards)', async () => {
  const { db, call } = await stack();
  const { art, user } = await legacyArtifact(db);
  await call('/migrate/files', { method: 'POST' });
  const links = db.raw.prepare('SELECT * FROM obj_artifact_files').all();
  const coverLink = links.find((l) => l.role === 'cover');
  const includeLink = links.find((l) => l.role === 'include');

  // Legacy PATCH include flag updates the relationship role too.
  await setAssetsIncluded(db, user, art.id, [includeLink.legacy_asset_id], false);
  let state = await artifactState(db, user, art.id);
  assert.equal(state.images.find((i) => i.id === includeLink.legacy_asset_id).include_flag, 0);
  assert.equal(state.files.find((f) => f.legacy_asset_id === includeLink.legacy_asset_id).role, 'reference');

  // Legacy masthead selection moves the cover state on the relationship row.
  const second = await addAsset(db, user, art.id, { filename: 'alt.png', mime: 'image/png', bytes: PNG, role: 'masthead', assetState: 'candidate' });
  await call('/migrate/files', { method: 'POST' }); // back-fill the new candidate too
  await setActiveMasthead(db, user, art.id, second.id);
  state = await artifactState(db, user, art.id);
  assert.equal(state.masthead.filename, 'alt.png');
  const states = Object.fromEntries(state.mastheadCandidates.map((c) => [c.filename, c.state]));
  assert.equal(states['cover.png'], 'historical');
  assert.equal(states['alt.png'], 'active');

  // Legacy DELETE /images/:id detaches the relationship; the legacy row and the
  // file both survive (published content and other artifacts keep working).
  const del = await call(`/images/${coverLink.legacy_asset_id}`, { method: 'DELETE', auth: user });
  assert.equal(del.status, 200);
  assert.equal(del.json.detached, true);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM obj_assets WHERE id = ?').get(coverLink.legacy_asset_id).c, 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM obj_objects WHERE id = ? AND deleted_at IS NULL").get(coverLink.file_id).c, 1);
  const still = await call(`/images/${coverLink.legacy_asset_id}`);
  assert.equal(still.status, 200, 'the published image URL still resolves');
});

test('deleting a back-filled asset through the service detaches, never destroys', async () => {
  const { db, call } = await stack();
  const { art, user } = await legacyArtifact(db);
  await call('/migrate/files', { method: 'POST' });
  const link = db.raw.prepare("SELECT * FROM obj_artifact_files WHERE role = 'include'").get();
  const res = await deleteAsset(db, user, link.legacy_asset_id);
  assert.equal(res.ok, true);
  assert.equal(res.detached, true);
  assert.equal(count(db, 'obj_assets'), 2);
  const state = await artifactState(db, user, art.id);
  assert.equal(state.images.length, 0, 'no longer attached to the artifact');
  const file = await call(`/files/${link.file_id}`);
  assert.equal(file.status, 200, 'the shared file still exists');
});

test('migration routes: scope + human-only GC and retention routes', async () => {
  const { db, call } = await stack();
  await legacyArtifact(db);
  const inboxAgent = await mintAgentToken(db, ['agent', 'inbox'], 'ws_files', 'agent_inbox');
  const denied = await call('/migrate/files', { method: 'POST', headers: inboxAgent.headers });
  assert.equal(denied.status, 403);
  const filesAgent = await mintAgentToken(db, ['files:read', 'files:write', 'objects:read', 'artifacts:write'], 'ws_files', 'agent_files');
  // Retention/GC is an operator decision: agents are refused on every route.
  assert.equal((await call('/migrate/files/gc', { method: 'POST', headers: filesAgent.headers })).status, 403);
  assert.equal((await call('/migrate/files/retention/audit', { headers: filesAgent.headers })).status, 403);
  assert.equal((await call('/migrate/files/retention/apply', { method: 'POST', body: { confirm: true }, headers: filesAgent.headers })).status, 403);
  // The old 30-day purge route is gone.
  assert.equal((await call('/migrate/files/purge', { method: 'POST' })).status, 404);
  const reconcileDenied = await call('/migrate/files/reconcile', { headers: inboxAgent.headers });
  assert.equal(reconcileDenied.status, 403);
});

test('GC: deleted files lose their blobs promptly; unreferenced tombstones hard-delete after the tombstone window; legacy assets and live files are untouched', async () => {
  const { db, call } = await stack();
  await legacyArtifact(db);
  await call('/migrate/files', { method: 'POST' });
  const folder = await mkFolder(call, 'Scratch');
  const keep = await mkBinary(call, folder.id, 'keep.png', PNG, 'image/png');
  const gone = await mkBinary(call, folder.id, 'gone.bin', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), 'application/octet-stream');
  const recent = await mkBinary(call, folder.id, 'recent.bin', new Uint8Array([9, 8, 7, 6, 5, 4, 3]), 'application/octet-stream');
  assert.equal(count(db, 'obj_file_blobs'), 3);

  // Immediate logical delete + prompt blob cleanup: no 30-day deleted-file storage.
  await call(`/files/${gone.file.id}`, { method: 'DELETE' });
  await call(`/files/${recent.file.id}`, { method: 'DELETE' });
  assert.equal(count(db, 'obj_file_blobs'), 1, 'deleted files free their blobs immediately; the live file keeps its blob');

  const old = new Date(Date.now() - 40 * 3600 * 1000).toISOString();
  db.raw.prepare('UPDATE obj_objects SET deleted_at = ? WHERE id = ?').run(old, gone.file.id);

  const dry = await call('/migrate/files/gc?dryRun=1', { method: 'POST' });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.dry_run, true);
  assert.equal(dry.json.tombstones_deleted, 1, 'only the tombstone past the 24 h window');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM obj_objects WHERE id = ?').get(gone.file.id).c, 1, 'dry run removes nothing');

  const run = await call('/migrate/files/gc', { method: 'POST' });
  assert.equal(run.status, 200);
  assert.equal(run.json.tombstones_deleted, 1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM obj_objects WHERE id = ?').get(gone.file.id).c, 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM obj_objects WHERE id = ?').get(recent.file.id).c, 1, 'fresh tombstone (< 24 h) is kept');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM obj_objects WHERE id = ?').get(keep.file.id).c, 1);
  assert.equal(count(db, 'obj_file_blobs'), 1);
  assert.equal(count(db, 'obj_assets'), 2, 'legacy assets are never purged');
  assert.equal(count(db, 'obj_artifact_files'), 2, 'legacy-backed links survive');
});

test('rollback invariance: the back-fill is additive over the legacy world', async () => {
  const { db, call } = await stack();
  const { art } = await legacyArtifact(db);
  const legacyBefore = db.raw.prepare('SELECT id, filename, mime, size, include_flag, role, asset_state, instruction FROM obj_assets ORDER BY id').all();
  const revisionsBefore = db.raw.prepare('SELECT id, content_hash FROM obj_revisions ORDER BY id').all();
  await call('/migrate/files', { method: 'POST' });
  const legacyAfter = db.raw.prepare('SELECT id, filename, mime, size, include_flag, role, asset_state, instruction FROM obj_assets ORDER BY id').all();
  assert.deepEqual(legacyAfter, legacyBefore, 'obj_assets rows are byte-for-byte unchanged');
  assert.deepEqual(db.raw.prepare('SELECT id, content_hash FROM obj_revisions ORDER BY id').all(), revisionsBefore);

  // Rolling back the Worker (which ignores obj_file_* tables) still sees the
  // artifact state the legacy code produced.
  const state = await artifactState(db, { kind: 'user', id: 'ken', workspaceId: 'ws_files', scopes: ['*'] }, art.id);
  assert.equal(state.masthead.id, legacyBefore.find((a) => a.role === 'masthead').id);
  assert.equal(state.images[0].id, legacyBefore.find((a) => a.role !== 'masthead').id);
});
