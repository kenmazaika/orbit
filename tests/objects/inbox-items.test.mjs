// Structured action items (DESIGN D3, §3.1 / §3.2): the one shape carried in
// Inbox `details.items` and plan `items`. Pure normalization — no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeActionItems, actionItemCounts, isActionItemId,
  MAX_ACTION_ITEMS, MAX_ACTION_LABEL, MAX_ACTION_DETAIL, MAX_ACTION_GROUP, MAX_ACTION_CONDITION, MAX_ACTION_REQUIRES,
} from '../../worker/objects/inbox-items.ts';

test('ids follow the action-item grammar', () => {
  assert.equal(isActionItemId('B1-01'), true);
  assert.equal(isActionItemId('a'), true);
  assert.equal(isActionItemId('a'.repeat(32)), true);
  assert.equal(isActionItemId('a'.repeat(33)), false);
  assert.equal(isActionItemId('-lead'), false);
  assert.equal(isActionItemId('has space'), false);
  assert.equal(isActionItemId(''), false);
  assert.equal(isActionItemId(7), false);
  assert.equal(isActionItemId(null), false);
});

test('absent input is a valid empty list; non-lists are not', () => {
  assert.deepEqual(normalizeActionItems(undefined), { ok: true, items: [], dropped: 0 });
  assert.deepEqual(normalizeActionItems(null), { ok: true, items: [], dropped: 0 });
  assert.deepEqual(normalizeActionItems([]), { ok: true, items: [], dropped: 0 });
  // Legacy numeric count (Batch 1: `items: 9`) is not a structured list.
  assert.deepEqual(normalizeActionItems(9), { ok: false, items: [], dropped: 0 });
  assert.deepEqual(normalizeActionItems('nine'), { ok: false, items: [], dropped: 0 });
  assert.deepEqual(normalizeActionItems({ nope: [] }), { ok: false, items: [], dropped: 0 });
});

test('accepts an array or {items:[...]} and maps title/summary aliases', () => {
  const asArray = normalizeActionItems([{ id: 'B1-01', title: 'Fix analytics', summary: 'Own-domain key events' }]);
  assert.equal(asArray.ok, true);
  assert.deepEqual(asArray.items, [{ id: 'B1-01', label: 'Fix analytics', detail: 'Own-domain key events' }]);

  const wrapped = normalizeActionItems({ items: [{ id: 'B1-02', label: 'Email plumbing', detail: 'Sender domain' }] });
  // The wrapper object is accepted, unknown wrapper keys are ignored.
  assert.equal(wrapped.ok, true);
  assert.deepEqual(wrapped.items, [{ id: 'B1-02', label: 'Email plumbing', detail: 'Sender domain' }]);

  // `label` wins over `title`; `detail` wins over `summary`.
  const both = normalizeActionItems([{ id: 'A', label: 'Label wins', title: 'Title loses', detail: 'Detail wins', summary: 'Summary loses' }]);
  assert.deepEqual(both.items, [{ id: 'A', label: 'Label wins', detail: 'Detail wins' }]);
});

test('invalid rows drop, ids de-duplicate first-wins, and >half dropped falls back', () => {
  const mixed = normalizeActionItems([
    { id: 'B1-01', label: 'Keep' },
    { id: 'B1-01', label: 'Duplicate id' },
    { id: 'B1-02' },
    { id: 'B1-03', label: '  Keep   me  ' },
    { id: 'B1-04', label: 'Four' },
    null,
    { id: 'bad id', label: 'Bad id' },
    { id: 'B1-05', label: 'Five' },
  ]);
  assert.equal(mixed.ok, true);
  assert.deepEqual(mixed.items, [
    { id: 'B1-01', label: 'Keep' },
    { id: 'B1-03', label: 'Keep me' },
    { id: 'B1-04', label: 'Four' },
    { id: 'B1-05', label: 'Five' },
  ]);
  assert.equal(mixed.dropped, 4);

  // 1 of 2 invalid is not more than half -> still valid.
  const half = normalizeActionItems([{ id: 'A1', label: 'One' }, { id: '-bad', label: 'Two' }]);
  assert.equal(half.ok, true);
  assert.equal(half.items.length, 1);

  // 2 of 3 invalid is more than half -> whole list falls back to legacy.
  const garbled = normalizeActionItems([{ id: 'A1', label: 'One' }, { label: 'no id' }, { id: 'A3' }]);
  assert.deepEqual(garbled, { ok: false, items: [], dropped: 3 });
});

test('caps at 50 items and clamps text fields', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `I-${String(i).padStart(2, '0')}`, label: `Item ${i}` }));
  const capped = normalizeActionItems(many);
  assert.equal(capped.ok, true);
  assert.equal(capped.items.length, MAX_ACTION_ITEMS);
  assert.equal(capped.items[0].id, 'I-00');
  assert.equal(capped.items[49].id, 'I-49');

  const clamped = normalizeActionItems([{
    id: 'L1',
    label: 'x'.repeat(500),
    detail: 'y'.repeat(500),
    group: 'g'.repeat(100),
    condition: 'c'.repeat(500),
    status_note: 'n'.repeat(500),
  }]);
  const item = clamped.items[0];
  assert.equal(item.label.length, MAX_ACTION_LABEL);
  assert.equal(item.detail.length, MAX_ACTION_DETAIL);
  assert.equal(item.group.length, MAX_ACTION_GROUP);
  assert.equal(item.condition.length, MAX_ACTION_CONDITION);
  assert.equal(item.status_note.length, 240);
  assert.ok(!item.label.includes('\n'));
});

test('requires keeps only ids present in the list, de-duplicates and caps at 8', () => {
  const items = normalizeActionItems([
    { id: 'B1-01', label: 'One' },
    { id: 'B1-02', label: 'Two', requires: ['B1-01', 'B1-99', 'B1-01', 'bad id', 7] },
    { id: 'B1-03', label: 'Three', requires: ['B1-99'] },
  ]);
  assert.equal(items.ok, true);
  assert.deepEqual(items.items[1].requires, ['B1-01']);
  // A requires entry with no surviving prerequisite is dropped entirely.
  assert.equal('requires' in items.items[2], false);

  const wide = Array.from({ length: 12 }, (_, i) => ({ id: `R-${i}`, label: `R${i}` }));
  wide.push({ id: 'R-X', label: 'Depends on all', requires: wide.slice(0, 11).map((x) => x.id) });
  const capped = normalizeActionItems(wide);
  assert.equal(capped.items.at(-1).requires.length, MAX_ACTION_REQUIRES);
});

test('unknown disposition coerces to included; unknown status is dropped', () => {
  const out = normalizeActionItems([
    { id: 'A1', label: 'One', disposition: 'optional', status: 'bogus' },
    { id: 'A2', label: 'Two', disposition: 'excluded', status: 'skipped', condition: 'if 1 lands' },
    { id: 'A3', label: 'Three', disposition: 'CONDITIONAL' },
    { id: 'A4', label: 'Four', disposition: 'blocked' },
    { id: 'A5', label: 'Five' },
  ]);
  assert.equal(out.ok, true);
  assert.equal(out.items[0].disposition, 'included');
  assert.equal('status' in out.items[0], false);
  assert.equal(out.items[1].disposition, 'excluded');
  assert.equal(out.items[1].status, 'skipped');
  assert.equal(out.items[1].condition, 'if 1 lands');
  assert.equal(out.items[2].disposition, 'conditional');
  assert.equal(out.items[3].disposition, 'blocked');
  assert.equal('disposition' in out.items[4], false, 'an absent disposition stays absent (defaults at count/plan time)');
});

test('actionItemCounts totals every disposition with absent = included', () => {
  const items = normalizeActionItems([
    { id: 'B1-01', label: 'One' },
    { id: 'B1-02', label: 'Two', disposition: 'included' },
    { id: 'B1-03', label: 'Three', disposition: 'excluded' },
    { id: 'B1-04', label: 'Four', disposition: 'conditional', condition: 'after 01' },
    { id: 'B1-05', label: 'Five', disposition: 'blocked' },
  ]).items;
  assert.deepEqual(actionItemCounts(items), { total: 5, included: 2, excluded: 1, conditional: 1, blocked: 1 });
  assert.deepEqual(actionItemCounts([]), { total: 0, included: 0, excluded: 0, conditional: 0, blocked: 0 });
});
