// The bridge prompt for an Execute task session, and the `continue` pass-through.
//
// A routing mode that stops at the server is not a routing mode: the agent has to
// be told what "Execute task" authorized (begin now, no plan to approve, no repeat
// confirmation) and what it never authorized (external, irreversible or elevated
// actions still stop for explicit approval). And when the agent asks for another
// turn, the field the prompt has always named has to reach the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkPrompt, parseWorkResult } from '../../bin/orbit-bridge.mjs';

const SOURCE = `# Inbox → Work: Fix the broken link on the blog

Source Inbox item: ib_123
Chosen Work mode: Execute task

## Original item
The crawl found a 404 on /posts/attention-is-the-bottleneck.

## Working agreement
This is an explicit Execute task: the person chose it and initiated it, which is authorization to begin the requested task now, within the existing safety and permission boundaries.
Begin immediately. Do not open an exploratory conversation, do not propose a plan for approval.
Anything external still requires explicit human approval at the normal checkpoint.`;

function state(overrides = {}) {
  return {
    work: {
      id: 'work_exec000001', title: 'Fix the broken link on the blog', state: 'working', mode: 'execute',
      goal: 'Fix the broken link on the blog',
      genesis: { type: 'inbox', ref: 'ib_123', title: 'Fix the broken link on the blog', url: 'https://orbit.test/inbox/', snapshot: SOURCE },
      ...overrides.work,
    },
    messages: [{ role: 'system', kind: 'genesis', text: SOURCE }],
    ...overrides.top,
  };
}

test('an execute-mode session is told to begin now, with no plan gate', () => {
  const prompt = buildWorkPrompt(state(), 'execute');
  assert.match(prompt, /EXECUTE TASK/);
  assert.match(prompt, /chose "Execute task" for this item: that choice is authorization to begin/);
  assert.match(prompt, /Begin the requested task now/);
  assert.match(prompt, /Do not open with exploratory questions, do not propose a plan for approval/);
  assert.match(prompt, /do not wait for a second instruction/);
  // The Inbox item's own context travels in the prompt source, verbatim.
  assert.match(prompt, /The crawl found a 404 on \/posts\/attention-is-the-bottleneck/);
  assert.match(prompt, /Mode: execute \(authorized to start\)/);
});

test('an execute-mode prompt never asks for the preparation plan the guided loop requires', () => {
  const prompt = buildWorkPrompt(state(), 'execute');
  assert.equal(prompt.includes('YOUR TASK — PREPARATION'), false);
  assert.equal(prompt.includes('A plan of 2-5 steps'), false);
  assert.equal(prompt.includes('Carry the accepted plan forward'), false);
});

test('the meaningful approval boundaries are still named in the execute prompt', () => {
  const prompt = buildWorkPrompt(state(), 'execute');
  assert.match(prompt, /still needs Ken's explicit approval at the normal checkpoint/);
  assert.match(prompt, /sending messages\/email, posting or publishing/);
  assert.match(prompt, /deleting data, deploying to production/);
  assert.match(prompt, /interaction of type "authorization"/);
  assert.match(prompt, /ask ONE concise question/);
});

test('a guided plan turn still gets the preparation prompt (unchanged)', () => {
  const guided = state({ work: { mode: 'guided', state: 'preparing' } });
  const prompt = buildWorkPrompt(guided, 'plan');
  assert.match(prompt, /YOUR TASK — PREPARATION/);
  assert.match(prompt, /A plan of 2-5 steps/);
  assert.equal(prompt.includes('EXECUTE TASK'), false);
});

test('a guided execution turn keeps the accepted-plan prompt', () => {
  const guided = state({ work: { mode: 'guided', state: 'working' } });
  const prompt = buildWorkPrompt(guided, 'execute');
  assert.match(prompt, /Carry the accepted plan forward/);
  assert.equal(prompt.includes('chose "Execute task" for this item'), false);
  assert.equal(prompt.includes('YOUR TASK — EXECUTE TASK'), false);
});

test('parseWorkResult passes the agent\'s continue request and its fields through', () => {
  const raw = JSON.stringify({
    reply: 'Archived both duplicates; verifying now.',
    plan: null,
    interaction: null,
    result: null,
    continue: true,
    state: 'working',
  });
  const parsed = parseWorkResult(raw);
  assert.equal(parsed.continue, true);
  assert.equal(parsed.state, 'working');
  const quiet = parseWorkResult(JSON.stringify({ reply: 'Done.', state: 'completed' }));
  assert.equal(quiet.continue, false);
  // A non-boolean is not coerced into a continuation.
  assert.equal(parseWorkResult(JSON.stringify({ reply: 'Done.', continue: 'yes' })).continue, false);
});
