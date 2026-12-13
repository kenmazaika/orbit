// Inbox outcomes — the three disposition contract.
//
// One item, three possible endings:
//   read     — informational. Dismiss it. No Work, no execution.
//   work     — needs exploration, planning, collaboration or approval. Carries the
//              item's context into a Guided Work session.
//   execute  — one bounded, low-risk, already-understood action. Authorized here,
//              server-side, and completed without a plan or a second approval.
//
// Everything in this module is authoritative server-side behaviour. The browser
// only names an outcome; it cannot widen what an item authorizes.

import { first, run, stmt, batch, type Db } from './repo.ts';
import { clampText, nowIso, json, MAX_ATTEMPTS, KINDS } from './types.ts';
import {
  closeInboxItem, getInboxItem, getInboxExecution, createInboxExecution, updateInboxExecution,
  updateObject, recordEvent, type Principal,
} from './service.ts';
import { moveInboxToWork } from './work.ts';
import {
  evaluateDirectExecute, normalizeOutcome, OUTCOME_LABELS, INBOX_OUTCOMES,
  type InboxOutcome, type BoundedAction,
} from './inbox-policy.ts';
import {
  installWorkflow, listAgents, resolveWorkflowDefinition, scheduleFromCron, describeSchedule,
  validTimezone,
} from './workflow-installations.ts';

type OutcomeResult = Record<string, any> & { error?: string };

async function sha256Hex(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The action an item presents for direct execution. Read from the stored item, not
 * from the reduced public projection: a proposal's multi-stage markers and extra
 * declarations are exactly what authorization must see. A caller may echo this
 * action, never replace it.
 */
async function declaredAction(db: Db, principal: Principal, objectId: string): Promise<BoundedAction | null> {
  const row = await first(db,
    'SELECT data_json FROM obj_objects WHERE id = ? AND workspace_id = ?', objectId, principal.workspaceId);
  const data = json(row?.data_json, {});
  const proposal = data?.execution;
  return proposal && typeof proposal === 'object' ? proposal : null;
}

function actionMismatch(declared: BoundedAction | null, proposed: any) {
  if (!declared || !proposed || typeof proposed !== 'object') return false;
  const a = String(declared.kind || '') === String(proposed.kind || '');
  const b = String(declared.description || '') === String(proposed.description || '');
  return !(a && b);
}

/** Is the item still open for a new outcome? */
function open(item: any) {
  return !item.outbox && !['closed', 'dismissed', 'outboxed', 'completed'].includes(String(item.status));
}

/**
 * Record one outcome for one Inbox item.
 *
 * Idempotent by construction: the unique (workspace, item, outcome) execution row
 * is created with INSERT OR IGNORE, and the agent action carries a stable
 * idempotency key, so a double click, a retry after a dropped response, or a
 * bridge restart returns the existing record instead of executing twice.
 */
export async function recordInboxOutcome(db: Db, principal: Principal, id: string, input: {
  outcome: string;
  choices?: string[];
  instruction?: string;
  idempotencyKey?: string;
  /** The origin this deployment speaks for; product-emitted links are built from it. */
  baseUrl?: string;
  /** Optional echo of the presented action; a different action is refused. */
  action?: any;
}): Promise<OutcomeResult> {
  const item: any = await getInboxItem(db, principal, id);
  if (!item) return { error: 'not_found' };

  const outcome = normalizeOutcome(input.outcome);
  if (!outcome) return { error: 'unknown_outcome', allowed: [...INBOX_OUTCOMES] };

  // An item that declares an outcome this release does not know is read-only.
  // Dismissing stays possible; anything that would act is refused, not guessed.
  if (item.read_only && outcome !== 'read') {
    return {
      error: 'read_only', status: 409,
      reason: 'unknown_disposition',
      declared_outcome: item.declared_outcome,
      message: 'This item was created with an outcome this version does not support, so it can only be marked read.',
    };
  }

  if (outcome === 'read') return recordRead(db, principal, item);
  if (outcome === 'work') return recordWork(db, principal, item, input);
  return recordExecute(db, principal, item, input);
}

// ------------------------------------------------------------------- read ---

async function recordRead(db: Db, principal: Principal, item: any) {
  const existing = await getInboxExecution(db, principal, item.object_id, 'read');
  if (existing && existing.status === 'succeeded') {
    return { ok: true, duplicate: true, outcome: 'read', execution: { id: existing.id, status: existing.status } };
  }
  // A failed direct execution is never silently swallowed by a read: the item
  // leaves the list, the record stays, and the outbox entry says so.
  const failed = await first(db,
    `SELECT id, status, error FROM obj_inbox_executions
      WHERE workspace_id = ? AND object_id = ? AND outcome = 'execute' AND status = 'failed'`,
    principal.workspaceId, item.object_id);
  if (failed) {
    await updateInboxExecution(db, principal, failed.id, { error: failed.error || 'Execution failed' });
    await recordEvent(db, principal, {
      objectId: item.object_id, type: 'inbox.read_with_failed_execution',
      payload: { execution_id: failed.id },
    });
  }
  const { row } = await createInboxExecution(db, principal, {
    objectId: item.object_id, outcome: 'read', status: 'succeeded',
    result: { disposition: 'read', failed_execution_id: failed?.id || null },
  });
  if (open(item)) {
    await closeInboxItem(db, principal, item.object_id, 'dismissed');
    await run(db,
      `UPDATE obj_objects SET data_json = json_set(data_json, '$.outcome', 'read') WHERE id = ? AND workspace_id = ?`,
      item.object_id, principal.workspaceId);
  }
  return {
    ok: true, duplicate: false, outcome: 'read', execution: { id: row.id, status: 'succeeded' },
    failed_execution_id: failed?.id || null,
  };
}

// ------------------------------------------------------------------- work ---

async function recordWork(db: Db, principal: Principal, item: any, input: { choices?: string[]; instruction?: string; baseUrl?: string }) {
  if (item.work_id) {
    return { ok: true, duplicate: true, outcome: 'work', workId: item.work_id, execution: item.execution };
  }
  if (!open(item)) return { error: 'not_actionable', status: 409 };
  const moved: any = await moveInboxToWork(db, principal, item.object_id, {
    choices: input.choices, instruction: input.instruction, baseUrl: input.baseUrl,
  });
  if (moved?.error) return { error: moved.error, status: moved.error === 'not_found' ? 404 : 409 };
  const { row } = await createInboxExecution(db, principal, {
    objectId: item.object_id, outcome: 'work', status: 'succeeded',
    result: { work_id: moved.workId },
  });
  if (row && row.status !== 'succeeded') {
    await updateInboxExecution(db, principal, row.id, {
      status: 'succeeded', completedAt: nowIso(), result: { work_id: moved.workId },
    });
  }
  return {
    ok: true, duplicate: false, outcome: 'work', workId: moved.workId, reused: Boolean(moved.reused),
    execution: row ? { id: row.id, status: 'succeeded' } : null,
  };
}

// ---------------------------------------------------------------- execute ---

// ---------------------------------------------------------------------------
// Server-applied bounded actions.
//
// A direct execution is authorized here and promised as finished without a plan
// or a second approval. Some bounded actions change Orbit's own desired state —
// `enable_workflow_schedule` turns a workflow on for the workspace — and for those
// the server is the only component that can both authorize and apply the change.
// Handing them to the agent instead made the promise unsatisfiable: every
// workflow-installation route refuses an agent credential (`human_only`), so the
// item could never be completed by any route the agent has.
//
// The registry is deliberately closed. Only a kind listed here is applied by the
// server, using the action stored on the item (never a caller's echo), after
// `evaluateDirectExecute` has already proven it bounded, reversible and internal.
// Every other kind keeps the existing contract: queued for the agent to perform.
// ---------------------------------------------------------------------------

export const DIRECT_EXECUTE_POLICY = 'orbit.inbox_direct_execute/v1';

type ApplyResult =
  | { ok: true; applied: Record<string, any> }
  | { ok: false; code: string; message: string };

type Applier = (db: Db, principal: Principal, action: BoundedAction) => Promise<ApplyResult>;

/**
 * Which agent performs the install. An action may name one; otherwise the answer
 * is only unambiguous when the workspace has exactly one runner. Guessing between
 * connected agents would install someone else's schedule, so it refuses instead.
 */
async function runnerForAction(db: Db, principal: Principal, action: BoundedAction):
  Promise<{ runnerId: string } | { error: string; message: string }> {
  const explicit = String(action.runnerId || action.runner_id || action.runner || '').trim();
  const agents = await listAgents(db, principal.workspaceId);
  if (explicit) {
    const known = agents.find((a) => a.id === explicit);
    return known
      ? { runnerId: known.id }
      : { error: 'runner_unknown', message: `The approved action names an agent this workspace does not know (${explicit}).` };
  }
  const connected = agents.filter((a) => a.connected);
  if (connected.length === 1) return { runnerId: connected[0].id };
  if (agents.length === 1) return { runnerId: agents[0].id };
  if (agents.length === 0) {
    return { error: 'agent_required', message: 'No agent has connected to this workspace yet, so the schedule has nowhere to run.' };
  }
  return { error: 'runner_required', message: 'More than one agent is connected to this workspace, so this action needs a person to choose which one runs it. Move it to Work.' };
}

/**
 * `enable_workflow_schedule`: turn one shipped workflow on for the workspace at
 * exactly the schedule the item presented. This writes Orbit's desired state and
 * queues the native install for the runner — the same server path a person uses,
 * with the click on "Do it now" as the authorization.
 */
async function applyEnableWorkflowSchedule(db: Db, principal: Principal, action: BoundedAction): Promise<ApplyResult> {
  const ref = String(action.workflow ?? action.definitionId ?? action.definition_id ?? '').trim();
  const def = resolveWorkflowDefinition(ref);
  if (!def) {
    return {
      ok: false, code: 'unknown_workflow',
      message: `The approved action names a workflow this release does not know (${ref || 'none'}). Nothing was changed.`,
    };
  }

  // The schedule the item presented. An explicit field wins over the cron, but a
  // cron that cannot be expressed exactly is refused rather than approximated:
  // installing a *different* schedule is not applying the approved action.
  const cron = String(action.schedule || action.cron || '').trim();
  const fromCron = cron ? scheduleFromCron(cron) : null;
  if (cron && !fromCron) {
    return {
      ok: false, code: 'unsupported_schedule',
      message: `The approved schedule (${cron}) cannot be expressed exactly by this workflow, so nothing was installed. Set it up from Workflows instead.`,
    };
  }
  const declaredFrequency = action.frequency === 'daily' || action.frequency === 'weekly' ? action.frequency : null;
  const frequency = declaredFrequency || fromCron?.frequency || def.defaultFrequency;
  const declaredTime = String(action.time || '').trim();
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(declaredTime) ? declaredTime : fromCron?.time || def.defaultTime;
  const declaredWeekday = Number(action.weekday);
  const weekday = Number.isInteger(declaredWeekday) && declaredWeekday >= 0 && declaredWeekday <= 6
    ? declaredWeekday
    : fromCron?.weekday ?? def.defaultWeekday;
  const timezone = String(action.timezone || 'UTC').trim();
  if (!validTimezone(timezone)) {
    return { ok: false, code: 'invalid_timezone', message: `The approved action names an invalid timezone (${timezone}). Nothing was changed.` };
  }

  const runner = await runnerForAction(db, principal, action);
  if ('error' in runner) return { ok: false, code: runner.error, message: runner.message };

  const desired = {
    frequency, weekday, time, timezone, focus: '',
    destination: def.destination, paused: false, removed: false, conflictDecision: null,
  };
  const installed = await installWorkflow(db, principal, {
    definitionId: def.definitionId,
    runnerId: runner.runnerId,
    installKey: 'default',
    desired,
    authorizationPolicy: DIRECT_EXECUTE_POLICY,
    authorizedBy: principal.id,
    // The install request waits in the agent's queue; the runner does not have to
    // be online at the moment the person clicks.
    requireConnected: false,
  });
  if (!installed.ok) {
    const message = installed.error === 'already_installed'
      ? `A different schedule for ${def.label} is already set up for that agent, so the approved change was not applied. Open Workflows to change it.`
      : installed.message || `The workflow could not be switched on (${installed.error}). Nothing was changed.`;
    return { ok: false, code: installed.error, message };
  }
  return {
    ok: true,
    applied: {
      installation_id: installed.installation.id,
      workflow: def.definitionId,
      workflow_label: def.label,
      runner_id: runner.runnerId,
      schedule: installed.installation.schedule || describeSchedule(desired),
      installation_status: installed.installation.status,
      duplicate: installed.duplicate,
    },
  };
}

const SERVER_APPLIERS: Record<string, Applier> = {
  enable_workflow_schedule: applyEnableWorkflowSchedule,
};

function serverApplier(kind: unknown): Applier | null {
  const key = String(kind || '');
  return Object.prototype.hasOwnProperty.call(SERVER_APPLIERS, key) ? SERVER_APPLIERS[key] : null;
}

/**
 * Apply an authorized bounded action server-side and record exactly what happened.
 * Success is decided by the effect the applier read back, never by a reply.
 */
async function applyExecute(db: Db, principal: Principal, item: any, action: BoundedAction,
  actionHash: string, applier: Applier, opts: { existing: any; retrying: boolean }): Promise<OutcomeResult> {
  const policy = { allowed: true, checked_at: nowIso(), applied_by: 'server' };
  const { row } = await createInboxExecution(db, principal, {
    objectId: item.object_id, outcome: 'execute', status: 'queued',
    boundedAction: action, actionHash, policy,
  });
  // One application is one attempt, so a repeatedly failing action is bounded by
  // the same max_attempts a queued execution is, and the Retry control stops
  // offering what has already been refused five times. A failed attempt is
  // retried in place, on the same record.
  await updateInboxExecution(db, principal, row.id, {
    status: 'queued', error: null, completedAt: null, policy,
    attempt: Number(row.attempt || 0) + 1,
  });

  const applied = await applier(db, principal, action);
  if (!applied.ok) {
    const failed = await updateInboxExecution(db, principal, row.id, {
      status: 'failed', error: clampText(applied.message, 800), completedAt: nowIso(),
      result: { action_hash: actionHash, applied: false, code: applied.code },
    });
    await recordEvent(db, principal, {
      objectId: item.object_id, type: 'inbox.execution_failed',
      payload: { execution_id: row.id, code: applied.code, action_hash: actionHash, attempt: opts.existing ? 'retry' : 'first' },
    });
    return {
      error: 'execution_failed', status: 409, code: applied.code,
      message: applied.message, execution: execSummary(failed),
    };
  }

  const at = nowIso();
  const result = { action_hash: actionHash, applied_by: 'server', ...applied.applied };
  await updateInboxExecution(db, principal, row.id, {
    status: 'succeeded', completedAt: at, error: null, result,
  });
  // Read *and* executed in one record, exactly as a completed agent execution did.
  await updateObject(db, principal, item.object_id, {
    status: 'completed',
    data: {
      outbox: true, completed_at: at, outcome: 'execute',
      disposition: `Executed: ${clampText(String(action.label || item.title || 'action'), 300)}`,
    },
  });
  await recordEvent(db, principal, {
    objectId: item.object_id, type: 'inbox.executed',
    payload: {
      execution_id: row.id, applied_by: 'server', action_hash: actionHash,
      installation_id: applied.applied.installation_id || null,
    },
  });
  await createInboxExecution(db, principal, {
    objectId: item.object_id, outcome: 'read', status: 'succeeded',
    actorId: principal.id, actorKind: 'system',
    result: { via: 'execute', execution_id: row.id },
  });
  return {
    ok: true, duplicate: false, outcome: 'execute', applied: applied.applied,
    execution: execSummary(await getInboxExecution(db, principal, item.object_id, 'execute')),
  };
}


async function recordExecute(db: Db, principal: Principal, item: any, input: {
  instruction?: string; idempotencyKey?: string; action?: any;
}) {
  const action = await declaredAction(db, principal, item.object_id);
  const existing = await getInboxExecution(db, principal, item.object_id, 'execute');

  if (existing && ['queued', 'running'].includes(String(existing.status))) {
    return { ok: true, duplicate: true, outcome: 'execute', execution: execSummary(existing) };
  }
  if (existing && existing.status === 'succeeded') {
    return { ok: true, duplicate: true, outcome: 'execute', execution: execSummary(existing) };
  }
  if (!action) return { error: 'no_execution_proposed', status: 409 };
  if (actionMismatch(action, input.action)) {
    return {
      error: 'action_mismatch', status: 409,
      message: 'Direct execution authorizes only the action this item presented.',
    };
  }

  // Authorization runs here, on the server, over the presented action and the
  // item headline. The agent's own risk label is never consulted.
  const verdict = evaluateDirectExecute({ action, title: item.title });
  if (!verdict.allowed) {
    const written = await createInboxExecution(db, principal, {
      objectId: item.object_id, outcome: 'execute', status: 'denied',
      boundedAction: action, policy: verdict, error: verdict.message,
    });
    await updateInboxExecution(db, principal, written.row.id, { policy: verdict, error: verdict.message, completedAt: nowIso() });
    await recordEvent(db, principal, {
      objectId: item.object_id, type: 'inbox.execution_denied',
      payload: { reasons: verdict.reasons, code: verdict.code },
    });
    return {
      error: 'escalate_to_work', status: 409, code: verdict.code,
      reasons: verdict.reasons, message: verdict.message, suggested_outcome: 'work',
      execution: execSummary(written.row),
    };
  }

  // A failed execution is retryable; a terminal item is not reopened by a retry
  // unless its recorded execution is the thing that failed.
  const retrying = existing && existing.status === 'failed';
  if (!open(item) && !retrying) return { error: 'not_actionable', status: 409 };

  const actionHash = await sha256Hex(verdict.actionHashInput);

  // A bounded action the server can apply itself is applied here, under the same
  // authorization, and finished before the person's click returns. Its execution
  // is succeeded only because the applier read the effect back.
  const applier = serverApplier(action.kind);
  if (applier) return applyExecute(db, principal, item, action, actionHash, applier, { existing, retrying });

  const { row, created } = await createInboxExecution(db, principal, {
    objectId: item.object_id, outcome: 'execute', status: 'queued',
    boundedAction: action, actionHash, policy: { allowed: true, checked_at: nowIso() },
  });
  if (!created) {
    if (['queued', 'running', 'succeeded'].includes(String(row.status))) {
      // Another click won the race. Its record is the one that executes.
      return { ok: true, duplicate: true, outcome: 'execute', execution: execSummary(row) };
    }
    if (row.status === 'denied') {
      const policy = json(row.policy_json, {});
      return {
        error: 'escalate_to_work', status: 409, code: 'direct_execute_denied',
        reasons: policy.reasons || [], message: row.error || 'This action needs Guided Work.',
        suggested_outcome: 'work', execution: execSummary(row),
      };
    }
    // A failed record is retried in place: same record, next attempt.
    await updateInboxExecution(db, principal, row.id, {
      status: 'queued', error: null, completedAt: null,
      policy: { allowed: true, checked_at: nowIso() },
    });
  }

  // The retry attempt number must be greater than every attempt already queued,
  // not just every attempt that started. `existing.attempt` counts attempts that
  // were claimed; an attempt that failed before a bridge claimed it (a queue error,
  // an expired lease swept as failed) leaves `attempt` at 0 while its action row
  // still holds the derived id. Retrying from 0 therefore regenerated attempt 1's
  // id and hit the UNIQUE primary key (D2). A retry is never attempt 1, and it is
  // always past the highest attempt row this execution already queued.
  const queuedAttempts = retrying
    ? Number((await first(db,
      `SELECT COUNT(*) n FROM obj_agent_actions
        WHERE workspace_id = ? AND object_id = ? AND action = 'inbox.decision'`,
      principal.workspaceId, item.object_id))?.n || 0)
    : 0;
  const attempt = retrying
    ? Math.max(Number(existing.attempt || 0) + 1, queuedAttempts + 1, 2)
    : 1;
  const actionId = `action_inbox_exec_${item.object_id}${attempt > 1 ? `_r${attempt}` : ''}`;
  const idemKey = retrying
    ? `inbox:${item.object_id}:execute:r${attempt}`
    : `inbox:${item.object_id}:execute`;
  const at = nowIso();
  try {
    await batch(db, [
      stmt(db, `INSERT INTO obj_agent_actions
        (id, workspace_id, object_id, agent, action, status, idempotency_key, input_json,
         created_at, request_kind, max_attempts)
        VALUES (?, ?, ?, 'bridge', 'inbox.decision', 'pending', ?, ?, ?, 'inbox.execute', ?)
        ON CONFLICT(workspace_id, idempotency_key) DO NOTHING`,
        actionId, principal.workspaceId, item.object_id, idemKey,
        JSON.stringify({
          outcome: 'execute',
          execution_id: row.id,
          bounded_action: action,
          action_hash: actionHash,
          // The bridge's existing inbox prompt reads choices + instruction; these
          // carry exactly the approved action and nothing wider.
          choices: [String(action.label || item.title)],
          instruction: String(action.description || ''),
          object_id: item.object_id,
        }),
        at, MAX_ATTEMPTS),
      stmt(db, `UPDATE obj_objects SET status = 'submitted',
          data_json = json_set(data_json, '$.submitted_at', ?,
            '$.outcome', 'execute', '$.execution_failed', 0), updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
        at, at, item.object_id, principal.workspaceId),
      stmt(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
        VALUES (?, ?, ?, 'inbox.execution_queued', ?, ?, ?)`,
        `event_exec_${row.id}_${attempt}`, principal.workspaceId, item.object_id, principal.id,
        JSON.stringify({ execution_id: row.id, action_id: actionId, attempt, action_hash: actionHash }), at),
    ]);
  } catch (e: any) {
    await updateInboxExecution(db, principal, row.id, {
      status: 'failed', error: clampText(`Could not queue the execution: ${e?.message || e}`, 800), completedAt: nowIso(),
    });
    return { error: 'queue_failed', status: 500, message: 'The action could not be queued. Nothing was executed.' };
  }
  await updateInboxExecution(db, principal, row.id, { actionId, attempt: attempt - 1, result: { queued_at: at } });
  return {
    ok: true, duplicate: false, outcome: 'execute', actionId, attempt,
    execution: execSummary(await getInboxExecution(db, principal, item.object_id, 'execute')),
  };
}

function execSummary(row: any) {
  if (!row) return null;
  return {
    id: row.id, status: row.status, attempt: Number(row.attempt || 0),
    max_attempts: Number(row.max_attempts || MAX_ATTEMPTS),
    action_id: row.action_id || null, error: row.error || null,
  };
}

/** Label an outcome for the API/UI without duplicating copy. */
export function outcomeLabel(outcome: InboxOutcome) {
  return OUTCOME_LABELS[outcome];
}

export const INBOX_OUTCOME_KINDS = KINDS;
