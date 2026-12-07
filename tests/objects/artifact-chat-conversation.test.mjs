// Artifact conversation contract (card E): the original message the person
// submitted, the agent's response, failure/retry, attachments, repeated turns,
// Work-originated and independently-created artifacts, later agent retrieval,
// and workspace isolation.
//
// These are the server-side invariants the Artifact chat pane renders. The
// rendered browser behaviour is covered separately in
// tests/browser/artifact-chat.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, addAsset,
  artifactState, submitFeedback, claimAction, completeAction, failAction,
  listActions,
} from '../../worker/objects/service.ts';
import { queueForBridge } from '../../worker/objects/migrate.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const user = userPrincipal();
const BRIDGE = 'bridge-token';

function env(db) {
  return { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE };
}

async function api(db, method, path, body, principal = user, extraHeaders = {}) {
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), {
    authed: true, principal,
  });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: await response.json() };
}

async function artifact({ externalId = 'chat-fixture', title = 'Chat fixture', content = '# Chat fixture\n\nOne paragraph.' } = {}) {
  const db = makeDb();
  await ensureWorkspace(db);
  const object = await createObject(db, user, {
    kind: 'orbit.artifact', title, externalId,
    data: { canonical_path: `drafts/${externalId}.md` },
  });
  const rev = await createRevision(db, user, object.id, { content, source: 'seed' });
  return { db, object, revision: rev.revision };
}

const messages = (state) => state.events.filter((e) => e.role === 'user');

test('the exact original text is persisted and returned with its request id', async () => {
  const { db, object, revision } = await artifact();
  const text = 'Keep the opening line — it earns the next one.\n\nAlso fix the “quoted” dash.  ';
  const res = await submitFeedback(db, user, object.externalId, {
    text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'exact-1',
  });
  assert.equal(res.ok, true);
  assert.equal(res.requestId.length > 0, true);

  const state = await artifactState(db, user, object.externalId);
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].role, 'user');
  assert.equal(state.events[0].text, text, 'the stored message is byte-for-byte what the person wrote');
  assert.equal(state.events[0].request_id, res.requestId, 'the message is associated with its agent action');
});

test('a reload (a fresh read) still shows the original message', async () => {
  const { db, object, revision } = await artifact();
  const text = 'Survive a refresh.';
  await submitFeedback(db, user, object.externalId, {
    text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'reload-1',
  });
  // A browser reload goes through the HTTP API, not the same object graph.
  const first = await api(db, 'GET', `/artifacts/${object.externalId}`);
  const second = await api(db, 'GET', `/artifacts/${object.externalId}`);
  assert.equal(first.data.events[0].text, text);
  assert.deepEqual(second.data.events, first.data.events);
  assert.equal(second.data.events[0].request_id, first.data.events[0].request_id);
});

test('the message survives a new revision', async () => {
  const { db, object, revision } = await artifact();
  const text = 'This correction must outlive the revision it was about.';
  await submitFeedback(db, user, object.externalId, {
    text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'revise-1',
  });
  await createRevision(db, user, object.id, {
    content: '# Chat fixture\n\nOne paragraph, revised.', source: 'agent',
    expectedRevisionId: revision.id,
  });
  const state = await artifactState(db, user, object.externalId);
  assert.equal(state.currentNumber, 2);
  assert.equal(messages(state)[0].text, text);
});

test('the agent response lands in the same conversation as the request', async () => {
  const { db, object, revision } = await artifact();
  const res = await submitFeedback(db, user, object.externalId, {
    text: 'Tighten the middle.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'assoc-1',
  });
  const claim = await claimAction(db, user, res.requestId, 'bridge-a');
  assert.equal(claim.ok, true);
  await completeAction(db, user, res.requestId, {
    reply: 'Tightened the middle and cut the second aside.', revisionId: revision.id, token: claim.token,
  });

  const state = await artifactState(db, user, object.externalId);
  const agent = state.events.filter((e) => e.role === 'agent');
  assert.equal(agent.length, 1);
  assert.equal(agent[0].request_id, res.requestId, 'the reply points at the same request as the message');
  assert.equal(agent[0].text, 'Tightened the middle and cut the second aside.');
  assert.equal(state.events[0].request_id, res.requestId);
  assert.equal(state.lastRequest.id, res.requestId);
  assert.equal(state.lastRequest.revision_id, revision.id, 'the result revision is associated with the interaction');
});

test('the bridge-published revision is associated with the request at the HTTP boundary', async () => {
  const { db, object, revision } = await artifact();
  const res = await submitFeedback(db, user, object.externalId, {
    text: 'Bridge path: add a line.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'bridge-assoc-1',
  });
  const auth = { authorization: `Bearer ${BRIDGE}` };
  const claim = await api(db, 'POST', `/agent/actions/${res.requestId}/claim`, { worker: 'bridge' }, user, auth);
  assert.equal(claim.status, 200);
  const token = claim.data.token;

  // The bridge publishes the revision with a deterministic id, then reports it.
  const revId = `revision_action_${res.requestId}`;
  const published = await api(db, 'POST', `/artifacts/${object.externalId}/revisions`, {
    id: revId, content: '# Chat fixture\n\nOne paragraph. Added line.', source: 'feedback',
    expectedRevisionId: revision.id,
  }, user, auth);
  assert.equal(published.status, 201);

  const done = await api(db, 'POST', `/agent/actions/${res.requestId}/complete`, {
    reply: 'Added the line.', revisionId: revId, token,
  }, user, auth);
  assert.equal(done.status, 200);

  const state = await artifactState(db, user, object.externalId);
  assert.equal(state.currentRevisionId, revId);
  assert.equal(state.lastRequest.id, res.requestId);
  assert.equal(state.lastRequest.revision_id, revId, 'the completed request names the revision it produced');
  const agent = state.events.filter((e) => e.role === 'agent');
  assert.equal(agent.length, 1);
  assert.equal(agent[0].request_id, res.requestId);
});

test('a failed agent run preserves the person message and its request', async () => {
  const { db, object, revision } = await artifact();
  const text = 'Do not lose this when the agent dies.';
  const res = await submitFeedback(db, user, object.externalId, {
    text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'fail-1',
  });
  const claim = await claimAction(db, user, res.requestId, 'bridge-a');
  const failed = await failAction(db, user, res.requestId, 'agent quota exhausted', false, claim.token);
  assert.equal(failed.status, 'failed');

  const state = await artifactState(db, user, object.externalId);
  assert.equal(messages(state).length, 1);
  assert.equal(messages(state)[0].text, text);
  assert.equal(state.lastRequest.status, 'failed');
  assert.equal(state.lastRequest.error, 'agent quota exhausted');
});

test('retrying a failed request does not duplicate the conversation', async () => {
  const { db, object, revision } = await artifact();
  const text = 'Retry me, exactly once.';
  const first = await submitFeedback(db, user, object.externalId, {
    text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'retry-1',
  });
  const claim = await claimAction(db, user, first.requestId, 'bridge-a');
  await failAction(db, user, first.requestId, 'agent crashed', false, claim.token);

  // The UI retries by re-POSTing the same idempotency key.
  const retry = await submitFeedback(db, user, object.externalId, {
    text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'retry-1',
  });
  assert.equal(retry.ok, true);
  // Integrated conversation model (card D): the retry is a NEW action reusing the
  // same message row, so the request that produced the failed attempt stays in
  // history while the retried attempt owns its own claimable action.
  assert.notEqual(retry.requestId, first.requestId);
  assert.equal(retry.duplicate, false);

  const state = await artifactState(db, user, object.externalId);
  assert.equal(messages(state).length, 1, 'one message, not two');
  assert.equal(messages(state)[0].text, text);
  assert.equal(messages(state)[0].request_id, first.requestId, 'the message keeps its original request');
  assert.equal(state.activeRequest.id, retry.requestId, 'the retried request is the live one');
  const retried = await claimAction(db, user, retry.requestId, 'bridge-b');
  assert.equal(retried.ok, true, 'a manual retry starts a fresh attempt budget');
});

test('a duplicate submit while the request is live is reported, not written twice', async () => {
  const { db, object, revision } = await artifact();
  const body = { text: 'Double click.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'dupe-1' };
  const first = await submitFeedback(db, user, object.externalId, body);
  const again = await submitFeedback(db, user, object.externalId, body);
  assert.equal(again.duplicate, true);
  assert.equal(again.requestId, first.requestId);
  const state = await artifactState(db, user, object.externalId);
  assert.equal(messages(state).length, 1);
});

test('multiple successive messages stay in order and each keeps its own request', async () => {
  const { db, object, revision } = await artifact();
  const one = await submitFeedback(db, user, object.externalId, {
    text: 'First: fix the headline.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'seq-1',
  });
  const v2 = await createRevision(db, user, object.id, {
    content: '# Chat fixture\n\nOne paragraph. Headline fixed.', source: 'agent',
    expectedRevisionId: revision.id,
  });
  const two = await submitFeedback(db, user, object.externalId, {
    text: 'Second: shorten the close.', kind: 'feedback', baseRevisionId: v2.revision.id, idempotencyKey: 'seq-2',
  });
  const state = await artifactState(db, user, object.externalId);
  assert.deepEqual(messages(state).map((m) => m.text), ['First: fix the headline.', 'Second: shorten the close.']);
  assert.deepEqual(messages(state).map((m) => m.request_id), [one.requestId, two.requestId]);
});

test('feedback with attachments keeps the image with the message that carried it', async () => {
  const { db, object, revision } = await artifact();
  const asset = await addAsset(db, user, object.externalId, {
    filename: 'reference-note.png', mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]),
  });
  const res = await submitFeedback(db, user, object.externalId, {
    text: 'Use this screenshot as the reference.', kind: 'feedback',
    baseRevisionId: revision.id, idempotencyKey: 'att-1', imageIds: [asset.id],
  });
  let state = await artifactState(db, user, object.externalId);
  const image = state.images.find((i) => i.id === asset.id);
  assert.ok(image, 'the attached image is still listed');
  assert.equal(image.request_id, res.requestId, 'the image is attributed to the request message');
  assert.equal(image.filename, 'reference-note.png');

  // The next turn attaches a different image; the first is already accounted for,
  // so the UI only offers unassigned images.
  const asset2 = await addAsset(db, user, object.externalId, {
    filename: 'second.png', mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]),
  });
  await submitFeedback(db, user, object.externalId, {
    text: 'Now this one.', kind: 'feedback',
    baseRevisionId: revision.id, idempotencyKey: 'att-2', imageIds: [asset2.id],
  });
  state = await artifactState(db, user, object.externalId);
  assert.equal(messages(state).length, 2, 'two messages');
  assert.equal(state.images.filter((i) => i.request_id === res.requestId).length, 1);
  assert.equal(state.images.filter((i) => i.request_id).length, 2);
});

test('a Work-originated artifact keeps the same conversation contract', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const work = await api(db, 'POST', '/work', { message: 'Draft a short note about the launch.', title: 'Launch note' });
  assert.equal(work.status, 201);
  const workRef = work.data.work?.id || work.data.work?.external_id || work.data.id;
  assert.ok(workRef, JSON.stringify(work.data).slice(0, 300));

  const created = await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Launch note', work_session_id: workRef, intent: 'separate',
  });
  assert.equal(created.status, 201);
  const artifactId = created.data.object.externalId || created.data.object.id;
  const v1 = await createRevision(db, user, created.data.object.id, {
    content: '# Launch note\n\nA short note.', source: 'agent',
  });
  const res = await submitFeedback(db, user, artifactId, {
    text: 'Work-originated: add one sentence about timing.', kind: 'feedback',
    baseRevisionId: v1.revision.id, idempotencyKey: 'work-origin-1',
  });
  const state = await artifactState(db, user, artifactId);
  // Card D adds a genesis message carrying the Work session's own instruction, so
  // the conversation starts with what the person actually asked for and then
  // holds the later feedback with its own request id.
  assert.equal(messages(state)[0].text, 'Draft a short note about the launch.');
  const last = messages(state)[messages(state).length - 1];
  assert.equal(last.text, 'Work-originated: add one sentence about timing.');
  assert.equal(last.request_id, res.requestId);
});

test('an independently created artifact behaves identically', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const created = await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Independently created', externalId: 'independent-1',
  });
  assert.equal(created.status, 201);
  const v1 = await createRevision(db, user, created.data.object.id, { content: '# Independent', source: 'seed' });
  const res = await submitFeedback(db, user, 'independent-1', {
    text: 'Independent: keep it short.', kind: 'feedback', baseRevisionId: v1.revision.id, idempotencyKey: 'ind-1',
  });
  const state = await artifactState(db, user, 'independent-1');
  assert.equal(messages(state)[0].text, 'Independent: keep it short.');
  assert.equal(messages(state)[0].request_id, res.requestId);
});

test('the agent receives prior conversation history exactly once, in order', async () => {
  const { db, object, revision } = await artifact();
  await submitFeedback(db, user, object.externalId, {
    text: 'First instruction.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'hist-1',
  });
  const second = await submitFeedback(db, user, object.externalId, {
    text: 'Second instruction.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'hist-2',
  });
  // A failed second request is retried: history must still contain two turns.
  const claim = await claimAction(db, user, second.requestId, 'bridge-a');
  await failAction(db, user, second.requestId, 'crash', false, claim.token);
  await submitFeedback(db, user, object.externalId, {
    text: 'Second instruction.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'hist-2',
  });

  const queue = await queueForBridge(db, user, 10);
  const entry = queue.find((q) => q.text === 'Second instruction.');
  assert.ok(entry, 'the retried request is queued');
  const history = entry.history.filter((h) => h.role === 'user').map((h) => h.text);
  assert.deepEqual(history, ['First instruction.', 'Second instruction.']);
  assert.equal(entry.text, 'Second instruction.');
});

test('workspace isolation: another workspace sees neither the artifact nor its conversation', async () => {
  const { db, object, revision } = await artifact();
  await submitFeedback(db, user, object.externalId, {
    text: 'Private note.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'iso-1',
  });
  const other = { kind: 'user', id: 'other', workspaceId: 'ws_other', scopes: ['*'] };
  await ensureWorkspace(db, { id: 'ws_other', slug: 'other', name: 'Other' });
  assert.equal(await artifactState(db, other, object.externalId), null);
  assert.deepEqual(await listActions(db, other), []);

  const denied = await api(db, 'GET', `/artifacts/${object.externalId}`, undefined, other);
  assert.equal(denied.status, 404);
});
