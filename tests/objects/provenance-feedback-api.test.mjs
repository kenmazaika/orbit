// Boundary tests for the provenance, feedback-rating and behavior routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createObject, createRevision } from '../../worker/objects/service.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const user = userPrincipal();
const BRIDGE = 'bridge-token';
const HASH = `sha256:${'a'.repeat(64)}`;

function env(db) {
  return { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE };
}

async function api(db, method, path, body, { agent = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (agent) headers.authorization = `Bearer ${BRIDGE}`;
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), {
    authed: true, principal: user,
  });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: await response.json() };
}

function provenance(overrides = {}) {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_document-review',
    installation_id: `wfinst_${'b'.repeat(32)}`,
    execution_id: 'wfexec_1234abcd',
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'deepseek/deepseek-v4-flash', provider: 'deepseek' },
    generated_at: '2026-12-05T18:22:04.118Z',
    source_refs: [],
    dataset_classification: { origin: 'organic', label_kind: 'unknown' },
    ...overrides,
  };
}

async function seeded() {
  const db = makeDb();
  await ensureWorkspace(db);
  const object = await createObject(db, user, { kind: 'orbit.artifact', title: 'Draft', externalId: 'draft' });
  await createRevision(db, user, object.id, { content: '# One', source: 'seed' });
  return { db, id: object.id };
}

test('a workflow revision without provenance is refused at the HTTP boundary', async () => {
  const { db, id } = await seeded();
  const refused = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Two', source: 'workflow', expectedRevisionId: null,
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, 'provenance_required');

  const invalid = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Two', source: 'workflow',
    provenance: provenance({ local_context: { ref: '/etc/passwd', hash: HASH, bytes: 1, redacted: true } }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'invalid_provenance');

  const accepted = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Two', source: 'workflow', provenance: provenance(),
  });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.data.revision.provenanceState, 'full');

  const read = await api(db, 'GET', `/objects/${id}/provenance`);
  assert.equal(read.status, 200);
  assert.equal(read.data.provenanceState, 'full');
  assert.equal(read.data.provenance.workflow_definition_id, 'wfdef_document-review');
  assert.ok(Array.isArray(read.data.unknowns));

  const object = await api(db, 'GET', `/objects/${id}`);
  assert.equal(object.data.object.provenanceState, 'full');
});

test('feedback tag catalog and ratings are reachable; agents cannot rate', async () => {
  const { db, id } = await seeded();
  const tags = await api(db, 'GET', '/feedback/tags');
  assert.equal(tags.status, 200);
  assert.equal(tags.data.version, 'feedback_tags/v1');
  assert.ok(tags.data.tags.some((tag) => tag.id === 'fb.usefulness.useful'));

  const revision = await api(db, 'GET', `/objects/${id}/revisions`);
  const revisionId = revision.data.revisions[0].id;

  const unknown = await api(db, 'POST', '/feedback/ratings', {
    targetRevisionId: revisionId, tags: ['fb.nope'], idempotencyKey: 'tag',
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error, 'unknown_tag');

  const refused = await api(db, 'POST', '/feedback/ratings', {
    targetRevisionId: revisionId, tags: ['fb.usefulness.useful'], idempotencyKey: 'agent',
  }, { agent: true });
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error, 'human_only');

  const created = await api(db, 'POST', '/feedback/ratings', {
    targetRevisionId: revisionId, tags: ['fb.usefulness.useful'], idempotencyKey: 'human',
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.rating.target_revision_id, revisionId);

  const list = await api(db, 'GET', `/feedback/ratings?targetRevisionId=${encodeURIComponent(revisionId)}`);
  assert.equal(list.data.ratings.length, 1);
});

test('behavior is recorded as observation, not as a rating', async () => {
  const { db, id } = await seeded();
  const catalog = await api(db, 'GET', '/behavior');
  assert.equal(catalog.data.assertions.mark_as_read_is_not_negative, true);

  const recorded = await api(db, 'POST', `/objects/${id}/behavior`, { signal: 'marked_read', source: 'inbox-ui' });
  assert.equal(recorded.status, 201);
  assert.equal(recorded.data.event.label_kind, 'behavioral-observation');
  assert.equal(recorded.data.event.is_preference_label, false);

  const events = await api(db, 'GET', `/objects/${id}/behavior`);
  assert.equal(events.data.events.length, 1);
  const ratings = await api(db, 'GET', `/feedback/ratings?targetObjectId=${encodeURIComponent(id)}`);
  assert.equal(ratings.data.ratings.length, 0, 'mark-as-read did not create a rating');
});

test('ratings and evaluation records cannot be forged or edited through generic object routes', async () => {
  const { db, id } = await seeded();
  const forged = await api(db, 'POST', '/objects', {
    kind: 'orbit.feedback_rating', title: 'Forged',
    data: { target_object_id: id, tags: ['fb.usefulness.useful'] },
  });
  assert.equal(forged.status, 403);
  assert.equal(forged.data.error, 'use_dedicated_route');

  const revision = await api(db, 'GET', `/objects/${id}/revisions`);
  const rating = await api(db, 'POST', '/feedback/ratings', {
    targetRevisionId: revision.data.revisions[0].id, tags: ['fb.usefulness.useful'], idempotencyKey: 'rat',
  });
  assert.equal(rating.status, 201);
  const patch = await api(db, 'PATCH', `/objects/${rating.data.rating.id}`, { data: { tags: ['fb.usefulness.not_useful'] } });
  assert.equal(patch.status, 409);
  assert.equal(patch.data.error, 'immutable_object');

  const revisionAttempt = await api(db, 'POST', `/objects/${rating.data.rating.id}/revisions`, {
    content: 'forged revision', source: 'feedback',
  });
  assert.equal(revisionAttempt.status, 409);
  assert.equal(revisionAttempt.data.error, 'immutable_object');

  const agentRead = await api(db, 'GET', '/feedback/ratings', undefined, { agent: true });
  assert.equal(agentRead.status, 403);
  assert.equal(agentRead.data.error, 'human_only');
});

test('dispatch_read is a human-session observation on a published dispatch only, and is idempotent', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const catalog = await api(db, 'GET', '/behavior');
  assert.ok(catalog.data.signals.dispatch_read, 'dispatch_read is a documented behavioral signal');
  assert.match(catalog.data.signals.dispatch_read.does_not_mean, /attention|endorsement/i);

  // Draft dispatch: a read is not accepted until it is published.
  const made = await api(db, 'POST', '/dispatches', {
    slug: 's07-read-test', title: 'Read me', summary: 'S', content: '# Read me',
  });
  assert.equal(made.status, 201);
  const id = made.data.dispatch.id;
  const draftRead = await api(db, 'POST', `/objects/${id}/behavior`, { signal: 'dispatch_read', source: 'orbit-feed' });
  assert.equal(draftRead.status, 404);
  assert.equal(draftRead.data.error, 'unknown_object');

  const published = await api(db, 'POST', '/dispatches/s07-read-test/publish', {});
  assert.equal(published.status, 200);

  // An agent/bridge principal can never record a read, even on a published dispatch.
  const agentRead = await api(db, 'POST', `/objects/${id}/behavior`, { signal: 'dispatch_read', source: 'orbit-feed' }, { agent: true });
  assert.equal(agentRead.status, 403);
  assert.equal(agentRead.data.error, 'human_only');

  // A signed-in human session records one raw observation, never a rating.
  const key = `dispatch-read:${id}:session-1`;
  const first = await api(db, 'POST', `/objects/${id}/behavior`, { signal: 'dispatch_read', source: 'orbit-feed', idempotencyKey: key });
  assert.equal(first.status, 201);
  assert.equal(first.data.event.type, 'behavior.dispatch_read');
  assert.equal(first.data.event.label_kind, 'behavioral-observation');
  assert.equal(first.data.event.is_preference_label, false);

  // Retrying the same session key is a no-op (ON CONFLICT DO NOTHING on the event id).
  const second = await api(db, 'POST', `/objects/${id}/behavior`, { signal: 'dispatch_read', source: 'orbit-feed', idempotencyKey: key });
  assert.equal(second.status, 201);
  assert.equal(second.data.event.id, first.data.event.id);

  // A different session records a second observation (the honest unit is a session).
  const nextSession = await api(db, 'POST', `/objects/${id}/behavior`, { signal: 'dispatch_read', source: 'orbit-feed', idempotencyKey: `dispatch-read:${id}:session-2` });
  assert.equal(nextSession.status, 201);
  assert.notEqual(nextSession.data.event.id, first.data.event.id);

  const events = await api(db, 'GET', `/objects/${id}/behavior?signal=dispatch_read`);
  assert.equal(events.data.events.length, 2);
  assert.ok(events.data.events.every((e) => e.label_kind === 'behavioral-observation'));
  const ratings = await api(db, 'GET', `/feedback/ratings?targetObjectId=${encodeURIComponent(id)}`);
  assert.equal(ratings.data.ratings.length, 0, 'a read never creates a rating');

  // A missing object id is still refused as before.
  const missing = await api(db, 'POST', '/objects/does-not-exist/behavior', { signal: 'dispatch_read' });
  assert.equal(missing.status, 404);
});
