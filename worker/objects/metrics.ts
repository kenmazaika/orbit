// Baijie metric platform — groups, metrics, observations, measurements, setup
// requests and the derived status contract (sprint 11, card I02).
//
// Contract: design/B01-information-architecture.md §1–§6,
// design/B01-metric-report-requirements.md §1–§4, §8,
// design/B01-onboarding-options.md §4.1–4.5, §5, design/contract/*.
//
// Storage: tracked groups, metrics and setup requests are ordinary obj_objects
// rows (`orbit.metric_group`, `orbit.metric`, `orbit.metric_request`);
// measurements live in the additive `obj_measurements` table (migration 0029).
//
// Two writers, never the same field (IA §5):
//   Orbit owns intent (title, unit, period, cadence, lifecycle, report visibility);
//   the agent owns execution evidence (measurements + observations).
// Display status is derived at read time from intent + evidence with the exact
// precedence in IA §4.3; it is never stored, and an expired observation can never
// produce `active` or `partial`.
//
// Auth: agent metric routes require the existing objects:read / objects:write
// scopes (enforced by the hosted overlay's requiredScope and the bridge token in
// self-hosted); the setup-request routes are human-only, using the same
// `principal.kind !== 'user'` gate as every other human-only route.

import { first, all, run, type Db } from './repo.ts';
import { KINDS, clampText, nowIso, json } from './types.ts';
import { createAction, recordEvent, updateObject, type Principal } from './service.ts';
import {
  MEASUREMENT_STATUSES,
  METRIC_WINDOW_KINDS,
  METRIC_UNITS,
  COLLECTION_CADENCES,
  GROUP_LIFECYCLE_INTENTS,
  METRIC_LIFECYCLE_INTENTS,
  OBSERVATION_STATUSES,
  type MetricState,
  type GroupDisplayStatus,
  effectiveFreshnessHours,
  isObservationFresh,
  isMetricStale,
  groupStatusLabel,
} from './metrics-vocab.ts';
import { validTimezone, listAgents } from './workflow-installations.ts';
import { readReadinessFor, connectionReadiness } from './readiness.ts';

const ok = (data: any, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = (code: string, status = 400, extra: any = {}) => ok({ error: code, ...extra }, status);

const GROUP = KINDS.metricGroup;
const METRIC = KINDS.metric;
const REQUEST = KINDS.metricRequest;

const GROUP_SLUG_RE = /^[a-z0-9-]{2,40}$/;
const METRIC_KEY_RE = /^[a-z0-9_]{2,40}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const METRIC_MARK_STATUSES = Object.freeze(['ok', 'needs_access', 'unavailable', 'failed', 'unknown']);
const REQUEST_STATUSES = Object.freeze(['open', 'working', 'needs_input', 'done', 'failed', 'cancelled']);
const ATTENTION_RULE_KINDS = Object.freeze(['value_at_most', 'value_below', 'delta_pct_below', 'status_is']);
const DIRECTIONS = Object.freeze(['higher_is_better', 'lower_is_better', 'neutral']);

const DEFAULT_PRECISION: Record<string, number> = {
  count: 0, currency: 2, percent: 1, rating: 2, duration: 0, position: 1, number: 0,
};
const DEFAULT_COMPARISON: Record<string, string> = {
  snapshot: 'previous_snapshot', day: 'previous_period',
  trailing_days: 'previous_period', month_to_date: 'previous_period',
};

// ------------------------------------------------------------------ helpers ---

function newPrefixedId(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `${prefix}_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** token-shaped strings and local secret paths never travel through metric text (ON §7, AC-I4 S7). */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\bghp_[A-Za-z0-9]{8,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i,
  /\bpass\s+show\b/i,
  /~\/\.config\b/,
  /~\/\.ssh\b/,
  /\/(?:Users|home)\/[A-Za-z0-9._-]+\/\.config\b/,
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*\S{8,}/i,
];

export function containsSecret(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  return SECRET_PATTERNS.some((re) => re.test(text));
}

function scanText(value: unknown): boolean {
  if (typeof value === 'string') return containsSecret(value);
  if (Array.isArray(value)) return value.some((v) => scanText(v));
  if (value && typeof value === 'object') {
    return Object.values(value).some((v) => scanText(v));
  }
  return false;
}

/** Dedupe normalization: lowercase, trim, collapse whitespace, strip punctuation (IA §6.1, ON §5). */
export function normalizeKeyText(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Auto slug from a title; always satisfies ^[a-z0-9-]{2,40}$. */
export function slugifyTitle(title: unknown): string {
  let s = String(title ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > 40) s = s.slice(0, 40).replace(/-+$/g, '');
  if (s.length < 2) s = s ? `track-${s}` : 'tracked-group';
  return s;
}

function normalizeExplicitSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > 40) s = s.slice(0, 40).replace(/-+$/g, '');
  return GROUP_SLUG_RE.test(s) ? s : null;
}

function normalizeMetricKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '').slice(0, 40);
  return METRIC_KEY_RE.test(s) ? s : null;
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(t)) return false;
  return new Date(t).toISOString().slice(0, 10) === value;
}

function toIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function minusMinutes(hhmm: string, minutes: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  const total = ((h * 60 + m - minutes) % 1440 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function asOfDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function plainObject(v: unknown): boolean {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export async function workspaceDefaults(db: Db, workspaceId: string) {
  const row: any = await first(db, 'SELECT settings_json FROM obj_workspaces WHERE id = ?', workspaceId);
  let settings: any = {};
  try { settings = JSON.parse(row?.settings_json || '{}'); } catch { settings = {}; }
  const rawReport = settings?.daily_report?.report_time || settings?.report_time;
  const reportTime = typeof rawReport === 'string' && HHMM_RE.test(rawReport) ? rawReport : '07:00';
  const rawTz = settings?.daily_report?.timezone || settings?.timezone;
  const timezone = typeof rawTz === 'string' && validTimezone(rawTz) ? rawTz : 'UTC';
  return { report_time: reportTime, timezone, collection_time: minusMinutes(reportTime, 30) };
}

// ------------------------------------------------------- derived status (IA §4.3) ---

/**
 * Per-metric status (IA §4.3.1), first match wins:
 *   1 needs_access (fresh observation marks it, and it is not working)
 *   2 failed        (newest reading status = failed)
 *   3 unavailable   (newest reading status = unavailable)
 *   4 stale         (newest reading ok but older than effective freshness)
 *   5 unknown       (no measurement yet, or newest reading status = unknown)
 *   6 working       (newest reading ok and within effective freshness)
 */
export function deriveMetricState(input: {
  latest: any | null;
  markNeedsAccess: boolean;
  freshnessHours?: number | null;
  cadence?: string | null;
  now?: string | Date;
}): MetricState {
  const { latest, markNeedsAccess } = input;
  const cadence = input.cadence || 'daily';
  const now = input.now ?? new Date();
  let base: MetricState;
  if (!latest) base = 'unknown';
  else if (latest.status === 'ok') {
    base = isMetricStale(latest.collected_at, input.freshnessHours ?? 36, cadence, now) ? 'stale' : 'working';
  } else if (latest.status === 'failed') base = 'failed';
  else if (latest.status === 'unavailable') base = 'unavailable';
  else base = 'unknown';
  if (markNeedsAccess && base !== 'working') return 'needs_access';
  return base;
}

/**
 * Group display status (IA §4.3.2), first match wins. `metricStates` holds the
 * derived states of the group's ACTIVE metrics only; N = length, M = working.
 * `observation` is passed only when it is fresh for the group's cadence.
 *
 * An expired/missing observation can never produce `active` or `partial`
 * (IA §4.2); when readings still exist the group reads `stale` until the agent
 * confirms again (J7: no fresh observation within the cadence TTL -> Stale).
 */
export function deriveGroupDisplay(input: {
  lifecycleIntent?: string | null;
  observation: any | null;
  observationFresh: boolean;
  metricStates: MetricState[];
  anyOkReading: boolean;
}): { display_status: GroupDisplayStatus; working_metrics: number; total_metrics: number; status_label: string } {
  const lifecycle = input.lifecycleIntent || 'setup';
  const N = input.metricStates.length;
  const M = input.metricStates.filter((s) => s === 'working').length;
  const finish = (status: GroupDisplayStatus) => ({
    display_status: status, working_metrics: M, total_metrics: N,
    status_label: groupStatusLabel(status, M, N),
  });

  if (lifecycle === 'retired') return finish('retired');
  if (lifecycle === 'paused') return finish('paused');

  const obsStatus = input.observationFresh ? input.observation?.status : null;
  if (M === 0 && (obsStatus === 'needs_access' || obsStatus === 'partial')) return finish('needs_access');
  if (M === 0 && (obsStatus === 'failed' || input.metricStates.includes('failed'))) return finish('failing');
  // No verified reading yet, or the group is still in setup (one writer, one moment:
  // only observe sets `active`, and only with a first ok measurement).
  if (lifecycle === 'setup' || !input.anyOkReading) return finish('awaiting_setup');
  if (M > 0 && input.observationFresh) {
    if (M === N) return finish('active');
    return finish('partial');
  }
  // M = 0 (all readings stale / failed / unavailable / unknown) or an expired
  // observation: the last real value is shown, marked stale.
  return finish('stale');
}

/** Short user-facing words for an ask, e.g. "Sign in to X in the browser ..." -> "X sign-in". */
export function askShortPhrase(ask: unknown): string | null {
  const text = String(ask ?? '').trim();
  if (!text) return null;
  const signIn = /sign in to (?:your )?(.+)/i.exec(text);
  if (signIn) {
    const target = signIn[1]
      .split(/\s+(?:in the browser|so|then|and|to)\s+/i)[0]
      .replace(/\bprovider\b/i, '')
      .replace(/\baccount\b/i, '')
      .replace(/[.,;:].*$/, '')
      .trim();
    if (target) return `${target} sign-in`;
  }
  const apiKey = /add an api key for ([^,.;]+)/i.exec(text);
  if (apiKey) {
    const target = apiKey[1].split(/\s+to\s+/i)[0].replace(/\bprovider\b/i, '').trim();
    if (target) return `${target} API key`;
  }
  return null;
}

export function buildAttention(input: {
  blocked: Array<{ metric_id: string; status: MetricState; ask?: string | null }>;
  total: number;
}) {
  const blocked = input.blocked;
  const B = blocked.length;
  const N = input.total;
  const counts: Record<string, number> = {
    needs_access: 0, failed: 0, unavailable: 0, stale: 0, unknown: 0,
  };
  const byAsk = new Map<string, { ask: string; short: string | null; metric_ids: string[] }>();
  for (const b of blocked) {
    counts[b.status] = (counts[b.status] || 0) + 1;
    if (b.status === 'needs_access') {
      const ask = String(b.ask || '').trim();
      const key = normalizeKeyText(ask) || '(ask)';
      if (!byAsk.has(key)) byAsk.set(key, { ask, short: askShortPhrase(ask), metric_ids: [] });
      byAsk.get(key)!.metric_ids.push(b.metric_id);
    }
  }
  const waitCount = counts.unknown || 0;
  const needsCount = counts.needs_access || 0;
  if (B === 0) {
    return {
      needed: false, blocked: 0, total: N, line: null,
      needs_access: 0, waiting_for_history: 0, failed: 0, unavailable: 0, stale: 0,
      reasons: [] as any[],
    };
  }
  const reasons: any[] = [];
  for (const entry of byAsk.values()) {
    reasons.push({
      kind: 'needs_access', count: entry.metric_ids.length,
      ask: entry.ask || null, short: entry.short, metric_ids: entry.metric_ids,
    });
  }
  if (waitCount) reasons.push({ kind: 'waiting_for_history', count: waitCount });
  if (counts.failed) reasons.push({ kind: 'failed', count: counts.failed });
  if (counts.unavailable) reasons.push({ kind: 'unavailable', count: counts.unavailable });
  if (counts.stale) reasons.push({ kind: 'stale', count: counts.stale });

  let line: string;
  if (needsCount === B && byAsk.size === 1) {
    const only = [...byAsk.values()][0];
    line = only.short
      ? `${B} of ${N} metrics need your ${only.short}`
      : `${B} of ${N} metrics need attention`;
    if (!only.short) line = `${line} · ${only.ask}`;
  } else {
    line = `${B} of ${N} metrics need attention`;
    for (const entry of byAsk.values()) {
      if (entry.short) line += ` · ${entry.metric_ids.length} need your ${entry.short}`;
    }
  }
  return {
    needed: true, blocked: B, total: N, line,
    needs_access: needsCount, waiting_for_history: waitCount,
    failed: counts.failed || 0, unavailable: counts.unavailable || 0, stale: counts.stale || 0,
    reasons,
  };
}

// -------------------------------------------------------------- views --------

function measurementView(row: any) {
  if (!row) return null;
  const value = row.value === null || row.value === undefined ? null : Number(row.value);
  return {
    id: row.id, metric_id: row.metric_id, group_id: row.group_id,
    window_kind: row.window_kind, window_days: row.window_days ?? null,
    period_start: row.period_start, period_end: row.period_end,
    value: row.status === 'ok' && value !== null ? value : null,
    unit: row.unit, currency: row.currency ?? null, status: row.status,
    source: row.source,
    flags: json(row.flags_json, []), provenance: json(row.provenance_json, {}),
    collected_at: row.collected_at,
    migration_run_id: row.migration_run_id || null,
    superseded_at: row.superseded_at || null,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

function metricStatusWord(state: MetricState, metric: any, latest: any): string | null {
  switch (state) {
    case 'working': return null;
    case 'needs_access': return 'Needs access';
    case 'failed': return "Couldn't collect";
    case 'unavailable': return `Not available from ${metric.source || 'the source'}`;
    case 'stale': return `Stale · as of ${asOfDate(latest?.collected_at)}`;
    case 'unknown': return 'Not collected yet';
    default: return null;
  }
}

function metricViewFor(input: {
  metricRow: any; latest: any | null; observationFresh: boolean;
  mark: any | null; needs: string[]; cadence: string; now: Date;
}) {
  const { metricRow, latest, observationFresh, mark, needs, cadence, now } = input;
  const d = json(metricRow.data_json);
  const lifecycle = METRIC_LIFECYCLE_INTENTS.includes(d.lifecycle_intent) ? d.lifecycle_intent : 'active';
  const freshnessHours = Number.isFinite(d.freshness_hours) ? Number(d.freshness_hours) : 36;
  const markNeedsAccess = Boolean(observationFresh && mark && mark.status === 'needs_access');
  const state = deriveMetricState({ latest, markNeedsAccess, freshnessHours, cadence, now });
  const effectiveFreshness = effectiveFreshnessHours(freshnessHours, cadence);
  const ask = markNeedsAccess ? (mark?.note || needs[0] || null) : null;
  const nextStep = (markNeedsAccess ? (mark?.note || needs[0] || null) : null) || d.next_step || null;
  const isActive = lifecycle === 'active';
  const status: MetricState | string = isActive ? state : lifecycle;
  const latestView = measurementView(latest);
  const lastOk = latest && latest.status === 'ok' ? Number(latest.value) : null;
  return {
    id: metricRow.id,
    group_id: d.group_id || null,
    key: d.key || null,
    label: d.label || metricRow.title,
    unit: d.unit || 'number',
    currency: d.currency || null,
    precision: Number.isFinite(d.precision) ? Number(d.precision) : DEFAULT_PRECISION[d.unit] ?? 0,
    unit_label: d.unit_label || null,
    window_kind: d.window_kind || 'snapshot',
    window_days: d.window_days ?? null,
    comparison: d.comparison || DEFAULT_COMPARISON[d.window_kind] || 'previous_period',
    direction: d.direction || 'higher_is_better',
    source: d.source || null,
    source_url: d.source_url || null,
    freshness_hours: freshnessHours,
    effective_freshness_hours: effectiveFreshness,
    glance: Boolean(d.glance),
    include_in_report: d.include_in_report !== false,
    lifecycle_intent: lifecycle,
    attention_rules: Array.isArray(d.attention_rules) ? d.attention_rules : [],
    next_step: d.next_step || null,
    notes: d.notes || null,
    created_at: metricRow.created_at,
    updated_at: metricRow.updated_at,
    // Derived evidence fields (computed at read time, never stored):
    status,
    status_label: isActive
      ? metricStatusWord(state, d, latest)
      : (lifecycle === 'paused' ? 'Paused' : 'Retired'),
    stale: isActive && state === 'stale',
    waiting_for_history: isActive && state === 'unknown',
    blocked_reason: isActive
      ? (state === 'working' ? null
        : state === 'needs_access' ? 'needs_access'
        : state === 'unknown' ? 'waiting_for_history'
        : state)
      : lifecycle,
    ask: ask || null,
    ask_short: ask ? askShortPhrase(ask) : null,
    next_step_resolved: nextStep,
    observation_note: mark?.note || null,
    latest: latestView,
    value: latestView && latestView.status === 'ok' ? lastOk : null,
    collected_at: latest && latest.status === 'ok' ? latest.collected_at : null,
  };
}

export function buildGroupBundle(input: {
  groupRow: any;
  metricRows: any[];
  currentMeasurements: any[];
  now: Date;
}) {
  const { groupRow, metricRows, currentMeasurements, now } = input;
  const g = json(groupRow.data_json);
  const cadence = COLLECTION_CADENCES.includes(g.collection_cadence) ? g.collection_cadence : 'daily';
  const lifecycle = GROUP_LIFECYCLE_INTENTS.includes(g.lifecycle_intent) ? g.lifecycle_intent : 'setup';
  const observation = plainObject(g.observation) ? g.observation : null;
  const observationFresh = observation ? isObservationFresh(observation.observed_at, cadence, now) : false;
  const needs: string[] = Array.isArray(observation?.needs) ? observation.needs.map(String) : [];
  const marks = new Map<string, any>();
  if (observationFresh && Array.isArray(observation?.metrics)) {
    for (const m of observation.metrics) {
      if (m && typeof m.metric_id === 'string' && !marks.has(m.metric_id)) marks.set(m.metric_id, m);
    }
  }
  const inGroup = metricRows.filter((m) => json(m.data_json).group_id === groupRow.id);
  // currentMeasurements arrive newest first (collected_at DESC, created_at DESC)
  const latestByMetric = new Map<string, any>();
  const seriesByMetric = new Map<string, any[]>();
  for (const row of currentMeasurements) {
    if (row.group_id !== groupRow.id) continue;
    if (!latestByMetric.has(row.metric_id)) latestByMetric.set(row.metric_id, row);
    if (!seriesByMetric.has(row.metric_id)) seriesByMetric.set(row.metric_id, []);
    seriesByMetric.get(row.metric_id)!.push(row);
  }
  const metricViews = inGroup.map((m) => metricViewFor({
    metricRow: m, latest: latestByMetric.get(m.id) || null,
    observationFresh, mark: marks.get(m.id) || null, needs, cadence, now,
  }));
  const activeViews = metricViews.filter((v) => v.lifecycle_intent === 'active');
  const states = activeViews.map((v) => v.status as MetricState);
  const anyOkReading = activeViews.some((v) => v.latest && v.latest.status === 'ok');
  const derived = deriveGroupDisplay({
    lifecycleIntent: lifecycle, observation: observationFresh ? observation : null,
    observationFresh, metricStates: states, anyOkReading,
  });
  const blocked = activeViews
    .filter((v) => v.status !== 'working')
    .map((v) => ({ metric_id: v.id, status: v.status as MetricState, ask: v.ask }));
  const attention = buildAttention({ blocked, total: activeViews.length });
  // latest: newest current measurement among the group's active metrics
  let latest: any = null;
  for (const v of activeViews) if (v.latest && (!latest || String(v.latest.collected_at) > String(latest.collected_at))) latest = v.latest;

  const group = {
    id: groupRow.id,
    title: groupRow.title,
    slug: groupRow.slug,
    purpose: g.purpose || '',
    lifecycle_intent: lifecycle,
    collection_cadence: cadence,
    collection_time: g.collection_time || null,
    timezone: g.timezone || null,
    include_in_report: g.include_in_report !== false,
    glance_metric_ids: Array.isArray(g.glance_metric_ids) ? g.glance_metric_ids : [],
    request_id: g.request_id || null,
    created_at: groupRow.created_at,
    updated_at: groupRow.updated_at,
    observation: observation ? {
      observed_at: observation.observed_at,
      status: observation.status,
      fresh: observationFresh,
      needs,
      collection: observation.collection || null,
      latest_measurement_at: observation.latest_measurement_at || null,
      metrics: Array.isArray(observation.metrics) ? observation.metrics : [],
      note: observation.note || null,
    } : null,
    display_status: derived.display_status,
    status_label: derived.status_label,
    working_metrics: derived.working_metrics,
    total_metrics: derived.total_metrics,
    blocked_metrics: Math.max(derived.total_metrics - derived.working_metrics, 0),
    attention,
    latest: latest ? measurementView(latest) : null,
  };
  return { group, metricViews, measurementViews: new Map([...seriesByMetric].map(([k, rows]) => [k, rows.map(measurementView)])), observation };
}

export async function workspaceMetricRows(db: Db, workspaceId: string, kind: string) {
  return await all(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC',
    workspaceId, kind) as any[];
}

export async function currentMeasurements(db: Db, workspaceId: string) {
  return await all(db,
    `SELECT * FROM obj_measurements
      WHERE workspace_id = ? AND superseded_at IS NULL
      ORDER BY collected_at DESC, created_at DESC, id DESC`,
    workspaceId) as any[];
}

async function resolveGroupRow(db: Db, workspaceId: string, idOrSlug: string) {
  const byId: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
    workspaceId, GROUP, idOrSlug);
  if (byId) return byId;
  const bySlug: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND slug = ? AND deleted_at IS NULL',
    workspaceId, GROUP, idOrSlug);
  return bySlug || null;
}

async function resolveMetricRow(db: Db, workspaceId: string, id: string) {
  const row: any = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
    workspaceId, METRIC, id);
  return row || null;
}

// ------------------------------------------------- metric definition rules ---

function normalizeAttentionRules(raw: unknown): { ok: true; rules: any[] } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, rules: [] };
  if (!Array.isArray(raw) || raw.length > 4) return { ok: false };
  const rules: any[] = [];
  for (const r of raw) {
    if (!plainObject(r)) return { ok: false };
    const when = String((r as any).when || '');
    if (!ATTENTION_RULE_KINDS.includes(when)) return { ok: false };
    const rule: any = { when };
    if ((r as any).title !== undefined) rule.title = clampText(String((r as any).title), 80);
    if (when === 'value_at_most') {
      const v = Number((r as any).value);
      if (!Number.isFinite(v)) return { ok: false };
      rule.value = v;
      if ((r as any).window_kind !== undefined && (r as any).window_kind !== null) {
        if (!METRIC_WINDOW_KINDS.includes(String((r as any).window_kind))) return { ok: false };
        rule.window_kind = String((r as any).window_kind);
      }
    } else if (when === 'value_below') {
      const v = Number((r as any).value);
      if (!Number.isFinite(v)) return { ok: false };
      rule.value = v;
    } else if (when === 'delta_pct_below') {
      const v = Number((r as any).value);
      if (!Number.isFinite(v) || v >= 0) return { ok: false };
      rule.value = v;
      if ((r as any).min_prior !== undefined && (r as any).min_prior !== null) {
        const mp = Number((r as any).min_prior);
        if (!Number.isFinite(mp)) return { ok: false };
        rule.min_prior = mp;
      }
    } else if (when === 'status_is') {
      const values = (r as any).values;
      if (!Array.isArray(values) || !values.length) return { ok: false };
      const clean = [...new Set(values.map(String))];
      if (clean.some((v) => v !== 'unknown' && v !== 'unavailable')) return { ok: false };
      rule.values = clean;
    }
    if (scanText(rule)) return { ok: false };
    rules.push(rule);
  }
  return { ok: true, rules };
}

type MetricFields = {
  label?: string;
  unit?: string;
  currency?: string | null;
  precision?: number;
  unit_label?: string | null;
  window_kind?: string;
  window_days?: number | null;
  comparison?: string | null;
  direction?: string;
  source?: string | null;
  source_url?: string | null;
  freshness_hours?: number;
  glance?: boolean;
  include_in_report?: boolean;
  lifecycle_intent?: string;
  attention_rules?: any[];
  next_step?: string | null;
  notes?: string | null;
};

/**
 * Validate + normalize the full metric definition (create and PATCH both go
 * through this after merging with the current row, so a partial edit can never
 * produce an incoherent definition).
 */
function normalizeMetricDefinition(input: any): { ok: true; value: MetricFields } | { ok: false; code: string; field?: string } {
  const out: MetricFields = {};

  if (input.label !== undefined) {
    const label = clampText(String(input.label ?? '').trim(), 60);
    if (!label) return { ok: false, code: 'label_required', field: 'label' };
    if (containsSecret(label)) return { ok: false, code: 'secret_in_text', field: 'label' };
    out.label = label;
  } else if (input.__require_label) {
    return { ok: false, code: 'label_required', field: 'label' };
  }

  if (input.unit !== undefined) {
    const rawUnit = String(input.unit ?? '').trim().toLowerCase();
    if (!rawUnit) return { ok: false, code: 'unit_required', field: 'unit' };
    if (scanText(rawUnit)) return { ok: false, code: 'secret_in_text', field: 'unit' };
    // Closed list; anything else is stored as `number` (MR §1, AC-M7) and the
    // stated label carries the meaning.
    out.unit = (METRIC_UNITS as readonly string[]).includes(rawUnit) ? rawUnit : 'number';
  } else if (input.__require_unit) {
    return { ok: false, code: 'unit_required', field: 'unit' };
  }

  if (input.currency !== undefined) {
    if (input.currency === null || input.currency === '') out.currency = null;
    else {
      const cur = String(input.currency).trim().toUpperCase();
      if (!CURRENCY_RE.test(cur)) return { ok: false, code: 'invalid_currency', field: 'currency' };
      out.currency = cur;
    }
  }
  if (input.precision !== undefined && input.precision !== null) {
    const p = Number(input.precision);
    if (!Number.isInteger(p) || p < 0 || p > 6) return { ok: false, code: 'invalid_precision', field: 'precision' };
    out.precision = p;
  }
  if (input.unit_label !== undefined) {
    const value = input.unit_label === null ? null : clampText(String(input.unit_label), 40);
    if (value && containsSecret(value)) return { ok: false, code: 'secret_in_text', field: 'unit_label' };
    out.unit_label = value || null;
  }
  if (input.window_kind !== undefined) {
    const wk = String(input.window_kind ?? '');
    if (!METRIC_WINDOW_KINDS.includes(wk)) return { ok: false, code: 'invalid_window_kind', field: 'window_kind' };
    out.window_kind = wk;
  } else if (input.__require_window_kind) {
    return { ok: false, code: 'window_kind_required', field: 'window_kind' };
  }
  if (input.window_days !== undefined) {
    if (input.window_days === null || input.window_days === '') out.window_days = null;
    else {
      const wd = Number(input.window_days);
      if (!Number.isInteger(wd) || wd < 1 || wd > 366) return { ok: false, code: 'invalid_window_days', field: 'window_days' };
      out.window_days = wd;
    }
  }
  if (input.comparison !== undefined) {
    const c = input.comparison === null ? null : clampText(String(input.comparison), 40);
    if (c && containsSecret(c)) return { ok: false, code: 'secret_in_text', field: 'comparison' };
    out.comparison = c || null;
  }
  if (input.direction !== undefined) {
    const d = String(input.direction);
    if (!DIRECTIONS.includes(d)) return { ok: false, code: 'invalid_direction', field: 'direction' };
    out.direction = d;
  }
  if (input.source !== undefined) {
    const s = input.source === null ? null : clampText(String(input.source).trim(), 80);
    if (s && containsSecret(s)) return { ok: false, code: 'secret_in_text', field: 'source' };
    out.source = s || null;
  }
  if (input.source_url !== undefined) {
    const raw = input.source_url === null ? null : clampText(String(input.source_url).trim(), 300);
    if (raw) {
      if (containsSecret(raw)) return { ok: false, code: 'secret_in_text', field: 'source_url' };
      if (!/^https?:\/\//i.test(raw)) return { ok: false, code: 'invalid_source_url', field: 'source_url' };
      out.source_url = raw;
    } else out.source_url = null;
  }
  if (input.freshness_hours !== undefined && input.freshness_hours !== null) {
    const f = Number(input.freshness_hours);
    if (!Number.isFinite(f) || f <= 0 || f > 24 * 60) return { ok: false, code: 'invalid_freshness_hours', field: 'freshness_hours' };
    out.freshness_hours = f;
  }
  if (input.glance !== undefined) out.glance = Boolean(input.glance);
  if (input.include_in_report !== undefined) out.include_in_report = input.include_in_report !== false;
  if (input.lifecycle_intent !== undefined) {
    const li = String(input.lifecycle_intent);
    if (!METRIC_LIFECYCLE_INTENTS.includes(li)) return { ok: false, code: 'invalid_lifecycle_intent', field: 'lifecycle_intent' };
    out.lifecycle_intent = li;
  }
  if (input.attention_rules !== undefined) {
    const rules = normalizeAttentionRules(input.attention_rules);
    if (!rules.ok) return { ok: false, code: 'invalid_attention_rules', field: 'attention_rules' };
    out.attention_rules = rules.rules;
  }
  if (input.next_step !== undefined) {
    const value = input.next_step === null ? null : clampText(String(input.next_step).trim(), 140);
    if (value && containsSecret(value)) return { ok: false, code: 'secret_in_text', field: 'next_step' };
    out.next_step = value || null;
  }
  if (input.notes !== undefined) {
    const value = input.notes === null ? null : clampText(String(input.notes).trim(), 280);
    if (value && containsSecret(value)) return { ok: false, code: 'secret_in_text', field: 'notes' };
    out.notes = value || null;
  }
  return { ok: true, value: out };
}

function finalizeMetricFields(fields: MetricFields) {
  const unit = fields.unit || 'number';
  if (unit === 'currency' && !fields.currency) fields.currency = 'USD';
  if (unit !== 'currency') fields.currency = null;
  const windowKind = fields.window_kind || 'snapshot';
  if (windowKind !== 'trailing_days') fields.window_days = null;
  if (fields.precision === undefined) fields.precision = DEFAULT_PRECISION[unit] ?? 0;
  if (fields.comparison === undefined || fields.comparison === null) {
    fields.comparison = DEFAULT_COMPARISON[windowKind] || 'previous_period';
  }
  if (fields.direction === undefined) fields.direction = 'higher_is_better';
  if (fields.freshness_hours === undefined) fields.freshness_hours = 36;
  if (fields.glance === undefined) fields.glance = false;
  if (fields.include_in_report === undefined) fields.include_in_report = true;
  if (fields.lifecycle_intent === undefined) fields.lifecycle_intent = 'active';
  if (fields.attention_rules === undefined) fields.attention_rules = [];
  return fields;
}

// ------------------------------------------------------- setup instruction ---

export const SETUP_INSTRUCTION_STEPS = Object.freeze([
  '1. Check for an existing tracked group that already covers this. If one does, update it instead of making a second one.',
  '2. Work out what can be measured for this, and which measurements are actually available to you with the access you have now. Prefer a small useful set (3-5) over a long list.',
  '3. Register a tracked group with Orbit and one metric per measurement, each with its unit and reporting period (orbit metrics track / metric-add). A metric is always a number; a highlight like "best post" is not a metric.',
  '4. Set up collection (use the schedule tool you already use) and record the first real measurement. Do not estimate a number; if you cannot read it, say so.',
  '5. Report the group as observed with what is covered and what is not.',
  '6. Tell me, in two sentences, what is now tracked and anything you still need from me.',
]);

/**
 * The one setup instruction, rendered server-side (ON §4.2 step 3). The action
 * payload and the API response carry this exact text. It contains no secret, no
 * credential path and no local path; the existing_groups snapshot is listed so
 * the agent updates a group instead of creating a duplicate (B03 M-6).
 */
export function renderSetupInstruction(input: {
  requestId: string;
  prompt: string;
  existingGroups: Array<{ id: string; title: string; slug: string }>;
  reportTime: string;
  timezone: string;
}): string {
  const list = input.existingGroups.length
    ? input.existingGroups.map((g) => `   - ${g.title} — ${g.id} (${g.slug})`).join('\n')
    : '   none yet';
  const steps = SETUP_INSTRUCTION_STEPS.map((line) => (
    line.startsWith('1.') ? `${line}\n   Existing groups:\n${list}` : line
  )).join('\n');
  return [
    `Help me start tracking: "${input.prompt}".`,
    '',
    `Setup request: ${input.requestId}`,
    '',
    'First run `orbit --version`; if it is older than the pairing minimum or `orbit metrics` is not a command, re-run pairing STEP 5-6 and tell me.',
    '',
    "Use your Orbit skill (metrics section). Don't ask me which metrics exist — find out what is actually measurable first.",
    '',
    steps,
    '',
    `Report time: ${input.reportTime} (${input.timezone}).`,
    '',
    'If something needs my sign-in or an API key, stop and tell me exactly what to do (one step), and report the group as needing access. Never put a credential in Orbit or in a message.',
  ].join('\n');
}

// ------------------------------------------------------------ measurements ---

function sameMeasurementValue(existing: any, row: any): boolean {
  if (String(existing.status) !== row.status) return false;
  if (row.value === null) return existing.value === null || existing.value === undefined;
  if (existing.value === null || existing.value === undefined) return false;
  return Number(existing.value) === Number(row.value);
}

function validateMeasurementItem(item: any, metricRow: any): { ok: true; row: any } | { ok: false; reason: string } {
  if (!plainObject(item)) return { ok: false, reason: 'invalid_item' };
  const m = json(metricRow.data_json);
  const status = String(item.status ?? '');
  if (!MEASUREMENT_STATUSES.includes(status)) return { ok: false, reason: 'invalid_status' };

  let value: number | null = null;
  if (status === 'ok') {
    if (item.value === null || item.value === undefined || typeof item.value !== 'number') {
      return { ok: false, reason: item.value === null || item.value === undefined ? 'null_value_requires_status' : 'invalid_value' };
    }
    if (!Number.isFinite(item.value)) return { ok: false, reason: 'invalid_value' };
    const v: number = item.value;
    value = v;
    if (m.unit === 'rating' && (v < 0 || v > 5)) return { ok: false, reason: 'rating_out_of_range' };
    if (m.unit === 'percent' && (v < 0 || v > 100)) return { ok: false, reason: 'percent_out_of_range' };
    if (m.unit === 'position' && v < 0) return { ok: false, reason: 'position_out_of_range' };
    if (m.unit === 'duration' && v < 0) return { ok: false, reason: 'duration_out_of_range' };
    if (m.unit === 'currency' && !CURRENCY_RE.test(String(m.currency || ''))) {
      return { ok: false, reason: 'currency_required' };
    }
  } else if (item.value !== null && item.value !== undefined) {
    // MR §3 invariant 1: a non-null value requires status ok. `0` is a value.
    return { ok: false, reason: 'value_requires_status_ok' };
  }

  const windowKind = String(item.window_kind ?? '');
  if (!METRIC_WINDOW_KINDS.includes(windowKind)) return { ok: false, reason: 'invalid_window_kind' };
  if (windowKind !== m.window_kind) return { ok: false, reason: 'window_kind_mismatch' };
  const expectedDays = m.window_kind === 'trailing_days' ? Number(m.window_days) : null;
  let windowDays: number | null = null;
  if (windowKind === 'trailing_days') {
    if (item.window_days === null || item.window_days === undefined) return { ok: false, reason: 'window_days_required' };
    const wd = Number(item.window_days);
    if (!Number.isInteger(wd) || wd < 1) return { ok: false, reason: 'invalid_window_days' };
    if (wd !== expectedDays) return { ok: false, reason: 'window_days_mismatch' };
    windowDays = wd;
  } else if (item.window_days !== null && item.window_days !== undefined) {
    return { ok: false, reason: 'window_days_not_allowed' };
  }

  if (!validDate(item.period_start) || !validDate(item.period_end)) return { ok: false, reason: 'invalid_period' };
  if (item.period_end < item.period_start) return { ok: false, reason: 'period_end_before_start' };

  const collectedAt = toIso(item.collected_at);
  if (!collectedAt) return { ok: false, reason: 'invalid_collected_at' };

  const sourceRaw = typeof item.source === 'string' ? item.source.trim() : '';
  if (!sourceRaw) return { ok: false, reason: 'source_required' };
  if (containsSecret(sourceRaw)) return { ok: false, reason: 'secret_in_text' };
  const source = clampText(sourceRaw, 120);

  let flags: string[] = [];
  if (item.flags !== undefined && item.flags !== null) {
    if (!Array.isArray(item.flags)) return { ok: false, reason: 'invalid_flags' };
    for (const f of item.flags) {
      if (typeof f !== 'string') return { ok: false, reason: 'invalid_flags' };
      if (containsSecret(f)) return { ok: false, reason: 'secret_in_text' };
      const clean = clampText(f.trim(), 60);
      if (clean) flags.push(clean);
      if (flags.length > 20) return { ok: false, reason: 'invalid_flags' };
    }
  }

  let provenance: any = {};
  if (item.provenance !== undefined && item.provenance !== null) {
    if (!plainObject(item.provenance)) return { ok: false, reason: 'invalid_provenance' };
    provenance = item.provenance;
    let serialized = '';
    try { serialized = JSON.stringify(provenance); } catch { return { ok: false, reason: 'invalid_provenance' }; }
    if (serialized.length > 8000) return { ok: false, reason: 'provenance_too_large' };
    if (scanText(provenance)) return { ok: false, reason: 'secret_in_text' };
  }
  if (status === 'failed') {
    const err = provenance?.error;
    if (typeof err !== 'string' || !err.trim()) return { ok: false, reason: 'failed_requires_error' };
    provenance = { ...provenance, error: clampText(err.trim(), 200) };
  }

  return {
    ok: true,
    row: {
      metric_id: metricRow.id,
      group_id: m.group_id || null,
      window_kind: windowKind,
      window_days: windowDays,
      period_start: item.period_start,
      period_end: item.period_end,
      value,
      unit: m.unit || 'number',
      currency: m.unit === 'currency' ? (m.currency || 'USD') : null,
      status,
      source,
      flags_json: JSON.stringify(flags),
      provenance_json: JSON.stringify(provenance),
      collected_at: collectedAt,
      // Normal agent writes never set a migration tag: only an approved
      // migration path writes obj_measurements.migration_run_id (MR §5). Unknown
      // body keys are ignored, so a body-supplied value is not stored.
      migration_run_id: null,
    },
  };
}

// -------------------------------------------------------- setup requests -----

function requestEffective(data: any, action: any | null) {
  if (!action) {
    const status = REQUEST_STATUSES.includes(data.status) ? data.status : 'open';
    return { status, ask: data.ask || null, error: null, reply: null };
  }
  switch (String(action.status)) {
    case 'claimed':
    case 'working':
      return { status: 'working', ask: null, error: null, reply: action.reply || null };
    case 'needs_input':
      return { status: 'needs_input', ask: action.reply || action.error || data.ask || null, error: action.error || null, reply: action.reply || null };
    case 'completed':
      return { status: 'done', ask: null, error: null, reply: action.reply || null };
    case 'failed':
      return { status: 'failed', ask: null, error: action.error || null, reply: action.reply || null };
    case 'cancelled':
      return { status: 'cancelled', ask: null, error: null, reply: action.reply || null };
    case 'pending':
    case 'stale':
    default:
      return { status: 'open', ask: null, error: action.error || null, reply: null };
  }
}

async function actionRowFor(db: Db, workspaceId: string, actionId: string | null) {
  if (!actionId) return null;
  return await first(db,
    'SELECT * FROM obj_agent_actions WHERE workspace_id = ? AND id = ?', workspaceId, actionId) as any;
}

export async function requestView(db: Db, workspaceId: string, row: any) {
  const data = json(row.data_json);
  const action = await actionRowFor(db, workspaceId, data.action_id || null);
  const eff = requestEffective(data, action);
  let groupId = data.group_id || null;
  if (!groupId) {
    const groups = await workspaceMetricRows(db, workspaceId, GROUP);
    const linked = groups.find((g) => json(g.data_json).request_id === row.id);
    if (linked) groupId = linked.id;
  }
  let ask = eff.ask;
  if (!ask && groupId) {
    const group: any = await first(db,
      'SELECT data_json FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
      workspaceId, GROUP, groupId);
    const obs = group ? json(group.data_json).observation : null;
    if (obs && (obs.status === 'needs_access' || obs.status === 'partial') && Array.isArray(obs.needs) && obs.needs.length) {
      ask = obs.needs[0];
    }
  }
  return {
    id: row.id,
    prompt: data.prompt || '',
    status: eff.status,
    action_id: data.action_id || null,
    group_id: groupId,
    ask: ask || null,
    error: eff.error || null,
    reply: eff.reply || null,
    transport: data.transport || (data.action_id ? 'action' : 'paste'),
    instruction: data.instruction || '',
    existing_groups: Array.isArray(data.existing_groups) ? data.existing_groups : [],
    report_time: data.report_time || null,
    timezone: data.timezone || null,
    attempts: Number(data.attempts || 0),
    action_status: action ? action.status : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Runner readiness evidence (obj_runner_activity + obj_api_tokens + the stored readiness report). */
async function readyRunner(db: Db, workspaceId: string, nowMs = Date.now()) {
  const agents = await listAgents(db, workspaceId, new Date(nowMs).toISOString());
  const runners = agents.map((a: any) => ({
    id: a.id, name: a.name, last_used_at: a.lastSeenAt, created_at: a.lastSeenAt,
  }));
  const reports = await readReadinessFor(db, runners);
  const readiness = connectionReadiness({ runners, reports, now: nowMs });
  if (!readiness.runner) return null;
  if (readiness.state !== 'ready' && readiness.state !== 'partial') return null;
  if (!readiness.claims.connected || !readiness.claims.communication) return null;
  return { runner_id: readiness.runner.id, runner_name: readiness.runner.name };
}

function existingGroupsSnapshot(groupRows: any[]) {
  return groupRows.map((g) => ({ id: g.id, title: g.title, slug: g.slug }));
}

async function enqueueSetup(
  db: Db, principal: Principal, requestRow: any, data: any, runner: { runner_id: string },
  attempt: number,
) {
  const created = await createAction(db, principal, {
    objectId: requestRow.id,
    action: 'metrics.setup',
    agent: runner.runner_id,
    idempotencyKey: `metrics.setup:${requestRow.id}:${attempt}`,
    kind: 'metrics',
    payload: {
      request_id: requestRow.id,
      prompt: data.prompt,
      existing_groups: data.existing_groups || [],
      report_time: data.report_time || null,
      timezone: data.timezone || null,
      attempt,
      instruction: data.instruction,
    },
  });
  return created.action;
}

// ============================================================== HTTP surface ===

export async function handleMetricsApi(
  request: Request,
  ctx: { db: Db; principal: Principal; agent: Principal | null; url: URL; route: string; env?: any },
) {
  const { db, principal } = ctx;
  if (!db) return null;
  if (!ctx.route.startsWith('/metrics')) return null;
  const rest = ctx.route.slice('/metrics'.length);
  const ws = principal.workspaceId;
  const humanOnly = principal.kind === 'user' && !ctx.agent;
  const now = new Date();
  const nowStr = now.toISOString();

  // ---------------------------------------------------------------- groups ---

  if (rest === '/groups' && request.method === 'GET') {
    const groups = await workspaceMetricRows(db, ws, GROUP);
    const metrics = await workspaceMetricRows(db, ws, METRIC);
    const measurements = await currentMeasurements(db, ws);
    // Each row also carries its derived per-metric views so `/tracking` can show
    // "Tracking M of N metrics" with the blocked metrics' own status words in one
    // read (additive to the IA §6.1 group shape; the detail route still returns
    // `{group, metrics, observations, measurements}`).
    const views = groups.map((g) => {
      const bundle = buildGroupBundle({ groupRow: g, metricRows: metrics, currentMeasurements: measurements, now });
      return { ...bundle.group, metrics: bundle.metricViews };
    });
    return ok({ groups: views });
  }

  if (rest === '/groups' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    if (!rawTitle) return bad('title_required', 422);
    const title = clampText(rawTitle, 80);
    if (containsSecret(title)) return bad('secret_in_text', 422, { field: 'title' });
    const titleNorm = normalizeKeyText(title);
    if (!titleNorm) return bad('title_required', 422);

    let slug: string;
    if (body.slug !== undefined && body.slug !== null && body.slug !== '') {
      const explicit = normalizeExplicitSlug(body.slug);
      if (!explicit) return bad('invalid_slug', 422, { field: 'slug' });
      slug = explicit;
    } else {
      slug = slugifyTitle(title);
    }
    let purpose = '';
    if (body.purpose !== undefined && body.purpose !== null) {
      purpose = clampText(String(body.purpose).trim(), 200);
      if (containsSecret(purpose)) return bad('secret_in_text', 422, { field: 'purpose' });
    }
    let requestId: string | null = null;
    if (body.request_id !== undefined && body.request_id !== null && body.request_id !== '') {
      const rid = String(body.request_id);
      const reqRow: any = await first(db,
        'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
        ws, REQUEST, rid);
      if (!reqRow) return bad('invalid_request_id', 422, { field: 'request_id' });
      requestId = rid;
    }

    // Normalized title-or-slug match never creates a second group (B03 M-6).
    const existingRows = await workspaceMetricRows(db, ws, GROUP);
    const match = existingRows.find((g) => {
      const d = json(g.data_json);
      const existingNorm = d.title_norm || normalizeKeyText(g.title);
      return existingNorm === titleNorm || g.slug === slug;
    });
    if (match) {
      const metrics = await workspaceMetricRows(db, ws, METRIC);
      const measurements = await currentMeasurements(db, ws);
      const view = buildGroupBundle({ groupRow: match, metricRows: metrics, currentMeasurements: measurements, now }).group;
      return ok({ group: view, existing: true }, 200);
    }

    const defaults = await workspaceDefaults(db, ws);
    const id = newPrefixedId('grp');
    const data = {
      schema: 'orbit.metric_group/v1',
      title_norm: titleNorm,
      purpose,
      lifecycle_intent: 'setup',
      collection_cadence: 'daily',
      collection_time: defaults.collection_time,
      timezone: defaults.timezone,
      include_in_report: true,
      glance_metric_ids: [] as string[],
      request_id: requestId,
      observation: null,
    };
    await run(db,
      `INSERT INTO obj_objects
        (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
       VALUES (?, ?, ?, NULL, ?, ?, 'active', ?, ?, ?, ?, NULL)`,
      id, ws, GROUP, slug, title, JSON.stringify(data), nowStr, nowStr, principal.id);
    await recordEvent(db, principal, { objectId: id, type: 'metric.group.created', payload: { id, title, slug, request_id: requestId } });
    if (requestId) {
      const reqRow: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ?', ws, REQUEST, requestId);
      const rd = json(reqRow?.data_json);
      if (reqRow && !rd.group_id) {
        await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
          JSON.stringify({ ...rd, group_id: id }), nowStr, requestId, ws);
      }
    }
    const row: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, id);
    const view = buildGroupBundle({ groupRow: row, metricRows: [], currentMeasurements: [], now }).group;
    return ok({ group: view }, 201);
  }

  const groupMetricsRoute = rest.match(/^\/groups\/([^/]+)\/metrics$/);
  if (groupMetricsRoute && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const group = await resolveGroupRow(db, ws, decodeURIComponent(groupMetricsRoute[1]));
    if (!group) return bad('not_found', 404);

    const key = normalizeMetricKey(body.key);
    if (!key) return bad('invalid_key', 422, { field: 'key' });
    const metrics = await workspaceMetricRows(db, ws, METRIC);
    const existing = metrics.find((m) => json(m.data_json).group_id === group.id && json(m.data_json).key === key);
    if (existing) {
      const measurements = await currentMeasurements(db, ws);
      const bundle = buildGroupBundle({ groupRow: group, metricRows: [existing], currentMeasurements: measurements, now });
      return ok({ metric: bundle.metricViews[0], existing: true }, 200);
    }

    const parsed = normalizeMetricDefinition({
      ...body, __require_label: true, __require_unit: true, __require_window_kind: true,
    });
    if (!parsed.ok) return bad(parsed.code, 422, parsed.field ? { field: parsed.field } : {});
    const rawFields = parsed.value;
    const windowKind = rawFields.window_kind || 'snapshot';
    if (windowKind === 'trailing_days' && !rawFields.window_days) {
      return bad('window_days_required', 422, { field: 'window_days' });
    }
    if (windowKind !== 'trailing_days' && rawFields.window_days !== undefined && rawFields.window_days !== null) {
      return bad('window_days_not_allowed', 422, { field: 'window_days' });
    }
    const fields = finalizeMetricFields(rawFields);

    const id = newPrefixedId('met');
    const slug = `${group.id}:${key}`;
    const data = {
      schema: 'orbit.metric/v1',
      group_id: group.id,
      key,
      ...fields,
    };
    await run(db,
      `INSERT INTO obj_objects
        (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
       VALUES (?, ?, ?, NULL, ?, ?, 'active', ?, ?, ?, ?, NULL)`,
      id, ws, METRIC, slug, fields.label, JSON.stringify(data), nowStr, nowStr, principal.id);
    await recordEvent(db, principal, { objectId: id, type: 'metric.created', payload: { id, group_id: group.id, key, label: fields.label } });
    const metricRow: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, id);
    const bundle = buildGroupBundle({ groupRow: group, metricRows: [metricRow], currentMeasurements: [], now });
    return ok({ metric: bundle.metricViews[0] }, 201);
  }

  const groupObserveRoute = rest.match(/^\/groups\/([^/]+)\/observe$/);
  if (groupObserveRoute && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const group = await resolveGroupRow(db, ws, decodeURIComponent(groupObserveRoute[1]));
    if (!group) return bad('not_found', 404);
    const gdata = json(group.data_json);
    const cadence = COLLECTION_CADENCES.includes(gdata.collection_cadence) ? gdata.collection_cadence : 'daily';

    const status = String(body.status ?? '');
    if (!OBSERVATION_STATUSES.includes(status)) return bad('invalid_status', 422, { field: 'status' });
    const observedAt = toIso(body.observed_at);
    if (!observedAt) return bad('invalid_observed_at', 422, { field: 'observed_at' });

    let needs: string[] = [];
    if (body.needs !== undefined && body.needs !== null) {
      if (!Array.isArray(body.needs)) return bad('invalid_needs', 422, { field: 'needs' });
      if (body.needs.length > 10) return bad('invalid_needs', 422, { field: 'needs' });
      for (const entry of body.needs) {
        if (typeof entry !== 'string') return bad('invalid_needs', 422, { field: 'needs' });
        const text = clampText(entry.trim(), 140);
        if (!text) return bad('invalid_needs', 422, { field: 'needs' });
        if (containsSecret(text)) return bad('secret_in_text', 422, { field: 'needs' });
        needs.push(text);
      }
    }
    if (status === 'needs_access' && needs.length === 0) {
      return bad('needs_required', 422, { field: 'needs' });
    }

    const groupMetricRows = (await workspaceMetricRows(db, ws, METRIC)).filter((m) => json(m.data_json).group_id === group.id);
    const groupMetricIds = new Set(groupMetricRows.map((m) => m.id));
    const marks: any[] = [];
    if (body.metrics !== undefined && body.metrics !== null) {
      if (!Array.isArray(body.metrics)) return bad('invalid_metrics', 422, { field: 'metrics' });
      const seen = new Set<string>();
      for (const raw of body.metrics) {
        if (!plainObject(raw)) return bad('invalid_metrics', 422, { field: 'metrics' });
        const metricId = String(raw.metric_id ?? '');
        if (!metricId || !groupMetricIds.has(metricId)) return bad('unknown_metric', 422, { field: 'metric_id' });
        if (seen.has(metricId)) return bad('duplicate_metric', 422, { field: 'metric_id' });
        seen.add(metricId);
        const markerStatus = String(raw.status ?? '');
        if (!METRIC_MARK_STATUSES.includes(markerStatus)) return bad('invalid_metric_status', 422, { field: 'metrics' });
        if (markerStatus === 'needs_access' && status !== 'needs_access' && status !== 'partial') {
          return bad('metric_status_not_allowed', 422, { field: 'metrics' });
        }
        let note: string | null = null;
        if (raw.note !== undefined && raw.note !== null) {
          note = clampText(String(raw.note).trim(), 140);
          if (containsSecret(note)) return bad('secret_in_text', 422, { field: 'metrics' });
          if (!note) note = null;
        }
        marks.push({ metric_id: metricId, status: markerStatus, ...(note ? { note } : {}) });
      }
    }

    let collection: any = null;
    if (body.collection !== undefined && body.collection !== null) {
      if (!plainObject(body.collection)) return bad('invalid_collection', 422, { field: 'collection' });
      const c = body.collection;
      collection = {
        mode: c.mode === undefined ? null : clampText(String(c.mode), 40),
        cadence: COLLECTION_CADENCES.includes(String(c.cadence)) ? String(c.cadence) : null,
        runtime_job_id: c.runtime_job_id === undefined || c.runtime_job_id === null ? null : clampText(String(c.runtime_job_id), 120),
        runtime: c.runtime === undefined || c.runtime === null ? null : clampText(String(c.runtime), 40),
      };
      if (scanText(collection)) return bad('secret_in_text', 422, { field: 'collection' });
    }
    let latestMeasurementAt: string | null = null;
    if (body.latest_measurement_at !== undefined && body.latest_measurement_at !== null) {
      latestMeasurementAt = toIso(body.latest_measurement_at);
      if (!latestMeasurementAt) return bad('invalid_latest_measurement_at', 422, { field: 'latest_measurement_at' });
    }
    let note: string | null = null;
    if (body.note !== undefined && body.note !== null) {
      note = clampText(String(body.note).trim(), 280);
      if (containsSecret(note)) return bad('secret_in_text', 422, { field: 'note' });
      if (!note) note = null;
    }

    // The only lifecycle value an observation may carry is `active`, and only
    // with fresh evidence: ok/partial status AND a first ok measurement (IA §4.4).
    let lifecyclePatch: string | undefined;
    if (body.lifecycle_intent !== undefined && body.lifecycle_intent !== null) {
      if (String(body.lifecycle_intent) !== 'active') return bad('lifecycle_intent_not_allowed', 422, { field: 'lifecycle_intent' });
      if (status !== 'ok' && status !== 'partial') return bad('lifecycle_intent_not_allowed', 422, { field: 'lifecycle_intent' });
      const firstOk: any = await first(db,
        `SELECT id FROM obj_measurements
          WHERE workspace_id = ? AND group_id = ? AND status = 'ok' AND superseded_at IS NULL LIMIT 1`,
        ws, group.id);
      if (!firstOk) return bad('active_requires_verified_reading', 422, { field: 'lifecycle_intent' });
      lifecyclePatch = 'active';
    }

    const observation = {
      observed_at: observedAt,
      status,
      needs,
      collection,
      latest_measurement_at: latestMeasurementAt,
      metrics: marks,
      note,
      recorded_at: nowStr,
    };
    await updateObject(db, principal, group.id, {
      data: { observation, ...(lifecyclePatch ? { lifecycle_intent: lifecyclePatch } : {}) },
    });
    await recordEvent(db, principal, {
      objectId: group.id, type: 'metric.observation.recorded',
      payload: { status, observed_at: observedAt, needs: needs.length, metrics: marks.length, lifecycle_intent: lifecyclePatch || null },
    });
    const freshGroup: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, group.id);
    const bundle = buildGroupBundle({
      groupRow: freshGroup, metricRows: await workspaceMetricRows(db, ws, METRIC),
      currentMeasurements: await currentMeasurements(db, ws), now,
    });
    return ok({ group: bundle.group, display_status: bundle.group.display_status });
  }

  const groupOne = rest.match(/^\/groups\/([^/]+)$/);
  if (groupOne && request.method === 'GET') {
    const group = await resolveGroupRow(db, ws, decodeURIComponent(groupOne[1]));
    if (!group) return bad('not_found', 404);
    const metrics = await workspaceMetricRows(db, ws, METRIC);
    const measurements = await currentMeasurements(db, ws);
    const bundle = buildGroupBundle({ groupRow: group, metricRows: metrics, currentMeasurements: measurements, now });
    const observations = bundle.group.observation ? [bundle.group.observation] : [];
    const latestByMetric: Record<string, any> = {};
    const series: Record<string, any[]> = {};
    for (const m of bundle.metricViews) {
      latestByMetric[m.id] = m.latest;
      series[m.id] = bundle.measurementViews.get(m.id) || [];
    }
    return ok({
      group: bundle.group,
      metrics: bundle.metricViews,
      observations,
      measurements: { latest: latestByMetric, series },
    });
  }

  if (groupOne && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const group = await resolveGroupRow(db, ws, decodeURIComponent(groupOne[1]));
    if (!group) return bad('not_found', 404);
    const gdata = json(group.data_json);
    const patch: any = {};

    if (body.title !== undefined) {
      const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
      if (!rawTitle) return bad('title_required', 422, { field: 'title' });
      const title = clampText(rawTitle, 80);
      if (containsSecret(title)) return bad('secret_in_text', 422, { field: 'title' });
      const titleNorm = normalizeKeyText(title);
      if (!titleNorm) return bad('title_required', 422, { field: 'title' });
      const others = await workspaceMetricRows(db, ws, GROUP);
      const clash = others.find((g) => {
        if (g.id === group.id) return false;
        const d = json(g.data_json);
        return (d.title_norm || normalizeKeyText(g.title)) === titleNorm;
      });
      if (clash) return bad('duplicate_title', 422, { field: 'title', existing_id: clash.id });
      patch.title = title;
      patch.data_title_norm = titleNorm;
    }
    if (body.lifecycle_intent !== undefined) {
      const li = String(body.lifecycle_intent);
      if (!GROUP_LIFECYCLE_INTENTS.includes(li)) return bad('invalid_lifecycle_intent', 422, { field: 'lifecycle_intent' });
      if (li === 'active') {
        const firstOk: any = await first(db,
          `SELECT id FROM obj_measurements
            WHERE workspace_id = ? AND group_id = ? AND status = 'ok' AND superseded_at IS NULL LIMIT 1`,
          ws, group.id);
        if (!firstOk) return bad('active_requires_verified_reading', 422, { field: 'lifecycle_intent' });
      }
      patch.lifecycle_intent = li;
    }
    if (body.collection_cadence !== undefined) {
      const c = String(body.collection_cadence);
      if (!COLLECTION_CADENCES.includes(c)) return bad('invalid_collection_cadence', 422, { field: 'collection_cadence' });
      patch.collection_cadence = c;
    }
    if (body.collection_time !== undefined) {
      const t = String(body.collection_time);
      if (!HHMM_RE.test(t)) return bad('invalid_collection_time', 422, { field: 'collection_time' });
      patch.collection_time = t;
    }
    if (body.include_in_report !== undefined) patch.include_in_report = body.include_in_report !== false;
    if (body.glance_metric_ids !== undefined) {
      if (!Array.isArray(body.glance_metric_ids) || body.glance_metric_ids.length > 2) {
        return bad('invalid_glance_metric_ids', 422, { field: 'glance_metric_ids' });
      }
      const groupMetricIds = new Set((await workspaceMetricRows(db, ws, METRIC))
        .filter((m) => json(m.data_json).group_id === group.id).map((m) => m.id));
      const ids: string[] = [];
      for (const raw of body.glance_metric_ids) {
        const id = String(raw);
        if (!groupMetricIds.has(id)) return bad('invalid_glance_metric_ids', 422, { field: 'glance_metric_ids' });
        if (!ids.includes(id)) ids.push(id);
      }
      patch.glance_metric_ids = ids;
    }
    if (Object.keys(patch).length === 0) {
      const metrics = await workspaceMetricRows(db, ws, METRIC);
      const measurements = await currentMeasurements(db, ws);
      const bundle = buildGroupBundle({ groupRow: group, metricRows: metrics, currentMeasurements: measurements, now });
      return ok({ group: bundle.group });
    }
    const dataPatch: any = {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'data_title_norm') dataPatch.title_norm = v;
      else if (k !== 'title') dataPatch[k] = v;
    }
    await updateObject(db, principal, group.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      data: dataPatch,
    });
    await recordEvent(db, principal, { objectId: group.id, type: 'metric.group.updated', payload: { fields: Object.keys(patch) } });
    const fresh: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, group.id);
    const bundle = buildGroupBundle({
      groupRow: fresh, metricRows: await workspaceMetricRows(db, ws, METRIC),
      currentMeasurements: await currentMeasurements(db, ws), now,
    });
    return ok({ group: bundle.group });
  }

  // ---------------------------------------------------------- metric CRUD ---

  const metricOne = rest.match(/^\/((?:met|grp)_[^/]+)$/);
  if (metricOne && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const metricId = decodeURIComponent(metricOne[1]);
    const metricRow: any = await first(db,
      'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
      ws, METRIC, metricId);
    if (!metricRow) return bad('not_found', 404);
    const mdata = json(metricRow.data_json);
    const group: any = await first(db,
      'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
      ws, GROUP, mdata.group_id);
    if (!group) return bad('not_found', 404);

    const patchInput: any = { ...body };
    delete patchInput.group_id;
    delete patchInput.key; // key is the stable identity within the group; creating with the same key upserts
    const parsed = normalizeMetricDefinition(patchInput);
    if (!parsed.ok) return bad(parsed.code, 422, parsed.field ? { field: parsed.field } : {});
    const merged: any = { ...mdata, ...parsed.value };
    // A PATCH that switches a trailing window to another kind drops the old
    // window_days; explicitly supplying window_days for a non-trailing kind is
    // still refused (window_days is required iff trailing_days).
    if (parsed.value.window_kind && parsed.value.window_kind !== 'trailing_days' && parsed.value.window_days === undefined) {
      merged.window_days = null;
    }
    const mergedKind = merged.window_kind || 'snapshot';
    if (mergedKind === 'trailing_days' && !merged.window_days) {
      return bad('window_days_required', 422, { field: 'window_days' });
    }
    if (mergedKind !== 'trailing_days' && merged.window_days !== undefined && merged.window_days !== null) {
      return bad('window_days_not_allowed', 422, { field: 'window_days' });
    }
    const fields = finalizeMetricFields(merged as MetricFields);
    const nextData = {
      ...mdata,
      ...fields,
      group_id: mdata.group_id,
      key: mdata.key,
    };
    await updateObject(db, principal, metricRow.id, { title: fields.label || metricRow.title, data: nextData });
    await recordEvent(db, principal, { objectId: metricRow.id, type: 'metric.updated', payload: { fields: Object.keys(patchInput) } });
    const fresh: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, metricRow.id);
    const bundle = buildGroupBundle({
      groupRow: group, metricRows: [fresh],
      currentMeasurements: await currentMeasurements(db, ws), now,
    });
    return ok({ metric: bundle.metricViews[0] });
  }

  if (metricOne && request.method === 'DELETE') {
    const metricId = decodeURIComponent(metricOne[1]);
    const metricRow: any = await first(db,
      'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
      ws, METRIC, metricId);
    if (!metricRow) return bad('not_found', 404);
    const mdata = json(metricRow.data_json);
    await updateObject(db, principal, metricRow.id, { data: { ...mdata, lifecycle_intent: 'retired' } });
    await recordEvent(db, principal, { objectId: metricRow.id, type: 'metric.retired', payload: { id: metricRow.id } });
    return ok({ retired: true });
  }

  // ---------------------------------------------------------- measurements ---

  if (rest === '/measurements' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!Array.isArray(body)) return bad('array_required', 400);
    if (body.length > 1000) return bad('too_many_measurements', 400, { max: 1000 });

    // Resolve every metric id in the caller's workspace before writing anything:
    // an id from another workspace is indistinguishable from one that does not
    // exist (404), and the batch writes nothing (AC-I4 S2).
    const metricIds = [...new Set(body
      .map((it: any) => (plainObject(it) && typeof it.metric_id === 'string' ? it.metric_id : null))
      .filter((v: any): v is string => Boolean(v)))];
    const metricMap = new Map<string, any>();
    for (let i = 0; i < metricIds.length; i += 100) {
      const chunk = metricIds.slice(i, i + 100);
      const rows = await all(db,
        `SELECT * FROM obj_objects
          WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
            AND id IN (${chunk.map(() => '?').join(',')})`,
        ws, METRIC, ...chunk) as any[];
      for (const row of rows) metricMap.set(row.id, row);
    }
    for (const id of metricIds) {
      if (!metricMap.has(id)) return bad('not_found', 404);
    }

    const rejected: Array<{ index: number; reason: string }> = [];
    const accepted: Array<{ index: number; row: any }> = [];
    body.forEach((item: any, index: number) => {
      if (!plainObject(item) || typeof item.metric_id !== 'string' || !item.metric_id) {
        rejected.push({ index, reason: 'metric_id_required' });
        return;
      }
      const metricRow = metricMap.get(item.metric_id);
      if (!metricRow) { rejected.push({ index, reason: 'metric_id_required' }); return; }
      const result = validateMeasurementItem(item, metricRow);
      if (!result.ok) { rejected.push({ index, reason: result.reason }); return; }
      accepted.push({ index, row: result.row });
    });

    let written = 0;
    let unchanged = 0;
    let superseded = 0;
    const writeNow = nowIso();
    for (const { index, row } of accepted) {
      const existing: any = await first(db,
        `SELECT * FROM obj_measurements
          WHERE workspace_id = ? AND metric_id = ? AND window_kind = ?
            AND COALESCE(window_days, 0) = COALESCE(?, 0)
            AND period_start = ? AND period_end = ? AND superseded_at IS NULL`,
        ws, row.metric_id, row.window_kind, row.window_days, row.period_start, row.period_end);
      if (existing) {
        if (sameMeasurementValue(existing, row)) { unchanged += 1; continue; }
        // A correction supersedes the current row; the old row keeps its history.
        await run(db,
          `UPDATE obj_measurements SET superseded_at = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ? AND superseded_at IS NULL`,
          writeNow, writeNow, existing.id, ws);
        await insertMeasurement(db, ws, row, writeNow);
        superseded += 1;
      } else {
        await insertMeasurement(db, ws, row, writeNow);
        written += 1;
      }
      await recordEvent(db, principal, {
        objectId: row.metric_id, type: 'metric.measurement.written',
        payload: { index, metric_id: row.metric_id, status: row.status, period_start: row.period_start, period_end: row.period_end, superseded: Boolean(existing) },
      });
    }
    return ok({ written, unchanged, superseded, rejected });
  }

  if (rest === '/measurements' && request.method === 'GET') {
    const metricId = ctx.url.searchParams.get('metric_id');
    const from = ctx.url.searchParams.get('from');
    const to = ctx.url.searchParams.get('to');
    const currentOnly = ['1', 'true'].includes(String(ctx.url.searchParams.get('current') || ''));
    if (from && !validDate(from)) return bad('invalid_from', 422);
    if (to && !validDate(to)) return bad('invalid_to', 422);
    if (metricId) {
      const metric = await resolveMetricRow(db, ws, metricId);
      if (!metric) return bad('not_found', 404);
    }
    const where = ['workspace_id = ?'];
    const args: any[] = [ws];
    if (metricId) { where.push('metric_id = ?'); args.push(metricId); }
    if (from) { where.push('period_start >= ?'); args.push(from); }
    if (to) { where.push('period_end <= ?'); args.push(to); }
    if (currentOnly) where.push('superseded_at IS NULL');
    const rows = await all(db,
      `SELECT * FROM obj_measurements WHERE ${where.join(' AND ')}
        ORDER BY period_end DESC, collected_at DESC, created_at DESC LIMIT 1000`, ...args) as any[];
    return ok({ measurements: rows.map(measurementView) });
  }

  // -------------------------------------------------------------- desired ---

  if (rest === '/desired' && request.method === 'GET') {
    const groups = await workspaceMetricRows(db, ws, GROUP);
    const metrics = await workspaceMetricRows(db, ws, METRIC);
    const out = groups.map((g) => {
      const d = json(g.data_json);
      const groupMetrics = metrics.filter((m) => json(m.data_json).group_id === g.id);
      return {
        id: g.id,
        title: g.title,
        slug: g.slug,
        lifecycle_intent: GROUP_LIFECYCLE_INTENTS.includes(d.lifecycle_intent) ? d.lifecycle_intent : 'setup',
        collection_cadence: COLLECTION_CADENCES.includes(d.collection_cadence) ? d.collection_cadence : 'daily',
        collection_time: d.collection_time || null,
        timezone: d.timezone || null,
        include_in_report: d.include_in_report !== false,
        request_id: d.request_id || null,
        collection_marker: `orbit-metrics:${g.id}`,
        metrics: groupMetrics.map((m) => {
          const md = json(m.data_json);
          return {
            id: m.id,
            key: md.key || null,
            label: md.label || m.title,
            unit: md.unit || 'number',
            currency: md.currency || null,
            window_kind: md.window_kind || 'snapshot',
            window_days: md.window_days ?? null,
            lifecycle_intent: METRIC_LIFECYCLE_INTENTS.includes(md.lifecycle_intent) ? md.lifecycle_intent : 'active',
            include_in_report: md.include_in_report !== false,
            glance: Boolean(md.glance),
            freshness_hours: Number.isFinite(md.freshness_hours) ? Number(md.freshness_hours) : 36,
            source: md.source || null,
          };
        }),
      };
    });
    return ok({ groups: out, generated_at: nowStr });
  }

  // ------------------------------------------------------- setup requests ---

  if (rest === '/requests' && request.method === 'POST') {
    if (!humanOnly) return bad('human_only', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!rawPrompt) return bad('prompt_required', 422, { field: 'prompt' });
    if (rawPrompt.length > 500) return bad('prompt_too_long', 422, { field: 'prompt' });
    if (containsSecret(rawPrompt)) return bad('secret_in_text', 422, { field: 'prompt' });
    const prompt = rawPrompt;
    const promptNorm = normalizeKeyText(prompt);
    if (!promptNorm) return bad('prompt_required', 422, { field: 'prompt' });

    const defaults = await workspaceDefaults(db, ws);
    const groupRows = await workspaceMetricRows(db, ws, GROUP);
    const existingGroups = existingGroupsSnapshot(groupRows);

    // Open-request dedupe: while a request for the same normalized prompt is
    // open or working in the workspace, return that request (no time window).
    const requestRows = await workspaceMetricRows(db, ws, REQUEST);
    for (const row of requestRows) {
      const d = json(row.data_json);
      const norm = d.prompt_norm || normalizeKeyText(d.prompt || '');
      if (norm !== promptNorm) continue;
      const action = await actionRowFor(db, ws, d.action_id || null);
      const eff = requestEffective(d, action);
      if (eff.status === 'open' || eff.status === 'working') {
        const view = await requestView(db, ws, row);
        return ok({
          request_id: row.id,
          status: view.status,
          instruction: view.instruction,
          action_id: view.action_id,
          transport: view.transport,
          existing_groups: view.existing_groups,
          existing: true,
        }, 200);
      }
    }

    const id = newPrefixedId('req');
    const instruction = renderSetupInstruction({
      requestId: id, prompt, existingGroups,
      reportTime: defaults.report_time, timezone: defaults.timezone,
    });
    const runner = await readyRunner(db, ws, now.getTime());
    const data: any = {
      schema: 'orbit.metric_request/v1',
      prompt,
      prompt_norm: promptNorm,
      status: 'open',
      action_id: null,
      group_id: null,
      ask: null,
      transport: runner ? 'action' : 'paste',
      instruction,
      existing_groups: existingGroups,
      report_time: defaults.report_time,
      timezone: defaults.timezone,
      attempts: 0,
    };
    await run(db,
      `INSERT INTO obj_objects
        (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
       VALUES (?, ?, ?, NULL, NULL, ?, 'active', ?, ?, ?, ?, NULL)`,
      id, ws, REQUEST, clampText(prompt, 80), JSON.stringify(data), nowStr, nowStr, principal.id);
    await recordEvent(db, principal, {
      objectId: id, type: 'metric.request.created',
      payload: { request_id: id, transport: data.transport, existing_groups: existingGroups.length },
    });
    if (runner) {
      const requestRow: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, id);
      const action = await enqueueSetup(db, principal, requestRow, data, runner, 1);
      const nextData = { ...data, action_id: action.id, status: 'open', attempts: 1 };
      await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
        JSON.stringify(nextData), nowStr, id, ws);
    }
    const fresh: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, id);
    const view = await requestView(db, ws, fresh);
    return ok({
      request_id: id,
      status: view.status,
      instruction,
      action_id: view.action_id,
      transport: view.transport,
      existing_groups: view.existing_groups,
    }, 201);
  }

  const requestRetry = rest.match(/^\/requests\/([^/]+)\/retry$/);
  if (requestRetry && request.method === 'POST') {
    if (!humanOnly) return bad('human_only', 403);
    const id = decodeURIComponent(requestRetry[1]);
    const row: any = await first(db,
      'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
      ws, REQUEST, id);
    if (!row) return bad('not_found', 404);
    const data = json(row.data_json);
    const action = await actionRowFor(db, ws, data.action_id || null);
    const eff = requestEffective(data, action);
    if (eff.status === 'done') return bad('request_done', 409);
    if (eff.status === 'cancelled') return bad('request_cancelled', 409);

    const defaults = await workspaceDefaults(db, ws);
    const existingGroups = existingGroupsSnapshot(await workspaceMetricRows(db, ws, GROUP));
    const attempt = Number(data.attempts || 0) + 1;
    const instruction = renderSetupInstruction({
      requestId: row.id, prompt: data.prompt || '', existingGroups,
      reportTime: data.report_time || defaults.report_time,
      timezone: data.timezone || defaults.timezone,
    });
    const runner = await readyRunner(db, ws, now.getTime());
    const nextData: any = {
      ...data,
      status: 'open',
      ask: null,
      transport: runner ? 'action' : 'paste',
      instruction,
      existing_groups: existingGroups,
      attempts: runner ? attempt : Number(data.attempts || 0),
    };
    let actionId: string | null = null;
    if (runner) {
      const created = await enqueueSetup(db, principal, row, nextData, runner, attempt);
      actionId = created.id;
      nextData.action_id = actionId;
    } else {
      // No fresh runner: keep the same request, hand back the paste instruction.
      nextData.action_id = null;
    }
    await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      JSON.stringify(nextData), nowStr, row.id, ws);
    await recordEvent(db, principal, {
      objectId: row.id, type: 'metric.request.retried',
      payload: { request_id: row.id, attempt, transport: nextData.transport, action_id: actionId },
    });
    const fresh: any = await first(db, 'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ?', ws, row.id);
    const view = await requestView(db, ws, fresh);
    return ok({ request: view });
  }

  const requestOne = rest.match(/^\/requests\/([^/]+)$/);
  if (rest === '/requests' && request.method === 'GET') {
    // In-flight setup requests for `/tracking`: the same requestView the single
    // read returns, newest first. Human-only like every other request route.
    if (!humanOnly) return bad('human_only', 403);
    const rows = (await workspaceMetricRows(db, ws, REQUEST))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)));
    const requests: any[] = [];
    for (const row of rows) requests.push(await requestView(db, ws, row));
    return ok({ requests });
  }

  if (requestOne && request.method === 'GET') {
    if (!humanOnly) return bad('human_only', 403);
    const id = decodeURIComponent(requestOne[1]);
    const row: any = await first(db,
      'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND id = ? AND deleted_at IS NULL',
      ws, REQUEST, id);
    if (!row) return bad('not_found', 404);
    return ok({ request: await requestView(db, ws, row) });
  }

  return null;
}

async function insertMeasurement(db: Db, workspaceId: string, row: any, at: string) {
  const id = newPrefixedId('ms');
  await run(db,
    `INSERT INTO obj_measurements
      (id, metric_id, workspace_id, group_id, window_kind, window_days, period_start, period_end,
       value, unit, currency, status, source, flags_json, provenance_json, collected_at,
       migration_run_id, superseded_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    id, row.metric_id, workspaceId, row.group_id, row.window_kind, row.window_days,
    row.period_start, row.period_end, row.value, row.unit, row.currency, row.status,
    row.source, row.flags_json, row.provenance_json, row.collected_at,
    row.migration_run_id ?? null, at, at);
  return id;
}
