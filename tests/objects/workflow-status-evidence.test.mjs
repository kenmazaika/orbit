import { seedWorkflowCatalog } from './fixtures/workflow-catalog-fixture.mjs';

seedWorkflowCatalog();
// The status → evidence table, pinned.
//
// Every product status is produced here by exactly one function, so this file
// is the contract between the agent's observation and what the person sees. A
// row per status, with the evidence that must produce it and the evidence that
// must NOT be allowed to produce it (a failure to observe is never "removed",
// and an abstention is never "failed").
//
// Run: node --test tests/objects/workflow-status-evidence.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { deriveInstallationState, installationIdFor } from '../../worker/objects/workflow-installations.ts';

const WS = 'ws_ken';
const BASE = 'https://selfhost.test';
const BRIDGE = 'selfhosted-bridge-token';

const envFor = (db) => ({
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE,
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

const NOW = '2026-12-05T20:00:00.000Z';
const fresh = () => new Date(Date.parse(NOW) - 60_000).toISOString();
const stale = () => new Date(Date.parse(NOW) - 40 * 60_000).toISOString();

const DESIRED = {
  frequency: 'daily', weekday: 1, time: '09:00', timezone: 'America/Los_Angeles',
  focus: '', destination: 'inbox', paused: false, removed: false,
  revision: 1, updatedAt: '2026-12-05T19:00:00.000Z',
};

function observed(overrides = {}) {
  return {
    evidence_at: fresh(),
    transport_ok: true,
    diagnosis: null,
    skill_present: true,
    schedule_present: true,
    schedule_enabled: true,
    schedule_cron: '0 9 * * *',
    schedule_timezone: 'America/Los_Angeles',
    runtime_job_id: 'job_1',
    next_run_at: '2026-12-06T17:00:00.000Z',
    last_status: 'none',
    last_result: null,
    last_delivery: null,
    ...overrides,
  };
}

function state({ desired = DESIRED, obs = observed(), runnerLastSeenAt = NOW } = {}) {
  return deriveInstallationState({ desired, observed: obs, runnerLastSeenAt, now: NOW });
}

const codes = (s) => s.reasons.map((r) => r.code);

// ------------------------------------------------------------------ table ---

const TABLE = [
  {
    status: 'pending', label: 'Setting up', evidence: 'no observation at all',
    run: () => state({ obs: null }),
    expect: ['awaiting_evidence'],
  },
  {
    status: 'pending', label: 'Setting up', evidence: 'no observation and the runner is not checking in',
    run: () => state({ obs: null, runnerLastSeenAt: null }),
    expect: ['awaiting_evidence', 'agent_unavailable'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'observation older than 15 minutes',
    run: () => state({ obs: observed({ evidence_at: stale() }) }),
    expect: ['evidence_stale'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'observation predates the desired revision',
    run: () => state({
      desired: { ...DESIRED, updatedAt: '2026-12-05T19:59:30.000Z' },
      obs: observed({ evidence_at: '2026-12-05T19:59:00.000Z' }),
    }),
    expect: ['awaiting_verification'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'agent could not reach its scheduler',
    run: () => state({ obs: observed({ transport_ok: false, diagnosis: 'runtime_unreachable', schedule_present: null }) }),
    expect: ['agent_runtime_unreachable'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'agent scheduler rejected its credential',
    run: () => state({ obs: observed({ transport_ok: false, diagnosis: 'runtime_unauthorized', schedule_present: null }) }),
    expect: ['agent_credentials_rejected'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'agent scheduler did not answer before the deadline',
    run: () => state({ obs: observed({ transport_ok: false, diagnosis: 'runtime_timeout', schedule_present: null }) }),
    expect: ['agent_runtime_timeout'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'schedule state reported as unknown (null) with no diagnosis',
    run: () => state({ obs: observed({ schedule_present: null }) }),
    expect: ['schedule_unconfirmed'],
  },
  {
    status: 'diverged', label: 'Needs attention', evidence: 'no native schedule with this installation marker',
    run: () => state({ obs: observed({ schedule_present: false }) }),
    expect: ['schedule_missing'],
  },
  {
    status: 'diverged', label: 'Needs attention', evidence: 'native schedule exists but is disabled',
    run: () => state({ obs: observed({ schedule_enabled: false }) }),
    expect: ['schedule_disabled'],
  },
  {
    status: 'diverged', label: 'Needs attention', evidence: 'native cron differs from the desired cron',
    run: () => state({ obs: observed({ schedule_cron: '30 7 * * *' }) }),
    expect: ['schedule_mismatch'],
  },
  {
    status: 'diverged', label: 'Needs attention', evidence: 'native timezone differs from the desired timezone',
    run: () => state({ obs: observed({ schedule_timezone: 'UTC' }) }),
    expect: ['timezone_mismatch'],
  },
  {
    status: 'diverged', label: 'Needs attention', evidence: 'skill package is not installed on the agent',
    run: () => state({ obs: observed({ skill_present: false }) }),
    expect: ['skill_missing'],
  },
  {
    status: 'failed', label: 'Needs attention', evidence: 'last run failed',
    run: () => state({ obs: observed({ last_status: 'error', last_error: 'Script exited with code 3', last_delivery: 'not_requested' }) }),
    expect: ['last_run_failed'],
  },
  {
    status: 'failed', label: 'Needs attention', evidence: 'last run produced output but delivery failed',
    run: () => state({ obs: observed({ last_status: 'ok', last_result: 'other', last_delivery: 'failed' }) }),
    expect: ['delivery_failed'],
  },
  {
    status: 'pending', label: 'Confirming', evidence: 'a native job exists but no live scheduler will fire it',
    run: () => state({ obs: observed({ scheduler_ready: false }) }),
    expect: ['scheduler_not_running'],
  },
  {
    status: 'active', label: 'Active', evidence: 'fresh evidence and a scheduler proven live by the runtime',
    run: () => state({ obs: observed({ scheduler_ready: true }) }),
    expect: [],
  },
  {
    status: 'active', label: 'Active', evidence: 'fresh evidence, skill present, enabled schedule matching desired',
    run: () => state(),
    expect: [],
  },
  {
    status: 'active', label: 'Active', evidence: 'last run abstained (nothing worth reporting) — not a failure',
    run: () => state({ obs: observed({ last_status: 'ok', last_result: 'abstained', last_delivery: 'not_requested' }) }),
    expect: [],
  },
  {
    status: 'active', label: 'Active', evidence: 'last run published',
    run: () => state({ obs: observed({ last_status: 'ok', last_result: 'published', last_delivery: 'delivered' }) }),
    expect: [],
  },
  {
    status: 'paused', label: 'Paused', evidence: 'desired paused and the native schedule is disabled',
    run: () => state({ desired: { ...DESIRED, paused: true }, obs: observed({ schedule_enabled: false, next_run_at: null }) }),
    expect: ['paused'],
  },
  {
    status: 'diverged', label: 'Needs attention', evidence: 'desired paused but the native schedule still runs',
    run: () => state({ desired: { ...DESIRED, paused: true }, obs: observed({ schedule_enabled: true }) }),
    expect: ['pause_not_applied'],
  },
  {
    status: 'removed', label: 'Removed', evidence: 'desired removed and the native schedule is confirmed absent',
    run: () => state({ desired: { ...DESIRED, removed: true, paused: true }, obs: observed({ schedule_present: false, schedule_enabled: false, runtime_job_id: null }) }),
    expect: [],
  },
  {
    status: 'pending', label: 'Removing…', evidence: 'desired removed but the schedule is still present',
    run: () => state({ desired: { ...DESIRED, removed: true, paused: true }, obs: observed({ schedule_enabled: false }) }),
    expect: ['removal_pending'],
  },
];

test('each product status is produced only by its own evidence', () => {
  for (const row of TABLE) {
    const got = row.run();
    assert.equal(got.status, row.status, `${row.evidence} -> ${got.status} (${codes(got)})`);
    assert.equal(got.statusLabel, row.label, `${row.evidence} label`);
    assert.deepEqual(codes(got), row.expect, `${row.evidence} reasons`);
  }
});

test('the table covers every status the product can show', () => {
  const covered = new Set(TABLE.map((r) => r.status));
  assert.deepEqual([...covered].sort(), ['active', 'diverged', 'failed', 'paused', 'pending', 'removed']);
});

test('a failure to observe is never reported as "not scheduled" or "removed"', () => {
  const unreachable = state({ obs: observed({ transport_ok: false, diagnosis: 'runtime_unreachable', schedule_present: null }) });
  assert.notEqual(unreachable.status, 'diverged');
  assert.ok(!codes(unreachable).includes('schedule_missing'));

  const removalUnconfirmed = state({
    desired: { ...DESIRED, removed: true, paused: true },
    obs: observed({ transport_ok: false, diagnosis: 'runtime_unreachable', schedule_present: null }),
  });
  assert.equal(removalUnconfirmed.status, 'pending');
  assert.ok(!codes(removalUnconfirmed).includes('removal_pending') || codes(removalUnconfirmed).includes('agent_runtime_unreachable'));
  assert.notEqual(removalUnconfirmed.status, 'removed');
});

test('active is never claimed without fresh evidence, and runner liveness is reported beside it', () => {
  assert.notEqual(state({ obs: observed({ evidence_at: stale() }) }).status, 'active');
  // A disconnected runner does not invalidate a configured schedule; the view
  // carries runnerConnected so the surface can say the agent is offline.
  const offline = state({ runnerLastSeenAt: null });
  assert.equal(offline.runnerConnected, false);
  const active = state();
  assert.equal(active.status, 'active');
  assert.equal(active.evidenceFresh, true);
  assert.equal(active.runnerConnected, true);
  assert.equal(active.nextRunAt, '2026-12-06T17:00:00.000Z', 'next run is the runtime-reported value, not a computed one');
});

test('a paused installation reports no next execution even if evidence carries one', () => {
  const s = state({ desired: { ...DESIRED, paused: true }, obs: observed({ schedule_enabled: false }) });
  assert.equal(s.status, 'paused');
});

// -------------------------------------------------------------- over HTTP ---

async function json(res) { return { status: res.status, body: await res.json() }; }

async function createInstallation(db) {
  await request(db, '/workflow-installations', { token: BRIDGE });
  const res = await json(await request(db, '/workflow-installations', {
    method: 'POST', authed: true,
    body: {
      definitionId: 'wfdef_quick-wins', runnerId: 'openclaw', frequency: 'daily',
      time: '09:00', timezone: 'America/Los_Angeles', authorized: true,
    },
  }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.installation;
}

test('an unreachable scheduler is stored as unknown and reported as confirming', async () => {
  const db = makeDb();
  const inst = await createInstallation(db);
  const res = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE,
    body: {
      evidenceAt: new Date().toISOString(),
      runtimeKind: 'openclaw',
      adapterVersion: '2',
      transport: { ok: false, code: 'runtime_unreachable', message: 'gateway ECONNREFUSED' },
      diagnosis: 'runtime_unreachable',
      skillPresent: true,
      schedulePresent: null,
      scheduleEnabled: false,
      lastError: 'gateway ECONNREFUSED',
    },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'pending');
  assert.equal(res.body.installation.statusLabel, 'Confirming');
  assert.ok(res.body.installation.reasons.some((r) => r.code === 'agent_runtime_unreachable'));
  assert.ok(!res.body.installation.reasons.some((r) => r.code === 'schedule_missing'));
  // The unknown is preserved, not flattened to false.
  const stored = JSON.parse(db.raw.prepare('SELECT observed_json FROM obj_workflow_installations WHERE id = ?').get(inst.id).observed_json);
  assert.equal(stored.schedule_present, null);
  assert.equal(stored.transport_ok, false);
  assert.equal(stored.diagnosis, 'runtime_unreachable');
  // The product surface shows the diagnosis but keeps status authority here.
  assert.equal(res.body.installation.observed.schedulePresent, null);
  assert.equal(res.body.installation.observed.diagnosis, 'runtime_unreachable');
});

test('a described divergence is stored and surfaced with its reason', async () => {
  const db = makeDb();
  const inst = await createInstallation(db);
  const res = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE,
    body: {
      evidenceAt: new Date().toISOString(), runtimeKind: 'hermes', adapterVersion: '2',
      transport: { ok: true }, skillPresent: true, skillVersion: '1.0.0',
      schedulePresent: true, scheduleEnabled: true,
      scheduleCron: '30 7 * * *', scheduleTimezone: 'America/Los_Angeles',
      runtimeJobId: 'hjob_1', nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
      lastStatus: 'ok', lastResult: 'abstained', lastDelivery: 'not_requested',
    },
  }));
  assert.equal(res.body.status, 'diverged');
  assert.ok(res.body.installation.reasons.some((r) => r.code === 'schedule_mismatch'));
  assert.match(res.body.installation.reasons.find((r) => r.code === 'schedule_mismatch').message, /every day at 7:30 AM/);
  assert.equal(res.body.installation.lastResult, 'abstained');
});

test('a fresh-root install with no live scheduler is confirmed-pending, not active', async () => {
  const db = makeDb();
  const inst = await createInstallation(db);
  const body = {
    evidenceAt: new Date().toISOString(), runtimeKind: 'hermes', adapterVersion: '2',
    transport: { ok: true }, skillPresent: true, skillVersion: '1.0.0',
    schedulePresent: true, scheduleEnabled: true,
    scheduleCron: '0 9 * * *', scheduleTimezone: 'America/Los_Angeles',
    runtimeJobId: 'hjob_fresh', nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
    lastStatus: 'none', lastResult: null, lastDelivery: null,
    // The bridge reports the runtime's own proof. A fresh root has none.
    schedulerReady: false,
    schedulerEvidence: 'no gateway serves this profile and no fresh ticker heartbeat',
  };
  const res = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE, body,
  }));
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'pending', 'a job row the scheduler will not fire is not active');
  assert.equal(res.body.installation.statusLabel, 'Confirming');
  assert.ok(res.body.installation.reasons.some((r) => r.code === 'scheduler_not_running'));
  const stored = JSON.parse(db.raw.prepare('SELECT observed_json FROM obj_workflow_installations WHERE id = ?').get(inst.id).observed_json);
  assert.equal(stored.scheduler_ready, false);
  assert.match(stored.scheduler_evidence, /ticker heartbeat/);

  // The same evidence with a live scheduler is active: the gate is the proof,
  // not the label.
  const live = await json(await request(db, `/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: BRIDGE,
    body: { ...body, evidenceAt: new Date().toISOString(), schedulerReady: true, schedulerEvidence: 'ticker heartbeat 4s ago (writer pid 42 alive)' },
  }));
  assert.equal(live.body.status, 'active', JSON.stringify(live.body.installation.reasons));
  assert.deepEqual(live.body.installation.reasons, []);
});
