// Baijie metric-platform shared vocabulary and cadence budgets.
//
// One definition for the API, the renderer and the CLI so none of them can invent
// a status word, a window kind or a freshness threshold (B01 IA §4.2/§4.3,
// B01 MR §1–§3, DECISIONS.md Decision 1/3). Kept in worker/objects because that
// is where the other single-source product vocabularies live (`KINDS` and
// `workflow-installations.ts` deriveInstallationState); tests import this file
// directly, as they do for workflow-installations.ts.
//
// Stored measurement status is deliberately narrow: `needs_access`, `stale` and
// `working` are derived at read time, never stored.

export const MEASUREMENT_STATUSES = Object.freeze(['ok', 'unknown', 'unavailable', 'failed']);
export const METRIC_WINDOW_KINDS = Object.freeze(['snapshot', 'day', 'trailing_days', 'month_to_date']);
export const METRIC_UNITS = Object.freeze([
  'count', 'currency', 'percent', 'rating', 'duration', 'position', 'number',
]);
export const COLLECTION_CADENCES = Object.freeze(['daily', 'weekly']);
export const GROUP_LIFECYCLE_INTENTS = Object.freeze(['setup', 'active', 'paused', 'retired']);
export const METRIC_LIFECYCLE_INTENTS = Object.freeze(['active', 'paused', 'retired']);
export const OBSERVATION_STATUSES = Object.freeze(['ok', 'needs_access', 'failed', 'partial']);

// Derived per-metric states (IA §4.3.1) and group display statuses (IA §4.3.2).
export const METRIC_STATES = Object.freeze([
  'needs_access', 'failed', 'unavailable', 'stale', 'unknown', 'working',
]);
export const GROUP_DISPLAY_STATUSES = Object.freeze([
  'retired', 'paused', 'needs_access', 'failing', 'awaiting_setup', 'stale', 'active', 'partial',
]);

// Narrative report section kinds (MR §5.1). Unknown kinds are skipped by the renderer.
export const REPORT_NARRATIVE_SECTION_KINDS = Object.freeze([
  'project_progress', 'completed_work', 'operational_updates',
]);

export type MeasurementStatus = 'ok' | 'unknown' | 'unavailable' | 'failed';
export type MetricWindowKind = 'snapshot' | 'day' | 'trailing_days' | 'month_to_date';
export type MetricUnit = 'count' | 'currency' | 'percent' | 'rating' | 'duration' | 'position' | 'number';
export type CollectionCadence = 'daily' | 'weekly';
export type GroupLifecycleIntent = 'setup' | 'active' | 'paused' | 'retired';
export type MetricLifecycleIntent = 'active' | 'paused' | 'retired';
export type ObservationStatus = 'ok' | 'needs_access' | 'failed' | 'partial';
export type MetricState = 'needs_access' | 'failed' | 'unavailable' | 'stale' | 'unknown' | 'working';
export type GroupDisplayStatus =
  | 'retired' | 'paused' | 'needs_access' | 'failing' | 'awaiting_setup' | 'stale' | 'active' | 'partial';

const HOUR_MS = 60 * 60 * 1000;

/** Cadence interval in hours: 24 h daily, 168 h weekly. Unknown cadence is daily. */
export function cadenceIntervalHours(cadence: CollectionCadence | string | null | undefined): number {
  return cadence === 'weekly' ? 7 * 24 : 24;
}

/**
 * Observation TTL = max(24h, cadence_interval + 6h):
 * 30 h daily, 174 h weekly (IA §4.2). An observation is fresh while
 * `now - observed_at <= observationTtl`.
 */
export function observationTtlHours(cadence: CollectionCadence | string | null | undefined): number {
  return Math.max(24, cadenceIntervalHours(cadence) + 6);
}

/**
 * Metric effective freshness = max(metric.freshness_hours, cadence_interval + 12h):
 * 36 h daily, 180 h (7.5 days) weekly (IA §4.2, MR §3, Decision 3). The stale
 * threshold is derived, never stored.
 */
export function effectiveFreshnessHours(
  freshnessHours: number | null | undefined,
  cadence: CollectionCadence | string | null | undefined,
): number {
  const declared = Number.isFinite(freshnessHours) ? Number(freshnessHours) : 36;
  return Math.max(declared, cadenceIntervalHours(cadence) + 12);
}

/** True while `now - observedAt` is within the cadence-derived observation TTL. */
export function isObservationFresh(
  observedAt: string | null | undefined,
  cadence: CollectionCadence | string | null | undefined,
  now: string | Date = new Date(),
): boolean {
  if (!observedAt) return false;
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) return false;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) return false;
  return nowMs - observedMs <= observationTtlHours(cadence) * HOUR_MS;
}

/** True when an `ok` reading is older than the metric's effective freshness. */
export function isMetricStale(
  collectedAt: string | null | undefined,
  freshnessHours: number | null | undefined,
  cadence: CollectionCadence | string | null | undefined,
  now: string | Date = new Date(),
): boolean {
  if (!collectedAt) return false;
  const collectedMs = Date.parse(collectedAt);
  if (!Number.isFinite(collectedMs)) return false;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) return false;
  return nowMs - collectedMs > effectiveFreshnessHours(freshnessHours, cadence) * HOUR_MS;
}

/**
 * User-facing group status label (IA §4.3.2/§4.3.3, Decision 1). The bare word
 * "Active" is never a user-facing label: `active` renders as "Tracking N of N
 * metrics" and `partial` as "Tracking M of N metrics".
 */
export function groupStatusLabel(
  displayStatus: GroupDisplayStatus,
  workingMetrics: number,
  totalMetrics: number,
): string {
  switch (displayStatus) {
    case 'retired': return 'Retired';
    case 'paused': return 'Paused';
    case 'needs_access': return 'Needs access';
    case 'failing': return 'Failing';
    case 'awaiting_setup': return 'Setting up';
    case 'stale': return 'Stale';
    case 'active': return `Tracking ${totalMetrics} of ${totalMetrics} metrics`;
    case 'partial': return `Tracking ${workingMetrics} of ${totalMetrics} metrics`;
    default: return '';
  }
}
