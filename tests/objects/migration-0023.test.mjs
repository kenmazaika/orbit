// Migration 0023 — durable Artifact conversation identity.
//
// Two things must be true of this migration: it is additive (no historical row
// is rewritten, no column is NOT NULL), and it applies cleanly to a database
// that is already at 0022 and already holds messages/revisions in the old shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, makeDb, wrapDb } from './d1-shim.mjs';

const SQL = readFileSync(new URL('../../migrations/objects/0023_artifact_conversation.sql', import.meta.url), 'utf8');
// Comments carry the rollback recipe (which necessarily names DROP INDEX); only
// executed SQL is checked for destructive statements.
const STRUCTURE = SQL.replace(/--.*$/gm, '');

function columns(raw, table) {
  return raw.prepare(`PRAGMA table_info(${table})`).all();
}

/** A database at `version`, built the same way the shim builds the current one. */
function dbAt(version) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF');
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  }
  for (const file of MIGRATIONS.filter((f) => f.slice(0, 4) <= version)) {
    raw.exec(readFileSync(new URL(`../../migrations/objects/${file}`, import.meta.url), 'utf8'));
  }
  return raw;
}

test('migration 0023 is additive, nullable and ends with the schema pointer', () => {
  assert.match(SQL, /^-- 0023:/);
  assert.doesNotMatch(STRUCTURE, /DROP\s+TABLE/i);
  assert.doesNotMatch(STRUCTURE, /DELETE\s+FROM/i);
  assert.doesNotMatch(STRUCTURE, /ALTER\s+TABLE\s+(cards|actions|events|poc_)/i);
  for (const match of STRUCTURE.matchAll(/ALTER\s+TABLE\s+obj_\w+\s+ADD\s+COLUMN\s+(\w+)\s+([^;]+);/gi)) {
    assert.doesNotMatch(match[2], /NOT\s+NULL/i, `${match[1]} must be nullable for historical rows`);
  }
  assert.match(STRUCTURE, /UPDATE obj_meta SET v = '0023' WHERE k = 'schema_version';/);
});

test('0023 applies to a 0022 database that already holds objects in the old shape', () => {
  const raw = dbAt('0022');
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0022');

  // Historical rows, written by the pre-0023 code path: a message with only
  // artifact_id/role/text/request_id, and a revision with no request edge.
  const at = '2026-12-01T00:00:00.000Z';
  raw.exec(`INSERT INTO obj_workspaces (id, slug, name, created_at) VALUES ('ws_ken','ken','Ken','${at}')`);
  raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at)
    VALUES ('draft','ws_ken','orbit.artifact','draft','Draft','active','{}',?,?)`).run(at, at);
  raw.prepare(`INSERT INTO obj_revisions (id, object_id, number, content, content_hash, source, actor, created_at, status)
    VALUES ('rev1','draft',1,'# One','hash1','seed','ken',?,'published')`).run(at);
  raw.prepare(`INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at)
    VALUES ('msg_old','ws_ken','orbit.message','msg_old','Old feedback','active',?, ?, ?)`)
    .run(JSON.stringify({ artifact_id: 'draft', role: 'user', text: 'Old feedback', request_id: 'act_old' }), at, at);
  const before = raw.prepare('SELECT COUNT(*) c FROM obj_objects').get().c;

  raw.exec(SQL);

  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0023');
  assert.equal(raw.prepare('SELECT COUNT(*) c FROM obj_objects').get().c, before, 'no row is created or removed');
  assert.equal(raw.prepare('SELECT COUNT(*) c FROM obj_revisions').get().c, 1);

  const legacy = raw.prepare("SELECT * FROM obj_objects WHERE id = 'msg_old'").get();
  assert.equal(JSON.parse(legacy.data_json).text, 'Old feedback');
  for (const name of ['conversation_id', 'conversation_seq', 'message_kind', 'request_id', 'base_revision_id', 'author_id']) {
    assert.equal(legacy[name], null, `${name} stays NULL on a historical row`);
    const column = columns(raw, 'obj_objects').find((c) => c.name === name);
    assert.equal(column.notnull, 0, `${name} is nullable`);
  }
  for (const name of ['request_id', 'message_id', 'request_association']) {
    assert.equal(columns(raw, 'obj_revisions').find((c) => c.name === name).notnull, 0);
  }
  const rev = raw.prepare("SELECT * FROM obj_revisions WHERE id = 'rev1'").get();
  assert.equal(rev.content, '# One');
  assert.equal(rev.request_id, null);
});

test('0023 is idempotent-safe: applying it twice on the shim database is refused, not silently duplicated', () => {
  // The migration file itself is not re-runnable (ALTER ADD COLUMN), which is why
  // the pointer exists. A database already at 0023 must simply never re-run it.
  const db = makeDb();
  // The shim now applies through the newest migration (0025); 0023's pointer is
  // historical. What matters here is that 0023 cannot run twice.
  assert.equal(db.raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0025');
  assert.throws(() => db.raw.exec(SQL), /duplicate column name/i);
});

test('one user message per request is enforced by a partial unique index', () => {
  const db = makeDb();
  const at = new Date().toISOString();
  db.raw.exec(`INSERT INTO obj_workspaces (id, slug, name, created_at) VALUES ('ws_ken','ken','Ken','${at}')`);
  const insert = db.raw.prepare(`INSERT INTO obj_objects
    (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, request_id, message_kind)
    VALUES (?, 'ws_ken', ?, ?, 't', 'active', '{}', ?, ?, ?, ?)`);
  insert.run('m1', 'orbit.message', 'm1', at, at, 'act_1', 'user_feedback');
  assert.throws(
    () => insert.run('m2', 'orbit.message', 'm2', at, at, 'act_1', 'user_feedback'),
    /UNIQUE|constraint/i,
    'a retried write cannot append a second user message for the same request',
  );
  // A different kind for the same request is legitimate (the agent's reply).
  insert.run('m3', 'orbit.message', 'm3', at, at, 'act_1', 'agent_reply');
  // Rows with no request are unaffected by the partial index.
  insert.run('m4', 'orbit.message', 'm4', at, at, null, null);
  insert.run('m5', 'orbit.message', 'm5', at, at, null, null);
  assert.equal(db.raw.prepare("SELECT COUNT(*) c FROM obj_objects WHERE kind = 'orbit.message'").get().c, 4);
});
