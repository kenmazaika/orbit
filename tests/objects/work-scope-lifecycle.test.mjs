// K09A — multi-item plan scope lifecycle (§18 B, G; DESIGN D3 §3.4–§3.9).
//
// Drives the real Work domain over the in-memory D1 shim: items seeded from the
// Inbox source or a plan turn, explicit dispositions at acceptance, the stored
// accepted scope, scope-change review during execution, per-item results with
// prerequisite enforcement, and retry/duplicate safety.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, claimAction } from '../../worker/objects/service.ts';
import {
  createWork, getWork, applyAgentResult, acceptWorkPlan, postWorkMessage,
} from '../../worker/objects/work.ts';

const user = userPrincipal();
const batch1 = JSON.parse(readFileSync(new URL('./fixtures/k09-batch1-items.json', import.meta.url), 'utf8')).items;
const batch2 = JSON.parse(readFileSync(new URL('./fixtures/k09-batch2-items.json', import.meta.url), 'utf8'));

const STEPS = [
  { title: 'Confirm current state', detail: 'Read the relevant surfaces first.' },
  { title: 'Apply the approved changes', detail: 'Only the included items.' },
  { title: 'Verify and report', detail: 'Record per-item outcomes.' },
];

async function guidedWithSource(items = batch1) {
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

/** Claim the queued action; if none is queued (a turn ended and the ball is
 *  with the human), post a message first — that is what queues the next turn. */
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
  const res = await runTurn(db, id, {
    reply: 'Here is the plan.',
    plan,
    state: 'awaiting_direction',
  });
  assert.equal(res.ok, true, `plan turn failed: ${JSON.stringify(res)}`);
  return res;
}

async function accept(db, id, body = {}) {
  const state = await getWork(db, user, id);
  const planId = state.currentPlan?.id;
  assert.ok(planId, 'a current plan exists');
  return acceptWorkPlan(db, user, id, { planId, idempotencyKey: `accept:${planId}`, ...body });
}

async function objectIdOf(db, id) {
  const state = await getWork(db, user, id);
  return state.work.objectId;
}

async function executeAction(db, id) {
  const objectId = await objectIdOf(db, id);
  const row = await db.prepare(
    `SELECT * FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute' ORDER BY created_at DESC LIMIT 1`)
    .bind(objectId).first();
  return row || null;
}

async function eventsOf(db, id, type) {
  const objectId = await objectIdOf(db, id);
  const rows = await db.prepare(
    `SELECT payload_json FROM obj_events WHERE object_id = ? AND type = ? ORDER BY created_at ASC`)
    .bind(objectId, type).all();
  return (rows.results || rows || []).map((r) => JSON.parse(r.payload_json));
}

async function count(db, sql, ...params) {
  const row = await db.prepare(sql).bind(...params).first();
  return Number(row?.n || 0);
}

async function postExecutionResult(db, id, result, extra = {}) {
  return runTurn(db, id, { result, ...extra });
}

// ---- plan items: seed from source, explicit items, merge preservation ------

test('a plan that omits items seeds the nine source items with source "inbox"', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Fix the grouped issues', rationale: 'Low-risk batch.', steps: STEPS });
  const state = await getWork(db, user, id);
  const plan = state.currentPlan;
  assert.equal(plan.items.length, 9);
  assert.equal(plan.source, 'inbox');
  assert.deepEqual(plan.counts, { total: 9, included: 9, excluded: 0, conditional: 0, blocked: 0 });
  assert.equal(plan.items[0].id, 'B1-01');
  assert.equal(plan.items[0].disposition, 'included');
  assert.equal(plan.items[0].status, 'pending');
  assert.equal(plan.acceptedScope, undefined, 'a proposed plan has no accepted scope');
});

test('explicit plan.items are normalized and a conditional without a gate is coerced to included', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, {
    goal: 'Batch 2 external distribution',
    steps: STEPS,
    items: batch2.items.map((i) => ({ id: i.id, title: i.title, detail: i.detail, group: i.group })),
  });
  const state = await getWork(db, user, id);
  assert.equal(state.currentPlan.items.length, 12);
  assert.equal(state.currentPlan.source, 'plan');
  assert.equal(state.currentPlan.items.find((i) => i.id === 'B2-05').group, 'B');

  // A second revision may only add a disposition; an ungated conditional is not allowed.
  await runTurn(db, id, {
    state: 'awaiting_direction',
    plan: {
      goal: 'Batch 2 external distribution', steps: STEPS,
      items: batch2.items.map((i) => ({ id: i.id, label: i.title, detail: i.detail, group: i.group,
        ...(i.id === 'B2-01' ? { disposition: 'conditional' } : {}),
        ...(i.id === 'B2-12' ? { disposition: 'excluded' } : {}) })),
    },
  });
  const next = await getWork(db, user, id);
  const items = next.currentPlan.items;
  assert.equal(items.find((i) => i.id === 'B2-01').disposition, 'included', 'ungated conditional coerced to included');
  assert.equal(items.find((i) => i.id === 'B2-12').disposition, 'excluded');
  assert.equal(items.length, 12);
});

test('a later revision that omits an item preserves it with its prior disposition', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, {
    goal: 'Batch 1', steps: STEPS,
    items: batch1.map((i) => ({ id: i.id, title: i.title, detail: i.detail,
      ...(i.id === 'B1-08' ? { disposition: 'excluded' } : {}) })),
  });
  // Revision 2 leaves B1-08 out of its list entirely.
  await runTurn(db, id, {
    state: 'awaiting_direction',
    plan: {
      goal: 'Batch 1', steps: [{ title: 'Confirm current state' }, { title: 'Apply changes' }],
      items: batch1.filter((i) => i.id !== 'B1-08').map((i) => ({ id: i.id, label: i.title })),
    },
  });
  const state = await getWork(db, user, id);
  assert.equal(state.currentPlan.items.length, 9, 'omitted item preserved');
  const kept = state.currentPlan.items.find((i) => i.id === 'B1-08');
  assert.equal(kept.disposition, 'excluded');
  assert.equal(kept.status, 'skipped');
});

test('a restated plan item keeps the gate, group and detail it does not restate (K17-O1, K17-D1)', async () => {
  const source = batch2.items.map((i) => ({ ...i, ...(i.id === 'B2-10' ? { condition: 'eligibility confirms a dataset' } : {}) }));
  const { db, id } = await guidedWithSource(source);

  // Revision 1 carries no items of its own: they seed from the Inbox source, gate and group included.
  await proposePlan(db, id, { goal: 'Batch 2 external distribution', steps: STEPS });
  let plan = (await getWork(db, user, id)).currentPlan;
  assert.equal(plan.items.find((i) => i.id === 'B2-10').condition, 'eligibility confirms a dataset');
  assert.equal(plan.items.find((i) => i.id === 'B2-01').group, 'A');

  // Revision 2 restates every item with only id + label: no group, no condition, no detail.
  await runTurn(db, id, {
    state: 'awaiting_direction',
    plan: { goal: 'Batch 2 external distribution', steps: STEPS, items: batch2.items.map((i) => ({ id: i.id, label: i.title })) },
  });
  plan = (await getWork(db, user, id)).currentPlan;
  const held = plan.items.find((i) => i.id === 'B2-10');
  assert.equal(held.condition, 'eligibility confirms a dataset', 'the gate survived the restatement');
  assert.equal(held.group, 'D', 'the group survived the restatement');
  assert.equal(held.detail, batch2.items.find((i) => i.id === 'B2-10').detail, 'the detail survived the restatement');
  assert.equal(plan.items.find((i) => i.id === 'B2-01').group, 'A', 'every restated item keeps its group');

  // The preserved gate still lets the person hold the item at acceptance.
  const res = await accept(db, id, { dispositions: { 'B2-10': 'conditional' } });
  assert.equal(res.ok, true, `accept with the preserved gate: ${JSON.stringify(res)}`);
  const accepted = (await getWork(db, user, id)).currentPlan.acceptedScope.items.find((i) => i.id === 'B2-10');
  assert.equal(accepted.disposition, 'conditional');
  assert.equal(accepted.condition, 'eligibility confirms a dataset');
});

// ---- acceptance: dispositions, stored scope, errors, idempotency ----------

test('accepting with Skip 8 / Hold 2 stores a 7/1/1 scope and passes it to dispatch', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1 internal fixes', rationale: 'Nine low-risk fixes.', steps: STEPS });

  const res = await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });
  assert.equal(res.ok, true, JSON.stringify(res));

  const state = await getWork(db, user, id);
  const plan = state.currentPlan;
  assert.equal(plan.status, 'accepted');
  assert.deepEqual(plan.counts, { total: 9, included: 7, excluded: 1, conditional: 1, blocked: 0 });
  assert.deepEqual(plan.acceptedScope.counts, { total: 9, included: 7, excluded: 1, conditional: 1, blocked: 0 });
  assert.equal(plan.acceptedScope.plan_id, plan.id);
  assert.match(plan.acceptedScope.hash, /^[0-9a-f]{64}$/);
  assert.equal(plan.acceptedScope.items.length, 9);
  const byId = new Map(plan.acceptedScope.items.map((i) => [i.id, i]));
  assert.equal(byId.get('B1-08').disposition, 'excluded');
  assert.equal(byId.get('B1-08').status, 'skipped');
  assert.equal(byId.get('B1-02').disposition, 'conditional');
  assert.equal(byId.get('B1-02').status, 'not_run');
  assert.equal(byId.get('B1-02').condition, 'fresh deliverability test passes');
  assert.equal(byId.get('B1-01').status, 'pending');

  const action = await executeAction(db, id);
  assert.ok(action, 'an execute action was created');
  const input = JSON.parse(action.input_json);
  assert.equal(input.scope.counts.included, 7);
  assert.equal(input.scope.counts.excluded, 1);
  assert.equal(input.scope.counts.conditional, 1);
  assert.equal(input.scope.hash, plan.acceptedScope.hash);
  assert.equal(input.scope.items.find((i) => i.id === 'B1-08').disposition, 'excluded');
});

test('acceptance refuses unknown ids, bad values, ungated conditionals and an empty scope', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });

  const unknown = await accept(db, id, { dispositions: { NOPE: 'excluded' } });
  assert.equal(unknown.error, 'invalid_disposition');
  assert.equal(unknown.id, 'NOPE');

  const bad = await accept(db, id, { dispositions: { 'B1-01': 'hold' } });
  assert.equal(bad.error, 'invalid_disposition');

  const ungated = await accept(db, id, { dispositions: { 'B1-03': 'conditional' } });
  assert.equal(ungated.error, 'conditional_requires_condition');
  assert.equal(ungated.id, 'B1-03');

  const all = Object.fromEntries(batch1.map((i) => [i.id, 'excluded']));
  const empty = await accept(db, id, { dispositions: all });
  assert.equal(empty.error, 'empty_scope');

  // None of the refused requests accepted the plan or queued execution.
  const state = await getWork(db, user, id);
  assert.equal(state.currentPlan.status, 'proposed');
  assert.equal(await executeAction(db, id), null);
});

test('a second accept is an idempotent duplicate and creates no second action', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });
  const first = await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });
  assert.equal(first.ok, true);
  const again = await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);
  const n = await count(db, `SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND action = 'work.execute'`, await objectIdOf(db, id));
  assert.equal(n, 1);
});

test('a legacy plan with string steps and no items accepts with no scope', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const created = await createWork(db, user, { message: 'Simple single task', mode: 'guided', title: 'Simple task' });
  const id = created.work.id;
  await proposePlan(db, id, {
    goal: 'Do the simple thing',
    steps: ['Check the current state', 'Do the thing', 'Verify it'],
  });
  const state = await getWork(db, user, id);
  assert.deepEqual(state.currentPlan.items, []);
  assert.equal(state.currentPlan.counts.total, 0);
  const res = await accept(db, id);
  assert.equal(res.ok, true, JSON.stringify(res));
  const after = await getWork(db, user, id);
  assert.equal(after.currentPlan.status, 'accepted');
  assert.equal(after.currentPlan.acceptedScope, undefined);
  const action = await executeAction(db, id);
  assert.equal(JSON.parse(action.input_json).scope, undefined);
});

// ---- per-item results, enforcement, retries --------------------------------

test('result.items: excluded and premature conditional reports are refused and flagged', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });
  const accepted = await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });
  assert.equal(accepted.ok, true);

  const res = await postExecutionResult(db, id, {
    summary: 'Ran the approved items.',
    items: [
      { id: 'B1-08', status: 'done', note: 'refreshed anyway' },
      { id: 'B1-02', status: 'done', note: 'closed early' },
      { id: 'B9-99', status: 'done' },
      { id: 'B1-01', status: 'done' },
      { id: 'B1-03', status: 'failed', note: 'timed out' },
    ],
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const state = await getWork(db, user, id);
  const ledger = state.work.itemResults;
  assert.equal(ledger['B1-01'].status, 'done');
  assert.equal(ledger['B1-03'].status, 'failed');
  assert.equal(ledger['B1-03'].note, 'timed out');
  assert.equal(ledger['B1-08'].status, 'violation', 'excluded item is never marked done');
  assert.equal(ledger['B1-02'], undefined, 'conditional stays not_run');
  assert.equal(ledger['B9-99'], undefined, 'unknown id ignored');

  const plan = state.currentPlan;
  const byId = new Map(plan.items.map((i) => [i.id, i]));
  assert.equal(byId.get('B1-01').status, 'done');
  assert.equal(byId.get('B1-08').status, 'skipped');
  assert.equal(byId.get('B1-02').status, 'not_run');
  assert.match(byId.get('B1-08').status_note, /out of scope/);

  const violations = await eventsOf(db, id, 'work.scope_violation');
  assert.deepEqual(violations.map((v) => [v.id, v.reason]).sort(), [
    ['B1-02', 'prerequisite_unmet'],
    ['B1-08', 'excluded_executed'],
    ['B9-99', 'unknown_item'],
  ]);
  const messages = state.messages.filter((m) => m.kind === 'scope_violation');
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /excluded item as done — flagged for review/);
});

test('a conditional item with requires runs only after its prerequisite is done', async () => {
  const { db, id } = await guidedWithSource();
  // B1-02 is conditional and depends on B1-04 (the deliverability-related fix).
  await proposePlan(db, id, {
    goal: 'Batch 1', steps: STEPS,
    items: batch1.map((i) => ({
      id: i.id, title: i.title, detail: i.detail,
      ...(i.id === 'B1-02' ? { requires: ['B1-04'] } : {}),
    })),
  });
  const accepted = await accept(db, id, { dispositions: { 'B1-02': 'conditional', 'B1-08': 'excluded' } });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));

  // Turn 1 reports the conditional done before B1-04 → refused.
  const first = await postExecutionResult(db, id, {
    summary: 'Attempted everything.',
    items: [{ id: 'B1-02', status: 'done' }],
  });
  assert.equal(first.ok, true);
  let state = await getWork(db, user, id);
  assert.equal(state.work.itemResults['B1-02'], undefined);
  let violations = await eventsOf(db, id, 'work.scope_violation');
  assert.deepEqual(violations[0], { ...violations[0], id: 'B1-02', reason: 'prerequisite_unmet', missing: ['B1-04'] });

  // Turn 2 does B1-04, then the conditional.
  const second = await postExecutionResult(db, id, {
    summary: 'Prerequisite done, then the conditional.',
    items: [{ id: 'B1-04', status: 'done' }, { id: 'B1-02', status: 'done', note: 'test passed' }],
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  state = await getWork(db, user, id);
  assert.equal(state.work.itemResults['B1-04'].status, 'done');
  assert.equal(state.work.itemResults['B1-02'].status, 'done');
  assert.equal(state.work.itemResults['B1-02'].note, 'test passed');
  violations = await eventsOf(db, id, 'work.scope_violation');
  assert.equal(violations.length, 1, 'no new violation once the prerequisite is met');
});

test('partial completion is retry-safe: done stays done and only the failed item re-runs', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });
  await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });

  await postExecutionResult(db, id, {
    summary: 'Mostly done.',
    items: [{ id: 'B1-01', status: 'done' }, { id: 'B1-03', status: 'failed', note: 'rate limited' }],
  });

  // Retry turn reports the failed item done and tries to downgrade B1-01.
  const retry = await postExecutionResult(db, id, {
    summary: 'Retried the failed item.',
    items: [{ id: 'B1-03', status: 'done' }, { id: 'B1-01', status: 'failed' }],
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  const state = await getWork(db, user, id);
  assert.equal(state.work.itemResults['B1-03'].status, 'done');
  assert.equal(state.work.itemResults['B1-01'].status, 'done', 'done is sticky across retries');
  const byId = new Map(state.currentPlan.items.map((i) => [i.id, i]));
  assert.equal(byId.get('B1-01').status, 'done');
  assert.equal(byId.get('B1-03').status, 'done');
  assert.equal(byId.get('B1-02').status, 'not_run');
  assert.equal(byId.get('B1-08').status, 'skipped');
});

// ---- plan revisions while accepted ----------------------------------------

test('a progress restatement during execution merges into the accepted plan without a new revision', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });
  await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });

  const res = await runTurn(db, id, {
    state: 'working', continue: false,
    plan: {
      goal: 'Batch 1',
      steps: [
        { title: 'Confirm current state', status: 'done' },
        { title: 'Apply the approved changes', status: 'active' },
        { title: 'Verify and report', status: 'pending' },
      ],
      items: [{ id: 'B1-01', label: 'Measurement settings', status: 'done' }],
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const state = await getWork(db, user, id);
  assert.equal(state.plans.length, 1, 'no new plan revision for a restatement');
  assert.equal(state.currentPlan.status, 'accepted');
  assert.equal(state.currentPlan.steps[0].status, 'done');
  const byId = new Map(state.currentPlan.items.map((i) => [i.id, i]));
  assert.equal(byId.get('B1-01').status, 'done');
  assert.equal(byId.get('B1-08').disposition, 'excluded');
  assert.equal(byId.get('B1-08').status, 'skipped');
});

test('an incoming revision with a different included set becomes a proposed revision awaiting review', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });
  await accept(db, id, { dispositions: { 'B1-08': 'excluded', 'B1-02': 'conditional' } });

  // While executing, the agent now proposes also running B1-08 and skipping B1-03.
  const res = await postExecutionResult(db, id, {
    summary: 'I think we should also refresh the screenshots.',
  }, {
    plan: {
      goal: 'Batch 1 (expanded)',
      steps: STEPS,
      items: batch1.map((i) => ({
        id: i.id, label: i.title,
        ...(i.id === 'B1-08' ? { disposition: 'included' } : {}),
        ...(i.id === 'B1-03' ? { disposition: 'excluded' } : {}),
        ...(i.id === 'B1-02' ? { disposition: 'conditional' } : {}),
      })),
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const state = await getWork(db, user, id);
  // Accepted plan stays accepted with its original scope; the new revision waits.
  const acceptedPlan = state.plans.find((p) => p.id === state.currentPlan?.id) || state.currentPlan;
  const proposed = state.plans.find((p) => p.status === 'proposed');
  assert.ok(proposed, 'a new proposed revision exists');
  assert.equal(proposed.revision, 2);
  assert.equal(proposed.items.find((i) => i.id === 'B1-08').disposition, 'included');
  const priorAccepted = state.plans.find((p) => p.id === proposed.id ? false : p.status === 'accepted');
  assert.ok(priorAccepted, 'the previously accepted plan remains accepted');
  assert.equal(priorAccepted.items.find((i) => i.id === 'B1-08').disposition, 'excluded');
  assert.equal(state.work.state, 'awaiting_direction');
  assert.ok(state.messages.some((m) => m.text === 'Scope changed — review needed before this runs.'));

  const changes = await eventsOf(db, id, 'work.scope_change');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].from, priorAccepted.id);
  assert.equal(changes[0].to, proposed.id);
  assert.deepEqual(changes[0].added, ['B1-08']);
  assert.deepEqual(changes[0].removed, ['B1-03']);
  assert.ok(changes[0].changed.includes('B1-03'));

  // Accepting the new revision retires the old acceptance and recomputes the scope.
  const next = await accept(db, id);
  assert.equal(next.ok, true, JSON.stringify(next));
  const after = await getWork(db, user, id);
  assert.equal(after.currentPlan.id, proposed.id);
  assert.equal(after.currentPlan.status, 'accepted');
  assert.equal(after.currentPlan.counts.excluded, 1);
  assert.equal(after.plans.find((p) => p.id === priorAccepted.id).status, 'superseded');
});

test('an unknown id added by an incoming plan counts as a scope change', async () => {
  const { db, id } = await guidedWithSource();
  await proposePlan(db, id, { goal: 'Batch 1', steps: STEPS });
  await accept(db, id, { dispositions: { 'B1-08': 'excluded' } });

  await runTurn(db, id, {
    state: 'awaiting_direction',
    plan: {
      goal: 'Batch 1', steps: STEPS,
      items: batch1.map((i) => ({ id: i.id, label: i.title })).concat([{ id: 'B1-99', label: 'Something new' }]),
    },
  });
  const state = await getWork(db, user, id);
  assert.equal(state.plans.filter((p) => p.status === 'proposed').length, 1);
  const changes = await eventsOf(db, id, 'work.scope_change');
  assert.equal(changes.length, 1);
  assert.ok(changes[0].added.includes('B1-99'));
});
