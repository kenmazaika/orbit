// Explore proposed plan: skill + Deliver-to selection, honoured on execution.
//
// The plan object carries the two choices the person can still change before
// approving (drafting skill, delivery destination). Both are stored on the plan,
// carried on the execution action, and enforced by applyAgentResult: an artifact
// destination is not satisfied by a different artifact, and a session destination
// closes without creating one. Execute-mode sessions start in working and never
// gate on a plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, claimAction, listRelations,
} from '../../worker/objects/service.ts';
import {
  createWork, getWork, applyAgentResult, acceptWorkPlan, patchWorkPlan,
  startDraft, draftOptions, closeWork, DRAFT_DEFAULT_SKILL,
} from '../../worker/objects/work.ts';
import { syncWorkflows } from '../../worker/objects/workflows.ts';
import { queueForBridge } from '../../worker/objects/migrate.ts';

const user = userPrincipal();

const BRIEF = {
  working_thesis: 'Attention, not token cost, is the bottleneck for long-horizon agents.',
  angle: 'A field note from a weekend sprint.',
  audience: 'Engineers running multi-hour agent work.',
  evidence: ['one weekend sprint log'],
};

const EXPLORE_PLAN = {
  goal: 'Write a field guide to long-horizon agent projects, anchored in one weekend sprint.',
  rationale: 'The sprint shows the shape of the workflow without inventing results.',
  steps: [
    { title: 'Gather the source material', detail: 'The sprint report, the dictation, the screenshots.' },
    { title: 'Draft the article', detail: 'Lead with the bottleneck: attention, not tokens.' },
    { title: 'Fact-check and refine', detail: 'Numbers match the sprint log.' },
  ],
};

async function seeded() {
  const db = makeDb();
  await ensureWorkspace(db);
  await syncWorkflows(db, user, {
    workflows: [
      { skill: 'editorial-explore', workflow: 'explore', label: 'Editorial Explore', resultKind: 'other' },
      { skill: DRAFT_DEFAULT_SKILL, workflow: 'artifact', label: 'Working Draft', resultKind: 'revision' },
      { skill: 'blog-author', workflow: 'artifact', label: 'Write a blog post', resultKind: 'revision' },
      { skill: 'document-review', workflow: 'artifact', label: 'Document Review', resultKind: 'review' },
    ],
  });
  const work = await createWork(db, user, {
    message: 'I want to write about long-horizon agent projects.', mode: 'explore', workflow: 'editorial-explore',
  });
  assert.ok(work.work, `session created: ${JSON.stringify(work)}`);
  return { db, id: work.work.id };
}

async function claimActive(db, id) {
  const state = await getWork(db, user, id);
  const actionId = state?.activeAction?.id;
  assert.ok(actionId, 'an action is queued');
  const claim = await claimAction(db, user, actionId, 'test-bridge');
  assert.equal(claim.ok, true, `claim failed: ${JSON.stringify(claim)}`);
  return { actionId, token: claim.token };
}

async function toProposedPlan(db, id) {
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'We have enough to draft. Here is the plan.',
    brief: BRIEF,
    plan: EXPLORE_PLAN,
    state: 'exploring',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const state = await getWork(db, user, id);
  assert.equal(state.currentPlan?.status, 'proposed');
  assert.equal(state.work.state, 'awaiting_direction');
  return state;
}

async function artifact(db, externalId, title) {
  const made = await createObject(db, user, { kind: 'orbit.artifact', externalId, title, data: {} });
  assert.ok(made);
  return made;
}

async function deliverRevision(db, art, content = '# Draft\n\nAttention is the bottleneck.\n') {
  const made = await createRevision(db, user, art.id, { content, source: 'workflow' });
  assert.ok(made.revision, JSON.stringify(made));
  return made.revision;
}

test('an Explore turn that proposes a plan carries a default drafting skill and Orbit Artifact destination', async () => {
  const { db, id } = await seeded();
  const state = await toProposedPlan(db, id);
  assert.equal(state.currentPlan.skill, DRAFT_DEFAULT_SKILL);
  assert.deepEqual(state.currentPlan.deliverTo, { kind: 'artifact', mode: 'new' });
  assert.equal(state.messages.filter((m) => m.kind === 'plan').length, 1);
});

test('the person can change skill and destination before approval; both are carried on the action', async () => {
  const { db, id } = await seeded();
  await toProposedPlan(db, id);
  const target = await artifact(db, 'existing-art', 'Existing target');
  const patched = await patchWorkPlan(db, user, id, {
    skill: 'blog-author',
    deliver_to: { kind: 'artifact', mode: 'existing', artifact_id: 'existing-art' },
  });
  assert.equal(patched.ok, true, JSON.stringify(patched));
  assert.equal(patched.plan.skill, 'blog-author');
  assert.deepEqual(patched.plan.deliverTo, { kind: 'artifact', mode: 'existing', artifact_id: 'existing-art' });

  const bad = await patchWorkPlan(db, user, id, { skill: 'not-installed' });
  assert.equal(bad.error, 'invalid_workflow');
  const badDest = await patchWorkPlan(db, user, id, { deliver_to: { kind: 'artifact', mode: 'existing', artifact_id: 'nope' } });
  assert.equal(badDest.error, 'invalid_destination');

  const accepted = await acceptWorkPlan(db, user, id, {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const row = await db.prepare('SELECT workflow, input_json FROM obj_agent_actions WHERE id = ?').bind(accepted.actionId).first();
  assert.equal(row.workflow, 'blog-author', 'the selected skill is on the action the bridge turns into a skill block');
  const input = JSON.parse(row.input_json);
  assert.equal(input.skill, 'blog-author');
  assert.deepEqual(input.deliver_to, { kind: 'artifact', mode: 'existing', artifact_id: 'existing-art' });
  assert.equal(input.draft, true);
  assert.equal(input.brief_revision, 1);
  assert.equal(input.brief.working_thesis, BRIEF.working_thesis);
  // After acceptance the plan selections are frozen.
  const late = await patchWorkPlan(db, user, id, { skill: 'document-review' });
  assert.equal(late.error, 'plan_not_proposed');
});

test('delivering to an existing artifact revises that artifact and links it to the Work session', async () => {
  const { db, id } = await seeded();
  const target = await artifact(db, 'target-art', 'Long-horizon agent projects');
  await toProposedPlan(db, id);
  await patchWorkPlan(db, user, id, { skill: 'blog-author', deliver_to: { kind: 'artifact', mode: 'existing', artifact_id: 'target-art' } });
  const accepted = await acceptWorkPlan(db, user, id, {});
  const { actionId, token } = await claimActive(db, id);
  assert.equal(actionId, accepted.actionId);

  // Landing in a different artifact does not satisfy the chosen destination.
  const other = await artifact(db, 'other-art', 'Someone else');
  const otherRev = await deliverRevision(db, other);
  const wrong = await applyAgentResult(db, user, id, {
    actionId, token, reply: 'Drafted.', state: 'completed',
    result: { summary: 'Drafted', delivery: { confirmed: true, artifactId: 'other-art', revisionId: otherRev.id } },
  });
  assert.equal(wrong.ok, true);
  let state = await getWork(db, user, id);
  assert.equal(state.work.state, 'awaiting_feedback', 'a wrong destination leaves the Work open');
  assert.equal(state.work.draftError.code, 'wrong_destination');

  // A deliberate retry queues a fresh action that lands in the chosen artifact.
  const retried = await startDraft(db, user, id, {
    workflow: 'blog-author', deliver_to: { kind: 'artifact', mode: 'existing', artifact_id: 'target-art' },
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const second = await claimActive(db, id);
  assert.equal(second.actionId, retried.actionId);
  const rightRev = await deliverRevision(db, target);
  const good = await applyAgentResult(db, user, id, {
    actionId: second.actionId, token: second.token, reply: 'Drafted.', state: 'completed',
    result: { summary: 'Drafted', delivery: { confirmed: true, artifactId: 'target-art', revisionId: rightRev.id, number: 2 } },
  });
  assert.equal(good.ok, true);
  state = await getWork(db, user, id);
  assert.equal(state.work.state, 'completed');
  assert.equal(state.work.draft.artifact_id, target.id);
  assert.equal(state.work.draft.delivered_to, 'artifact');
  const relations = await listRelations(db, user, state.work.objectId);
  assert.ok(relations.some((r) => r.relation === 'produced' && r.to_object_id === target.id), 'artifact is linked to the Work session');
  const events = await db.prepare("SELECT payload_json FROM obj_events WHERE object_id = ? AND type = 'work.draft_created'").bind(state.work.objectId).all();
  assert.equal(events.results.length, 1);
  const payload = JSON.parse(events.results[0].payload_json);
  assert.equal(payload.artifact_id, target.id);
  assert.equal(payload.workflow, 'blog-author');
});

test('choosing this Work session closes without creating an artifact', async () => {
  const { db, id } = await seeded();
  await toProposedPlan(db, id);
  const patched = await patchWorkPlan(db, user, id, { skill: 'blog-author', deliver_to: { kind: 'session' } });
  assert.equal(patched.plan.deliverTo.kind, 'session');
  await acceptWorkPlan(db, user, id, {});
  const { actionId, token } = await claimActive(db, id);
  const before = await db.prepare("SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.artifact'").first();
  const res = await applyAgentResult(db, user, id, {
    actionId, token, reply: '# The draft\n\nAttention is the bottleneck.', state: 'completed',
    result: { summary: 'Draft written in the conversation.' },
  });
  assert.equal(res.ok, true);
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'completed');
  assert.equal(state.work.draft.delivered_to, 'session');
  assert.equal(state.work.draft.artifact_id, undefined);
  const after = await db.prepare("SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.artifact'").first();
  assert.equal(Number(after.n), Number(before.n), 'no artifact was created for a session destination');
});

test('startDraft honours a Deliver-to override and draftOptions exposes skills and destinations', async () => {
  const { db, id } = await seeded();
  const target = await artifact(db, 'draft-target', 'Existing essay');
  await toProposedPlan(db, id);
  const options = await draftOptions(db, user, id);
  assert.ok(options.skills.some((s) => s.skill === 'blog-author'));
  assert.ok(options.destinations.some((d) => d.kind === 'session'));
  assert.ok(options.destinations.some((d) => d.kind === 'artifact' && d.mode === 'new'));
  assert.ok(options.destinations.some((d) => d.kind === 'artifact' && d.mode === 'existing' && d.artifact_id === 'draft-target'));
  assert.equal(options.default, DRAFT_DEFAULT_SKILL);

  const started = await startDraft(db, user, id, {
    workflow: 'blog-author', deliver_to: { kind: 'artifact', mode: 'existing', artifact_id: 'draft-target' },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const row = await db.prepare('SELECT workflow, input_json FROM obj_agent_actions WHERE id = ?').bind(started.actionId).first();
  assert.equal(row.workflow, 'blog-author');
  const input = JSON.parse(row.input_json);
  assert.equal(input.deliver_to.kind, 'artifact');
  assert.equal(input.deliver_to.artifact_id, 'draft-target');

  const { actionId, token } = await claimActive(db, id);
  assert.equal(actionId, started.actionId);
  const rev = await deliverRevision(db, target);
  await applyAgentResult(db, user, id, {
    actionId, token, reply: 'Drafted.', state: 'completed',
    result: { summary: 'Drafted', delivery: { confirmed: true, artifactId: 'draft-target', revisionId: rev.id } },
  });
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'completed');
  assert.equal(state.work.draft.artifact_id, target.id);
});

test('the dispatch request carries the skill and deliver-to the person chose', async () => {
  const { db, id } = await seeded();
  await toProposedPlan(db, id);
  const target = await artifact(db, 'dispatch-target', 'Existing essay');
  await patchWorkPlan(db, user, id, {
    skill: 'blog-author',
    deliver_to: { kind: 'artifact', mode: 'existing', artifact_id: 'dispatch-target' },
  });
  await acceptWorkPlan(db, user, id, {});
  const requests = await queueForBridge(db, user, 10);
  const req = requests.find((r) => r.kind === 'work' && r.work_id === id);
  assert.ok(req, 'the execute action is dispatched to the bridge');
  assert.equal(req.workflow, 'blog-author', 'the selected skill travels with the dispatch');
  assert.equal(req.input.skill, 'blog-author');
  assert.deepEqual(req.input.deliver_to, { kind: 'artifact', mode: 'existing', artifact_id: target.external_id || target.id });
});

test('execute mode starts in working with no plan gate, and a reported plan is progress', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  await syncWorkflows(db, user, {
    workflows: [{ skill: 'blog-author', workflow: 'artifact', label: 'Write a blog post', resultKind: 'revision' }],
  });
  const created = await createWork(db, user, {
    message: 'Fix the broken internal link on the pricing page.', mode: 'execute', workflow: 'blog-author',
  });
  assert.equal(created.error, undefined, JSON.stringify(created));
  let state = await getWork(db, user, created.work.id);
  assert.equal(state.work.state, 'working', 'execute mode does not start in preparing');
  assert.equal(state.work.mode, 'execute');
  assert.equal(state.activeAction.mode, 'execute');
  assert.equal(state.activeAction.workflow, 'blog-author');
  const { actionId, token } = await claimActive(db, created.work.id);
  const res = await applyAgentResult(db, user, created.work.id, {
    actionId, token,
    reply: 'Fixed.',
    plan: { goal: 'Fix the link', steps: [{ title: 'Edit the page', status: 'done' }] },
    result: { summary: 'Updated the link.', verified: ['pricing page returns 200'] },
    state: 'completed',
  });
  assert.equal(res.ok, true);
  assert.equal(res.resultWithheld, undefined, 'an execute-mode plan is progress, not an approval gate');
  state = await getWork(db, user, created.work.id);
  assert.equal(state.work.state, 'completed');
  assert.equal(state.work.result.summary, 'Updated the link.');
  assert.equal(state.currentPlan.status, 'applied');
});

test('closing a session keeps the original context and history intact', async () => {
  const { db, id } = await seeded();
  await toProposedPlan(db, id);
  await acceptWorkPlan(db, user, id, { skill: 'blog-author', deliver_to: { kind: 'session' } });
  const { actionId, token } = await claimActive(db, id);
  await applyAgentResult(db, user, id, { actionId, token, reply: 'Done in the thread.', state: 'completed' });
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'completed');
  assert.ok(state.messages.find((m) => m.kind === 'genesis'), 'original submission is still the first turn');
  assert.ok(state.messages.find((m) => m.kind === 'plan'), 'the proposed plan turn is preserved');
  assert.equal(state.brief.content.working_thesis, BRIEF.working_thesis);
});
