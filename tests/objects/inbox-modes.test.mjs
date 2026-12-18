// Inbox workflow choice + Execute task routing (sprint card 10).
//
// One routing table (ARCHITECTURE §7.1): every Work mode and every enabled workflow
// in the workspace catalog can be started from an Inbox item; the selected semantics
// propagate to the session, the first dispatched action, and the state machine.
// Execute task is authorization to begin: no plan gate, no repeated confirmation —
// while meaningful approval boundaries (external/irreversible actions, human-only
// routes) stay in force. Context travels Inbox → Work, and repeated taps never start
// a second session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, getInboxItem, claimAction,
  createObject, addRelation,
} from '../../worker/objects/service.ts';
import { createFeedbackRating } from '../../worker/objects/feedback.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { getWork, applyAgentResult, acceptWorkPlan, moveInboxToWork, createWork } from '../../worker/objects/work.ts';
import { inboxWorkOptions, inboxWorkOptionsFrom, withInboxWorkOptions, traceInboxWorkCompletion } from '../../worker/objects/inbox-routing.ts';
import { syncWorkflows, listWorkflows } from '../../worker/objects/workflows.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const principal = userPrincipal();

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

async function catalog(db) {
  const res = await syncWorkflows(db, principal, {
    workflows: [
      { skill: 'editorial-explore', workflow: 'explore', label: 'Editorial Explore', resultKind: 'other' },
      { skill: 'working-draft', workflow: 'artifact', label: 'Working Draft', resultKind: 'revision' },
      { skill: 'blog-author', workflow: 'artifact', label: 'Write a blog post', resultKind: 'revision' },
    ],
  });
  assert.equal(res.ok, true);
  return db;
}

const SAFE_ACTION = {
  kind: 'archive_items',
  label: 'Archive the three duplicate drafts',
  description: 'Move the three duplicate drafts the import created into Archive. Nothing is deleted.',
  reversible: true,
  external: false,
};

async function decisionItem(db, overrides = {}) {
  const made = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Archive the three duplicate drafts',
    body: 'The import created three copies. Archiving keeps them and takes the duplicates out of the list.',
    summary: 'Small, reversible, internal.',
    choices: ['Archive them', 'Leave them'],
    details: { why: 'The list is noisy.', goal: 'A clean drafts list.', next_steps: ['Pick one, then verify the list'] },
    ...overrides,
  });
  assert.ok(made.item, JSON.stringify(made));
  return made.item;
}

async function actionRows(db) {
  return db.raw.prepare(
    `SELECT action, status, workflow, input_json FROM obj_agent_actions WHERE object_id IN (SELECT id FROM obj_objects WHERE kind = 'orbit.work') ORDER BY created_at`,
  ).all();
}

async function workSessions(db) {
  return db.raw.prepare(`SELECT external_id, title, data_json FROM obj_objects WHERE kind = 'orbit.work' AND deleted_at IS NULL`).all();
}

// ------------------------------------------------------------- option list ---

test('the option list is the registry: modes plus enabled workflows only', async () => {
  const db = await catalog(await fresh());
  const options = await inboxWorkOptions(db, principal);
  assert.deepEqual(options.filter((o) => o.kind === 'mode').map((o) => o.id), ['execute', 'guided', 'explore']);
  // listWorkflows orders by workflow type, then label (artifact: Working Draft, Write a blog post).
  assert.deepEqual(options.filter((o) => o.kind === 'workflow').map((o) => o.skill), ['working-draft', 'blog-author', 'editorial-explore']);
  const draft = options.find((o) => o.skill === 'working-draft');
  assert.equal(draft.mode, 'guided');
  const explore = options.find((o) => o.skill === 'editorial-explore');
  assert.equal(explore.mode, 'explore');
  assert.equal(explore.workflow, 'explore');
});

test('an inactive workflow is not offered and Explore can be switched off', async () => {
  const db = await catalog(db0());
  // Deactivate one skill the way a catalog sync that no longer reports it does.
  db.raw.prepare(`UPDATE obj_workflows SET active = 0 WHERE skill = 'blog-author'`).run();
  const options = await inboxWorkOptions(db, principal);
  assert.equal(options.some((o) => o.skill === 'blog-author'), false);
  const noExplore = await inboxWorkOptions(db, principal, { exploreEnabled: false });
  assert.equal(noExplore.some((o) => o.mode === 'explore'), false);
  assert.equal(noExplore.some((o) => o.id === 'explore'), false);
  assert.equal(noExplore.some((o) => o.id === 'guided'), true);
  // A read-only item offers nothing; an ordinary item gets the list.
  assert.deepEqual(withInboxWorkOptions({ read_only: true }, options).work_options, []);
  assert.equal(withInboxWorkOptions({ read_only: false }, options).work_options.length, options.length);
});

test('the catalog ordering and unknown rows are filtered defensively', () => {
  const options = inboxWorkOptionsFrom([
    { skill: 'a', workflow: 'artifact', label: 'A' },
    { skill: 'a', workflow: 'artifact', label: 'A again' },
    { skill: 'b', workflow: 'mystery', label: 'B' },
    { skill: '', workflow: 'artifact', label: 'No skill' },
    { skill: 'c', workflow: 'explore', label: 'C' },
  ]);
  assert.deepEqual(options.filter((o) => o.kind === 'workflow').map((o) => `${o.workflow}:${o.skill}`), ['artifact:a', 'explore:c']);
});

function db0() { return makeDb(); }

// --------------------------------------------------------------- mode routing ---

test('guided is the default: planning action, preparing state, plan gate intact', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'work' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'guided');
  const work = (await getWork(db, principal, res.workId)).work;
  assert.equal(work.mode, 'guided');
  assert.equal(work.state, 'preparing');
  const actions = await actionRows(db);
  assert.equal(actions[0].action, 'work.plan');
});

test('explore runs an explore session with the chosen explore workflow', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, {
    outcome: 'work', mode: 'explore', workflow: 'editorial-explore',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'explore');
  assert.equal(res.workflow, 'editorial-explore');
  const state = await getWork(db, principal, res.workId);
  assert.equal(state.work.mode, 'explore');
  assert.equal(state.work.state, 'exploring');
  const actions = await actionRows(db);
  assert.equal(actions[0].action, 'work.explore');
});

test('a chosen artifact workflow runs in the mode it belongs to and travels on the action', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', workflow: 'blog-author' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'guided');
  assert.equal(res.workflow, 'blog-author');
  const state = await getWork(db, principal, res.workId);
  assert.equal(state.work.mode, 'guided');
  // createWork stores the skill on the session and on the first action the bridge claims.
  const actions = await actionRows(db);
  assert.equal(actions[0].workflow, 'blog-author');
  const work = db.raw.prepare(`SELECT data_json FROM obj_objects WHERE external_id = ?`).get(res.workId);
  assert.match(work.data_json, /"workflow":"blog-author"/);
});

test('an unknown workflow or mode is refused with 400, never guessed', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const badWorkflow = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', workflow: 'not-installed' });
  assert.equal(badWorkflow.error, 'invalid_workflow');
  assert.equal(badWorkflow.status, 400);
  // An explore skill is not an artifact skill: the type must match the mode.
  const wrongType = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', mode: 'guided', workflow: 'editorial-explore' });
  assert.equal(wrongType.error, 'invalid_workflow');
  const badMode = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', mode: 'autopilot' });
  assert.equal(badMode.error, 'invalid_mode');
  assert.equal(badMode.status, 400);
  // Nothing was created by any refusal.
  assert.equal((await workSessions(db)).length, 0);
  assert.equal((await getInboxItem(db, principal, item.id)).status, 'pending');
});

// ------------------------------------------------------------- execute task ---

test('Execute task on an ordinary Inbox item starts Work immediately — no plan gate, no approval', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'execute');
  assert.ok(res.workId, 'a Work record exists for tracking');
  const state = await getWork(db, principal, res.workId);
  // Created in working with one work.execute action queued: no 'preparing', no plan action.
  assert.equal(state.work.mode, 'execute');
  assert.equal(state.work.state, 'working');
  const actions = await actionRows(db);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'work.execute');
  assert.equal(actions[0].status, 'pending');
  assert.match(actions[0].input_json, /"mode":"execute"/);
  assert.equal(state.activeAction?.action === 'work.execute' || state.activeAction?.mode === 'execute', true, JSON.stringify(state.activeAction));
  // The session names the Inbox item it came from, both ways.
  assert.equal(state.work.authorization.kind, 'inbox_outcome');
  assert.equal(state.work.authorization.inbox_item_id, item.id);
  assert.equal(state.work.authorization.mode, 'execute');
  const rel = db.raw.prepare(`SELECT relation FROM obj_relationships WHERE from_object_id = ? OR to_object_id = ?`).all(
    db.raw.prepare(`SELECT id FROM obj_objects WHERE external_id = ?`).get(res.workId).id,
    db.raw.prepare(`SELECT id FROM obj_objects WHERE external_id = ?`).get(res.workId).id,
  ).map((r) => r.relation);
  assert.ok(rel.includes('started_from'), `work → item relation recorded: ${rel}`);
});

test('an execute-mode turn that reports a plan is progress, never an approval gate', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const started = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  const state = await getWork(db, principal, started.workId);
  const actionId = state.activeAction.id;
  const claim = await claimAction(db, principal, actionId, 'test-bridge');
  assert.equal(claim.ok, true);
  const applied = await applyAgentResult(db, principal, started.workId, {
    actionId, token: claim.token,
    reply: 'Archived the duplicates; checking the list now.',
    plan: { goal: 'Archive and verify', rationale: 'small', steps: [{ title: 'Archive', detail: 'Move to Archive' }, { title: 'Verify', detail: 'List drafts' }] },
    state: 'working',
    continue: true,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.resultWithheld, undefined, 'the plan did not withhold the turn');
  const after = await getWork(db, principal, started.workId);
  assert.notEqual(after.work.state, 'awaiting_direction', 'Execute task never waits for plan approval');
  assert.equal(after.currentPlan?.status, 'applied');
  // continue:true queued the next turn on its own — no human click between internal stages.
  assert.equal(after.work.state, 'working');
  assert.ok(after.activeAction, 'a second work.execute action was queued');
  assert.equal(after.activeAction.mode, 'execute');
  // acceptWorkPlan is not part of this path and stays human-only for guided sessions.
  const accept = await acceptWorkPlan(db, { ...principal, kind: 'agent' }, started.workId, {});
  assert.ok(accept?.error, 'an agent cannot approve a plan');
});

test('Execute task completes and closes the Inbox record with the same truth', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const started = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  const execution = db.raw.prepare(`SELECT * FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'`).get(item.id);
  assert.equal(execution.status, 'queued');
  assert.equal(JSON.parse(execution.result_json).work_id, started.workId);

  const state = await getWork(db, principal, started.workId);
  const claim = await claimAction(db, principal, state.activeAction.id, 'test-bridge');
  const done = await applyAgentResult(db, principal, started.workId, {
    actionId: state.activeAction.id, token: claim.token,
    reply: 'Archived both duplicates and verified the list.',
    result: { summary: 'Duplicates archived', verified: ['drafts list has one copy'] },
    state: 'completed',
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  const closed = db.raw.prepare(`SELECT * FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'`).get(item.id);
  assert.equal(closed.status, 'succeeded');
  assert.ok(closed.completed_at);
  const events = db.raw.prepare(`SELECT type FROM obj_events WHERE object_id = ?`).all(item.id).map((e) => e.type);
  assert.ok(events.includes('inbox.execute_task'));
  assert.ok(events.includes('inbox.work_completed'));
  // The item is in the outbox, traceable to the Work session that did it.
  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.outbox, true);
  assert.equal(after.work_id, started.workId);
});

test('a bounded action the policy allows is still applied as that exact action', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db, { outcome: 'execute', execution: SAFE_ACTION });
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.workId, undefined, 'an allowed bounded action does not become a Work session');
  assert.equal((await workSessions(db)).length, 0);
  const actions = db.raw.prepare(`SELECT action FROM obj_agent_actions`).all();
  assert.deepEqual(actions.map((a) => a.action), ['inbox.decision'], 'queued for the bridge as before');
});

test('a refused bounded action without Execute task still escalates; with it, the agent starts under the same boundaries', async () => {
  const db = await catalog(await fresh());
  const unsafe = {
    kind: 'send_email', label: 'Email the vendor',
    description: 'Send the follow-up email to the vendor.', reversible: false, external: true,
  };
  const plain = await decisionItem(db, { title: 'Email the vendor', outcome: 'execute', execution: unsafe });
  const escalated = await recordInboxOutcome(db, principal, plain.id, { outcome: 'execute' });
  assert.equal(escalated.error, 'escalate_to_work');
  assert.equal(escalated.suggested_outcome, 'work');

  const chosen = await decisionItem(db, { title: 'Email the vendor about the renewal', outcome: 'execute', execution: unsafe });
  const res = await recordInboxOutcome(db, principal, chosen.id, { outcome: 'execute', mode: 'execute' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.workId);
  const execution = db.raw.prepare(`SELECT * FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'`).get(chosen.id);
  const recorded = JSON.parse(execution.result_json);
  assert.ok(recorded.bounded_action_refused.length > 0, 'the refusal is recorded, not erased');
  assert.equal(recorded.work_id, res.workId);
  assert.equal(execution.action_id, null, 'the server applier was never used');
  const state = await getWork(db, principal, res.workId);
  assert.equal(state.work.mode, 'execute');

  // The approval boundary is real: when the agent hits the external action it stops
  // for authorization, and the session waits — Execute task did not authorize it.
  const claim = await claimAction(db, principal, state.activeAction.id, 'test-bridge');
  const applied = await applyAgentResult(db, principal, res.workId, {
    actionId: state.activeAction.id, token: claim.token,
    reply: 'The email is drafted. It needs your approval before it is sent.',
    interaction: { type: 'authorization', prompt: 'Send the follow-up email to the vendor?', context: 'Drafted and ready.', payload: { to: 'vendor@example.com', body: '...' } },
    state: 'working',
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const waiting = await getWork(db, principal, res.workId);
  assert.equal(waiting.work.state, 'awaiting_authorization');
  assert.equal(waiting.interactions[0].type, 'authorization');
});

test('execute outcome without Execute task and with no proposed action stays refused (no silent guess)', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(res.error, 'no_execution_proposed');
  assert.equal(res.status, 409);
  assert.equal((await workSessions(db)).length, 0);
});

test('an execute outcome that names another mode is refused', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'guided' });
  assert.equal(res.error, 'invalid_mode');
  assert.equal(res.status, 400);
  assert.equal((await workSessions(db)).length, 0);
});

// ------------------------------------------------------------- context carried ---

test('the Inbox item, its recommendation, links, references, feedback and relationships travel to Work', async () => {
  const db = await catalog(await fresh());
  const source = await createObject(db, principal, { kind: 'orbit.artifact', externalId: 'drafts-art', title: 'Drafts index', data: {} });
  const item = await decisionItem(db, {
    body: 'The import created three copies; the recommendation is to archive the duplicates.',
    instruction: 'Keep the newest copy.',
    details: {
      why: 'The list is noisy.', goal: 'A clean drafts list.', effort: 'Two minutes.',
      expected: 'One copy of each draft.', next_steps: ['Archive the two older copies', 'Verify the list'],
      links: [{ label: 'Import log', url: 'https://example.com/import.log' }],
      file_ids: ['file_abc123'], artifact_id: 'drafts-art',
    },
  });
  // A person's rating on the item, and an original relationship to another object.
  const rated = await createFeedbackRating(db, principal, {
    targetObjectId: item.id, contentHash: item.content_hash,
    tags: ['fb.scope.too_generic'], comment: 'Only archive the duplicates, not everything.', idempotencyKey: 'rate-1',
  });
  assert.ok(rated.rating, JSON.stringify(rated));
  await addRelation(db, principal, item.id, { toObjectId: source.id, relation: 'from_dispatch' });

  const res = await recordInboxOutcome(db, principal, item.id, {
    outcome: 'execute', mode: 'execute', choices: ['Archive them'], instruction: 'Keep the newest copy.',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const state = await getWork(db, principal, res.workId);
  const snapshot = state.work.genesis.snapshot;
  for (const needle of [
    `Source Inbox item: ${item.orbit_id}`,
    'Chosen Work mode: Execute task',
    'The import created three copies; the recommendation is to archive the duplicates.',
    '## Why it matters', 'The list is noisy.',
    '## Goal', 'A clean drafts list.',
    '## Effort', 'Two minutes.',
    '## Expected outcome', 'One copy of each draft.',
    '## Suggested next steps', '1. Archive the two older copies', '2. Verify the list',
    '## Selected option(s)',
    '## Instruction from the user', 'Keep the newest copy.',
    '## Feedback the user left on this item', 'fb.scope.too_generic · Only archive the duplicates, not everything.',
    '## Links', 'Import log: https://example.com/import.log',
    '## Referenced files and artifacts', 'file file_abc123', 'GET /api/v1/files/file_abc123',
    'artifact drafts-art', 'GET /api/v1/artifacts/drafts-art',
    '## Related objects', 'from_dispatch',
    '## Working agreement', 'This is an explicit Execute task',
    'Sending messages or email, posting or publishing',
  ]) {
    assert.ok(snapshot.includes(needle), `genesis snapshot is missing: ${needle}\n---\n${snapshot}`);
  }
  // The agent is told to start, not to plan.
  assert.equal(snapshot.includes('then state your plan'), false);
  assert.ok(snapshot.includes('do not propose a plan for approval'));
  assert.ok(state.work.genesis.ref === item.orbit_id, 'traceability: the Work record names the Inbox item');
});

test('a guided move carries the collaborative agreement and still refuses external action without approval', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'work' });
  const snapshot = (await getWork(db, principal, res.workId)).work.genesis.snapshot;
  assert.ok(snapshot.includes('This is a collaborative request'));
  assert.ok(snapshot.includes('still requires'));
});

// --------------------------------------------------------------- idempotency ---

test('repeated taps and retries never create a second execution or a second session', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const [a, b] = await Promise.all([
    recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' }),
    recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' }),
  ]);
  const winner = a.duplicate ? b : a;
  const loser = a.duplicate ? a : b;
  assert.equal(winner.ok, true, JSON.stringify(winner));
  assert.equal(loser.duplicate, true);
  assert.equal(loser.workId, winner.workId, 'both answers point at the same Work session');
  const third = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  assert.equal(third.duplicate, true);
  assert.equal(third.workId, winner.workId);
  assert.equal((await workSessions(db)).length, 1, 'one Work session');
  assert.equal((await actionRows(db)).length, 1, 'one dispatched action');
  assert.equal(db.raw.prepare(`SELECT COUNT(*) n FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'`).get(item.id).n, 1);
});

test('a retry that asks for a different workflow never forks the item into a second session', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', mode: 'guided' });
  const second = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', mode: 'explore', workflow: 'editorial-explore' });
  assert.equal(second.duplicate, true);
  assert.equal(second.workId, first.workId);
  // Execute task after a Work session already exists reuses it too.
  const third = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  assert.equal(third.workId, first.workId);
  assert.equal((await workSessions(db)).length, 1);
  assert.equal((await getWork(db, principal, first.workId)).work.mode, 'guided', 'the first choice stays authoritative');
});

test('moveInboxToWork itself is idempotent per item and mode-validated', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const one = await moveInboxToWork(db, principal, item.id, { mode: 'execute' });
  assert.equal(one.ok, true, JSON.stringify(one));
  const two = await moveInboxToWork(db, principal, item.id, { mode: 'execute' });
  assert.equal(two.reused, true);
  assert.equal(two.workId, one.workId);
  const bad = await moveInboxToWork(db, principal, (await decisionItem(db, { title: 'Another thing' })).id, { mode: 'nope' });
  assert.equal(bad.error, 'invalid_mode');
  assert.equal((await workSessions(db)).length, 1);
});

test('the completion trace never rewrites a bounded execution', async () => {
  const db = await catalog(await fresh());
  const item = await decisionItem(db);
  const res = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', mode: 'execute' });
  const row = db.raw.prepare(`SELECT * FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'`).get(item.id);
  const execRow = db.raw.prepare(`SELECT * FROM obj_objects WHERE id = ?`).get(item.id);
  // A bounded-action row (action_id set) is not this function's to close.
  db.raw.prepare(`UPDATE obj_inbox_executions SET action_id = 'action_inbox_exec_x' WHERE id = ?`).run(row.id);
  const traced = await traceInboxWorkCompletion(db, principal, {
    externalId: res.workId, data: JSON.parse(execRow.data_json),
  }, 'completed');
  assert.equal(traced, null);
  assert.equal(db.raw.prepare(`SELECT status FROM obj_inbox_executions WHERE id = ?`).get(row.id).status, 'queued');
});

test('the outcome list keeps its existing contract for read/work/execute', async () => {
  const db = await catalog(await fresh());
  const fyi = await createInboxItem(db, principal, { type: 'message', title: 'Just an FYI', body: 'Nothing to do.' });
  assert.deepEqual(fyi.item.outcomes.map((o) => o.outcome), ['read']);
  const decision = await decisionItem(db);
  assert.deepEqual(decision.outcomes.map((o) => o.outcome), ['read', 'work']);
  const bounded = await decisionItem(db, { title: 'Archive them', outcome: 'execute', execution: SAFE_ACTION });
  assert.deepEqual(bounded.outcomes.map((o) => o.outcome), ['read', 'work', 'execute']);
  // The options are attached by the API layer, not stored on the outcome contract.
  const listed = await inboxWorkOptions(db, principal);
  assert.ok(listed.some((o) => o.id === 'execute'));
});

// ------------------------------------------------------------------- the API ---

function apiCall(db, env = {}) {
  const scope = { ORBIT_OBJECTS_DB: db, ...env };
  return async (method, path, body, opts = {}) => {
    const url = new URL('https://orbit.test/api/v1' + path);
    const request = new Request(url, {
      method,
      headers: body ? { 'content-type': 'application/json', origin: url.origin } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const response = await handleObjectsApi(request, scope, url, { authed: opts.agent ? false : true });
    return { status: response.status, body: await response.json() };
  };
}

test('GET /inbox attaches the registry-driven work options to every item', async () => {
  const db = await catalog(await fresh());
  const call = apiCall(db);
  const decision = await decisionItem(db);
  const fyi = await createInboxItem(db, principal, { type: 'message', title: 'Just an FYI', body: 'Nothing to do.' });
  const list = await call('GET', '/inbox');
  assert.equal(list.status, 200);
  const byId = new Map([...list.body.active, ...list.body.outbox].map((i) => [i.id, i]));
  const options = byId.get(decision.id).work_options;
  assert.deepEqual(options.map((o) => o.id), ['execute', 'guided', 'explore', 'workflow:artifact:working-draft', 'workflow:artifact:blog-author', 'workflow:explore:editorial-explore']);
  assert.deepEqual(byId.get(fyi.item.id).work_options.map((o) => o.id), options.map((o) => o.id), 'an FYI gets the same options (it can be started too)');
  const one = await call('GET', `/inbox/${decision.id}`);
  assert.equal(one.body.item.work_options.length, options.length);
  // The same flag that guards POST /work removes Explore from the menu.
  const noExplore = apiCall(db, { ORBIT_WORK_EXPLORE: 'false' });
  const limited = await noExplore('GET', '/inbox');
  assert.deepEqual(limited.body.active.find((i) => i.id === decision.id).work_options.map((o) => o.id), ['execute', 'guided', 'workflow:artifact:working-draft', 'workflow:artifact:blog-author']);
});

test('POST /inbox/:id/outcome routes every mode and refuses what is not enabled', async () => {
  const db = await catalog(await fresh());
  const call = apiCall(db);
  const item = await decisionItem(db);
  const refused = await call('POST', `/inbox/${item.id}/outcome`, { outcome: 'work', workflow: 'not-installed' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'invalid_workflow');
  assert.ok(refused.body.message);
  const badMode = await call('POST', `/inbox/${item.id}/outcome`, { outcome: 'work', mode: 'autopilot' });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.body.error, 'invalid_mode');

  // Explore switched off at the deployment: refused, and the item is untouched.
  const noExplore = await catalog(makeDb());
  const quiet = apiCall(noExplore, { ORBIT_WORK_EXPLORE: 'false' });
  const item2 = await decisionItem(noExplore, { title: 'A second decision' });
  const blocked = await quiet('POST', `/inbox/${item2.id}/outcome`, { outcome: 'work', mode: 'explore' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error, 'explore_disabled');

  // The chosen workflow travels: guided + blog-author opens a guided session.
  const moved = await call('POST', `/inbox/${item.id}/outcome`, { outcome: 'work', workflow: 'blog-author' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.workId.startsWith('work_'), true);
  assert.equal(moved.body.mode, 'guided');
  assert.equal(moved.body.workflow, 'blog-author');
  assert.equal(moved.body.item.work_id, moved.body.workId);
  assert.ok(Array.isArray(moved.body.item.work_options));
});

test('POST /inbox/:id/outcome with Execute task returns the Work session the UI opens', async () => {
  const db = await catalog(await fresh());
  const call = apiCall(db);
  const item = await decisionItem(db, { title: 'Fix the broken link on the blog' });
  const res = await call('POST', `/inbox/${item.id}/outcome`, { outcome: 'execute', mode: 'execute' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.mode, 'execute');
  assert.ok(res.body.workId);
  const dup = await call('POST', `/inbox/${item.id}/outcome`, { outcome: 'execute', mode: 'execute' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.workId, res.body.workId);
  // The legacy route accepts the same choice.
  const other = await decisionItem(db, { title: 'Another small thing' });
  const legacy = await call('POST', `/inbox/${other.id}/move-to-work`, { mode: 'execute' });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.ok(legacy.body.workId);
  // An agent credential can never resolve an Inbox item: the route refuses it
  // before any outcome is recorded (401 without a user session, 403 with an agent token).
  const third = await decisionItem(db, { title: 'A third thing' });
  const agentCall = await call('POST', `/inbox/${third.id}/outcome`, { outcome: 'execute', mode: 'execute' }, { agent: true });
  assert.ok([401, 403].includes(agentCall.status), `agent refused: ${agentCall.status}`);
  assert.equal((await getInboxItem(db, principal, third.id)).status, 'pending');
});

test('a fresh created session for guided still needs an accepted plan before executing', async () => {
  const db = await catalog(await fresh());
  const res = await createWork(db, principal, { message: 'Check the drafts list for duplicates and propose what to do.' });
  const state = await getWork(db, principal, res.work.id);
  assert.equal(state.work.mode, 'guided');
  const claim = await claimAction(db, principal, state.activeAction.id, 'test-bridge');
  const applied = await applyAgentResult(db, principal, res.work.id, {
    actionId: state.activeAction.id, token: claim.token,
    reply: 'Here is the plan.', state: 'working',
    plan: { goal: 'Dedupe', rationale: 'small', steps: [{ title: 'Archive', detail: 'Move duplicates to Archive' }] },
    result: { summary: 'done already' },
  });
  assert.equal(applied.resultWithheld, true, 'a guided plan still gates execution');
  const after = await getWork(db, principal, res.work.id);
  assert.equal(after.work.state, 'awaiting_direction');
  assert.equal(after.currentPlan.status, 'proposed');
});
