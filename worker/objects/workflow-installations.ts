// WF-1 workflow installations — desired configuration, observed evidence,
// reconciliation, and the setup/management HTTP surface.
//
// Orbit owns the desired configuration and presents only what the connected
// agent has actually confirmed. The agent owns execution through its runtime's
// native scheduler; Orbit never writes those stores itself and never computes a
// next-execution time. A workflow is `active` only when the agent reported both
// the skill and an enabled, matching native schedule.
//
// Contracts: CONTRACTS.md §6 (WF-1 orbit.workflow_identity/v1).
// Schema: migrations/objects/0022_workflow_provenance.sql (obj_workflow_installations).

import { first, all, run, type Db } from './repo.ts';
import { nowIso, sha256 } from './types.ts';
import { createAction, recordEvent, type Principal } from './service.ts';

const ok = (data: any, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = (code: string, status = 400, extra: any = {}) => ok({ error: code, ...extra }, status);

// An observation is trusted for 15 minutes. The bridge reports on install/verify
// and on each reconcile request; an older observation is shown as evidence but is
// never used to claim `active`, because the native schedule may have changed since.
export const EVIDENCE_TTL_MS = 15 * 60 * 1000;
// A runner that has not authenticated within 10 minutes is not "connected".
export const AGENT_TTL_MS = 10 * 60 * 1000;

export const AUTHORIZATION_POLICY = 'orbit.workflow_authorization/v1';
export const AUTHORIZATION_TEXT =
  'I authorize my agent to run this workflow on the schedule above. ' +
  'It uses my agent’s configured model and may incur usage.';

// Adoption is a different relationship from installation, and the product says so
// in its own words. Installed work is created and owned by Orbit. Adopted work was
// already scheduled by the person; Orbit only registers it, reads it, and reports
// it. Nothing about the native schedule is created, retimed, renamed or removed.
export const ADOPTION_POLICY = 'orbit.workflow_adoption/v1';
export const ADOPTION_TEXT =
  'This registers a recurring job you already scheduled. Orbit will not create, ' +
  'change, pause or delete that job, and it keeps running on its own schedule. ' +
  'Orbit can show it alongside your other workflows, report its runs, and pause or ' +
  'unregister its own record — never your schedule.';

export type WorkflowDefinition = {
  definitionId: string;
  skill: string;
  label: string;
  summary: string;
  defaultFrequency: 'daily' | 'weekly';
  defaultTime: string;
  defaultWeekday: number;
  destination: 'feed' | 'inbox';
  resultKind: string;
  runtimeWorkflow: 'explore' | 'artifact';
  // Discovery copy shown on the workflow detail page. It lives with the
  // definition so the library and the detail page can never disagree about
  // what a workflow produces; `example` is optional and only rendered when set.
  outcome: string;
  example?: string;
};

// Product copy for the four shipped workflows. This is discovery copy, not the
// skill catalog: `obj_workflows` remains the synchronized truth about what the
// agent has installed. Workstream A owns the skill packages themselves.
export const WORKFLOW_CATALOG: WorkflowDefinition[] = [
  {
    definitionId: 'wfdef_personal-strategist',
    skill: 'personal-strategist',
    label: 'Personal Strategist',
    summary: 'A fresh perspective on what matters to you — insight that could change how you think about your goals, including the ones you have been neglecting.',
    defaultFrequency: 'daily',
    defaultTime: '07:30',
    defaultWeekday: 1,
    destination: 'feed',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'An insight in your private Feed, grounded in what you are trying to accomplish. No decision required.',
    example: '“Imagine discovering an overlooked way to grow your audience, backed by research you did not have to do yourself.”',
  },
  {
    definitionId: 'wfdef_curiosity-loop',
    skill: 'curiosity-loop',
    label: 'Curiosity',
    summary: 'Inspiration from outside your bubble — concrete examples from other fields that share something with your own ambitions.',
    defaultFrequency: 'daily',
    defaultTime: '08:00',
    defaultWeekday: 1,
    destination: 'feed',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'A short discovery with real examples and links, in your private Feed. No decision required.',
    example: '“Writing a tech blog? Here is how an independent zine turned readers into contributors.”',
  },
  {
    definitionId: 'wfdef_quick-wins',
    skill: 'quick-wins',
    label: 'Quick Wins',
    summary: 'Opportunities you wouldn’t have thought of, with as much of the work as possible already underway.',
    defaultFrequency: 'daily',
    defaultTime: '09:00',
    defaultWeekday: 1,
    destination: 'inbox',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'An opportunity in Inbox explaining what is ready and what remains for you. Move it to Work to continue.',
    example: '“An interested early user hit a real onboarding failure. Your agent investigated it and prepared a follow-up for when the product is ready.”',
  },
  {
    definitionId: 'wfdef_papercut-finder',
    skill: 'papercut-finder',
    label: 'Papercuts',
    summary: 'Make working with your agent a little better every week — recurring friction, traced to its root cause.',
    defaultFrequency: 'weekly',
    defaultTime: '09:00',
    defaultWeekday: 1,
    destination: 'inbox',
    resultKind: 'other',
    runtimeWorkflow: 'explore',
    outcome: 'A focused fix for one recurring problem in Inbox, with the evidence behind it. Move it to Work when you want it fixed.',
    example: '“A missing command has forced the agent to recover across six separate sessions. One environment fix removes the whole pattern.”',
  },
];

export function findDefinition(definitionId: string): WorkflowDefinition | null {
  return WORKFLOW_CATALOG.find((d) => d.definitionId === definitionId) || null;
}

const INSTALL_KEY_RE = /^[a-z0-9._-]{1,32}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseJson(raw: any, fallback: any = {}) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '')); } catch { return fallback; }
}

function clean(value: any, max: number) {
  return String(value ?? '').trim().slice(0, max);
}

export function validTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function timeLabel(time: string): string {
  const [h, m] = time.split(':').map(Number);
  const suffix = h < 12 ? 'AM' : 'PM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
}

/** Describe the common cron shapes the four workflows emit, so a mismatch is
 *  readable copy rather than a raw expression. Unknown shapes stay verbatim. */
function cronDescription(expr: string | null): string {
  if (!expr) return 'an unknown schedule';
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts;
  if (!/^\d{1,2}$/.test(min) || !/^\d{1,2}$/.test(hour)) return expr;
  const at = timeLabel(`${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`);
  if (dom === '*' && mon === '*' && dow === '*') return `every day at ${at}`;
  if (dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `every ${DAY_NAMES[Number(dow)]} at ${at}`;
  return expr;
}

/** The native cron expression for a desired configuration. Runtime-reported
 *  next execution remains authoritative; this only expresses the request. */
export function desiredCron(desired: any): string {
  const [h, m] = String(desired.time || '07:30').split(':').map(Number);
  if (desired.frequency === 'weekly') {
    return `${m} ${h} * * ${Number(desired.weekday ?? 1)}`;
  }
  return `${m} ${h} * * *`;
}

export function describeSchedule(desired: any) {
  // An adopted workflow's schedule is the one the person already had. Orbit has
  // no opinion about it, so it is reported verbatim rather than expressed as a
  // frequency/time request.
  if (desired.mode === 'adopted') {
    const cron = desired.cron || null;
    return {
      cron,
      label: cron ? `Your own schedule · ${cron}` : 'Your own schedule',
      time: null,
      timezone: desired.timezone || null,
      frequency: 'custom',
      weekday: null,
    };
  }
  const cron = desiredCron(desired);
  const when = desired.frequency === 'weekly'
    ? `Every ${DAY_NAMES[Number(desired.weekday ?? 1) % 7]} at ${timeLabel(desired.time)}`
    : `Every day at ${timeLabel(desired.time)}`;
  return { cron, label: when, time: desired.time, timezone: desired.timezone, frequency: desired.frequency, weekday: desired.frequency === 'weekly' ? Number(desired.weekday ?? 1) : null };
}

export function installationIdFor(workspaceId: string, definitionId: string, runnerId: string, installKey = 'default') {
  // Deterministic: a repeated setup request resolves to the same row.
  const text = `wfinst/v1|${workspaceId}|${definitionId}|${runnerId}|${installKey}`;
  return sha256(text).then((h) => `wfinst_${h.slice(0, 32)}`);
}

/** An adoption is keyed by the runtime's own job id, so registering the same job
 *  twice resolves to the same installation row instead of a second registration. */
export async function adoptionInstallKey(nativeJobId: string) {
  const h = await sha256(`adopt/v1|${String(nativeJobId)}`);
  return `adopt-${h.slice(0, 12)}`;
}

function normalizeFocus(raw: any): { value: string } | { error: string } {
  const focus = clean(raw, 400);
  if (!focus) return { value: '' };
  // Focus is optional guidance, never a prompt injection surface for schedule
  // machinery. It is stored and handed to the agent as plain text.
  return { value: focus };
}

type DesiredResult = { desired: any } | { error: string; status?: number; extra?: any };

export function normalizeDesired(body: any, def: WorkflowDefinition): DesiredResult {
  const frequency = clean(body?.frequency, 10).toLowerCase() || def.defaultFrequency;
  if (!['daily', 'weekly'].includes(frequency)) return { error: 'invalid_frequency' };
  const time = clean(body?.time, 5) || def.defaultTime;
  if (!TIME_RE.test(time)) return { error: 'invalid_time' };
  const timezone = clean(body?.timezone, 64) || 'UTC';
  if (!validTimezone(timezone)) return { error: 'invalid_timezone' };
  let weekday = Number(body?.weekday ?? def.defaultWeekday);
  if (frequency === 'weekly') {
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { error: 'invalid_weekday' };
  } else {
    weekday = def.defaultWeekday;
  }
  const focus = normalizeFocus(body?.focus);
  if ('error' in focus) return { error: focus.error };
  // The person's answer to a pre-existing-loop collision. It is carried on the
  // desired configuration so a retried install cannot lose it, and it is never
  // inferred: absent means "ask again".
  const conflictDecision = ['keep-both', 'replace'].includes(String(body?.conflictDecision))
    ? String(body?.conflictDecision) : null;
  return {
    desired: {
      frequency,
      weekday,
      time,
      timezone,
      focus: focus.value,
      destination: def.destination,
      paused: Boolean(body?.paused),
      removed: false,
      conflictDecision,
    },
  };
}

function sanitizeObserved(raw: any, runnerId: string): any {
  const b = raw && typeof raw === 'object' ? raw : {};
  const iso = (v: any, allowFuture = false) => {
    if (!v) return null;
    const s = String(v);
    const t = Date.parse(s);
    if (!Number.isFinite(t)) return null;
    // An observation timestamp from the future is not evidence. A *scheduled*
    // next run is expected to be in the future, so that field allows it.
    if (!allowFuture && t > Date.now() + 5 * 60 * 1000) return null;
    return new Date(t).toISOString();
  };
  const runtimeKind = ['openclaw', 'hermes'].includes(String(b.runtimeKind || b.runtime_kind))
    ? String(b.runtimeKind || b.runtime_kind) : null;
  const lastStatus = ['ok', 'error', 'none'].includes(String(b.lastStatus || b.last_status))
    ? String(b.lastStatus || b.last_status) : null;
  const lastResult = ['published', 'abstained', 'no_output', 'other'].includes(String(b.lastResult || b.last_result))
    ? String(b.lastResult || b.last_result) : null;
  const lastDelivery = ['delivered', 'failed', 'not_requested', 'unknown'].includes(String(b.lastDelivery || b.last_delivery))
    ? String(b.lastDelivery || b.last_delivery) : null;
  // A diagnosis is only a label the agent gives its own failure to observe. It
  // never promotes a workflow; it only explains a pending one.
  const rawDiagnosis = b.diagnosis ?? null;
  const diagnosis = ['runtime_unreachable', 'runtime_unauthorized', 'runtime_timeout', 'skill_package_missing',
    'schedule_duplicate', 'skill_not_bound', 'bridge_stale', 'schedule_conflict',
    'native_job_missing', 'native_job_changed'].includes(rawDiagnosis)
    ? rawDiagnosis : null;
  const rawDrift = b.adoptionDrift ?? b.adoption_drift ?? null;
  const adoptionDrift = ['job_missing', 'job_changed', 'unknown'].includes(rawDrift) ? rawDrift : null;
  // Tri-state: true / false / null("could not look"). Coercing an unknown to
  // false would report a schedule the agent could not see as deleted. `??`
  // cannot be used here because `null` is itself one of the three states.
  const present = Object.prototype.hasOwnProperty.call(b, 'schedulePresent')
    ? b.schedulePresent : b.schedule_present;
  const schedulePresent = present === null ? null : Boolean(present);
  return {
    evidence_at: iso(b.evidenceAt || b.evidence_at) || nowIso(),
    runner_id: runnerId,
    runtime: { kind: runtimeKind, adapter_version: clean(b.adapterVersion || b.adapter_version, 40) || null },
    transport_ok: !(b.transport?.ok === false || b.transport_ok === false),
    diagnosis,
    skill_present: Boolean(b.skillPresent ?? b.skill_present),
    skill_version: clean(b.skillVersion || b.skill_version, 32) || null,
    skill_content_hash: clean(b.skillContentHash || b.skill_content_hash, 80) || null,
    schedule_present: schedulePresent,
    schedule_enabled: Boolean(b.scheduleEnabled ?? b.schedule_enabled),
    schedule_cron: clean(b.scheduleCron || b.schedule_cron, 80) || null,
    schedule_timezone: clean(b.scheduleTimezone || b.schedule_timezone, 64) || null,
    // Tri-state proof from the runtime that a live scheduler will fire the job.
    // Omitted by adapters that cannot prove it (OpenClaw today); an absent key
    // means "not reported", which never gates anything.
    scheduler_ready: (() => {
      const v = Object.prototype.hasOwnProperty.call(b, 'schedulerReady') ? b.schedulerReady : b.scheduler_ready;
      return v === true || v === false ? v : null;
    })(),
    scheduler_evidence: clean(b.schedulerEvidence || b.scheduler_evidence, 240) || null,
    runtime_job_id: clean(b.runtimeJobId || b.runtime_job_id, 120) || null,
    next_run_at: iso(b.nextRunAt || b.next_run_at, true),
    last_run_at: iso(b.lastRunAt || b.last_run_at),
    last_status: lastStatus,
    last_error: clean(b.lastError || b.last_error, 500) || null,
    last_result: lastResult,
    last_delivery: lastDelivery,
    runtime_status: clean(b.runtimeStatus || b.runtime_status, 40) || null,
    // Only meaningful with diagnosis = schedule_conflict: the question the agent
    // found, and the documented default. The job names live in the summary; the
    // bridge never sends the person's prompt text.
    conflict_summary: diagnosis === 'schedule_conflict'
      ? (clean(b.conflictSummary || b.conflict_summary, 500) || null) : null,
    conflict_default: diagnosis === 'schedule_conflict' && ['keep-both', 'replace'].includes(String(b.conflictDefault || b.conflict_default))
      ? String(b.conflictDefault || b.conflict_default) : null,
    // Adoption evidence. `adopted` marks an observation made against a job the
    // person created; `adopted_unregistered` is the agent confirming it removed
    // Orbit's record only (the native job is expected to still be there).
    adopted: b.adopted === true,
    adoption_schema: clean(b.adoptionSchema || b.adoption_schema, 40) || null,
    adoption_drift: adoptionDrift,
    native_job_id: clean(b.nativeJobId || b.native_job_id, 120) || null,
    job_fingerprint: clean(b.jobFingerprint || b.job_fingerprint, 80) || null,
    adopted_unregistered: b.unregistered === true || b.adopted_unregistered === true,
  };
}

export type InstallationState = {
  status: 'pending' | 'active' | 'paused' | 'diverged' | 'failed' | 'removed';
  statusLabel: string;
  reasons: Array<{ code: string; message: string }>;
  evidenceFresh: boolean;
  runnerConnected: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastResult: string | null;
  lastDelivery: string | null;
  evidenceAt: string | null;
  runtimeJobId: string | null;
  runtimeJobPresent: boolean;
  diagnosis?: string | null;
  transportOk?: boolean;
  conflict?: { summary: string | null; default: string } | null;
  adopted?: boolean;
  adoptionDrift?: string | null;
  nativeJobId?: string | null;
};

/** Pure reconciliation: desired (Orbit) vs observed (agent). This is the one
 *  place a product status is produced, so the UI cannot invent "active". */
export function deriveInstallationState(input: {
  desired: any;
  observed: any;
  runnerLastSeenAt?: string | null;
  now?: string;
}): InstallationState {
  const now = input.now || nowIso();
  const desired = input.desired || {};
  const observed = input.observed && Object.keys(input.observed).length ? input.observed : null;
  const reasons: Array<{ code: string; message: string }> = [];
  const add = (code: string, message: string) => reasons.push({ code, message });
  const nowMs = Date.parse(now);
  const runnerConnected = Boolean(input.runnerLastSeenAt)
    && Number.isFinite(Date.parse(String(input.runnerLastSeenAt)))
    && nowMs - Date.parse(String(input.runnerLastSeenAt)) <= AGENT_TTL_MS;
  const evidenceFresh = Boolean(observed?.evidence_at)
    && Number.isFinite(Date.parse(String(observed.evidence_at)))
    && nowMs - Date.parse(String(observed.evidence_at)) <= EVIDENCE_TTL_MS;
  const base = {
    evidenceFresh,
    runnerConnected,
    nextRunAt: observed?.next_run_at ?? null,
    lastRunAt: observed?.last_run_at ?? null,
    lastStatus: observed?.last_status ?? null,
    lastResult: observed?.last_result ?? null,
    lastDelivery: observed?.last_delivery ?? null,
    evidenceAt: observed?.evidence_at ?? null,
    runtimeJobId: observed?.runtime_job_id ?? null,
    runtimeJobPresent: Boolean(observed?.runtime_job_id),
    diagnosis: observed?.diagnosis ?? null,
    transportOk: observed ? observed.transport_ok !== false : true,
    conflict: observed?.diagnosis === 'schedule_conflict'
      ? { summary: observed.conflict_summary || null, default: observed.conflict_default || 'keep-both' }
      : null,
    adopted: desired.mode === 'adopted',
    adoptionDrift: observed?.adoption_drift ?? null,
    nativeJobId: observed?.native_job_id ?? desired.nativeJobId ?? null,
  };

  if (desired.removed) {
    // Adopted work was never Orbit's to delete. Unregistering removes the Orbit
    // record; the person's own schedule keeps running, so removal is confirmed by
    // the agent saying it unregistered — not by a native job disappearing.
    if (desired.mode === 'adopted') {
      if (evidenceFresh && observed && observed.adopted_unregistered === true) {
        return { ...base, status: 'removed', statusLabel: 'Removed', reasons: [] };
      }
      add('removal_pending', 'Orbit is removing its registration. Your own schedule is untouched and keeps running.');
      if (!observed) add('awaiting_evidence', 'No confirmation from your agent yet.');
      else if (!evidenceFresh) add('evidence_stale', 'The last confirmation is older than 15 minutes.');
      if (observed && observed.transport_ok === false) {
        add('agent_runtime_unreachable', 'Your agent could not reach its scheduler to confirm the unregistration.');
      }
      if (!runnerConnected) add('agent_unavailable', 'Your agent is not checking in right now, so the unregistration cannot be confirmed.');
      return { ...base, status: 'pending', statusLabel: 'Unregistering…', reasons };
    }
    // Removal is confirmed by the absence of the native schedule. The skill
    // package may remain on the host: it is shared with other installations and
    // with the person's own use, so its presence is not a reason to keep saying
    // the recurring work still exists.
    if (evidenceFresh && observed && observed.schedule_present === false) {
      return { ...base, status: 'removed', statusLabel: 'Removed', reasons: [] };
    }
    add('removal_pending', 'Orbit asked your agent to remove this workflow and is waiting for the agent to confirm.');
    if (!observed) add('awaiting_evidence', 'No confirmation from your agent yet.');
    else if (!evidenceFresh) add('evidence_stale', 'The last confirmation is older than 15 minutes.');
    if (observed && observed.transport_ok === false) {
      if (observed.diagnosis === 'runtime_unauthorized') add('agent_credentials_rejected', 'Your agent could not authenticate to its scheduler.');
      else add('agent_runtime_unreachable', 'Your agent could not reach its scheduler to confirm the removal.');
    }
    if (!runnerConnected) add('agent_unavailable', 'Your agent is not checking in right now, so removal cannot be confirmed.');
    return { ...base, status: 'pending', statusLabel: 'Removing…', reasons };
  }

  if (!observed) {
    add('awaiting_evidence', 'Waiting for your agent to install the skill and confirm the native schedule.');
    if (!runnerConnected) add('agent_unavailable', 'Your agent is not checking in right now.');
    return { ...base, status: 'pending', statusLabel: 'Setting up', reasons };
  }

  // The agent found an existing non-Orbit automation on the same cadence or
  // topic and installed nothing. This is a question for the person, not a
  // divergence: no schedule exists yet, and none will until they answer.
  if (observed.diagnosis === 'schedule_conflict' && !desired.conflictDecision) {
    add('schedule_conflict', observed.conflict_summary
      || 'Your agent found an existing automation that would collide with this workflow. Keep both (default) or replace it?');
    if (!runnerConnected) add('agent_unavailable', 'Your agent is not checking in right now.');
    return { ...base, status: 'pending', statusLabel: 'Needs your decision', reasons };
  }

  if (!evidenceFresh) {
    add('evidence_stale', 'Orbit has not confirmed the native schedule in the last 15 minutes.');
    if (!runnerConnected) add('agent_unavailable', 'Your agent is not checking in right now.');
    return { ...base, status: 'pending', statusLabel: 'Confirming', reasons };
  }

  // Evidence collected before the latest request proves the old configuration,
  // not the one the person just saved. Hold at "confirming" until the agent
  // reports against the current request.
  if (desired.updatedAt && observed.evidence_at
    && Date.parse(String(observed.evidence_at)) < Date.parse(String(desired.updatedAt))) {
    add('awaiting_verification', 'Waiting for your agent to confirm the updated schedule.');
    return { ...base, status: 'pending', statusLabel: 'Confirming', reasons };
  }

  // The agent could not read its own scheduler (gateway down, credential
  // rejected, store unreadable). It has not told us the schedule is gone, and
  // saying so would be a fabrication: hold at "confirming" with the reason.
  if (observed.transport_ok === false || observed.schedule_present === null) {
    if (observed.diagnosis === 'runtime_unauthorized') {
      add('agent_credentials_rejected', 'Your agent could not authenticate to its scheduler.');
    } else if (observed.diagnosis === 'runtime_timeout') {
      add('agent_runtime_timeout', 'Your agent’s scheduler did not answer in time, so the native schedule cannot be confirmed.');
    } else if (observed.diagnosis === 'runtime_unreachable') {
      add('agent_runtime_unreachable', 'Your agent could not reach its scheduler, so the native schedule cannot be confirmed.');
    } else {
      add('schedule_unconfirmed', 'Your agent has not been able to report its native scheduler state.');
    }
    if (!runnerConnected) add('agent_unavailable', 'Your agent is not checking in right now.');
    return { ...base, status: 'pending', statusLabel: 'Confirming', reasons };
  }

  // ---- adopted: the schedule is the person's, so only its existence, its
  // continuity and its runs can be judged. Never its cron/timezone "correctness"
  // against an Orbit request, because Orbit never made that request.
  if (desired.mode === 'adopted') {
    if (!observed.schedule_present) {
      add('native_job_missing', 'The schedule this workflow was registered against is no longer in your agent’s scheduler.');
      return { ...base, status: 'diverged', statusLabel: 'Needs attention', reasons };
    }
    if (observed.adoption_drift === 'job_changed') {
      add('native_job_changed', 'That schedule was edited after it was registered. Orbit will not change it back; re-register it if you want Orbit to follow the new version.');
      return { ...base, status: 'diverged', statusLabel: 'Needs attention', reasons };
    }
    if (desired.paused) {
      if (observed.schedule_enabled !== false) add('pause_not_applied', 'The native schedule is still enabled.');
      if (reasons.length) return { ...base, status: 'diverged', statusLabel: 'Needs attention', reasons };
      return {
        ...base,
        status: 'paused',
        statusLabel: 'Paused',
        reasons: [{ code: 'paused', message: 'Paused through Orbit, which disabled the native job. Resume to let it run again.' }],
      };
    }
    if (observed.schedule_enabled === false) add('schedule_disabled', 'The native schedule exists but is disabled.');
    if (!observed.schedule_cron) add('schedule_unconfirmed', 'Your agent did not report the schedule expression of that job.');
    if (!observed.schedule_timezone) add('timezone_unconfirmed', 'Your agent did not report the schedule timezone of that job.');
    if (reasons.length) return { ...base, status: 'diverged', statusLabel: 'Needs attention', reasons };
    if (observed.last_status === 'error') {
      add('last_run_failed', observed.last_error || 'The last execution failed.');
      return { ...base, status: 'failed', statusLabel: 'Needs attention', reasons };
    }
    if (observed.last_delivery === 'failed') {
      add('delivery_failed', 'The last run produced output, but Orbit did not receive it.');
      return { ...base, status: 'failed', statusLabel: 'Needs attention', reasons };
    }
    return { ...base, status: 'active', statusLabel: 'Active', reasons: [] };
  }

  if (desired.paused) {
    if (!observed.skill_present) add('skill_missing', 'The workflow skill is not installed on your agent.');
    if (!observed.schedule_present) add('schedule_missing', 'No matching schedule exists in your agent’s native scheduler.');
    else if (observed.schedule_enabled !== false) add('pause_not_applied', 'The native schedule is still enabled.');
    if (reasons.length) return { ...base, status: 'diverged', statusLabel: 'Needs attention', reasons };
    return {
      ...base,
      status: 'paused',
      statusLabel: 'Paused',
      reasons: [{ code: 'paused', message: 'Paused. Your agent will not run this until you resume it.' }],
    };
  }

  if (!observed.skill_present) add('skill_missing', 'The workflow skill is not installed on your agent.');
  if (!observed.schedule_present) {
    add('schedule_missing', 'No matching schedule exists in your agent’s native scheduler.');
  } else {
    if (observed.schedule_enabled === false) add('schedule_disabled', 'The native schedule exists but is disabled.');
    const cron = desiredCron(desired);
    if (!observed.schedule_cron) add('schedule_unconfirmed', 'Your agent did not report the schedule expression it installed.');
    else if (observed.schedule_cron !== cron) add('schedule_mismatch', `Your agent’s scheduler is set to run ${cronDescription(observed.schedule_cron)}, but this workflow asks for ${cronDescription(cron)}.`);
    if (!observed.schedule_timezone) add('timezone_unconfirmed', 'Your agent did not report the schedule timezone.');
    else if (observed.schedule_timezone !== desired.timezone) add('timezone_mismatch', `Your agent’s scheduler uses ${observed.schedule_timezone}, not ${desired.timezone}.`);
  }
  if (reasons.length) return { ...base, status: 'diverged', statusLabel: 'Needs attention', reasons };

  // A native job row is not a firing schedule. When the adapter can prove that
  // nothing serves the profile (Hermes: no gateway lock, no fresh ticker
  // heartbeat), the workflow is not active yet: hold it at "confirming" and
  // say why. An unreported value (older evidence, adapters that cannot prove
  // it) never gates.
  if (observed.scheduler_ready === false) {
    add('scheduler_not_running', 'Your agent’s scheduler is not running, so this schedule will not fire yet. Start your agent’s gateway, then check again.');
    return { ...base, status: 'pending', statusLabel: 'Confirming', reasons };
  }

  if (observed.last_status === 'error') {
    add('last_run_failed', observed.last_error || 'The last execution failed.');
    if (observed.last_delivery === 'failed') add('delivery_failed', 'The last run produced output, but Orbit did not receive it.');
    return { ...base, status: 'failed', statusLabel: 'Needs attention', reasons };
  }
  if (observed.last_delivery === 'failed') {
    add('delivery_failed', 'The last run produced output, but Orbit did not receive it.');
    return { ...base, status: 'failed', statusLabel: 'Needs attention', reasons };
  }

  return { ...base, status: 'active', statusLabel: 'Active', reasons: [] };
}

function definitionPayload(def: WorkflowDefinition) {
  return {
    definitionId: def.definitionId,
    skill: def.skill,
    label: def.label,
    destination: def.destination,
    resultKind: def.resultKind,
    runtimeWorkflow: def.runtimeWorkflow,
    outcome: def.outcome,
    example: def.example || null,
    prompt: workflowPrompt(def),
  };
}

/** The message handed to the agent's own scheduler. It names the skill and the
 *  destination; it does not contain Orbit internals or a computed schedule. */
export function workflowPrompt(def: WorkflowDefinition) {
  return `Run the ${def.label} workflow. Load the ${def.skill} skill and follow it. ` +
    `When you finish, publish what is genuinely useful to Orbit so it appears in ${def.destination === 'inbox' ? 'Inbox' : 'Feed'}. ` +
    `If there is nothing worth reporting, do nothing and reply NO_REPLY.`;
}

async function runnerActivity(db: Db, workspaceId: string) {
  const rows = await all(db,
    'SELECT runner_id, name, last_used_at FROM obj_runner_activity WHERE workspace_id = ? ORDER BY last_used_at DESC',
    workspaceId);
  return rows as any[];
}

async function tokenRunners(db: Db, workspaceId: string) {
  // Hosted workspaces learn liveness from obj_api_tokens.last_used_at. The table
  // does not exist in the shared schema, so a missing table is not an error.
  try {
    return await all(db,
      `SELECT id, name, last_used_at FROM obj_api_tokens
        WHERE workspace_id = ? AND revoked_at IS NULL AND kind = 'runner'
        ORDER BY last_used_at DESC`, workspaceId) as any[];
  } catch {
    return [];
  }
}

function runnerKind(id: string, name?: string | null): string {
  const s = `${id} ${name || ''}`.toLowerCase();
  if (s.includes('hermes')) return 'hermes';
  if (s.includes('openclaw') || s.includes('felix')) return 'openclaw';
  return 'agent';
}

export async function listAgents(db: Db, workspaceId: string, now = nowIso()) {
  const [activity, tokens] = await Promise.all([runnerActivity(db, workspaceId), tokenRunners(db, workspaceId)]);
  const byId = new Map<string, any>();
  for (const r of tokens) {
    byId.set(r.id, { id: r.id, name: r.name || r.id, lastSeenAt: r.last_used_at || null });
  }
  for (const r of activity) {
    const prev = byId.get(r.runner_id);
    if (!prev || Date.parse(r.last_used_at) > Date.parse(prev.lastSeenAt || 0)) {
      byId.set(r.runner_id, { id: r.runner_id, name: r.name || prev?.name || r.runner_id, lastSeenAt: r.last_used_at });
    }
  }
  const nowMs = Date.parse(now);
  return [...byId.values()]
    .map((a) => ({
      id: a.id,
      name: a.name,
      kind: runnerKind(a.id, a.name),
      lastSeenAt: a.lastSeenAt,
      connected: Boolean(a.lastSeenAt) && nowMs - Date.parse(a.lastSeenAt) <= AGENT_TTL_MS,
    }))
    .sort((a, b) => Number(b.connected) - Number(a.connected) || String(a.name).localeCompare(String(b.name)));
}

function viewInstallation(row: any, def: WorkflowDefinition | null, agents: any[], now = nowIso()) {
  const desired = parseJson(row.desired_json);
  const observedRaw = parseJson(row.observed_json);
  const observed = observedRaw && Object.keys(observedRaw).length ? observedRaw : null;
  const agent = agents.find((a) => a.id === row.runner_id);
  const state = deriveInstallationState({
    desired, observed, runnerLastSeenAt: agent?.lastSeenAt || null, now,
  });
  const schedule = describeSchedule(desired);
  const reconcileRequestedAt = observed?.reconcile_requested_at || null;
  return {
    id: row.id,
    workflowDefinitionId: row.workflow_definition_id,
    installKey: row.install_key,
    // How this workflow relates to the agent's scheduler. `installed` means Orbit
    // created the native job; `adopted` means the person already had it and
    // Orbit only registers it.
    mode: desired.mode === 'adopted' ? 'adopted' : 'installed',
    adoption: desired.mode === 'adopted' ? {
      nativeJobId: desired.nativeJobId || null,
      fingerprint: desired.fingerprint || null,
      jobName: desired.jobName || null,
      registeredAt: desired.authorizedAt || null,
      policy: desired.authorizationPolicy || null,
    } : null,
    nativeJobId: desired.mode === 'adopted' ? (desired.nativeJobId || null) : null,
    runnerId: row.runner_id,
    runnerName: agent?.name || row.runner_id,
    runnerKind: agent?.kind || 'agent',
    runnerConnected: Boolean(agent?.connected),
    definition: def ? definitionPayload(def) : null,
    label: def?.label || row.workflow_definition_id,
    summary: def?.summary || '',
    destination: desired.destination || def?.destination || 'feed',
    desired: {
      mode: desired.mode === 'adopted' ? 'adopted' : 'installed',
      frequency: desired.frequency,
      cron: desired.cron || null,
      weekday: desired.weekday ?? null,
      time: desired.time,
      timezone: desired.timezone,
      focus: desired.focus || '',
      paused: Boolean(desired.paused),
      removed: Boolean(desired.removed),
      revision: Number(desired.revision || 1),
      authorizedAt: desired.authorizedAt || null,
      authorizationPolicy: desired.authorizationPolicy || null,
      // Present only after the person answered a collision; null otherwise.
      conflictDecision: desired.conflictDecision || null,
    },
    schedule,
    status: state.status,
    statusLabel: state.statusLabel,
    reasons: state.reasons,
    evidenceFresh: state.evidenceFresh,
    nextRunAt: state.nextRunAt,
    lastRunAt: state.lastRunAt,
    lastStatus: state.lastStatus,
    lastResult: state.lastResult,
    lastDelivery: state.lastDelivery,
    evidenceAt: state.evidenceAt,
    runtimeJobId: state.runtimeJobId,
    runtimeJobPresent: state.runtimeJobPresent,
    diagnosis: state.diagnosis || null,
    transportOk: state.transportOk !== false,
    conflict: state.conflict || null,
    observed: observed ? {
      evidenceAt: observed.evidence_at || null,
      skillPresent: Boolean(observed.skill_present),
      schedulePresent: observed.schedule_present === null ? null : Boolean(observed.schedule_present),
      scheduleEnabled: Boolean(observed.schedule_enabled),
      scheduleCron: observed.schedule_cron || null,
      scheduleTimezone: observed.schedule_timezone || null,
      lastError: observed.last_error || null,
      runtimeStatus: observed.runtime_status || null,
      diagnosis: observed.diagnosis || null,
      transportOk: observed.transport_ok !== false,
    } : null,
    verifying: Boolean(reconcileRequestedAt) && (!state.evidenceAt || reconcileRequestedAt > state.evidenceAt),
    reconcileRequestedAt,
    skillVersion: row.skill_version || null,
    skillContentHash: row.skill_content_hash || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getRow(db: Db, workspaceId: string, id: string) {
  return await first(db,
    'SELECT * FROM obj_workflow_installations WHERE workspace_id = ? AND id = ?', workspaceId, id) as any;
}

async function catalogView(db: Db, principal: Principal, agents: any[], installations: any[]) {
  let skills = new Set<string>();
  // The canonical version and content hash of the distributed skill package,
  // reported by the agent's own catalog sync. Discovery surfaces them only in
  // technical details, but it must never invent them: an absent row stays null.
  const skillMeta = new Map<string, { version: string | null; contentHash: string | null }>();
  try {
    const rows = await all(db,
      'SELECT skill, version, content_hash FROM obj_workflows WHERE workspace_id = ? AND active = 1',
      principal.workspaceId) as any[];
    skills = new Set(rows.map((r) => String(r.skill)));
    for (const r of rows) {
      skillMeta.set(String(r.skill), {
        version: r.version || null,
        contentHash: r.content_hash || null,
      });
    }
  } catch { /* pre-catalog install: discovery still renders */ }
  return WORKFLOW_CATALOG.map((def) => {
    const adopted = installations.filter((i) => i.workflowDefinitionId === def.definitionId && i.mode === 'adopted' && i.status !== 'removed');
    const meta = skillMeta.get(def.skill);
    return {
      ...definitionPayload(def),
      defaultFrequency: def.defaultFrequency,
      defaultTime: def.defaultTime,
      defaultWeekday: def.defaultWeekday,
      summary: def.summary,
      // An adopted workflow does not need an Orbit-marked skill package on the
      // agent: the person's own job is the workflow, and it is registered here.
      availableOnAgent: skills.has(def.skill) || adopted.length > 0,
      skillVersion: meta?.version ?? null,
      skillContentHash: meta?.contentHash ?? null,
      adoptedOn: adopted.map((i) => ({ id: i.id, runnerId: i.runnerId, nativeJobId: i.nativeJobId, status: i.status })),
      installed: installations
        .filter((i) => i.workflowDefinitionId === def.definitionId && i.status !== 'removed')
        .map((i) => ({ id: i.id, runnerId: i.runnerId, status: i.status, mode: i.mode })),
    };
  });
}

async function installationsFor(db: Db, principal: Principal, includeRemoved = false) {
  const rows = await all(db,
    `SELECT * FROM obj_workflow_installations WHERE workspace_id = ?${includeRemoved ? '' : " AND status != 'removed'"}
      ORDER BY created_at ASC`, principal.workspaceId) as any[];
  const agents = await listAgents(db, principal.workspaceId);
  const views = rows.map((r) => viewInstallation(r, findDefinition(r.workflow_definition_id), agents));
  return { rows, views, agents };
}

async function enqueue(db: Db, principal: Principal, row: any, action: string, desired: any, extra: any = {}, keyOverride?: string) {
  const def = findDefinition(row.workflow_definition_id);
  const key = keyOverride || `${action}:${row.id}:${Number(desired.revision || 1)}`;
  const created = await createAction(db, principal, {
    objectId: row.id,
    action,
    agent: row.runner_id,
    idempotencyKey: key,
    kind: 'workflow',
    workflow: row.workflow_definition_id,
    payload: {
      installationId: row.id,
      workflowDefinitionId: row.workflow_definition_id,
      runnerId: row.runner_id,
      installKey: row.install_key,
      desired,
      // Adopted work is identified by the person's own job, and the agent must
      // never be asked to create or edit a schedule for it.
      mode: desired?.mode === 'adopted' ? 'adopted' : 'installed',
      adoption: desired?.mode === 'adopted' ? {
        mode: 'adopted',
        nativeJobId: desired.nativeJobId || null,
        fingerprint: desired.fingerprint || null,
      } : null,
      definition: def ? definitionPayload(def) : null,
      schedule: def ? describeSchedule(desired) : null,
      ...extra,
    },
  });
  return created;
}

function humanOnly(principal: Principal) {
  return principal.kind === 'user';
}

function isSameDesired(a: any, b: any) {
  const pick = (d: any) => JSON.stringify({
    frequency: d.frequency, weekday: d.weekday, time: d.time, timezone: d.timezone,
    focus: d.focus || '', paused: Boolean(d.paused), removed: Boolean(d.removed),
  });
  return pick(a) === pick(b);
}

/**
 * Resolve the reference an item's bounded action uses to the definition Orbit
 * ships. A person's item may name either the catalog id (`wfdef_personal-strategist`)
 * or the skill it installs (`personal-strategist`); both mean the same workflow.
 */
export function resolveWorkflowDefinition(ref: string): WorkflowDefinition | null {
  const key = String(ref || '').trim();
  if (!key) return null;
  return WORKFLOW_CATALOG.find((d) => d.definitionId === key)
    || WORKFLOW_CATALOG.find((d) => d.skill === key)
    || null;
}

/**
 * Read the simple cron shape the shipped workflows emit back into the request the
 * installation stores: `m h * * dow` (weekly) or `m h * * *` (daily). Anything else
 * returns null — a schedule that cannot be expressed exactly is never approximated,
 * because a different schedule than the one approved is not the approved action.
 */
export function scheduleFromCron(expr: string): { frequency: 'daily' | 'weekly'; weekday: number; time: string } | null {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts;
  if (!/^\d{1,2}$/.test(min) || !/^\d{1,2}$/.test(hour)) return null;
  if (dom !== '*' || mon !== '*') return null;
  const m = Number(min); const h = Number(hour);
  if (m > 59 || h > 23) return null;
  const time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (dow === '*') return { frequency: 'daily', weekday: 1, time };
  if (/^[0-6]$/.test(dow)) return { frequency: 'weekly', weekday: Number(dow), time };
  return null;
}

export type InstallWorkflowInput = {
  definitionId: string;
  runnerId: string;
  installKey?: string;
  /** Already-normalized desired configuration (normalizeDesired output). */
  desired: any;
  /** Who authorized it and under which policy — the audit trail on the row. */
  authorizationPolicy?: string;
  authorizedBy?: string | null;
  authorizedAt?: string;
  /** A person setting up work waits for a live runner; an already-authorized
   *  bounded action does not, because its install request can wait in the queue. */
  requireConnected?: boolean;
};

export type InstallWorkflowResult =
  | { ok: true; installation: any; duplicate: boolean; created: boolean; httpStatus: number }
  | { ok: false; error: string; httpStatus: number; message?: string; extra?: any };

/**
 * Write (or revive) the desired configuration and queue the native install for the
 * runner. This is the one server-side path that creates an installation: the human
 * HTTP route and an authorized Inbox direct execution both go through it, so the
 * two cannot drift on validation, idempotency or revision handling.
 */
export async function installWorkflow(
  db: Db, principal: Principal, input: InstallWorkflowInput,
): Promise<InstallWorkflowResult> {
  const definitionId = clean(input.definitionId, 120);
  const def = findDefinition(definitionId);
  if (!def) return { ok: false, error: 'unknown_workflow', httpStatus: 409 };
  const runnerId = clean(input.runnerId, 120);
  if (!runnerId) return { ok: false, error: 'runner_required', httpStatus: 400 };
  const installKey = clean(input.installKey, 32) || 'default';
  if (!INSTALL_KEY_RE.test(installKey)) return { ok: false, error: 'invalid_install_key', httpStatus: 400 };

  const agents = await listAgents(db, principal.workspaceId);
  const agent = agents.find((a) => a.id === runnerId);
  if (!agent) {
    return { ok: false, error: 'runner_unknown', httpStatus: 409, message: 'That agent has never connected to this workspace.' };
  }
  if (input.requireConnected && !agent.connected) {
    return { ok: false, error: 'runner_not_connected', httpStatus: 409, message: 'That agent is not checking in right now. Start its bridge and try again.' };
  }

  const id = await installationIdFor(principal.workspaceId, definitionId, runnerId, installKey);
  const existing = await getRow(db, principal.workspaceId, id);
  const now = nowIso();
  const stamp = {
    authorizedAt: input.authorizedAt || now,
    authorizationPolicy: input.authorizationPolicy || AUTHORIZATION_POLICY,
    ...(input.authorizedBy ? { authorizedBy: input.authorizedBy } : {}),
  };
  if (existing) {
    const current = parseJson(existing.desired_json);
    if (!current.removed) {
      if (isSameDesired(current, input.desired)) {
        return { ok: true, installation: viewInstallation(existing, def, agents), duplicate: true, created: false, httpStatus: 200 };
      }
      return {
        ok: false, error: 'already_installed', httpStatus: 409,
        message: 'This workflow is already set up for that agent. Edit it instead of setting it up again.',
        extra: { installationId: id },
      };
    }
    // A previously removed installation may be set up again. The stable id is
    // preserved, so a stale native job from before is repaired rather than doubled.
    const desired = {
      ...input.desired,
      revision: Number(current.revision || 1) + 1,
      ...stamp,
      updatedAt: now,
    };
    await run(db,
      `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
        WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), now, principal.workspaceId, id);
    await enqueue(db, principal, { ...existing, desired_json: JSON.stringify(desired) }, 'workflow.install', desired);
    await recordEvent(db, principal, {
      objectId: id, type: 'workflow.installation.revived',
      payload: { workflowDefinitionId: definitionId, runnerId, installKey },
    });
    const row = await getRow(db, principal.workspaceId, id);
    return { ok: true, installation: viewInstallation(row, def, agents), duplicate: false, created: false, httpStatus: 200 };
  }

  const desired = { ...input.desired, revision: 1, ...stamp, updatedAt: now };
  await run(db,
    `INSERT INTO obj_workflow_installations
      (id, workspace_id, workflow_definition_id, runner_id, install_key, desired_json, observed_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '{}', 'pending', ?, ?)`,
    id, principal.workspaceId, definitionId, runnerId, installKey, JSON.stringify(desired), now, now);
  await enqueue(db, principal, { id, workspace_id: principal.workspaceId, workflow_definition_id: definitionId, runner_id: runnerId, install_key: installKey }, 'workflow.install', desired);
  await recordEvent(db, principal, {
    objectId: id, type: 'workflow.installation.created',
    payload: { workflowDefinitionId: definitionId, runnerId, installKey, schedule: describeSchedule(desired) },
  });
  const row = await getRow(db, principal.workspaceId, id);
  return { ok: true, installation: viewInstallation(row, def, agents), duplicate: false, created: true, httpStatus: 201 };
}

/** HTTP surface. Mounted from worker/objects/api.ts after ensureWorkspace(). */
export async function handleWorkflowInstallationApi(
  request: Request,
  ctx: { db: Db; principal: Principal; agent: Principal | null; url: URL; route: string; env?: any },
) {
  const { db, principal } = ctx;
  if (!db) return null;
  if (!ctx.route.startsWith('/workflow-installations')) return null;
  const rest = ctx.route.slice('/workflow-installations'.length);

  if (rest === '' && request.method === 'GET') {
    const { rows, views, agents } = await installationsFor(db, principal);
    return ok({
      workflows: views,
      agents,
      discover: await catalogView(db, principal, agents, views),
      authorization: { policy: AUTHORIZATION_POLICY, text: AUTHORIZATION_TEXT },
      adoption: { policy: ADOPTION_POLICY, text: ADOPTION_TEXT },
      serverTime: nowIso(),
    });
  }

  if (rest === '' && request.method === 'POST') {
    if (!humanOnly(principal)) return bad('human_only', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const definitionId = clean(body?.definitionId, 120);
    const def = findDefinition(definitionId);
    if (!def) return bad('unknown_workflow');
    const runnerId = clean(body?.runnerId, 120);
    if (!runnerId) return bad('runner_required');
    const installKey = clean(body?.installKey, 32) || 'default';
    if (!INSTALL_KEY_RE.test(installKey)) return bad('invalid_install_key');
    if (body?.authorized !== true) {
      return bad('authorization_required', 400, {
        message: 'Setting up recurring work requires explicit authorization for the schedule and for usage on your agent’s model.',
      });
    }
    const normalized = normalizeDesired(body, def);
    if ('error' in normalized) return bad(normalized.error, 400);
    const result = await installWorkflow(db, principal, {
      definitionId, runnerId, installKey, desired: normalized.desired,
      authorizationPolicy: AUTHORIZATION_POLICY, requireConnected: true,
    });
    if (!result.ok) return bad(result.error, result.httpStatus, result.extra || (
      result.message ? { message: result.message } : {}
    ));
    return ok({ installation: result.installation, duplicate: result.duplicate }, result.httpStatus);
  }

  // ---- register an existing schedule (adoption), never install a new one ------
  if (rest === '/adopt' && request.method === 'POST') {
    if (!humanOnly(principal)) return bad('human_only', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const definitionId = clean(body?.definitionId, 120);
    const def = findDefinition(definitionId);
    if (!def) return bad('unknown_workflow');
    const runnerId = clean(body?.runnerId, 120);
    if (!runnerId) return bad('runner_required');
    const nativeJobId = clean(body?.nativeJobId, 120);
    if (!nativeJobId) return bad('native_job_required');
    const fingerprint = clean(body?.fingerprint, 80);
    if (!/^sha256:[0-9a-f]{64}$/.test(fingerprint)) return bad('fingerprint_required');
    const scheduleCron = clean(body?.scheduleCron, 80);
    if (!scheduleCron) return bad('schedule_unconfirmed');
    const timezone = clean(body?.timezone, 64);
    if (!validTimezone(timezone)) return bad('invalid_timezone');
    if (body?.authorized !== true) {
      return bad('authorization_required', 400, {
        message: 'Registering an existing schedule requires explicit confirmation. It does not change the schedule.',
      });
    }
    const agents = await listAgents(db, principal.workspaceId);
    const agent = agents.find((a) => a.id === runnerId);
    if (!agent) return bad('runner_unknown', 409, { message: 'That agent has never connected to this workspace.' });
    if (!agent.connected) return bad('runner_not_connected', 409, { message: 'That agent is not checking in right now. Start its bridge and try again.' });

    // One native job backs at most one workflow definition.
    const rows = await all(db,
      'SELECT * FROM obj_workflow_installations WHERE workspace_id = ?', principal.workspaceId) as any[];
    for (const row of rows) {
      const d = parseJson(row.desired_json);
      if (d?.mode === 'adopted' && d.nativeJobId === nativeJobId && !d.removed
        && row.workflow_definition_id !== definitionId) {
        return bad('native_job_already_registered', 409, {
          message: 'That schedule is already registered as a different workflow.',
          installationId: row.id,
        });
      }
    }

    const installKey = await adoptionInstallKey(nativeJobId);
    const id = await installationIdFor(principal.workspaceId, definitionId, runnerId, installKey);
    const existing = await getRow(db, principal.workspaceId, id);
    const now = nowIso();
    const baseDesired = {
      mode: 'adopted',
      nativeJobId,
      fingerprint,
      jobName: clean(body?.jobName, 200) || null,
      cron: scheduleCron,
      timezone,
      time: null,
      frequency: 'custom',
      weekday: null,
      focus: '',
      destination: def.destination,
      paused: false,
      removed: false,
      authorizationPolicy: ADOPTION_POLICY,
      authorizedAt: now,
      updatedAt: now,
    };

    if (existing) {
      const current = parseJson(existing.desired_json);
      if (current?.mode !== 'adopted' || current.nativeJobId !== nativeJobId) {
        return bad('native_job_conflict', 409, { installationId: id });
      }
      if (current.fingerprint === fingerprint && current.cron === scheduleCron
        && current.timezone === timezone && !current.removed) {
        return ok({ installation: viewInstallation(existing, def, agents), duplicate: true });
      }
      // Re-registration: the person edited their own job and asked Orbit to follow
      // the new version. Still nothing is written to the runtime.
      const desired = {
        ...baseDesired,
        revision: Number(current.revision || 1) + 1,
        authorizedAt: current.authorizedAt || now,
      };
      await run(db,
        `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
          WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), now, principal.workspaceId, id);
      await enqueue(db, principal, { ...existing, desired_json: JSON.stringify(desired) }, 'workflow.adopt', desired);
      await recordEvent(db, principal, {
        objectId: id, type: 'workflow.installation.reregistered',
        payload: { workflowDefinitionId: definitionId, nativeJobId, revision: desired.revision },
      });
      const row = await getRow(db, principal.workspaceId, id);
      return ok({ installation: viewInstallation(row, def, agents), duplicate: false });
    }

    const desired = { ...baseDesired, revision: 1 };
    await run(db,
      `INSERT INTO obj_workflow_installations
        (id, workspace_id, workflow_definition_id, runner_id, install_key, desired_json, observed_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '{}', 'pending', ?, ?)`,
      id, principal.workspaceId, definitionId, runnerId, installKey, JSON.stringify(desired), now, now);
    await enqueue(db, principal, {
      id, workspace_id: principal.workspaceId, workflow_definition_id: definitionId,
      runner_id: runnerId, install_key: installKey,
    }, 'workflow.adopt', desired);
    await recordEvent(db, principal, {
      objectId: id, type: 'workflow.installation.adopted',
      payload: { workflowDefinitionId: definitionId, nativeJobId, jobName: baseDesired.jobName, schedule: scheduleCron, timezone },
    });
    const row = await getRow(db, principal.workspaceId, id);
    return ok({ installation: viewInstallation(row, def, agents), duplicate: false }, 201);
  }

  const one = rest.match(/^\/([^/]+)$/);
  const action = rest.match(/^\/([^/]+)\/(verify|run|reconcile)$/);
  if (one && request.method === 'GET') {
    const row = await getRow(db, principal.workspaceId, decodeURIComponent(one[1]));
    if (!row) return bad('not_found', 404);
    const agents = await listAgents(db, principal.workspaceId);
    return ok({ installation: viewInstallation(row, findDefinition(row.workflow_definition_id), agents) });
  }
  if (one && request.method === 'PATCH') {
    if (!humanOnly(principal)) return bad('human_only', 403);
    const row = await getRow(db, principal.workspaceId, decodeURIComponent(one[1]));
    if (!row) return bad('not_found', 404);
    const current = parseJson(row.desired_json);
    if (current.removed) return bad('installation_removed', 409);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const def = findDefinition(row.workflow_definition_id);
    if (!def) return bad('unknown_workflow');

    // An adopted workflow's schedule is the person's. The only edit Orbit may make
    // is its own pause switch, which maps to the runtime's enable/disable.
    if (current.mode === 'adopted') {
      const keys = Object.keys(body || {});
      const unsupported = keys.filter((k) => k !== 'paused');
      if (unsupported.length) {
        return bad('adopted_schedule_is_yours', 409, {
          message: 'This schedule is your own; change it where you created it. Orbit can pause or resume it and unregister it, nothing else.',
          fields: unsupported,
        });
      }
      if (!('paused' in (body || {}))) {
        return ok({ installation: viewInstallation(row, def, await listAgents(db, principal.workspaceId)) });
      }
      const nowPaused = Boolean(body.paused);
      if (nowPaused === Boolean(current.paused)) {
        return ok({ installation: viewInstallation(row, def, await listAgents(db, principal.workspaceId)), duplicate: true });
      }
      const desired = { ...current, paused: nowPaused, revision: Number(current.revision || 1) + 1, updatedAt: nowIso() };
      const kind = nowPaused ? 'workflow.pause' : 'workflow.resume';
      const at = nowIso();
      await run(db,
        `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
          WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), at, principal.workspaceId, row.id);
      await enqueue(db, principal, row, kind, desired);
      await recordEvent(db, principal, {
        objectId: row.id, type: `workflow.installation.${kind.split('.')[1]}`,
        payload: { revision: desired.revision, adopted: true, nativeJobId: current.nativeJobId },
      });
      const fresh = await getRow(db, principal.workspaceId, row.id);
      return ok({ installation: viewInstallation(fresh, def, await listAgents(db, principal.workspaceId)) });
    }

    const merged = {
      ...current,
      ...('frequency' in body ? { frequency: body.frequency } : {}),
      ...('time' in body ? { time: body.time } : {}),
      ...('timezone' in body ? { timezone: body.timezone } : {}),
      ...('weekday' in body ? { weekday: body.weekday } : {}),
      ...('focus' in body ? { focus: body.focus } : {}),
      ...('paused' in body ? { paused: Boolean(body.paused) } : {}),
    };
    const normalized = normalizeDesired(merged, def);
    if ('error' in normalized) return bad(normalized.error, 400);
    const desired = {
      ...normalized.desired,
      revision: Number(current.revision || 1) + 1,
      authorizedAt: current.authorizedAt || nowIso(),
      authorizationPolicy: current.authorizationPolicy || AUTHORIZATION_POLICY,
      updatedAt: nowIso(),
    };
    // A pause request is its own native operation; a schedule/focus edit is an
    // update that must replace the old schedule rather than leave both running.
    const wasPaused = Boolean(current.paused);
    const nowPaused = Boolean(desired.paused);
    const kind = wasPaused !== nowPaused
      ? (nowPaused ? 'workflow.pause' : 'workflow.resume')
      : 'workflow.update';
    const at = nowIso();
    await run(db,
      `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
        WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), at, principal.workspaceId, row.id);
    await enqueue(db, principal, row, kind, desired);
    await recordEvent(db, principal, {
      objectId: row.id, type: `workflow.installation.${kind.split('.')[1]}`,
      payload: { revision: desired.revision, schedule: describeSchedule(desired), focusChanged: 'focus' in body },
    });
    const fresh = await getRow(db, principal.workspaceId, row.id);
    return ok({ installation: viewInstallation(fresh, def, await listAgents(db, principal.workspaceId)) });
  }
  if (one && request.method === 'DELETE') {
    if (!humanOnly(principal)) return bad('human_only', 403);
    const row = await getRow(db, principal.workspaceId, decodeURIComponent(one[1]));
    if (!row) return bad('not_found', 404);
    const current = parseJson(row.desired_json);
    if (current.removed) {
      return ok({ installation: viewInstallation(row, findDefinition(row.workflow_definition_id), await listAgents(db, principal.workspaceId)), duplicate: true });
    }
    if (current.mode === 'adopted') {
      // Never "remove" what Orbit did not create: the native job is untouched and
      // `paused` is deliberately left alone so unregistering cannot stop it.
      const desired = { ...current, removed: true, revision: Number(current.revision || 1) + 1, updatedAt: nowIso() };
      await run(db,
        `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
          WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), nowIso(), principal.workspaceId, row.id);
      await enqueue(db, principal, row, 'workflow.unregister', desired);
      await recordEvent(db, principal, {
        objectId: row.id, type: 'workflow.installation.unregister_requested',
        payload: { revision: desired.revision, adopted: true, nativeJobId: current.nativeJobId },
      });
      const fresh = await getRow(db, principal.workspaceId, row.id);
      return ok({ installation: viewInstallation(fresh, findDefinition(row.workflow_definition_id), await listAgents(db, principal.workspaceId)) });
    }
    const desired = { ...current, removed: true, paused: true, revision: Number(current.revision || 1) + 1, updatedAt: nowIso() };
    await run(db,
      `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
        WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), nowIso(), principal.workspaceId, row.id);
    await enqueue(db, principal, row, 'workflow.remove', desired);
    await recordEvent(db, principal, { objectId: row.id, type: 'workflow.installation.remove_requested', payload: { revision: desired.revision } });
    const fresh = await getRow(db, principal.workspaceId, row.id);
    return ok({ installation: viewInstallation(fresh, findDefinition(row.workflow_definition_id), await listAgents(db, principal.workspaceId)) });
  }

  // The person's answer to a pre-existing-loop collision. This is the only
  // path that sets `conflictDecision`; a normal install/update never guesses it.
  // `replace` is the only value that lets the agent disable a job it does not
  // own, and it is always explicit here.
  const decide = rest.match(/^\/([^/]+)\/conflict$/);
  if (decide && request.method === 'POST') {
    if (!humanOnly(principal)) return bad('human_only', 403);
    const row = await getRow(db, principal.workspaceId, decodeURIComponent(decide[1]));
    if (!row) return bad('not_found', 404);
    const current = parseJson(row.desired_json);
    if (current.removed) return bad('installation_removed', 409);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const decision = String(body?.decision ?? body?.conflictDecision ?? '');
    if (!['keep-both', 'replace'].includes(decision)) return bad('invalid_conflict_decision', 400);
    const desired = {
      ...current,
      conflictDecision: decision,
      revision: Number(current.revision || 1) + 1,
      updatedAt: nowIso(),
    };
    await run(db,
      `UPDATE obj_workflow_installations SET desired_json = ?, status = 'pending', updated_at = ?
        WHERE workspace_id = ? AND id = ?`, JSON.stringify(desired), nowIso(), principal.workspaceId, row.id);
    await enqueue(db, principal, { ...row, desired_json: JSON.stringify(desired) }, 'workflow.install', desired);
    await recordEvent(db, principal, {
      objectId: row.id, type: 'workflow.installation.conflict_decided',
      payload: { decision, revision: desired.revision },
    });
    const fresh = await getRow(db, principal.workspaceId, row.id);
    return ok({ installation: viewInstallation(fresh, findDefinition(row.workflow_definition_id), await listAgents(db, principal.workspaceId)) });
  }

  if (action) {
    const id = decodeURIComponent(action[1]);
    const what = action[2];
    const row = await getRow(db, principal.workspaceId, id);
    if (!row) return bad('not_found', 404);
    const desired = parseJson(row.desired_json);

    if (what === 'verify') {
      // Only the agent that owns this installation may report its native state.
      if (!ctx.agent) return bad('runner_required', 403);
      if (ctx.agent.id !== row.runner_id) return bad('runner_mismatch', 403);
      let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
      const observed = sanitizeObserved(body, row.runner_id);
      const agents = await listAgents(db, principal.workspaceId);
      const agent = agents.find((a) => a.id === row.runner_id);
      const state = deriveInstallationState({ desired, observed, runnerLastSeenAt: agent?.lastSeenAt || null });
      await run(db,
        `UPDATE obj_workflow_installations
            SET observed_json = ?, status = ?, updated_at = ?,
                skill_version = COALESCE(?, skill_version), skill_content_hash = COALESCE(?, skill_content_hash)
          WHERE workspace_id = ? AND id = ?`,
        JSON.stringify(observed), state.status, nowIso(),
        observed.skill_version || null, observed.skill_content_hash || null, principal.workspaceId, row.id);
      await recordEvent(db, principal, {
        objectId: row.id, type: 'workflow.installation.verified',
        payload: { status: state.status, evidenceAt: observed.evidence_at, runtimeJobId: observed.runtime_job_id, nextRunAt: observed.next_run_at },
      });
      const fresh = await getRow(db, principal.workspaceId, row.id);
      return ok({
        ok: true,
        status: state.status,
        installation: viewInstallation(fresh, findDefinition(row.workflow_definition_id), agents),
      });
    }

    if (!humanOnly(principal)) return bad('human_only', 403);

    if (what === 'run') {
      if (desired.removed) return bad('installation_removed', 409);
      if (desired.paused) return bad('installation_paused', 409);
      const slot = String(desired.revision || 1);
      const minute = new Date().toISOString().slice(0, 16);
      const created = await enqueue(db, principal, row, 'workflow.run', desired, {
        manual: true, scheduleSlot: `manual:${minute}`,
      }, `workflow.run:${row.id}:manual:${minute}:${slot}`);
      // Repeated clicks within the same minute coalesce instead of stacking runs.
      await recordEvent(db, principal, { objectId: row.id, type: 'workflow.installation.run_requested', payload: { slot: `manual:${minute}` } });
      return ok({ queued: true, duplicate: Boolean(created.duplicate), actionId: created.action?.id || null });
    }

    if (what === 'reconcile') {
      if (desired.removed) return bad('installation_removed', 409);
      const observed = parseJson(row.observed_json);
      observed.reconcile_requested_at = nowIso();
      await run(db,
        `UPDATE obj_workflow_installations SET observed_json = ?, status = 'pending', updated_at = ?
          WHERE workspace_id = ? AND id = ?`, JSON.stringify(observed), nowIso(), principal.workspaceId, row.id);
      const created = await enqueue(db, principal, row, 'workflow.reconcile', desired, { repair: true });
      await recordEvent(db, principal, { objectId: row.id, type: 'workflow.installation.reconcile_requested', payload: {} });
      const fresh = await getRow(db, principal.workspaceId, row.id);
      return ok({
        requestedAt: observed.reconcile_requested_at,
        duplicate: Boolean(created.duplicate),
        installation: viewInstallation(fresh, findDefinition(row.workflow_definition_id), await listAgents(db, principal.workspaceId)),
      });
    }
  }

  return bad('method_not_allowed', 405);
}
