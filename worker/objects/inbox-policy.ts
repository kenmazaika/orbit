// Inbox outcome policy — the server-side authorization boundary for direct execute.
//
// The UI never decides whether an item may be executed. It asks this module, and
// the same module runs when the execution is enqueued, so a caller cannot reach
// execution by posting to the API directly.
//
// The agent's own classification is *evidence*, never authority. Whatever an item
// or a proposal declares about its risk ("safe": true, risk: "low"), the verdict is
// computed here from the proposed action's declared properties and its text. A
// proposal that claims to be safe but describes publishing, sending, deleting,
// charging, deploying, or anything irreversible is refused and escalated to Guided
// Work, which is the outcome that exists for work needing judgment and approval.
//
// Default deny: direct execute needs a declared, bounded, reversible, internal
// action. A legacy agent that declares nothing gets a typed refusal, not a guess.

export const INBOX_OUTCOMES = Object.freeze(['read', 'work', 'execute'] as const);
export type InboxOutcome = (typeof INBOX_OUTCOMES)[number];

export const OUTCOME_LABELS: Record<InboxOutcome, string> = {
  read: 'Mark as read',
  work: 'Mark as read and move to Work',
  execute: 'Mark as read and execute',
};

// Short labels for dense surfaces. The full label stays available to the API.
export const OUTCOME_SHORT_LABELS: Record<InboxOutcome, string> = {
  read: 'Mark as read',
  work: 'Move to Work',
  execute: 'Do it now',
};

export function normalizeOutcome(value: unknown): InboxOutcome | null {
  const v = String(value ?? '').trim().toLowerCase();
  return (INBOX_OUTCOMES as readonly string[]).includes(v) ? (v as InboxOutcome) : null;
}

/** Denial reasons. Stable codes: the UI renders copy, tests assert identity. */
export const DENY = Object.freeze({
  no_bounded_action: 'no_bounded_action',
  external_communication: 'external_communication',
  publication: 'publication',
  irreversible_change: 'irreversible_change',
  infrastructure: 'substantial_infrastructure_change',
  financial: 'sensitive_or_financial',
  ambiguous: 'ambiguous_or_multistage',
  requires_new_permission: 'requires_new_permission',
  unverified: 'unverified_properties',
} as const);

export type DenyReason = (typeof DENY)[keyof typeof DENY];

export const DENY_COPY: Record<DenyReason, string> = {
  no_bounded_action: 'This item does not name a specific action, so it needs Guided Work.',
  external_communication: 'Anything that leaves your workspace (messages, email, posts, replies) needs Guided Work.',
  publication: 'Publishing needs Guided Work.',
  irreversible_change: 'Irreversible changes need Guided Work.',
  substantial_infrastructure_change: 'Substantial infrastructure changes need Guided Work.',
  sensitive_or_financial: 'Financial or otherwise sensitive actions need Guided Work.',
  ambiguous_or_multistage: 'This proposal is ambiguous or has more than one stage, so it needs Guided Work.',
  requires_new_permission: 'This action needs a permission you have not granted, so it needs Guided Work.',
  unverified_properties: 'This action does not declare that it is bounded and reversible, so it needs Guided Work.',
};

export type BoundedAction = {
  /** Machine name of the action, e.g. `archive_items`, `add_note`, `enable_schedule`. */
  kind?: string;
  /** One line a person reads before approving. */
  label?: string;
  /** What exactly will change. */
  description?: string;
  /** Explicit declarations. Absent is not the same as false. */
  reversible?: boolean;
  external?: boolean;
  publishes?: boolean;
  financial?: boolean;
  infrastructure?: boolean;
  multi_step?: boolean;
  steps?: unknown;
  requires_new_permission?: boolean;
  /** Agent-supplied risk label. Recorded, never trusted. */
  risk?: string;
  safe?: boolean;
  [key: string]: unknown;
};

export type PolicyVerdict =
  | { allowed: true; action: BoundedAction; actionHashInput: string; reasons: [] }
  | { allowed: false; reasons: DenyReason[]; code: 'direct_execute_denied'; message: string; suggested: 'work' };

const TEXT_DENY: Array<[DenyReason, RegExp]> = [
  [DENY.external_communication, /\b(send|sends|email|e-mail|reply|respond to|message|dm|slack|text|sms|forward|invite|contact|reach out)\b/i],
  [DENY.publication, /\b(publish|post|tweet|announce|release note|go live|ship to prod|press)\b/i],
  [DENY.irreversible_change, /\b(delete|drop|destroy|purge|wipe|overwrite|irreversibl[ey]|permanently|hard reset|force push)\b/i],
  [DENY.infrastructure, /\b(deploy|terraform|kubernetes|k8s|migration|migrate|production|prod\b|server|infra|database|dns|domain|certificate|firewall)\b/i],
  [DENY.financial, /\b(pay|payment|charge|refund|invoice|billing|price|pricing|budget|purchase|transfer|bank)\b/i],
  [DENY.requires_new_permission, /\b(permission|access|scope|credential|api key|oauth|grant)\b/i],
  [DENY.ambiguous, /\b(something|maybe|perhaps|consider|explore|investigate|figure out|look into|decide|research|plan)\b/i],
];

function hasOwn(obj: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Evaluate a proposed direct execution.
 *
 * `title` is the item's headline — the sentence a person reads before approving.
 * Denial runs over the headline and the action's own text, so a proposal cannot
 * hide a consequential verb behind safe-sounding declarations. The longer body is
 * evidence for a human, not the action, and is deliberately not scanned: it often
 * describes what will *not* happen ("nothing is sent", "no deploy"), and matching
 * a denial inside a negation would refuse safe work.
 */
export function evaluateDirectExecute(input: {
  action?: BoundedAction | null;
  title?: string;
}): PolicyVerdict {
  const action = (input.action && typeof input.action === 'object') ? input.action : null;
  const reasons = new Set<DenyReason>();

  if (!action) {
    return refuse([DENY.no_bounded_action]);
  }

  const description = String(action.description || '').trim();
  const kind = String(action.kind || '').trim();
  const label = String(action.label || '').trim();
  if (!description && !kind) reasons.add(DENY.no_bounded_action);

  // Declared properties. A declaration can deny; it can never authorize.
  if (action.external === true) reasons.add(DENY.external_communication);
  if (action.publishes === true) reasons.add(DENY.publication);
  if (action.reversible === false) reasons.add(DENY.irreversible_change);
  if (action.financial === true) reasons.add(DENY.financial);
  if (action.infrastructure === true) reasons.add(DENY.infrastructure);
  if (action.requires_new_permission === true) reasons.add(DENY.requires_new_permission);
  if (action.multi_step === true) reasons.add(DENY.ambiguous);
  if (Array.isArray(action.steps) && action.steps.length > 1) reasons.add(DENY.ambiguous);

  // Text backstop: the headline and the action's own text, never only the agent's
  // self-classification. This is what stops "safe": true from covering "publish this".
  const presented = [kind, label, description, input.title]
    .filter(Boolean).join(' \n ');
  for (const [reason, re] of TEXT_DENY) if (re.test(presented)) reasons.add(reason);

  // Default deny: without an explicit reversible, internal declaration the action
  // is not proven bounded. An older agent that declares nothing escalates.
  if (!hasOwn(action, 'reversible') || action.reversible !== true) reasons.add(DENY.unverified);
  if (action.external === undefined) reasons.add(DENY.unverified);

  if (reasons.size) return refuse([...reasons]);
  return {
    allowed: true,
    action,
    actionHashInput: JSON.stringify({
      kind, label, description,
      reversible: true, external: false,
      details: action.details ?? null,
    }),
    reasons: [],
  };
}

function refuse(reasons: DenyReason[]): PolicyVerdict {
  const primary = reasons[0];
  return {
    allowed: false, reasons, code: 'direct_execute_denied',
    message: DENY_COPY[primary],
    suggested: 'work',
  };
}

/** The outcomes an item offers, given what it declares and what it has recorded. */
export function outcomesFor(item: {
  actionable: boolean;
  declaredOutcome?: unknown;
  executionProposal?: unknown;
  knownOutcome?: InboxOutcome | null;
  readOnly?: boolean;
}): InboxOutcome[] {
  if (item.readOnly) return ['read'];
  const list: InboxOutcome[] = ['read'];
  if (item.actionable || item.knownOutcome === 'work') list.push('work');
  if (item.executionProposal && item.knownOutcome !== 'work') list.push('execute');
  return [...new Set(list)];
}
