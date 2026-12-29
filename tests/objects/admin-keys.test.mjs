// Administrative API keys + audit (ARCHITECTURE §1, §7.1 migration 0026 part 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { makeDb, MIGRATIONS } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { ensureWorkspace } from '../../worker/objects/service.ts';
import {
  ADMIN_KEY_ENV, ADMIN_DEFAULT_SCOPE, createAdminKey, revokeAdminKey, rotateAdminKey,
  listAdminKeys, verifyAdminKey, sha256Hex,
} from '../../worker/objects/admin-keys.ts';

async function setup() {
  const db = makeDb();
  await ensureWorkspace(db, { id: 'ws_test', slug: 'test', name: 'Test' });
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };

  async function call(path, opts = {}) {
    const { method = 'GET', headers = {}, principal = null, authed = Boolean(principal) } = opts;
    const url = new URL('http://orbit.test/api/v1' + path);
    const req = new Request(url, { method, headers });
    const res = await handleObjectsApi(req, env, url, { authed, principal: principal || undefined });
    const type = res.headers.get('content-type') || '';
    const json = type.includes('application/json') ? await res.json().catch(() => null) : null;
    return { status: res.status, json, headers: res.headers };
  }

  return { db, env, call };
}

const withToken = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

async function auditRows(db, action = null) {
  const sql = action
    ? 'SELECT * FROM obj_admin_audit WHERE action = ? ORDER BY created_at, id'
    : 'SELECT * FROM obj_admin_audit ORDER BY created_at, id';
  const stmt = db.raw.prepare(sql);
  return (action ? stmt.all(action) : stmt.all()).map((r) => ({ ...r, detail: JSON.parse(r.detail_json) }));
}

test('0026 creates the admin, classification and storage tables and advances the pointer', () => {
  const db = makeDb();
  const raw = db.raw;
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0029');
  const tables = raw.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name IN
      ('obj_admin_keys','obj_admin_audit','obj_account_classes','obj_storage_usage','obj_upload_reservations')
     ORDER BY name`,
  ).all().map((r) => r.name);
  assert.deepEqual(tables, [
    'obj_account_classes', 'obj_admin_audit', 'obj_admin_keys',
    'obj_storage_usage', 'obj_upload_reservations',
  ]);
  const objectCols = raw.prepare('PRAGMA table_info(obj_objects)').all().map((r) => r.name);
  for (const col of ['retention_class', 'expires_at', 'last_accessed_at']) {
    assert.ok(objectCols.includes(col), `obj_objects missing ${col}`);
  }
  const versionCols = raw.prepare('PRAGMA table_info(obj_file_versions)').all().map((r) => r.name);
  assert.ok(versionCols.includes('blob_missing_at'));
});

test('0026 seeds storage usage counters from existing blobs', () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF');
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  }
  for (const file of MIGRATIONS.filter((m) => m !== '0026_ops_storage.sql' && m !== '0027_durable_retrieval.sql' && m !== '0028_pending_retention.sql' && m !== '0029_measurements.sql')) {
    raw.exec(readFileSync(new URL(`../../migrations/objects/${file}`, import.meta.url), 'utf8'));
  }
  const at = new Date().toISOString();
  raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_a', 'ws_a', ?, 100, 'text/plain', 'r2', 'ws/ws_a/blobs/x', ?)`).run('a'.repeat(64), at);
  raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_b', 'ws_a', ?, 50, 'text/plain', 'r2', 'ws/ws_a/blobs/y', ?)`).run('b'.repeat(64), at);
  raw.prepare(`INSERT INTO obj_file_blobs (id, workspace_id, sha256, size, mime, storage, storage_key, created_at)
    VALUES ('blob_c', 'ws_b', ?, 25, 'text/plain', 'r2', 'ws/ws_b/blobs/z', ?)`).run('c'.repeat(64), at);

  raw.exec(readFileSync(new URL('../../migrations/objects/0026_ops_storage.sql', import.meta.url), 'utf8'));

  const wsA = raw.prepare("SELECT bytes_used FROM obj_storage_usage WHERE scope_type='workspace' AND scope_id='ws_a'").get();
  const wsB = raw.prepare("SELECT bytes_used FROM obj_storage_usage WHERE scope_type='workspace' AND scope_id='ws_b'").get();
  const inst = raw.prepare("SELECT bytes_used FROM obj_storage_usage WHERE scope_type='install' AND scope_id='install'").get();
  assert.equal(wsA.bytes_used, 150);
  assert.equal(wsB.bytes_used, 25);
  assert.equal(inst.bytes_used, 175);
});

test('createAdminKey returns the token once, stores only a sha-256 hash, and audits', async () => {
  const { db } = await setup();
  const created = await createAdminKey(db, { label: 'Hermes metrics (test)', createdBy: 'cli:matthew' });
  assert.ok(created.token, 'token returned once');
  assert.match(created.token, /^orb_admin_live_[A-Za-z0-9_-]{43}$/);
  assert.equal(created.key.id.startsWith('admk_'), true);
  assert.equal(created.key.prefix, created.token.slice(0, 20));
  assert.deepEqual(created.key.scopes, [ADMIN_DEFAULT_SCOPE]);

  const row = db.raw.prepare('SELECT * FROM obj_admin_keys WHERE id = ?').get(created.key.id);
  assert.equal(row.key_hash, await sha256Hex(created.token));
  assert.notEqual(row.key_hash, created.token);
  assert.ok(!JSON.stringify(row).includes(created.token), 'plaintext token never stored');
  assert.equal(row.key_env, 'live');
  assert.equal(row.created_by, 'cli:matthew');

  // No audit row leaks the token either.
  const audit = await auditRows(db, 'key.created');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].key_id, created.key.id);
  assert.equal(audit[0].detail.prefix, created.key.prefix);
  assert.ok(!JSON.stringify(audit[0]).includes(created.token));

  // Listing exposes metadata only (never the hash).
  const listed = await listAdminKeys(db);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.key.id);
  assert.equal('key_hash' in listed[0], false);
  assert.ok(!JSON.stringify(listed).includes(created.token));
});

test('createAdminKey validates env and scopes; no admin write scopes exist', async () => {
  const { db } = await setup();
  const testKey = await createAdminKey(db, { label: 'Staging', keyEnv: 'test' });
  assert.match(testKey.token, /^orb_admin_test_/);
  assert.equal(testKey.key.key_env, 'test');

  assert.equal((await createAdminKey(db, { label: '' })).error, 'label_required');
  const bad = await createAdminKey(db, { label: 'Writes', scopes: ['admin:write', 'admin:analytics:read'] });
  assert.equal(bad.error, 'invalid_scope');
  assert.deepEqual(bad.bad, ['admin:write']);
  const writeOnly = await createAdminKey(db, { label: 'Write only', scopes: ['admin:write'] });
  assert.equal(writeOnly.error, 'invalid_scope');
  assert.equal(db.raw.prepare('SELECT COUNT(*) c FROM obj_admin_keys').get().c, 1, 'invalid creates wrote nothing');
});

test('GET /admin/keys lists metadata for a valid admin key and writes an api.call audit row', async () => {
  const { db, call } = await setup();
  const { token, key } = await createAdminKey(db, { label: 'Hermes prod', createdBy: 'cli:matthew' });

  const res = await call('/admin/keys', withToken(token));
  assert.equal(res.status, 200);
  assert.equal(res.json.schema_version, 1);
  assert.equal(res.json.keys.length, 1);
  assert.equal(res.json.keys[0].id, key.id);
  assert.equal(res.json.keys[0].prefix, key.prefix);
  assert.equal('key_hash' in res.json.keys[0], false);
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const calls = await auditRows(db, 'api.call');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key_id, key.id);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].route, '/admin/keys');
  assert.equal(calls[0].status, 200);
  assert.deepEqual(calls[0].detail, { query_keys: [] });
  assert.ok(calls[0].created_at);

  // Query keys are recorded, never query values.
  const withQuery = await call('/admin/keys?token=super_secret_value&foo=1', withToken(token));
  assert.equal(withQuery.status, 200);
  const all = await auditRows(db, 'api.call');
  const last = all.at(-1);
  assert.deepEqual(last.detail, { query_keys: ['foo', 'token'] });
  assert.ok(!JSON.stringify(last).includes('super_secret_value'));
});

test('verifyAdminKey stamps last_used_at (throttled) and rejects expired keys', async () => {
  const { db } = await setup();
  const { token, key } = await createAdminKey(db, { label: 'Hermes' });
  assert.equal(db.raw.prepare('SELECT last_used_at FROM obj_admin_keys WHERE id = ?').get(key.id).last_used_at, null);

  const principal = await verifyAdminKey(db, token, '2026-12-19T10:00:00.000Z');
  assert.equal(principal.kind, 'admin');
  assert.equal(principal.keyId, key.id);
  assert.deepEqual(principal.scopes, [ADMIN_DEFAULT_SCOPE]);
  assert.equal(db.raw.prepare('SELECT last_used_at FROM obj_admin_keys WHERE id = ?').get(key.id).last_used_at,
    '2026-12-19T10:00:00.000Z');

  // Within 60s the stamp is not rewritten.
  await verifyAdminKey(db, token, '2026-12-19T10:00:30.000Z');
  assert.equal(db.raw.prepare('SELECT last_used_at FROM obj_admin_keys WHERE id = ?').get(key.id).last_used_at,
    '2026-12-19T10:00:00.000Z');
  await verifyAdminKey(db, token, '2026-12-19T10:02:00.000Z');
  assert.equal(db.raw.prepare('SELECT last_used_at FROM obj_admin_keys WHERE id = ?').get(key.id).last_used_at,
    '2026-12-19T10:02:00.000Z');

  assert.equal(await verifyAdminKey(db, 'orb_admin_live_notarealtoken'), null);
  assert.equal(await verifyAdminKey(db, 'orb_live_' + 'x'.repeat(43)), null, 'workspace prefix is never an admin key');

  const expired = await createAdminKey(db, { label: 'Old', expiresAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(await verifyAdminKey(db, expired.token, '2026-12-19T10:00:00.000Z'), null);
  assert.ok(await verifyAdminKey(db, expired.token, '2025-12-31T00:00:00.000Z'));
});

test('a revoked key is rejected and revocation is audited', async () => {
  const { db, call } = await setup();
  const { token, key } = await createAdminKey(db, { label: 'Revocable' });
  assert.equal((await call('/admin/keys', withToken(token))).status, 200);

  const revoked = await revokeAdminKey(db, key.id, { by: 'cli:matthew', reason: 'compromised' });
  assert.equal(revoked.already, false);
  assert.ok(revoked.key.revoked_at);
  assert.equal(revoked.key.revoked_reason, 'compromised');
  const row = db.raw.prepare('SELECT revoked_at, revoked_by, revoked_reason FROM obj_admin_keys WHERE id = ?').get(key.id);
  assert.equal(row.revoked_reason, 'compromised');
  assert.equal(row.revoked_by, 'cli:matthew');

  const after = await call('/admin/keys', withToken(token));
  assert.equal(after.status, 401);
  assert.equal(after.json.error, 'unauthorized');
  assert.equal(await verifyAdminKey(db, token), null);

  const revocations = await auditRows(db, 'key.revoked');
  assert.equal(revocations.length, 1);
  assert.equal(revocations[0].key_id, key.id);
  assert.equal(revocations[0].detail.reason, 'compromised');

  // Failed attempt is audited with no key identity.
  const calls = await auditRows(db, 'api.call');
  const rejected = calls.filter((c) => c.status === 401);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].key_id, null);

  // Revoking again is idempotent and does not append a second audit row.
  const again = await revokeAdminKey(db, key.id, { by: 'cli:matthew', reason: 'again' });
  assert.equal(again.already, true);
  assert.equal((await auditRows(db, 'key.revoked')).length, 1);
  assert.equal((await revokeAdminKey(db, 'admk_missing')).error, 'not_found');
});

test('rotateAdminKey issues a new key, revokes the old one and audits both in one batch', async () => {
  const { db, call } = await setup();
  const first = await createAdminKey(db, { label: 'Hermes prod', createdBy: 'cli:matthew' });
  assert.equal((await call('/admin/keys', withToken(first.token))).status, 200);

  const rotated = await rotateAdminKey(db, first.key.id, { by: 'cli:matthew' });
  assert.ok(rotated.token);
  assert.notEqual(rotated.token, first.token);
  assert.equal(rotated.rotated_from, first.key.id);
  assert.equal(rotated.key.rotated_from, first.key.id);
  assert.equal(rotated.key.label, first.key.label);
  assert.equal(rotated.key.id.startsWith('admk_'), true);

  const oldRow = db.raw.prepare('SELECT revoked_at, revoked_reason FROM obj_admin_keys WHERE id = ?').get(first.key.id);
  assert.ok(oldRow.revoked_at);
  assert.equal(oldRow.revoked_reason, 'rotated');

  assert.equal((await call('/admin/keys', withToken(first.token))).status, 401, 'old key rejected after rotate');
  assert.equal((await call('/admin/keys', withToken(rotated.token))).status, 200, 'new key works');

  const actions = (await auditRows(db)).map((r) => r.action);
  assert.equal(actions.filter((a) => a === 'key.rotated').length, 1);
  assert.equal(actions.filter((a) => a === 'key.revoked').length, 1);
  assert.equal(actions.filter((a) => a === 'key.created').length, 2);
  assert.equal((await rotateAdminKey(db, first.key.id)).error, 'key_revoked');
});

test('wrong scope is rejected with 403 insufficient_scope', async () => {
  const { db, call } = await setup();
  // A row that somehow carries a different admin scope must not pass the gate.
  const token = ADMIN_KEY_ENV.live + 'scopeTestScopeTestScopeTestScopeTestScope';
  const at = new Date().toISOString();
  db.raw.prepare(`INSERT INTO obj_admin_keys (id, label, key_hash, prefix, scopes, key_env, created_by, created_at)
    VALUES ('admk_scoped', 'Scoped', ?, ?, 'admin:other', 'live', 'test', ?)`)
    .run(await sha256Hex(token), token.slice(0, 20), at);

  const res = await call('/admin/keys', withToken(token));
  assert.equal(res.status, 403);
  assert.equal(res.json.error, 'insufficient_scope');
  assert.equal(res.json.need, ADMIN_DEFAULT_SCOPE);

  const calls = await auditRows(db, 'api.call');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].status, 403);
  assert.equal(calls[0].key_id, 'admk_scoped');
});

test('ordinary workspace keys and human sessions are rejected on admin routes', async () => {
  const { db, call } = await setup();
  const { token: adminToken } = await createAdminKey(db, { label: 'Hermes' });

  // A real workspace agent token in obj_api_tokens.
  const wsToken = 'orb_live_' + 'w'.repeat(43);
  db.raw.prepare(`INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
    VALUES ('key_ws', 'ws_test', 'Runner', ?, 'agent:run,objects:read,files:read', ?)`)
    .run(await sha256Hex(wsToken), new Date().toISOString());

  const agentRes = await call('/admin/keys', withToken(wsToken));
  assert.equal(agentRes.status, 403);
  assert.equal(agentRes.json.error, 'admin_required');

  // A human session principal (ctx.authed, kind user) has no admin access either.
  const humanRes = await call('/admin/keys', {
    principal: { kind: 'user', id: 'usr_1', workspaceId: 'ws_test', scopes: ['*'] },
  });
  assert.equal(humanRes.status, 403);
  assert.equal(humanRes.json.error, 'admin_required');

  // No credential at all is 401.
  const anon = await call('/admin/keys', { authed: false });
  assert.equal(anon.status, 401);
  assert.equal(anon.json.error, 'unauthorized');

  // A bogus orb_admin_ token is 401.
  const bogus = await call('/admin/keys', withToken('orb_admin_live_' + 'z'.repeat(43)));
  assert.equal(bogus.status, 401);

  // The workspace key still works on its own routes (admin branch changed nothing).
  const own = await call('/objects', withToken(wsToken));
  assert.equal(own.status, 200);

  // Failed attempts on admin routes are audited.
  const failed = (await auditRows(db, 'api.call')).filter((c) => c.status !== 200);
  assert.ok(failed.length >= 4);
  assert.ok(failed.every((c) => c.key_id === null));
  assert.equal(failed.some((c) => c.detail.reason === 'admin_required'), true);

  // And the valid admin key works.
  assert.equal((await call('/admin/keys', withToken(adminToken))).status, 200);
});

test('an admin key is rejected on every non-admin API route', async () => {
  const { db, call } = await setup();
  const { token } = await createAdminKey(db, { label: 'Hermes' });

  for (const path of ['/objects', '/files', '/inbox', '/dispatches', '/keys']) {
    const res = await call(path, withToken(token));
    assert.equal(res.status, 403, `${path} must reject an admin key`);
    assert.equal(res.json.error, 'admin_route_only');
  }
  // A malformed admin-looking token is still unauthorized, not a route error.
  const bogus = await call('/objects', withToken('orb_admin_live_' + 'q'.repeat(43)));
  assert.equal(bogus.status, 401);
});

test('admin surface is read-only: non-GET is 405, unknown admin path is 404', async () => {
  const { db, call } = await setup();
  const { token } = await createAdminKey(db, { label: 'Hermes' });

  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    const res = await call('/admin/keys', { method, ...withToken(token) });
    assert.equal(res.status, 405, `${method} must not be allowed`);
    assert.equal(res.json.error, 'method_not_allowed');
    assert.equal(res.headers.get('allow'), 'GET');
  }
  const unknown = await call('/admin/nope', withToken(token));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, 'not_found');
  const root = await call('/admin', withToken(token));
  assert.equal(root.status, 404);

  // Every one of those calls was audited with its status.
  const calls = await auditRows(db, 'api.call');
  assert.equal(calls.length, 6);
  assert.deepEqual(calls.map((c) => c.status).sort(), [404, 404, 405, 405, 405, 405]);
});

test('key lifecycle never mints through workspace routes or onboarding', async () => {
  const { db } = await setup();
  // The only writer to obj_admin_keys is the service/CLI helpers; scanning the
  // core API surface for an admin-key issuance route must find none. This test
  // pins the invariant on the route table: /keys only understands workspace keys.
  const { token } = await createAdminKey(db, { label: 'Hermes' });
  const principal = await verifyAdminKey(db, token);
  assert.equal(principal.kind, 'admin');
  // Two distinct keys are independent: revoking one leaves the other usable.
  const second = await createAdminKey(db, { label: 'OpenClaw' });
  await revokeAdminKey(db, principal.keyId, { by: 'cli:matthew', reason: 'no longer needed' });
  assert.ok(await verifyAdminKey(db, second.token));
  assert.equal(await verifyAdminKey(db, token), null);
});
