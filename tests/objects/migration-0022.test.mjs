// Migration 0022 — additive provenance, catalog identity, installation storage
// and feedback/evaluation indexes. The deploy schema guard reads the newest
// migration; this suite proves the shape it expects actually exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeDb } from './d1-shim.mjs';

const SQL = readFileSync(new URL('../../migrations/objects/0022_workflow_provenance.sql', import.meta.url), 'utf8');
// Comments carry the rollback recipe (which necessarily names DROP TABLE); only
// executed SQL is checked for destructive statements.
const STRUCTURE = SQL.replace(/--.*$/gm, '');

function columns(db, table) {
  return db.raw.prepare(`PRAGMA table_info(${table})`).all();
}

test('migration 0022 is additive and ends with the schema pointer', () => {
  assert.match(SQL, /^-- 0022:/);
  assert.doesNotMatch(STRUCTURE, /DROP\s+TABLE/i);
  assert.doesNotMatch(STRUCTURE, /DELETE\s+FROM/i);
  assert.doesNotMatch(STRUCTURE, /ALTER\s+TABLE\s+(cards|actions|events|poc_)/i);
  for (const match of STRUCTURE.matchAll(/ALTER\s+TABLE\s+obj_\w+\s+ADD\s+COLUMN\s+(\w+)\s+([^;]+);/gi)) {
    assert.doesNotMatch(match[2], /NOT\s+NULL/i, `${match[1]} must be nullable for historical rows`);
  }
  assert.match(STRUCTURE, /UPDATE obj_meta SET v = '0022' WHERE k = 'schema_version';/);
});

test('the migration is applied by the test database at version 0022 or later', () => {
  const db = makeDb();
  const version = db.raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v;
  // A later migration may advance the pointer; 0022 must never be un-applied.
  assert.ok(version >= '0022', `schema_version ${version} is behind 0022`);

  const objectColumns = columns(db, 'obj_objects').map((c) => c.name);
  const revisionColumns = columns(db, 'obj_revisions').map((c) => c.name);
  const workflowColumns = columns(db, 'obj_workflows').map((c) => c.name);
  assert.ok(objectColumns.includes('provenance_json'));
  assert.ok(revisionColumns.includes('provenance_json'));
  assert.ok(workflowColumns.includes('version'));
  assert.ok(workflowColumns.includes('content_hash'));
  for (const name of ['provenance_json']) {
    const column = columns(db, 'obj_objects').find((c) => c.name === name);
    assert.equal(column.notnull, 0, 'historical rows keep NULL provenance');
  }
});

test('installation storage is workspace-scoped and prevents a second install', () => {
  const db = makeDb();
  const now = '2026-12-05T18:00:00.000Z';
  db.raw.exec(`INSERT INTO obj_workspaces (id, slug, name, created_at) VALUES
    ('ws_a', 'a', 'A', '${now}'), ('ws_b', 'b', 'B', '${now}')`);
  const insert = db.raw.prepare(`INSERT INTO obj_workflow_installations
    (id, workspace_id, workflow_definition_id, runner_id, install_key, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insert.run('wfinst_a', 'ws_a', 'wfdef_quick-wins', 'runner_1', 'default', now, now);
  assert.throws(
    () => insert.run('wfinst_b', 'ws_a', 'wfdef_quick-wins', 'runner_1', 'default', now, now),
    /UNIQUE|constraint/i,
    'the same install in the same workspace must resolve to one row',
  );
  // A different workspace is a different installation and must not be blocked.
  insert.run('wfinst_c', 'ws_b', 'wfdef_quick-wins', 'runner_1', 'default', now, now);
  const rows = db.raw.prepare('SELECT workspace_id FROM obj_workflow_installations ORDER BY workspace_id').all();
  assert.deepEqual(rows.map((r) => r.workspace_id), ['ws_a', 'ws_b']);
});

test('the indexes the guard and queries rely on exist', () => {
  const db = makeDb();
  const indexes = db.raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
  ).all().map((row) => row.name);
  for (const name of [
    'idx_obj_workflow_installations_ws',
    'idx_obj_workflow_installations_runner',
    'idx_obj_objects_provenance',
    'idx_obj_objects_kind_created',
    'idx_obj_events_type',
  ]) {
    assert.ok(indexes.includes(name), `missing index ${name}`);
  }
});

test('legacy objects keep working with a NULL provenance column', () => {
  const db = makeDb();
  const now = '2026-12-05T18:00:00.000Z';
  db.raw.exec(`INSERT INTO obj_workspaces (id, slug, name, created_at) VALUES ('ws_ken', 'ken', 'Ken', '${now}')`);
  db.raw.prepare(`INSERT INTO obj_objects
    (id, workspace_id, kind, title, created_at, updated_at)
    VALUES ('obj_old', 'ws_ken', 'orbit.artifact', 'Old', ?, ?)`).run(now, now);
  const row = db.raw.prepare('SELECT provenance_json FROM obj_objects WHERE id = ?').get('obj_old');
  assert.equal(row.provenance_json, null);
});

test('the migration creates only the installation table and indexes, not a parallel evaluation store', () => {
  const db = makeDb();
  const tables = db.raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'obj_%' ORDER BY name",
  ).all().map((row) => row.name);
  assert.ok(tables.includes('obj_workflow_installations'));
  for (const forbidden of ['obj_evaluation', 'obj_datasets', 'obj_labels', 'obj_feedback_ratings']) {
    assert.equal(tables.includes(forbidden), false, `${forbidden} would be a parallel evaluation database`);
  }
});
