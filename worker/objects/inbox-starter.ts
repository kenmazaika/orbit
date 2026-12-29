// Starter Inbox content for a new workspace.
//
// Two items that introduce the product a new person actually receives: the
// Daily Report, and how to add something to track in one sentence. They are
// onboarding copy, not filler invented to show buttons:
//
//   read  — how the Daily Report, Feed and Inbox fit together (nothing to do)
//   work  — add something to track in your own words (needs your judgment)
//
// The former "switch on a proactive workflow" starter item is gone: Orbit no
// longer provisions default proactive workflows, and a fresh Inbox must never
// point at one.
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
    title: 'Your Daily Report',
    summary: 'A short report each morning on the numbers you asked your agent to watch.',
    body:
      'Your Daily Report is the first thing to open in Orbit. It shows the numbers you chose to keep an eye on, '
      + 'what changed, and anything that needs your attention. It lives in your Feed and under Daily report in the menu.\n\n'
      + 'Feed is where reports and discoveries land, so you can read them when you want to. Inbox is narrower on purpose: '
      + 'something only lands here when it needs you.\n\n'
      + 'Nothing in this Inbox is urgent. Dismiss what you do not need.',
    choices: [] as string[],
  },
  {
    externalId: 'starter-daily-report',
    type: 'decision' as const,
    outcome: 'work',
    label: 'Add something to track',
    title: 'Add something to track',
    summary: 'Say what you want to keep an eye on — one sentence in plain words is enough.',
    body:
      'Your Daily Report starts with one sentence from you. Open Daily report and choose Add something to track, '
      + 'or just tell your agent what you want to watch.\n\n'
      + 'Your agent checks what it can measure, tells you what it found and anything it needs from you, and your first '
      + 'report arrives the next morning. You can add, pause or retire anything later.',
    choices: ['Your newsletter', "A book's sales", "A website's traffic", 'A social audience'],
    instruction: 'Say what you want to keep an eye on',
    details: {
      why: 'A report is only useful when it watches the numbers you actually care about.',
      goal: 'Name one thing to watch in your own words; your agent turns it into measurable numbers.',
      effort: 'One sentence now. Your agent does the rest.',
      expected: 'A tracked group in Orbit and a first Daily Report the next morning.',
      next_steps: [
        'Open Daily report and choose Add something to track.',
        'Say what you want to keep an eye on in plain words.',
        'Your agent checks what it can measure and sets it up.',
      ],
    },
  },
] as const);

/**
 * Seed the starter items into a freshly created workspace.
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
      execution: null,
    });
    if (result?.error) throw new Error(`starter ${spec.externalId}: ${result.error}`);
    created.push(result.item.id);
  }
  return created;
}
