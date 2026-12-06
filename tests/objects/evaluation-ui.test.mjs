// The evaluation grading surface and its shipped sample, checked without a browser.
//
// The server already proves the blind projection and the export separation. These
// assertions cover the other half: the presentation must offer exactly the brief's
// vocabularies, must never render identity or experiment data, must live inside Inbox
// behind the gate, and the docs sample must remain a real, sanitized export record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

// Strip comments so prose that names a forbidden field (the component explains what
// it does not show) does not count as rendering it.
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

test('the individual grading surface offers exactly the brief vocabulary', () => {
  const src = read('react/src/evaluation-ui.tsx');
  for (const label of ['Useful', 'Not useful', 'Unsure', 'Skip']) {
    assert.ok(src.includes(`label: '${label}'`), `missing individual choice ${label}`);
  }
  // Skip must remain its own value, not a synonym for a negative judgment.
  assert.match(src, /value: 'skip'/);
  assert.match(src, /value: 'not_useful'/);
  assert.match(src, /label: 'Skip'[\s\S]{0,30}value: 'skip'/);
});

test('the paired grading surface offers exactly the brief vocabulary', () => {
  const src = read('react/src/evaluation-ui.tsx');
  for (const [label, value] of [
    ['Prefer A', 'prefer_left'], ['Prefer B', 'prefer_right'], ['Equally useful', 'equal'],
    ['Neither useful', 'neither'], ['Unsure', 'unsure'], ['Skip', 'skip'],
  ]) {
    assert.ok(src.includes(`label: '${label}', value: '${value}'`), `missing paired choice ${label}→${value}`);
  }
});

test('the grading presentation never renders identity, model, experiment or the AB mapping', () => {
  const rendered = stripComments(read('react/src/evaluation-ui.tsx')).toLowerCase();
  for (const forbidden of [
    'variant_id', 'variantid', 'execution_id', 'executionid', 'item_a_id', 'item_b_id',
    'baseline', 'candidate', 'generation', 'experiment', 'expected_answer', 'prior',
    'model', 'run_id', 'runid',
  ]) {
    assert.equal(rendered.includes(forbidden), false, `grading UI renders ${forbidden}`);
  }
});

test('the head of the queue is marked "Start here" with its pending count', () => {
  const src = stripComments(read('react/src/evaluation-ui.tsx'));
  // The head comes from the server's declared flag, not from array position, and the
  // cue carries a count — never a batch name, experiment or arm identity.
  assert.match(src, /batch\.start_here/);
  assert.match(src, /Start here/);
  assert.match(src, /head\.pending/);
  assert.equal(/batch\.name/.test(src), false, 'the grading surface renders no batch name');
});

test('a pair is shown as two display positions, never as canonical A/B', () => {
  const src = read('react/src/evaluation-ui.tsx');
  // The left/right projection is what the server sends; the canonical mapping is
  // export-only. The UI asks for a position, not an identity.
  assert.match(src, /pairs\[0\]\.left/);
  assert.match(src, /pairs\[0\]\.right/);
  assert.match(src, /prefer_left/);
  assert.match(src, /prefer_right/);
});

test('evaluation is a filtered view inside Inbox, behind the gate, with no new nav tab', () => {
  const inbox = stripComments(read('react/src/pages/Inbox.tsx'));
  assert.match(inbox, /import \{ EvaluationView \}/);
  assert.match(inbox, /<EvaluationView/);
  assert.match(inbox, /view === 'evaluation'/);
  assert.match(inbox, /evalEnabled && params\.get\('view'\) === 'evaluation'/);
  assert.match(inbox, /evalStatus\.data\?\.batches/, 'batches come from the status endpoint');
  // Gating: the filter only renders when the workspace has evaluation enabled.
  assert.match(inbox, /\{evalEnabled \? \(/);
  // The ordinary inbox and its primary actions are untouched.
  assert.match(inbox, /Move to Work/);
  assert.match(inbox, /Mark as Read/);
  assert.match(inbox, /<FeedbackControl/);
  // No Evaluation entry in primary navigation is asserted by the absence of a
  // dedicated route/tab: App.tsx has no /evaluation route.
  assert.equal(/path="\/evaluation"/.test(read('react/src/App.tsx')), false);
});

test('an owner can explicitly enable evaluation; the gate is off by default', () => {
  const settings = stripComments(read('react/src/pages/Settings.tsx'));
  assert.match(settings, /<EvaluationSettings \/>/);
  assert.match(settings, /\/evaluation\/status/);
  assert.match(settings, /\/evaluation\/enabled/);
  assert.match(settings, /method: 'PUT'/);
  // Off by default is a model property too, not just a UI one.
  assert.match(read('worker/objects/evaluation.ts'),
    /settings\?\.evaluation\?\.enabled === true/);
});

test('a skipped judgment is persisted as skipped, distinct from negative', () => {
  const api = read('worker/objects/evaluation.ts');
  assert.match(api, /value === 'skip' \? 'skipped' : value/);
  assert.match(api, /skipped: labelData\.label === 'skipped'/);
});

test('the shipped sample is a real, sanitized orbit.evaluation_export/v1 record', () => {
  const raw = read('docs/objects/examples/evaluation-export.sample.jsonl').trim();
  const records = raw.split('\n').map((line) => JSON.parse(line));
  assert.ok(records.length >= 2, 'the sample documents an individual and a paired record');
  assert.equal(raw.includes('human:ken'), false, 'no real account id in the sample');
  for (const record of records) {
    assert.equal(record.schema, 'orbit.evaluation_export/v1');
    assert.equal(record.record_kind, 'explicit-human-evaluation');
    assert.equal(record.label.labeled_by, 'human:example-account');
    assert.ok(Array.isArray(record.unknowns), 'unknowns are named');
    assert.equal(typeof record.label.skipped, 'boolean');
    assert.equal(record.label.kind, 'explicit-human-evaluation');
  }
  const individual = records.find((record) => record.target_kind !== 'pair');
  assert.ok(individual, 'an individual record is present');
  assert.equal(individual.label.label, 'useful');
  assert.equal(individual.label.skipped, false);
  const paired = records.find((record) => record.target_kind === 'pair');
  assert.ok(paired, 'a paired record is present');
  assert.ok(paired.sides?.a?.output && paired.sides?.b?.output, 'both sides are exported');
  assert.ok(['a', 'b', null].includes(paired.pair.preferred));
  assert.equal(raw.toLowerCase().includes('synthetic-fixture'), false,
    'a human-preference sample cannot contain a fixture');
});
