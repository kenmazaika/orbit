import { seedWorkflowCatalog } from './fixtures/workflow-catalog-fixture.mjs';

seedWorkflowCatalog();
// WF-1 workflow installations — setup, verification, reconciliation.
//
// These are product-layer tests: they drive the real HTTP surface through
// handleObjectsApi with the node:sqlite D1 shim, so routing, auth, persistence,
// idempotency and the derived status are all exercised together.
//
// Run: node --test tests/objects/workflow-installations.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { deriveInstallationState, installationIdFor } from '../../worker/objects/workflow-installations.ts';

const WS = 'ws_ken';
const BASE = 'https://selfhost.test';
const BRIDGE = 'selfhosted-bridge-token';
const OTHER_AGENT = 'inbox-agent-token';

const envFor = (db) => ({
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
  ORBIT_INBOX_TOKEN: OTHER_AGENT,
  ORBIT_STORAGE_ARTIFACTS: 'objects',
});

function request(db, path, { method = 'GET', body, token, authed = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const url = new URL(BASE + '/api/v1' + path);
  return handleObjectsApi(
    new Request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    envFor(db), url, { authed },
  );
}

async function json(res) {
  const body = await res.json();
  return { status: res.status, body };
}

async function connectAgent(db, token = BRIDGE) {
  // A runner authenticates; that request is live evidence of the runner.
  const res = await request(db, '/workflow-installations', { token });
  assert.equal(res.status, 200);
}

function setupBody(overrides = {}) {
  return {
    definitionId: 'wfdef_quick-wins',
    runnerId: 'openclaw',
    frequency: 'daily',
    time: '09:00',
    timezone: 'America/Los_Angeles',
    focus: 'the onboarding funnel',
    authorized: true,
    ...overrides,
  };
}

function evidence(overrides = {}) {
  return {
    evidenceAt: new Date().toISOString(),
    runtimeKind: 'openclaw',
    skillPresent: true,
    skillVersion: '1.0.0',
    skillContentHash: 'sha256:abc',
    schedulePresent: true,
    scheduleEnabled: true,
    scheduleCron: '0 9 * * *',
    scheduleTimezone: 'America/Los_Angeles',
    runtimeJobId: 'job_123',
    nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
    lastStatus: 'none',
    ...overrides,
  };
}

async function createInstallation(db, overrides = {}) {
  const res = await json(await request(db, '/workflow-installations', {
    method: 'POST', body: setupBody(overrides), authed: true,
  }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.installation;
}

test('discovery exposes the four workflows and the authorization copy', async () => {
  const db = makeDb();
  await connectAgent(db);
  const { status, body } = await json(await request(db, '/workflow-installations', { authed: true }));
  assert.equal(status, 200);
  assert.equal(body.discover.length, 4);
  assert.deepEqual(body.discover.map((d) => d.definitionId), [
    'wfdef_personal-strategist', 'wfdef_curiosity-loop', 'wfdef_quick-wins', 'wfdef_papercut-finder',
  ]);
  assert.match(body.authorization.text, /may incur usage/);
  assert.equal(body.workflows.length, 0);
  assert.equal(body.agents[0].id, 'openclaw');
  assert.equal(body.agents[0].connected, true);
});

test('setup without explicit authorization writes nothing', async () => {
  const db = makeDb();
  await connectAgent(db);
  const res = await json(await request(db, '/workflow-installations', {
    method: 'POST', body: setupBody({ authorized: false }), authed: true,
  }));
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'authorization_required');
  const rows = db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations').get();
  assert.equal(Number(rows.n), 0);
  const actions = db.raw.prepare("SELECT COUNT(*) AS n FROM obj_agent_actions WHERE action LIKE 'workflow.%'").get();
  assert.equal(Number(actions.n), 0);
});

test('double setup is one row and one native install action', async () => {
  const db = makeDb();
  await connectAgent(db);
  const first = await createInstallation(db);
  const second = await json(await request(db, '/workflow-installations', {
    method: 'POST', body: setupBody(), authed: true,
  }));
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.installation.id, first.id);
  const rows = db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations').get();
  assert.equal(Number(rows.n), 1);
  const actions = db.raw.prepare("SELECT id, idempotency_key, input_json FROM obj_agent_actions WHERE action = 'workflow.install'").all();
  assert.equal(actions.length, 1);
  assert.match(actions[0].idempotency_key, /^workflow\.install:wfinst_/);
  const payload = JSON.parse(actions[0].input_json);
  assert.equal(payload.installationId, first.id);
  assert.equal(payload.desired.timezone, 'America/Los_Angeles');
  assert.equal(payload.definition.skill, 'quick-wins');
  // The deterministic id is the double-install guard, independent of the read path.
  assert.equal(first.id, await installationIdFor(WS, 'wfdef_quick-wins', 'openclaw', 'default'));
});

test('a requested workflow is pending until the agent confirms skill and schedule', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  assert.equal(inst.status, 'pending');
  assert.equal(inst.statusLabel, 'Setting up');
  assert.equal(inst.nextRunAt, null, 'Orbit must not invent a next execution');

  const ev = evidence();
  const verified = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: ev,
  }));
  assert.equal(verified.status, 200);
  assert.equal(verified.body.installation.status, 'active');
  assert.equal(verified.body.installation.nextRunAt, ev.nextRunAt);
  assert.equal(verified.body.installation.runtimeJobId, 'job_123');
});

test('a schedule that differs from the request is diverged, not active', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const wrong = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ scheduleCron: '30 7 * * *' }),
  }));
  assert.equal(wrong.body.installation.status, 'diverged');
  assert.ok(wrong.body.installation.reasons.some((r) => r.code === 'schedule_mismatch'));
  assert.equal(wrong.body.installation.nextRunAt !== undefined, true);

  // Reconciling is a real request to the agent, not a UI toggle.
  const rec = await json(await request(db, `/workflow-installations/${inst.id}/reconcile`, {
    method: 'POST', authed: true,
  }));
  assert.equal(rec.status, 200);
  assert.equal(rec.body.installation.verifying, true);
  const reconcileActions = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.reconcile'").all();
  assert.equal(reconcileActions.length, 1);
  assert.equal(JSON.parse(reconcileActions[0].input_json).repair, true);

  const repaired = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence(),
  }));
  assert.equal(repaired.body.installation.status, 'active');
});

test('stale evidence is shown but never used to claim active', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const old = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  const res = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ evidenceAt: old, lastRunAt: old, lastStatus: 'ok' }),
  }));
  assert.equal(res.body.installation.status, 'pending');
  assert.equal(res.body.installation.statusLabel, 'Confirming');
  assert.ok(res.body.installation.reasons.some((r) => r.code === 'evidence_stale'));
  assert.equal(res.body.installation.lastStatus, 'ok');
});

test('pausing is only reported after the native schedule is actually disabled', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  await request(db, `/workflow-installations/${inst.id}/verify`, { method: 'POST', token: BRIDGE, body: evidence() });

  const paused = await json(await request(db, `/workflow-installations/${inst.id}`, {
    method: 'PATCH', body: { paused: true }, authed: true,
  }));
  assert.equal(paused.body.installation.status, 'pending');
  const pauseAction = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.pause'").get();
  assert.equal(JSON.parse(pauseAction.input_json).desired.paused, true);

  const stillOn = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ scheduleEnabled: true }),
  }));
  assert.equal(stillOn.body.installation.status, 'diverged');
  assert.ok(stillOn.body.installation.reasons.some((r) => r.code === 'pause_not_applied'));

  const off = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ scheduleEnabled: false }),
  }));
  assert.equal(off.body.installation.status, 'paused');
});

test('editing the schedule asks for a replacement, not a second job', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const edited = await json(await request(db, `/workflow-installations/${inst.id}`, {
    method: 'PATCH', body: { time: '18:45', frequency: 'weekly', weekday: 3, focus: 'pricing page' }, authed: true,
  }));
  assert.equal(edited.status, 200);
  assert.equal(edited.body.installation.desired.revision, 2);
  assert.equal(edited.body.installation.schedule.cron, '45 18 * * 3');
  assert.equal(edited.body.installation.desired.focus, 'pricing page');
  const update = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.update'").get();
  const payload = JSON.parse(update.input_json);
  assert.equal(payload.desired.time, '18:45');
  assert.equal(payload.installationId, inst.id);
  // The original install action is history, not a competing live schedule: the
  // adapter is told the same stable installation id, so it replaces its own job.
  assert.equal(payload.desired.installationId, undefined);

  const oldEvidence = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ scheduleCron: '0 9 * * *' }),
  }));
  assert.equal(oldEvidence.body.installation.status, 'diverged');
  assert.ok(oldEvidence.body.installation.reasons.some((r) => r.code === 'schedule_mismatch'));
});

test('removal targets only the installation that was removed', async () => {
  const db = makeDb();
  await connectAgent(db);
  const a = await createInstallation(db);
  const b = await createInstallation(db, { definitionId: 'wfdef_papercut-finder', frequency: 'weekly', weekday: 1, time: '08:00' });
  assert.notEqual(a.id, b.id);

  const removed = await json(await request(db, `/workflow-installations/${a.id}`, { method: 'DELETE', authed: true }));
  assert.equal(removed.status, 200);
  assert.equal(removed.body.installation.desired.removed, true);
  const removeAction = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.remove'").all();
  assert.equal(removeAction.length, 1);
  assert.equal(JSON.parse(removeAction[0].input_json).installationId, a.id);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM obj_agent_actions WHERE action = 'workflow.remove' AND input_json LIKE ?").get(`%${b.id}%`).n, 0);

  // The other installation is untouched and still verifiable.
  const stillThere = await json(await request(db, `/workflow-installations/${b.id}/verify`, {
    method: 'POST', token: BRIDGE,
    body: evidence({ scheduleCron: '0 8 * * 1' }),
  }));
  assert.equal(stillThere.body.installation.status, 'active');

  // Removal is only `removed` after the agent confirms both skill and job are gone.
  const gone = await json(await request(db, `/workflow-installations/${a.id}/verify`, {
    method: 'POST', token: BRIDGE,
    body: evidence({ skillPresent: false, schedulePresent: false, scheduleEnabled: false, scheduleCron: null, runtimeJobId: null }),
  }));
  assert.equal(gone.body.installation.status, 'removed');
  const list = await json(await request(db, '/workflow-installations', { authed: true }));
  assert.deepEqual(list.body.workflows.map((w) => w.id), [b.id]);
});

test('run now coalesces within the minute and refuses a paused workflow', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const one = await json(await request(db, `/workflow-installations/${inst.id}/run`, { method: 'POST', authed: true }));
  const two = await json(await request(db, `/workflow-installations/${inst.id}/run`, { method: 'POST', authed: true }));
  assert.equal(one.status, 200);
  assert.equal(two.body.duplicate, true);
  assert.equal(two.body.actionId, one.body.actionId);

  await request(db, `/workflow-installations/${inst.id}`, { method: 'PATCH', body: { paused: true }, authed: true });
  const refused = await json(await request(db, `/workflow-installations/${inst.id}/run`, { method: 'POST', authed: true }));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'installation_paused');
});

test('only the owning runner may report evidence', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const res = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: OTHER_AGENT, body: evidence(),
  }));
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'runner_mismatch');
});

test('a human cannot create work for an agent that is not checking in', async () => {
  const db = makeDb();
  // No agent request: the runner has never been seen in this workspace.
  const res = await json(await request(db, '/workflow-installations', {
    method: 'POST', body: setupBody(), authed: true,
  }));
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'runner_unknown');
});

test('installations are workspace-scoped', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const now = new Date().toISOString();
  db.raw.prepare(`INSERT INTO obj_workflow_installations
    (id, workspace_id, workflow_definition_id, runner_id, install_key, desired_json, observed_json, status, created_at, updated_at)
    VALUES ('wfinst_other', 'ws_other', 'wfdef_quick-wins', 'openclaw', 'default', '{}', '{}', 'pending', ?, ?)`)
    .run(now, now);
  const list = await json(await request(db, '/workflow-installations', { authed: true }));
  assert.deepEqual(list.body.workflows.map((w) => w.id), [inst.id]);
});

test('the agent queue carries workflow actions without artifact fields', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const res = await json(await request(db, '/agent/actions', { token: BRIDGE }));
  assert.equal(res.status, 200);
  const action = res.body.requests.find((r) => r.action === 'workflow.install');
  assert.ok(action, 'the install action must be pollable by the owning agent');
  assert.equal(action.kind, 'workflow');
  assert.equal(action.workflow_installation_id, inst.id);
  assert.equal(action.input.installationId, inst.id);
  assert.equal(action.input.definition.skill, 'quick-wins');
  assert.equal(action.input.schedule.cron, '0 9 * * *');
  assert.equal(action.article_id, undefined, 'workflow actions must not impersonate an artifact');
});

test('status derivation is a pure function with explicit precedence', () => {
  const desired = { frequency: 'daily', time: '09:00', timezone: 'UTC', paused: false, removed: false };
  const now = '2026-12-05T20:00:00.000Z';
  const base = {
    evidence_at: '2026-12-05T19:59:00.000Z',
    skill_present: true, schedule_present: true, schedule_enabled: true,
    schedule_cron: '0 9 * * *', schedule_timezone: 'UTC',
    next_run_at: '2026-12-06T09:00:00.000Z', last_status: 'ok', last_delivery: 'delivered',
  };
  assert.equal(deriveInstallationState({ desired, observed: base, runnerLastSeenAt: now, now }).status, 'active');
  assert.equal(deriveInstallationState({ desired, observed: { ...base, skill_present: false }, runnerLastSeenAt: now, now }).status, 'diverged');
  assert.equal(deriveInstallationState({ desired, observed: { ...base, last_status: 'error', last_error: 'boom' }, runnerLastSeenAt: now, now }).status, 'failed');
  assert.equal(deriveInstallationState({ desired, observed: { ...base, last_delivery: 'failed' }, runnerLastSeenAt: now, now }).status, 'failed');
  assert.equal(deriveInstallationState({ desired, observed: null, runnerLastSeenAt: now, now }).status, 'pending');
  assert.equal(deriveInstallationState({ desired, observed: { ...base, evidence_at: '2026-12-05T18:00:00.000Z' }, runnerLastSeenAt: now, now }).status, 'pending');
  // Failed execution does not hide a schedule that is gone: structural divergence wins.
  const broken = deriveInstallationState({ desired, observed: { ...base, schedule_present: false, last_status: 'error' }, runnerLastSeenAt: now, now });
  assert.equal(broken.status, 'diverged');
  assert.ok(broken.reasons.some((r) => r.code === 'schedule_missing'));
});

test('the same workflow can run on two agents without sharing identity', async () => {
  const db = makeDb();
  await connectAgent(db);
  await connectAgent(db, OTHER_AGENT);
  const before = await json(await request(db, '/workflow-installations', { authed: true }));
  const other = before.body.agents.find((a) => a.id !== 'openclaw');
  assert.ok(other, 'the second agent must be visible');

  const a = await createInstallation(db);
  const b = await json(await request(db, '/workflow-installations', {
    method: 'POST', authed: true,
    body: setupBody({ runnerId: other.id }),
  }));
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.notEqual(b.body.installation.id, a.id);
  // Each agent gets its own native install action; neither is addressed to the other.
  const actions = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.install'").all();
  assert.equal(actions.length, 2);
  const runners = actions.map((r) => JSON.parse(r.input_json).runnerId).sort();
  assert.deepEqual(runners, ['openclaw', other.id].sort());
  // Pausing one agent's copy does not change the other.
  await request(db, `/workflow-installations/${a.id}`, { method: 'PATCH', body: { paused: true }, authed: true });
  const fresh = await json(await request(db, `/workflow-installations/${b.body.installation.id}`, { authed: true }));
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(fresh.body.installation.desired.paused, false);
});

test('a timezone-only edit replaces the schedule and old evidence cannot confirm it', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  await request(db, `/workflow-installations/${inst.id}/verify`, { method: 'POST', token: BRIDGE, body: evidence() });

  const edited = await json(await request(db, `/workflow-installations/${inst.id}`, {
    method: 'PATCH', body: { timezone: 'Europe/Berlin' }, authed: true,
  }));
  assert.equal(edited.status, 200);
  assert.equal(edited.body.installation.desired.revision, 2);
  assert.equal(edited.body.installation.desired.timezone, 'Europe/Berlin');
  // Wall-clock cron is unchanged: the native scheduler interprets it in the new
  // timezone, and the runtime remains responsible for DST transitions.
  assert.equal(edited.body.installation.schedule.cron, '0 9 * * *');
  const update = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.update' ORDER BY rowid DESC").get();
  assert.equal(JSON.parse(update.input_json).desired.timezone, 'Europe/Berlin');
  assert.equal(JSON.parse(update.input_json).desired.installationId, undefined);

  // The agent's earlier report was for America/Los_Angeles: it proves the old
  // configuration, so the workflow holds at confirming rather than active.
  const stale = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ evidenceAt: new Date(Date.now() - 60_000).toISOString() }),
  }));
  assert.equal(stale.body.installation.status, 'pending');
  assert.ok(stale.body.installation.reasons.some((r) => r.code === 'awaiting_verification'));

  const confirmed = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence({ scheduleTimezone: 'Europe/Berlin' }),
  }));
  assert.equal(confirmed.body.installation.status, 'active');
});

test('an interrupted setup resumes without a second installation or job', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  assert.equal(inst.status, 'pending');
  assert.equal(inst.nextRunAt, null);

  // The retry happens before the agent has confirmed anything.
  const retry = await json(await request(db, '/workflow-installations', {
    method: 'POST', body: setupBody(), authed: true,
  }));
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.installation.id, inst.id);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations').get().n, 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM obj_agent_actions WHERE action = 'workflow.install'").get().n, 1);

  // When the agent finally reports, the same row becomes active.
  const done = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence(),
  }));
  assert.equal(done.body.installation.status, 'active');
  assert.equal(done.body.installation.id, inst.id);
});

test('a stale bridge cannot be asked to set up or verify work', async () => {
  const db = makeDb();
  await connectAgent(db);
  const old = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  db.raw.prepare("UPDATE obj_runner_activity SET last_used_at = ? WHERE runner_id = 'openclaw'").run(old);

  const denied = await json(await request(db, '/workflow-installations', {
    method: 'POST', body: setupBody(), authed: true,
  }));
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error, 'runner_not_connected');

  const list = await json(await request(db, '/workflow-installations', { authed: true }));
  assert.equal(list.body.agents[0].connected, false);
});

// ------------------------------------------- pre-existing loops (D5) ---------
//
// The agent scans its native scheduler before installing. When it finds a
// non-Orbit job on the same cadence or topic it installs nothing and reports a
// question. The product must show that question, never "needs attention", and
// accept only an explicit keep-both / replace answer.

const CONFLICT_SUMMARY = 'Your agent already runs “Inbox triage” (every day at 09:00 (America/Los_Angeles)), '
  + 'which collides with this workflow. Keep both (default) or replace the existing job? Nothing has been changed yet.';

async function reportConflict(db, id, overrides = {}) {
  return json(await request(db, `/workflow-installations/${id}/verify`, {
    method: 'POST', token: BRIDGE,
    body: {
      evidenceAt: new Date().toISOString(),
      runtimeKind: 'hermes',
      skillPresent: false,
      schedulePresent: false,
      scheduleEnabled: false,
      diagnosis: 'schedule_conflict',
      conflictSummary: CONFLICT_SUMMARY,
      conflictDefault: 'keep-both',
      ...overrides,
    },
  }));
}

test('a colliding personal loop is shown as a question, not a divergence', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const res = await reportConflict(db, inst.id);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'pending');
  const view = res.body.installation;
  assert.equal(view.statusLabel, 'Needs your decision');
  assert.equal(view.reasons[0].code, 'schedule_conflict');
  assert.match(view.reasons[0].message, /Inbox triage/);
  assert.deepEqual(view.conflict, { summary: CONFLICT_SUMMARY, default: 'keep-both' });
  assert.equal(view.status, 'pending', 'no schedule exists yet, and the product does not claim one');
});

test('the conflict question disappears only when a decision is recorded', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  await reportConflict(db, inst.id);
  const bad = await json(await request(db, `/workflow-installations/${inst.id}/conflict`, {
    method: 'POST', body: { decision: 'maybe' }, authed: true,
  }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_conflict_decision');

  const kept = await json(await request(db, `/workflow-installations/${inst.id}/conflict`, {
    method: 'POST', body: { decision: 'keep-both' }, authed: true,
  }));
  assert.equal(kept.status, 200);
  assert.equal(kept.body.installation.desired.conflictDecision, 'keep-both');
  const installs = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.install' ORDER BY created_at").all();
  const last = JSON.parse(installs[installs.length - 1].input_json);
  assert.equal(last.desired.conflictDecision, 'keep-both', 'the answer travels with the retried install');
  assert.equal(last.schedule.cron, '0 9 * * *');
});

test('replace is an explicit answer, never a default', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await createInstallation(db);
  const first = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.install'").get();
  assert.equal(JSON.parse(first.input_json).desired.conflictDecision, null, 'a normal install carries no decision');

  const replaced = await json(await request(db, `/workflow-installations/${inst.id}/conflict`, {
    method: 'POST', body: { decision: 'replace' }, authed: true,
  }));
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.installation.desired.conflictDecision, 'replace');
  const installs = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.install' ORDER BY created_at").all();
  assert.equal(JSON.parse(installs[installs.length - 1].input_json).desired.conflictDecision, 'replace');
});

test('deriveInstallationState: a conflict asks once, and a recorded decision moves past it', async () => {
  const observed = {
    evidence_at: new Date().toISOString(),
    transport_ok: true,
    diagnosis: 'schedule_conflict',
    schedule_present: false,
    skill_present: false,
    conflict_summary: CONFLICT_SUMMARY,
    conflict_default: 'keep-both',
  };
  const ask = deriveInstallationState({ desired: { time: '09:00', timezone: 'UTC', frequency: 'daily' }, observed });
  assert.equal(ask.status, 'pending');
  assert.equal(ask.statusLabel, 'Needs your decision');
  assert.equal(ask.reasons[0].code, 'schedule_conflict');

  const answered = deriveInstallationState({
    desired: { time: '09:00', timezone: 'UTC', frequency: 'daily', conflictDecision: 'keep-both' },
    observed,
  });
  assert.notEqual(answered.reasons[0]?.code, 'schedule_conflict', 'the question is not repeated after the answer');
});

test('discovery carries the canonical skill version/hash and the definition copy', async () => {
  const db = makeDb();
  await connectAgent(db);
  const hash = 'sha256:' + 'ab'.repeat(32);

  const synced = await json(await request(db, '/workflows/sync', {
    method: 'POST',
    token: BRIDGE,
    body: {
      workflows: [{
        skill: 'personal-strategist',
        workflow: 'explore',
        label: 'Personal Strategist',
        resultKind: 'other',
        version: '1.2.3',
        contentHash: hash,
      }],
    },
  }));
  assert.equal(synced.status, 200, JSON.stringify(synced.body));

  const { status, body } = await json(await request(db, '/workflow-installations', { authed: true }));
  assert.equal(status, 200);
  const strategist = body.discover.find((d) => d.definitionId === 'wfdef_personal-strategist');
  assert.equal(strategist.skillVersion, '1.2.3');
  assert.equal(strategist.skillContentHash, hash, 'discover must relay the catalog hash verbatim');
  assert.equal(strategist.destination, 'feed');
  assert.ok(strategist.outcome.includes('Feed'), 'detail outcome is part of the definition');
  assert.ok(strategist.example && strategist.example.length > 20, 'example copy is part of the definition');
  assert.match(strategist.prompt, /personal-strategist skill/);

  // A definition the agent has not synced stays unknown, never invented.
  const quickWins = body.discover.find((d) => d.definitionId === 'wfdef_quick-wins');
  assert.equal(quickWins.skillVersion, null);
  assert.equal(quickWins.skillContentHash, null);

  // Stable identifiers and names remain the four shipped workflows.
  assert.deepEqual(body.discover.map((d) => d.definitionId), [
    'wfdef_personal-strategist', 'wfdef_curiosity-loop', 'wfdef_quick-wins', 'wfdef_papercut-finder',
  ]);
  assert.deepEqual(body.discover.map((d) => d.label), [
    'Personal Strategist', 'Curiosity', 'Quick Wins', 'Papercuts',
  ]);
});
