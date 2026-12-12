// Editorial Explore → brief → create-draft → authoring skill → Artifact → close.
//
// These tests exercise the real Work domain against the in-memory D1 shim. The
// bridge is simulated exactly where it actually acts: an explore turn carries the
// brief, and a draft turn carries a confirmed artifact delivery. Everything else
// is the product's own state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, failAction, claimAction,
} from '../../worker/objects/service.ts';
import {
  createWork, getWork, applyAgentResult, startDraft, draftOptions,
  settleWorkSession, closeWork, DRAFT_DEFAULT_SKILL,
} from '../../worker/objects/work.ts';
import { syncWorkflows } from '../../worker/objects/workflows.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const user = userPrincipal();

const BRIEF = {
  working_thesis: 'The bridge retries are a second, quieter delivery channel.',
  tension: 'Nobody complains because it looks like a duplicate email, not a bug.',
  angle: 'Follow one warning line from the log to the person who got two emails.',
  audience: 'Engineers who own a digest or notification job.',
  argument: 'Retries are safe only when the delivery step is idempotent.',
  evidence: ['bridge.log:181 — digest job re-runs after a retry'],
  decisions: [{ text: 'Lead with the log, not the theory', status: 'established' }],
  unresolved: ['Do readers need the retry code?'],
  not_pursuing: ['A general essay about idempotency'],
  reader_takeaway: 'Check the delivery boundary, not the retry.',
  boundaries: ['No invented metrics'],
  in_scope: ['One warning line', 'The person who received two emails'],
  out_of_scope: ['Other notification systems'],
  alternatives: ['Open on the apology email instead of the log'],
  sources: ['synthetic bridge.log', 'synthetic support thread'],
};

async function seeded() {
  const db = makeDb();
  await ensureWorkspace(db);
  await syncWorkflows(db, user, {
    workflows: [
      { skill: 'editorial-explore', workflow: 'explore', label: 'Editorial Explore', resultKind: 'other' },
      { skill: 'working-draft', workflow: 'artifact', label: 'Working Draft', resultKind: 'revision' },
      { skill: 'document-review', workflow: 'artifact', label: 'Document Review', resultKind: 'review' },
    ],
  });
  const work = await createWork(db, user, {
    message: 'I want to write about the duplicate-email thing.',
    mode: 'explore',
    workflow: 'editorial-explore',
  });
  assert.ok(work.work, 'session created');
  return { db, id: work.work.id };
}

/** Claim the queued action the way the bridge does, so results can be posted. */
async function claimActive(db, id) {
  const state = await getWork(db, user, id);
  const actionId = state?.activeAction?.id;
  assert.ok(actionId, 'an action is queued');
  const claim = await claimAction(db, user, actionId, 'test-bridge');
  assert.equal(claim.ok, true, `claim failed: ${JSON.stringify(claim)}`);
  return { actionId, token: claim.token };
}

async function saveBrief(db, id) {
  const { actionId, token } = await claimActive(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'The log line is the story. Here is where I think this lands.',
    brief: BRIEF,
    state: 'exploring',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return { actionId, token };
}

async function startAndClaimDraft(db, id, body = {}) {
  const started = await startDraft(db, user, id, body);
  assert.equal(started.ok, true, `draft start failed: ${JSON.stringify(started)}`);
  const claimed = await claimActive(db, id);
  return { ...started, ...claimed };
}

function artifact(db, externalId = 'art-draft-1', title = 'The second delivery channel') {
  return createObject(db, user, { kind: 'orbit.artifact', externalId, title, data: {} });
}

test('the editorial brief carries angle, audience, argument, scope and sources', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const state = await getWork(db, user, id);
  assert.equal(state.brief.revision, 1);
  const c = state.brief.content;
  assert.equal(c.working_thesis, BRIEF.working_thesis);
  assert.equal(c.audience, BRIEF.audience);
  assert.equal(c.argument, BRIEF.argument);
  assert.deepEqual(c.in_scope, BRIEF.in_scope);
  assert.deepEqual(c.out_of_scope, BRIEF.out_of_scope);
  assert.deepEqual(c.sources, BRIEF.sources);
  assert.deepEqual(c.alternatives, BRIEF.alternatives);
});

test('a draft cannot start before the conversation has produced a brief', async () => {
  const { db, id } = await seeded();
  const res = await startDraft(db, user, id, {});
  assert.equal(res.error, 'brief_required');
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'exploring', 'the refusal leaves the session exactly as it was');
  const rows = await db.prepare(
    "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND json_extract(input_json, '$.draft') = 1",
  ).bind(state.work.objectId).first();
  assert.equal(Number(rows.n), 0, 'no draft action was queued');
});

test('the picker lists only installed artifact skills, with the portable default first', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const options = await draftOptions(db, user, id);
  assert.equal(options.canCreate, true);
  assert.equal(options.blocker, null);
  assert.equal(options.default, DRAFT_DEFAULT_SKILL);
  assert.deepEqual(options.eligible.map((w) => w.skill), ['document-review', 'working-draft']);
  assert.equal(options.eligible.some((w) => w.workflow !== 'artifact'), false);
  assert.equal(options.eligible.some((w) => w.skill === 'editorial-explore'), false,
    'an explore skill is not an authoring skill');
});

test('authorising a draft queues one execute step that carries the brief itself', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const started = await startAndClaimDraft(db, id, { workflow: 'working-draft' });
  assert.equal(started.workflow, 'working-draft');
  assert.equal(started.briefRevision, 1);
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'working');
  assert.equal(state.activeAction.kind, 'draft');
  assert.equal(state.activeAction.workflow, 'working-draft');
  assert.ok(state.messages.some((m) => m.kind === 'draft_authorized'));
  assert.ok(state.events.some((e) => e.type === 'work.draft_authorized'));
  const row = await db.prepare('SELECT input_json, workflow FROM obj_agent_actions WHERE id = ?')
    .bind(started.actionId).first();
  const input = JSON.parse(row.input_json);
  assert.equal(input.draft, true);
  assert.equal(input.brief_revision, 1);
  assert.equal(input.brief.audience, BRIEF.audience);
  assert.equal(input.brief.argument, BRIEF.argument);
  assert.equal(row.workflow, 'working-draft', 'the authoring skill is on the action row');
});

test('a delivered artifact links to the Work and closes it', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const art = await artifact(db);
  const { actionId, token } = await startAndClaimDraft(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId, token,
    reply: 'The draft is in Artifacts.',
    result: {
      summary: 'Drafted the piece from the brief.',
      delivery: { confirmed: true, artifactId: 'art-draft-1', revisionId: 'rev-1', number: 2 },
    },
    state: 'completed',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'completed');
  assert.equal(state.work.draft.artifact_id, art.id);
  assert.equal(state.work.draft.revision_id, 'rev-1');
  assert.equal(state.work.draft.workflow, 'working-draft');
  assert.equal(state.work.draft.brief_revision, 1);
  const rel = await db.prepare(
    'SELECT relation FROM obj_relationships WHERE from_object_id = ? AND to_object_id = ?',
  ).bind(state.work.objectId, art.id).first();
  assert.equal(rel.relation, 'produced', 'Work points at the artifact it produced');
  assert.ok(state.messages.some((m) => m.kind === 'draft_created'));
  assert.ok(state.events.some((e) => e.type === 'work.draft_created'));
  assert.ok(state.events.some((e) => e.type === 'work.closed'));
  // The artifact is a normal artifact: it remains available for chat and revision.
  const options = await draftOptions(db, user, id);
  assert.equal(options.blocker, 'already_created');
  assert.equal(options.draft.artifact_id, art.id);
});

test('an uninstalled authoring skill is refused cleanly and the Work stays open', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const res = await startDraft(db, user, id, { workflow: 'blog-author' });
  assert.equal(res.error, 'authoring_skill_unavailable');
  assert.equal(res.skill, 'blog-author');
  assert.deepEqual(res.eligible, ['document-review', 'working-draft']);
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'exploring');
  assert.equal(state.work.draft, null);
  assert.equal(state.work.draftError, null);
});

test('a generation that never produces an artifact leaves the Work open and retryable', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const first = await startAndClaimDraft(db, id);
  const res = await applyAgentResult(db, user, id, {
    actionId: first.actionId, token: first.token,
    reply: 'I have drafted it, but the save failed.',
    result: { summary: 'Draft prose only', delivery: { confirmed: false, reason: 'no_artifact' } },
    state: 'completed',
  });
  assert.equal(res.ok, true);
  let state = await getWork(db, user, id);
  assert.equal(state.work.state, 'awaiting_feedback', 'a delivery claim without a delivery does not close the Work');
  assert.equal(state.work.draft.artifact_id, undefined, 'the authorization record has no artifact');
  assert.equal(state.work.draftError.code, 'no_artifact');
  assert.ok(state.messages.some((m) => m.kind === 'draft_failed'));
  // Retry is a new step, not a reopened closed session.
  await startAndClaimDraft(db, id);
  state = await getWork(db, user, id);
  assert.equal(state.work.state, 'working');
  assert.equal(state.activeAction.kind, 'draft');
});

test('a crashed authoring step settles to blocked with a clear draft error, then retries', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const first = await startAndClaimDraft(db, id);
  await failAction(db, user, first.actionId, 'model unavailable', false, first.token);
  const settled = await settleWorkSession(db, user, id);
  assert.ok(settled, 'the stranded session is settled on read');
  const state = await getWork(db, user, id);
  assert.equal(state.work.state, 'blocked');
  assert.notEqual(state.work.state, 'completed');
  assert.equal(state.work.draftError.code, 'agent_failed');
  const text = state.messages.map((m) => m.text).join('\n');
  assert.match(text, /no artifact was created and nothing was published/);
  assert.match(text, /brief is unchanged/);
  assert.ok(state.events.some((e) => e.type === 'work.draft_failed'));
  // Retry after the failure is allowed and is a distinct action.
  const retried = await startAndClaimDraft(db, id);
  assert.ok(retried.actionId);
  assert.notEqual(retried.actionId, first.actionId);
});

test('two clicks on Create the draft never queue two drafts', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);
  const first = await startDraft(db, user, id, {});
  const second = await startDraft(db, user, id, {});
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.actionId, first.actionId);
  const workObjectId = (await getWork(db, user, id)).work.objectId;
  const rows = await db.prepare(
    "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND json_extract(input_json, '$.draft') = 1",
  ).bind(workObjectId).first();
  assert.equal(Number(rows.n), 1, 'exactly one draft action exists');
  // And after delivery a third click is a duplicate response, not another run.
  await artifact(db);
  const claim = await claimAction(db, user, first.actionId, 'test-bridge');
  await applyAgentResult(db, user, id, {
    actionId: first.actionId, token: claim.token,
    reply: 'Draft delivered.',
    result: { summary: 'done', delivery: { confirmed: true, artifactId: 'art-draft-1', revisionId: 'rev-1' } },
    state: 'completed',
  });
  const third = await startDraft(db, user, id, {});
  assert.equal(third.duplicate, true);
  assert.ok(third.draft.artifact_id);
  const after = await db.prepare(
    "SELECT COUNT(*) AS n FROM obj_agent_actions WHERE object_id = ? AND json_extract(input_json, '$.draft') = 1",
  ).bind(workObjectId).first();
  assert.equal(Number(after.n), 1, 'a duplicate click added no action');
});

test('guided work and a closed session cannot start a draft', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  await syncWorkflows(db, user, {
    workflows: [{ skill: 'working-draft', workflow: 'artifact', label: 'Working Draft', resultKind: 'revision' }],
  });
  const guided = await createWork(db, user, { message: 'Fix the retry path', mode: 'guided' });
  const res = await startDraft(db, user, guided.work.id, {});
  assert.equal(res.error, 'not_explore');

  const second = await seeded();
  await saveBrief(second.db, second.id);
  await closeWork(second.db, user, second.id);
  const closed = await startDraft(second.db, user, second.id, {});
  assert.equal(closed.error, 'work_closed');
  assert.equal((await draftOptions(second.db, user, second.id)).blocker, 'already_closed');
});

// The lifecycle is a product surface, not only a domain: the routes a browser
// calls must carry the same answers, including the refusal.
const TOKEN = 'test-bridge-token';
function env(db) {
  return {
    ORBIT_OBJECTS_DB: db,
    ORBIT_STORAGE_ARTIFACTS: 'objects',
    ORBIT_ARTIFACT_BRIDGE_TOKEN: TOKEN,
    ORBIT_WORK_EXPLORE: 'true',
  };
}
async function call(db, method, path, body, { agent = false } = {}) {
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(agent ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), { authed: true, principal: user });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: await response.json() };
}

test('the draft routes: 200 with the eligible picker, 409 for an uninstalled skill, 202 for a draft', async () => {
  const { db, id } = await seeded();
  await saveBrief(db, id);

  const options = await call(db, 'GET', `/work/${id}/draft`);
  assert.equal(options.status, 200);
  assert.equal(options.data.canCreate, true);
  assert.equal(options.data.default, 'working-draft');
  assert.deepEqual(options.data.eligible.map((w) => w.skill), ['document-review', 'working-draft']);

  const refused = await call(db, 'POST', `/work/${id}/draft`, { workflow: 'blog-author' });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error, 'authoring_skill_unavailable');
  assert.equal((await getWork(db, user, id)).work.state, 'exploring', 'the Work stays open');

  const started = await call(db, 'POST', `/work/${id}/draft`, { workflow: 'working-draft' });
  assert.equal(started.status, 202);
  assert.equal(started.data.ok, true);
  const again = await call(db, 'POST', `/work/${id}/draft`, {});
  assert.equal(again.status, 202);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.actionId, started.data.actionId);

  const missing = await call(db, 'GET', '/work/work_missing/draft');
  assert.equal(missing.status, 404);
});
