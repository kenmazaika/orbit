// Baijie Daily Report — structured assembly, attention rules, comparison and
// the HTTP contract (sprint 11, card I03).
//
// Contract: design/B01-metric-report-requirements.md §2–§8,
// design/B01-information-architecture.md §3–§6, design/contract/*.
//
// Storage: one `obj_objects` row per workspace per local date,
// `kind = 'orbit.daily_report'`, `external_id = 'rpt_<YYYY-MM-DD>'`,
// `slug = 'YYYY-MM-DD'`, `status = 'generated' | 'finalized'`.
// `data_json` is the `orbit.daily_report/v1` object (MR §6.1).
//
// One source of truth: metric sections, glance cards, comparisons and attention
// are computed by Orbit from stored measurements/observations at assembly time
// (using the derivation in metrics.ts / metrics-vocab.ts). The publisher owns
// only the narrative (`summary`, `headline`, `sections`, `attention_notes`); it
// can add `kind: 'note'` attention items and can never suppress or invent a
// machine-computed one (MR §4, §5.1).
//
// Feature flag: the structured path is per report object. A workspace with only
// legacy Markdown dispatches has no report object, so `GET /reports/:date` is a
// 404 and `/dispatches/:slug` + `/report/:slug` keep working byte-for-byte.
//
// On finalization the Markdown mirror (MR §6.3) is rendered from the report
// JSON itself and published/updated as the `dispatch` with `slug = report_date`,
// tag "Daily report".

import { first, all, run, type Db } from './repo.ts';
import { KINDS, clampText, json } from './types.ts';
import {
  createDispatchDraft, getDispatch, createRevision, patchDispatch, publishDispatch,
  recordEvent, type Principal,
} from './service.ts';
import {
  buildGroupBundle, workspaceMetricRows, currentMeasurements, workspaceDefaults,
  requestView, askShortPhrase, containsSecret,
} from './metrics.ts';
import { REPORT_NARRATIVE_SECTION_KINDS } from './metrics-vocab.ts';

const REPORT = KINDS.dailyReport;
const GROUP = KINDS.metricGroup;
const METRIC = KINDS.metric;
const REQUEST = KINDS.metricRequest;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const SECTION_TITLES: Record<string, string> = {
  project_progress: 'Project progress',
  completed_work: 'Completed work',
  operational_updates: 'Operational updates',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const ok = (data: any, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = (code: string, status = 400, extra: any = {}) => ok({ error: code, ...extra }, status);

// ------------------------------------------------------------------ helpers ---

function plainObject(v: unknown): boolean {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(t)) return false;
  return new Date(t).toISOString().slice(0, 10) === value;
}

function dateToMs(d: string): number { return Date.parse(`${d}T00:00:00Z`); }
function msToDate(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }
export function addDays(d: string, n: number): string { return msToDate(dateToMs(d) + n * DAY_MS); }

function localDateFor(now: Date, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fall through */ }
  return now.toISOString().slice(0, 10);
}

function asOfDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const raw = /^\d{4}-\d{2}-\d{2}/.test(String(iso)) ? `${String(iso).slice(0, 10)}T00:00:00Z` : String(iso);
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** 06:30 -> "6:30 AM" (used in attention details / Markdown). */
export function formatTime12(hhmm: string | null | undefined): string {
  if (!hhmm || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) return '';
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${suffix}`;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// -------------------------------------------------------- value formatting ---

const DEFAULT_PRECISION: Record<string, number> = {
  count: 0, currency: 2, percent: 1, rating: 2, duration: 0, position: 1, number: 0,
};

/**
 * Numeric measurement -> the exact string the user sees (MR §1). Formatting is
 * the renderer's job and is stored beside the raw value so a later formatting
 * change cannot rewrite history (MR §6.1).
 */
export function formatMetricValue(value: number, metric: {
  unit?: string | null; currency?: string | null; precision?: number | null;
}): string {
  const unit = String(metric.unit || 'number');
  const precision = Number.isFinite(metric.precision as number)
    ? Number(metric.precision) : (DEFAULT_PRECISION[unit] ?? 0);
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  switch (unit) {
    case 'count':
      return Math.round(n).toLocaleString('en-US');
    case 'currency': {
      const cur = String(metric.currency || 'USD');
      const abs = Math.abs(n).toFixed(precision);
      const sym = cur === 'USD' ? '$' : cur === 'EUR' ? '€' : cur === 'GBP' ? '£' : `${cur} `;
      return `${n < 0 ? '-' : ''}${sym}${abs}`;
    }
    case 'percent': {
      let s = n.toFixed(precision);
      if (s.endsWith('.0') || s.endsWith('.00')) s = s.replace(/\.0+$/, '');
      return `${s}%`;
    }
    case 'rating':
      return n.toFixed(precision);
    case 'duration': {
      const total = Math.max(0, Math.round(n));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
      if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
      return `${s}s`;
    }
    case 'position':
      return n.toFixed(precision);
    case 'number':
    default:
      return n.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision });
  }
}

// --------------------------------------------------- periods and comparison ---

/** Display label for a period (MR §2). "as of now" is only a placeholder label
 * for a snapshot with no reading yet; reports always date an `ok` snapshot. */
export function periodLabelFor(input: {
  window_kind: string; window_days?: number | null; okCollectedAt?: string | null; reportDate?: string;
}): string {
  const wk = input.window_kind || 'snapshot';
  if (wk === 'snapshot') {
    return input.okCollectedAt ? `as of ${asOfDate(input.okCollectedAt)}` : 'as of now';
  }
  if (wk === 'day') return 'yesterday';
  if (wk === 'trailing_days') {
    const days = Number(input.window_days || 0);
    return days === 7 ? 'last 7 days' : `${days} days`;
  }
  if (wk === 'month_to_date') return 'this month';
  return wk;
}

/** Comparison label names the baseline window (MR §2, M-3): never "yesterday"
 * for a trailing window. */
export function comparisonLabelFor(windowKind: string, windowDays?: number | null): string {
  switch (windowKind) {
    case 'day': return 'vs yesterday';
    case 'trailing_days': return `vs prior ${Number(windowDays || 0)} days`;
    case 'month_to_date': return 'vs prior month';
    case 'snapshot': return 'vs previous snapshot';
    default: return '';
  }
}

export function comparisonShortLabelFor(windowKind: string, windowDays?: number | null): string {
  switch (windowKind) {
    case 'day': return 'vs yesterday';
    case 'trailing_days': return `vs prior ${Number(windowDays || 0)}d`;
    case 'month_to_date': return 'vs prior month';
    case 'snapshot': return 'vs prev snapshot';
    default: return '';
  }
}

/** The baseline period for a reading, always the same window kind (MR §2). */
export function priorPeriodFor(input: {
  window_kind: string; window_days?: number | null; period_start: string; period_end: string;
}): { start: string; end: string } | null {
  const wk = input.window_kind;
  if (!validDate(input.period_start) || !validDate(input.period_end)) return null;
  if (wk === 'day') {
    const prior = addDays(input.period_start, -1);
    return { start: prior, end: prior };
  }
  if (wk === 'trailing_days') {
    const days = Number(input.window_days || 0);
    if (!days) return null;
    return { start: addDays(input.period_start, -days), end: addDays(input.period_start, -1) };
  }
  if (wk === 'month_to_date') {
    const span = Math.round((dateToMs(input.period_end) - dateToMs(input.period_start)) / DAY_MS) + 1;
    const start = new Date(`${input.period_start}T00:00:00Z`);
    const prevFirst = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1));
    const prevStart = prevFirst.toISOString().slice(0, 10);
    return { start: prevStart, end: addDays(prevStart, Math.max(span, 1) - 1) };
  }
  return null;
}

function currentSeries(series: any[]): any[] {
  return [...(series || [])]
    .filter((m) => m && !m.superseded_at)
    .sort((a, b) => String(b.collected_at || '').localeCompare(String(a.collected_at || '')));
}

/**
 * Compute a comparison at read time from stored measurements of the SAME
 * metric and SAME window kind (and window_days). A baseline of a different
 * window kind is invalid by construction and never used. No baseline -> `{available:false}`
 * (the UI shows no delta at all, never 0 / "unchanged").
 */
export function computeComparison(input: {
  metric: { window_kind: string; window_days?: number | null };
  latest: any;
  series: any[];
  value: number;
}): any {
  const { metric, latest, value } = input;
  if (!latest || latest.status !== 'ok' || !Number.isFinite(value)) return { available: false };
  const wk = metric.window_kind;
  const label = comparisonLabelFor(wk, metric.window_days);
  const series = currentSeries(input.series);

  if (wk === 'snapshot') {
    const priorRow = series.find((m) =>
      m.id !== latest.id && m.status === 'ok' && m.value !== null && m.value !== undefined
      && String(m.period_end) < String(latest.period_end));
    if (!priorRow) return { available: false };
    const prior = Number(priorRow.value);
    const delta = Number((value - prior).toFixed(6));
    return {
      available: true, prior_value: prior, delta,
      delta_pct: prior > 0 ? round1((delta / prior) * 100) : null,
      label,
      period: { start: priorRow.period_start, end: priorRow.period_end },
    };
  }

  const priorPeriod = priorPeriodFor({
    window_kind: wk, window_days: metric.window_days,
    period_start: latest.period_start, period_end: latest.period_end,
  });
  if (!priorPeriod) return { available: false };
  const priorRow = series.find((m) =>
    m.id !== latest.id && m.status === 'ok' && m.value !== null && m.value !== undefined
    && m.window_kind === wk
    && (wk !== 'trailing_days' || Number(m.window_days) === Number(metric.window_days))
    && m.period_start === priorPeriod.start && m.period_end === priorPeriod.end);
  if (!priorRow) return { available: false };
  const prior = Number(priorRow.value);
  const delta = Number((value - prior).toFixed(6));
  return {
    available: true, prior_value: prior, delta,
    delta_pct: prior > 0 ? round1((delta / prior) * 100) : null,
    label,
    short_label: comparisonShortLabelFor(wk, metric.window_days),
    period: priorPeriod,
  };
}

// ------------------------------------------------------ report derivation ---

function defaultPeriodFor(metric: { window_kind: string; window_days?: number | null }, reportDate: string) {
  const wk = metric.window_kind || 'snapshot';
  if (wk === 'day') { const y = addDays(reportDate, -1); return { start: y, end: y }; }
  if (wk === 'trailing_days') {
    const days = Math.max(Number(metric.window_days || 1), 1);
    const end = addDays(reportDate, -1);
    return { start: addDays(end, -(days - 1)), end };
  }
  if (wk === 'month_to_date') return { start: `${reportDate.slice(0, 8)}01`, end: reportDate };
  return { start: reportDate, end: reportDate };
}

function minimalObservation(obs: any): any {
  if (!obs) return null;
  return {
    observed_at: obs.observed_at || null,
    status: obs.status || null,
    needs: Array.isArray(obs.needs) ? obs.needs : [],
    metrics: Array.isArray(obs.metrics) ? obs.metrics.map((m: any) => ({
      metric_id: m.metric_id, status: m.status, ...(m.note ? { note: m.note } : {}),
    })) : [],
  };
}

function formatUnitWord(metric: any): string {
  const unit = String(metric.unit || 'number');
  if (unit === 'percent' || unit === 'rating' || unit === 'position' || unit === 'duration') return '';
  return String(metric.unit_label || metric.label || '').trim().toLowerCase();
}

/** One metric row in the structured report. */
function buildMetricRow(view: any, ctx: {
  group: any; series: any[]; reportDate: string; collectionTime: string | null;
}): any {
  const { group, reportDate, collectionTime } = ctx;
  const series = currentSeries(ctx.series);
  const latest = view.latest;
  const readingStatus = latest ? latest.status : null;
  const state = String(view.status); // derived per-metric state (active metrics only)
  const isOkValue = state === 'working' || state === 'stale';
  const okLatest = latest && latest.status === 'ok' ? latest : null;
  const stale = state === 'stale';
  const value = isOkValue && okLatest ? Number(okLatest.value) : null;

  const display_value = isOkValue && value !== null
    ? formatMetricValue(value, view)
    : state === 'needs_access' ? 'Needs access'
    : state === 'failed' ? "Couldn't collect"
    : state === 'unavailable' ? `Not available from ${view.source || 'the source'}`
    : state === 'unknown' ? (latest ? 'Not collected yet' : 'Waiting for first reading')
    : String(view.status_label || 'Not collected yet');

  const period = latest && latest.period_start && latest.period_end
    ? { start: latest.period_start, end: latest.period_end }
    : defaultPeriodFor(view, reportDate);

  const period_label = stale
    ? `Stale · as of ${asOfDate(okLatest?.collected_at)}`
    : periodLabelFor({
      window_kind: view.window_kind, window_days: view.window_days,
      okCollectedAt: okLatest?.collected_at || null, reportDate,
    });

  let comparison: any = null;
  if (isOkValue && value !== null && okLatest) {
    comparison = computeComparison({ metric: view, latest: okLatest, series, value });
  }

  let last_good: any = null;
  let reason: string | null = null;
  if (state === 'failed') {
    reason = latest?.provenance?.error || 'Collection failed';
    const good = series.find((m) => m.status === 'ok' && m.value !== null && m.value !== undefined);
    if (good) {
      last_good = {
        value: Number(good.value),
        display_value: formatMetricValue(Number(good.value), view),
        as_of: String(good.collected_at || '').slice(0, 10),
      };
    }
  }

  let next_step: string | null = null;
  if (state === 'needs_access') {
    const needs = Array.isArray(group.observation?.needs) ? group.observation.needs : [];
    next_step = view.ask || view.next_step_resolved || needs[0] || view.next_step || null;
  }

  const next_reading = stale ? (collectionTime || group.collection_time || null) : null;

  const as_of = isOkValue && okLatest
    ? okLatest.collected_at
    : state === 'failed' && last_good ? last_good.as_of
    : null;

  return {
    metric_id: view.id,
    label: view.label,
    unit: view.unit,
    ...(view.currency ? { currency: view.currency } : {}),
    window_kind: view.window_kind,
    ...(view.window_kind === 'trailing_days' ? { window_days: view.window_days ?? null } : {}),
    reading_status: readingStatus,
    status: isOkValue ? 'ok' : state,
    stale,
    value,
    display_value,
    ...(reason ? { reason } : {}),
    ...(last_good ? { last_good } : {}),
    collected_at: okLatest ? okLatest.collected_at : null,
    freshness_hours: view.freshness_hours,
    as_of,
    period_label,
    period,
    comparison,
    ...(next_step ? { next_step } : {}),
    ...(next_reading ? { next_reading } : {}),
    flags: Array.isArray(latest?.flags) ? latest.flags : [],
  };
}

function buildPreview(groupRow: any, rows: any[]): string | null {
  const status = groupRow.display_status;
  if (status === 'failing') {
    const failed = rows.find((r) => r.status === 'failed');
    if (failed) return `${failed.label} couldn't be collected`;
  }
  if (status === 'stale') {
    const stale = rows.find((r) => r.stale);
    if (stale) return `${stale.display_value} · ${stale.period_label}`;
  }
  const working = rows.filter((r) => r.status === 'ok' && !r.stale);
  if (working.length) {
    // Prefer a day reading, then a snapshot, then the first working metric.
    const pick = working.find((r) => r.window_kind === 'day')
      || working.find((r) => r.window_kind === 'snapshot')
      || working[0];
    const word = formatUnitWord(pick);
    const head = word ? `${pick.display_value} ${word}` : pick.display_value;
    const period = String(pick.period_label || '').trim();
    if (!period || period === 'as of now') return head;
    const lowerHead = head.toLowerCase();
    const lowerPeriod = period.toLowerCase();
    // A migrated label can already carry the period ("New subscribers today",
    // "Events yesterday"); never append it again ("… today yesterday").
    if (lowerHead.endsWith(` ${lowerPeriod}`) || lowerHead.endsWith(`· ${lowerPeriod}`)) return head;
    if ((lowerPeriod === 'yesterday' || lowerPeriod === 'today')
      && /(today|yesterday)$/.test(lowerHead)) return head;
    if (lowerPeriod === 'yesterday') return `${head} yesterday`;
    return `${head} · ${period}`;
  }
  return null;
}

function needsPhrase(subject: string, short: string | null): string {
  if (short) return `${subject} needs your ${short}`;
  return `${subject} needs attention`;
}

function timeForNextReading(collectionTime: string | null | undefined): string {
  const t = formatTime12(collectionTime || '');
  return t || (collectionTime || '');
}

/** Build one metric's attention items (built-in rules + per-metric optional rules). */
function attentionItemsForMetric(input: {
  row: any; view: any; group: any; ask: string | null; short: string | null; collectionTime: string | null;
}): any[] {
  const { row, view, group, ask, short, collectionTime } = input;
  const items: any[] = [];
  const state = row.status === 'ok' && row.stale ? 'stale' : row.status;

  if (state === 'failed') {
    const parts: string[] = [];
    if (row.reason) parts.push(row.reason);
    if (row.last_good) parts.push(`last good ${row.last_good.display_value} · ${asOfDate(row.last_good.as_of)}`);
    items.push({
      id: `flg_builtin_${view.id}_failed`, kind: 'metric_flag',
      title: `${row.label} couldn't be collected`, detail: parts.join(' · '),
      metric_id: view.id, group_id: group.id,
    });
  } else if (state === 'stale') {
    const next = timeForNextReading(collectionTime);
    const detail = `last good ${row.display_value} · ${asOfDate(row.as_of)}; next reading ${next}`;
    items.push({
      id: `flg_builtin_${view.id}_stale`, kind: 'metric_flag',
      title: `${row.label} is stale`, detail,
      metric_id: view.id, group_id: group.id,
    });
  } else if (state === 'needs_access') {
    items.push({
      id: `flg_builtin_${view.id}_needs_access`, kind: 'metric_flag',
      title: needsPhrase(row.label, short), detail: ask || row.next_step || '',
      metric_id: view.id, group_id: group.id,
    });
  }

  // Per-metric optional rules (MR §4). `title` is written by the metric author
  // at definition time; Orbit only builds a deterministic detail.
  if (state === 'needs_access') return items;
  const rules = Array.isArray(view.attention_rules) ? view.attention_rules : [];
  if (!rules.length) return items;
  const latest = view.latest;
  const isOk = latest && latest.status === 'ok' && latest.value !== null && latest.value !== undefined;
  const value = isOk ? Number(latest.value) : null;
  rules.forEach((rule: any, index: number) => {
    let fires = false;
    let detail = '';
    const when = String(rule?.when || '');
    if (when === 'value_at_most' || when === 'value_below') {
      if (isOk && Number.isFinite(Number(rule.value))) {
        if (when === 'value_below' && rule.window_kind !== undefined && rule.window_kind !== null) {
          // value_below has no window parameter; ignore
        }
        const windowOk = rule.window_kind ? String(row.window_kind) === String(rule.window_kind) : true;
        if (windowOk) {
          fires = when === 'value_at_most' ? value! <= Number(rule.value) : value! < Number(rule.value);
          if (fires) detail = `${row.label} is ${row.display_value} (${row.period_label}); ${when === 'value_at_most' ? 'at most' : 'below'} ${rule.value}`;
        }
      }
    } else if (when === 'delta_pct_below') {
      const cmp = row.comparison;
      if (isOk && cmp && cmp.available && cmp.delta_pct !== null && cmp.delta_pct !== undefined) {
        const minPrior = rule.min_prior;
        const priorOk = minPrior === undefined || minPrior === null || Number(cmp.prior_value) >= Number(minPrior);
        fires = priorOk && Number(cmp.delta_pct) <= Number(rule.value);
        if (fires) detail = `${row.label} changed ${cmp.delta_pct}% (${cmp.label}); below ${rule.value}%`;
      }
    } else if (when === 'status_is') {
      const statuses = Array.isArray(rule.values) ? rule.values : [];
      fires = Boolean(latest && statuses.includes(String(latest.status)));
      if (fires) detail = `${row.label}: ${latest.status}`;
    }
    if (!fires) return;
    items.push({
      id: `flg_${view.id}_${index}`,
      kind: 'metric_flag',
      title: rule.title || `${row.label} needs attention`,
      detail,
      metric_id: view.id,
      group_id: group.id,
    });
  });
  return items;
}

function glanceCard(row: any, group: any): any {
  return {
    metric_id: row.metric_id,
    group_id: group.id,
    label: row.label,
    value: row.value,
    display_value: row.display_value,
    unit: row.unit,
    ...(row.currency ? { currency: row.currency } : {}),
    window_kind: row.window_kind,
    ...(row.window_kind === 'trailing_days' ? { window_days: row.window_days ?? null } : {}),
    period_label: row.period_label,
    period: row.period,
    comparison: row.comparison,
    status: 'ok',
    flags: row.flags,
    as_of: row.as_of,
    stale: row.stale,
  };
}

const GLANCE_LABEL_WEIGHTS: Array<[RegExp, number]> = [
  [/\bsubscribers?\b/i, 5],
  [/\b(users?|visitors?|readers?|followers?|members?|audience)\b/i, 4],
  [/royalt|revenue|earnings|sales|income/i, 3],
  [/\b(impressions?|views?|sessions?|orders?|pages?)\b/i, 2],
];

function fallbackGlanceScore(row: any): number {
  const label = String(row?.label || '');
  let score = 0;
  for (const [re, weight] of GLANCE_LABEL_WEIGHTS) {
    if (re.test(label)) { score = weight; break; }
  }
  if (/\b(today|yesterday)\b/i.test(label)) score -= 1;
  return score;
}

function fallbackGlanceRow(rows: any[]): any | null {
  const working = rows.filter((r) =>
    r && r.status === 'ok' && !r.stale && r.value !== null && r.value !== undefined
    && r.reading_status === 'ok');
  if (!working.length) return null;
  return working
    .map((row, index) => ({ row, index, score: fallbackGlanceScore(row) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))[0].row;
}

function fallbackGroupWeight(title: unknown): number {
  const t = String(title || '').toLowerCase();
  if (/blog|traffic/.test(t)) return 5;
  if (/newsletter|subscriber|email/.test(t)) return 4;
  if (/book|royalt/.test(t)) return 3;
  if (/orbit/.test(t)) return 2;
  if (/search/.test(t)) return 1;
  return 0;
}

/**
 * Pure report assembly from already-resolved workspace state. Exported so
 * tests (and a later worker tick) can assemble from fixtures without HTTP.
 */
export function buildReportObject(input: {
  reportDate: string;
  timezone: string;
  reportTime: string;
  collectionTime?: string | null;
  bundles: any[];
  requests?: any[];
  disabledSections?: Set<string> | string[];
  narrative?: {
    headline?: string; summary?: string;
    sections?: any[]; attention_notes?: Array<{ title: string; detail?: string }>;
  } | null;
  generatedAt: string;
  finalizedAt: string | null;
  actor?: string | null;
}): any {
  const { reportDate, timezone, generatedAt, finalizedAt } = input;
  const narrative = input.narrative || {};
  const disabled = input.disabledSections instanceof Set
    ? input.disabledSections : new Set(Array.isArray(input.disabledSections) ? input.disabledSections : []);

  const groups: any[] = [];
  const pending_groups: any[] = [];
  const attention: any[] = [];
  const glance: any[] = [];
  const fallbackGlance: Array<{ row: any; group: any; order: number; weight: number }> = [];
  const measurementIds = new Set<string>();
  let glanceCount = 0;

  for (const bundle of input.bundles) {
    const group = bundle.group;
    const lifecycle = group.lifecycle_intent;
    if (lifecycle === 'paused' || lifecycle === 'retired') continue;
    if (group.include_in_report === false) continue;

    const activeViews = bundle.metricViews.filter((v: any) =>
      v.lifecycle_intent === 'active' && v.include_in_report !== false);
    if (!activeViews.length && group.total_metrics > 0) continue;
    // A group whose every active metric is hidden from the report is not reported.
    if (group.total_metrics > 0 && activeViews.length === 0) continue;

    const collectionTime = group.collection_time || input.collectionTime || null;
    const rows = activeViews.map((v: any) => buildMetricRow(v, {
      group, series: bundle.measurementViews.get(v.id) || [],
      reportDate, collectionTime,
    }));
    const rowByMetric = new Map<string, any>(rows.map((r: any) => [r.metric_id, r]));
    for (const v of activeViews) {
      if (v.latest?.id) measurementIds.add(v.latest.id);
      for (const m of (bundle.measurementViews.get(v.id) || [])) {
        if (m?.id && m.status === 'ok') measurementIds.add(m.id);
      }
    }

    const display_status = group.display_status;
    const minimalObs = minimalObservation(group.observation);
    const ask = Array.isArray(group.observation?.needs) && group.observation.needs.length
      ? String(group.observation.needs[0]) : null;

    // In-flight setup request linked to this group, if any.
    let requestId: string | null = group.request_id || null;
    let linkedRequest: any = null;
    for (const req of input.requests || []) {
      if (req.group_id === group.id && ['open', 'working', 'needs_input'].includes(req.status)) {
        linkedRequest = req; requestId = req.id; break;
      }
    }

    if (display_status === 'needs_access' || display_status === 'awaiting_setup') {
      const p: any = {
        group_id: group.id,
        title: group.title,
        display_status,
        status_label: group.status_label,
        working_metrics: 0,
        total_metrics: group.total_metrics,
        collection_cadence: group.collection_cadence,
        lifecycle_intent: lifecycle,
      };
      if (display_status === 'needs_access') {
        if (ask) p.ask = ask;
        p.next_step = 'Check again';
      } else {
        p.progress = group.observation?.note || 'Waiting for first reading';
        if (linkedRequest || group.request_id) p.next_step = 'Continue setup';
      }
      if (requestId) p.request_id = requestId;
      p.observation = minimalObs;
      p.metrics = rows;
      pending_groups.push(p);

      if (display_status === 'needs_access') {
        const short = ask ? askShortPhrase(ask) : null;
        attention.push({
          id: `flg_builtin_${group.id}_needs_access`, kind: 'metric_flag',
          title: needsPhrase(group.title, short), detail: ask || '',
          group_id: group.id,
        });
      }
      continue;
    }

    // Rendered in More detail -> Tracked groups.
    const gRow: any = {
      group_id: group.id,
      title: group.title,
      display_status,
      status_label: group.status_label,
      ...(display_status === 'partial' && group.attention?.line ? { needs_attention: group.attention.line } : {}),
      working_metrics: group.working_metrics,
      total_metrics: group.total_metrics,
      collection_cadence: group.collection_cadence,
      lifecycle_intent: lifecycle,
      preview: buildPreview(group, rows),
      observation: minimalObs,
      metrics: rows,
    };
    groups.push(gRow);

    // Attention: per-metric built-ins and optional rules in metric order. A
    // partial group keeps its working rows normal and raises attention for its
    // blocked metrics (MR §4).
    const groupShort = ask ? askShortPhrase(ask) : null;
    for (const v of activeViews) {
      const row = rowByMetric.get(v.id);
      if (!row) continue;
      const metricAsk = v.ask || v.next_step_resolved || ask;
      const metricShort = (row.status === 'needs_access' && metricAsk)
        ? askShortPhrase(metricAsk) : groupShort;
      const items = attentionItemsForMetric({
        row, view: v, group, ask: metricAsk || null, short: metricShort, collectionTime,
      });
      attention.push(...items);
    }

    // At a glance: selected metrics (`glance_metric_ids`, 0-2 per group); fall
    // back to metrics flagged `glance` (first two). When an older/migrated
    // workspace has neither (all `glance: false`, empty selection), pick one
    // real working headline metric per group (capped at four) so the report
    // still opens with its most important numbers. Only an `ok` reading is
    // glance-eligible; `unavailable` / `unknown` / `failed` / `needs_access`
    // never appear here (MR §3 inv. 4, §5.1).
    let ids: string[] = Array.isArray(group.glance_metric_ids)
      ? group.glance_metric_ids.filter((id: string) => rowByMetric.has(id)) : [];
    if (!ids.length) {
      ids = activeViews.filter((v: any) => v.glance).slice(0, 2).map((v: any) => v.id);
      ids = ids.filter((id: string) => rowByMetric.has(id));
    }
    let addedForGroup = 0;
    for (const id of ids.slice(0, 2)) {
      if (glanceCount >= 4) break;
      const row = rowByMetric.get(id);
      if (!row || row.value === null || row.reading_status !== 'ok') continue;
      glance.push(glanceCard(row, group));
      glanceCount += 1;
      addedForGroup += 1;
    }
    if (!addedForGroup) {
      const row = fallbackGlanceRow(rows);
      if (row) fallbackGlance.push({ row, group, order: groups.length, weight: fallbackGroupWeight(group.title) });
    }
  }

  // Fill any remaining At-a-glance slots from groups with no explicit choice.
  if (glanceCount < 4 && fallbackGlance.length) {
    fallbackGlance.sort((a, b) => (b.weight - a.weight) || (a.order - b.order));
    for (const c of fallbackGlance) {
      if (glanceCount >= 4) break;
      glance.push(glanceCard(c.row, c.group));
      glanceCount += 1;
    }
  }

  // In-flight setup requests with no group yet (pending area, MR §5.1/§7).
  const pending_groups_ids = new Set(pending_groups.map((p) => p.group_id));
  const known_group_ids = new Set(input.bundles.map((b) => b.group.id));
  const pending_requests: any[] = [];
  for (const req of input.requests || []) {
    if (!['open', 'working', 'needs_input'].includes(req.status)) continue;
    if (req.group_id && (pending_groups_ids.has(req.group_id) || known_group_ids.has(req.group_id))) continue;
    pending_requests.push({
      request_id: req.id,
      prompt: req.prompt,
      status: req.status,
      progress: req.status === 'working' ? 'Your agent is working on this' : 'Waiting for your agent',
      next_step: req.status === 'needs_input' ? 'Continue setup' : 'Continue setup',
      ...(req.ask ? { ask: req.ask } : {}),
    });
  }

  // Narrative sections (MR §5.1): known kinds only, empty ones omitted, a
  // workspace toggle can disable a narrative section, a one-item section is
  // rendered inline (collapsed = items.length > 1).
  const narrativeSections: any[] = [];
  for (const s of Array.isArray(narrative.sections) ? narrative.sections : []) {
    if (!s || !REPORT_NARRATIVE_SECTION_KINDS.includes(s.kind)) continue;
    if (disabled.has(s.kind)) continue;
    const items = Array.isArray(s.items) ? s.items : [];
    if (!items.length) continue;
    narrativeSections.push({
      kind: s.kind,
      title: s.title || SECTION_TITLES[s.kind] || s.kind,
      collapsed: items.length > 1,
      items,
    });
  }

  // Publisher attention notes (additive, source agent) — never suppress the
  // machine items above.
  const notes = Array.isArray(narrative.attention_notes) ? narrative.attention_notes : [];
  notes.forEach((n, i) => {
    const title = clampText(String(n?.title || '').trim(), 80);
    if (!title) return;
    const detail = clampText(String(n?.detail || '').trim(), 280);
    attention.push({
      id: `flg_note_${i + 1}`, kind: 'note', source: 'agent',
      title, ...(detail ? { detail } : {}),
    });
  });

  const trackedGroups = groups.length + pending_groups.length;
  const report: any = {
    schema: 'orbit.daily_report/v1',
    report_date: reportDate,
    timezone,
    headline: narrative.headline || 'Morning report',
    generated_at: generatedAt,
    finalized_at: finalizedAt,
    summary: narrative.summary || deriveSummary(glance, groups, pending_groups),
    attention_state: attention.length ? 'needs_attention' : 'clear',
    attention,
    glance,
    groups,
    pending_groups,
    ...(pending_requests.length ? { pending_requests } : {}),
    pending_section_title: 'Not in this report yet',
    sections: narrativeSections,
    footer: { tracked_groups: trackedGroups },
    dispatch_slug: reportDate,
    ...(input.actor ? { provenance: { assembled_by: 'orbit', narrative_by: input.actor, measurement_ids: [...measurementIds] } }
      : { provenance: { assembled_by: 'orbit', narrative_by: null, measurement_ids: [...measurementIds] } }),
  };
  return report;
}

/** Orbit's own one-liner when the publisher supplied no narrative (MR §7). */
export function deriveSummary(glance: any[], groups: any[], pending: any[]): string {
  const withComparison = (glance || []).filter((c) => c && c.comparison && c.comparison.available);
  const card = withComparison.find((c) => Number(c.comparison.delta) !== 0) || withComparison[0];
  if (card) {
    const verb = card.comparison.delta < 0 ? 'edged down' : card.comparison.delta > 0 ? 'edged up' : 'held steady';
    const pct = card.comparison.delta_pct !== null && card.comparison.delta_pct !== undefined
      ? ` (${card.comparison.delta_pct > 0 ? '+' : ''}${card.comparison.delta_pct}%)` : '';
    return `${card.label} ${verb}${pct} versus the prior period.`;
  }
  // Never answer a missing narrative with a healthy tracking count such as
  // "24 of 25 metrics have a current reading." A summary is optional.
  const pendingCount = Array.isArray(pending) ? pending.length : 0;
  const working = (groups || []).reduce((n, g) => n + (g.working_metrics || 0), 0);
  if (pendingCount > 0 && working === 0) {
    return `${pendingCount} tracked group${pendingCount === 1 ? '' : 's'} still need${pendingCount === 1 ? 's' : ''} attention.`;
  }
  return '';
}

/**
 * Publisher helper (MR §5.1, AC-D7): warns (does not reject) when the summary
 * restates 3 or more of the glance values. Returns warnings list.
 */
export function summaryRestatesValues(summary: string, glance: any[]): Array<{ code: string; detail: string }> {
  const text = String(summary || '');
  if (!text) return [];
  let matched = 0;
  for (const card of glance || []) {
    const candidates = [String(card.display_value ?? ''), String(card.value ?? '')].filter(Boolean);
    const hit = candidates.some((tok) => {
      const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^0-9A-Za-z$.])${escaped}($|[^0-9A-Za-z%])`).test(text);
    });
    if (hit) matched += 1;
  }
  if (matched >= 3) {
    return [{ code: 'summary_restates_values', detail: `summary repeats ${matched} glance values; lead with the direction instead` }];
  }
  return [];
}

// ---------------------------------------------- markdown mirror (MR §6.3) ---

function chapterDateLine(report: any): string {
  const d = new Date(`${report.report_date}T00:00:00Z`);
  const weekday = WEEKDAYS[d.getUTCDay()];
  const month = MONTHS_LONG[d.getUTCMonth()];
  return `${weekday}, ${month} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function mdEscape(text: unknown): string {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
}

function mdComparison(cmp: any): string {
  if (!cmp || !cmp.available) return '—';
  const delta = cmp.delta;
  const sign = delta > 0 ? '+' : '';
  const pct = cmp.delta_pct !== null && cmp.delta_pct !== undefined ? ` (${cmp.delta_pct > 0 ? '+' : ''}${cmp.delta_pct}%)` : '';
  return `${cmp.label}: ${sign}${delta}${pct}`;
}

/**
 * Render the report JSON as Markdown for the dispatch mirror (Feed,
 * `/report/:slug`, `orbit dispatch list|show`). Generated from the report
 * object, never hand-maintained, so the two cannot disagree (AC-I4 S8).
 */
export function renderReportMarkdown(report: any): string {
  const lines: string[] = [];
  const dateLine = chapterDateLine(report);
  lines.push(`# ${mdEscape(report.headline || 'Morning report')}`);
  lines.push('');
  lines.push(`_${dateLine} · Daily report_`);
  lines.push('');
  if (report.summary) { lines.push(String(report.summary)); lines.push(''); }

  const attention = Array.isArray(report.attention) ? report.attention : [];
  if (attention.length) {
    lines.push(attention.length === 1 ? '**1 thing needs your attention**' : `**${attention.length} things need your attention**`);
  } else {
    lines.push('**Nothing needs your attention today**');
  }
  lines.push('');

  const glance = Array.isArray(report.glance) ? report.glance : [];
  if (glance.length) {
    lines.push('## At a glance');
    lines.push('');
    lines.push('| Metric | Value | Period | Compared with |');
    lines.push('|---|---|---|---|');
    for (const card of glance) {
      lines.push(`| ${mdEscape(card.label)} | ${mdEscape(card.display_value)} | ${mdEscape(card.period_label)} | ${mdEscape(mdComparison(card.comparison))} |`);
    }
    lines.push('');
  }

  const groups = Array.isArray(report.groups) ? report.groups : [];
  if (groups.length) {
    lines.push('## More detail');
    lines.push('');
    for (const g of groups) {
      lines.push(`### ${mdEscape(g.title)} — ${mdEscape(g.status_label)}`);
      lines.push('');
      if (g.needs_attention) { lines.push(`_${mdEscape(g.needs_attention)}_`); lines.push(''); }
      for (const m of g.metrics || []) {
        if (m.status === 'failed') {
          const lg = m.last_good ? ` · last good ${m.last_good.display_value} · ${asOfDate(m.last_good.as_of)}` : '';
          lines.push(`- **${mdEscape(m.label)}**: Couldn't collect — ${mdEscape(m.reason || 'Collection failed')}${lg}`);
        } else if (m.status === 'needs_access') {
          lines.push(`- **${mdEscape(m.label)}**: ${mdEscape(m.display_value)}${m.next_step ? ` — ${mdEscape(m.next_step)}` : ''}`);
        } else if (m.value !== null && m.value !== undefined) {
          const windowLabel = periodFromRow(m);
          const stale = m.stale ? ` · ${mdEscape(m.period_label)}` : '';
          const cmp = m.comparison && m.comparison.available ? ` · ${mdEscape(mdComparison(m.comparison))}` : '';
          const next = m.stale && m.next_reading ? ` · Next reading: ${formatTime12(m.next_reading) || mdEscape(m.next_reading)}` : '';
          lines.push(`- **${mdEscape(m.label)}**: ${mdEscape(m.display_value)} (${mdEscape(windowLabel)})${cmp}${stale}${next}`);
        } else {
          lines.push(`- **${mdEscape(m.label)}**: ${mdEscape(m.display_value)}`);
        }
      }
      lines.push('');
    }
  }

  const pending = Array.isArray(report.pending_groups) ? report.pending_groups : [];
  if (pending.length) {
    lines.push(`## ${mdEscape(report.pending_section_title || 'Not in this report yet')}`);
    lines.push('');
    for (const g of pending) {
      if (g.display_status === 'needs_access') {
        lines.push(`- **${mdEscape(g.title)}** — Needs access${g.ask ? `: ${mdEscape(g.ask)}` : ''}${g.next_step ? ` (next step: ${mdEscape(g.next_step)})` : ''}`);
      } else {
        lines.push(`- **${mdEscape(g.title)}** — Setting up${g.progress ? `: ${mdEscape(g.progress)}` : ''}`);
      }
    }
    lines.push('');
  }

  const pendingRequests = Array.isArray(report.pending_requests) ? report.pending_requests : [];
  if (pendingRequests.length) {
    if (!pending.length) { lines.push(`## ${mdEscape(report.pending_section_title || 'Not in this report yet')}`); lines.push(''); }
    for (const r of pendingRequests) {
      lines.push(`- **${mdEscape(r.prompt)}** — Setting up${r.ask ? `: ${mdEscape(r.ask)}` : ''}`);
    }
    lines.push('');
  }

  for (const s of Array.isArray(report.sections) ? report.sections : []) {
    const items = Array.isArray(s.items) ? s.items : [];
    if (!items.length) continue;
    lines.push(`## ${mdEscape(s.title || SECTION_TITLES[s.kind] || s.kind)}`);
    lines.push('');
    for (const item of items) {
      const detail = item.detail ? ` — ${String(item.detail)}` : '';
      const title = item.href && /^(\/|https:\/\/)/.test(String(item.href))
        ? `[${mdEscape(item.title)}](${String(item.href)})`
        : mdEscape(item.title);
      lines.push(`- **${title}**${detail}`);
    }
    lines.push('');
  }

  if (attention.length) {
    lines.push('## Attention');
    lines.push('');
    for (const a of attention) {
      lines.push(`- **${mdEscape(a.title)}**${a.detail ? ` — ${mdEscape(a.detail)}` : ''}`);
    }
    lines.push('');
  }

  const tracked = Number(report.footer?.tracked_groups || 0);
  lines.push('---');
  lines.push('');
  lines.push(`Daily report · ${tracked} tracked group${tracked === 1 ? '' : 's'} · ${report.report_date}`);
  lines.push('');
  return lines.join('\n');
}

function periodFromRow(row: any): string {
  const wk = row.window_kind;
  if (wk === 'day') return 'yesterday';
  if (wk === 'trailing_days') return Number(row.window_days) === 7 ? 'last 7 days' : `${row.window_days} days`;
  if (wk === 'month_to_date') return 'this month';
  return `as of ${asOfDate(row.as_of)}`;
}

// --------------------------------------------------------- workspace load ---

async function workspaceSettings(db: Db, workspaceId: string): Promise<any> {
  const row: any = await first(db, 'SELECT settings_json FROM obj_workspaces WHERE id = ?', workspaceId);
  try { return JSON.parse(row?.settings_json || '{}') || {}; } catch { return {}; }
}

export function disabledSectionsFromSettings(settings: any): Set<string> {
  const raw = settings?.daily_report?.sections;
  const out = new Set<string>();
  if (plainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (v === false) out.add(k);
      else if (plainObject(v) && (v as any).enabled === false) out.add(k);
    }
  } else if (Array.isArray(raw)) {
    // A list of explicitly disabled kinds (prefixed with '-' or starting with 'no_')
    for (const entry of raw) {
      if (typeof entry === 'string' && /^-|^off:|^no_/.test(entry)) out.add(entry.replace(/^-|^off:|^no_/, ''));
    }
  }
  return out;
}

async function loadBundles(db: Db, ws: string, now: Date) {
  const groupRows = await workspaceMetricRows(db, ws, GROUP);
  const metricRows = await workspaceMetricRows(db, ws, METRIC);
  const measurements = await currentMeasurements(db, ws);
  return groupRows.map((g) => buildGroupBundle({
    groupRow: g, metricRows, currentMeasurements: measurements, now,
  }));
}

async function loadRequests(db: Db, ws: string): Promise<any[]> {
  const rows = await workspaceMetricRows(db, ws, REQUEST);
  const out: any[] = [];
  for (const row of rows) out.push(await requestView(db, ws, row));
  return out;
}

function actorLabel(principal: Principal): string {
  const p: any = principal;
  if (p.kind === 'user') return `user:${p.id}`;
  return `agent:${p.name || p.id}`;
}

// ---------------------------------------------------------- HTTP surface ---

function defaultSectionTitle(kind: string): string {
  return SECTION_TITLES[kind] || kind;
}

function validHref(href: unknown): boolean {
  if (typeof href !== 'string') return false;
  const s = href.trim();
  if (!s) return false;
  if (/^(javascript|data|vbscript):/i.test(s)) return false;
  if (/^https:\/\//i.test(s)) return true;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  return false;
}

type NormalizedNarrative = {
  ok: true; headline: string; summary: string;
  sections: any[]; attention_notes: Array<{ title: string; detail?: string }>;
} | { ok: false; code: string; field?: string };

function normalizeNarrative(body: any, disabled: Set<string>): NormalizedNarrative {
  const rawHeadline = body.headline === undefined || body.headline === null ? '' : String(body.headline).trim();
  const headline = rawHeadline ? clampText(rawHeadline, 80) : 'Morning report';
  if (containsSecret(headline)) return { ok: false, code: 'secret_in_text', field: 'headline' };

  const rawSummary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!rawSummary) return { ok: false, code: 'summary_required', field: 'summary' };
  const summary = clampText(rawSummary, 500);
  if (containsSecret(summary)) return { ok: false, code: 'secret_in_text', field: 'summary' };

  let rawSections: any[] = [];
  if (body.sections !== undefined && body.sections !== null) {
    if (!Array.isArray(body.sections)) return { ok: false, code: 'invalid_sections', field: 'sections' };
    rawSections = body.sections;
  }
  const byKind = new Map<string, any>();
  const order: string[] = [];
  for (const s of rawSections) {
    if (!plainObject(s)) return { ok: false, code: 'invalid_sections', field: 'sections' };
    const kind = String((s as any).kind || '');
    if (!REPORT_NARRATIVE_SECTION_KINDS.includes(kind)) return { ok: false, code: 'invalid_section_kind', field: 'sections' };
    const rawTitle = (s as any).title === undefined || (s as any).title === null ? '' : String((s as any).title).trim();
    const title = rawTitle ? clampText(rawTitle, 80) : defaultSectionTitle(kind);
    if (containsSecret(title)) return { ok: false, code: 'secret_in_text', field: 'sections' };
    const rawItems = (s as any).items;
    if (rawItems !== undefined && rawItems !== null && !Array.isArray(rawItems)) {
      return { ok: false, code: 'invalid_sections', field: 'sections' };
    }
    const items: any[] = [];
    for (const item of Array.isArray(rawItems) ? rawItems : []) {
      if (!plainObject(item)) return { ok: false, code: 'invalid_sections', field: 'sections' };
      const itemTitle = typeof (item as any).title === 'string' ? (item as any).title.trim() : '';
      if (!itemTitle) return { ok: false, code: 'section_item_title_required', field: 'sections' };
      const cleanTitle = clampText(itemTitle, 80);
      if (containsSecret(cleanTitle)) return { ok: false, code: 'secret_in_text', field: 'sections' };
      const out: any = { title: cleanTitle };
      if ((item as any).detail !== undefined && (item as any).detail !== null) {
        const detail = clampText(String((item as any).detail).trim(), 280);
        if (containsSecret(detail)) return { ok: false, code: 'secret_in_text', field: 'sections' };
        if (detail) out.detail = detail;
      }
      if ((item as any).href !== undefined && (item as any).href !== null && (item as any).href !== '') {
        if (!validHref((item as any).href)) return { ok: false, code: 'invalid_href', field: 'sections' };
        out.href = clampText(String((item as any).href).trim(), 300);
      }
      items.push(out);
    }
    if (byKind.has(kind)) {
      const existing = byKind.get(kind);
      existing.items.push(...items);
    } else {
      byKind.set(kind, { kind, title, items });
      order.push(kind);
    }
  }
  const sections: any[] = [];
  for (const kind of order) {
    const s = byKind.get(kind);
    if (!s.items.length) continue; // empty sections are omitted (no filler)
    if (disabled.has(kind)) continue;
    sections.push({ kind: s.kind, title: s.title, collapsed: s.items.length > 1, items: s.items });
  }

  let rawNotes: any[] = [];
  if (body.attention_notes !== undefined && body.attention_notes !== null) {
    if (!Array.isArray(body.attention_notes)) return { ok: false, code: 'invalid_attention_notes', field: 'attention_notes' };
    rawNotes = body.attention_notes;
  }
  if (rawNotes.length > 10) return { ok: false, code: 'invalid_attention_notes', field: 'attention_notes' };
  const attention_notes: Array<{ title: string; detail?: string }> = [];
  for (const n of rawNotes) {
    if (!plainObject(n)) return { ok: false, code: 'invalid_attention_notes', field: 'attention_notes' };
    const title = typeof (n as any).title === 'string' ? clampText((n as any).title.trim(), 80) : '';
    if (!title) return { ok: false, code: 'invalid_attention_notes', field: 'attention_notes' };
    if (containsSecret(title)) return { ok: false, code: 'secret_in_text', field: 'attention_notes' };
    const out: { title: string; detail?: string } = { title };
    if ((n as any).detail !== undefined && (n as any).detail !== null) {
      const detail = clampText(String((n as any).detail).trim(), 280);
      if (containsSecret(detail)) return { ok: false, code: 'secret_in_text', field: 'attention_notes' };
      if (detail) out.detail = detail;
    }
    attention_notes.push(out);
  }

  return { ok: true, headline, summary, sections, attention_notes };
}

function narrativeFromStored(report: any): any {
  return {
    headline: report.headline,
    summary: report.summary,
    sections: Array.isArray(report.sections) ? report.sections : [],
    attention_notes: (Array.isArray(report.attention) ? report.attention : [])
      .filter((a: any) => a && a.kind === 'note')
      .map((a: any) => ({ title: a.title, ...(a.detail ? { detail: a.detail } : {}) })),
  };
}

function sectionsEqual(a: any[], b: any[]): boolean {
  const norm = (list: any[]) => (list || []).map((s) => ({
    kind: s.kind, title: s.title, items: (s.items || []).map((i: any) => ({
      title: i.title, ...(i.detail ? { detail: i.detail } : {}), ...(i.href ? { href: i.href } : {}),
    })),
  }));
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

async function upsertMarkdownMirror(db: Db, principal: Principal, report: any, markdown: string) {
  const slug = report.report_date;
  const desiredTitle = clampText(report.headline || 'Morning report', 500);
  const desiredSummary = clampText(report.summary || '', 2000);
  const tags = ['Daily report'];
  const publishedAt = report.finalized_at || report.generated_at;
  const existing: any = await getDispatch(db, principal, slug);
  if (!existing) {
    const created: any = await createDispatchDraft(db, principal, {
      slug, title: desiredTitle, content: markdown, summary: desiredSummary, tags,
      publishedAt, source: 'orbit',
    });
    if (created.error) return { error: created.error };
    const pub: any = await publishDispatch(db, principal, created.dispatch.id, {});
    if (pub.error) return { error: pub.error };
    return { dispatch: pub.dispatch || created.dispatch, created: true };
  }
  if (existing.status === 'archived') return { error: 'dispatch_archived', dispatch: existing };
  const sameTags = JSON.stringify([...(existing.tags || [])].sort()) === JSON.stringify([...tags].sort());
  const sameContent = String(existing.content || '') === markdown;
  const sameMeta = existing.title === desiredTitle && String(existing.summary || '') === desiredSummary && sameTags;
  if (sameContent && sameMeta && existing.status === 'published') return { dispatch: existing, unchanged: true };
  if (!sameContent) {
    const rev: any = await createRevision(db, principal, existing.id, {
      content: markdown, source: 'orbit', actor: principal.id,
      expectedRevisionId: existing.currentRevisionId || null,
      status: existing.status === 'published' ? 'published' : 'draft',
    });
    if (rev && rev.error) return { error: rev.error };
  }
  if (!sameMeta) {
    await patchDispatch(db, principal, existing.id, {
      title: desiredTitle, summary: desiredSummary, tags,
      ...(existing.published_at ? {} : { published_at: publishedAt }),
    });
  }
  if (existing.status !== 'published') {
    const pub: any = await publishDispatch(db, principal, existing.id, {});
    if (pub.error) return { error: pub.error };
  }
  return { dispatch: await getDispatch(db, principal, existing.id), updated: true };
}

export async function handleReportsApi(
  request: Request,
  ctx: { db: Db; principal: Principal; agent: Principal | null; url: URL; route: string; env?: any },
) {
  const { db, principal } = ctx;
  if (!db) return null;
  if (!ctx.route.startsWith('/reports')) return null;
  const rest = ctx.route.slice('/reports'.length);
  const ws = principal.workspaceId;
  const now = new Date();
  const nowStr = now.toISOString();

  // ------------------------------------------------------------- history ---
  if (rest === '' && request.method === 'GET') {
    let limit = Number(ctx.url.searchParams.get('limit') || 20);
    if (!Number.isFinite(limit)) limit = 20;
    limit = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const rows = await all(db,
      `SELECT slug, status, data_json, created_at FROM obj_objects
        WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        ORDER BY slug DESC LIMIT ?`, ws, REPORT, limit);
    const list = (rows as any[]).map((row: any) => {
      const d = json(row.data_json);
      return {
        report_date: d.report_date || row.slug,
        headline: d.headline || 'Morning report',
        generated_at: d.generated_at || null,
      };
    });
    return ok({ reports: list });
  }

  // ---------------------------------------------------------------- GET one ---
  const one = rest.match(/^\/([^/]+)$/);
  if (one && request.method === 'GET') {
    const reportDate = decodeURIComponent(one[1]);
    if (!validDate(reportDate)) return bad('invalid_report_date', 422, { field: 'report_date' });
    const row: any = await first(db,
      `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND (slug = ? OR external_id = ?) LIMIT 1`, ws, REPORT, reportDate, `rpt_${reportDate}`);
    if (row) {
      const data = json(row.data_json);
      if (row.status === 'generated') {
        // Idempotent assembly: replace computed metric sections, keep the
        // publisher's narrative and the original generated_at.
        const defaults = await workspaceDefaults(db, ws);
        const settings = await workspaceSettings(db, ws);
        const bundles = await loadBundles(db, ws, now);
        const requests = await loadRequests(db, ws);
        const narrative = narrativeFromStored(data);
        const rebuilt = buildReportObject({
          reportDate, timezone: data.timezone || defaults.timezone,
          reportTime: defaults.report_time, collectionTime: defaults.collection_time,
          bundles, requests, disabledSections: disabledSectionsFromSettings(settings),
          narrative, generatedAt: data.generated_at || nowStr, finalizedAt: null,
          actor: data.provenance?.narrative_by || null,
        });
        await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
          JSON.stringify(rebuilt), nowStr, row.id, ws);
        return ok({ report: rebuilt });
      }
      return ok({ report: data });
    }
    // No report object: assemble for the workspace's current local date when
    // there is metric state to show. Past dates with no report are an honest
    // 404 (no retroactive assembly). Read-only: GET never persists.
    const defaults = await workspaceDefaults(db, ws);
    const today = localDateFor(now, defaults.timezone);
    if (reportDate !== today) return bad('not_found', 404);
    const settings = await workspaceSettings(db, ws);
    const bundles = await loadBundles(db, ws, now);
    const requests = await loadRequests(db, ws);
    const report = buildReportObject({
      reportDate, timezone: defaults.timezone, reportTime: defaults.report_time,
      collectionTime: defaults.collection_time, bundles, requests,
      disabledSections: disabledSectionsFromSettings(settings),
      narrative: null, generatedAt: nowStr, finalizedAt: null, actor: null,
    });
    if (report.footer.tracked_groups === 0) return bad('not_found', 404);
    return ok({ report });
  }

  // ---------------------------------------------------------------- POST ---
  if (rest === '' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json', 400); }
    if (!plainObject(body)) return bad('invalid_body', 422);
    const reportDate = body.report_date;
    if (!validDate(reportDate)) return bad('invalid_report_date', 422, { field: 'report_date' });

    const settings = await workspaceSettings(db, ws);
    const disabled = disabledSectionsFromSettings(settings);
    const narrative = normalizeNarrative(body, disabled);
    if (!narrative.ok) return bad(narrative.code, 422, narrative.field ? { field: narrative.field } : {});

    const existing: any = await first(db,
      `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND (slug = ? OR external_id = ?) LIMIT 1`, ws, REPORT, reportDate, `rpt_${reportDate}`);

    if (existing && existing.status === 'finalized') {
      // A finalized report is immutable except for corrections (MR §8). The
      // same narrative posted again is an idempotent no-op.
      const stored = json(existing.data_json);
      const sameNarrative = stored.headline === narrative.headline
        && stored.summary === narrative.summary
        && sectionsEqual(stored.sections, narrative.sections)
        && JSON.stringify(narrativeFromStored(stored).attention_notes) === JSON.stringify(narrative.attention_notes);
      if (!sameNarrative) return bad('report_finalized', 409);
      const glance = Array.isArray(stored.glance) ? stored.glance : [];
      const warnings = summaryRestatesValues(narrative.summary, glance);
      return ok({ report: stored, warnings });
    }

    const defaults = await workspaceDefaults(db, ws);
    const bundles = await loadBundles(db, ws, now);
    const requests = await loadRequests(db, ws);
    const actor = actorLabel(principal);
    const generatedAt = existing ? (json(existing.data_json).generated_at || nowStr) : nowStr;
    const report = buildReportObject({
      reportDate, timezone: defaults.timezone, reportTime: defaults.report_time,
      collectionTime: defaults.collection_time, bundles, requests, disabledSections: disabled,
      narrative: {
        headline: narrative.headline, summary: narrative.summary,
        sections: narrative.sections, attention_notes: narrative.attention_notes,
      },
      generatedAt, finalizedAt: nowStr, actor,
    });
    report.dispatch_slug = reportDate;

    let reportId: string;
    if (existing) {
      reportId = existing.id;
      await run(db,
        `UPDATE obj_objects SET title = ?, status = ?, data_json = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
        clampText(report.headline, 500), 'finalized', JSON.stringify(report), nowStr, reportId, ws);
    } else {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      reportId = `rpt_${reportDate}_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
      await run(db,
        `INSERT INTO obj_objects
          (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
         VALUES (?, ?, ?, ?, ?, ?, 'finalized', ?, ?, ?, ?, NULL)`,
        reportId, ws, REPORT, `rpt_${reportDate}`, reportDate,
        clampText(report.headline, 500), JSON.stringify(report), nowStr, nowStr, principal.id);
    }

    const markdown = renderReportMarkdown(report);
    const mirror = await upsertMarkdownMirror(db, principal, report, markdown);
    await recordEvent(db, principal, {
      objectId: reportId, type: 'report.finalized',
      payload: {
        report_date: reportDate, dispatch_slug: reportDate, attention_state: report.attention_state,
        tracked_groups: report.footer.tracked_groups, mirror: mirror.error ? `error:${mirror.error}` : 'ok',
      },
    });
    const warnings = summaryRestatesValues(narrative.summary, report.glance);
    if (mirror.error) warnings.push({ code: 'dispatch_mirror_failed', detail: String(mirror.error) });
    return ok({ report, warnings }, 200);
  }

  return null;
}
