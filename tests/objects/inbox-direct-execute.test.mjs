import { seedWorkflowCatalog } from './fixtures/workflow-catalog-fixture.mjs';

seedWorkflowCatalog();
// 16 — a direct execution the server can apply is applied, not delegated to an
// agent that is refused.
//
// Found on staging (SMOKE.md §6): the product's own starter item ("Switch on the
// Monday strategy note", bounded action `enable_workflow_schedule`) was authorized
// server-side, queued for the bridge, and then refused by every workflow
// route the agent could reach (`403 human_only`). No schedule was ever created.
//
// The contract this pins: when the item presents a bounded action whose kind the
// server can apply, the click applies it, records the effect it read back, and
// closes the item — and nothing is queued for an agent. An item whose kind the
// server cannot apply keeps the old contract and queues for the bridge.
//
// Run: node --test tests/objects/inbox-direct-execute.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, getInboxItem, getInboxExecution,
} from '../../worker/objects/service.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const WS = 'ws_ken';
const BRIDGE = 'direct-execute-bridge-token';
const principal = userPrincipal(WS);

const envFor = (db) => ({
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
  ORBIT_ENV: 'selfhosted',
});

function request(db, path, { method = 'GET', body, token, authed = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const url = new URL('https://direct.test/api/v1' + path);
  return handleObjectsApi(
    new Request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    envFor(db), url, { authed, principal },
  );
}

async function json(res) {
  return { status: res.status, body: await res.json() };
}

async function fresh({ connect = true } = {}) {
  const db = makeDb();
  await ensureWorkspace(db, { id: WS, slug: WS, name: 'Direct execute' });
  if (connect) {
    // A runner authenticating is live evidence of the workspace's agent.
    const res = await request(db, '/workflow-installations', { token: BRIDGE });
    assert.equal(res.status, 200);
  }
  return db;
}

// Exactly the product's own starter action shape (inbox-starter.ts).
const SCHEDULE_ACTION = {
  kind: 'enable_workflow_schedule',
  label: 'Switch on the Monday strategy note',
  description: 'Enable the Personal Strategist workflow at Monday 08:00 in this workspace. Reversible from Workflows at any time.',
  reversible: true,
  external: false,
  workflow: 'personal-strategist',
  schedule: '0 8 * * 1',
};

async function scheduleItem(db, overrides = {}, execution = SCHEDULE_ACTION) {
  const made = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Switch on the Monday strategy note',
    body: 'One setting, written into Feed, nothing leaves the workspace.',
    summary: 'One bounded, reversible change.',
    choices: ['Turn it on'],
    outcome: 'execute',
    execution,
    ...overrides,
  });
  assert.ok(made.item, JSON.stringify(made));
  return made.item;
}

const installRows = (db) =>
  db.raw.prepare('SELECT * FROM obj_workflow_installations WHERE workspace_id = ?').all(WS);
const agentActions = (db, like = '%') =>
  Number(db.raw.prepare('SELECT COUNT(*) n FROM obj_agent_actions WHERE action LIKE ?').get(like).n);

test('the starter direct-execute item applies the schedule server-side and closes', async () => {
  const db = await fresh();
  const item = await scheduleItem(db);

  const result = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.ok, true);
  // Applied before the click returns — not "queued for your agent".
  assert.equal(result.execution.status, 'succeeded');
  assert.ok(result.applied.installation_id, 'the applied effect is named on the response');
  assert.equal(result.applied.workflow, 'wfdef_personal-strategist');
  assert.equal(result.applied.schedule.cron, '0 8 * * 1');

  // Read back the effect, not the response.
  const rows = installRows(db);
  assert.equal(rows.length, 1, 'exactly one installation exists');
  const desired = JSON.parse(rows[0].desired_json);
  assert.equal(rows[0].workflow_definition_id, 'wfdef_personal-strategist');
  assert.equal(rows[0].status, 'pending', 'the native install is queued for the runner');
  assert.equal(desired.frequency, 'weekly');
  assert.equal(desired.weekday, 1);
  assert.equal(desired.time, '08:00');
  assert.equal(desired.authorizationPolicy, 'orbit.inbox_direct_execute/v1');
  assert.equal(desired.authorizedBy, 'ken');
  assert.equal(desired.removed, false);
  assert.equal(desired.paused, false);

  // The bounded action is no longer handed to an agent that cannot perform it.
  assert.equal(agentActions(db, 'inbox.decision'), 0, 'the unfinishable agent action was queued again');
  assert.equal(agentActions(db, 'workflow.install'), 1, 'the runner was asked to install the native schedule');

  // The execution record and the item agree with what happened.
  const exec = await getInboxExecution(db, principal, item.id, 'execute');
  assert.equal(exec.status, 'succeeded');
  const stored = JSON.parse(exec.result_json);
  assert.equal(stored.applied_by, 'server');
  assert.equal(stored.installation_id, rows[0].id);
  assert.match(String(exec.action_hash || ''), /^[0-9a-f]{64}$/, 'the approved action hash is recorded');

  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.outbox, true);
  assert.equal(after.status, 'completed');
  assert.match(after.disposition, /^Executed: Switch on the Monday strategy note$/);
  // Read *and* executed: both dispositions exist for one item.
  const outcomes = db.raw
    .prepare('SELECT outcome, status FROM obj_inbox_executions WHERE object_id = ? ORDER BY outcome').all(item.id);
  assert.deepEqual(outcomes.map((o) => `${o.outcome}:${o.status}`), ['execute:succeeded', 'read:succeeded']);
  const events = db.raw.prepare('SELECT type FROM obj_events WHERE object_id = ?').all(item.id).map((e) => e.type);
  assert.ok(events.includes('inbox.executed'));
});

test('the installation reads back through the product surface and reaches active on the runner\'s evidence', async () => {
  const db = await fresh();
  const item = await scheduleItem(db);
  const result = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  const installationId = result.applied.installation_id;

  // A person's Workflows view shows it, with the schedule the item promised.
  const listed = await json(await request(db, '/workflow-installations', { authed: true }));
  assert.equal(listed.status, 200);
  const view = listed.body.workflows.find((w) => w.id === installationId);
  assert.ok(view, 'the installation is listed for the person');
  assert.equal(view.workflowDefinitionId, 'wfdef_personal-strategist');
  assert.equal(view.runnerId, 'openclaw');
  assert.equal(view.schedule.cron, '0 8 * * 1');
  assert.equal(view.desired.authorizationPolicy, 'orbit.inbox_direct_execute/v1');
  assert.equal(view.status, 'pending');

  // The bridge installs the native job and reports the runtime's own observation.
  const verified = await json(await request(db, `/workflow-installations/${installationId}/verify`, {
    method: 'POST', token: BRIDGE,
    body: {
      evidenceAt: new Date().toISOString(),
      runtimeKind: 'openclaw',
      skillPresent: true, skillVersion: '1.0.0', skillContentHash: 'sha256:abc',
      schedulePresent: true, scheduleEnabled: true,
      scheduleCron: '0 8 * * 1', scheduleTimezone: 'UTC',
      runtimeJobId: 'job_personal_strategist',
      nextRunAt: new Date(Date.now() + 86_400_000).toISOString(),
      lastStatus: 'none',
    },
  }));
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.status, 'active');

  const one = await json(await request(db, `/workflow-installations/${installationId}`, { authed: true }));
  assert.equal(one.body.installation.status, 'active');
  assert.equal(one.body.installation.observed.scheduleCron, '0 8 * * 1');
});

test('a second click is a duplicate: one installation, one install action', async () => {
  const db = await fresh();
  const item = await scheduleItem(db);
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(first.duplicate, false);
  const again = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);
  assert.equal(again.execution.id, first.execution.id);
  assert.equal(installRows(db).length, 1);
  assert.equal(agentActions(db, 'workflow.install'), 1);
});

test('an action that is not the presented one is refused and installs nothing', async () => {
  const db = await fresh();
  const item = await scheduleItem(db);
  const widened = { ...SCHEDULE_ACTION, description: SCHEDULE_ACTION.description + ' And anything else.' };
  const refused = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute', action: widened });
  assert.equal(refused.error, 'action_mismatch');
  assert.equal(installRows(db).length, 0);
  assert.equal(agentActions(db), 0);
  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.outbox, false);
  assert.equal(after.execution, null);
});

test('an agent still cannot decide an inbox item itself', async () => {
  const db = await fresh();
  const item = await scheduleItem(db);
  const res = await request(db, `/inbox/${item.id}/outcome`, {
    method: 'POST', body: { outcome: 'execute' }, token: BRIDGE,
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'human_only');
  assert.equal(installRows(db).length, 0);
});

test('a kind the server cannot apply keeps the agent contract and queues once', async () => {
  const db = await fresh();
  const item = await scheduleItem(db, {}, {
    kind: 'archive_items',
    label: 'Archive the duplicate drafts',
    description: 'Move the duplicate drafts into Archive. Nothing is deleted.',
    reversible: true, external: false,
  });
  const result = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(result.ok, true);
  assert.equal(result.execution.status, 'queued');
  assert.ok(result.actionId);
  assert.equal(agentActions(db, 'inbox.decision'), 1);
  assert.equal(installRows(db).length, 0);
});

test('a schedule that cannot be expressed exactly fails honestly and installs nothing', async () => {
  const db = await fresh();
  const item = await scheduleItem(db, {}, { ...SCHEDULE_ACTION, schedule: '*/15 8-18 * * 1-5' });
  const result = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(result.error, 'execution_failed');
  assert.equal(result.code, 'unsupported_schedule');
  assert.equal(installRows(db).length, 0);
  const exec = await getInboxExecution(db, principal, item.id, 'execute');
  assert.equal(exec.status, 'failed');
  assert.match(String(exec.error), /cannot be expressed exactly/);
  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.outbox, false, 'a failed application must not close the item');
  assert.equal(after.execution.retryable, true);
});

test('an unknown workflow, an unknown runner and no runner all fail without writing', async () => {
  const db = await fresh();
  const unknownWorkflow = await scheduleItem(db, {}, { ...SCHEDULE_ACTION, workflow: 'does-not-exist' });
  const first = await recordInboxOutcome(db, principal, unknownWorkflow.id, { outcome: 'execute' });
  assert.equal(first.error, 'execution_failed');
  assert.equal(first.code, 'unknown_workflow');

  const namedRunner = await scheduleItem(db, {}, { ...SCHEDULE_ACTION, runner: 'ghost-agent' });
  const second = await recordInboxOutcome(db, principal, namedRunner.id, { outcome: 'execute' });
  assert.equal(second.error, 'execution_failed');
  assert.equal(second.code, 'runner_unknown');
  assert.equal(installRows(db).length, 0);

  const bare = await fresh({ connect: false });
  const noRunner = await scheduleItem(bare);
  const third = await recordInboxOutcome(bare, principal, noRunner.id, { outcome: 'execute' });
  assert.equal(third.error, 'execution_failed');
  assert.equal(third.code, 'agent_required');
  assert.equal(installRows(bare).length, 0);
});

test('an action that names its runner installs on exactly that agent', async () => {
  const db = await fresh();
  const secondRunner = { kind: 'agent', id: 'hermes', workspaceId: WS, scopes: ['agent'] };
  // Live evidence for a second runner, recorded the way an authenticating agent does.
  await request(db, '/workflow-installations', { token: BRIDGE });
  await db.raw.prepare(
    `INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
     VALUES ('hermes', ?, 'Hermes', ?)`,
  ).run(WS, new Date().toISOString());

  // Two runners make the target ambiguous unless the action names one.
  const ambiguous = await scheduleItem(db);
  const refused = await recordInboxOutcome(db, principal, ambiguous.id, { outcome: 'execute' });
  assert.equal(refused.error, 'execution_failed');
  assert.equal(refused.code, 'runner_required');
  assert.equal(installRows(db).length, 0);

  const named = await scheduleItem(db, {}, { ...SCHEDULE_ACTION, runnerId: secondRunner.id });
  const installed = await recordInboxOutcome(db, principal, named.id, { outcome: 'execute' });
  assert.equal(installed.error, undefined, JSON.stringify(installed));
  assert.equal(installed.applied.runner_id, 'hermes');
  const rows = installRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runner_id, 'hermes');
});

test('the definition id is accepted as well as the skill name', async () => {
  const db = await fresh();
  const item = await scheduleItem(db, {}, { ...SCHEDULE_ACTION, workflow: 'wfdef_personal-strategist' });
  const result = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(installRows(db)[0].workflow_definition_id, 'wfdef_personal-strategist');
});

test('a failed application is retried in place and succeeds once the workspace is ready', async () => {
  // A brand-new workspace with no agent yet: nothing can be installed, and the
  // product says so instead of pretending.
  const db = await fresh({ connect: false });
  const item = await scheduleItem(db);
  const first = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(first.error, 'execution_failed');
  assert.equal(first.code, 'agent_required');
  let exec = await getInboxExecution(db, principal, item.id, 'execute');
  assert.equal(exec.status, 'failed');
  assert.equal(exec.attempt, 1);

  // The agent connects; the same click now applies the same approved action.
  const connected = await request(db, '/workflow-installations', { token: BRIDGE });
  assert.equal(connected.status, 200);
  const retry = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(retry.error, undefined, JSON.stringify(retry));
  assert.equal(retry.ok, true);
  assert.equal(retry.execution.id, first.execution.id, 'one logical execution record');
  assert.equal(retry.execution.status, 'succeeded');
  exec = await getInboxExecution(db, principal, item.id, 'execute');
  assert.equal(exec.attempt, 2);
  assert.equal(installRows(db).length, 1);
  assert.equal(agentActions(db, 'workflow.install'), 1);
});
