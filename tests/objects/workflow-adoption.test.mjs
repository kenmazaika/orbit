import { seedWorkflowCatalog } from './fixtures/workflow-catalog-fixture.mjs';

seedWorkflowCatalog();
// WT-ADOPT: registering a schedule the person already made.
//
// These are product-layer tests through the real HTTP surface (handleObjectsApi +
// the node:sqlite D1 shim). They pin the difference between installing and
// registering:
//
//   * adoption creates one Orbit record and one `workflow.adopt` action — never a
//     `workflow.install` action, so no second native schedule can be created;
//   * an adopted workflow is judged on the native job's existence, continuity and
//     runs, never on a cron/timezone Orbit did not ask for;
//   * a missing Orbit skill package does not make an adopted workflow diverge,
//     because the person's own job is the workflow;
//   * the schedule cannot be edited through Orbit, and unregistering never pauses
//     or deletes the native job;
//   * findings from an adopted workflow are rateable like any other finding.
//
// Run: node --test tests/objects/workflow-adoption.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { deriveInstallationState, adoptionInstallKey } from '../../worker/objects/workflow-installations.ts';

const WS = 'ws_ken';
const BASE = 'https://selfhost.test';
const BRIDGE = 'selfhosted-bridge-token';
const NATIVE = '7c1fb122-8dd1-491c-9993-95b1d31ff64a';
const FP = `sha256:${'c'.repeat(64)}`;
const HASH = `sha256:${'d'.repeat(64)}`;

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

async function json(res) {
  const body = await res.json();
  return { status: res.status, body };
}

async function connectAgent(db) {
  const res = await request(db, '/workflow-installations', { token: BRIDGE });
  assert.equal(res.status, 200);
}

function adoptBody(overrides = {}) {
  return {
    definitionId: 'wfdef_personal-strategist',
    runnerId: 'openclaw',
    nativeJobId: NATIVE,
    jobName: 'Orbit Personal Strategist — daily',
    fingerprint: FP,
    scheduleCron: '0 3 * * *',
    timezone: 'America/Los_Angeles',
    authorized: true,
    ...overrides,
  };
}

/** What the adapter reports for an adopted job on this host. There is no Orbit
 *  skill package here on purpose: Ken's own job is the workflow. */
function adoptedEvidence(overrides = {}) {
  return {
    evidenceAt: new Date().toISOString(),
    runtimeKind: 'openclaw',
    adapterVersion: '2',
    adopted: true,
    adoptionSchema: 'orbit.workflow_adoption/v1',
    adoptionDrift: null,
    nativeJobId: NATIVE,
    skillPresent: false,
    skillVersion: null,
    skillContentHash: null,
    schedulePresent: true,
    scheduleEnabled: true,
    scheduleCron: '0 3 * * *',
    scheduleTimezone: 'America/Los_Angeles',
    runtimeJobId: NATIVE,
    nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
    lastStatus: 'none',
    ...overrides,
  };
}

async function adopt(db, overrides = {}) {
  const res = await json(await request(db, '/workflow-installations/adopt', {
    method: 'POST', body: adoptBody(overrides), authed: true,
  }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.installation;
}

async function verify(db, id, evidence = adoptedEvidence()) {
  const res = await json(await request(db, `/workflow-installations/${id}/verify`, {
    method: 'POST', token: BRIDGE, body: evidence,
  }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.installation;
}

// -------------------------------------------------------------- registration ---

test('registering an existing job queues an adopt action, never an install', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);

  assert.equal(inst.mode, 'adopted');
  assert.equal(inst.adoption.nativeJobId, NATIVE);
  assert.equal(inst.adoption.fingerprint, FP);
  assert.equal(inst.adoption.jobName, 'Orbit Personal Strategist — daily');
  assert.equal(inst.nativeJobId, NATIVE);
  assert.equal(inst.schedule.cron, '0 3 * * *');
  assert.equal(inst.schedule.frequency, 'custom');
  assert.match(inst.schedule.label, /your own schedule/i);
  assert.equal(inst.desired.paused, false);
  assert.equal(inst.status, 'pending');

  const actions = db.raw.prepare('SELECT action, input_json FROM obj_agent_actions').all();
  const adoptActions = actions.filter((a) => a.action === 'workflow.adopt');
  const installActions = actions.filter((a) => a.action === 'workflow.install');
  assert.equal(adoptActions.length, 1);
  assert.equal(installActions.length, 0, 'registration must never ask the agent to install');
  const payload = JSON.parse(adoptActions[0].input_json);
  assert.equal(payload.mode, 'adopted');
  assert.equal(payload.adoption.nativeJobId, NATIVE);
  assert.equal(payload.adoption.fingerprint, FP);
  assert.equal(payload.schedule.cron, '0 3 * * *');
});

test('registering the same job twice is one row and one action', async () => {
  const db = makeDb();
  await connectAgent(db);
  const first = await adopt(db);
  const second = await json(await request(db, '/workflow-installations/adopt', {
    method: 'POST', body: adoptBody(), authed: true,
  }));
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.installation.id, first.id);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations').get().n, 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM obj_agent_actions WHERE action = 'workflow.adopt'").get().n, 1);
  // The identifier is derived from the native job, so it is stable across retries.
  assert.equal(first.installKey, await adoptionInstallKey(NATIVE));
});

test('registration requires an explicit fingerprint and confirmation', async () => {
  const db = makeDb();
  await connectAgent(db);
  const noFp = await json(await request(db, '/workflow-installations/adopt', {
    method: 'POST', body: adoptBody({ fingerprint: 'sha256:short' }), authed: true,
  }));
  assert.equal(noFp.status, 400);
  assert.equal(noFp.body.error, 'fingerprint_required');

  const noAuth = await json(await request(db, '/workflow-installations/adopt', {
    method: 'POST', body: adoptBody({ authorized: false }), authed: true,
  }));
  assert.equal(noAuth.status, 400);
  assert.equal(noAuth.body.error, 'authorization_required');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations').get().n, 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM obj_agent_actions').get().n, 0);
});

test('one native job cannot be registered as two different workflows', async () => {
  const db = makeDb();
  await connectAgent(db);
  await adopt(db);
  const clash = await json(await request(db, '/workflow-installations/adopt', {
    method: 'POST', body: adoptBody({ definitionId: 'wfdef_quick-wins' }), authed: true,
  }));
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error, 'native_job_already_registered');
});

// ------------------------------------------------------------------ evidence ---

test('an adopted workflow is active without an Orbit skill package', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  const active = await verify(db, inst.id);

  assert.equal(active.status, 'active');
  assert.equal(active.statusLabel, 'Active');
  assert.equal(active.mode, 'adopted');
  assert.deepEqual(active.reasons, []);
  assert.equal(active.observed.skillPresent, false);
  assert.equal(active.observed.scheduleEnabled, true);
  assert.ok(active.nextRunAt, 'the runtime’s own next execution is reported');
});

test('the schedule the person tuned is never treated as a mismatch', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  // Same job, same fingerprint, but a cron Orbit never asked for. An installed
  // workflow would call this `schedule_mismatch`; an adopted one must not.
  const tuned = await verify(db, inst.id, adoptedEvidence({ scheduleCron: '15 2 * * *' }));
  assert.equal(tuned.status, 'active');
  assert.ok(!tuned.reasons.some((r) => r.code === 'schedule_mismatch'));
});

test('a job edited after registration is reported and never repaired', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  const drifted = await verify(db, inst.id, adoptedEvidence({
    adoptionDrift: 'job_changed', scheduleCron: '30 4 * * *',
  }));

  assert.equal(drifted.status, 'diverged');
  assert.ok(drifted.reasons.some((r) => r.code === 'native_job_changed'));
  assert.match(drifted.reasons.find((r) => r.code === 'native_job_changed').message, /will not change it back/);
  const actions = db.raw.prepare('SELECT action FROM obj_agent_actions').all().map((a) => a.action);
  assert.deepEqual(actions, ['workflow.adopt'], 'no repair/update action is issued');
});

test('a job that disappeared is diverged, not silently inactive', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  const gone = await verify(db, inst.id, adoptedEvidence({
    adoptionDrift: 'job_missing', schedulePresent: false, scheduleEnabled: false, runtimeJobId: null, nextRunAt: null,
  }));
  assert.equal(gone.status, 'diverged');
  assert.ok(gone.reasons.some((r) => r.code === 'native_job_missing'));
});

test('an unobservable scheduler is "confirming", never "the job is gone"', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  const unknown = await verify(db, inst.id, adoptedEvidence({
    schedulePresent: null, scheduleEnabled: false, transport: { ok: false, code: 'runtime_unreachable', message: 'ECONNREFUSED' },
    diagnosis: 'runtime_unreachable', adoptionDrift: 'unknown', runtimeJobId: null, nextRunAt: null,
  }));
  assert.equal(unknown.status, 'pending');
  assert.equal(unknown.statusLabel, 'Confirming');
  assert.ok(unknown.reasons.some((r) => r.code === 'agent_runtime_unreachable'));
});

// ------------------------------------------------------- manage, never change ---

test('the schedule cannot be edited through Orbit', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  for (const patch of [{ time: '05:00' }, { frequency: 'weekly' }, { focus: 'funnels' }]) {
    const res = await json(await request(db, `/workflow-installations/${inst.id}`, {
      method: 'PATCH', body: patch, authed: true,
    }));
    assert.equal(res.status, 409, JSON.stringify(patch));
    assert.equal(res.body.error, 'adopted_schedule_is_yours');
  }
  const actions = db.raw.prepare('SELECT action FROM obj_agent_actions').all().map((a) => a.action);
  assert.deepEqual(actions, ['workflow.adopt']);
});

test('pausing an adopted workflow maps to the native job', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  await verify(db, inst.id);

  const paused = await json(await request(db, `/workflow-installations/${inst.id}`, {
    method: 'PATCH', body: { paused: true }, authed: true,
  }));
  assert.equal(paused.status, 200);
  assert.equal(paused.body.installation.desired.paused, true);
  const pause = db.raw.prepare("SELECT input_json FROM obj_agent_actions WHERE action = 'workflow.pause'").get();
  assert.ok(pause, 'a pause is sent to the agent, not simulated');
  const payload = JSON.parse(pause.input_json);
  assert.equal(payload.mode, 'adopted');
  assert.equal(payload.adoption.nativeJobId, NATIVE);

  // The product says paused only once the native job is actually disabled.
  const confirmed = await verify(db, inst.id, adoptedEvidence({
    scheduleEnabled: false, nextRunAt: null, runtimeNextRunAt: null, lastStatus: 'ok',
  }));
  assert.equal(confirmed.status, 'paused');
});

test('unregistering removes the registration and leaves the job running', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  await verify(db, inst.id);

  const del = await json(await request(db, `/workflow-installations/${inst.id}`, {
    method: 'DELETE', authed: true,
  }));
  assert.equal(del.status, 200);
  assert.equal(del.body.installation.statusLabel, 'Unregistering…');
  // Unregistering must not pause the native job as a side effect.
  assert.equal(del.body.installation.desired.paused, false);

  const actions = db.raw.prepare('SELECT action, input_json FROM obj_agent_actions').all();
  assert.equal(actions.filter((a) => a.action === 'workflow.remove').length, 0, 'never a native removal');
  assert.equal(actions.filter((a) => a.action === 'workflow.unregister').length, 1);

  // The agent confirms it removed only its registration; the job is still there.
  const removed = await verify(db, inst.id, adoptedEvidence({
    unregistered: true, schedulePresent: true, scheduleEnabled: true, lastStatus: 'ok',
  }));
  assert.equal(removed.status, 'removed');
  assert.equal(removed.statusLabel, 'Removed');
});

// -------------------------------------------------------------------- catalog ---

test('the workflow becomes available in the picker because it is registered', async () => {
  const db = makeDb();
  await connectAgent(db);
  const before = await json(await request(db, '/workflow-installations', { authed: true }));
  const beforeDef = before.body.discover.find((d) => d.definitionId === 'wfdef_personal-strategist');
  assert.equal(beforeDef.availableOnAgent, false, 'no Orbit skill package and nothing registered');

  const inst = await adopt(db);
  const after = await json(await request(db, '/workflow-installations', { authed: true }));
  const def = after.body.discover.find((d) => d.definitionId === 'wfdef_personal-strategist');
  assert.equal(def.availableOnAgent, true);
  assert.equal(def.adoptedOn.length, 1);
  assert.equal(def.adoptedOn[0].nativeJobId, NATIVE);
  assert.equal(def.installed[0].mode, 'adopted');
  assert.equal(after.body.workflows[0].id, inst.id);
  assert.match(after.body.adoption.text, /will not create, change, pause or delete/i);
});

// ------------------------------------------------------------------ findings ---

test('a finding from an adopted workflow is rateable in Feed', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  await verify(db, inst.id);

  // The person's own job publishes a note the way it always has, and this time
  // the provenance names the adopted installation.
  const created = await json(await request(db, '/objects', {
    method: 'POST', token: BRIDGE, body: { kind: 'orbit.dispatch', title: 'Where your attention belongs today' },
  }));
  const objectId = created.body.object.id;
  const revision = await json(await request(db, `/objects/${objectId}/revisions`, {
    method: 'POST', token: BRIDGE, body: {
      content: '## The read\n\nShip the smaller thing first.',
      source: 'workflow',
      provenance: {
        schema: 'orbit.provenance/v1',
        workflow_definition_id: 'wfdef_personal-strategist',
        installation_id: inst.id,
        execution_id: 'wfexec_ab12cd34',
        runtime: { kind: 'openclaw', adapter_version: '2', model: null, provider: null },
        generated_at: new Date().toISOString(),
        source_refs: [],
        dataset_classification: { origin: 'organic', label_kind: 'unknown' },
      },
    },
  }));
  assert.equal(revision.status, 201, JSON.stringify(revision.body));
  assert.equal(revision.body.revision.provenanceState, 'full');

  const rated = await json(await request(db, '/feedback/ratings', {
    method: 'POST', authed: true, body: { targetObjectId: objectId, tags: ['fb.quality.well_researched'] },
  }));
  assert.equal(rated.status, 201, JSON.stringify(rated.body));

  // The rating binds to the exact revision the person saw.
  assert.equal(rated.body.rating.target_object_id, objectId);
  assert.equal(rated.body.rating.target_revision_id, revision.body.revision.id);

  // And the Feed itself reports it as rated, so the workflow shows its feedback.
  const feed = await json(await request(db, '/feedback/ratings', { authed: true }));
  assert.equal(feed.status, 200);
  assert.equal(feed.body.ratings.length, 1);
});

test('a finding from an adopted workflow is rateable in Inbox', async () => {
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db, { definitionId: 'wfdef_quick-wins' });
  await verify(db, inst.id, adoptedEvidence({ scheduleCron: '0 4 * * *' }));

  const item = await json(await request(db, '/inbox', {
    method: 'POST', token: BRIDGE, body: {
      type: 'decision', title: 'Quick win: cut the onboarding email to two paragraphs',
      summary: 'One high-leverage, low-attention change.', body: 'Evidence: 3 of 4 signups dropped at step 2.',
      choices: [{ label: 'Accept' }, { label: 'Mark as read' }], source: 'quick-wins',
    },
  }));
  assert.equal(item.status, 201, JSON.stringify(item.body));
  assert.ok(item.body.item.content_hash, 'the inbox projection carries its content identity');

  const rated = await json(await request(db, '/feedback/ratings', {
    method: 'POST', authed: true,
    body: { targetObjectId: item.body.item.id, contentHash: item.body.item.content_hash, tags: ['fb.usefulness.useful'] },
  }));
  assert.equal(rated.status, 201, JSON.stringify(rated.body));
  assert.equal(rated.body.rating.content_hash, item.body.item.content_hash);
});

test('feedback does not require the job to know it was registered', async () => {
  // A personal job created long before Orbit keeps publishing the way it always
  // has: no installation id in its output, because its prompt was never changed.
  // Registration must not make those findings un-rateable.
  const db = makeDb();
  await connectAgent(db);
  const inst = await adopt(db);
  await verify(db, inst.id);

  const created = await json(await request(db, '/objects', {
    method: 'POST', token: BRIDGE, body: { kind: 'orbit.dispatch', title: 'Today’s read' },
  }));
  const objectId = created.body.object.id;
  const revision = await json(await request(db, `/objects/${objectId}/revisions`, {
    method: 'POST', token: BRIDGE, body: {
      content: '## The read\n\nKeep the promise small enough to keep.',
      source: 'agent',
    },
  }));
  assert.equal(revision.status, 201, JSON.stringify(revision.body));
  assert.notEqual(revision.body.revision.provenanceState, 'full', 'this revision carries no workflow provenance');

  const feedRating = await json(await request(db, '/feedback/ratings', {
    method: 'POST', authed: true, body: { targetObjectId: objectId, tags: ['fb.quality.well_researched'] },
  }));
  assert.equal(feedRating.status, 201, JSON.stringify(feedRating.body));

  const item = await json(await request(db, '/inbox', {
    method: 'POST', token: BRIDGE, body: {
      type: 'decision', title: 'A small change worth making', summary: 'No provenance, as before.',
      body: 'The job’s own output.', choices: [{ label: 'Accept' }], source: 'personal-job',
    },
  }));
  const inboxRating = await json(await request(db, '/feedback/ratings', {
    method: 'POST', authed: true,
    body: { targetObjectId: item.body.item.id, contentHash: item.body.item.content_hash, tags: ['fb.usefulness.useful'] },
  }));
  assert.equal(inboxRating.status, 201, JSON.stringify(inboxRating.body));

  const feed = await json(await request(db, '/feedback/ratings', { authed: true }));
  assert.equal(feed.body.ratings.length, 2, 'both ordinary rating paths persisted');
});

// -------------------------------------------------------------- pure function ---

test('the state machine never reads a desired cron for an adopted workflow', () => {
  const desired = {
    mode: 'adopted', nativeJobId: NATIVE, fingerprint: FP, cron: '0 3 * * *',
    timezone: 'America/Los_Angeles', frequency: 'custom', paused: false, removed: false,
  };
  const observed = {
    evidence_at: new Date().toISOString(), transport_ok: true, skill_present: false,
    schedule_present: true, schedule_enabled: true, schedule_cron: '45 6 * * *',
    schedule_timezone: 'America/Los_Angeles', adoption_drift: null, last_status: 'ok',
  };
  const state = deriveInstallationState({ desired, observed, runnerLastSeenAt: new Date().toISOString() });
  assert.equal(state.status, 'active');
  assert.deepEqual(state.reasons, []);
  assert.equal(state.adopted, true);
});
