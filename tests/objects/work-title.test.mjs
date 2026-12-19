// Dictation handling + concise Work titles.
//
// A Work session's original submission is preserved verbatim; the title is
// derived, short, and meaningful. Dictation is inferred conservatively (length
// AND signals, never "long = dictated"). The agent may refine a derived title,
// a human rename is final, and legacy sessions are untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, claimAction } from '../../worker/objects/service.ts';
import { createWork, getWork, applyAgentResult, renameWorkTitle } from '../../worker/objects/work.ts';
import { deriveWorkTitle, detectDictation } from '../../worker/objects/work-title.ts';

const user = userPrincipal();

const DICTATION = "Okay, I'm writing a blog post on long-horizon agent projects, or maybe just long-horizon projects in general. I think one of the key takeaways from this is just the fact that, I guess, I've been running a few of these now and it's really fun, actually. I mean, the point is that attention is the bottleneck, not token cost. Wait, no wait, let me rephrase that: attention is the bottleneck. So can you help me shape this into something useful for the newsletter?";

async function claimActive(db, id) {
  const state = await getWork(db, user, id);
  const actionId = state?.activeAction?.id;
  assert.ok(actionId, 'an action is queued');
  const claim = await claimAction(db, user, actionId, 'test-bridge');
  assert.equal(claim.ok, true, `claim failed: ${JSON.stringify(claim)}`);
  return { actionId, token: claim.token };
}

test('a long dictation becomes a short meaningful title without rewriting the original', () => {
  assert.equal(deriveWorkTitle(DICTATION), 'Writing about long-horizon agent projects');
  assert.equal(deriveWorkTitle("Okay, I'm writing a blog post on Long Horizon coding projects. I think..."), 'Writing about Long Horizon coding projects');
  assert.equal(deriveWorkTitle('Working on the billing migration, mostly the retry path'), 'Working on the billing migration, mostly the retry path');
  assert.equal(deriveWorkTitle('Fix the login bug'), 'Fix the login bug');
  assert.equal(deriveWorkTitle(''), 'Work session');
  assert.ok(deriveWorkTitle('a'.repeat(120)).length <= 61);
  const long = deriveWorkTitle('Make the deployment checklist checked by every engineer before release and never skip verification steps');
  assert.ok(long.length <= 60, `clamped title was ${long.length}: ${long}`);
  assert.ok(!long.endsWith(' '), 'no trailing space after the word-boundary clamp');
});

test('a dictated message titles from the ask it reaches later, not its opening clause', () => {
  // D5 — the staging dictation opened with "I've been going back and forth on
  // this for like two weeks" (context), and the ask came mid-text.
  const STAGING_DICTATION = [
    "ok so I've been going back and forth on this for like two weeks now and I keep landing in the same place, so",
    'here is the thing I want to think through with you — I want to write a piece about why long-horizon agent projects',
    'are so hard to finish, sort of, the thing where you can build the demo in a weekend and then it sits there, you know,',
    'sits there for months, and I keep coming back to that point, that point about finishing, because',
    'and I do not want another checklist or a framework or whatever, I want to actually understand the shape of the problem,',
    'and honestly I think it might be about how the prompting changes mid-project, the prompt you wrote at the start is not',
    'the prompt you need at week six, and I have a list of examples, well two examples really, the firehose thing and my own',
    'stuff, and also, wait, actually I think the third thing is about what a project even means when the agent can hold the',
    'whole context, so yeah, I mostly need help figuring out the actual argument, not a draft yet, and sorry this is a ramble',
    'I was walking the dog and dictating this, so just, where do I start with this, what is the honest version of this',
    'argument, and by the way what I mean by long-horizon is anything that takes more than a month of real work.',
  ].join(' ');
  assert.equal(detectDictation(STAGING_DICTATION).likely, true);
  assert.equal(deriveWorkTitle(STAGING_DICTATION),
    'Why long-horizon agent projects are so hard to finish');
  assert.ok(deriveWorkTitle(STAGING_DICTATION).length <= 60);

  // A typed request keeps the first-sentence rule: concise and clamped.
  const typed = 'Summarize the three files in this folder and tell me which one is the most out of date. Do not create anything.';
  assert.equal(deriveWorkTitle(typed), 'Summarize the three files in this folder and tell me which');
})

test('dictation is inferred conservatively: length plus signals, never long alone', () => {
  assert.equal(detectDictation('short note').likely, false);
  const plainLong = 'The migration replaces the legacy retry path with an idempotent outbox. '
    + 'Each worker records its intent before writing, then reconciles on startup. '
    + 'Operators can inspect the outbox without stopping the service. '
    + 'The rollout will proceed in three stages with verification after each. '
    + 'Documentation lives alongside the code and is updated in the same change. '
    + 'The team reviewed the runbook and agreed the rollback path is simple enough to rehearse.';
  assert.ok(plainLong.length > 400, 'fixture is long');
  assert.equal(detectDictation(plainLong).likely, false, 'a long typed message is not dictation');
  const verdict = detectDictation(DICTATION);
  assert.equal(verdict.likely, true);
  assert.ok(verdict.score >= 2, `expected at least two signals, got ${verdict.signals.join(', ')}`);
});

test('createWork stores the original verbatim and a derived title', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const created = await createWork(db, user, { message: DICTATION, mode: 'explore' });
  assert.ok(created.work, JSON.stringify(created));
  const state = await getWork(db, user, created.work.id);
  assert.equal(state.work.title, 'Writing about long-horizon agent projects');
  assert.equal(state.work.titleSource, 'derived');
  assert.equal(state.work.dictation.likely, true);
  const genesis = state.messages.find((m) => m.kind === 'genesis');
  assert.equal(genesis.text, DICTATION, 'the original message is preserved verbatim');
  assert.ok(typeof state.work.originTextHash === 'string' && state.work.originTextHash.length === 64, 'original text hash is recorded');
  // A normal concise typed request is neither retitled oddly nor flagged dictated.
  const typed = await createWork(db, user, { message: 'Fix the login bug.', mode: 'explore' });
  const typedState = await getWork(db, user, typed.work.id);
  assert.equal(typedState.work.title, 'Fix the login bug');
  assert.equal(typedState.work.dictation.likely, false);
});

test('an explicit title is preserved, the agent can refine a derived one, and a human rename wins', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const explicit = await createWork(db, user, { message: 'A long message about something else entirely', title: 'Chosen title', mode: 'guided' });
  assert.equal(explicit.work.title, 'Chosen title');
  assert.equal(explicit.work.titleSource, 'explicit');

  const created = await createWork(db, user, { message: 'Okay so I want to write about the backup way into my agent machine.', mode: 'explore' });
  assert.equal(created.work.titleSource, 'derived');
  const { actionId, token } = await claimActive(db, created.work.id);
  const refined = await applyAgentResult(db, user, created.work.id, {
    actionId, token, reply: 'Got it.', title: 'The backup way into my agent machine',
  });
  assert.equal(refined.ok, true);
  let state = await getWork(db, user, created.work.id);
  assert.equal(state.work.title, 'The backup way into my agent machine');
  assert.equal(state.work.titleSource, 'agent');
  const genesis = state.messages.find((m) => m.kind === 'genesis');
  assert.equal(genesis.text, 'Okay so I want to write about the backup way into my agent machine.');

  // Agent result on the explicit-titled session cannot overwrite the human's title.
  const { actionId: a2, token: t2 } = await claimActive(db, explicit.work.id);
  await applyAgentResult(db, user, explicit.work.id, {
    actionId: a2, token: t2, reply: 'Plan follows.', plan: { goal: 'g', steps: [{ title: 'One' }] }, title: 'Agent title',
  });
  state = await getWork(db, user, explicit.work.id);
  assert.equal(state.work.title, 'Chosen title');

  // A human rename becomes explicit; a later agent title cannot overwrite it.
  const renamed = await renameWorkTitle(db, user, created.work.id, { title: 'Saved my agent backups' });
  assert.equal(renamed.ok, true);
  state = await getWork(db, user, created.work.id);
  assert.equal(state.work.title, 'Saved my agent backups');
  assert.equal(state.work.titleSource, 'explicit');
});
