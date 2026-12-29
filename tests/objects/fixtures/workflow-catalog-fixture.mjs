// Fixture definitions for the generic workflow-installation machinery tests.
//
// The shipped WORKFLOW_CATALOG is intentionally empty after the Daily Report
// sprint retired the default proactive workflows (see product-consistency tests).
// The state machine, native install enqueueing, adoption and direct-execute
// verification are still real product machinery and are exercised here with
// fixture definitions pushed into the (process-local) catalog array. Node test
// files run in isolated processes, so this never leaks into another test file.

import { WORKFLOW_CATALOG } from '../../../worker/objects/workflow-installations.ts';

export const FIXTURE_DEFINITIONS = [
  {
    definitionId: 'wfdef_personal-strategist',
    skill: 'personal-strategist',
    label: 'Personal Strategist',
    summary: 'Fixture workflow for installation machinery tests.',
    defaultFrequency: 'daily',
    defaultTime: '07:30',
    defaultWeekday: 1,
    destination: 'feed',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'A fixture insight in Feed.',
    example: 'Imagine a fixture example about growing an audience.',
  },
  {
    definitionId: 'wfdef_curiosity-loop',
    skill: 'curiosity-loop',
    label: 'Curiosity',
    summary: 'Fixture workflow for installation machinery tests.',
    defaultFrequency: 'daily',
    defaultTime: '08:00',
    defaultWeekday: 1,
    destination: 'feed',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'A fixture discovery in Feed.',
    example: 'Imagine a fixture example from another field.',
  },
  {
    definitionId: 'wfdef_quick-wins',
    skill: 'quick-wins',
    label: 'Quick Wins',
    summary: 'Fixture workflow for installation machinery tests.',
    defaultFrequency: 'daily',
    defaultTime: '09:00',
    defaultWeekday: 1,
    destination: 'inbox',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'A fixture opportunity in Inbox.',
    example: 'Imagine a fixture example of a customer finding.',
  },
  {
    definitionId: 'wfdef_papercut-finder',
    skill: 'papercut-finder',
    label: 'Papercuts',
    summary: 'Fixture workflow for installation machinery tests.',
    defaultFrequency: 'weekly',
    defaultTime: '09:00',
    defaultWeekday: 1,
    destination: 'inbox',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'A fixture focus fix in Inbox.',
    example: 'Imagine a fixture example of a recurring friction.',
  },
];

/** Populate the process-local catalog for a machinery test (idempotent). */
export function seedWorkflowCatalog() {
  if (WORKFLOW_CATALOG.length === 0) WORKFLOW_CATALOG.push(...FIXTURE_DEFINITIONS);
}

/** Reset the catalog to its shipped (empty) state. */
export function resetWorkflowCatalog() {
  WORKFLOW_CATALOG.length = 0;
}
