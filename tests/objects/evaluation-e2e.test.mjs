// EV-1 end-to-end proof in a SEPARATE evaluation workspace (`ws_eval_test`).
//
// This is the reviewer-facing scenario the contract asks for: import an RSI-style
// experiment, present it blind, grade individuals and pairs through the product
// API, reload, resume, export, and prove fixtures, holdout data and other
// workspaces stay out. It deliberately does not use Ken's personal workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createObject, createRevision } from '../../worker/objects/service.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { setEvaluationEnabled } from '../../worker/objects/evaluation.ts';
import { recordBehavioralEvent } from '../../worker/objects/behavior.ts';

const EVAL_WS = 'ws_eval_test';
const LIVE_WS = 'ws_ken';
const evalUser = userPrincipal(EVAL_WS);
const liveUser = userPrincipal(LIVE_WS);
const INGEST = 'eval-ingest';
const HASH = `sha256:${'f'.repeat(64)}`;

function provenance(origin = 'experimental') {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_curiosity-loop',
    installation_id: `wfinst_${'e'.repeat(32)}`,
    execution_id: 'wfexec_e2e00001',
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'deepseek/deepseek-v4-flash', provider: 'deepseek' },
    generated_at: '2026-12-05T19:00:00.000Z',
    source_refs: [],
    dataset_classification: { origin, label_kind: 'unknown' },
  };
}

async function workspace() {
  const db = makeDb();
  await ensureWorkspace(db, { id: EVAL_WS, slug: 'eval-test', name: 'Evaluation test' });
  await ensureWorkspace(db, { id: LIVE_WS, slug: 'ken', name: 'Personal' });
  await setEvaluationEnabled(db, EVAL_WS, true);
  db.raw.prepare(
    `INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('tok_eval_ingest', EVAL_WS, 'Evaluation importer',
    createHash('sha256').update(INGEST).digest('hex'), 'evaluation:ingest', new Date().toISOString());
  return db;
}

function env(db) {
  return { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };
}

async function call(db, method, path, body, { principal = evalUser, token = null, raw = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), { authed: true, principal });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: raw ? await response.text() : await response.json() };
}

async function outputRevision(db, name, origin = 'experimental') {
  const object = await createObject(db, evalUser, { kind: 'orbit.artifact', title: name, externalId: name });
  const created = await createRevision(db, evalUser, object.id, {
    content: `# ${name}\n\nGenerated output for ${name}.`, source: 'workflow',
    provenance: provenance(origin), requireProvenance: true,
  });
  if (!created.revision) throw new Error(`revision failed for ${name}: ${JSON.stringify(created)}`);
  return { ...created.revision, object_id: object.id };
}

test('EV-1 end-to-end in an isolated evaluation workspace', async () => {
  const db = await workspace();

  // ---- 1. import -------------------------------------------------------
  const batch = await call(db, 'POST', '/evaluation/batches', {
    client_batch_id: 'rsi-v1-e2e', experiment_id: 'exp_rsi_v1', name: 'RSI v1 replay',
    origin: 'experimental', split_strategy: 'explicit', holdout_locked: true, blind: true,
  });
  assert.equal(batch.status, 201);
  const batchId = batch.data.batch_id;

  const individual = [];
  const individualRevisions = {};
  for (const [id, group] of [['ind/1', 'g_ind_1'], ['ind/2', 'g_ind_2'], ['ind/3', 'g_ind_3']]) {
    const rev = await outputRevision(db, id);
    individualRevisions[id] = rev;
    const item = await call(db, 'POST', `/evaluation/batches/${batchId}/items`, {
      client_item_id: id, output_revision_id: rev.id, group_id: group,
      variant_id: id.endsWith('1') ? 'candidate' : 'baseline',
    }, { token: INGEST });
    assert.equal(item.status, 201, JSON.stringify(item.data));
    individual.push(item.data.item_id);
  }

  const pairA = await outputRevision(db, 'pair/candidate');
  const pairB = await outputRevision(db, 'pair/baseline');
  const itemA = await call(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'pair/a', output_revision_id: pairA.id, group_id: 'g_pair', variant_id: 'candidate',
  }, { token: INGEST });
  const itemB = await call(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'pair/b', output_revision_id: pairB.id, group_id: 'g_pair', variant_id: 'baseline',
  }, { token: INGEST });
  const pair = await call(db, 'POST', `/evaluation/batches/${batchId}/pairs`, {
    client_pair_id: 'pair/1', item_a_id: itemA.data.item_id, item_b_id: itemB.data.item_id, group_id: 'g_pair',
  }, { token: INGEST });
  assert.equal(pair.status, 201);
  const pairId = pair.data.pair_id;

  const holdRev = await outputRevision(db, 'hold/1');
  const holdItem = await call(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'hold/1', output_revision_id: holdRev.id, group_id: 'g_hold', variant_id: 'candidate',
  }, { token: INGEST });
  assert.equal(holdItem.status, 201);

  const fixture = await call(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'fixture/1', output_text: 'A fabricated output that must never become evidence',
    group_id: 'g_fixture', variant_id: 'candidate',
    dataset_classification: { origin: 'synthetic-fixture' },
  }, { token: INGEST });
  assert.equal(fixture.status, 201);

  // ---- 2. resume without duplicates -----------------------------------
  const manifest = await call(db, 'GET', `/evaluation/batches/${batchId}/resume`);
  assert.equal(manifest.status, 200);
  assert.equal(manifest.data.counts.items, 7);
  assert.equal(manifest.data.counts.pairs, 1);
  const replay = await call(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'ind/1', output_revision_id: individualRevisions['ind/1'].id, group_id: 'g_ind_1',
  }, { token: INGEST });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.duplicate, true);
  assert.equal(db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.evaluation_item' AND json_extract(data_json, '$.batch_id') = ?",
  ).get(batchId).n, 7);

  // ---- 3. splits + blind presentation ---------------------------------
  const applied = await call(db, 'POST', `/evaluation/batches/${batchId}/splits`, {
    strategy: 'explicit',
    assignments: {
      g_ind_1: 'train', g_ind_2: 'train', g_ind_3: 'train',
      g_pair: 'train', g_hold: 'holdout', g_fixture: 'train',
    },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));

  const pending = await call(db, 'GET', `/evaluation/pending?batch_id=${batchId}&limit=50`);
  assert.equal(pending.status, 200);
  assert.equal(pending.data.items.length + pending.data.pairs.length, 5,
    'four individual train targets plus one pair; pair members are graded as a pair, holdout is hidden');
  assert.ok(!JSON.stringify(pending.data).includes(holdItem.data.item_id), 'held-out example is never presented');
  const blind = JSON.stringify(pending.data);
  for (const forbidden of ['variant_id', 'execution_id', 'item_a_id', 'item_b_id', 'order_seed',
    'wfexec', 'model",', 'baseline', 'candidate']) {
    assert.equal(blind.includes(`"${forbidden}`), false, `blind queue leaks ${forbidden}`);
  }

  // ---- 4. grade individuals and the pair ------------------------------
  const labels = await Promise.all([
    call(db, 'POST', `/evaluation/items/${individual[0]}/labels`, {
      label: 'useful', tags: ['fb.usefulness.useful'], comment: 'Actionable and specific.',
    }),
    call(db, 'POST', `/evaluation/items/${individual[1]}/labels`, { label: 'not_useful' }),
    call(db, 'POST', `/evaluation/items/${individual[2]}/labels`, { label: 'skipped' }),
    // The fixture is gradeable too. Grading it must not turn it into evidence.
    call(db, 'POST', `/evaluation/items/${fixture.data.item_id}/labels`, { label: 'not_useful' }),
  ]);
  assert.deepEqual(labels.map((entry) => entry.status), [201, 201, 201, 201]);
  const pendingPair = pending.data.pairs[0];
  const position = 'prefer_left';
  const pairLabel = await call(db, 'POST', `/evaluation/pairs/${pairId}/labels`, {
    label: position, comment: 'Left is more concrete.',
  });
  assert.equal(pairLabel.status, 201);
  assert.equal(pairLabel.data.label.resolved_item_id,
    position === 'prefer_left' ? pendingPair.left.item_id : pendingPair.right.item_id);

  // ---- 5. reload stability --------------------------------------------
  const reloadA = await call(db, 'GET', `/evaluation/pending?batch_id=${batchId}&limit=50`);
  const reloadB = await call(db, 'GET', `/evaluation/pending?batch_id=${batchId}&limit=50`);
  assert.equal(JSON.stringify(reloadA.data), JSON.stringify(reloadB.data));
  assert.equal(reloadA.data.items.length + reloadA.data.pairs.length, 0, 'every train target has been graded');

  const completed = await call(db, 'GET', `/evaluation/completed?batch_id=${batchId}`);
  assert.equal(completed.status, 200);
  assert.equal(completed.data.completed.length, 5);
  assert.equal(JSON.stringify(completed.data).includes('variant_id'), false);

  // ---- 6. export -------------------------------------------------------
  const human = await call(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=train&format=jsonl`, undefined, { raw: true });
  assert.equal(human.status, 200);
  const records = human.data.trim().split('\n').map((line) => JSON.parse(line));
  const ids = records.map((record) => record.item_id);
  assert.ok(ids.includes(individual[0]));
  assert.ok(ids.includes(individual[1]));
  assert.ok(ids.includes(individual[2]));
  assert.ok(!ids.includes(fixture.data.item_id), 'synthetic fixture is excluded from human-preference export');
  assert.ok(records.some((record) => record.target_kind === 'pair'), 'the paired judgment is exported');
  const skipped = records.find((record) => record.item_id === individual[2]);
  const negative = records.find((record) => record.item_id === individual[1]);
  assert.equal(skipped.label.skipped, true);
  assert.equal(skipped.label.label, 'skipped');
  assert.equal(negative.label.label, 'not_useful');
  assert.notEqual(skipped.label.label, negative.label.label);
  for (const record of records) {
    assert.equal(record.schema, 'orbit.evaluation_export/v1');
    assert.ok(Array.isArray(record.unknowns), 'every record names what is unknown');
    assert.equal(record.dataset_classification.eligibility === 'eligible', true);
  }

  // A model judge and a behavioral observation are different record kinds. Neither
  // may masquerade as an explicit human label, and both stay out of the default export.
  await createObject(db, evalUser, {
    kind: 'orbit.evaluation_label', title: 'Model judge · useful',
    data: {
      target_kind: 'item', target_id: individual[0], batch_id: batchId,
      label: 'useful', skipped: false, tags: [], comment: '',
      labeled_by: 'model:judge-1', labeled_at: '2026-12-05T20:00:00.000Z',
      label_kind: 'model-judge', group_id: 'g_ind_1', evaluation: true,
    },
  });
  const behavior = await recordBehavioralEvent(db, evalUser, {
    signal: 'marked_read', objectId: individualRevisions['ind/1'].object_id, source: 'e2e',
  });
  assert.equal(behavior.error, undefined);

  // The human-preference export still carries only explicit human judgments.
  const humanAfter = await call(db, 'GET',
    `/evaluation/export?batch_id=${batchId}&split=train&format=jsonl`, undefined, { raw: true });
  const humanAfterRecords = humanAfter.data.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(humanAfterRecords.every((record) => record.record_kind === 'explicit-human-evaluation'), true,
    'a model judge is never exported as a human label');
  assert.equal(JSON.stringify(humanAfterRecords).includes('behavioral-observation'), false);

  const diagnostic = await call(db, 'GET',
    `/evaluation/export?batch_id=${batchId}&split=train&dataset=diagnostic&format=jsonl`, undefined, { raw: true });
  assert.ok(diagnostic.data.includes(fixture.data.item_id), 'diagnostic export keeps the fixture');
  const diagnosticRecords = diagnostic.data.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(diagnosticRecords.some((record) => record.record_kind === 'model-judge'),
    'a diagnostic export names a model judge as such');
  const fixtureRecord = diagnosticRecords.find((record) => record.item_id === fixture.data.item_id);
  assert.ok(fixtureRecord, 'the synthetic fixture is available in a diagnostic export');
  assert.equal(fixtureRecord.dataset_classification.origin, 'synthetic-fixture',
    'a synthetic record is labeled by origin, not passed off as human evidence');

  const withBehavior = await call(db, 'GET',
    `/evaluation/export?batch_id=${batchId}&split=train&include_behavioral=1&format=jsonl`, undefined, { raw: true });
  const behaviorRecords = withBehavior.data.trim().split('\n').map((line) => JSON.parse(line));
  const observed = behaviorRecords.find((record) => record.record_kind === 'behavioral-observation');
  assert.ok(observed, 'behavioral observations are exported as their own record kind');
  assert.equal(observed.label, null, 'an observation is never a label');
  assert.equal(observed.observation.signal, 'marked_read');
  assert.equal(observed.observation.meaning === undefined, true);

  // ---- 7. held-out protection -----------------------------------------
  const holdoutRefused = await call(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=holdout`);
  assert.equal(holdoutRefused.status, 400);
  const holdout = await call(db, 'GET',
    `/evaluation/export?batch_id=${batchId}&split=holdout&justification=${encodeURIComponent('Pre-registered check')}`);
  assert.equal(holdout.status, 200);
  const move = await call(db, 'POST', `/evaluation/batches/${batchId}/splits`, {
    strategy: 'explicit',
    assignments: { g_ind_1: 'train', g_ind_2: 'train', g_ind_3: 'train', g_pair: 'train', g_hold: 'train', g_fixture: 'train' },
  });
  assert.equal(move.status, 400);
  assert.equal(move.data.error, 'holdout_immutable');

  // ---- 8. ordinary surfaces stay clean --------------------------------
  const inbox = await call(db, 'GET', '/inbox');
  assert.equal(inbox.status, 200);
  assert.equal(JSON.stringify(inbox.data).includes(batchId), false);
  const work = await call(db, 'GET', '/work');
  assert.equal(JSON.stringify(work.data).includes(batchId), false);

  // ---- 9. workspace isolation -----------------------------------------
  const liveStatus = await call(db, 'GET', '/evaluation/status', undefined, { principal: liveUser });
  assert.equal(liveStatus.data.enabled, false, 'the live workspace is not enabled by the test workspace');
  const crossBatch = await call(db, 'GET', `/evaluation/batches/${batchId}`, undefined, { principal: liveUser });
  assert.equal(crossBatch.status, 404);
  const crossObject = await call(db, 'GET', `/objects/${individual[0]}`, undefined, { principal: liveUser });
  assert.equal(crossObject.status, 404);
  const crossExport = await call(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=train`, undefined, { principal: liveUser });
  assert.equal(crossExport.status, 404);
});
