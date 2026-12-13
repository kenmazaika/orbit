// 13e — an approved guided plan must not be superseded into a no-result state.
//
// The journey-4 shape that failed re-acceptance on both attempts:
//   1. a guided turn proposes revision 1 (status 'proposed'),
//   2. a human accepts it through the approval control ('accepted'),
//   3. the queued `work.execute` finishes and its turn returns prose, a result,
//      AND the agent's plan again (revision 2).
// D3 classified any turn carrying a plan as an approval gate, so revision 2 was
// stored 'proposed', revision 1 was flipped to 'superseded' with every step still
// pending, the session landed in `awaiting_direction` and the co-delivered result
// was withheld — the person who approved the plan got a second question and no
// evidence that anything ran.
//
// The rule this file pins down:
//   * while an accepted revision still has steps that are pending or active, a plan
//     object in a later turn is progress on THAT revision, never a new gate —
//     it does not create a revision, does not change the accepted status, and the
//     turn's result is recorded;
//   * a genuinely different plan is proposed as a new revision, but the accepted
//     revision keeps its status (and its steps) until a human accepts the
//     replacement — the proposal must not orphan it;
//   * the D3 boundary is untouched: a plan in a turn with no accepted revision is
//     still a gate and its result is still withheld.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, claimAction } from '../../worker/objects/service.ts';
import {
  createWork, getWork, applyAgentResult, acceptWorkPlan,
} from '../../worker/objects/work.ts';

const user = userPrincipal();

const PLAN = {
  goal: 'Pick one area worth a recurring look and agree how often the agent reports.',
  rationale: 'A weekly watch is the cheapest useful recurring look.',
  steps: [
    { title: "Map what's already scheduled", detail: 'Read the live scheduler.' },
    { title: 'Ask which area matters', detail: 'One question, no guessing.' },
    { title: 'Write the concrete watch plan', detail: 'Surfaces, cadence, report shape.' },
    { title: 'Confirm and verify the schedule', detail: 'Nothing runs before approval.' },
  ],
};

const RESULT = {
  summary: 'Checked the live scheduler and load-tested the sources; the watch plan is written.',
  verified: ['scheduler alive', 'anthropic.com/pricing 200'],
  remaining: '2-3 competitor names.',
};

async function guided() {
  const db = makeDb();
  await ensureWorkspace(db);
  const created = await createWork(db, user, {
    message: 'Choose what your agent should watch first',
    mode: 'guided',
    title: 'Choose what your agent should watch first',
  });
  assert.ok(created.work, `session created: ${JSON.stringify(created)}`);
  return { db, id: created.work.id };
}

async function claimActive(db, id) {
  const state = await getWork(db, user, id);
  const actionId = state?.activeAction?.id;
  assert.ok(actionId, 'an action is queued');
  const claim = await claimAction(db, user, actionId, 'test-bridge');
  assert.equal(claim.ok, true, `claim failed: ${JSON.stringify(claim)}`);
  return { actionId, token: claim.token };
}

async function count(db, sql, ...params) {
  const row = await db.prepare(sql).bind(...params).first();
  return Number(row?.n || 0);
}

/** plan turn → human accepts → the single execute action is claimed. */
async function acceptedAndExecuting() {
  const { db, id } = await guided();
  const planTurn = await claimActive(db, id);
  const proposed = await applyAgentResult(db, user, id, {
    actionId: planTurn.actionId, token: planTurn.token,
    reply: 'Here is the plan.', plan: PLAN, state: 'awaiting_direction',
  });
  assert.equal(proposed.ok, true, JSON.stringify(proposed));

  const before = await getWork(db, user, id);
  assert.equal(before.work.state, 'awaiting_direction');

  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));

  const exec = await claimActive(db, id);
  const state = await getWork(db, user, id);
  assert.equal(state.activeAction.action, 'work.execute');
  return { db, id, exec, objectId: state.work.objectId };
}

// ---- the failing case: the execute turn restates the accepted plan -----------

test('13e: an execute turn that restates the accepted plan records its result and keeps revision 1 accepted', async () => {
  const { db, id, exec, objectId } = await acceptedAndExecuting();

  // Exactly the journey-4 payload: prose + result + the same plan again.
  const done = await applyAgentResult(db, user, id, {
    actionId: exec.actionId, token: exec.token,
    reply: 'Did everything that does not need your input. Runner tests pass.',
    plan: PLAN,
    result: RESULT,
    state: 'awaiting_feedback',
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.notEqual(done.resultWithheld, true,
    'a result delivered under an accepted plan is execution, not a proposal');

  const after = await getWork(db, user, id);

  // The accepted revision was not superseded and no revision 2 was invented.
  assert.equal(after.plans.length, 1,
    `a restated plan must not create a revision; got ${after.plans.map((p) => `rev ${p.revision} ${p.status}`).join(', ')}`);
  assert.equal(after.currentPlan.id, after.plans[0].id);
  assert.equal(after.currentPlan.revision, 1);
  assert.equal(after.currentPlan.status, 'accepted',
    `the approved plan stays approved; got ${after.currentPlan.status}`);
  assert.equal((after.currentPlan.steps || []).length, PLAN.steps.length,
    'every step of the accepted plan is still present');

  // The result landed on the session, and the person is not asked again.
  assert.equal((after.work.results || []).length, 1, 'the execution result is recorded');
  assert.equal(after.work.result?.summary, RESULT.summary);
  assert.equal(after.work.state, 'awaiting_feedback',
    `the ball is with the human for review, not a new approval; got ${after.work.state}`);
  assert.equal(after.activeAction, null, 'no follow-up action was queued');

  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.work_plan' AND id IN (SELECT from_object_id FROM obj_relationships WHERE relation = 'belongs_to' AND to_object_id = ?)",
      objectId),
    1, 'one plan object exists for the session');
});

test('13e: progress statuses carried by a restated plan are adopted on the accepted revision', async () => {
  const { db, id, exec } = await acceptedAndExecuting();
  const withProgress = {
    ...PLAN,
    steps: PLAN.steps.map((s, i) => ({ ...s, status: i === 0 ? 'done' : i === 1 ? 'active' : 'pending' })),
  };
  const done = await applyAgentResult(db, user, id, {
    actionId: exec.actionId, token: exec.token,
    reply: 'First step checked off.', plan: withProgress, result: RESULT,
  });
  assert.equal(done.ok, true, JSON.stringify(done));

  const after = await getWork(db, user, id);
  assert.equal(after.plans.length, 1, 'progress is not a new revision');
  assert.equal(after.currentPlan.status, 'accepted');
  assert.deepEqual(after.currentPlan.steps.map((s) => s.status), ['done', 'active', 'pending', 'pending'],
    'the accepted revision shows the progress the turn reported');
});

// ---- a genuine revision must not orphan the accepted plan -------------------

test('13e: a different plan proposed after approval keeps the accepted revision and records the result', async () => {
  const { db, id, exec, objectId } = await acceptedAndExecuting();

  const revised = {
    goal: 'Narrow the watch to pricing pages only, weekly.',
    rationale: 'The buyer-relevant diffs are all on pricing pages.',
    steps: [
      { title: 'Confirm the pricing surfaces', detail: 'Public pages only.' },
      { title: 'Register the Monday pricing watch', detail: 'Nothing runs until approved.' },
    ],
  };
  const done = await applyAgentResult(db, user, id, {
    actionId: exec.actionId, token: exec.token,
    reply: 'Ran the first pass. I would narrow the plan.',
    plan: revised,
    result: RESULT,
    state: 'awaiting_feedback',
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.notEqual(done.resultWithheld, true,
    'the accepted plan executed, so its result is recorded even when a revision is proposed');

  const after = await getWork(db, user, id);
  assert.equal(after.plans.length, 2, 'a genuinely different plan is a new revision');

  const rev1 = after.plans.find((p) => p.revision === 1);
  const rev2 = after.plans.find((p) => p.revision === 2);
  assert.equal(rev1.status, 'accepted',
    `the revision a human accepted is not orphaned by the proposal; got ${rev1.status}`);
  assert.equal((rev1.steps || []).length, PLAN.steps.length,
    'the accepted revision keeps its own steps');
  assert.equal(rev2.status, 'proposed');
  assert.equal(after.work.state, 'awaiting_direction', 'the revision waits for a human');
  assert.equal((after.work.results || []).length, 1, 'the execution result is recorded');

  // Accepting the revision is what retires the earlier acceptance — once.
  const accepted = await acceptWorkPlan(db, user, id, { planId: rev2.id });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const acceptedState = await getWork(db, user, id);
  assert.equal(acceptedState.plans.find((p) => p.revision === 1).status, 'superseded',
    'the replaced acceptance is retired when its replacement is approved');
  assert.equal(acceptedState.plans.find((p) => p.revision === 2).status, 'accepted');
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute'", objectId),
    2, 'each approval queued exactly one execute (the original and the replacement)');
});

// ---- the D3 boundary must stay exactly as it was ---------------------------

test('13e regression: a plan turn with no accepted revision is still a gate and withholds its result', async () => {
  const { db, id } = await guided();
  const turn = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId: turn.actionId, token: turn.token,
    reply: 'Plan and a result.', plan: PLAN, result: RESULT, state: 'awaiting_feedback',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.resultWithheld, true, 'D3: no accepted plan, so the result is withheld');
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'awaiting_direction');
  assert.equal(state.currentPlan.status, 'proposed');
  assert.equal((state.work.results || []).length, 0);
});

test('13e regression: plan → approve → execute → result still completes with one result', async () => {
  const { db, id, exec } = await acceptedAndExecuting();
  const done = await applyAgentResult(db, user, id, {
    actionId: exec.actionId, token: exec.token,
    reply: 'The watch is registered and one dry run is done.',
    result: { summary: 'orbit-competitor-watch registered; dry run clean.', verified: ['cron list'] },
    state: 'completed',
  });
  assert.equal(done.ok, true, JSON.stringify(done));

  const finished = await getWork(db, user, id);
  assert.equal(finished.work.state, 'completed');
  assert.equal(finished.currentPlan.status, 'accepted');
  assert.equal((finished.work.results || []).length, 1);
});
