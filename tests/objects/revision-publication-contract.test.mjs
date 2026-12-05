// The bridge publishes through POST /objects/:id/revisions. These drive that exact
// route (real handler, in-memory D1) so the contract is proven at the boundary the
// incident crossed, not only in the service function.
//
// Incident: V2 was a substantive 19,158-byte CLI revision; V3 was a 20-byte automatic
// write that sent no base. An omitted base means "whatever is current", so the stale
// write won. Now the automatic writer must send the base it read *before* the turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createObject, createRevision } from '../../worker/objects/service.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const user = userPrincipal();
const env = (db) => ({ ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' });

async function api(db, method, path, body) {
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), {
    authed: true, principal: user,
  });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: await response.json() };
}

async function seeded() {
  const db = makeDb();
  await ensureWorkspace(db);
  const object = await createObject(db, user, {
    kind: 'orbit.artifact', title: 'Module 4 facilitator guide', externalId: 'work-work_4484f6',
  });
  const v1 = await createRevision(db, user, object.id, {
    content: '# Module 4 guide\n\nFirst draft.\n', source: 'agent',
  });
  return { db, id: object.id, v1: v1.revision };
}

const revisionsOf = async (db, id) => (await api(db, 'GET', `/objects/${encodeURIComponent(id)}/revisions`)).data.revisions;
const currentOf = async (db, id) => (await api(db, 'GET', `/objects/${encodeURIComponent(id)}`)).data.object.currentRevisionId;

test('the objects route accepts an idempotent revision id and reports the duplicate', async () => {
  const { db, id, v1 } = await seeded();
  const path = `/objects/${encodeURIComponent(id)}/revisions`;
  const body = { id: 'revision_work_act_1', content: '# V2\n\nSubstantive.\n', source: 'agent', expectedRevisionId: v1.id };

  const first = await api(db, 'POST', path, body);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.duplicate, false);
  assert.equal(first.data.revision.number, 2);

  const retry = await api(db, 'POST', path, body);
  assert.equal(retry.status, 201);
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.revision.id, first.data.revision.id, 'the retry must resolve to the same revision');
  assert.deepEqual((await revisionsOf(db, id)).map((r) => r.number), [1, 2], 'the retry appended a version');
});

test('an empty body is a typed 400 and the current revision is untouched', async () => {
  const { db, id, v1 } = await seeded();
  const path = `/objects/${encodeURIComponent(id)}/revisions`;
  for (const content of ['', '  \n\t']) {
    const res = await api(db, 'POST', path, { content, source: 'agent', expectedRevisionId: v1.id });
    assert.equal(res.status, 400, JSON.stringify(res.data));
    assert.equal(res.data.error, 'empty_content');
  }
  assert.equal(await currentOf(db, id), v1.id);
  assert.deepEqual((await revisionsOf(db, id)).map((r) => r.number), [1]);
});

test('the incident replay: a stale automatic write cannot replace the explicit revision', async () => {
  const { db, id, v1 } = await seeded();
  const path = `/objects/${encodeURIComponent(id)}/revisions`;

  // The agent's explicit CLI revision. It read V1.
  const explicit = await api(db, 'POST', path, {
    content: '# Module 4 guide\n\n' + 'Facilitator notes. '.repeat(1000),
    source: 'cli', expectedRevisionId: v1.id,
  });
  assert.equal(explicit.status, 201, JSON.stringify(explicit.data));
  const v2 = explicit.data.revision;

  // The automatic Work completion still holds the base it read BEFORE the turn: V1.
  // (Before the fix it sent no base at all and this write became current.)
  const automatic = await api(db, 'POST', path, {
    id: 'revision_work_act_1',
    content: 'PLACEHOLDER_SEE_FILE',
    source: 'agent',
    expectedRevisionId: v1.id,
  });
  assert.equal(automatic.status, 409, JSON.stringify(automatic.data));
  assert.equal(automatic.data.error, 'conflict');
  assert.equal(automatic.data.currentRevisionId, v2.id);

  assert.equal(await currentOf(db, id), v2.id, 'the explicit revision must stay current');
  assert.deepEqual((await revisionsOf(db, id)).map((r) => r.number), [1, 2]);
  const current = await api(db, 'GET', `/revisions/${encodeURIComponent(v2.id)}`);
  assert.ok(String(current.data.content).length > 1000, 'the substantive body is what the artifact holds');
});

test('an automatic write with no explicit revision in the turn is published once', async () => {
  const { db, id, v1 } = await seeded();
  const path = `/objects/${encodeURIComponent(id)}/revisions`;
  const res = await api(db, 'POST', path, {
    id: 'revision_work_act_2', content: 'Done — tightened section 2.', source: 'agent', expectedRevisionId: v1.id,
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.revision.number, 2);
  assert.equal(await currentOf(db, id), res.data.revision.id);
});

test('a legitimate short revision is not refused by a length rule', async () => {
  const { db, id, v1 } = await seeded();
  const res = await api(db, 'POST', `/objects/${encodeURIComponent(id)}/revisions`, {
    content: 'OK', source: 'cli', expectedRevisionId: v1.id,
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
});

test('a stale explicit write is refused and names the current revision', async () => {
  const { db, id, v1 } = await seeded();
  const path = `/objects/${encodeURIComponent(id)}/revisions`;
  const v2 = await api(db, 'POST', path, { content: '# V2\n', source: 'cli', expectedRevisionId: v1.id });
  assert.equal(v2.status, 201);
  const stale = await api(db, 'POST', path, { content: '# stale\n', source: 'cli', expectedRevisionId: v1.id });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error, 'conflict');
  assert.equal(stale.data.currentRevisionId, v2.data.revision.id);
  assert.deepEqual((await revisionsOf(db, id)).map((r) => r.number), [1, 2]);
});
