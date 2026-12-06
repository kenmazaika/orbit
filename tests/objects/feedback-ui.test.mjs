// The Feed/Inbox feedback control's rules, tested without a browser.
//
// These are the parts that decide what gets written to a real rating: which tag is a
// verdict, which target identity is required, how an immutable rating chain collapses
// to one visible state, and what a first rating / change of mind / withdrawal sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_STATE, REASONS, VERDICTS, buildRatingBody, feedbackSummary, isWithdrawn,
  liveRatings, ratingView, reasonsOf, sameJudgement, targetFromFeedRow, targetFromInboxItem,
  targetKey, verdictOf,
} from '../../react/src/feedback-model.js';
import { feedRows } from '../../react/src/feed-provenance.js';
import { FEEDBACK_TAGS } from '../../worker/objects/feedback.ts';

const CATALOG = new Map(FEEDBACK_TAGS.map((t) => [t.id, t]));

test('every id the control offers exists in the feedback tag catalog', () => {
  const offered = [
    ...VERDICTS.map((v) => v.id),
    ...Object.values(REASONS).flat().map((r) => r.id),
  ];
  for (const id of offered) {
    assert.ok(CATALOG.has(id), `control offers ${id}, which the server does not know`);
  }
  assert.equal(new Set(offered).size, offered.length, 'no duplicate ids');
});

test('the control covers the brief vocabulary with stable machine ids', () => {
  const labels = (group) => REASONS[group].map((r) => r.label);
  assert.deepEqual(labels('useful'), [
    'New to me', 'Relevant right now', 'Actionable',
    'Changed my thinking', 'Saved me time', 'Well researched',
  ]);
  assert.deepEqual(labels('not_useful'), [
    'Already knew this', 'Too generic', 'Not relevant', 'Wrong timing',
    'Not worth the effort', 'Incorrect', 'Repetitive', 'Too long',
  ]);
  assert.deepEqual(VERDICTS.map((v) => v.label), ['Useful', 'Not useful']);
  // Polarity in the catalog must agree with the group the UI puts the tag in.
  assert.equal(CATALOG.get('fb.scope.too_generic').label, 'Too generic');
  for (const r of REASONS.useful) assert.equal(CATALOG.get(r.id).polarity, 'positive', r.id);
  for (const r of REASONS.not_useful) assert.equal(CATALOG.get(r.id).polarity, 'negative', r.id);
});

test('verdicts and reasons are read back from a stored tag list', () => {
  assert.equal(verdictOf(['fb.novelty.new_to_me']), null);
  assert.equal(verdictOf(['fb.usefulness.useful', 'fb.novelty.new_to_me']), 'useful');
  assert.equal(verdictOf(['fb.usefulness.not_useful', 'fb.length.too_long']), 'not_useful');
  assert.deepEqual(
    reasonsOf(['fb.length.too_long', 'fb.usefulness.not_useful', 'fb.novelty.already_knew', 'fb.nope']),
    ['fb.novelty.already_knew', 'fb.length.too_long'],
    'reasons come back in catalogue order and unknown ids are dropped',
  );
});

test('a Feed row is rateable only against the revision it rendered', () => {
  const [row] = feedRows([{
    id: 'obj_1', slug: 'note-one', title: 'Note one', status: 'published',
    currentRevisionId: 'rev_1', content_hash: 'hash-1', summary: 'Summary',
  }]);
  assert.equal(row.revisionId, 'rev_1');
  assert.deepEqual(targetFromFeedRow(row), {
    objectId: 'obj_1', revisionId: 'rev_1', contentHash: 'hash-1',
  });
  assert.equal(targetFromFeedRow({ id: 'obj_1', slug: 'x', title: 'x' }), null,
    'a dispatch with no revision is not offered for rating');
  assert.equal(targetKey(targetFromFeedRow(row)), 'rev:rev_1');
});

test('an inbox item is rateable through its object id plus content hash', () => {
  const target = targetFromInboxItem({ id: 'obj_2', object_id: 'obj_2', content_hash: 'h2' });
  assert.deepEqual(target, { objectId: 'obj_2', revisionId: null, contentHash: 'h2' });
  assert.equal(targetKey(target), 'obj:obj_2');
  assert.equal(targetFromInboxItem({ id: 'obj_2', object_id: 'obj_2', content_hash: null }), null,
    'no declared hash means no honest target');
  assert.equal(targetFromInboxItem(null), null);
});

test('a rating chain collapses to the one live judgement per target', () => {
  const ratings = [
    // newest first, as the surface requests them
    { id: 'r3', target_object_id: 'obj_1', target_revision_id: null, tags: ['fb.usefulness.not_useful'], superseded_by: null, withdrawn: true, created_at: '3' },
    { id: 'r2', target_object_id: 'obj_1', target_revision_id: null, tags: ['fb.usefulness.not_useful', 'fb.length.too_long'], superseded_by: 'r3', withdrawn: false, created_at: '2' },
    { id: 'r1', target_object_id: 'obj_1', target_revision_id: null, tags: ['fb.usefulness.useful'], superseded_by: 'r2', withdrawn: false, created_at: '1' },
    { id: 'x1', target_object_id: 'obj_9', target_revision_id: 'rev_9', tags: ['fb.usefulness.useful', 'fb.impact.saved_time'], superseded_by: null, withdrawn: false, created_at: '4' },
  ];
  const live = liveRatings(ratings);
  assert.equal(live.size, 2);
  assert.equal(live.get('obj:obj_1').id, 'r3');
  assert.equal(isWithdrawn(live.get('obj:obj_1')), true, 'the newest row is a withdrawal');
  assert.equal(live.get('rev:rev_9').verdict, 'useful');
  assert.deepEqual(live.get('rev:rev_9').reasons, ['fb.impact.saved_time']);
});

test('the same revision seen from two surfaces shares one state', () => {
  const live = liveRatings([
    { id: 'r1', target_object_id: 'obj_1', target_revision_id: 'rev_1', tags: ['fb.usefulness.useful'], superseded_by: null, withdrawn: false },
  ]);
  assert.equal(live.get(targetKey({ objectId: 'obj_1', revisionId: 'rev_1' })).id, 'r1');
  assert.equal(live.get(targetKey({ objectId: 'obj_2', revisionId: 'rev_2' })), undefined);
});

test('a first reaction is one tap: no previous rating, no dialog, no correction', () => {
  const target = { objectId: 'obj_1', revisionId: 'rev_1', contentHash: 'h1' };
  const body = buildRatingBody({ target, verdict: 'useful', idempotencyKey: 'k1' });
  assert.deepEqual(body, {
    targetObjectId: 'obj_1', targetRevisionId: 'rev_1', contentHash: 'h1',
    tags: ['fb.usefulness.useful'], comment: '', feedbackKind: 'rating',
    withdrawn: false, idempotencyKey: 'k1',
  });
  assert.equal(body.corrects, undefined);
});

test('changing your mind is a correction, and reasons follow the new verdict', () => {
  const target = { objectId: 'obj_1', revisionId: 'rev_1', contentHash: 'h1' };
  const body = buildRatingBody({
    target, verdict: 'not_useful',
    reasons: ['fb.length.too_long', 'fb.impact.saved_time'],
    comment: '  Too long to act on.  ', previousId: 'r1', idempotencyKey: 'k2',
  });
  assert.equal(body.feedbackKind, 'correction');
  assert.equal(body.corrects, 'r1');
  assert.deepEqual(body.tags, ['fb.usefulness.not_useful', 'fb.length.too_long'],
    'a positive reason cannot ride along on a negative verdict');
  assert.equal(body.comment, 'Too long to act on.');
});

test('withdrawing needs the previous rating and records no judgement', () => {
  const target = { objectId: 'obj_1', revisionId: 'rev_1', contentHash: 'h1' };
  const body = buildRatingBody({ target, previousId: 'r1', withdrawn: true, idempotencyKey: 'k3' });
  assert.equal(body.feedbackKind, 'withdrawal');
  assert.equal(body.corrects, 'r1');
  assert.equal(body.withdrawn, true);
  assert.deepEqual(body.tags, []);
  assert.equal(buildRatingBody({ target, withdrawn: true }), null, 'nothing to withdraw');
});

test('an empty save is not a rating', () => {
  const target = { objectId: 'obj_1', revisionId: 'rev_1', contentHash: 'h1' };
  assert.equal(buildRatingBody({ target }), null);
  assert.equal(buildRatingBody({ target, verdict: 'sideways' }), null);
  assert.equal(buildRatingBody({ target: null, verdict: 'useful' }), null);
  assert.equal(buildRatingBody({ target, comment: '   ' }), null);
  // A note without a verdict is allowed: the person may want to say something the two
  // reactions do not cover.
  assert.equal(buildRatingBody({ target, comment: 'Worth a follow-up' }).tags.length, 0);
});

test('re-saving an unchanged judgement is detected so it does not spam corrections', () => {
  const state = ratingView({
    id: 'r1', tags: ['fb.usefulness.useful', 'fb.impact.saved_time'], comment: 'Good', withdrawn: false,
  });
  assert.equal(sameJudgement(state, {
    verdict: 'useful', reasons: ['fb.impact.saved_time'], comment: 'Good',
  }), true);
  assert.equal(sameJudgement(state, { verdict: 'useful', reasons: [], comment: 'Good' }), false);
  assert.equal(sameJudgement(EMPTY_STATE, { verdict: 'useful' }), false);
});

test('the quiet status line says what happened without shouting', () => {
  assert.equal(feedbackSummary(EMPTY_STATE), '');
  assert.equal(feedbackSummary(ratingView({ id: 'r', tags: ['fb.usefulness.useful'], withdrawn: false })), 'Useful');
  assert.equal(feedbackSummary(ratingView({ id: 'r', tags: ['fb.usefulness.useful'], comment: 'Yes', withdrawn: false })), 'Useful · details added');
  assert.equal(feedbackSummary(ratingView({ id: 'r', tags: ['fb.usefulness.useful'], withdrawn: true })), '');
});
