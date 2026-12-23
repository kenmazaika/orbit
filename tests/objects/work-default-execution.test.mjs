// K08 — ordinary default execution is the real guided path (§4, DESIGN D2).
//
// The defect: a guided Work session created from an ordinary Inbox action was
// coerced by the UI's `/draft` fallbacks into a made-up drafting skill and a new
// Orbit Artifact (the "Article Writer → Orbit Artifact (new)" screenshot). This
// file pins down the real path all the way through plan → approval → dispatch →
// reload/resume → completion, and keeps Explore's intentional artifact workflow
// working.
//
//   * A guided Inbox→Work session accepts a plan with no skill and no deliver_to;
//     `defaultAction` is derived true; `/draft` returns nulls + empty pickers.
//   * Approval with no overrides creates a `work.execute` with no workflow column,
//     `input.skill: null`, `input.deliver_to: null`; nothing creates an artifact.
//   * Reload/resume re-derives the same default (no skill re-introduced).
//   * An intentionally chosen skill/destination on an Explore plan still works.
//   * A legacy stored plan naming an uninstalled skill is presented as default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, claimAction,
} from '../../worker/objects/service.ts';
import {
  getWork, applyAgentResult, acceptWorkPlan, draftOptions, moveInboxToWork, createWork,
} from '../../worker/objects/work.ts';
import { syncWorkflows } from '../../worker/objects/workflows.ts';
import { queueForBridge } from '../../worker/objects/migrate.ts';

const user = userPrincipal();

const CATALOG = [
  { skill: 'editorial-explore', workflow: 'explore', label: 'Editorial Explore', resultKind: 'other' },
  { skill: 'working-draft', workflow: 'artifact', label: 'Working Draft', resultKind: 'revision' },
  { skill: 'blog-author', workflow: 'artifact', label: 'Write a blog post', resultKind: 'revision' },
  { skill: 'document-review', workflow: 'artifact', label: 'Document Review', resultKind: 'review' },
];

const PLAN = {
  goal: 'Submit the existing Hermes article to The Pragmatic Engineer.',
  rationale: 'The venue matches the piece; nothing has been sent yet.',
  steps: [
    { title: 'Confirm the submission requirements', detail: 'Check the venue guidelines.' },
    { title: 'Send the existing article', detail: 'No rewrite, no new artifact.' },
    { title: 'Verify the submission was accepted', detail: 'Record the confirmation.' },
  ],
};

async function seeded() {
  const db = makeDb();
  await ensureWorkspace(db);
  await syncWorkflows(db, user, { workflows: CATALOG });
  return db;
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

/** A simple, ordinary Inbox action moved into Work in Guided (the default) mode. */
async function guidedFromInbox(db, title = 'Submit the existing article to The Pragmatic Engineer') {
  const made = await createInboxItem(db, user, {
    type: 'decision',
    title,
    body: 'Submit the existing Hermes article to The Pragmatic Engineer. Nothing has been sent yet.',
    summary: 'Submit an existing article.',
    choices: ['Approve'],
    outcome: 'work',
  });
  assert.ok(made.item, JSON.stringify(made));
  const moved = await moveInboxToWork(db, user, made.item.id, { mode: 'guided' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  return { id: moved.workId, item: made.item };
}

/** Run the bridge's plan turn for a proposed plan (as the stub agent would). */
async function proposePlan(db, id, plan = PLAN) {
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'Here is the plan. Nothing has been sent.',
    plan,
    state: 'awaiting_direction',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return getWork(db, user, id);
}

// ---- §18 A: simple Inbox→Work ordinary action, end to end ------------------

test('A: a simple Inbox→Work action plans with no skill and no delivery, and approves into a default execute', async () => {
  const db = await seeded();
  const { id } = await guidedFromInbox(db);

  const proposed = await proposePlan(db, id);
  assert.equal(proposed.work.mode, 'guided');
  assert.equal(proposed.work.state, 'awaiting_direction');
  assert.equal(proposed.currentPlan.status, 'proposed');
  assert.equal(proposed.currentPlan.skill, null, 'no specialized skill is invented');
  assert.equal(proposed.currentPlan.deliverTo, null, 'no delivery destination is invented');
  assert.equal(proposed.currentPlan.defaultAction, true, 'the derived default action is true');

  // /draft for a non-explore session is mode-aware: nulls + empty pickers, keys kept.
  const options = await draftOptions(db, user, id);
  assert.equal(options.blocker, 'not_explore');
  assert.deepEqual(options.eligible, []);
  assert.deepEqual(options.skills, []);
  assert.deepEqual(options.destinations, []);
  assert.equal(options.default, null);
  assert.equal(options.defaultDeliverTo, null);
  assert.equal(options.planSkillAvailable, true);
  assert.equal(options.canCreate, false);
  for (const key of ['canCreate', 'blocker', 'state', 'eligible', 'skills', 'destinations', 'default', 'defaultDeliverTo', 'plan', 'brief', 'briefRevision']) {
    assert.ok(key in options, `response key "${key}" is preserved`);
  }

  // Approval posts no overrides (the UI sends none for a default plan).
  const artifactsBefore = await count(db, "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.artifact'");
  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));

  const actionRow = await db.prepare('SELECT workflow, input_json FROM obj_agent_actions WHERE id = ?')
    .bind(accepted.actionId).first();
  assert.equal(actionRow.workflow, null, 'default execution has no workflow on the action');
  const input = JSON.parse(actionRow.input_json);
  assert.equal(input.skill, null);
  assert.equal(input.deliver_to, null);
  assert.equal(input.workflow, null);

  // Dispatch: the bridge request carries no workflow, no destination.
  const requests = await queueForBridge(db, user, 20);
  const req = requests.find((r) => r.kind === 'work' && r.work_id === id);
  assert.ok(req, 'the execute action is dispatched to the bridge');
  assert.equal(req.workflow || null, null, 'no workflow travels with the dispatch');
  assert.equal(req.input.skill ?? null, null);
  assert.equal(req.input.deliver_to ?? null, null);

  // Execute and complete with an ordinary result — still no artifact.
  const { actionId, token } = await claimActive(db, id);
  assert.equal(actionId, accepted.actionId);
  const done = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'Submitted the existing article to The Pragmatic Engineer and logged the confirmation.',
    result: { summary: 'Article submitted; confirmation received.', verified: ['submission confirmation'] },
    state: 'completed',
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  const finished = await getWork(db, user, id);
  assert.equal(finished.work.state, 'completed');
  assert.equal((finished.work.results || []).length, 1);
  assert.equal(finished.work.result.summary, 'Article submitted; confirmation received.');
  assert.equal(finished.currentPlan.status, 'accepted');
  assert.equal(finished.currentPlan.defaultAction, true);
  const artifactsAfter = await count(db, "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.artifact'");
  assert.equal(artifactsAfter, artifactsBefore, 'no writing artifact was created for ordinary execution');
});

test('A: reload/resume after approval keeps the default action and creates no skill on a follow-up turn', async () => {
  const db = await seeded();
  const { id } = await guidedFromInbox(db);
  await proposePlan(db, id);
  await acceptWorkPlan(db, user, id, {});

  // Reload: GET /work/:id re-derives the default from the stored plan.
  const reloaded = await getWork(db, user, id);
  assert.equal(reloaded.currentPlan.status, 'accepted');
  assert.equal(reloaded.currentPlan.skill, null);
  assert.equal(reloaded.currentPlan.deliverTo, null);
  assert.equal(reloaded.currentPlan.defaultAction, true);
  assert.equal((await draftOptions(db, user, id)).default, null, 'a reloaded accept never re-introduces a skill');

  // Complete the execute, then a follow-up plan turn still sees no skill.
  const exec = await claimActive(db, id);
  await applyAgentResult(db, user, id, {
    actionId: exec.actionId, token: exec.token,
    reply: 'Sent.', result: { summary: 'Sent and confirmed.' }, state: 'completed',
  });
  const after = await getWork(db, user, id);
  assert.equal(after.work.state, 'completed');
  assert.equal(after.currentPlan.defaultAction, true);
});

// ---- intentional specialized selection (guided with explicit skill) --------

test('an intentionally declared skill and destination on a guided plan are kept and dispatched', async () => {
  const db = await seeded();
  const { id } = await guidedFromInbox(db, 'Write a new article about long-horizon agents');
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'This genuinely needs the writing workflow. Here is the plan.',
    plan: { ...PLAN, skill: 'blog-author', deliverTo: { kind: 'artifact', mode: 'new' } },
    state: 'awaiting_direction',
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const proposed = await getWork(db, user, id);
  assert.equal(proposed.currentPlan.skill, 'blog-author');
  assert.deepEqual(proposed.currentPlan.deliverTo, { kind: 'artifact', mode: 'new' });
  assert.equal(proposed.currentPlan.defaultAction, false, 'a declared skill is not the default action');
  const options = await draftOptions(db, user, id);
  assert.equal(options.default, 'blog-author');
  assert.deepEqual(options.defaultDeliverTo, { kind: 'artifact', mode: 'new' });
  assert.ok(options.destinations.length > 0, 'a declared destination exposes the picker list');

  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const row = await db.prepare('SELECT workflow, input_json FROM obj_agent_actions WHERE id = ?')
    .bind(accepted.actionId).first();
  assert.equal(row.workflow, 'blog-author');
  const input = JSON.parse(row.input_json);
  assert.equal(input.skill, 'blog-author');
  assert.deepEqual(input.deliver_to, { kind: 'artifact', mode: 'new' });
});

// ---- §18 E: Explore keeps the intentional writing workflow -----------------

test('E: Explore still offers the catalog and artifact destinations and accepts an explicit skill', async () => {
  const db = await seeded();
  const created = await createWork(db, user, {
    message: 'I want to write about long-horizon agent projects.', mode: 'explore', workflow: 'editorial-explore',
  });
  assert.ok(created.work, JSON.stringify(created));
  const id = created.work.id;
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'Enough to draft. Here is the plan.',
    brief: { working_thesis: 'Attention is the bottleneck.' },
    plan: PLAN,
    state: 'exploring',
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const proposed = await getWork(db, user, id);
  assert.equal(proposed.currentPlan.skill, 'working-draft', 'Explore proposes its drafting default');
  assert.deepEqual(proposed.currentPlan.deliverTo, { kind: 'artifact', mode: 'new' });
  assert.equal(proposed.currentPlan.defaultAction, false);

  const options = await draftOptions(db, user, id);
  assert.equal(options.blocker, null);
  assert.ok(options.skills.some((w) => w.skill === 'blog-author'));
  assert.ok(options.destinations.some((d) => d.kind === 'artifact' && d.mode === 'new'));
  assert.ok(options.destinations.some((d) => d.kind === 'session'));

  const accepted = await acceptWorkPlan(db, user, id, {
    skill: 'blog-author', deliver_to: { kind: 'artifact', mode: 'new' },
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const row = await db.prepare('SELECT workflow, input_json FROM obj_agent_actions WHERE id = ?')
    .bind(accepted.actionId).first();
  assert.equal(row.workflow, 'blog-author');
  assert.equal(JSON.parse(row.input_json).skill, 'blog-author');
});

// ---- §18 F: legacy stored plan with an uninstalled skill --------------------

test('F: a legacy stored plan naming an uninstalled skill is presented as the default and never sent back', async () => {
  const db = await seeded();
  const { id } = await guidedFromInbox(db);
  const proposed = await proposePlan(db, id);

  // Simulate a persisted plan from an older catalog that named a skill this
  // workspace no longer installs.
  const planRow = await db.prepare("SELECT id, data_json FROM obj_objects WHERE kind = 'orbit.work_plan' AND id = ?")
    .bind(proposed.currentPlan.objectId).first();
  const data = JSON.parse(planRow.data_json);
  data.skill = 'obsolete-writer';
  await db.prepare('UPDATE obj_objects SET data_json = ? WHERE id = ?')
    .bind(JSON.stringify(data), planRow.id).run();

  const state = await getWork(db, user, id);
  assert.equal(state.currentPlan.skill, 'obsolete-writer');
  const options = await draftOptions(db, user, id);
  assert.equal(options.planSkillAvailable, false);
  assert.equal(options.default, null, 'the uninstalled skill is not offered as a default');
  assert.equal(options.plan.defaultAction, true, 'the view falls back to the default action');
  assert.deepEqual(options.eligible, []);

  // Accepting without an override never writes the obsolete skill onto the action.
  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const row = await db.prepare('SELECT workflow, input_json FROM obj_agent_actions WHERE id = ?')
    .bind(accepted.actionId).first();
  assert.equal(row.workflow, null);
  assert.equal(JSON.parse(row.input_json).skill, null);
});
