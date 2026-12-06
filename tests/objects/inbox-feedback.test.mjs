// Feedback on revisionless Inbox objects: the projection's content hash is the
// revision identity. A rating must attach to the content the person was shown, and an
// edit must produce a new identity rather than silently re-pointing old feedback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, updateInboxItem, getInboxItem, listInbox,
} from '../../worker/objects/service.ts';
import { createFeedbackRating, listFeedbackRatings } from '../../worker/objects/feedback.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const user = userPrincipal();

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

test('an inbox projection carries a content hash so a first reaction can attach', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, user, {
    type: 'message', title: 'Hiring plan', body: 'Two open roles, one blocker',
  });
  const item = made.item;
  assert.match(item.content_hash, /^[0-9a-f]{64}$/);

  const rating = await createFeedbackRating(db, user, {
    targetObjectId: item.object_id, contentHash: item.content_hash,
    tags: ['fb.usefulness.useful'], idempotencyKey: 'inbox-first',
  });
  assert.equal(rating.error, undefined);
  assert.equal(rating.rating.binding, 'content-hash');
  assert.equal(rating.rating.target_revision_id, null);
  assert.equal(rating.rating.target_object_id, item.object_id);
  assert.equal(rating.rating.content_hash, item.content_hash);
  assert.equal(rating.rating.label_kind, 'explicit-human-evaluation');
});

test('a rating is refused when the hash does not match what is stored', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, user, {
    type: 'decision', title: 'Ship it?', body: 'Staging is green', choices: ['Ship', 'Wait'],
  });
  const item = made.item;

  const wrong = await createFeedbackRating(db, user, {
    targetObjectId: item.object_id, contentHash: 'f'.repeat(64),
    tags: ['fb.usefulness.not_useful'], idempotencyKey: 'inbox-wrong',
  });
  assert.equal(wrong.error, 'content_hash_mismatch');

  const missing = await createFeedbackRating(db, user, {
    targetObjectId: item.object_id, tags: ['fb.usefulness.not_useful'], idempotencyKey: 'inbox-none',
  });
  assert.equal(missing.error, 'revision_required');
  assert.equal((await listFeedbackRatings(db, user, { targetObjectId: item.object_id })).ratings.length, 0);
});

test('editing an inbox item changes its identity; feedback keeps the old one', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, user, {
    type: 'message', title: 'Board note', body: 'Original body',
  });
  const id = made.item.object_id;
  const before = made.item.content_hash;

  const first = await createFeedbackRating(db, user, {
    targetObjectId: id, contentHash: before,
    tags: ['fb.usefulness.useful'], idempotencyKey: 'before-edit',
  });
  assert.equal(first.error, undefined);

  const edited = await updateInboxItem(db, user, id, { body: 'Corrected body' });
  const after = edited.item.content_hash;
  assert.notEqual(after, before, 'an edited projection is a different revision');

  const stale = await createFeedbackRating(db, user, {
    targetObjectId: id, contentHash: before,
    tags: ['fb.usefulness.useful'], idempotencyKey: 'stale-hash',
  });
  assert.equal(stale.error, 'content_hash_mismatch', 'old feedback cannot be re-attached to new content');

  const second = await createFeedbackRating(db, user, {
    targetObjectId: id, contentHash: after,
    tags: ['fb.usefulness.not_useful'], idempotencyKey: 'after-edit',
  });
  assert.equal(second.error, undefined);

  const history = await listFeedbackRatings(db, user, { targetObjectId: id });
  assert.equal(history.ratings.length, 2);
  assert.deepEqual(new Set(history.ratings.map((r) => r.content_hash)), new Set([before, after]));
});

test('a withdrawal supersedes the judgement without deleting history', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, user, { type: 'message', title: 'FYI', body: 'Something' });
  const { object_id: id, content_hash: hash } = made.item;

  const rated = await createFeedbackRating(db, user, {
    targetObjectId: id, contentHash: hash,
    tags: ['fb.usefulness.not_useful'], comment: 'Too generic', idempotencyKey: 'w-1',
  });
  const withdrawal = await createFeedbackRating(db, user, {
    targetObjectId: id, contentHash: hash, feedbackKind: 'withdrawal',
    corrects: rated.rating.id, withdrawn: true, idempotencyKey: 'w-2',
  });
  assert.equal(withdrawal.error, undefined);
  assert.equal(withdrawal.rating.withdrawn, true);

  const history = await listFeedbackRatings(db, user, { targetObjectId: id, order: 'desc' });
  assert.equal(history.ratings.length, 2);
  assert.equal(history.ratings[0].id, withdrawal.rating.id, 'newest first when asked');
  assert.equal(history.ratings[1].id, rated.rating.id);
  assert.equal(history.ratings[1].superseded_by, withdrawal.rating.id, 'the old row is kept and marked');
});

test('the ratings route accepts an inbox object id plus content hash', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, user, { type: 'message', title: 'Through HTTP', body: 'Body' });
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: 'bridge' };
  const call = async (method, path, body) => {
    const request = new Request(`https://orbit.test/api/v1${path}`, {
      method, headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const response = await handleObjectsApi(request, env, new URL(request.url), { authed: true, principal: user });
    assert.ok(response, `${method} ${path} was not handled`);
    return { status: response.status, data: await response.json() };
  };

  const inbox = await call('GET', '/inbox');
  const row = inbox.data.active[0];
  assert.ok(row.content_hash, 'the inbox response carries the identity the UI needs');

  const created = await call('POST', '/feedback/ratings', {
    targetObjectId: row.object_id, contentHash: row.content_hash,
    tags: ['fb.usefulness.useful'], idempotencyKey: 'http-inbox',
  });
  assert.equal(created.status, 201);

  const listed = await call('GET', `/feedback/ratings?targetObjectId=${encodeURIComponent(row.object_id)}`);
  assert.equal(listed.data.ratings.length, 1);

  // The list the Feed reads is ordered newest first on request, and stays ordered
  // oldest first by default so history reads naturally.
  const desc = await call('GET', '/feedback/ratings?order=desc&limit=10');
  assert.equal(desc.data.ratings[0].id, created.data.rating.id);
});

test('every inbox item in the list is rateable, not just the one that was created', async () => {
  const db = await fresh();
  await createInboxItem(db, user, { type: 'message', title: 'One', body: 'First' });
  await createInboxItem(db, user, { type: 'decision', title: 'Two', body: 'Second', choices: ['Go'] });
  const list = await listInbox(db, user);
  assert.equal(list.active.length, 2);
  for (const item of list.active) {
    assert.ok(item.content_hash, `${item.title} has no content hash`);
    const rating = await createFeedbackRating(db, user, {
      targetObjectId: item.object_id, contentHash: item.content_hash,
      tags: ['fb.usefulness.useful'], idempotencyKey: `all-${item.id}`,
    });
    assert.equal(rating.error, undefined, `${item.title}: ${rating.error}`);
  }
  const reloaded = await getInboxItem(db, user, list.active[0].id);
  assert.equal(reloaded.content_hash, list.active[0].content_hash);
});
