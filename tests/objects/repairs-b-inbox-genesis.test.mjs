// Repairs B — O2: the Inbox item's own words travel into the Work session's
// genesis message (not only the model-facing source snapshot).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createInboxItem } from '../../worker/objects/service.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { getWork } from '../../worker/objects/work.ts';

const principal = userPrincipal();

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

test('O2: Inbox→Explore genesis carries the item title, summary and body', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, principal, {
    type: 'observation', title: 'A 41% drop in meeting hours and what it might mean',
    body: 'Meeting hours fell 41% over the quarter; the interesting question is which recurring meeting disappeared first.',
    summary: 'Worth a short piece on what disappeared.',
    details: { why: 'The number keeps coming up.' },
  });
  assert.ok(made.item, JSON.stringify(made));
  const res = await recordInboxOutcome(db, principal, made.item.id, { outcome: 'work', mode: 'explore' });
  assert.equal(res.ok, true, JSON.stringify(res));
  const state = await getWork(db, principal, res.workId);
  assert.equal(state.work.mode, 'explore');
  assert.equal(state.work.authorization.kind, 'inbox_outcome');
  const genesis = (state.messages || []).find((m) => m.kind === 'genesis');
  assert.ok(genesis, 'a genesis message exists');
  assert.match(genesis.text, /A 41% drop in meeting hours/);
  assert.match(genesis.text, /Worth a short piece on what disappeared/);
  assert.match(genesis.text, /Meeting hours fell 41% over the quarter/);
  // The full context snapshot still travels too (it carries the recommendation).
  assert.match(state.work.genesis.snapshot, /## Why it matters/);
});

test('O2: an explicit instruction stays the human message; the genesis note is not doubled', async () => {
  const db = await fresh();
  const made = await createInboxItem(db, principal, {
    type: 'decision', title: 'Archive the three duplicate drafts',
    body: 'The import created three copies.', summary: 'Small and reversible.',
    choices: ['Archive them', 'Leave them'],
    details: { next_steps: ['Archive the two older copies'] },
  });
  assert.ok(made.item, JSON.stringify(made));
  const res = await recordInboxOutcome(db, principal, made.item.id, {
    outcome: 'work', mode: 'guided', instruction: 'Keep the newest copy only.',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const state = await getWork(db, principal, res.workId);
  const genesis = (state.messages || []).find((m) => m.kind === 'genesis');
  assert.equal(genesis.text, 'Keep the newest copy only.');
  assert.match(state.work.genesis.snapshot, /The import created three copies/);
});
