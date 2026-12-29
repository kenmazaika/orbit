// Shared domain constants and validation for the Orbit object model.

export const DEFAULT_WORKSPACE = Object.freeze({ id: 'ws_ken', slug: 'ken', name: 'Ken' });

export const KINDS = Object.freeze({
  artifact: 'orbit.artifact',
  feedback: 'orbit.feedback',
  message: 'orbit.message',
  inbox: 'orbit.inbox',
  decision: 'orbit.decision',
  dispatch: 'orbit.dispatch',
  dispatchFeedback: 'orbit.dispatch_feedback',
  review: 'orbit.review',
  result: 'orbit.result',
  publication: 'orbit.publication',
  contextHandoff: 'orbit.context_handoff',
  // Evaluation reuses the object model; these are object kinds, not new tables.
  evaluationBatch: 'orbit.evaluation_batch',
  evaluationItem: 'orbit.evaluation_item',
  evaluationPair: 'orbit.evaluation_pair',
  evaluationLabel: 'orbit.evaluation_label',
  // Immutable judgment, distinct from the request-shaped orbit.feedback.
  feedbackRating: 'orbit.feedback_rating',
  // Files: folders and files are ordinary object rows; writes only through
  // the files service (`worker/objects/files.ts`), never the generic routes.
  folder: 'orbit.folder',
  file: 'orbit.file',
  // Baijie metric platform (sprint 11, B01 IA §1.1): groups, metrics, setup
  // requests and daily reports are ordinary object rows; the measurement time
  // series is the additive `obj_measurements` table (migration 0029).
  metricGroup: 'orbit.metric_group',
  metric: 'orbit.metric',
  metricRequest: 'orbit.metric_request',
  dailyReport: 'orbit.daily_report',
});

// Kinds whose writes bypass the generic object routes. Reads (GET /objects/:id,
// resolve) keep working because they are ordinary rows.
export const FILES_ONLY_KINDS = Object.freeze([KINDS.folder, KINDS.file]);

// Files limits (ARCHITECTURE.md D10, §4.2). Env vars override in production:
// ORBIT_FILES_MAX_BYTES, ORBIT_FILES_WORKSPACE_QUOTA, ORBIT_FILES_INSTALL_QUOTA,
// ORBIT_FILES_RATE_*, ORBIT_FILES_MAX_CONCURRENT_UPLOADS, ORBIT_FILES_RESERVATION_TTL_SECONDS.
export const FILES_MAX_BYTES = 25 * 1024 * 1024;      // 25 MiB per file
export const FILES_TEXT_MAX = 1024 * 1024;            // 1 MiB inline text body
export const FILES_QUOTA = 2 * 1024 * 1024 * 1024;    // 2 GiB live bytes per workspace
export const FILES_INSTALL_QUOTA = 10 * 1024 * 1024 * 1024; // 10 GiB across the installation (R2 free tier)
export const FILES_RATE_UPLOAD_PER_MIN = 30;          // upload requests per workspace per minute
export const FILES_RATE_UPLOAD_INSTALL_PER_MIN = 120; // upload requests installation-wide per minute
export const FILES_RATE_REQUESTS_PER_MIN = 120;       // all /files,/folders requests per workspace per minute
export const FILES_RATE_REQUESTS_INSTALL_PER_MIN = 600; // all /files,/folders requests installation-wide per minute
export const FILES_MAX_CONCURRENT_UPLOADS = 4;        // in-flight uploads per workspace
export const FILES_RESERVATION_TTL_SECONDS = 120;     // stale upload reservation release
export const FILES_ZIP_MAX_ENTRIES = 200;
export const FILES_ZIP_MAX_BYTES = 200 * 1024 * 1024; // 200 MiB uncompressed
// Retention (ARCHITECTURE §5, D11–D13). Env vars override:
// ORBIT_FILES_TEMP_TTL_SECONDS (604800), ORBIT_FILES_TOMBSTONE_HOURS (24),
// ORBIT_FILES_LEGACY_GRACE_DAYS (14).
// Pending-transfer max retention (corrective card C05B, Ken 2026-12-19 14:45 PT):
// an UNATTESTED temporary-transfer file must not accumulate in R2 forever when an
// agent is disconnected/uninstalled/never configured. It is pending-expired at
// max(created_at, policy_started_at) + ORBIT_FILES_PENDING_MAX_DAYS (default 30 d),
// with an Inbox warning at ORBIT_FILES_PENDING_WARN_DAYS (default 7 d) and an
// optional final warning at ORBIT_FILES_PENDING_FINAL_WARN_DAYS (default 1 d).
// Attested files are governed only by the durable TTL + freshness gate (C04).
export const FILES_PENDING_MAX_DAYS = 30;
export const FILES_PENDING_WARN_DAYS = 7;
export const FILES_PENDING_FINAL_WARN_DAYS = 1;
// Prospective policy effective timestamp: pre-existing unattested temp rows get
// max(created_at, policy_started_at) + max retention, so no existing file can become
// immediately due and every user gets the full notice window. Override per
// environment with ORBIT_FILES_PENDING_POLICY_STARTED_AT.
export const FILES_PENDING_POLICY_STARTED_AT = '2026-12-19T22:45:00.000Z';
export const FILES_TEMP_TTL_SECONDS = 604800;         // 7 days of inactivity for temp files
// Addendum A.2 (2026-12-19 14:30 PT): an attestation alone must not allow eviction
// forever. Expiry eligibility also requires a RECENT verification: the bridge's top
// attestation row has verified_at >= now - ORBIT_FILES_DURABLE_FRESHNESS_SECONDS.
// Default 72 h sits comfortably above the ~6 h bridge reconcile interval, so a
// healthy bridge always refreshes before the window closes, while a disconnected
// bridge stops being allowed to have files evicted after 3 days.
export const FILES_DURABLE_FRESHNESS_SECONDS = 259200; // 72 hours
export const FILES_TOMBSTONE_HOURS = 24;              // deleted metadata row lifetime (unreferenced)
export const FILES_LEGACY_GRACE_DAYS = 14;            // extra grace when an operator applies retention to legacy files
export const FILES_ACCESS_TOUCH_SECONDS = 3600;       // min interval for last_accessed_at writes

export const ARTIFACT_FILE_ROLES = Object.freeze(['include', 'reference', 'cover']);

// Kinds whose contents are judgments or evaluation records. They may only be
// created/updated through their dedicated model functions, never through the
// generic object routes (which would let a caller forge a rating or a label).
export const IMMUTABLE_OBJECT_KINDS = Object.freeze([
  KINDS.feedbackRating, KINDS.evaluationLabel, KINDS.evaluationItem, KINDS.evaluationPair,
]);
export const PROTECTED_OBJECT_KINDS = Object.freeze([...IMMUTABLE_OBJECT_KINDS, KINDS.evaluationBatch]);

// What a workflow is expected to produce. The declaration fixes the output
// contract (what the bridge must post, what the UI may show); the persisted
// result is what actually decides the presentation.
export const RESULT_KINDS = Object.freeze(['review', 'revision', 'asset', 'publication', 'other']);

export const WORKFLOW_DEFINITIONS = Object.freeze([
  // Blog author first: it is the default selection in the composer.
  { id: 'blog-author', label: 'Blog author', resultKind: 'revision' },
  { id: 'blog-critic', label: 'Blog critic', resultKind: 'review' },
  { id: 'editorial-critic', label: 'Editorial critic', resultKind: 'review' },
  { id: 'seo-retrofit', label: 'SEO retrofit', resultKind: 'revision' },
  { id: 'signup-retrofit', label: 'Sign-up retrofit', resultKind: 'revision' },
  {
    id: 'generate-masthead', label: 'Generate masthead', resultKind: 'asset',
    options: [
      { key: 'approach', label: 'Approach', type: 'select', values: ['new', 'reference'], default: 'new' },
      { key: 'referenceAssetId', label: 'Reference image', type: 'asset', dependsOn: 'approach=reference' },
      { key: 'provider', label: 'Generator', type: 'select', values: ['grok', 'openai'], default: 'grok' },
    ],
  },
  {
    id: 'publish-post', label: 'Publish blog post', resultKind: 'publication',
    options: [
      { key: 'destination', label: 'Destination', type: 'select', values: ['notes-from-the-loop'], default: 'notes-from-the-loop' },
      { key: 'updateIfPublished', label: 'Update existing post', type: 'boolean', default: true },
    ],
  },
]);

export const DEFAULT_WORKFLOW = 'blog-author';

export function workflowDefinition(id) {
  return WORKFLOW_DEFINITIONS.find((w) => w.id === id) || null;
}

export function workflowResultKind(id: string | null | undefined) {
  return workflowDefinition(id)?.resultKind || null;
}

export const ACTION_STATUS = Object.freeze([
  'pending', 'claimed', 'working', 'needs_input', 'completed', 'failed', 'stale', 'cancelled',
]);

// Legacy poc_requests.status -> object action status.
export const LEGACY_ACTION_STATUS = Object.freeze({
  submitted: 'pending',
  working: 'claimed',
  needs_input: 'needs_input',
  completed: 'completed',
  failed: 'failed',
  stale: 'stale',
});

// Object action status -> legacy status (for export-before-rollback).
export const ACTION_TO_LEGACY = Object.freeze({
  pending: 'submitted',
  claimed: 'working',
  working: 'working',
  needs_input: 'needs_input',
  completed: 'completed',
  failed: 'failed',
  stale: 'stale',
  cancelled: 'failed',
});

export const WORKFLOWS = Object.freeze(WORKFLOW_DEFINITIONS.map((w) => w.id));

// D5 (onboarding v2): this list is one person's publication set. It used to be
// served to every workspace as the artifact workflow picker, which taught every
// new user that Orbit is a blogging tool. It survives only as the fallback for
// the personal workspace until that workspace's own catalog is synced.
export const LEGACY_PERSONAL_WORKFLOW_KINDS = Object.freeze(
  Object.fromEntries(WORKFLOW_DEFINITIONS.map((w) => [w.id, w.resultKind])),
);
export const MAX_TEXT = 20_000;
export const MAX_IMAGE_BYTES = 2_500_000;
export const IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
// Claim lease. Kept short so a crashed bridge is reclaimed quickly; the worker
// renews it every HEARTBEAT_MS while the agent runs (4x safety margin).
export const LEASE_MS = 120_000;
export const HEARTBEAT_MS = 30_000;
export const MAX_ATTEMPTS = 3;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 10 * 60_000;

export function isKind(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_-]*)+$/.test(value);
}

export function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

export function clampText(value, max = MAX_TEXT) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

export function nowIso() {
  return new Date().toISOString();
}

export function uuid() {
  return crypto.randomUUID();
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function json(value: any, fallback: any = {}) {
  try {
    const parsed = JSON.parse(value);
    return parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}
