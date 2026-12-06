#!/usr/bin/env node
// RSI v1 archive reader (read-only).
//
// Turns the closed `orbit-rsi-v1` board archive into an import manifest. Nothing is
// written here: this module only reads the frozen packet/records, verifies their
// hashes, and classifies every candidate artifact as eligible or excluded.
//
// Two sources of real evaluation data are recognised:
//
//   anchor — the exact pending blind exercise (10 pairs) produced by t_46831b23.
//            Parsed from ANCHOR-PACKET.md and checked byte-for-byte against the
//            sealed key's per-side sha256 and length. The sealed key itself is never
//            copied into the manifest: only the two output texts, their hashes and
//            the arm identity each side had in the frozen study.
//
//   corpus — baseline/candidate pairs that the RSI v1 record actually judged, for
//            each loop and generation. A pair is eligible only when both generation
//            records exist, parse, are the exact seed the study used, and neither is
//            a control, probe, abstention, duplicate retry or failed execution.
//
// Synthetic fixtures, planted degradations, harness reproductions, control arms,
// multi-seed stability reps and duplicate probes are excluded by rule, and the
// excluded count per reason is returned so the report can state it.

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const hex = (text) => `sha256:${sha256(text)}`;

// ------------------------------------------------------------------ anchor ---

const ANCHOR_ASK = {
  'research question': 'Two possible research commissions for the same day. Which would you rather have run?',
  'research question (real label)': 'Two possible research questions. Which would you rather see researched?',
  'strategist note': 'Two possible weekly notes for the same context. Which would you rather receive?',
  'quick-win card': 'Two possible quick-win cards for the same product. Which would you act on?',
};

/** Read the packet and return the 10 pairs with both sides' exact text. */
export function loadAnchor(archiveDir) {
  const workspace = join(archiveDir, 'workspaces', 't_46831b23');
  // The workspace copy is canonical: SHA256SUMS.txt in it matches SHA256SUMS_1.txt,
  // the later of the two attachment revisions (the earlier SAMPLE-TABLE leaked the
  // judge's side). Fall back to the attachment directory if the workspace is absent.
  const base = existsSync(join(workspace, 'ANCHOR-PACKET.md')) ? workspace
    : join(archiveDir, 'attachments', 't_46831b23');
  const read = (name) => readFileSync(join(base, name), 'utf8');

  const sums = Object.fromEntries(read('SHA256SUMS.txt').trim().split('\n').map((line) => {
    const [hash, name] = line.trim().split(/\s+\s*/);
    return [name.replace(/^\*/, ''), hash];
  }));
  const packet = read('ANCHOR-PACKET.md');
  const preregistration = read('PREREGISTRATION.md');
  const key = JSON.parse(read('SEALED-KEY.json'));
  const answers = read('anchor-answers.csv');

  const packetSha = sha256(packet);
  if (sums['ANCHOR-PACKET.md'] !== packetSha) {
    throw new Error(`anchor packet hash mismatch: ${packetSha} != ${sums['ANCHOR-PACKET.md']}`);
  }
  if (sums['PREREGISTRATION.md'] !== sha256(preregistration)) {
    throw new Error('pre-registration hash mismatch');
  }

  const parts = packet.split(/\n## (P\d\d) — .*?\n/);
  const pairIds = [];
  const bodies = {};
  for (let i = 1; i < parts.length; i += 2) {
    pairIds.push(parts[i]);
    bodies[parts[i]] = parts[i + 1];
  }

  const pairs = [];
  for (const pairId of pairIds) {
    const record = key.pairs.find((row) => row.pair === pairId);
    if (!record) throw new Error(`sealed key has no ${pairId}`);
    const body = bodies[pairId];
    const optionA = body.split('\n### Option A\n')[1].split('\n### Option B\n')[0];
    const optionB = body.split('\n### Option B\n')[1].split('**Your pick:**')[0];

    // The frozen packet prints the text with one trailing newline stripped for the
    // proxy pairs and preserved for the real-label pairs. Rather than assume which,
    // accept the candidate whose hash AND length match the sealed record — a packet
    // edit would fail this instead of silently importing different text.
    const settle = (raw, side) => {
      // `*_len` in the sealed record is a character count, not a byte count.
      const chars = (text) => [...text].length;
      for (const candidate of [raw, `${raw.trim()}\n`, raw.trim()]) {
        if (sha256(candidate) === record[`${side}_sha256`] && chars(candidate) === record[`${side}_len`]) {
          return candidate;
        }
      }
      throw new Error(`${pairId} option ${side} does not match the sealed sha256/length`);
    };
    const a = settle(optionA, 'A');
    const b = settle(optionB, 'B');

    const ask = record.kind === 'research question' && record.proxy !== true
      ? ANCHOR_ASK['research question (real label)']
      : ANCHOR_ASK[record.kind];
    if (!ask) throw new Error(`${pairId}: unknown anchor kind ${record.kind}`);

    pairs.push({
      id: `anchor:${pairId}`,
      pair_id: pairId,
      stratum: record.proxy ? 'proxy' : 'real-label',
      kind: record.kind,
      ask,
      // Arm identity as the frozen study recorded it. Kept server-side only: the
      // grading projection never reads it.
      a: { arm: record.A_side, text: a, sha256: sha256(a), bytes: Buffer.byteLength(a, 'utf8') },
      b: { arm: record.B_side, text: b, sha256: sha256(b), bytes: Buffer.byteLength(b, 'utf8') },
      // Packet option A must render on the left so Ken sees the same layout the
      // sealed key describes.
      left: 'a',
      provenance: {
        study: 'rsi-v1',
        source_task: 't_46831b23',
        source: record.source,
        order_seed: key.seed,
        packet_sha256: packetSha,
        packet_side_sha256: { a: record.A_sha256, b: record.B_sha256 },
      },
    });
  }

  const answered = answers.split(/\r?\n/).slice(1).filter((line) => line.split(',')[1]?.trim()).length;
  return {
    base,
    packetPath: join(base, 'ANCHOR-PACKET.md'),
    packetSha,
    preregistrationSha: sha256(preregistration),
    seed: key.seed,
    pairs,
    pending: answered === 0,
    answered_pairs: answered,
  };
}

// ------------------------------------------------------------------ corpus ---

const SIDE_MODEL = {
  'deepseek-flash': 'deepseek-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
};

/**
 * Resolve one generation record. Returns null and a reason when the exact file the
 * study judged is not present, so the caller records an exclusion rather than
 * importing a lookalike.
 */
function readGeneration(archiveDir, relative, expected) {
  const path = join(archiveDir, relative);
  if (!existsSync(path)) return { error: 'file_missing', path: relative };
  let record;
  try {
    record = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { error: 'unparseable', path: relative };
  }
  const text = record[expected.textField || 'rendered'];
  if (typeof text !== 'string' || !text.trim()) return { error: 'empty_output', path: relative, field: expected.textField || 'rendered' };
  if (record.parse_error_first_attempt === true || record.parse_error === true) {
    return { error: 'parse_failure', path: relative };
  }
  if (expected.abstained === false && record.abstained === true) return { error: 'abstained', path: relative };
  const hash = sha256(text);
  const declared = record[expected.hashField || 'rendered_sha256'];
  if (declared && declared !== hash) {
    return { error: 'hash_mismatch', path: relative };
  }
  return {
    path: relative,
    text,
    sha256: hash,
    bytes: Buffer.byteLength(text, 'utf8'),
    model: record.model_key || SIDE_MODEL[record.model_family] || null,
    family: record.model_family || null,
    created_at: record.created_at || null,
    generation_id: record.generation_id || null,
    case_id: record.case_id || null,
    version: record.version || null,
  };
}

const LOOPS = [
  {
    loop: 'quick-wins',
    label: 'Quick Wins',
    kind: 'quick-win card',
    ask: 'Two possible quick-win cards for the same product. Which would you act on?',
    generations: [
      {
        generation: 'gen1',
        baseline: (c) => `workspaces/t_f74e4a2b/out/gen/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_f74e4a2b/out/gen/${c}__candidate__deepseek-flash__seed20261205.json`,
        cases: 'eval_cases',
        evalFile: 'attachments/t_f74e4a2b/gen1-eval.json',
      },
      {
        generation: 'gen2',
        baseline: (c) => `workspaces/t_f74e4a2b/out/gen/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_62338d43/out/gen2/${c}__gen2__deepseek-flash__seed20261205.json`,
        cases: 'eval_cases',
        evalFile: 'attachments/t_62338d43/gen2-eval.json',
      },
      {
        generation: 'gen3',
        baseline: (c) => `workspaces/t_f74e4a2b/out/gen/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_445efc8b/out/gen3/${c}__gen3__deepseek-flash__seed20261205.json`,
        cases: 'eval_cases',
        evalFile: 'attachments/t_445efc8b/gen3-eval.json',
      },
    ],
  },
  {
    loop: 'research-engine',
    label: 'Research engine',
    kind: 'research question',
    ask: 'Two possible research commissions for the same day. Which would you rather have run?',
    generations: [
      {
        generation: 'gen1',
        baseline: (c) => `workspaces/t_2b601913/gen1_out/gen/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_2b601913/gen1_out/gen/${c}__candidate__deepseek-flash__seed20261205.json`,
        cases: 'gen1_research_questions',
        evalFile: 'attachments/t_2b601913/judge-results.json',
      },
      {
        generation: 'gen1-answers',
        textField: 'answer', hashField: 'answer_sha256',
        kind: 'research question',
        ask: 'Two answers to the same research question. Which would you rather read?',
        baseline: (c) => `workspaces/t_2b601913/gen1_out/answers/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_2b601913/gen1_out/answers/${c}__candidate__deepseek-flash__seed20261205.json`,
        cases: 'gen1_research_answers',
        evalFile: 'attachments/t_2b601913/judge-results.json',
      },
      {
        generation: 'gen2',
        baseline: (c) => `workspaces/t_2b601913/gen1_out/gen/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_4775c395/gen1/gen1_out/gen2/${c}__gen2__deepseek-flash__seed20261205.json`,
        cases: 'gen2_research_questions',
        evalFile: 'attachments/t_4775c395/question__gen2.json',
      },
      {
        generation: 'gen2-answers',
        textField: 'answer', hashField: 'answer_sha256',
        kind: 'research question',
        ask: 'Two answers to the same research question. Which would you rather read?',
        baseline: (c) => `workspaces/t_2b601913/gen1_out/answers/${c}__baseline__deepseek-flash__seed20261205.json`,
        candidate: (c) => `workspaces/t_4775c395/gen1/gen1_out/gen2/answers/${c}__gen2__deepseek-flash__seed20261205.json`,
        cases: 'gen2_research_answers',
        evalFile: 'attachments/t_4775c395/answer__gen2.json',
      },
    ],
  },
  {
    loop: 'personal-strategist',
    label: 'Personal strategist',
    kind: 'strategist note',
    ask: 'Two possible weekly notes for the same context. Which would you rather receive?',
    generations: [
      {
        generation: 'gen1',
        baseline: (c) => `workspaces/t_a731ad17/out/gen/${c}__baseline__deepseek-v4-pro__seed20261205.json`,
        candidate: (c) => `workspaces/t_a731ad17/out/gen/${c}__candidate__deepseek-v4-pro__seed20261205.json`,
        cases: 'strategist_gen1',
        evalFile: 'attachments/t_a731ad17/GEN1-RESULTS.json',
      },
      {
        generation: 'gen2',
        baseline: (c) => `workspaces/t_a731ad17/out/gen/${c}__baseline__deepseek-v4-pro__seed20261205.json`,
        candidate: (c) => `workspaces/t_1abd5e2c/out/gen/${c}__candidate_gen2__deepseek-v4-pro__seed20261205.json`,
        cases: 'strategist_gen2',
        evalFile: 'attachments/t_1abd5e2c/GEN2-RESULTS.json',
      },
      {
        generation: 'gen3',
        baseline: (c) => `workspaces/t_a731ad17/out/gen/${c}__baseline__deepseek-v4-pro__seed20261205.json`,
        candidate: (c) => `workspaces/t_0bb442a2/out/gen/${c}__candidate_gen3_ship__deepseek-v4-pro__seed20261205.json`,
        cases: 'strategist_gen3',
        evalFile: 'attachments/t_0bb442a2/GEN3-SHIP-RESULTS.json',
      },
    ],
  },
];

function casesFromEval(archiveDir, how, evalFile) {
  const data = JSON.parse(readFileSync(join(archiveDir, evalFile), 'utf8'));
  const unique = (list) => [...new Set(list)];
  if (how === 'eval_cases') {
    const cases = data?.judging?.primary?.cases
      || data?.judging?.cases
      || data?.primary?.cases
      || data?.cases;
    if (!cases) throw new Error(`${evalFile}: no cases block`);
    if (Array.isArray(cases)) return cases.map((c) => c.case_id || c.id || c);
    return Object.keys(cases);
  }
  if (how === 'gen1_research_questions') {
    return Object.keys(data.question.per_pair).map((id) => id.replace(/^pair-q-/, ''));
  }
  if (how === 'gen1_research_answers') {
    return Object.keys(data.answer.per_pair).map((id) => id.replace(/^pair-a-/, ''));
  }
  if (how === 'gen2_research_questions') return Object.keys(data.summary.per_pair).map((id) => id.replace(/^q-/, '').replace(/-gen2$/, ''));
  if (how === 'gen2_research_answers') return Object.keys(data.summary.per_pair).map((id) => id.replace(/^a-/, '').replace(/-gen2$/, ''));
  if (how === 'strategist_gen1' || how === 'strategist_gen2') {
    const families = Object.values(data.published_pairs || {});
    return unique(families.flatMap((cases) => Object.keys(cases || {})));
  }
  if (how === 'strategist_gen3') return Object.keys(data.cases || {});
  throw new Error(`unknown case source ${how}`);
}

function excludedCases(archiveDir, evalFile) {
  const data = JSON.parse(readFileSync(join(archiveDir, evalFile), 'utf8'));
  const rows = Array.isArray(data.excluded) ? data.excluded : [];
  return new Map(rows.map((row) => [row.case_id, row.reason || 'excluded']));
}

/** Build the corpus pair list, counting every exclusion by reason. */
export function loadCorpus(archiveDir) {
  const pairs = [];
  const excluded = [];
  const seen = new Set();
  for (const loop of LOOPS) {
    for (const generation of loop.generations) {
      const evalPath = join(archiveDir, generation.evalFile);
      if (!existsSync(evalPath)) {
        excluded.push({ loop: loop.loop, generation: generation.generation, reason: 'eval_record_missing', file: generation.evalFile });
        continue;
      }
      const skip = excludedCases(archiveDir, generation.evalFile);
      for (const caseId of casesFromEval(archiveDir, generation.cases, generation.evalFile)) {
        const key = `${loop.loop}/${generation.generation}/${caseId}`;
        if (seen.has(key)) { excluded.push({ key, reason: 'duplicate_case_in_record' }); continue; }
        seen.add(key);
        if (skip.has(caseId)) { excluded.push({ key, reason: `study_excluded:${skip.get(caseId)}` }); continue; }
        const readOpts = { abstained: false, textField: generation.textField, hashField: generation.hashField };
        const base = readGeneration(archiveDir, generation.baseline(caseId), readOpts);
        const cand = readGeneration(archiveDir, generation.candidate(caseId), readOpts);
        if (base.error || cand.error) {
          excluded.push({ key, reason: base.error === 'abstained' || cand.error === 'abstained'
            ? 'abstention' : `invalid:${base.error || cand.error}`, path: (base.error ? base.path : cand.path) });
          continue;
        }
        if (base.sha256 === cand.sha256) { excluded.push({ key, reason: 'identical_outputs' }); continue; }
        pairs.push({
          id: `corpus:${key}`,
          stratum: 'baseline-vs-candidate',
          kind: generation.kind || loop.kind,
          ask: generation.ask || loop.ask,
          loop: loop.loop,
          loop_label: loop.label,
          generation: generation.generation,
          case_id: caseId,
          group_id: `rsi-v1:${loop.loop}:${caseId}`,
          a: { arm: 'baseline', ...base, arm_label: 'baseline' },
          b: { arm: 'candidate', ...cand, arm_label: `candidate (${generation.generation})` },
          // Display order for the corpus is randomised by the server, deliberately:
          // no frozen A/B layout needs preserving outside the anchor.
          left: null,
          provenance: {
            study: 'rsi-v1',
            loop: loop.loop,
            generation: generation.generation,
            case_id: caseId,
            eval_record: generation.evalFile,
          },
        });
      }
    }
  }
  return { pairs, excluded };
}

// ---------------------------------------------------------------- manifest ---

export function buildManifest(archiveDir, which = 'all') {
  const manifest = {
    schema: 'orbit.rsi_v1_import/v1',
    generated_at: new Date().toISOString(),
    archive: archiveDir,
    batches: [],
    exclusions: [],
  };
  if (which === 'corpus' || which === 'all') {
    const corpus = loadCorpus(archiveDir);
    manifest.batches.push({
      client_batch_id: 'rsi-v1-corpus',
      experiment_id: 'rsi_v1_corpus',
      name: 'RSI v1 · baseline/candidate pairs from the closed study',
      origin: 'historical-import',
      kind: 'corpus',
      pairs: corpus.pairs,
    });
    manifest.exclusions.push(...corpus.excluded);
  }
  // The corpus is created first and the anchor last: the product lists batches
  // newest-first, so the anchor — the priority exercise — is the default set Ken sees.
  if (which === 'anchor' || which === 'all') {
    const anchor = loadAnchor(archiveDir);
    manifest.anchor = { packet_sha256: anchor.packetSha, preregistration_sha256: anchor.preregistrationSha, seed: anchor.seed, pending: anchor.pending, answered_pairs: anchor.answered_pairs };
    manifest.batches.push({
      client_batch_id: 'rsi-v1-anchor',
      experiment_id: 'rsi_v1_anchor',
      name: 'RSI v1 · blind anchor (10 pairs)',
      origin: 'historical-import',
      kind: 'anchor',
      pairs: anchor.pairs,
    });
  }
  const count = (batch) => batch.pairs.length;
  manifest.counts = {
    pairs: manifest.batches.reduce((n, batch) => n + count(batch), 0),
    items: manifest.batches.reduce((n, batch) => n + count(batch) * 2, 0),
    anchor_pairs: manifest.batches.filter((b) => b.kind === 'anchor').reduce((n, b) => n + count(b), 0),
    corpus_pairs: manifest.batches.filter((b) => b.kind === 'corpus').reduce((n, b) => n + count(b), 0),
    excluded: manifest.exclusions.length,
  };
  return manifest;
}

export { sha256, hex, realpathSync };
