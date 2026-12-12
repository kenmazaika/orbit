#!/usr/bin/env node
// Deterministic stand-in agent for the editorial walkthrough.
//
// The bridge spawns ORBIT_AGENT_CMD with the real prompt on stdin and expects one
// JSON object on stdout. This script answers in the shape the product asks for and
// appends every prompt to a transcript, so the evidence shows what the product
// actually sent — not a description of what it would send.
//
// A private authoring skill's instructions are redacted before they reach the
// transcript: the run proves the skill was loaded without publishing its contents.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const scenarioPath = process.env.AGENT_SCENARIO;
const transcriptPath = process.env.AGENT_TRANSCRIPT;
const priv = process.env.AGENT_REDACT_SKILL === '1';

const readScenario = () => {
  if (!scenarioPath || !existsSync(scenarioPath)) return { draft: 'ok', exploreTurns: 0 };
  try { return JSON.parse(readFileSync(scenarioPath, 'utf8')); } catch { return { draft: 'ok', exploreTurns: 0 }; }
};
const writeScenario = (s) => { if (scenarioPath) writeFileSync(scenarioPath, JSON.stringify(s)); };

const BRIEF_1 = {
  intended_outcome: 'A reader running a digest job knows to check the delivery boundary, not the retry.',
  motivation: 'Two people received the same digest twice last week and nobody filed a bug.',
  angle: 'Follow one warning line from the log to the person who got two emails.',
  audience: 'Engineers who own a notification or digest job.',
  working_thesis: 'The retry is a second, quieter delivery channel.',
  decisions: [{ text: 'Open on the log line, not the apology email', status: 'established' }],
  evidence: ['synthetic bridge.log:181 — digest job re-runs after a retry'],
  sources: ['synthetic bridge.log excerpt', 'synthetic support thread'],
  in_scope: ['One warning line', 'The person who received two emails'],
  out_of_scope: ['Other notification systems'],
  boundaries: ['No invented metrics'],
  unresolved: ['Does the reader need the retry code?'],
};

const BRIEF_2 = {
  ...BRIEF_1,
  argument: 'Retries are only safe when the delivery step is idempotent; the retry path is where the duplicate is born.',
  tension: 'It looks like a duplicate, not a bug, so nobody reports it.',
  reader_takeaway: 'Check the delivery boundary before blaming the retry.',
  decisions: [
    { text: 'Open on the log line, not the apology email', status: 'established' },
    { text: 'Keep the piece short — one mechanism, one person', status: 'established' },
  ],
  alternatives: ['Open on the apology email instead of the log', 'A general essay about idempotency'],
  unresolved: [],
  in_scope: ['One warning line', 'The person who received two emails', 'The retry boundary in the bridge'],
  success_criteria: 'A reader can point at the line in their own job where the duplicate is created.',
};

const DRAFT = `# The second delivery channel

The log line is unremarkable:

    [warn] digest: send failed, retrying in 30s

Thirty seconds later the retry runs, and the person on the other side gets the same
digest a second time. Nobody reports it. It reads like a duplicate email, not a bug.

## The retry is not the bug

The retry is doing what it was told. The bug is that the delivery step is not
idempotent, so "send the digest" means "send it again" rather than "make sure they
have this digest". A retry is safe when the second attempt is indistinguishable
from the first to the person receiving it.

## What to check

Look at the boundary, not the loop:

- Does the send carry a stable id that the receiving side can deduplicate on?
- Is the retry re-reading the state that was already delivered, or the state at the
  time the first attempt failed?
- Does the retry have a ceiling, and does the ladder stop when the first attempt
  actually succeeded?

One warning line, one person, one duplicate. The fix lives where the decision to
send is made, not where the retry is scheduled.

## What this piece leaves out

Other notification systems, and any claim about how often this happens. Those
numbers do not exist yet, and inventing them would make the piece weaker.
`;

function out(obj) { process.stdout.write(JSON.stringify(obj)); }

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const scenario = readScenario();
  if (transcriptPath) {
    const shown = priv
      ? prompt
        .replace(/<<<SKILL\n([\s\S]*?)\nSKILL>>>/g, (m, body) => `<<<SKILL\n[private authoring skill instructions redacted — ${body.length} chars]\nSKILL>>>`)
        // The bridge's own "where you are" line names the operator's home
        // directory. It is not private source, but an evidence transcript should
        // not publish it either.
        .replace(/\/home\/matthew/g, '/home/<operator>')
      : prompt;
    appendFileSync(transcriptPath, `\n===== TURN =====\n${shown}\n`);
  }

  if (/connection self-test/i.test(prompt)) return out({ reply: 'ready' });
  if (/YOUR TASK — DRAFT/.test(prompt)) {
    if (scenario.draft === 'fail') {
      return out({
        reply: 'I drafted the piece, but the artifact write did not land. The text above is the only copy.',
        state: 'awaiting_feedback',
      });
    }
    return out({
      reply: 'The draft is in Artifacts, written from the brief.',
      artifact: { title: 'The second delivery channel', markdown: DRAFT },
      state: 'completed',
    });
  }
  // Explore turns: the first reply proposes the angle and writes brief v1, the second
  // tightens it into the version the draft is written from.
  scenario.exploreTurns = Number(scenario.exploreTurns || 0) + 1;
  writeScenario(scenario);
  if (scenario.exploreTurns <= 1) {
    return out({
      reply: 'The strongest angle is the log line itself: one warning, one retry, one person who got '
        + 'the digest twice. That is more concrete than opening on the apology email, because it shows '
        + 'the mechanism instead of the symptom. It costs you the emotional opening — worth it here. '
        + 'I have written the direction into the brief.\n\nWhat would make this land is the precise '
        + 'moment the duplicate is created. Do you want that moment in, or is the log line enough?',
      brief: BRIEF_1,
      state: 'awaiting_feedback',
    });
  }
  return out({
    reply: 'Keeping the log line as the opening, and adding the retry boundary as the argument. '
      + 'That also settles the scope: the piece is one mechanism and one person, so other '
      + 'notification systems are out. The brief is coherent now — angle, audience, argument, '
      + 'what is in and what is out. If it reads right, create the draft beside it.',
    brief: BRIEF_2,
    state: 'awaiting_feedback',
  });
});
