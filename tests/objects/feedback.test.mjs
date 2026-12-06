// FB-1 feedback ratings and behavioral observations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, getObject,
} from '../../worker/objects/service.ts';
import {
  createFeedbackRating, listFeedbackRatings, feedbackTagCatalog, feedbackTag,
} from '../../worker/objects/feedback.ts';
import {
  recordBehavioralEvent, listBehavioralEvents, BEHAVIOR_ASSERTIONS, BEHAVIOR_SIGNALS,
} from '../../worker/objects/behavior.ts';

const user = userPrincipal();
const HASH = `sha256:${'a'.repeat(64)}`;

function provenance(executionId = 'wfexec_1234abcd') {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_document-review',
    installation_id: `wfinst_${'b'.repeat(32)}`,
    execution_id: executionId,
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'deepseek/deepseek-v4-flash', provider: 'deepseek' },
    generated_at: '2026-12-05T18:22:04.118Z',
    source_refs: [],
    dataset_classification: { origin: 'organic', label_kind: 'unknown' },
  };
}

async function fixture() {
  const db = makeDb();
  await ensureWorkspace(db);
  const artifact = await createObject(db, user, { kind: 'orbit.artifact', title: 'Draft', externalId: 'draft' });
  const rev1 = await createRevision(db, user, artifact.id, {
    content: '# One', source: 'workflow', provenance: provenance(), requireProvenance: true,
  });
  const rev2 = await createRevision(db, user, artifact.id, {
    content: '# Two', source: 'workflow', provenance: provenance('wfexec_5678abcd'), requireProvenance: true,
  });
  return { db, artifact, rev1: rev1.revision, rev2: rev2.revision };
}

test('the tag catalog has the contract ids and stable dimensions', () => {
  const catalog = feedbackTagCatalog();
  assert.equal(catalog.version, 'feedback_tags/v1');
  for (const id of [
    'fb.usefulness.useful', 'fb.usefulness.not_useful', 'fb.usefulness.unsure',
    'fb.correctness.correct', 'fb.correctness.incorrect', 'fb.correctness.missing_evidence',
    'fb.correctness.unverifiable', 'fb.scope.too_broad', 'fb.scope.too_narrow',
  ]) {
    assert.ok(catalog.tags.some((t) => t.id === id), `missing ${id}`);
  }
  assert.equal(feedbackTag('fb.usefulness.useful').dimension, 'usefulness');
  assert.equal(feedbackTag('fb.correctness.incorrect').dimension, 'correctness');
  assert.equal(feedbackTag('fb.nope'), null);
});

test('unknown tags are rejected, not silently dropped', async () => {
  const { db, rev1 } = await fixture();
  const result = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.not.a.real.tag'], idempotencyKey: 'bad-tag',
  });
  assert.equal(result.error, 'unknown_tag');
  assert.equal(result.tag, 'fb.not.a.real.tag');
  assert.equal((await listFeedbackRatings(db, user, { targetRevisionId: rev1.id })).ratings.length, 0);
});

test('a rating stays bound to the exact revision even after the object advances', async () => {
  const { db, artifact, rev1, rev2 } = await fixture();
  const rating = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful', 'fb.correctness.correct'],
    comment: 'Held up', idempotencyKey: 'exact-1',
  });
  assert.equal(rating.error, undefined);
  assert.equal(rating.rating.target_revision_id, rev1.id);
  assert.equal(rating.rating.target_revision_number, 1);
  assert.equal(rating.rating.content_hash, rev1.sha256);
  assert.equal(rating.rating.feedback_kind, 'rating');
  assert.equal(rating.rating.binding, 'exact-revision');

  const object = await getObject(db, user, artifact.id);
  assert.equal(object.currentRevisionId, rev2.id, 'the object has advanced');

  const onRev1 = await listFeedbackRatings(db, user, { targetRevisionId: rev1.id });
  assert.equal(onRev1.ratings.length, 1);
  assert.equal(onRev1.ratings[0].target_revision_id, rev1.id, 'the rating is not retargeted');
  const onRev2 = await listFeedbackRatings(db, user, { targetRevisionId: rev2.id });
  assert.equal(onRev2.ratings.length, 0);
});

test('usefulness and correctness remain separate dimensions with no aggregate score', async () => {
  const { db, rev1 } = await fixture();
  const rating = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id,
    tags: ['fb.usefulness.useful', 'fb.correctness.incorrect', 'fb.correctness.missing_evidence'],
    idempotencyKey: 'dimensions',
  });
  assert.deepEqual(rating.rating.tags, [
    'fb.usefulness.useful', 'fb.correctness.incorrect', 'fb.correctness.missing_evidence',
  ]);
  assert.equal('score' in rating.rating, false);
  assert.equal('usefulness_score' in rating.rating, false);
});

test('a correction creates a new row, links corrects, and stamps the original', async () => {
  const { db, rev1 } = await fixture();
  const original = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'original',
  });
  const correction = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.not_useful'], feedbackKind: 'correction',
    corrects: original.rating.id, comment: 'On reflection, no.', idempotencyKey: 'correction',
  });
  assert.equal(correction.error, undefined);
  assert.equal(correction.rating.feedback_kind, 'correction');
  assert.equal(correction.rating.corrects, original.rating.id);
  assert.equal(correction.rating.label_kind, 'explicit-human-evaluation');

  const history = await listFeedbackRatings(db, user, { targetRevisionId: rev1.id });
  assert.equal(history.ratings.length, 2, 'the original is preserved');
  const first = history.ratings.find((r) => r.id === original.rating.id);
  assert.equal(first.superseded_by, correction.rating.id);
  assert.deepEqual(first.tags, ['fb.usefulness.useful'], 'the original content is never edited');

  const relation = db.raw.prepare(
    "SELECT relation FROM obj_relationships WHERE from_object_id = ? AND to_object_id = ?",
  ).get(correction.rating.id, original.rating.id);
  assert.equal(relation.relation, 'corrects');
  const event = db.raw.prepare(
    "SELECT type, payload_json FROM obj_events WHERE object_id = ? AND type = 'feedback.corrected'",
  ).get(correction.rating.id);
  assert.ok(event, 'correction is audited');
});

test('an independent second rating does not supersede the first', async () => {
  const { db, rev1 } = await fixture();
  const a = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'rater-a',
  });
  const b = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.not_useful'], idempotencyKey: 'rater-b',
  });
  assert.equal(b.rating.corrects, null);
  assert.equal(b.rating.superseded_by, null);
  const history = await listFeedbackRatings(db, user, { targetRevisionId: rev1.id });
  assert.equal(history.ratings.length, 2);
  assert.ok(history.ratings.every((r) => !r.superseded_by), 'neither independent rating supersedes the other');
  assert.equal(a.rating.feedback_kind, 'rating');
});

test('a correction must target the same revision and an existing rating', async () => {
  const { db, rev1, rev2 } = await fixture();
  const original = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'orig',
  });
  const wrongTarget = await createFeedbackRating(db, user, {
    targetRevisionId: rev2.id, tags: ['fb.usefulness.not_useful'], feedbackKind: 'correction',
    corrects: original.rating.id, idempotencyKey: 'wrong-target',
  });
  assert.equal(wrongTarget.error, 'correction_target_mismatch');
  const missing = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: [], feedbackKind: 'correction', corrects: 'nope', idempotencyKey: 'missing',
  });
  assert.equal(missing.error, 'unknown_corrected_rating');
});

test('ratings are human-only and idempotent by key', async () => {
  const { db, rev1 } = await fixture();
  const agent = { kind: 'agent', id: 'runner', workspaceId: 'ws_ken', scopes: ['objects:write'] };
  assert.equal((await createFeedbackRating(db, agent, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'agent',
  })).error, 'human_only');

  const first = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'same',
  });
  const again = await createFeedbackRating(db, user, {
    targetRevisionId: rev1.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'same',
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.rating.id, first.rating.id);
});

test('a revisionless projection can be rated only against its verified content hash', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const hash = `sha256:${'d'.repeat(64)}`;
  const inbox = await createObject(db, user, {
    kind: 'orbit.inbox', title: 'Inbox item', data: { source_hash: hash },
  });
  const missing = await createFeedbackRating(db, user, {
    targetObjectId: inbox.id, tags: ['fb.usefulness.useful'], idempotencyKey: 'no-hash',
  });
  assert.equal(missing.error, 'revision_required');
  const wrong = await createFeedbackRating(db, user, {
    targetObjectId: inbox.id, contentHash: `sha256:${'e'.repeat(64)}`, tags: ['fb.usefulness.useful'], idempotencyKey: 'wrong-hash',
  });
  assert.equal(wrong.error, 'content_hash_mismatch');
  const ok = await createFeedbackRating(db, user, {
    targetObjectId: inbox.id, contentHash: hash, tags: ['fb.usefulness.useful'], idempotencyKey: 'ok-hash',
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.rating.binding, 'content-hash');
  assert.equal(ok.rating.target_revision_id, null);
  assert.equal(ok.rating.content_hash, hash);
});

test('behavioral events are raw observations, never preference labels', async () => {
  const { db, artifact, rev1 } = await fixture();
  for (const signal of ['marked_read', 'clicked', 'moved_to_work', 'completed_work', 'dismissed', 'revisited']) {
    const event = await recordBehavioralEvent(db, user, { signal, objectId: artifact.id, revisionId: rev1.id });
    assert.equal(event.error, undefined, signal);
    assert.equal(event.event.label_kind, 'behavioral-observation');
    assert.equal(event.event.is_preference_label, false);
    assert.equal(event.event.revision_id, rev1.id);
  }
  const events = await listBehavioralEvents(db, user, { objectId: artifact.id });
  assert.equal(events.events.length, 6);
  assert.ok(events.events.every((e) => e.label_kind === 'behavioral-observation'));

  // No label was manufactured by any of the interactions above.
  const ratings = db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.feedback_rating'",
  ).get();
  const labels = db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.evaluation_label'",
  ).get();
  assert.equal(ratings.n, 0);
  assert.equal(labels.n, 0);

  assert.equal(BEHAVIOR_ASSERTIONS.mark_as_read_is_not_negative, true);
  assert.equal(BEHAVIOR_ASSERTIONS.no_interaction_is_not_negative, true);
  assert.equal(BEHAVIOR_ASSERTIONS.click_is_not_usefulness, true);
  assert.equal(BEHAVIOR_ASSERTIONS.completed_work_does_not_prove_recommendation, true);
  assert.equal(BEHAVIOR_ASSERTIONS.unread_item_may_never_have_been_seen, true);
  assert.match(BEHAVIOR_SIGNALS.marked_read.does_not_mean, /Negative/i);
  assert.match(BEHAVIOR_SIGNALS.completed_work.does_not_mean, /recommendation/i);
});

test('an unknown behavioral signal is refused', async () => {
  const { db, artifact } = await fixture();
  const result = await recordBehavioralEvent(db, user, { signal: 'sensed_aura', objectId: artifact.id });
  assert.deepEqual(result, { error: 'unknown_behavior_signal' });
});

test('behavioral events are idempotent when a key is supplied', async () => {
  const { db, artifact } = await fixture();
  await recordBehavioralEvent(db, user, { signal: 'revisited', objectId: artifact.id, idempotencyKey: 'once' });
  await recordBehavioralEvent(db, user, { signal: 'revisited', objectId: artifact.id, idempotencyKey: 'once' });
  const events = await listBehavioralEvents(db, user, { objectId: artifact.id, signal: 'revisited' });
  assert.equal(events.events.length, 1);
});
