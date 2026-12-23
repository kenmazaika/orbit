// K15 — integration fixes found while reconciling the sprint branches.
//
// Three defects in the K07/K09 work that only show up when the pieces are
// combined, each pinned to the DESIGN sentence it broke:
//   1. a plan revision that restates only some items lost the `requires` of an
//      item whose prerequisite came from the prior revision (DESIGN §3.4/§3.7);
//   2. an agent-authored disposition/status on an Inbox item pre-seeded the
//      plan's scope (DESIGN §3.2/§3.4: inbox items carry no plan state);
//   3. closing an Inbox-born session with no result never wrote `(no result)`
//      on the Inbox item (DESIGN §2.6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, claimAction, createInboxItem, getInboxItem } from '../../worker/objects/service.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import {
  createWork, getWork, applyAgentResult, postWorkMessage, closeWork,
} from '../../worker/objects/work.ts';

const user = userPrincipal();
const ORIGIN = 'https://orbit.example.test';

const STEPS = [
  { title: 'Confirm current state', detail: 'Read the relevant surfaces first.' },
  { title: 'Apply the approved changes', detail: 'Only the included items.' },
];

const PAIR = [
  { id: 'B1-01', label: 'Fix one — measurement settings' },
  { id: 'B1-02', label: 'Fix two — deliverability test', requires: ['B1-01'] },
];

async function guidedWithSource(items) {
  const db = makeDb();
  await ensureWorkspace(db);
  const created = await createWork(db, user, {
    message: 'Review the grouped internal fixes and tell me what you would change.',
    mode: 'guided',
    title: 'Grouped internal fixes',
    source_items: items,
  });
  assert.ok(created.work, `session created: ${JSON.stringify(created)}`);
  return { db, id: created.work.id };
}

async function runTurn(db, id, payload) {
  let state = await getWork(db, user, id);
  let actionId = state?.activeAction?.id;
  if (!actionId) {
    const msg = await postWorkMessage(db, user, id, { text: 'continue' });
    assert.ok(msg && !msg.error, `message failed: ${JSON.stringify(msg)}`);
    state = await getWork(db, user, id);
    actionId = state?.activeAction?.id;
  }
  assert.ok(actionId, 'an action is queued');
  const claim = await claimAction(db, user, actionId, 'test-bridge');
  assert.equal(claim.ok, true, `claim failed: ${JSON.stringify(claim)}`);
  return applyAgentResult(db, user, id, { actionId, token: claim.token, reply: 'Done.', ...payload });
}

async function proposePlan(db, id, plan) {
  const res = await runTurn(db, id, { reply: 'Here is the plan.', plan, state: 'awaiting_direction' });
  assert.equal(res.ok, true, `plan turn failed: ${JSON.stringify(res)}`);
  const state = await getWork(db, user, id);
  return state.currentPlan;
}

test('a revised plan that omits the required prior item keeps the prerequisite', async () => {
  const { db, id } = await guidedWithSource(PAIR);
  const first = await proposePlan(db, id, {
    goal: 'Two fixes, one held', rationale: 'Hold two until one lands.', steps: STEPS,
    items: [
      { id: 'B1-01', label: 'Fix one — measurement settings' },
      { id: 'B1-02', label: 'Fix two — deliverability test', disposition: 'conditional', requires: ['B1-01'] },
    ],
  });
  assert.equal(first.items.find((i) => i.id === 'B1-02').disposition, 'conditional');

  // The agent restates only the item it is talking about; B1-01 is kept from the
  // prior revision, so B1-02's prerequisite must survive normalization.
  const revised = await proposePlan(db, id, {
    goal: 'Two fixes, one held', rationale: 'Restating the held item only.', steps: STEPS,
    items: [{ id: 'B1-02', label: 'Fix two — deliverability test', disposition: 'conditional', requires: ['B1-01'] }],
  });
  const held = revised.items.find((i) => i.id === 'B1-02');
  assert.ok(revised.items.find((i) => i.id === 'B1-01'), 'the omitted prior item is preserved');
  assert.equal(held.disposition, 'conditional', 'the conditional disposition is not coerced to included');
  assert.deepEqual(held.requires, ['B1-01'], 'the prerequisite survives the omitted item');
});

test('a seed from Inbox items ignores agent-authored disposition and status', async () => {
  const { db, id } = await guidedWithSource([
    { id: 'B1-01', label: 'Fix one', disposition: 'excluded', status: 'done' },
    { id: 'B1-02', label: 'Fix two', condition: 'after verification', status: 'skipped' },
  ]);
  const plan = await proposePlan(db, id, { goal: 'Fix both', rationale: 'From the Inbox list.', steps: STEPS });
  assert.equal(plan.items.length, 2);
  for (const item of plan.items) {
    assert.equal(item.disposition, 'included', `${item.id} is included by default`);
    assert.equal(item.status, 'pending', `${item.id} has not run`);
  }
  // A proposed condition still travels with the item, so Hold stays available.
  assert.equal(plan.items.find((i) => i.id === 'B1-02').condition, 'after verification');
});

test('closing an Inbox-born session with no result records (no result) on the Inbox item', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const made = await createInboxItem(db, user, {
    type: 'decision',
    title: 'Approve one internal fix?',
    body: 'A single low-risk fix.',
    summary: 'Approve one internal fix.',
    choices: ['Approve', 'Skip'],
    instruction: 'Reply approve or skip.',
    details: { kind: 'approval', goal: 'Approve the fix.' },
    outcome: 'work',
  });
  assert.ok(made.item, JSON.stringify(made));
  const moved = await recordInboxOutcome(db, user, made.item.id, { outcome: 'work', baseUrl: ORIGIN });
  assert.equal(moved.ok, true, JSON.stringify(moved));

  const closed = await closeWork(db, user, moved.workId);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const after = await getWork(db, user, moved.workId);
  assert.equal(after.work.result.unclosed, true, 'the close result is the honest one');
  const item = await getInboxItem(db, user, made.item.id);
  assert.match(item.disposition, /^Moved to Work .+ \(no result\)$/);
  // A second close is a duplicate and never doubles the suffix.
  await closeWork(db, user, moved.workId);
  const again = await getInboxItem(db, user, made.item.id);
  assert.equal(again.disposition, item.disposition);
});
