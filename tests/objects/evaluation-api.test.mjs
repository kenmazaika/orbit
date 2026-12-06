// EV-1 HTTP boundary: workspace gate, authorization, blind grading, reload
// stability, completed reads, resume and export. These tests drive the real
// `handleObjectsApi` router against the node:sqlite D1 shim, so a route that is
// missing, ungated, or leaky fails here rather than in the browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createObject, createRevision } from '../../worker/objects/service.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { setEvaluationEnabled } from '../../worker/objects/evaluation.ts';

const user = userPrincipal();
const other = userPrincipal('ws_other');
const BRIDGE = 'bridge-token';
const INGEST = 'ingest-token';
const HASH = `sha256:${'c'.repeat(64)}`;

function env(db) {
  return { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE };
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function addIngestToken(db, workspaceId = 'ws_ken', scopes = 'evaluation:ingest', token = INGEST) {
  db.raw.prepare(
    `INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(`tok_${tokenHash(token).slice(0, 8)}`, workspaceId, 'Importer', tokenHash(token), scopes, new Date().toISOString());
}

async function api(db, method, path, body, { token = null, principal = user, raw = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), {
    authed: true, principal,
  });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: raw ? await response.text() : await response.json() };
}

async function revision(db, externalId, text = `# ${externalId}`) {
  const object = await createObject(db, user, { kind: 'orbit.artifact', title: externalId, externalId });
  const created = await createRevision(db, user, object.id, { content: text, source: 'seed' });
  return created.revision;
}

function provenance(origin = 'experimental') {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: 'wfdef_rsi-strategist',
    installation_id: `wfinst_${'d'.repeat(32)}`,
    execution_id: 'wfexec_abcdef01',
    skill_version: '1.0.0',
    skill_content_hash: HASH,
    runtime: { kind: 'openclaw', adapter_version: null, model: 'deepseek/deepseek-v4-flash', provider: 'deepseek' },
    generated_at: '2026-12-05T18:22:04.118Z',
    source_refs: [],
    dataset_classification: { origin, label_kind: 'unknown' },
  };
}

async function revisionWithOrigin(db, externalId, origin = 'experimental') {
  const object = await createObject(db, user, { kind: 'orbit.artifact', title: externalId, externalId });
  const created = await createRevision(db, user, object.id, {
    content: `# ${externalId}`, source: 'workflow', provenance: provenance(origin), requireProvenance: true,
  });
  return created.revision;
}

async function workspaceWithEval(opts = {}) {
  const db = makeDb();
  await ensureWorkspace(db);
  await ensureWorkspace(db, { id: 'ws_other', slug: 'other', name: 'Other' });
  await setEvaluationEnabled(db, 'ws_ken', true);
  addIngestToken(db, 'ws_ken');
  if (opts.enableOther) {
    await setEvaluationEnabled(db, 'ws_other', true);
    addIngestToken(db, 'ws_other', 'evaluation:ingest', 'other-ingest');
  }
  return db;
}

async function batch(db, clientBatchId = 'rsi-v1', extra = {}) {
  const created = await api(db, 'POST', '/evaluation/batches', {
    client_batch_id: clientBatchId, experiment_id: 'exp_rsi_v1', name: 'RSI v1', origin: 'experimental',
    split_strategy: 'explicit', holdout_locked: true, blind: true, ...extra,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.batch_id;
}

async function submitItem(db, batchId, clientItemId, fields) {
  const result = await api(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: clientItemId, ...fields,
  }, { token: INGEST });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.item_id;
}

test('the evaluation surface is dark until a human enables the workspace gate', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  addIngestToken(db);

  const before = await api(db, 'GET', '/evaluation/status');
  assert.equal(before.status, 200);
  assert.equal(before.data.enabled, false);
  assert.deepEqual(before.data.counts, { pending: 0, completed: 0, total: 0 });

  const dark = await api(db, 'POST', '/evaluation/batches', { client_batch_id: 'x' });
  assert.equal(dark.status, 404);
  assert.equal(dark.data.error, 'evaluation_disabled');
  const darkPending = await api(db, 'GET', '/evaluation/pending?batch_id=anything');
  assert.equal(darkPending.status, 404);

  // Only a human can flip the gate, and never for someone else's workspace.
  const agentDenied = await api(db, 'PUT', '/evaluation/enabled', { enabled: true }, { token: BRIDGE });
  assert.equal(agentDenied.status, 403);
  const crossWorkspace = await api(db, 'PUT', '/evaluation/enabled', { enabled: true, workspaceId: 'ws_other' });
  assert.equal(crossWorkspace.status, 403);
  assert.equal(crossWorkspace.data.error, 'workspace_mismatch');

  const on = await api(db, 'PUT', '/evaluation/enabled', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.data.enabled, true);
  const after = await api(db, 'GET', '/evaluation/status');
  assert.equal(after.data.enabled, true);
});

test('ingestion is idempotent by client id and an ordinary agent credential cannot read or grade', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db);
  const rev = await revision(db, 'candidate-a');

  const first = await api(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'item/001', output_revision_id: rev.id, group_id: 'grp_1', variant_id: 'candidate',
  }, { token: INGEST });
  assert.equal(first.status, 201);
  const again = await api(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'item/001', output_revision_id: rev.id, group_id: 'grp_1', variant_id: 'candidate',
  }, { token: INGEST });
  assert.equal(again.status, 200);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.item_id, first.data.item_id);
  assert.equal(db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.evaluation_item'",
  ).get().n, 1);

  // An ordinary bridge credential has no evaluation scope at all.
  const bridgeIngest = await api(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'item/002', output_revision_id: rev.id, group_id: 'grp_2',
  }, { token: BRIDGE });
  assert.equal(bridgeIngest.status, 403);
  assert.equal(bridgeIngest.data.error, 'forbidden');

  // It cannot grade, list a queue, read a label through the generic surface, or export.
  const label = await api(db, 'POST', `/evaluation/items/${first.data.item_id}/labels`,
    { label: 'useful' }, { token: BRIDGE });
  assert.equal(label.status, 403);
  assert.equal(label.data.error, 'human_only');
  const pending = await api(db, 'GET', `/evaluation/pending?batch_id=${batchId}`, undefined, { token: BRIDGE });
  assert.equal(pending.status, 403);
  const exportAsAgent = await api(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=train`, undefined, { token: BRIDGE });
  assert.equal(exportAsAgent.status, 403);

  const leakViaList = await api(db, 'GET', '/objects?kind=orbit.evaluation_item', undefined, { token: BRIDGE });
  assert.equal(leakViaList.status, 403);
  assert.equal(leakViaList.data.error, 'human_only');
  const leakViaOne = await api(db, 'GET', `/objects/${first.data.item_id}`, undefined, { token: BRIDGE });
  assert.equal(leakViaOne.status, 403);
  const untyped = await api(db, 'GET', '/objects?limit=100', undefined, { token: BRIDGE });
  assert.equal(untyped.status, 200);
  assert.equal(untyped.data.objects.some((object) => object.kind.startsWith('orbit.evaluation_')), false);
});

test('a text fixture must declare a synthetic origin and a paired reload keeps its blind order', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'pair-batch');

  const invented = await api(db, 'POST', `/evaluation/batches/${batchId}/items`, {
    client_item_id: 'invented', output_text: 'not from anything', group_id: 'grp_pair',
  }, { token: INGEST });
  assert.equal(invented.status, 400);
  assert.equal(invented.data.error, 'fixture_origin_required');

  const a = await submitItem(db, batchId, 'pair/a', {
    output_text: 'Candidate A output', group_id: 'grp_pair', variant_id: 'candidate',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  const b = await submitItem(db, batchId, 'pair/b', {
    output_text: 'Baseline B output', group_id: 'grp_pair', variant_id: 'baseline',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  const pair = await api(db, 'POST', `/evaluation/batches/${batchId}/pairs`, {
    client_pair_id: 'pair-1', item_a_id: a, item_b_id: b, group_id: 'grp_pair',
  }, { token: INGEST });
  assert.equal(pair.status, 201);
  const pairId = pair.data.pair_id;
  const duplicated = await api(db, 'POST', `/evaluation/batches/${batchId}/pairs`, {
    client_pair_id: 'pair-1', item_a_id: a, item_b_id: b, group_id: 'grp_pair',
  }, { token: INGEST });
  assert.equal(duplicated.data.pair.left_item_id, pair.data.pair.left_item_id);

  const first = await api(db, 'GET', `/evaluation/pending?batch_id=${batchId}`);
  const second = await api(db, 'GET', `/evaluation/pending?batch_id=${batchId}`);
  assert.equal(first.status, 200);
  assert.equal(first.data.pairs.length, 1);
  const one = first.data.pairs[0];
  const two = second.data.pairs[0];
  assert.equal(one.pair_id, two.pair_id);
  assert.equal(one.left.item_id, two.left.item_id, 'reload must not rerandomize order');
  assert.equal(one.right.item_id, two.right.item_id);
  assert.equal(one.order_token, two.order_token);

  // The blind projection carries no identity at all.
  const serialized = JSON.stringify(one);
  for (const forbidden of ['variant_id', 'execution_id', 'item_a_id', 'item_b_id',
    'order_seed', 'model', 'provenance', 'baseline', 'candidate']) {
    assert.equal(serialized.includes(`"${forbidden}"`), false, `blind projection leaks ${forbidden}`);
  }
});

test('individual labels persist, skip stays distinct from negative, and completed never reveals identity', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'individual-batch');
  const useful = await submitItem(db, batchId, 'i/useful', {
    output_text: 'A useful output', group_id: 'g1', variant_id: 'candidate',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  const skipped = await submitItem(db, batchId, 'i/skip', {
    output_text: 'An output I will skip', group_id: 'g2', variant_id: 'candidate',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  const negative = await submitItem(db, batchId, 'i/negative', {
    output_text: 'An output I dislike', group_id: 'g3', variant_id: 'baseline',
    dataset_classification: { origin: 'synthetic-fixture' },
  });

  const graded = await api(db, 'POST', `/evaluation/items/${useful}/labels`, {
    label: 'useful', tags: ['fb.usefulness.useful'], comment: 'Directly actionable.',
  });
  assert.equal(graded.status, 201);
  assert.equal(graded.data.label.label, 'useful');
  const dup = await api(db, 'POST', `/evaluation/items/${useful}/labels`, {
    label: 'useful', idempotency_key: 'same',
  });
  assert.equal(dup.status, 409, 'a second judgment on the same item is refused');
  assert.equal(dup.data.error, 'already_labeled');

  const skipLabel = await api(db, 'POST', `/evaluation/items/${skipped}/labels`, { label: 'skip' });
  assert.equal(skipLabel.status, 201);
  assert.equal(skipLabel.data.label.label, 'skipped');
  assert.equal(skipLabel.data.label.skipped, true);
  const negativeLabel = await api(db, 'POST', `/evaluation/items/${negative}/labels`, { label: 'not_useful' });
  assert.equal(negativeLabel.data.label.label, 'not_useful');
  assert.notEqual(skipLabel.data.label.label, negativeLabel.data.label.label);

  // Unknown tags are refused, never silently dropped.
  const badTag = await api(db, 'POST', `/evaluation/items/${negative}/labels`, { label: 'usable' });
  assert.equal(badTag.status, 400);
  assert.equal(badTag.data.error, 'invalid_label');

  const completed = await api(db, 'GET', `/evaluation/completed?batch_id=${batchId}`);
  assert.equal(completed.status, 200);
  assert.equal(completed.data.completed.length, 3);
  const completedSerialized = JSON.stringify(completed.data.completed);
  for (const forbidden of ['variant_id', 'execution_id', 'model', 'candidate', 'baseline']) {
    assert.equal(completedSerialized.includes(`"${forbidden}"`), false, `completed leaks ${forbidden}`);
  }

  const summary = await api(db, 'GET', '/evaluation/status');
  assert.deepEqual(summary.data.counts, { pending: 0, completed: 3, total: 3 });
});

test('the queue head is declared: the smallest unfinished set is position 1 and stays there', async () => {
  const db = await workspaceWithEval();

  const set = async (clientBatchId, count, extra = {}) => {
    const batchId = await batch(db, clientBatchId, extra);
    const items = [];
    for (let i = 0; i < count; i += 1) {
      items.push(await submitItem(db, batchId, `${clientBatchId}/${i}`, {
        output_text: `${clientBatchId} example ${i}`,
        group_id: `${clientBatchId}_g${i}`,
        dataset_classification: { origin: 'synthetic-fixture' },
      }));
    }
    return { batchId, items };
  };
  const status = async () => (await api(db, 'GET', '/evaluation/status')).data;

  // Inserted oldest first, so the previous `created_at DESC` order would have put the
  // anchor LAST and the newest import first. Three batches, not two.
  const anchor = await set('rsi-v1-anchor', 2);
  const corpus = await set('rsi-v1-corpus', 5);
  const extra = await set('second-import', 3);

  const first = await status();
  assert.deepEqual(first.batches.map((entry) => entry.batch_id),
    [anchor.batchId, extra.batchId, corpus.batchId],
    'the smallest unfinished set is position 1 regardless of import order');
  assert.deepEqual(first.batches.map((entry) => entry.start_here), [true, false, false],
    'exactly one batch is declared as the head');
  assert.equal(first.batches[0].pending, 2);
  assert.deepEqual(first.counts, { pending: 10, completed: 0, total: 10 });

  // The summary is a blind surface: counts plus a declared position only.
  const serialized = JSON.stringify(first.batches);
  for (const forbidden of ['experiment', 'variant', 'baseline', 'candidate', 'name', 'title']) {
    assert.equal(serialized.includes(forbidden), false, `the queue summary leaks ${forbidden}`);
  }

  // Grading must not re-sort the queue underfoot. After three corpus judgments its
  // remaining count (2) is below the second import's (3); a remaining-count rule
  // would promote it, the declared size rule does not move.
  for (const itemId of corpus.items.slice(0, 3)) {
    const graded = await api(db, 'POST', `/evaluation/items/${itemId}/labels`, { label: 'useful' });
    assert.equal(graded.status, 201, JSON.stringify(graded.data));
  }
  const mid = await status();
  assert.deepEqual(mid.batches.map((entry) => entry.batch_id),
    [anchor.batchId, extra.batchId, corpus.batchId],
    'the head does not chase the remaining count mid-session');
  assert.equal(mid.batches[2].pending, 2);

  // Finish the anchor: it becomes history at the back and the next unfinished set
  // takes position 1 — the completed set is not reordered into the middle.
  for (const itemId of anchor.items) {
    const graded = await api(db, 'POST', `/evaluation/items/${itemId}/labels`, { label: 'not_useful' });
    assert.equal(graded.status, 201, JSON.stringify(graded.data));
  }
  const after = await status();
  assert.deepEqual(after.batches.map((entry) => entry.batch_id),
    [extra.batchId, corpus.batchId, anchor.batchId]);
  assert.equal(after.batches[0].start_here, true);
  assert.equal(after.batches[2].batch_id, anchor.batchId, 'the finished set is last, not in the middle');
  assert.deepEqual(
    { pending: after.batches[2].pending, completed: after.batches[2].completed, total: after.batches[2].total },
    { pending: 0, completed: 2, total: 2 },
  );
});

test('an importer can pin a set at the head with an explicit presentation.priority', async () => {
  const db = await workspaceWithEval();
  const small = await batch(db, 'small-set');
  const pinned = await batch(db, 'pinned-set', { priority: 0 });

  await submitItem(db, small, 's/1', {
    output_text: 'The only example in the small set', group_id: 'gs',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  const pinnedItems = [];
  for (let i = 0; i < 4; i += 1) {
    pinnedItems.push(await submitItem(db, pinned, `p/${i}`, {
      output_text: `Pinned example ${i}`, group_id: `gp${i}`,
      dataset_classification: { origin: 'synthetic-fixture' },
    }));
  }

  // Without a declaration the one-item set would be the head (smallest first); the
  // declaration overrides size, which is the point of declaring one.
  const first = await api(db, 'GET', '/evaluation/status');
  assert.deepEqual(first.data.batches.map((entry) => entry.batch_id), [pinned, small]);
  assert.equal(first.data.batches[0].priority, 0);
  assert.equal(first.data.batches[0].start_here, true);

  // A declaration orders work; it does not keep a finished set at the head.
  for (const itemId of pinnedItems) {
    const graded = await api(db, 'POST', `/evaluation/items/${itemId}/labels`, { label: 'useful' });
    assert.equal(graded.status, 201, JSON.stringify(graded.data));
  }
  const after = await api(db, 'GET', '/evaluation/status');
  assert.deepEqual(after.data.batches.map((entry) => entry.batch_id), [small, pinned]);
  assert.equal(after.data.batches[0].start_here, true);
});

test('a paired choice is translated server-side and the export resolves it to the real variant', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'paired-batch');
  const revA = await revisionWithOrigin(db, 'pair-candidate');
  const revB = await revisionWithOrigin(db, 'pair-baseline');
  const a = await submitItem(db, batchId, 'p/a', {
    output_revision_id: revA.id, group_id: 'gp', variant_id: 'candidate',
  });
  const b = await submitItem(db, batchId, 'p/b', {
    output_revision_id: revB.id, group_id: 'gp', variant_id: 'baseline',
  });
  const pair = await api(db, 'POST', `/evaluation/batches/${batchId}/pairs`, {
    client_pair_id: 'p1', item_a_id: a, item_b_id: b, group_id: 'gp',
  }, { token: INGEST });
  const pairId = pair.data.pair_id;

  // A human may see the stored row; the grading surface uses positions only.
  const row = await api(db, 'GET', `/objects/${pairId}`);
  assert.equal(row.status, 200);
  const mapping = row.data.object.data;
  assert.ok(mapping.left_item_id === a || mapping.left_item_id === b);

  const graded = await api(db, 'POST', `/evaluation/pairs/${pairId}/labels`, {
    label: 'prefer_left', comment: 'The left one explains itself better.',
  });
  assert.equal(graded.status, 201);
  assert.equal(graded.data.label.target_kind, 'pair');
  assert.ok(['prefer_a', 'prefer_b'].includes(graded.data.label.label));
  assert.equal(graded.data.label.resolved_item_id, mapping.left_item_id,
    'prefer_left must resolve to the item actually displayed on the left');

  const applied = await api(db, 'POST', `/evaluation/batches/${batchId}/splits`, {
    strategy: 'explicit', assignments: { gp: 'train' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));

  const exported = await api(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=train&format=jsonl`, undefined, { raw: true });
  assert.equal(exported.status, 200);
  const records = exported.data.trim().split('\n').map((line) => JSON.parse(line));
  const pairRecord = records.find((record) => record.target_kind === 'pair');
  assert.ok(pairRecord, 'the paired judgment is exported as its own record');
  assert.equal(pairRecord.record_kind, 'explicit-human-evaluation');
  assert.equal(pairRecord.sides.a.variant_id, 'candidate');
  assert.equal(pairRecord.sides.b.variant_id, 'baseline');
  assert.equal(pairRecord.item_id, mapping.left_item_id);
  assert.equal(pairRecord.pair.preferred,
    mapping.left_item_id === a ? 'a' : 'b', 'the export resolves position to the canonical side');
});

test('an interrupted import resumes from stored client ids without duplicating', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'resume-batch');
  const rev = await revision(db, 'resume-output');
  for (const id of ['r/1', 'r/2', 'r/3']) {
    await submitItem(db, batchId, id, { output_revision_id: rev.id, group_id: `grp_${id}` });
  }

  const manifest = await api(db, 'GET', `/evaluation/batches/${batchId}/resume`);
  assert.equal(manifest.status, 200);
  assert.deepEqual(manifest.data.stored.item_client_ids.sort(), ['r/1', 'r/2', 'r/3']);
  assert.equal(manifest.data.counts.items, 3);

  // A restarted importer replays the same feed; the manifest tells it to skip and
  // the duplicate posts are no-ops.
  for (const id of ['r/1', 'r/2', 'r/3']) {
    const retried = await api(db, 'POST', `/evaluation/batches/${batchId}/items`, {
      client_item_id: id, output_revision_id: rev.id, group_id: `grp_${id}`,
    }, { token: INGEST });
    assert.equal(retried.status, 200);
    assert.equal(retried.data.duplicate, true);
  }
  assert.equal(db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_objects WHERE kind = 'orbit.evaluation_item' AND json_extract(data_json, '$.batch_id') = ?",
  ).get(batchId).n, 3);
});

test('pending paging is cursor-stable and never repeats or skips a target', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'cursor-batch');
  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    ids.push(await submitItem(db, batchId, `c/${i}`, {
      output_text: `Cursor output ${i}`, group_id: `g${i}`,
      dataset_classification: { origin: 'synthetic-fixture' },
    }));
  }

  const seen = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const url = `/evaluation/pending?batch_id=${batchId}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const result = await api(db, 'GET', url);
    assert.equal(result.status, 200);
    seen.push(...result.data.items.map((item) => item.item_id));
    cursor = result.data.next_cursor;
    if (!cursor) break;
  }
  assert.deepEqual([...seen].sort(), [...ids].sort(), 'every target was presented exactly once');
  const badCursor = await api(db, 'GET', `/evaluation/pending?batch_id=${batchId}&cursor=nope`);
  assert.equal(badCursor.status, 400);
  assert.equal(badCursor.data.error, 'invalid_cursor');
});

test('held-out items are absent from the queue and export needs a recorded justification', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'holdout-batch');
  const revTrain = await revisionWithOrigin(db, 'holdout-train-output');
  const revHold = await revisionWithOrigin(db, 'holdout-held-output');
  const train = await submitItem(db, batchId, 'h/train', {
    output_revision_id: revTrain.id, group_id: 'gtrain',
  });
  const hold = await submitItem(db, batchId, 'h/hold', {
    output_revision_id: revHold.id, group_id: 'ghold',
  });
  await api(db, 'POST', `/evaluation/items/${train}/labels`, { label: 'useful' });
  await api(db, 'POST', `/evaluation/items/${hold}/labels`, { label: 'useful' });

  const applied = await api(db, 'POST', `/evaluation/batches/${batchId}/splits`, {
    strategy: 'explicit', assignments: { gtrain: 'train', ghold: 'holdout' },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));

  const pending = await api(db, 'GET', `/evaluation/pending?batch_id=${batchId}`);
  assert.equal(pending.status, 200);

  const refused = await api(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=holdout`);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error, 'holdout_justification_required');
  const allowed = await api(db, 'GET',
    `/evaluation/export?batch_id=${batchId}&split=holdout&justification=${encodeURIComponent('Pre-registered final check')}`);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
  assert.deepEqual(allowed.data.records.map((record) => record.item_id), [hold]);
  assert.equal(db.raw.prepare(
    "SELECT COUNT(*) AS n FROM obj_events WHERE type = 'evaluation.export.holdout'",
  ).get().n, 1, 'the justified holdout export is audited');

  const mixed = await api(db, 'GET', `/evaluation/export?batch_id=${batchId}`);
  assert.equal(mixed.status, 400);
  assert.equal(mixed.data.error, 'split_required');
});

test('a human-preference export separates record kinds, excludes fixtures and keeps unknowns', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'synthetic-batch');
  const realRev = await revisionWithOrigin(db, 'real-export-output');
  const real = await submitItem(db, batchId, 'e/real', {
    output_revision_id: realRev.id, group_id: 'greal', variant_id: 'candidate',
  });
  const fixture = await submitItem(db, batchId, 'e/fixture', {
    output_text: 'A fabricated candidate', group_id: 'gfix', variant_id: 'baseline',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  await api(db, 'POST', `/evaluation/items/${real}/labels`, { label: 'useful', tags: ['fb.usefulness.useful'] });
  await api(db, 'POST', `/evaluation/items/${fixture}/labels`, { label: 'not_useful' });
  await api(db, 'POST', `/evaluation/batches/${batchId}/splits`, {
    strategy: 'explicit', assignments: { greal: 'train', gfix: 'train' },
  });

  const human = await api(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=train&format=jsonl`, undefined, { raw: true });
  assert.equal(human.status, 200);
  const records = human.data.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.map((record) => record.item_id), [real], 'fixtures are excluded from human-preference export');
  const record = records[0];
  assert.equal(record.schema, 'orbit.evaluation_export/v1');
  assert.equal(record.record_kind, 'explicit-human-evaluation');
  assert.equal(record.label.kind, 'explicit-human-evaluation');
  assert.equal(record.label.label, 'useful');
  assert.deepEqual(record.label.tags, ['fb.usefulness.useful']);
  assert.ok(Array.isArray(record.unknowns) && record.unknowns.length > 0, 'unknowns are explicit');
  assert.equal(record.dataset_classification.origin, 'experimental');
  assert.equal(record.dataset_classification.eligibility, 'eligible');

  const diagnostic = await api(db, 'GET',
    `/evaluation/export?batch_id=${batchId}&split=train&dataset=diagnostic&format=csv`, undefined, { raw: true });
  assert.equal(diagnostic.status, 200);
  assert.match(diagnostic.data.split('\n')[0], /^schema,record_kind,batch_id/);
  assert.ok(diagnostic.data.includes(fixture), 'diagnostic export keeps fixtures');
});

test('evaluation data never enters the ordinary inbox, work list or unread counts', async () => {
  const db = await workspaceWithEval();
  const before = await api(db, 'GET', '/inbox');
  const beforeWork = await api(db, 'GET', '/work');

  const batchId = await batch(db, 'isolation-batch');
  const item = await submitItem(db, batchId, 'iso/1', {
    output_text: 'Isolated evaluation output', group_id: 'giso',
    dataset_classification: { origin: 'synthetic-fixture' },
  });
  await api(db, 'POST', `/evaluation/items/${item}/labels`, { label: 'useful' });

  const after = await api(db, 'GET', '/inbox');
  assert.equal(after.status, 200);
  assert.equal((after.data.active || []).length, (before.data.active || []).length, 'evaluation must not inflate unread counts');
  assert.equal(JSON.stringify(after.data).includes(item), false);
  const afterWork = await api(db, 'GET', '/work');
  assert.equal(JSON.stringify(afterWork.data).includes(item), false, 'evaluation is not work');
  assert.equal(JSON.stringify(afterWork.data).includes(batchId), false);
});

test('evaluation is workspace-scoped: another workspace cannot read, grade or export it', async () => {
  const db = await workspaceWithEval();
  const batchId = await batch(db, 'scoped-batch');
  const rev = await revision(db, 'scoped-output');
  const item = await submitItem(db, batchId, 's/1', { output_revision_id: rev.id, group_id: 'gs' });
  await api(db, 'POST', `/evaluation/items/${item}/labels`, { label: 'useful' });

  const foreignBatch = await api(db, 'GET', `/evaluation/batches/${batchId}`, undefined, { principal: other });
  assert.equal(foreignBatch.status, 404);
  const foreignPending = await api(db, 'GET', `/evaluation/pending?batch_id=${batchId}`, undefined, { principal: other });
  assert.equal(foreignPending.status, 404);
  const foreignGrade = await api(db, 'POST', `/evaluation/items/${item}/labels`, { label: 'useful' }, { principal: other });
  assert.equal(foreignGrade.status, 404);
  const foreignExport = await api(db, 'GET', `/evaluation/export?batch_id=${batchId}&split=train`, undefined, { principal: other });
  assert.equal(foreignExport.status, 404);
  const foreignObject = await api(db, 'GET', `/objects/${item}`, undefined, { principal: other });
  assert.equal(foreignObject.status, 404);

  // Enabling one workspace does not enable another.
  const otherStatus = await api(db, 'GET', '/evaluation/status', undefined, { principal: other });
  assert.equal(otherStatus.status, 200);
  assert.equal(otherStatus.data.enabled, false);
});
