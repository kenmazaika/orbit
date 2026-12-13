// D3 — a plan that arrives with a result must not bypass approval.
//
// The journey-4 shape: one guided turn returns a plan AND a result, and the agent
// declares 'awaiting_feedback'. The product stored the plan `applied`, landed the
// session in `awaiting_feedback`, and rendered no approval control — so a plan was
// treated as executed before any human accepted it.
//
// A plan is never evidence of execution. This test drives the real Work domain
// through the in-memory D1 shim and asserts:
//   (a) the turn creates no schedule/job/dispatch action and records no result as
//       execution,
//   (b) the session does not end in `awaiting_feedback` with an `applied` plan,
//   (c) approval is reachable — the API accepts the plan and queues exactly one
//       `work.execute`, and the session then completes with a recorded result.
// It also keeps the plan-only path (journey 1) green.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, claimAction } from '../../worker/objects/service.ts';
import {
  createWork, getWork, applyAgentResult, acceptWorkPlan,
} from '../../worker/objects/work.ts';

const user = userPrincipal();

const PLAN = {
  goal: 'Set up one recurring watch, approved before it runs on a schedule.',
  rationale: 'A weekly competitor watch is the cheapest useful recurring look.',
  steps: [
    { title: 'Confirm the target surfaces', detail: 'Public pages only.' },
    { title: 'Register the Monday watch', detail: 'Nothing runs until approved.' },
    { title: 'Validate one run on demand', detail: 'Then tune the cadence.' },
  ],
};
const RESULT = {
  summary: 'Registered orbit-competitor-watch on the scheduler for Monday 07:00 UTC.',
  verified: ['cron list shows orbit-competitor-watch'],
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

// ---- the failing case ------------------------------------------------------

test('D3: a plan delivered with a result waits for a human and creates no side effect', async () => {
  const { db, id } = await guided();
  const { actionId, token } = await claimActive(db, id);

  // Exactly what the journey-4 plan turn posted: plan + result + agent-declared
  // 'awaiting_feedback' (the agent chose it because it also reported a result).
  const res = await applyAgentResult(db, user, id, {
    actionId,
    token,
    reply: 'Here is the plan, and I also set up the schedule.',
    plan: PLAN,
    result: RESULT,
    state: 'awaiting_feedback',
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  // (a) no side effect was created from this turn.
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.workflow_installation'"),
    0, 'no workflow installation / schedule');
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE action LIKE 'workflow.%' OR action LIKE 'dispatch.%'"),
    0, 'no schedule or dispatch action queued');
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_objects WHERE kind LIKE '%dispatch%'"),
    0, 'no dispatch object created');

  const state = await getWork(db, user, id);

  // (b) it is not 'awaiting_feedback' with an applied plan.
  assert.equal(state.work.state, 'awaiting_direction',
    `expected awaiting_direction, got ${state.work.state} with plan ${state.currentPlan?.status}`);
  assert.equal(state.currentPlan.status, 'proposed',
    `a plan delivered with a result must stay proposed, got ${state.currentPlan.status}`);
  assert.notEqual(state.work.state, 'awaiting_feedback');

  // The co-delivered result is not stored as evidence that the plan ran.
  assert.equal(Array.isArray(state.work.results) ? state.work.results.length : 0, 0,
    'a co-delivered result must not be recorded as execution before approval');
  assert.equal(state.work.result || null, null,
    'the legacy latest-result field must stay empty before approval');

  // (c) approval is reachable: the human control maps to acceptWorkPlan.
  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, `accept failed: ${JSON.stringify(accepted)}`);

  const executing = await count(db,
    "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute'",
    state.work.objectId);
  assert.equal(executing, 1, 'approval queues exactly one work.execute');

  const after = await getWork(db, user, id);
  assert.equal(after.currentPlan.status, 'accepted');
  assert.equal(after.work.state === 'awaiting_feedback' || after.work.state === 'working', true,
    `after approval the session resumes; got ${after.work.state}`);
});

// ---- D3c: approval executes once and records a result ----------------------

test('D3c: after approval exactly one execute is queued and the session completes with a result', async () => {
  const { db, id } = await guided();
  const planTurn = await claimActive(db, id);
  await applyAgentResult(db, user, id, {
    actionId: planTurn.actionId, token: planTurn.token,
    reply: 'Plan ready.', plan: PLAN, state: 'awaiting_feedback',
  });

  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));

  // Claim and complete the single execute action the approval queued.
  const exec = await claimActive(db, id);
  const state = await getWork(db, user, id);
  assert.equal(state.activeAction.action, 'work.execute');
  const done = await applyAgentResult(db, user, id, {
    actionId: exec.actionId, token: exec.token,
    reply: 'The watch is registered and one dry run is done.',
    result: { summary: 'orbit-competitor-watch registered; dry run clean.', verified: ['cron list'] },
    state: 'completed',
  });
  assert.equal(done.ok, true, JSON.stringify(done));

  const finished = await getWork(db, user, id);
  assert.equal(finished.work.state, 'completed');
  assert.equal(finished.currentPlan.status, 'accepted', 'an accepted plan stays accepted');
  assert.equal((finished.work.results || []).length, 1, 'the execution result is recorded once');
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute'",
      finished.work.objectId),
    1, 'no second execute was queued');
});

// ---- D3b: a schedule changed during the plan turn is surfaced, not swallowed --

test('D3b: side effects the bridge observed during a plan turn are flagged and never auto-continue', async () => {
  const { db, id } = await guided();
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'Plan ready, and I also registered the Monday job.',
    plan: PLAN,
    result: { summary: 'Registered orbit-competitor-watch on the guest scheduler.' },
    state: 'awaiting_feedback',
    continue: true,
    sideEffects: {
      added: [{ id: 'job-1', name: 'orbit-competitor-watch', cron: '0 7 * * 1' }],
      removed: [],
      changed: [],
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'awaiting_direction', 'the gate holds');
  assert.equal(state.currentPlan.status, 'proposed');
  assert.deepEqual(state.work.planSideEffects?.added?.map((j) => j.name), ['orbit-competitor-watch'],
    'the divergence is stored on the session');
  assert.equal(
    state.messages.some((m) => m.kind === 'plan_side_effects'),
    true, 'the divergence is surfaced to the human');
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute'",
      state.work.objectId),
    0, 'continue:true cannot start execution past an unapproved plan');
});

// ---- the path journey 1 proved must not regress ----------------------------

test('D3 regression: a plan-only turn still lands in awaiting_direction and approve → execute works', async () => {
  const { db, id } = await guided();
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'Here is the plan.',
    plan: PLAN,
    state: 'awaiting_direction',
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'awaiting_direction');
  assert.equal(state.currentPlan.status, 'proposed');

  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const after = await getWork(db, user, id);
  assert.equal(after.currentPlan.status, 'accepted');
  assert.equal(
    await count(db, "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute'",
      after.work.objectId),
    1, 'plan-only path queues exactly one execute on approval');
});
