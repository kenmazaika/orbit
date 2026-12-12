// Universal object references (card H).
//
// The id a surface hands out is not always the object's primary key: artifacts are
// identified by their external slug, Work sessions by `work_…`, inbox items may
// carry an external id. `/objects/{id}` must resolve the identifier a person can
// actually copy, and it must stay inside the caller's workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { ensureWorkspace, createObject } from '../../worker/objects/service.ts';

import { handleObjectsApi } from '../../worker/objects/api.ts';

const WS = 'ws_resolve';
const OTHER = 'ws_other';

async function stack() {
  const db = makeDb();
  await ensureWorkspace(db, { id: WS, slug: 'resolve', name: 'Resolve' });
  await ensureWorkspace(db, { id: OTHER, slug: 'other', name: 'Other' });
  const principal = { kind: 'user', id: 'u_resolve', workspaceId: WS, scopes: ['user'] };
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };
  const call = async (path, { method = 'GET', body, auth = principal } = {}) => {
    const url = new URL('http://orbit.test/api/v1' + path);
    const req = new Request(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const res = await handleObjectsApi(req, env, url, { authed: Boolean(auth), principal: auth });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
  return { db, principal, call };
}

test('an artifact resolves by its external slug, its id, and its canonical id', async () => {
  const { call } = await stack();
  const created = await call('/objects', { method: 'POST', body: {
    kind: 'orbit.artifact', title: 'Pricing position', externalId: 'pricing-position', data: {},
  } });
  assert.equal(created.status, 201);
  assert.equal(created.json.object.id, 'pricing-position');

  for (const id of ['pricing-position', created.json.object.externalId]) {
    const got = await call(`/objects/${encodeURIComponent(id)}`);
    assert.equal(got.status, 200, `resolve ${id}`);
    assert.equal(got.json.object.id, 'pricing-position');
    assert.equal(got.json.object.kind, 'orbit.artifact');
  }
});

test('a Work session resolves by its public work_ id, not just the row uuid', async () => {
  const { db, principal, call } = await stack();
  const publicId = 'work_abc123def456';
  await createObject(db, principal, {
    kind: 'orbit.work', title: 'Session', externalId: publicId, slug: publicId,
    data: { state: 'working', mode: 'guided' },
  });
  // createObject keeps its own uuid; write the fixture row the way createWork does.
  const got = await call(`/objects/${encodeURIComponent(publicId)}`);
  assert.equal(got.status, 200);
  assert.equal(got.json.object.kind, 'orbit.work');
  assert.equal(got.json.object.title, 'Session');
  assert.ok(got.json.object.id);
});

test('an inbox item resolves by external id and by object id', async () => {
  const { db, principal, call } = await stack();
  const made = await createObject(db, principal, {
    kind: 'orbit.inbox', title: 'Starter observation', externalId: 'setup-starter-observation',
    data: { body: 'Something', actions: ['Ship it'] },
  });
  for (const id of ['setup-starter-observation', made.id]) {
    const got = await call(`/objects/${encodeURIComponent(id)}`);
    assert.equal(got.status, 200, `resolve ${id}`);
    assert.equal(got.json.object.id, made.id);
  }
});

test('unknown and cross-workspace ids fail closed with not_found', async () => {
  const { db, principal, call } = await stack();
  const foreign = await createObject(db, { ...principal, workspaceId: OTHER }, {
    kind: 'orbit.artifact', title: 'Not yours', externalId: 'private-draft', data: {},
  });
  assert.ok(foreign.id);

  const unknown = await call('/objects/does-not-exist');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, 'not_found');

  const crossById = await call(`/objects/${encodeURIComponent(foreign.id)}`);
  assert.equal(crossById.status, 404, 'object uuid from another workspace must not resolve');

  const crossByAlias = await call('/objects/private-draft');
  assert.equal(crossByAlias.status, 404, 'alias from another workspace must not resolve');
});

test('a deleted object stops resolving by any identifier', async () => {
  const { db, principal, call } = await stack();
  const made = await createObject(db, principal, {
    kind: 'orbit.artifact', title: 'Gone', externalId: 'gone-artifact', data: {},
  });
  await db.raw.prepare('UPDATE obj_objects SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), made.id);
  for (const id of ['gone-artifact', made.id]) {
    const got = await call(`/objects/${encodeURIComponent(id)}`);
    assert.equal(got.status, 404, `deleted ${id}`);
  }
});

test('an ambiguous alias is refused rather than guessed', async () => {
  const { db, principal, call } = await stack();
  await createObject(db, principal, { kind: 'orbit.inbox', title: 'One', externalId: 'shared-alias', data: {} });
  await createObject(db, principal, { kind: 'orbit.message', title: 'Two', externalId: 'shared-alias', data: {} });
  const got = await call('/objects/shared-alias');
  assert.equal(got.status, 404);
});
