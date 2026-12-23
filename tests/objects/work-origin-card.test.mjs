// K07 — Inbox→Work handoff: structured genesis.origin, deep link, legacy
// fallback data, honest close result and completion disposition.
//
// The human-facing OriginCard renders from `genesis.origin` (DESIGN D1 §1.1).
// The model-facing `genesis.snapshot` and `genesis.start_text` stay intact so
// the agent transcript and prompt are unchanged; this suite pins that split.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createInboxItem, getInboxItem, claimAction, createObject,
} from '../../worker/objects/service.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { getWork, applyAgentResult, closeWork, moveInboxToWork } from '../../worker/objects/work.ts';
import { traceInboxWorkCompletion } from '../../worker/objects/inbox-routing.ts';

const principal = userPrincipal();

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

const ORIGIN = 'https://orbit.example.test';

function batchItems(n = 9) {
  return Array.from({ length: n }, (_, i) => {
    const id = `B1-${String(i + 1).padStart(2, '0')}`;
    return {
      id,
      title: `Item ${i + 1} — internal fix`,
      summary: `Detail for item ${i + 1}`,
      ...(i === 1 ? { requires: ['B1-01'] } : {}),
    };
  });
}

async function batchItem(db, over = {}) {
  // Refs must resolve to real objects in this workspace.
  await createObject(db, principal, { kind: 'orbit.artifact', externalId: 'art_start_here', title: 'Batch 1 - Internal Plumbing', data: {} });
  await createObject(db, principal, { kind: 'orbit.artifact', externalId: 'art_batch_packet', title: 'Batch 1 packet', data: {} });
  const made = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Batch 1 — internal plumbing: approve 9 low-risk fixes?',
    body: '**Approve 9 low-risk internal fixes** — measurement settings, email plumbing, internal links and copy.',
    summary: 'Approve 9 low-risk internal fixes — measurement settings, email plumbing.',
    choices: ['Approve all', 'Something else'],
    instruction: 'Reply "approve all" or name the numbers to skip.',
    details: {
      kind: 'approval-batch',
      goal: 'Approve 9 low-risk internal fixes — none applied yet.',
      expected: 'Approve all, skip numbers, or hold an item.',
      why: 'Internal only; nothing external.',
      next_steps: ['Apply the approved fixes', 'Verify the site'],
      items: batchItems(9),
      optional_items: ['B1-08'],
    },
    refs: [
      { kind: 'artifact', id: 'art_start_here', label: 'Batch 1 - Internal Plumbing.md', primary: true },
      { kind: 'artifact', id: 'art_batch_packet', label: 'Batch 1 packet' },
    ],
    outcome: 'work',
    ...over,
  });
  assert.ok(made.item, JSON.stringify(made));
  return made.item;
}

test('moveInboxToWork stores a structured origin card and keeps the agent prompt untouched', async () => {
  const db = await fresh();
  const item = await batchItem(db);
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', baseUrl: ORIGIN });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const state = await getWork(db, principal, moved.workId);
  const g = state.work.genesis;
  const o = g.origin;
  assert.ok(o && typeof o === 'object', 'genesis.origin is stored');
  assert.equal(o.inbox_ref, item.orbit_id);
  assert.equal(o.inbox_url, `${ORIGIN}/inbox?item=${encodeURIComponent(item.orbit_id)}`);
  assert.equal(g.url, o.inbox_url, 'genesis.url is now the deep link, not the Inbox root');
  assert.equal(o.title, item.title);
  assert.equal(o.explanation, 'Approve 9 low-risk internal fixes — none applied yet.');
  assert.equal(o.expected, 'Approve all, skip numbers, or hold an item.');
  assert.equal(o.kind, 'approval-batch');
  assert.equal(o.mode, 'guided');
  assert.equal(o.state, 'pending');
  assert.equal(o.unsaved_changes, false);
  assert.equal(o.items.length, 9);
  assert.equal(o.items[0].id, 'B1-01');
  assert.equal(o.items[0].label, 'Item 1 — internal fix');
  assert.equal(o.items[1].detail, 'Detail for item 2');
  assert.deepEqual(o.items[1].requires, ['B1-01']);
  assert.equal(o.items_count, 9);
  assert.equal(o.refs.length, 2);
  assert.equal(o.refs[0].primary, true);
  assert.equal(o.refs[0].kind, 'artifact');
  assert.equal(o.refs[0].state, 'ok');
  assert.equal(o.refs[0].title, 'Batch 1 - Internal Plumbing');
  assert.ok(!('primary' in o.refs[1]), 'only the primary ref carries the flag');
  assert.equal(o.summary, item.summary, 'authored summary is carried');
  assert.match(o.body, /Approve 9 low-risk internal fixes/);
  assert.equal(o.details.kind, 'approval-batch');
  assert.ok(JSON.stringify(o.details).length <= 4000, 'details are trimmed for disclosure');

  // The model-facing documents are untouched in shape and gain the structured block.
  const firstMsg = state.messages.find((m) => m.kind === 'genesis');
  assert.ok(firstMsg.text.startsWith(`Started from: [${item.orbit_id}] ${item.title}`), 'genesis message keeps its legacy prefix');
  assert.match(g.snapshot, /## Action items \(structured\)/);
  assert.match(g.snapshot, /- 1\. B1-01 — Item 1 — internal fix/);
  assert.match(g.snapshot, /- 2\. B1-02 — Item 2 — internal fix \[requires: B1-01\]/);
  assert.match(g.snapshot, /Item kind: approval-batch/);
  // Session-level scope for a later plan seed.
  const row = db.raw.prepare('SELECT data_json FROM obj_objects WHERE external_id = ?').get(moved.workId);
  const data = JSON.parse(row.data_json);
  assert.equal(data.source_kind, 'approval-batch');
  assert.equal(data.source_items.length, 9);
});

test('a legacy numeric item count carries a count with no structured rows', async () => {
  const db = await fresh();
  const item = await batchItem(db, {
    details: { kind: 'approval-batch', goal: 'Legacy batch goal.', items: 9, optional_items: ['B1-08'] },
  });
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', baseUrl: ORIGIN });
  const state = await getWork(db, principal, moved.workId);
  const o = state.work.genesis.origin;
  assert.deepEqual(o.items, []);
  assert.equal(o.items_count, 9);
  assert.equal(o.kind, 'approval-batch');
  assert.ok(!/## Action items \(structured\)/.test(state.work.genesis.snapshot), 'no structured list for numeric legacy');
  assert.match(state.work.genesis.snapshot, /The source lists 9 items in a linked file\./);
});

test('a derived summary is not passed off as authored', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Archive duplicates',
    body: 'The import created three copies. Archive the duplicates and verify the list.',
    choices: ['Archive them'],
    outcome: 'work',
  });
  const moved = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'work', baseUrl: ORIGIN });
  const state = await getWork(db, principal, moved.workId);
  const o = state.work.genesis.origin;
  assert.equal(made.item.summary_derived, true, 'fixture sanity: no authored summary');
  assert.equal(o.summary, '');
  assert.ok(o.explanation.length > 0, 'explanation falls back to the item text');
  assert.ok(o.explanation.length <= 280);
  assert.equal(o.expected, 'Archive them', 'expected falls back to the first choice label');
});

test('a session created without origin keeps its genesis shape (legacy fallback data)', async () => {
  const db = await fresh();
  const moved = await recordInboxOutcome(db, principal, (await batchItem(db)).id, { outcome: 'work' });
  const state = await getWork(db, principal, moved.workId);
  // Origin exists for new sessions; when no origin was available the link is empty.
  assert.equal(state.work.genesis.origin.inbox_url, '');
  assert.equal(state.work.genesis.url, '');
  // Legacy sessions simply lack the field; the UI branch keys on its absence.
  const legacy = await moveInboxToWork(db, principal, 'missing-id', {});
  assert.equal(legacy.error, 'not_found');
});

test('closeWork without a result records that plainly instead of claiming the work is done', async () => {
  const db = await fresh();
  const item = await batchItem(db, { details: { goal: 'Simple goal.' } });
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', baseUrl: ORIGIN });
  const closed = await closeWork(db, principal, moved.workId);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const state = await getWork(db, principal, moved.workId);
  assert.equal(state.work.result.summary, 'Closed before a result was recorded.');
  assert.equal(state.work.result.unclosed, true);
  assert.equal(/the work is done/i.test(JSON.stringify(state.work.result)), false);
});

test('closeWork keeps a real result when one exists', async () => {
  const db = await fresh();
  const item = await batchItem(db, { details: { goal: 'Simple goal.' } });
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', baseUrl: ORIGIN });
  const state = await getWork(db, principal, moved.workId);
  const claim = await claimAction(db, principal, state.activeAction.id, 'test-bridge');
  await applyAgentResult(db, principal, moved.workId, {
    actionId: state.activeAction.id, token: claim.token,
    reply: 'Done.', result: { summary: 'Applied 9 fixes.' }, state: 'completed',
  });
  const after = await getWork(db, principal, moved.workId);
  assert.equal(after.work.result.summary, 'Applied 9 fixes.');
  assert.ok(!after.work.result.unclosed);
});

test('completion appends the terminal truth to the Inbox disposition', async () => {
  const db = await fresh();
  const item = await batchItem(db, { details: { goal: 'Simple goal.' } });
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', baseUrl: ORIGIN });
  const state = await getWork(db, principal, moved.workId);
  const claim = await claimAction(db, principal, state.activeAction.id, 'test-bridge');
  const done = await applyAgentResult(db, principal, moved.workId, {
    actionId: state.activeAction.id, token: claim.token,
    reply: 'Applied.', result: { summary: 'Applied 9 fixes.' }, state: 'completed',
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  const after = await getInboxItem(db, principal, item.id);
  assert.match(after.disposition, /^Moved to Work .+ \(completed\)$/);
  // A second trace is idempotent: the suffix is never doubled.
  const row = db.raw.prepare('SELECT data_json FROM obj_objects WHERE external_id = ?').get(moved.workId);
  const session = { data: JSON.parse(row.data_json) };
  assert.equal(await traceInboxWorkCompletion(db, principal, session, 'completed'), null,
    'no open execution row remains after completion');
  const again = await getInboxItem(db, principal, item.id);
  assert.equal(again.disposition, after.disposition);
});

test('a completed session with no recorded result says (no result)', async () => {
  const db = await fresh();
  const item = await batchItem(db, { details: { goal: 'Simple goal.' } });
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work', baseUrl: ORIGIN });
  const row = db.raw.prepare('SELECT data_json FROM obj_objects WHERE external_id = ?').get(moved.workId);
  const data = JSON.parse(row.data_json);
  // Session closed before any result was recorded (unclosed marker set by closeWork).
  await traceInboxWorkCompletion(db, principal, { externalId: moved.workId, data }, 'completed');
  const after = await getInboxItem(db, principal, item.id);
  assert.match(after.disposition, /^Moved to Work .+ \(no result\)$/);
});
