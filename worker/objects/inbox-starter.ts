// Starter Inbox content for a new workspace.
//
// Three items, one per outcome, each a real thing a person can act on in the
// workspace they just created. They are examples of the contract, not filler
// invented to show buttons:
//
//   read     — how Inbox and Feed divide the work (informational, nothing to do)
//   execute  — turn on the weekly strategy note (bounded, reversible, internal)
//   work     — decide what the agent should watch first (needs your judgment)
//
// Idempotent by external id: provisioning may retry, and a retry returns the
// existing item instead of creating a second one.

import type { Db } from './repo.ts';
import { createInboxItem, type Principal } from './service.ts';

const ACTOR = 'orbit-onboarding';

export const STARTER_INBOX = Object.freeze([
  {
    externalId: 'starter-welcome',
    type: 'message' as const,
    outcome: 'read',
    label: 'Welcome',
    title: 'How Inbox and Feed divide the work',
    summary: 'Feed is where research and discoveries land. Inbox is only what needs a decision from you.',
    body:
      'Your agent leaves everything it finds in Feed: the market note, the competitor scan, the reading it did '
      + 'overnight. You read it when you want to.\n\n'
      + 'Inbox is narrower on purpose. Something only lands here when it needs you: read it, move it to Work so you '
      + 'and the agent can figure it out together, or — when the action is small, understood and reversible — '
      + 'approve it once and let the agent finish.\n\n'
      + 'Nothing in this Inbox is urgent. Dismiss what you do not need.',
    choices: [] as string[],
  },
  {
    externalId: 'starter-execute',
    type: 'decision' as const,
    outcome: 'execute',
    label: 'One action',
    title: 'Switch on the Monday strategy note',
    summary: 'One bounded, reversible change: the Personal Strategist workflow runs Mondays at 08:00 and leaves a note in Feed.',
    body:
      'This is the smallest useful thing a new workspace can do. It changes one setting, it writes into Feed, and it '
      + 'never sends anything outside your workspace.\n\n'
      + 'If you would rather choose the schedule yourself, move this to Work instead.',
    choices: ['Turn it on'],
    execution: {
      kind: 'enable_workflow_schedule',
      label: 'Switch on the Monday strategy note',
      description: 'Enable the Personal Strategist workflow at Monday 08:00 in this workspace. Reversible from Workflows at any time.',
      reversible: true,
      external: false,
      workflow: 'personal-strategist',
      schedule: '0 8 * * 1',
    },
  },
  {
    externalId: 'starter-guided',
    type: 'decision' as const,
    outcome: 'work',
    label: 'Needs your judgment',
    title: 'Choose what your agent should watch first',
    summary: 'Your agent does not know which part of your work matters yet. This is the conversation that decides it.',
    body: 'Pick an area and the agent will plan how to watch it, then check the plan with you before it starts.',
    choices: ["My product's competitors", 'A project I am writing', 'My calendar and inbox', 'Something else'],
    instruction: 'Name the project or area',
    details: {
      why: 'A workflow pointed at the wrong thing wastes weeks and produces notes you ignore.',
      goal: 'Pick one area worth a recurring look, and agree how often the agent should report.',
      effort: 'One short conversation now; the agent does the rest.',
      expected: 'A scheduled workflow in Feed that is pointed at something you actually care about.',
      next_steps: [
        'Tell the agent which area matters and why.',
        'The agent proposes what it will watch and how often.',
        'You approve the plan before anything runs on a schedule.',
      ],
    },
  },
] as const);

/**
 * Seed the three starter items into a freshly created workspace.
 *
 * Best-effort by contract: provisioning must not fail because an example did not
 * write. Errors are the caller's to log, not the new user's to see.
 */
export async function seedStarterInbox(db: Db, workspaceId: string) {
  const principal: Principal = {
    kind: 'agent', id: ACTOR, workspaceId, scopes: ['inbox:write', 'objects:write'],
  };
  const created: string[] = [];
  for (const spec of STARTER_INBOX) {
    const result: any = await createInboxItem(db, principal, {
      type: spec.type,
      title: spec.title,
      summary: spec.summary,
      body: spec.body,
      choices: [...spec.choices],
      instruction: (spec as any).instruction ?? null,
      details: (spec as any).details ?? null,
      label: spec.label,
      externalId: spec.externalId,
      source: 'onboarding',
      outcome: spec.outcome,
      execution: (spec as any).execution ?? null,
    });
    if (result?.error) throw new Error(`starter ${spec.externalId}: ${result.error}`);
    created.push(result.item.id);
  }
  return created;
}
