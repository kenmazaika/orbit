import React from 'react';
import { Link } from 'react-router-dom';
import { useCopy } from '../workflow-ui';

const PROMPT = `Turn this into a recurring workflow for me.

The work: <describe the thing you want done>
What counts as useful: <what to report, and what to skip>
Where it should go: Feed (worth knowing) or Inbox (needs my decision)
How often: daily or weekly
Time and timezone: <e.g. 8:00 AM, America/Los_Angeles>

Write this as a skill you can run on a schedule, install it in your own scheduler, and bring the results to Orbit.
Tell me the schedule you actually installed and the next time it will run. Do not create a second copy if one already exists.`;

const EXAMPLES = [
  {
    title: 'Watch three competitors’ release notes',
    detail: 'Daily · Feed. Reports only what changed and what it means; stays quiet when nothing did.',
  },
  {
    title: 'Scan the week’s support tickets for one recurring theme',
    detail: 'Weekly · Inbox. Brings the pattern and three representative tickets, and asks whether to act.',
  },
  {
    title: 'Review every new draft for unsupported claims',
    detail: 'On demand, plus a weekly sweep of open drafts · Inbox. Flags only claims a reader would have to verify.',
  },
];

/* A setup guide, not a visual builder. The steps mirror what the product does
   for the four shipped workflows, so a custom workflow registers the same
   identity and provenance. */

export default function WorkflowGuide() {
  const [copied, copy] = useCopy();
  return <div className="wf-wrap wf-guide">
    <Link className="wf-back" to="/workflows">← Workflows</Link>
    <h1>Teach your agent a new recurring workflow</h1>
    <p className="wf-lede">
      A custom workflow is a skill your agent already knows how to run, plus a schedule and a place to put
      what it finds. You describe the work once; your agent installs it and reports back what it actually scheduled.
    </p>

    <h2>Four steps</h2>
    <ol>
      <li><b>Choose the work.</b> Pick something you already ask your agent to do — reviewing a draft, watching a
        competitor, reading a week of tickets — and that is worth repeating.</li>
      <li><b>Say what useful means.</b> Name what should be reported, what should be skipped, and where it belongs:
        Feed for things worth knowing, Inbox for things that need a decision.</li>
      <li><b>Give it a rhythm.</b> Pick daily or weekly, a time, and a timezone. Your agent’s scheduler is the one
        that runs it, so ask it to confirm the schedule it actually installed.</li>
      <li><b>Bring it into Orbit.</b> Ask your agent to register the workflow here. Orbit stores the identity and
        schedule, then shows the agent’s own confirmation — not a claim that setup worked.</li>
    </ol>

    <h2>The prompt to give your agent</h2>
    <p>Paste this into your agent conversation and replace the bracketed parts. It asks for the same things the
      built-in setup flow does, including a report of what was really scheduled.</p>
    <div className="wf-prompt-bar">
      <span>Copyable prompt</span>
      <button className="wf-btn quiet small" type="button" onClick={() => copy(PROMPT)}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
    <pre className="wf-prompt">{PROMPT}</pre>

    <h2>Examples</h2>
    {EXAMPLES.map((e) => <div className="wf-example" key={e.title}>
      <b>{e.title}</b>
      <span>{e.detail}</span>
    </div>)}

    <h2>What Orbit records</h2>
    <p>When your agent registers the workflow, Orbit keeps three identifiers so the work is never confused with
      something else:</p>
    <ul>
      <li><b>Workflow identity</b> — a stable id derived from the skill’s name, so the same workflow stays the same
        workflow across upgrades.</li>
      <li><b>Installation identity</b> — a stable id for this workflow, this agent, and this workspace. Setting it up
        twice resolves to the same installation instead of a second schedule.</li>
      <li><b>Runtime job id</b> — the scheduler’s own id for the native job, reported by the agent. Orbit uses it to
        verify, pause, edit and remove only the job this workflow installed.</li>
    </ul>
    <p>Results carry the same identity, so Orbit can show what ran, when, and which installation produced it.
      If the agent reports a schedule that differs from the one you chose, Orbit shows the disagreement instead of
      calling the workflow active.</p>

    <h2>What this guide is not</h2>
    <p>There is no visual builder, no marketplace and no submission process. A custom workflow is a conversation
      with your own agent; Orbit keeps the configuration and the verified execution state.</p>
    <p><Link className="wf-link" to="/workflows">Back to workflows</Link></p>
  </div>;
}
