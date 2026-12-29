import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, listInbox, getInboxItem,
  claimAction, completeAction, failAction,
} from '../../worker/objects/service.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { queueForBridge } from '../../worker/objects/migrate.ts';
import { seedStarterInbox, STARTER_INBOX } from '../../worker/objects/inbox-starter.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const principal = userPrincipal();

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

const SAFE_ACTION = {
  kind: 'archive_items',
  label: 'Archive the three duplicate drafts',
  description: 'Move the three duplicate drafts the import created into Archive. Nothing is deleted.',
  reversible: true,
  external: false,
};

async function makeExecuteItem(db, overrides = {}) {
  const made = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Archive the three duplicate drafts',
    body: 'The import created three copies. Archiving keeps them and takes the duplicates out of the list.',
    summary: 'Small, reversible, internal.',
    choices: ['Archive them'],
    outcome: 'execute',
    execution: SAFE_ACTION,
    ...overrides,
  });
  assert.ok(made.item, JSON.stringify(made));
  return made.item;
}

test('legacy items keep reading and behaving exactly as before', async () => {
  const db = await fresh();
  const message = await createInboxItem(db, principal, { type: 'message', title: 'FYI', body: 'Read this' });
  const decision = await createInboxItem(db, principal, {
    type: 'decision', title: 'Choose', body: 'Pick one', choices: ['Ship', 'Wait'],
  });
  const list = await listInbox(db, principal);
  const byTitle = Object.fromEntries(list.active.map((i) => [i.title, i]));
  // Informational: read only. Actionable legacy: what it always offered, no execute.
  assert.deepEqual(byTitle.FYI.outcomes.map((o) => o.outcome), ['read']);
  assert.deepEqual(byTitle.Choose.outcomes.map((o) => o.outcome), ['read', 'work']);
  assert.equal(byTitle.Choose.read_only, false);
  assert.equal(byTitle.FYI.execution, null);

  const read = await recordInboxOutcome(db, principal, message.item.id, { outcome: 'read' });
  assert.equal(read.ok, true);
  assert.equal((await getInboxItem(db, principal, message.item.id)).outbox, true);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions').get().n, 0);
  assert.equal(db.raw.prepare("SELECT outcome FROM obj_inbox_executions WHERE object_id = ?").get(message.item.id).outcome, 'read');
  assert.ok(decision.item.id);
});

test('an item declaring an unknown outcome degrades to read-only instead of erroring', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, principal, {
    type: 'decision', title: 'Forward this to the team', body: 'Old agent vocabulary',
    choices: ['Forward'], outcome: 'forward',
  });
  const list = await listInbox(db, principal);
  const item = list.active[0];
  assert.equal(item.read_only, true);
  assert.deepEqual(item.outcomes.map((o) => o.outcome), ['read']);
  assert.equal(item.declared_outcome, 'forward');

  const refused = await recordInboxOutcome(db, principal, item.id, { outcome: 'work' });
  assert.equal(refused.error, 'read_only');
  assert.equal(refused.reason, 'unknown_disposition');
  // Reading still works: nothing about the item is unusable.
  const read = await recordInboxOutcome(db, principal, item.id, { outcome: 'read' });
  assert.equal(read.ok, true);
  assert.ok(made.item.id);
});

test('mark as read records one idempotent disposition and creates no Work or action', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, principal, {
    type: 'message', title: 'Weekly competitor scan finished', body: 'Nothing needs you.', outcome: 'read',
  });
  const first = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'read' });
  const second = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'read' });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_inbox_executions').get().n, 1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions').get().n, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM obj_objects WHERE kind = 'orbit.work_session'").get().n, 0);
});

test('move to Work carries the item context into the session and records one execution', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, principal, {
    type: 'decision', title: 'Two onboarding fixes are ready to ship',
    body: 'Shipping takes one deploy.', summary: 'Both are reversible.',
    choices: ['Ship both', 'Hold'], instruction: '',
    outcome: 'work',
    details: { why: 'Churn interviews named onboarding.', goal: 'Ship the smaller fix first.' },
  });
  const first = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'work', choices: ['Ship both'] });
  const again = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'work', choices: ['Ship both'] });
  assert.equal(first.ok, true);
  assert.ok(first.workId);
  assert.equal(again.duplicate, true);
  assert.equal(again.workId, first.workId);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM obj_inbox_executions WHERE outcome = 'work'").get().n, 1);
  const work = db.raw.prepare("SELECT data_json FROM obj_objects WHERE external_id = ?").get(first.workId);
  assert.ok(work, 'a Work session exists for the handoff');
  const data = JSON.parse(work.data_json);
  const genesis = JSON.stringify(data.genesis || data);
  assert.match(genesis, /onboarding/i, 'the item context travelled into Work');
});

test('direct execute is authorized server-side, queued once, and completed without a plan', async () => {
  const db = await fresh();
  const item = await makeExecuteItem(db);
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.ok(first.actionId);
  assert.equal(first.execution.status, 'queued');

  const queue = await queueForBridge(db, principal);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].outcome, 'execute');
  assert.equal(queue[0].execution_id, first.execution.id);
  assert.equal(queue[0].bounded_action.kind, 'archive_items');

  const claim = await claimAction(db, principal, first.actionId, 'test-bridge');
  assert.equal(claim.ok, true);
  let exec = db.raw.prepare('SELECT status, attempt FROM obj_inbox_executions WHERE id = ?').get(first.execution.id);
  assert.equal(exec.status, 'running');
  assert.equal(exec.attempt, 1);

  // A completion proves the action was applied: the runner attests, with what it observed.
  await completeAction(db, principal, first.actionId, {
    reply: 'Archived three drafts.', token: claim.token,
    proof: { applied: true, evidence: { kind: 'listing', observed: '3 drafts in Archive' } },
  });
  exec = db.raw.prepare('SELECT status, result_json FROM obj_inbox_executions WHERE id = ?').get(first.execution.id);
  assert.equal(exec.status, 'succeeded');
  assert.match(exec.result_json, /Archived three drafts/);
  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.outbox, true);
  assert.equal(after.outcome, 'execute');
  // Read *and* executed: both dispositions exist for the one item.
  const outcomes = db.raw.prepare('SELECT outcome, status FROM obj_inbox_executions WHERE object_id = ? ORDER BY outcome').all(item.id);
  assert.deepEqual(outcomes.map((o) => `${o.outcome}:${o.status}`), ['execute:succeeded', 'read:succeeded']);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_objects WHERE kind = ?').get('orbit.work_session').n, 0);
});

test('a duplicate click never executes twice', async () => {
  const db = await fresh();
  const item = await makeExecuteItem(db);
  const [a, b] = await Promise.all([
    recordInboxOutcome(db, principal, item.id, { outcome: 'execute' }),
    recordInboxOutcome(db, principal, item.id, { outcome: 'execute' }),
  ]);
  const winner = a.duplicate ? b : a;
  const loser = a.duplicate ? a : b;
  assert.equal(winner.ok, true);
  assert.equal(loser.duplicate, true);
  assert.equal(loser.execution.id, winner.execution.id);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_inbox_executions').get().n, 1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions').get().n, 1);
});

test('a consequential classification is refused and escalated to Work, whatever the agent claims', async () => {
  const db = await fresh();
  const item = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Publish the launch post',
    body: 'The draft is ready.',
    choices: ['Publish it'],
    outcome: 'execute',
    // The agent insists this is safe and reversible. Authorization ignores that.
    execution: {
      kind: 'publish_post', label: 'Publish the launch post',
      description: 'Publish the post to the public blog.', reversible: true, external: false,
      safe: true, risk: 'low',
    },
  });
  const refused = await recordInboxOutcome(db, principal, item.item.id, { outcome: 'execute' });
  assert.equal(refused.error, 'escalate_to_work');
  assert.equal(refused.code, 'direct_execute_denied');
  assert.ok(refused.reasons.includes('publication'));
  assert.equal(refused.suggested_outcome, 'work');
  // Nothing executed and nothing queued.
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions').get().n, 0);
  const exec = db.raw.prepare("SELECT status, policy_json FROM obj_inbox_executions WHERE object_id = ?").get(item.item.id);
  assert.equal(exec.status, 'denied');
  assert.match(exec.policy_json, /publication/);

  // The safe outcome still works: the same item can be moved to Work.
  const moved = await recordInboxOutcome(db, principal, item.item.id, { outcome: 'work', choices: ['Publish it'] });
  assert.equal(moved.ok, true);
  assert.ok(moved.workId);
});

test('external, irreversible, financial, infrastructure and multi-stage actions are all denied', async () => {
  const db = await fresh();
  const cases = [
    { title: 'Send the follow-up email', action: { kind: 'send_email', label: 'Send the follow-up email', description: 'Send the email to the customer.', reversible: true, external: false }, reason: 'external_communication' },
    { title: 'Send the recap', action: { kind: 'draft_recap', label: 'Send the recap', description: 'Share the recap.', reversible: true, external: true }, reason: 'external_communication' },
    { title: 'Clean up the old drafts', action: { kind: 'delete_drafts', label: 'Delete the old drafts', description: 'Delete them permanently.', reversible: false, external: false }, reason: 'irreversible_change' },
    { title: 'Update the invoice', action: { kind: 'update_invoice', label: 'Update the invoice', description: 'Charge the new amount.', reversible: true, external: false }, reason: 'sensitive_or_financial' },
    { title: 'Roll out the change', action: { kind: 'deploy', label: 'Deploy to production', description: 'Deploy the service.', reversible: true, external: false }, reason: 'substantial_infrastructure_change' },
    { title: 'Tidy the list', action: { kind: 'tidy', label: 'Tidy the list', description: 'Do it in two stages.', reversible: true, external: false, steps: ['one', 'two'] }, reason: 'ambiguous_or_multistage' },
    { title: 'Tidy the list', action: { kind: 'tidy', label: 'Tidy the list', description: 'Tidy the list.' }, reason: 'unverified_properties' },
  ];
  for (const c of cases) {
    const made = await createInboxItem(db, principal, {
      type: 'decision', title: c.title, body: 'Body.', choices: ['Do it'],
      outcome: 'execute', execution: c.action,
    });
    const result = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'execute' });
    assert.equal(result.error, 'escalate_to_work', `${c.title} should be refused`);
    assert.ok(result.reasons.includes(c.reason), `${c.title}: expected ${c.reason}, got ${result.reasons}`);
  }
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions').get().n, 0);
});

test('direct execute authorizes only the presented action, not a wider one from the caller', async () => {
  const db = await fresh();
  const item = await makeExecuteItem(db);
  const widened = { ...SAFE_ACTION, description: 'Archive everything, including the current drafts.' };
  const result = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', action: widened });
  assert.equal(result.error, 'action_mismatch');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions').get().n, 0);
});

test('a failed execution stays traceable, cannot be lost by a read, and is retryable', async () => {
  const db = await fresh();
  const item = await makeExecuteItem(db, { title: 'Archive the three duplicate drafts' });
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  const claim = await claimAction(db, principal, first.actionId, 'test-bridge');
  const failed = await failAction(db, principal, first.actionId, 'The archive directory is not writable', false, claim.token);
  assert.equal(failed.status, 'failed');

  let view = await getInboxItem(db, principal, item.id);
  assert.equal(view.execution.status, 'failed');
  assert.equal(view.execution.retryable, true);
  assert.equal(view.status, 'blocked');

  // A retry reuses the same execution record and queues exactly one new attempt.
  const retry = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(retry.ok, true);
  assert.equal(retry.execution.id, first.execution.id);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_inbox_executions').get().n, 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM obj_agent_actions WHERE status IN ('pending','stale')").get().n, 1);

  const claim2 = await claimAction(db, principal, retry.actionId, 'test-bridge');
  assert.equal(claim2.ok, true);
  const exec = db.raw.prepare('SELECT attempt FROM obj_inbox_executions WHERE id = ?').get(first.execution.id);
  assert.equal(exec.attempt, 2);
  await completeAction(db, principal, retry.actionId, {
    reply: 'Archived.', token: claim2.token,
    proof: { applied: true, evidence: { kind: 'listing', observed: '3 drafts in Archive' } },
  });
  view = await getInboxItem(db, principal, item.id);
  assert.equal(view.execution.status, 'succeeded');
});

// D2: a failed attempt whose action row exists but was never claimed (a queue
// error, or a lease swept as failed before the bridge started) records attempt 0.
// Retrying used to recompute attempt 1 and collide with that row's primary key —
// 500 queue_failed, no retry path at all.
test('a failed execution that never started is retried with a new attempt id', async () => {
  const db = await fresh();
  const item = await makeExecuteItem(db);
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  // The first attempt's action row exists; the execution never reached a claim.
  db.raw.prepare("UPDATE obj_agent_actions SET status = 'failed', error = 'queue timed out' WHERE id = ?").run(first.actionId);
  db.raw.prepare("UPDATE obj_inbox_executions SET status = 'failed', error = 'queue timed out', attempt = 0 WHERE id = ?").run(first.execution.id);

  const retry = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(retry.error, undefined, `retry was refused: ${retry.error} ${retry.message || ''}`);
  assert.equal(retry.ok, true);
  assert.equal(retry.execution.id, first.execution.id, 'one logical execution record');
  assert.notEqual(retry.actionId, first.actionId, 'the retry reused the failed attempt id');
  assert.match(retry.actionId, /_r2$/);

  // Exactly one claimable action, and a second retry keeps moving forward.
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM obj_agent_actions WHERE status IN ('pending','stale')").get().n, 1);
  db.raw.prepare("UPDATE obj_agent_actions SET status = 'failed', error = 'again' WHERE id = ?").run(retry.actionId);
  db.raw.prepare("UPDATE obj_inbox_executions SET status = 'failed', error = 'again' WHERE id = ?").run(first.execution.id);
  const third = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(third.error, undefined, `second retry was refused: ${third.error}`);
  assert.match(third.actionId, /_r3$/);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_inbox_executions').get().n, 1);
});

test('marking read after a failed execution keeps the failure on record', async () => {
  const db = await fresh();
  const item = await makeExecuteItem(db);
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  const claim = await claimAction(db, principal, first.actionId, 'test-bridge');
  await failAction(db, principal, first.actionId, 'Disk full', false, claim.token);
  await recordInboxOutcome(db, principal, item.id, { outcome: 'read' });
  const exec = db.raw.prepare("SELECT status, error FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'").get(item.id);
  assert.equal(exec.status, 'failed');
  assert.match(exec.error, /Disk full/);
  const events = db.raw.prepare("SELECT type FROM obj_events WHERE object_id = ? AND type = 'inbox.read_with_failed_execution'").all(item.id);
  assert.equal(events.length, 1, 'the read is recorded as happening over a failed execution');
});

test('the starter set demonstrates the Daily Report onboarding and is idempotent', async () => {
  const db = makeDb();
  const first = await seedStarterInbox(db, 'ws_new');
  const second = await seedStarterInbox(db, 'ws_new');
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM obj_objects').get().n, 2);
  const items = (await listInbox(db, userPrincipal('ws_new'))).active;
  const kinds = items.map((i) => (i.outcomes || []).map((o) => o.outcome).join('+')).sort();
  // No starter item executes a workflow any more: the Daily Report is set up by
  // the person in one sentence, so both items are read or read+work.
  assert.deepEqual(kinds, ['read', 'read+work']);
  assert.deepEqual(STARTER_INBOX.map((s) => s.outcome).sort(), ['read', 'work']);
  for (const spec of STARTER_INBOX) {
    assert.equal(spec.execution, undefined, `${spec.externalId} must not create a workflow installation`);
    assert.match(`${spec.title} ${spec.summary} ${spec.body}`, /Daily Report|track/i);
  }
  assert.ok(!items.some((i) => /workflow/i.test(`${i.title} ${i.summary} ${i.body}`)),
    'starter copy must not point a new user at a proactive workflow');
});

test('the API exposes the three outcomes, refuses classification overrides, and returns typed refusals', async () => {
  const db = await fresh();
  const env = { ORBIT_OBJECTS_DB: db };
  const call = async (method, path, body, authed = true) => {
    const url = new URL('https://orbit.test/api/v1' + path);
    const request = new Request(url, {
      method, headers: body ? { 'content-type': 'application/json', origin: url.origin } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const response = await handleObjectsApi(request, env, url, { authed });
    return { status: response.status, body: await response.json() };
  };

  const made = await call('POST', '/inbox', {
    type: 'decision', title: 'Archive the three duplicate drafts', body: 'Reversible.', choices: ['Archive'],
    outcome: 'execute', execution: SAFE_ACTION,
  });
  assert.equal(made.status, 201);
  const id = made.body.item.id;
  assert.deepEqual(made.body.item.outcomes.map((o) => o.outcome), ['read', 'work', 'execute']);

  const okCall = await call('POST', `/inbox/${id}/outcome`, { outcome: 'execute' });
  assert.equal(okCall.status, 200);
  assert.equal(okCall.body.outcome, 'execute');
  assert.equal(okCall.body.item.execution.status, 'queued');
  const dup = await call('POST', `/inbox/${id}/outcome`, { outcome: 'execute' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);

  const publishing = await call('POST', '/inbox', {
    type: 'decision', title: 'Publish the launch post', body: 'Ready.', choices: ['Publish'],
    outcome: 'execute',
    execution: { kind: 'publish_post', label: 'Publish', description: 'Publish it.', reversible: true, external: false },
  });
  const refused = await call('POST', `/inbox/${publishing.body.item.id}/outcome`, { outcome: 'execute' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'escalate_to_work');
  assert.equal(refused.body.code, 'direct_execute_denied');
  assert.deepEqual(refused.body.reasons, ['publication']);
  assert.equal(refused.body.suggested_outcome, 'work');
  assert.ok(refused.body.message);

  const unknown = await call('POST', `/inbox/${id}/outcome`, { outcome: 'forward' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, 'unknown_outcome');
});
