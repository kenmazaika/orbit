import { seedWorkflowCatalog } from './fixtures/workflow-catalog-fixture.mjs';

seedWorkflowCatalog();
// 17 — a direct execution is recorded as executed only when the bounded action
// was actually applied.
//
// The staging smoke (SMOKE.md §6) found the opposite: the agent's bounded action
// was refused `403 human_only`, the agent replied "Not enabled … No schedule was
// created", and `completeAction` still wrote `status=succeeded`,
// disposition "Executed: …" and event `inbox.executed` — from the mere presence
// of a reply. These tests pin the contract:
//
//   * no proof the action was applied      -> failed, no "Executed:" disposition
//   * reply reports a refusal              -> failed, the agent's reason is kept
//   * product-side verification (a live workflow installation) -> applied
//   * an explicit application attestation for a kind the product cannot check
//                                          -> succeeded only when it carries evidence
//
// Integration with 16: `enable_workflow_schedule` is a kind the server applies at
// the click itself, so it never reaches the bridge. The verifier below is still the
// one the completion path uses for anything a bridge does complete, and 167/168
// drive it directly for the schedule kind.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, getInboxItem,
  claimAction, completeAction,
} from '../../worker/objects/service.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { verifyBoundedActionApplied } from '../../worker/objects/inbox-verification.ts';
import { queueForBridge } from '../../worker/objects/migrate.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const principal = userPrincipal();

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

// The former starter execute action's shape, kept as a local fixture: the starter
// Inbox no longer creates a workflow installation, but the generic
// enable_workflow_schedule direct-execute path is still product machinery.
const SCHEDULE_ACTION = {
  kind: 'enable_workflow_schedule',
  label: 'Switch on the Monday strategy note',
  description: 'Enable the Personal Strategist workflow at Monday 08:00 in this workspace. Reversible from Workflows at any time.',
  reversible: true,
  external: false,
  workflow: 'personal-strategist',
  schedule: '0 8 * * 1',
};

// A bounded action the server cannot apply itself, so it is queued for the bridge
// and only a claim/completion can report on it. This is the path 164/166/172 pin.
const AGENT_ACTION = {
  kind: 'archive_items',
  label: 'Archive the duplicate drafts',
  description: 'Move the duplicates into Archive. Nothing is deleted.',
  reversible: true,
  external: false,
};


const REFUSAL_REPLY =
  '**Not enabled.** Orbit rejected the setup request with `403 human_only` — a signed-in workspace user must '
  + 'enable the workflow. No schedule was created, nothing was posted to Feed, and no artifact was written.';

async function executeItem(db, execution = SCHEDULE_ACTION, overrides = {}) {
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

async function queueAndClaim(db, item) {
  const queued = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(queued.execution.status, 'queued');
  const claim = await claimAction(db, principal, queued.actionId, 'test-bridge');
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { queued, claim };
}

function executionRow(db, id) {
  return db.raw.prepare('SELECT status, error, result_json FROM obj_inbox_executions WHERE id = ?').get(id);
}

function eventTypes(db, objectId) {
  return db.raw
    .prepare('SELECT type FROM obj_events WHERE object_id = ? ORDER BY created_at, id')
    .all(objectId)
    .map((r) => r.type);
}

// Insert a workflow installation that the product itself would call active: the
// agent reported the skill present, the native schedule present and enabled, on
// exactly the cron the bounded action asks for.
function installSchedule(db, opts = {}) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const desired = {
    frequency: 'weekly', weekday: 1, time: '08:00', timezone: 'UTC',
    focus: '', destination: 'feed', paused: false, removed: false, conflictDecision: null,
    revision: 1, authorizedAt: at, updatedAt: at,
    ...(opts.desired || {}),
  };
  const observed = {
    evidence_at: new Date().toISOString(),
    runner_id: 'bridge-1', transport_ok: true,
    skill_present: true, schedule_present: true, schedule_enabled: true,
    schedule_cron: '0 8 * * 1', schedule_timezone: 'UTC',
    ...(opts.observed || {}),
  };
  db.raw.prepare(
    `INSERT INTO obj_workflow_installations
      (id, workspace_id, workflow_definition_id, runner_id, install_key, desired_json, observed_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'default', ?, ?, 'active', ?, ?)`,
  ).run(
    opts.id || 'wfinst_test_personal_strategist', principal.workspaceId,
    opts.definitionId || 'wfdef_personal-strategist', 'bridge-1',
    JSON.stringify(desired), JSON.stringify(observed), at, at,
  );
}

// ---------------------------------------------------------------- the defect ---

test('a refused execute is recorded failed — never succeeded with an "Executed:" disposition', async () => {
  const db = await fresh();
  // The schedule kind is applied by the server at the click (16), so the refusal
  // case runs on a kind the bridge performs and can be refused for.
  const item = await executeItem(db, AGENT_ACTION, {
    title: 'Archive the duplicate drafts',
    body: 'Move the duplicate drafts into Archive. Nothing is deleted.',
  });
  const { queued, claim } = await queueAndClaim(db, item);

  await completeAction(db, principal, queued.actionId, { reply: REFUSAL_REPLY, token: claim.token });

  const exec = executionRow(db, queued.execution.id);
  assert.equal(exec.status, 'failed', `a refused action was recorded ${exec.status}`);
  assert.match(String(exec.error), /human_only|not enabled|no schedule/i,
    'the agent\'s own reason is kept on the record');
  const result = JSON.parse(exec.result_json || '{}');
  assert.equal(result.verification?.ok, false, 'the record says the application was not proven');

  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.outbox, false, 'a failed execution must not move the item to the outbox');
  assert.doesNotMatch(String(after.disposition || ''), /^Executed:/,
    `the item was given the disposition "${after.disposition}"`);
  assert.equal(after.execution.status, 'failed');

  const types = eventTypes(db, item.id);
  assert.ok(types.includes('inbox.execution_failed'), `events: ${types.join(', ')}`);
  assert.ok(!types.includes('inbox.executed'), 'a refused action emitted inbox.executed');
  // A failed execution is never also recorded as a successful read of the item.
  const readRow = db.raw
    .prepare("SELECT status FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'read'").get(item.id);
  assert.equal(readRow, undefined, 'the failed execute wrote a synthetic read record');
});

test('an agent that claims it applied the action while its reply reports a refusal is not believed', async () => {
  const db = await fresh();
  const item = await executeItem(db, {
    kind: 'archive_items',
    label: 'Archive the duplicate drafts',
    description: 'Move the duplicates into Archive. Nothing is deleted.',
    reversible: true,
    external: false,
  });
  const { queued, claim } = await queueAndClaim(db, item);

  await completeAction(db, principal, queued.actionId, {
    reply: REFUSAL_REPLY,
    proof: { applied: true, evidence: { note: 'reported done' } },
    token: claim.token,
  });

  const exec = executionRow(db, queued.execution.id);
  assert.equal(exec.status, 'failed');
  const result = JSON.parse(exec.result_json || '{}');
  assert.equal(result.verification?.code, 'reply_reports_refusal');
  assert.doesNotMatch(String((await getInboxItem(db, principal, item.id)).disposition || ''), /^Executed:/);
});

test('an execute completion with no proof of application fails closed', async () => {
  const db = await fresh();
  const item = await executeItem(db, {
    kind: 'archive_items',
    label: 'Archive the duplicate drafts',
    description: 'Move the duplicates into Archive. Nothing is deleted.',
    reversible: true,
    external: false,
  });
  const { queued, claim } = await queueAndClaim(db, item);

  await completeAction(db, principal, queued.actionId, { reply: 'Archived three drafts.', token: claim.token });

  const exec = executionRow(db, queued.execution.id);
  assert.equal(exec.status, 'failed', 'a bare reply was treated as proof the action was applied');
  const result = JSON.parse(exec.result_json || '{}');
  assert.equal(result.verification?.code, 'unverified_application');
  assert.match(String(exec.error), /archive the duplicate drafts|could not|confirm/i);
});

// -------------------------------------------------------------- the control ---

test('positive control: the product\'s own verification confirms an applied schedule', async () => {
  const db = await fresh();
  installSchedule(db);
  // The schedule kind is applied by the server at the click and never queued for
  // the bridge (16), so this is the control for the verdict that guards any queued
  // execution: the product's own reconciliation — not the agent's words — says the
  // approved schedule is in force.
  const verdict = await verifyBoundedActionApplied(db, principal, {
    action: SCHEDULE_ACTION, reply: 'Turned on the Monday strategy note.',
  });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.source, 'product');
  assert.equal(verdict.evidence?.schedule_cron, '0 8 * * 1');
  assert.ok(verdict.evidence?.installation_id, 'the confirmed installation is named');
});

test('positive control: a mismatched schedule is not confirmation of the approved action', async () => {
  const db = await fresh();
  // The agent enabled the workflow, but on a different cron than the human approved.
  installSchedule(db, { observed: { schedule_cron: '0 9 * * 1' } });
  const verdict = await verifyBoundedActionApplied(db, principal, {
    action: SCHEDULE_ACTION, reply: 'Turned it on.',
  });
  assert.equal(verdict.ok, false, JSON.stringify(verdict));
  assert.equal(verdict.code, 'not_applied');
});

test('an applied action the product cannot check succeeds on an explicit attestation with evidence', async () => {
  const db = await fresh();
  const item = await executeItem(db, {
    kind: 'archive_items',
    label: 'Archive the duplicate drafts',
    description: 'Move the duplicates into Archive. Nothing is deleted.',
    reversible: true,
    external: false,
  });
  const { queued, claim } = await queueAndClaim(db, item);

  await completeAction(db, principal, queued.actionId, {
    reply: 'Archived three drafts.',
    proof: { applied: true, evidence: { kind: 'workspace_listing', observed: '3 drafts now in Archive' } },
    token: claim.token,
  });

  const exec = executionRow(db, queued.execution.id);
  assert.equal(exec.status, 'succeeded', `attested application was refused: ${exec.error}`);
  const result = JSON.parse(exec.result_json || '{}');
  assert.equal(result.verification?.ok, true);
  assert.equal(result.verification?.source, 'agent');
  const after = await getInboxItem(db, principal, item.id);
  assert.equal(after.disposition, 'Executed: Archive the duplicate drafts');
  assert.deepEqual(
    db.raw.prepare('SELECT outcome, status FROM obj_inbox_executions WHERE object_id = ? ORDER BY outcome').all(item.id)
      .map((o) => `${o.outcome}:${o.status}`),
    ['execute:succeeded', 'read:succeeded'],
  );
});

test('an attestation without evidence is not proof', async () => {
  const db = await fresh();
  const item = await executeItem(db, {
    kind: 'archive_items',
    label: 'Archive the duplicate drafts',
    description: 'Move the duplicates into Archive. Nothing is deleted.',
    reversible: true,
    external: false,
  });
  const { queued, claim } = await queueAndClaim(db, item);

  for (const proof of [{ applied: true }, { applied: false, evidence: 'nope' }, { evidence: { note: 'x' } }]) {
    await completeAction(db, principal, queued.actionId, { reply: 'Archived.', proof, token: claim.token });
    const exec = executionRow(db, queued.execution.id);
    assert.equal(exec.status, 'failed', `accepted ${JSON.stringify(proof)} as proof`);
  }
});

// The queue still carries the approved action and nothing wider (unchanged), and
// the bridge keeps its shape: it receives `bounded_action`, and a completion may
// carry `proof`.
test('the queued action still carries the bounded action for the bridge', async () => {
  const db = await fresh();
  const item = await executeItem(db, AGENT_ACTION);
  const queued = await recordInboxOutcome(db, principal, item.id, { outcome: 'execute' });
  assert.equal(queued.ok, true, JSON.stringify(queued));
  const queue = await queueForBridge(db, principal);
  const row = queue.find((q) => q.id === queued.actionId);
  assert.ok(row, 'the execute action was not queued');
  assert.equal(row.bounded_action.kind, 'archive_items');
  assert.equal(row.bounded_action.label, 'Archive the duplicate drafts');
  assert.equal(row.bounded_action.external, false);
});

// The contract the bridge actually speaks: claim, then complete with (or without)
// proof. This is the HTTP seam the staging smoke exercised.
test('over HTTP, the completion reports whether the action was proven applied', async () => {
  const db = await fresh();
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_ARTIFACT_BRIDGE_TOKEN: 'orb_test_bridge_token' };
  const call = async (method, path, body, { agent = false } = {}) => {
    const url = new URL('https://orbit.test/api/v1' + path);
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (agent) headers.authorization = 'Bearer orb_test_bridge_token';
    const request = new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const response = await handleObjectsApi(request, env, url, { authed: !agent });
    return { status: response.status, body: await response.json() };
  };

  const make = async () => {
    const made = await call('POST', '/inbox', {
      type: 'decision', title: 'Archive the duplicate drafts', body: 'Move the duplicates into Archive.',
      choices: ['Archive them'], outcome: 'execute', execution: AGENT_ACTION,
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.item.id;
  };

  // 1. A completion that reports a refusal and carries no proof.
  const plainId = await make();
  const queued = await call('POST', `/inbox/${plainId}/outcome`, { outcome: 'execute' });
  assert.equal(queued.status, 200);
  const claim = await call('POST', `/agent/actions/${queued.body.actionId}/claim`, {}, { agent: true });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const completed = await call('POST', `/agent/actions/${queued.body.actionId}/complete`,
    { reply: REFUSAL_REPLY, token: claim.body.token }, { agent: true });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.applied, false, 'the API reported an unapplied action as applied');
  assert.equal(completed.body.execution.status, 'failed');
  const row = db.raw.prepare(
    "SELECT status FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'",
  ).get(plainId);
  assert.equal(row.status, 'failed');

  // 2. The same shape, with the runner's attestation and the evidence it observed.
  const provenId = await make();
  const queued2 = await call('POST', `/inbox/${provenId}/outcome`, { outcome: 'execute' });
  const claim2 = await call('POST', `/agent/actions/${queued2.body.actionId}/claim`, {}, { agent: true });
  const completed2 = await call('POST', `/agent/actions/${queued2.body.actionId}/complete`,
    {
      reply: 'Archived three drafts.',
      proof: { applied: true, evidence: { kind: 'workspace_listing', observed: '3 drafts now in Archive' } },
      token: claim2.body.token,
    }, { agent: true });
  assert.equal(completed2.body.applied, true, JSON.stringify(completed2.body));
  assert.equal(completed2.body.execution.status, 'succeeded');
  const row2 = db.raw.prepare(
    "SELECT status FROM obj_inbox_executions WHERE object_id = ? AND outcome = 'execute'",
  ).get(provenId);
  assert.equal(row2.status, 'succeeded');
});
