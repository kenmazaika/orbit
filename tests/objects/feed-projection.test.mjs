// Feed projection boundary: what may reach the Feed, and what must never.
//
// Feed is findings, reports and dispatches. A Work session's existence, its
// status changes and its completion are Work-tab facts, not Feed items. Two
// boundaries are pinned here, forever:
//
//   1. the client projection (`feedRows`) drops a Work-shaped row even if one is
//      ever handed to it, while keeping every intentionally created dispatch;
//   2. the API the Feed reads (`GET /api/v1/dispatches`) returns dispatch objects
//      only, and creating / progressing / closing Work never writes a dispatch.
//
// Work history is asserted before and after Feed reads and projection tests, so
// this card can never be "fixed" by deleting or mutating Work data.
//
//   node --test tests/objects/feed-projection.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  ensureWorkspace, userPrincipal, createDispatchDraft, publishDispatch, listDispatches, getDispatch,
} from '../../worker/objects/service.ts';
import { createWork, getWork, listWork, postWorkMessage, closeWork } from '../../worker/objects/work.ts';
import { first } from '../../worker/objects/repo.ts';
import { feedRows, isWorkSessionRow, sortFeed } from '../../react/src/feed-provenance.js';

const WS = 'ws_feed_projection';

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return { db, principal: userPrincipal(WS) };
}

async function count(db, sql, ...args) {
  const row = await first(db, sql, ...args);
  return Number(row?.n || 0);
}

async function seedPublishedFinding(db, principal, over = {}) {
  const made = await createDispatchDraft(db, principal, {
    slug: 'weekly-market-scan',
    title: 'Weekly market scan: the two signals worth a meeting',
    summary: 'Warehouse pricing is firming and the mid-market buying cycle shortened by nine days.',
    content: '## What changed\n\nTwo signals survived the filter, and the shorter buying cycle is the one to act on.\n',
    tags: ['Research'],
    ...over,
  });
  assert.ok(made.dispatch, `dispatch fixture failed: ${JSON.stringify(made)}`);
  await publishDispatch(db, principal, made.dispatch.id, {});
  return getDispatch(db, principal, made.dispatch.id);
}

test('a Work-shaped row never becomes a Feed row, even if it is handed to the projector', () => {
  const rows = feedRows([
    {
      id: 'dispatch_1', slug: 'weekly-market-scan', title: 'Weekly market scan',
      status: 'published', summary: 'Two signals', currentRevisionId: 'rev_1', content_hash: 'hash_1',
    },
    // The exact shape `GET /work` returns. It has a slug and a title, which used
    // to be the only two things the Feed projector asked for.
    {
      id: 'work_running', slug: 'weekly-market-brief', title: 'Weekly market brief',
      state: 'working', attention: false, lastActivity: new Date().toISOString(),
      goal: "Turn this week's market scan into a brief",
    },
    {
      id: 'work_needs', slug: 'decide-outline', title: 'Decide the outline',
      state: 'awaiting_feedback', attention: true, lastActivity: new Date().toISOString(),
    },
    // A settled session is still a session; it is not a dispatch.
    {
      id: 'work_done', slug: 'finished-brief', title: 'Finished brief',
      state: 'completed', attention: false, lastActivity: new Date().toISOString(),
    },
  ]);

  assert.equal(rows.length, 1, `Feed projected ${rows.length} rows; only the dispatch may pass`);
  assert.equal(rows[0].slug, 'weekly-market-scan');
  assert.equal(rows[0].kind, 'dispatch');
  assert.equal(rows[0].revisionId, 'rev_1', 'the dispatch feedback identity must survive projection');
  for (const work of [
    { kind: 'orbit.work', slug: 'w', title: 'w' },
    { object_kind: 'orbit.work_session', slug: 'w', title: 'w' },
  ]) {
    assert.equal(isWorkSessionRow(work), true, `a declared ${work.kind || work.object_kind} row must be rejected`);
    assert.equal(feedRows([work]).length, 0);
  }
});

test('drafts and published dispatches survive; order is newest first and stable', () => {
  const rows = sortFeed(feedRows([
    { slug: 'older', title: 'Older', status: 'published', published_at: '2026-12-01T00:00:00.000Z' },
    { slug: 'newer', title: 'Newer', status: 'draft', created_at: '2026-12-05T00:00:00.000Z' },
    { slug: 'same-a', title: 'Same A', status: 'published', published_at: '2026-12-03T00:00:00.000Z' },
    { slug: 'same-b', title: 'Same B', status: 'published', published_at: '2026-12-03T00:00:00.000Z' },
  ]));
  assert.deepEqual(rows.map((r) => r.slug), ['newer', 'same-a', 'same-b', 'older']);
  assert.equal(rows[0].category, 'Private', 'a draft dispatch is still the workspace\'s own reading material');
});

test('the Feed API projects dispatch objects only, even when Work is active', async () => {
  const { db, principal } = await fresh();
  const finding = await seedPublishedFinding(db, principal);
  const welcome = await createDispatchDraft(db, principal, {
    slug: 'welcome', title: 'A new way for us to work together',
    summary: 'What Feed, Inbox, Work and Artifacts do.',
    content: '# Welcome\n\nHand work off asynchronously.\n',
  });
  assert.ok(welcome.dispatch, `welcome draft failed: ${JSON.stringify(welcome)}`);

  const running = await createWork(db, principal, {
    message: "Turn this week's market scan into a short brief the team can read in five minutes.",
    title: 'Weekly market brief',
  });
  const needs = await createWork(db, principal, {
    message: 'Decide the outline before I draft the guide.',
    title: 'Decide the outline',
  });
  assert.ok(running.work?.id && needs.work?.id);

  const listed = await listDispatches(db, principal, { status: 'all', limit: 100 });
  const slugs = listed.dispatches.map((d) => d.slug).sort();
  assert.deepEqual(slugs, ['weekly-market-scan', 'welcome'], `Feed API leaked a non-dispatch row: ${JSON.stringify(slugs)}`);
  for (const row of listed.dispatches) {
    assert.ok(['draft', 'published'].includes(row.status), `dispatch row has work state ${row.status}`);
    assert.ok(row.id !== running.work.id && row.id !== needs.work.id, 'a Work session id appeared in the Feed API');
  }
  assert.equal(listed.total, 2);
  assert.equal(listed.dispatches.find((d) => d.slug === 'weekly-market-scan').currentRevisionId, finding.currentRevisionId);
});

test('Work lifecycle never writes a dispatch and never loses Work history', async () => {
  const { db, principal } = await fresh();
  await seedPublishedFinding(db, principal);
  const before = await listDispatches(db, principal, { status: 'all', limit: 100 });
  const dispatchObjectsBefore = await count(db,
    "SELECT COUNT(*) n FROM obj_objects WHERE workspace_id = ? AND kind = 'orbit.dispatch' AND deleted_at IS NULL", WS);

  const made = await createWork(db, principal, {
    message: 'Review the pricing experiment and report the one number that matters.',
    title: 'Pricing experiment review',
  });
  const workId = made.work.id;
  const afterCreate = await listDispatches(db, principal, { status: 'all', limit: 100 });
  assert.equal(afterCreate.total, before.total, 'creating Work changed the Feed projection');

  await postWorkMessage(db, principal, workId, { text: 'Start with the annual toggle, then check the refund rate.' });
  const afterProgress = await listDispatches(db, principal, { status: 'all', limit: 100 });
  assert.equal(afterProgress.total, before.total, 'a Work turn changed the Feed projection');

  const historyBeforeFeedRead = await getWork(db, principal, workId);
  const eventsBefore = await count(db,
    "SELECT COUNT(*) n FROM obj_events WHERE workspace_id = ? AND object_id = ?", WS, historyBeforeFeedRead.work.objectId);
  assert.ok(eventsBefore > 0, 'the Work fixture recorded no history to protect');
  assert.ok(historyBeforeFeedRead.messages.length >= 2, 'the Work fixture recorded no turns to protect');

  // Reading the Feed (as the Feed page does) must not consume or mutate Work.
  for (let i = 0; i < 3; i += 1) await listDispatches(db, principal, { status: 'all', limit: 100 });
  const index = await listWork(db, principal);
  const listedWork = index.work.find((w) => w.id === workId);
  assert.ok(listedWork, 'the Work tab lost the session after Feed reads');
  assert.equal(listedWork.title, 'Pricing experiment review');
  assert.match(listedWork.lastLine, /annual toggle/i, 'the latest Work turn is no longer discoverable');

  await closeWork(db, principal, workId);
  const afterClose = await listDispatches(db, principal, { status: 'all', limit: 100 });
  assert.equal(afterClose.total, before.total, 'closing Work changed the Feed projection');
  const dispatchObjectsAfter = await count(db,
    "SELECT COUNT(*) n FROM obj_objects WHERE workspace_id = ? AND kind = 'orbit.dispatch' AND deleted_at IS NULL", WS);
  assert.equal(dispatchObjectsAfter, dispatchObjectsBefore, 'Work completion created or removed a dispatch object');

  const historyAfter = await getWork(db, principal, workId);
  assert.equal(historyAfter.work.state, 'completed');
  assert.ok(historyAfter.messages.length >= historyBeforeFeedRead.messages.length + 1,
    'closing Work lost its turn history');
  const eventsAfter = await count(db,
    "SELECT COUNT(*) n FROM obj_events WHERE workspace_id = ? AND object_id = ?", WS, historyAfter.work.objectId);
  assert.ok(eventsAfter > eventsBefore, 'closing Work did not record its own event');
});

test('a substantive published dispatch keeps its content and links after Work activity', async () => {
  const { db, principal } = await fresh();
  const finding = await seedPublishedFinding(db, principal);
  await createWork(db, principal, { message: 'Follow up on the market scan.', title: 'Follow up' });

  const readBack = await getDispatch(db, principal, 'weekly-market-scan');
  assert.match(readBack.content, /shorter buying cycle/i, 'the published finding content changed');
  assert.equal(readBack.summary, finding.summary);
  assert.equal(readBack.currentRevisionId, finding.currentRevisionId);
  assert.equal(readBack.content_hash, finding.content_hash);

  const rows = sortFeed(feedRows([readBack]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Weekly market scan: the two signals worth a meeting');
  assert.equal(rows[0].revisionId, finding.currentRevisionId);
});
