// Application verification for a direct execute.
//
// Calling an action is the agent's work. Confirming the effect is the product's.
// `completeAction` used to treat *any* reply as proof: an `inbox.decision` execute
// was recorded `succeeded`, the item was given the disposition "Executed: …" and
// the event `inbox.executed` fired, even when the agent had been refused
// (`403 human_only`) and its own reply said "Not enabled … No schedule was
// created" (t_3f391359, found on staging — evidence/staging/SMOKE.md §6).
//
// The durable record is what every later surface, report and audit reads, so it
// may only claim success on evidence:
//
//   1. product verification — for an action kind Orbit can check itself (a
//      workflow schedule it already tracks), the product reads the effect now.
//      The agent's claim is not consulted, and a bare reply is enough because the
//      checkpoint is real state.
//   2. agent attestation — for everything else, the completion must state the
//      action was applied and carry the evidence the agent observed. Without both,
//      the execution fails closed rather than reporting done.
//
// A reply that reports a refusal is never proof, whatever the completion claims:
// the honest agent on staging told us the truth and the record did not listen.

import { all, type Db } from './repo.ts';
import { clampText, json, nowIso } from './types.ts';
import { deriveInstallationState, desiredCron, WORKFLOW_CATALOG } from './workflow-installations.ts';
import type { BoundedAction } from './inbox-policy.ts';
import type { Principal } from './service.ts';

/** The shape a bridge may send on completion as `proof`. */
export const APPLICATION_PROOF_SCHEMA = 'orbit.direct_execute_proof/v1';

export type ApplicationFailureCode =
  | 'not_applied'
  | 'unverified_application'
  | 'reply_reports_refusal'
  | 'cannot_verify';

export type ApplicationVerdict = {
  ok: boolean;
  code?: ApplicationFailureCode;
  /** Product copy safe to show beside the item. */
  message?: string;
  /** `product` — Orbit checked the effect itself; `agent` — the runner attested. */
  source?: 'product' | 'agent';
  evidence?: Record<string, unknown>;
};

const failed = (code: ApplicationFailureCode, message: string, evidence?: Record<string, unknown>): ApplicationVerdict =>
  ({ ok: false, code, message, evidence });

// Language that reports the action did not happen. Matched against the agent's
// reply only when the product has not confirmed the effect itself, because a
// confirmed effect outranks prose.
const REFUSAL_PATTERNS: Array<[string, RegExp]> = [
  ['not enabled', /\bnot enabled\b/i],
  ['no schedule was created', /\bno schedule was created\b/i],
  ['nothing was created', /\bnothing (?:was|has been) created\b/i],
  ['nothing was changed', /\bnothing (?:was|has been) (?:changed|applied|saved)\b/i],
  ['was not created', /\b(?:was|were) not (?:created|enabled|applied|saved|changed)\b/i],
  ['human_only', /\bhuman_only\b/],
  ['403', /\b403\b/],
  ['refused', /\b(?:refused|rejected) (?:the|with|by)\b/i],
  ['could not', /\bcould not (?:create|enable|apply|complete|perform|save|change)\b/i],
  ['unable to', /\bunable to (?:create|enable|apply|complete|perform|save|change)\b/i],
  ['failed to', /\bfailed to (?:create|enable|apply|complete|perform|save|change)\b/i],
];

/** The phrase in `reply` that reports the action was not applied, if any. */
export function refusalInReply(reply: unknown): string | null {
  const text = String(reply || '');
  if (!text.trim()) return null;
  for (const [label, re] of REFUSAL_PATTERNS) if (re.test(text)) return label;
  return null;
}

// ------------------------------------------------------------ product checks ---

type ProductVerifier = (
  db: Db, principal: Principal, action: BoundedAction,
) => Promise<ApplicationVerdict>;

/**
 * Kinds whose effect Orbit already tracks, so it can confirm the change instead
 * of trusting a report about it. Adding a kind here is how a bounded action earns
 * a checkpoint; anything else needs the runner's attestation.
 */
const PRODUCT_VERIFIERS: Record<string, ProductVerifier> = {
  enable_workflow_schedule: verifyWorkflowSchedule,
};

function skillOf(action: BoundedAction) {
  return String(action.workflow || action.skill || '').trim();
}

function matchesSkill(definitionId: unknown, skill: string) {
  const id = String(definitionId || '').trim();
  if (!id) return false;
  if (id === skill || id === `wfdef_${skill}`) return true;
  // A catalog definition for the skill is the authoritative mapping; use it when
  // the row carries an id this release does not recognise by convention.
  const def = WORKFLOW_CATALOG.find((d) => d.skill === skill);
  return Boolean(def && id === def.definitionId);
}

/**
 * `enable_workflow_schedule`: a workflow is really switched on only when the
 * product's own reconciliation says `active` — the agent reported the skill and a
 * live native schedule at the approved cron, with fresh evidence. This is the same
 * check the Workflows surface renders, not a second opinion.
 */
async function verifyWorkflowSchedule(db: Db, principal: Principal, action: BoundedAction): Promise<ApplicationVerdict> {
  const skill = skillOf(action);
  const cron = String(action.schedule || action.cron || '').trim();
  if (!skill) {
    return failed('cannot_verify',
      'This action does not name the workflow it would enable, so Orbit cannot confirm it was applied.');
  }
  const rows = await all(db,
    `SELECT id, workflow_definition_id, desired_json, observed_json
       FROM obj_workflow_installations WHERE workspace_id = ?`, principal.workspaceId);
  const candidates = rows.filter((r: any) => matchesSkill(r.workflow_definition_id, skill));
  if (!candidates.length) {
    return failed('not_applied',
      `No schedule for ${skill} exists in this workspace, so nothing was executed.`,
      { skill, cron: cron || null, installations: 0 });
  }
  let firstReason: { message: string; code?: string } | null = null;
  for (const row of candidates as any[]) {
    const desired = json(row.desired_json, {});
    const observed = json(row.observed_json, {});
    const state = deriveInstallationState({ desired, observed, now: nowIso() });
    // The human approved one cron expression. An active installation on a
    // different cadence did not apply *this* action.
    const expectedCron = cron || desiredCron(desired);
    const cronMatches = !expectedCron || observed.schedule_cron === expectedCron;
    if (state.status === 'active' && cronMatches) {
      return {
        ok: true, source: 'product',
        evidence: {
          installation_id: row.id,
          status: state.status,
          skill,
          schedule_cron: observed.schedule_cron || null,
          schedule_timezone: observed.schedule_timezone || null,
          evidence_at: observed.evidence_at || null,
        },
      };
    }
    if (!firstReason) {
      const reason = state.reasons?.[0];
      firstReason = {
        code: reason?.code,
        message: reason?.message
          || `The ${skill} schedule is not active (${state.statusLabel || state.status}).`,
      };
    }
  }
  return failed('not_applied',
    clampText(firstReason?.message || `The ${skill} schedule was not confirmed, so nothing is recorded as executed.`, 800),
    { skill, cron: cron || null, installation_reason: firstReason?.code || null });
}

// -------------------------------------------------------------- the verdict ---

function attestationEvidence(proof: any): Record<string, unknown> | null {
  if (!proof || typeof proof !== 'object') return null;
  if (proof.applied !== true) return null;
  const evidence = proof.evidence;
  if (typeof evidence === 'string' && evidence.trim()) {
    return { kind: 'note', observed: clampText(evidence, 500) };
  }
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence)) {
    const entries = Object.entries(evidence)
      .filter(([, v]) => (typeof v === 'string' && v.trim()) || typeof v === 'number' || typeof v === 'boolean');
    if (!entries.length) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, 10)) {
      out[String(k).slice(0, 60)] = typeof v === 'string' ? clampText(v, 500) : v;
    }
    return out;
  }
  return null;
}

/**
 * Decide whether a completion proves the bounded action was applied.
 *
 * `proof` is whatever the completion carried (untrusted input). `reply` is the
 * agent's own words, kept on the record either way.
 */
export async function verifyBoundedActionApplied(
  db: Db, principal: Principal, input: {
    action: BoundedAction | null | undefined; proof?: unknown; reply?: unknown;
  },
): Promise<ApplicationVerdict> {
  const action = input.action && typeof input.action === 'object' ? input.action : null;
  const kind = String(action?.kind || '').trim();

  const verifier = kind ? PRODUCT_VERIFIERS[kind] : undefined;
  if (verifier) return verifier(db, principal, action as BoundedAction);

  // No product checkpoint for this kind: the runner has to say it applied the
  // action and show what it observed. A reply that reports a refusal is evidence
  // against application and outranks the runner's own claim.
  const refusal = refusalInReply(input.reply);
  const evidence = attestationEvidence(input.proof);
  if (refusal) {
    return failed('reply_reports_refusal',
      clampText(String(input.reply || ''), 800) || `The agent reported "${refusal}", so the action was not applied.`,
      { phrase: refusal, attested: Boolean(evidence) });
  }
  if (evidence) {
    return { ok: true, source: 'agent', evidence: { schema: APPLICATION_PROOF_SCHEMA, ...evidence } };
  }
  const label = String(action?.label || '').trim();
  return failed('unverified_application',
    label
      ? `The agent did not confirm that "${label}" was applied, so it is recorded as not executed.`
      : 'The agent did not confirm that the action was applied, so it is recorded as not executed.');
}
