// K09A — pure scope helpers (worker/objects/work-scope.ts, DESIGN D3 §3.1–§3.8).
// No database: dispositions validation, canonical hash, prerequisite-aware
// result validation, and the material scope-change comparison.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  applyDispositions, canonicalScope, defaultStatusFor, includedIds, conditionalIds, mergeItemProgress,
  scopeChanged, scopeHash, scopeHashInput, validateDispositions, validateItemResults, requiresMap,
} from '../../worker/objects/work-scope.ts';

const batch1 = JSON.parse(readFileSync(new URL('./fixtures/k09-batch1-items.json', import.meta.url), 'utf8')).items;
const items = batch1.map((i) => ({ ...i, disposition: 'included', status: 'pending' }));

test('dispositions apply and recompute status per state', () => {
  const next = applyDispositions(items, { 'B1-08': 'excluded', 'B1-02': 'conditional' });
  const byId = new Map(next.map((i) => [i.id, i]));
  assert.equal(byId.get('B1-08').disposition, 'excluded');
  assert.equal(byId.get('B1-08').status, 'skipped');
  assert.equal(byId.get('B1-02').disposition, 'conditional');
  assert.equal(byId.get('B1-02').status, 'not_run');
  assert.equal(byId.get('B1-01').disposition, 'included');
  assert.equal(byId.get('B1-01').status, 'pending');
  // Going back to included re-activates a skipped item.
  const back = applyDispositions(next, { 'B1-08': 'included' });
  assert.equal(back.find((i) => i.id === 'B1-08').status, 'pending');
  assert.equal(defaultStatusFor('blocked'), 'not_run');
});

test('validateDispositions refuses unknown ids, bad values, ungated conditionals and empty scope', () => {
  const unknown = validateDispositions(items, { NOPE: 'excluded' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'invalid_disposition');
  assert.equal(unknown.id, 'NOPE');

  const bad = validateDispositions(items, { 'B1-01': 'maybe' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_disposition');

  // B1-03 has no condition and no requires: it cannot be held.
  const ungated = validateDispositions(items, { 'B1-03': 'conditional' });
  assert.equal(ungated.ok, false);
  assert.equal(ungated.error, 'conditional_requires_condition');
  assert.equal(ungated.id, 'B1-03');

  // B1-02 carries a condition, so it can be held.
  const gated = validateDispositions(items, { 'B1-02': 'conditional' });
  assert.equal(gated.ok, true);
  assert.deepEqual(gated.dispositions, { 'B1-02': 'conditional' });

  const all = Object.fromEntries(items.map((i) => [i.id, 'excluded']));
  const empty = validateDispositions(items, all);
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty_scope');

  const none = validateDispositions(items, undefined);
  assert.equal(none.ok, true);
});

test('canonical scope hash depends only on sorted [id, disposition] pairs', async () => {
  const a = [{ id: 'B', disposition: 'included' }, { id: 'A', disposition: 'excluded' }];
  const b = [{ id: 'A', disposition: 'excluded' }, { id: 'B', disposition: 'included' }];
  assert.equal(scopeHashInput(a), scopeHashInput(b));
  assert.deepEqual(canonicalScope(a), [['A', 'excluded'], ['B', 'included']]);
  const expected = createHash('sha256').update(scopeHashInput(a)).digest('hex');
  assert.equal(await scopeHash(a), expected);
  assert.equal(await scopeHash(a), await scopeHash(b));
  // A disposition change changes the hash.
  const c = [{ id: 'A', disposition: 'included' }, { id: 'B', disposition: 'included' }];
  assert.notEqual(await scopeHash(a), await scopeHash(c));
});

test('includedIds / conditionalIds / requiresMap read the structured list', () => {
  const list = [
    { id: 'a', label: 'A', disposition: 'included' },
    { id: 'b', label: 'B', disposition: 'excluded' },
    { id: 'c', label: 'C', disposition: 'conditional', requires: ['a'] },
    { id: 'd', label: 'D' },
  ];
  assert.deepEqual(includedIds(list).sort(), ['a', 'd']);
  assert.deepEqual(conditionalIds(list), ['c']);
  assert.deepEqual(requiresMap(list), { c: ['a'] });
});

test('mergeItemProgress is forward-only: done is sticky and dispositions stay approved', () => {
  const accepted = [
    { id: 'a', label: 'A', disposition: 'included', status: 'pending' },
    { id: 'b', label: 'B', disposition: 'excluded', status: 'skipped' },
    { id: 'c', label: 'C', disposition: 'included', status: 'done' },
  ];
  const merged = mergeItemProgress(accepted, [
    { id: 'a', label: 'A', status: 'active', disposition: 'included' },
    { id: 'b', label: 'B', status: 'done' },
    { id: 'c', label: 'C', status: 'pending' },
  ]);
  const byId = new Map(merged.map((i) => [i.id, i]));
  assert.equal(byId.get('a').status, 'active');
  assert.equal(byId.get('b').disposition, 'excluded');
  assert.equal(byId.get('b').status, 'skipped', 'an excluded item cannot be marked done by a progress restatement');
  assert.equal(byId.get('c').status, 'done', 'a done item is never un-finished');
});

test('scopeChanged detects included/conditional/requires/disposition/new-id changes, not progress', () => {
  const accepted = [
    { id: 'B1-01', label: '1', disposition: 'included', status: 'pending' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-01'], condition: 'test', status: 'not_run' },
    { id: 'B1-03', label: '3', disposition: 'included', status: 'pending' },
  ];
  // Same scope (even reported with progress) is not a scope change.
  const same = scopeChanged(accepted, [
    { id: 'B1-01', label: '1', disposition: 'included', status: 'active' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-01'], status: 'not_run' },
  ]);
  assert.equal(same.changed, false, JSON.stringify(same));

  const removed = scopeChanged(accepted, [
    { id: 'B1-01', label: '1', disposition: 'included' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-01'] },
    { id: 'B1-03', label: '3', disposition: 'excluded' },
  ]);
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.removed, ['B1-03']);
  assert.deepEqual(removed.changedIds, ['B1-03']);

  const newId = scopeChanged(accepted, [
    { id: 'B1-01', label: '1', disposition: 'included' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-01'] },
    { id: 'B1-03', label: '3', disposition: 'included' },
    { id: 'B1-99', label: 'new', disposition: 'included' },
  ]);
  assert.equal(newId.changed, true);
  assert.deepEqual(newId.added, ['B1-99']);

  // Dropping an included item from the incoming list does NOT change scope: the
  // omitted item keeps its accepted disposition (never silently dropped).
  const omitted = scopeChanged(accepted, [
    { id: 'B1-01', label: '1', disposition: 'included' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-01'] },
  ]);
  assert.equal(omitted.changed, false, JSON.stringify(omitted));

  // Changing a prerequisite is material.
  const req = scopeChanged(accepted, [
    { id: 'B1-01', label: '1', disposition: 'included' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-03'] },
    { id: 'B1-03', label: '3', disposition: 'included' },
  ]);
  assert.equal(req.changed, true);
  assert.deepEqual(req.changedIds, ['B1-02']);
});

test('validateItemResults enforces excluded, prerequisites, unknown ids and sticky done', () => {
  const scope = [
    { id: 'B1-01', label: '1', disposition: 'included', status: 'pending' },
    { id: 'B1-02', label: '2', disposition: 'conditional', requires: ['B1-01'], condition: 'deliverability test', status: 'not_run' },
    { id: 'B1-04', label: '4', disposition: 'included', status: 'pending' },
    { id: 'B1-08', label: '8', disposition: 'excluded', status: 'skipped' },
    { id: 'B1-09', label: '9', disposition: 'conditional', condition: 'only after review', status: 'not_run' },
  ];

  // Excluded claimed done → violation, not recorded as done.
  const excluded = validateItemResults([{ id: 'B1-08', status: 'done' }], scope, {});
  assert.deepEqual(excluded.violations, [{ id: 'B1-08', reason: 'excluded_executed' }]);
  assert.equal(excluded.accepted.length, 0);
  assert.equal(excluded.ledger['B1-08'].status, 'violation');

  // Unknown id → ignored + violation.
  const unknown = validateItemResults([{ id: 'B9-99', status: 'done' }], scope, {});
  assert.deepEqual(unknown.violations, [{ id: 'B9-99', reason: 'unknown_item' }]);
  assert.equal(unknown.ledger['B9-99'], undefined);

  // Conditional before its prerequisite is done → refused, stays not_run.
  const early = validateItemResults([{ id: 'B1-02', status: 'done' }], scope, {});
  assert.deepEqual(early.violations, [{ id: 'B1-02', reason: 'prerequisite_unmet', missing: ['B1-01'] }]);
  assert.equal(early.ledger['B1-02'], undefined);

  // Prerequisite done earlier in the same list satisfies it.
  const ordered = validateItemResults([
    { id: 'B1-02', status: 'done' },
    { id: 'B1-01', status: 'done' },
    { id: 'B1-02', status: 'done' },
  ], scope, {});
  assert.equal(ordered.ledger['B1-01'].status, 'done');
  assert.equal(ordered.ledger['B1-02'].status, 'done');
  assert.deepEqual(ordered.violations, [{ id: 'B1-02', reason: 'prerequisite_unmet', missing: ['B1-01'] }]);

  // A condition-only conditional is never self-certifying.
  const conditionOnly = validateItemResults([{ id: 'B1-09', status: 'done' }], scope, {});
  assert.deepEqual(conditionOnly.violations, [{ id: 'B1-09', reason: 'prerequisite_unmet' }]);
  assert.equal(conditionOnly.ledger['B1-09'], undefined);

  // done is sticky against a later failed report.
  const sticky = validateItemResults([{ id: 'B1-01', status: 'failed' }], scope, {
    'B1-01': { status: 'done', at: '2026-12-23T00:00:00Z' },
  });
  assert.equal(sticky.ledger['B1-01'].status, 'done');
  assert.equal(sticky.accepted.length, 0, 'a late failed report does not downgrade a done item');

  // Malformed entries are dropped without throwing.
  const junk = validateItemResults([null, 7, { id: 'B1-01', status: 'weird' }, { id: 'B1-04', status: 'failed', note: 'timed out' }], scope, {});
  assert.deepEqual(junk.accepted, [{ id: 'B1-04', status: 'failed', note: 'timed out' }]);
  assert.equal(junk.ledger['B1-04'].status, 'failed');
});
