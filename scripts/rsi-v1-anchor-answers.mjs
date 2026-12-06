#!/usr/bin/env node
// Turn completed Orbit evaluation labels back into the formats the closed RSI v1
// study consumes.
//
// Two outputs:
//   1. an `orbit.evaluation_export/v1` JSONL file (the canonical, reveal-side record);
//   2. for the anchor batch only, `anchor-answers.csv` in the exact shape
//      `score_anchor.py` expects, so the frozen pre-registration can be applied
//      without re-deriving anything by hand.
//
// Position mapping is safe because the anchor was imported with the packet's Option A
// pinned to the left: prefer_a therefore means "Ken picked packet A". Corpus pairs are
// deliberately randomised and are exported as a/b only.
//
// Non-A/B answers are carried through verbatim in `raw_label`, and the CSV `pick`
// column applies the frozen rule's vocabulary: equal/neither -> Tie (a non-match), and
// skipped/unsure -> blank (unanswered). That choice is stated rather than hidden.
//
// Usage:
//   node scripts/rsi-v1-anchor-answers.mjs --export labels.jsonl --batch rsi-v1-anchor --out anchor-answers.csv

import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const exportPath = arg('export');
const batchKey = arg('batch', 'rsi-v1-anchor');
const outPath = arg('out');
if (!exportPath || !outPath) throw new Error('usage: --export <jsonl> --out <csv>');
const batchId = arg('batch-id', null);
// The export carries the Orbit pair id, not the frozen packet id. The import report
// records the mapping (pair -> pair_id); join through it when supplied.
const mapPath = arg('map', null);
const pairNames = mapPath
  ? Object.fromEntries((JSON.parse(readFileSync(mapPath, 'utf8')).order || []).map((row) => [row.pair_id, row.pair]))
  : {};

const records = readFileSync(exportPath, 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line))
  .filter((record) => record.target_kind === 'pair')
  .filter((record) => (batchId ? record.batch_id === batchId : true));

if (!records.length) throw new Error('no paired labels in the export');

// Pair order in the export is insertion order; the packet order is P01..P10.
const rows = records.map((record) => {
  const orbitPairId = record.pair?.pair_id || record.pair_id;
  const pairId = pairNames[orbitPairId] || orbitPairId;
  const raw = record.label?.label || '';
  const pick = raw === 'prefer_a' ? 'A'
    : raw === 'prefer_b' ? 'B'
      : raw === 'equal' || raw === 'neither' ? 'Tie'
        : '';
  return {
    pair_id: pairId,
    pick,
    raw_label: raw,
    comment: (record.label?.comment || '').replace(/[\r\n]+/g, ' ').trim(),
    labeled_at: record.label?.labeled_at || '',
  };
});

rows.sort((left, right) => String(left.pair_id).localeCompare(String(right.pair_id)));

const csv = ['pair_id,pick,reason', ...rows.map((row) => {
  const reason = row.comment ? `"${row.comment.replace(/"/g, '""')}"` : '';
  return `${row.pair_id},${row.pick},${reason}`;
})].join('\n') + '\n';

writeFileSync(outPath, csv);
const answered = rows.filter((row) => row.pick).length;
process.stdout.write(JSON.stringify({
  batch: batchKey,
  pairs: rows.length,
  answered,
  picks: rows.reduce((acc, row) => { acc[row.pick || 'unanswered'] = (acc[row.pick || 'unanswered'] || 0) + 1; return acc; }, {}),
  out: outPath,
}, null, 2) + '\n');
