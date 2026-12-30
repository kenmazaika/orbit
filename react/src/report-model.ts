// Pure view-model for the structured Daily Report (B01 MR §5–§7, IA §3).
//
// The renderer is a pure function of the stored `orbit.daily_report/v1` JSON:
// no fetching, no recomputation of the report's own numbers. Everything here
// turns stored fields into display strings so the React components stay dumb
// and this module can be unit-tested without a DOM.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function isReportDate(value: unknown): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && validDate(value);
}

export function validDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function dateParts(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

/** "Monday, Dec 28, 2026" from a YYYY-MM-DD report date (no timezone shift). */
export function formatLongDate(value: string): string {
  const p = dateParts(value);
  if (!p) return String(value || '');
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
  return `${WEEKDAYS[dt.getUTCDay()]}, ${MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
}

/** "Dec 28, 2026" — used in date navigation. */
export function formatNavDate(value: string): string {
  const p = dateParts(value);
  if (!p) return String(value || '');
  return `${MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
}

/** "Dec 28" */
export function formatShortDate(value: string | null | undefined): string {
  if (!value) return '';
  const p = dateParts(String(value));
  if (!p) return String(value);
  return `${MONTHS[p.m - 1]} ${p.d}`;
}

/** "Dec 28" split for the history row's two-line date chip. */
export function historyDateParts(value: string): { month: string; day: string } {
  const p = dateParts(value);
  if (!p) return { month: String(value || ''), day: '' };
  return { month: MONTHS[p.m - 1], day: String(p.d) };
}

/** Calendar-day arithmetic on YYYY-MM-DD (UTC-safe). */
export function addDays(date: string, delta: number): string {
  const p = dateParts(date);
  if (!p) return date;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + delta));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** "7:00 AM" for the report's generated time, in the workspace's timezone. */
export function formatGeneratedTime(iso: string | null | undefined, timezone?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric', minute: '2-digit', timeZone: timezone || 'UTC',
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(d);
  }
}

/** "06:30" -> "6:30 AM"; already formatted strings pass through. */
export function formatTime12(value: string | null | undefined): string {
  if (!value) return '';
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (!m) return String(value);
  let h = Number(m[1]);
  const min = m[2];
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${min} ${suffix}`;
}

function numFmt(value: number, maxDecimals = 0): string {
  if (!Number.isFinite(value)) return '';
  return value.toLocaleString('en-US', { maximumFractionDigits: maxDecimals, minimumFractionDigits: 0 });
}

function formatNumberForUnit(value: number, unit?: string | null, currency?: string | null): string {
  const u = String(unit || 'number');
  if (u === 'percent') return `${numFmt(value, 1)}%`;
  if (u === 'currency') {
    const symbol = !currency || currency === 'USD' ? '$' : `${currency} `;
    return `${symbol}${value.toFixed(2)}`;
  }
  if (u === 'rating') return value.toFixed(2);
  if (u === 'position') return numFmt(value, 1);
  if (u === 'duration') {
    const total = Math.round(value);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }
  return numFmt(value, 2);
}

export function formatDelta(value: number, unit?: string | null, currency?: string | null): string {
  const abs = Math.abs(value);
  if (unit === 'percent') return `${numFmt(abs, 1)}%`;
  if (unit === 'currency') {
    const symbol = !currency || currency === 'USD' ? '$' : `${currency} `;
    return `${symbol}${abs.toFixed(2)}`;
  }
  if (unit === 'position' || unit === 'rating') return numFmt(abs, 2);
  if (unit === 'duration') return formatNumberForUnit(abs, 'duration');
  return numFmt(abs, 2);
}

export type ComparisonView = {
  available: true;
  className: 'down' | 'up' | 'flat';
  arrow: string;
  deltaText: string;
  label: string;
  priorText: string | null;
  /** Card line: arrow + delta + baseline label. */
  cardLine: string;
  /** Row secondary line: label + prior value, or delta when no prior. */
  rowText: string;
};

export function comparisonView(
  comparison: any,
  opts: { unit?: string | null; currency?: string | null } = {},
): ComparisonView | null {
  if (!comparison || comparison.available !== true) return null;
  if (comparison.delta === null || comparison.delta === undefined) return null;
  const delta = Number(comparison.delta);
  if (!Number.isFinite(delta)) return null;
  // Remediation: an unchanged value is not a change. Repeating "vs previous
  // snapshot: 0 (0%)" on every row buries the numbers that actually moved.
  if (delta === 0) return null;
  const arrow = delta < 0 ? '↓' : '↑';
  const className = delta < 0 ? 'down' : 'up';
  const deltaText = formatDelta(delta, opts.unit, opts.currency);
  const label = String(comparison.label || '');
  const prior = comparison.prior_value;
  const priorText = prior !== null && prior !== undefined && Number.isFinite(Number(prior))
    ? formatNumberForUnit(Number(prior), opts.unit, opts.currency)
    : null;
  return {
    available: true,
    className, arrow, deltaText, label, priorText,
    cardLine: `${arrow} ${deltaText}${label ? ` ${label}` : ''}`.trim(),
    rowText: priorText !== null
      ? `${label || 'prior'}: ${priorText}`
      : `${arrow} ${deltaText}${label ? ` ${label}` : ''}`.trim(),
  };
}

export function pillClass(displayStatus?: string | null): string {
  switch (String(displayStatus || '')) {
    case 'active': return 'pill--tracking';
    case 'partial': return 'pill--partial';
    case 'needs_access': return 'pill--needs-access';
    case 'awaiting_setup': return 'pill--setup';
    case 'failing': return 'pill--failing';
    case 'stale': return 'pill--stale';
    case 'paused': return 'pill--paused';
    case 'retired': return 'pill--retired';
    default: return '';
  }
}

export type MetricView = {
  kind: 'ok' | 'stale' | 'failed' | 'unavailable' | 'needs_access' | 'unknown';
  label: string;
  valueText: string;
  valueClass: string;
  rowClass: string;
  periodText: string | null;
  comparison: ComparisonView | null;
  /** Secondary value line (vs baseline, last good, stale note). */
  sub: string | null;
  /** One-line reason under a failed value. */
  note: string | null;
  noteClass: string;
  /** Concrete next step / next reading line. */
  next: string | null;
};

/**
 * One structured metric row as the report renders it. Each stored state has
 * its own branch: a missing value never becomes 0, a failed reading never
 * becomes stale, and a stale value always carries its date.
 */
export function metricView(row: any, opts: { reportDate?: string } = {}): MetricView {
  const r = row || {};
  const status = String(r.status || 'unknown');
  const label = String(r.label || '');
  const rawPeriod = typeof r.period_label === 'string' ? r.period_label : '';
  // M-10: "as of now" belongs only to the live tracking detail. A report
  // either dates the snapshot or omits the period on an unverified metric.
  const periodSafe = rawPeriod && rawPeriod !== 'as of now' ? rawPeriod : null;

  if (status === 'ok' && r.stale) {
    const asOf = formatShortDate(r.as_of) || (periodSafe ? periodSafe.replace(/^Stale\s*·\s*/i, '') : '');
    const period = periodSafe ? periodSafe.replace(/^Stale\s*·\s*/i, '') : (asOf ? `as of ${asOf}` : null);
    const next = r.next_reading ? `Next reading: ${formatTime12(r.next_reading)}` : null;
    return {
      kind: 'stale', label,
      valueText: String(r.display_value ?? ''),
      valueClass: 'is-stale',
      rowClass: 'row--stale',
      periodText: period,
      comparison: null,
      sub: `Stale${asOf ? ` · as of ${asOf}` : ''}`,
      note: null,
      noteClass: '',
      next,
    };
  }

  if (status === 'failed') {
    const lg = r.last_good;
    return {
      kind: 'failed', label,
      valueText: String(r.display_value || "Couldn't collect"),
      valueClass: 'is-error',
      rowClass: 'row--blocked',
      periodText: periodSafe,
      comparison: null,
      sub: lg ? `last good ${lg.display_value ?? lg.value}${lg.as_of ? ` · ${formatShortDate(lg.as_of)}` : ''}` : null,
      note: r.reason ? String(r.reason) : 'Collection failed',
      noteClass: 'is-error',
      next: null,
    };
  }

  if (status === 'unavailable') {
    return {
      kind: 'unavailable', label,
      valueText: String(r.display_value || 'Not available'),
      valueClass: 'is-missing',
      rowClass: 'row--blocked',
      periodText: periodSafe,
      comparison: null,
      sub: null,
      note: null,
      noteClass: '',
      next: null,
    };
  }

  if (status === 'needs_access') {
    return {
      kind: 'needs_access', label,
      valueText: String(r.display_value || 'Needs access'),
      valueClass: 'is-blocked',
      rowClass: 'row--blocked',
      periodText: periodSafe,
      comparison: null,
      sub: null,
      note: null,
      noteClass: '',
      next: r.next_step ? String(r.next_step) : null,
    };
  }

  if (status !== 'ok') {
    // unknown / no reading yet: never a zero card
    return {
      kind: 'unknown', label,
      valueText: String(r.display_value || 'Not collected yet'),
      valueClass: 'is-missing',
      rowClass: 'row--blocked',
      periodText: periodSafe,
      comparison: null,
      sub: null,
      note: null,
      noteClass: '',
      next: r.next_step ? String(r.next_step) : null,
    };
  }

  // observed (includes a genuine zero)
  const cmp = comparisonView(r.comparison, { unit: r.unit, currency: r.currency });
  return {
    kind: 'ok', label,
    valueText: String(r.display_value ?? (r.value === 0 ? '0' : r.value ?? '')),
    valueClass: '',
    rowClass: '',
    periodText: periodSafe,
    comparison: cmp,
    sub: cmp ? cmp.rowText : null,
    note: null,
    noteClass: '',
    next: null,
  };
}

const HEALTH_COUNT_SENTENCE = /^\s*\d+\s+of\s+\d+\s+metrics?\s+have\s+a\s+current\s+reading\b[\s.:;,-]*/i;

/**
 * A stored summary worth showing: a narrative sentence, never a health count.
 * A leading health-count sentence is dropped even when narrative follows it
 * ("24 of 25 metrics have a current reading. Key events is stale …" shows only
 * the narrative sentence); a summary that is nothing but the count is hidden.
 */
export function reportSummary(report: any): string | null {
  let raw = typeof report?.summary === 'string' ? report.summary.trim() : '';
  while (raw && HEALTH_COUNT_SENTENCE.test(raw)) {
    raw = raw.replace(HEALTH_COUNT_SENTENCE, '').trim();
  }
  return raw || null;
}

const GLANCE_LABEL_WEIGHT: Array<[RegExp, number]> = [
  [/\bsubscribers?\b/i, 5],
  [/\b(users?|visitors?|readers?|followers?|members?|audience)\b/i, 4],
  [/royalt|revenue|earnings|sales|income/i, 3],
  [/\b(impressions?|views?|sessions?|orders?|pages?)\b/i, 2],
];

function glanceCandidateScore(row: any): number {
  const label = String(row?.label || '');
  let score = 0;
  for (const [re, weight] of GLANCE_LABEL_WEIGHT) {
    if (re.test(label)) { score = weight; break; }
  }
  // Day readings named "… today"/"… yesterday" are supporting detail when a
  // cumulative metric exists in the same group.
  if (/\b(today|yesterday)\b/i.test(label)) score -= 1;
  return score;
}

function workingGlanceRow(group: any): any | null {
  const rows = Array.isArray(group?.metrics) ? group.metrics : [];
  const working = rows.filter((r: any) =>
    r && r.status === 'ok' && !r.stale && r.value !== null && r.value !== undefined
    && (r.reading_status === undefined || r.reading_status === 'ok'));
  if (!working.length) return null;
  const ranked = working
    .map((row: any, index: number) => ({ row, index, score: glanceCandidateScore(row) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return ranked[0].row;
}

function glanceCardFromRow(row: any, group: any): any {
  return {
    metric_id: row.metric_id,
    group_id: group.group_id,
    group_title: group.title,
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
    stale: false,
  };
}

function groupGlanceWeight(title: unknown): number {
  const t = String(title || '').toLowerCase();
  if (/blog|traffic/.test(t)) return 5;
  if (/newsletter|subscriber|email/.test(t)) return 4;
  if (/book|royalt/.test(t)) return 3;
  if (/orbit/.test(t)) return 2;
  if (/search/.test(t)) return 1;
  return 0;
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

function singularize(word: string): string {
  if (/ies$/i.test(word) && word.length > 3) return `${word.slice(0, -3)}y`;
  if (/[^s]s$/i.test(word) && !/(ss|us|is)$/i.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * Secondary line for an At a glance card with no visible change (delta 0 or no
 * comparison): the same group's most recent real reading — a day reading first
 * ("New subscribers today" -> "0 new today"), then a trailing window
 * ("Orbit joined" -> "0 joined · last 7 days"), then month/snapshot — with the
 * words the card label already carries removed. Reads only stored sibling rows;
 * never invents a value or a delta.
 */
export function glanceContextLine(card: any, groups: any[]): string | null {
  const list = Array.isArray(groups) ? groups : [];
  const group = list.find((g: any) => g && card?.group_id && g.group_id === card.group_id)
    || list.find((g: any) => g && card?.group_title && g.title === card.group_title);
  if (!group) return null;
  const rows = (Array.isArray(group.metrics) ? group.metrics : [])
    .filter((r: any) => r && r.metric_id !== card?.metric_id
      && r.status === 'ok' && !r.stale && r.value !== null && r.value !== undefined
      && (r.reading_status === undefined || r.reading_status === 'ok'));
  if (!rows.length) return null;
  const rank = (r: any) => {
    if (r.window_kind === 'day') return 0;
    if (r.window_kind === 'trailing_days') return 1;
    if (r.window_kind === 'month_to_date') return 2;
    return 3;
  };
  const pick = rows
    .map((r: any, index: number) => ({ r, index, k: rank(r), d: Number(r.window_days ?? 9999) }))
    .sort((a: any, b: any) => (a.k - b.k) || (a.d - b.d) || (a.index - b.index))[0].r;
  let label = String(pick.label || '').trim();
  if (!label) return null;
  const cardWords = new Set(String(card?.label || '').toLowerCase().split(/\s+/).filter(Boolean));
  const kept = label.split(/\s+/).filter((w: string) => !cardWords.has(w.toLowerCase()));
  if (kept.length) label = kept.join(' ');
  if (String(pick.display_value) === '1') {
    const words = label.split(/\s+/);
    words[words.length - 1] = singularize(words[words.length - 1]);
    label = words.join(' ');
  }
  label = lowerFirst(label);
  const period = String(pick.period_label || '').trim();
  const lowerPeriod = period.toLowerCase();
  const hasOwnPeriod = /(today|yesterday)$/.test(label.toLowerCase());
  let line = `${pick.display_value} ${label}`;
  if (period && period !== 'as of now' && !/^as of /i.test(period)
    && !hasOwnPeriod && !label.toLowerCase().includes(lowerPeriod)) {
    line = `${line} · ${period}`;
  }
  return line;
}

function withGlanceContext(card: any, groups: any[]): any {
  const context = glanceContextLine(card, groups);
  return context ? { ...card, context_line: context } : card;
}

/**
 * At-a-glance cards for rendering. An explicit stored selection wins. Older
 * structured reports (the migrated production shape) carry `glance: []` and
 * `glance: false` on every metric, so fall back to one real working metric per
 * group, capped at four, ranked toward the group's headline number. Never
 * invents a value; a group with no working reading contributes nothing.
 */
export function reportGlance(report: any): any[] {
  const groups = Array.isArray(report?.groups) ? report.groups : [];
  const explicit = Array.isArray(report?.glance) ? report.glance : [];
  if (explicit.length) return explicit.slice(0, 4).map((card: any) => withGlanceContext(card, groups));
  const candidates: Array<{ group: any; row: any; index: number; weight: number }> = [];
  groups.forEach((group: any, index: number) => {
    const row = workingGlanceRow(group);
    if (row) candidates.push({ group, row, index, weight: groupGlanceWeight(group?.title) });
  });
  return candidates
    .sort((a, b) => (b.weight - a.weight) || (a.index - b.index))
    .slice(0, 4)
    .map(({ group, row }) => withGlanceContext(glanceCardFromRow(row, group), groups));
}

/** Group preview with duplicate period words removed (live migrated data). */
export function groupPreviewText(group: any): string | null {
  const raw = typeof group?.preview === 'string' ? group.preview.trim() : '';
  if (!raw) return null;
  const words = raw.split(/\s+/);
  // "0 new subscribers today yesterday" / "241 events yesterday yesterday"
  if (words.length >= 2) {
    const last = words[words.length - 1].toLowerCase();
    const prev = words[words.length - 2].toLowerCase();
    if ((last === 'yesterday' || last === 'today') && (prev === 'yesterday' || prev === 'today')) {
      return words.slice(0, -1).join(' ');
    }
  }
  return raw;
}

export type AttentionSummary = {
  clear: boolean;
  count: number;
  text: string;
  firstTitle: string | null;
};

export function attentionSummary(report: any): AttentionSummary {
  const items = Array.isArray(report?.attention) ? report.attention : [];
  if (!items.length) {
    return { clear: true, count: 0, text: 'Nothing needs your attention today', firstTitle: null };
  }
  const count = items.length;
  const first = items[0];
  const firstTitle = first && first.title ? String(first.title) : null;
  const head = count === 1 ? '1 thing needs your attention' : `${count} things need your attention`;
  return { clear: false, count, text: firstTitle ? `${head} · ${firstTitle}` : head, firstTitle };
}

export type NarrativeItemView = { title: string; detail: string | null; href: string | null };
export type NarrativeSectionView = {
  kind: string;
  title: string;
  items: NarrativeItemView[];
  collapsed: boolean;
};

const SECTION_TITLES: Record<string, string> = {
  project_progress: 'Project progress',
  completed_work: 'Completed work',
  operational_updates: 'Operational updates',
};

/** Only same-origin relative paths or https:// links may be rendered (MR §6.2). */
export function safeHref(href: unknown): string | null {
  if (typeof href !== 'string') return null;
  const value = href.trim();
  if (!value) return null;
  if (/^\/\//.test(value) || /\\/.test(value)) return null;
  if (/^javascript:/i.test(value) || /^data:/i.test(value)) return null;
  if (value.startsWith('/')) return value;
  if (/^https:\/\//i.test(value)) return value;
  return null;
}

function normalizeItem(item: any): NarrativeItemView | null {
  if (!item || typeof item !== 'object') return null;
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!title) return null;
  const detail = typeof item.detail === 'string' && item.detail.trim() ? item.detail.trim() : null;
  return { title, detail, href: safeHref(item.href) };
}

export function narrativeSections(report: any): {
  before: NarrativeSectionView[];
  after: NarrativeSectionView[];
} {
  const raw = Array.isArray(report?.sections) ? report.sections : [];
  const known = new Set(Object.keys(SECTION_TITLES));
  const before: NarrativeSectionView[] = [];
  const after: NarrativeSectionView[] = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const kind = String(s.kind || '');
    if (!known.has(kind)) continue; // unknown section kinds are skipped
    const items = (Array.isArray(s.items) ? s.items : [])
      .map(normalizeItem).filter(Boolean) as NarrativeItemView[];
    if (!items.length) continue; // empty sections are never rendered
    const section: NarrativeSectionView = {
      kind,
      title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : SECTION_TITLES[kind],
      items,
      collapsed: typeof s.collapsed === 'boolean' ? s.collapsed : items.length > 1,
    };
    if (kind === 'operational_updates') after.push(section);
    else before.push(section);
  }
  // Preserve the report's order within the before group (project progress, completed work).
  return { before, after };
}

export type TrendPoint = { value: number | null; label: string | null };

export function trendPoints(row: any): TrendPoint[] {
  const raw = Array.isArray(row?.trend) ? row.trend : [];
  const out: TrendPoint[] = [];
  for (const p of raw) {
    if (p === null || p === undefined) { out.push({ value: null, label: null }); continue; }
    if (typeof p === 'number') { out.push({ value: Number.isFinite(p) ? p : null, label: null }); continue; }
    if (typeof p === 'object') {
      const v = p.value !== null && p.value !== undefined && Number.isFinite(Number(p.value)) ? Number(p.value) : null;
      const label = p.period_end || p.date || p.label || null;
      out.push({ value: v, label });
    }
  }
  return out;
}

export type SparkChart = {
  width: number;
  height: number;
  pad: number;
  segments: Array<Array<{ x: number; y: number }>>;
  dots: Array<{ x: number; y: number }>;
  gapTicks: Array<{ x: number }>;
};

export type TrendView = {
  count: number;
  total: number;
  first: string;
  latest: string;
  daysLabel: string;
  missingLabels: string[];
  /** null when there is no line/dots to draw (0 or 1 reading). */
  chart: SparkChart | null;
  /** true when two readings are drawn as dots only (no line). */
  dotsOnly: boolean;
  /** Short meta values shown under the chart, left to right. */
  meta: Array<{ label: string; align: 'left' | 'center' | 'right' }>;
  hint: string;
};

function fmtTrendValue(v: number): string {
  return Number.isInteger(v) ? v.toLocaleString('en-US') : String(Math.round(v * 100) / 100);
}

export function trendView(row: any, opts: { width?: number; height?: number } = {}): TrendView | null {
  const points = trendPoints(row);
  const nonNull = points.filter((p) => p.value !== null);
  if (!nonNull.length) return null;
  const width = opts.width ?? 300;
  const height = opts.height ?? 46;
  const pad = 6;
  const first = nonNull[0].value as number;
  const latest = nonNull[nonNull.length - 1].value as number;
  const count = nonNull.length;
  const missingLabels = points
    .map((p, i) => (p.value === null && p.label ? p.label : null))
    .filter(Boolean) as string[];
  const daysLabel = `${points.length} ${points.length === 1 ? 'day' : 'days'} of data`;

  const meta: TrendView['meta'] = [];
  meta.push({ label: daysLabel, align: 'left' });
  if (missingLabels.length) meta.push({ label: `missing ${missingLabels.map((l) => formatShortDate(l) || l).join(', ')}`, align: 'center' });
  meta.push({ label: `first ${fmtTrendValue(first)}`, align: missingLabels.length ? 'right' : 'center' });
  meta.push({ label: `latest ${fmtTrendValue(latest)}`, align: 'right' });

  const hint = 'Stored series · one point per stored reading. A missing day is a gap, never interpolated.';

  if (count < 2 || points.length < 2) {
    return {
      count, total: points.length, first: fmtTrendValue(first), latest: fmtTrendValue(latest),
      daysLabel, missingLabels, chart: null, dotsOnly: false, meta, hint,
    };
  }

  const values = nonNull.map((p) => p.value as number);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) { min -= 1; max += 1; }
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const xFor = (i: number) => pad + (points.length === 1 ? 0 : (i * innerW) / (points.length - 1));
  const yFor = (v: number) => pad + innerH - ((v - min) / (max - min)) * innerH;

  const segments: Array<Array<{ x: number; y: number }>> = [];
  const dots: Array<{ x: number; y: number }> = [];
  const gapTicks: Array<{ x: number }> = [];
  let run: Array<{ x: number; y: number }> = [];
  points.forEach((p, i) => {
    if (p.value === null) {
      if (run.length >= 2) segments.push(run);
      else if (run.length === 1) dots.push(run[0]);
      run = [];
      gapTicks.push({ x: Math.round(xFor(i)) });
      return;
    }
    run.push({ x: Math.round(xFor(i) * 10) / 10, y: Math.round(yFor(p.value) * 10) / 10 });
  });
  if (run.length >= 2) segments.push(run);
  else if (run.length === 1) dots.push(run[0]);

  // Two readings is not a trend yet: draw the two points, no line (MR §2).
  if (count === 2) {
    for (const seg of segments) dots.push(...seg);
    segments.length = 0;
  }
  const dotsOnly = segments.length === 0 && dots.length === count;
  return {
    count, total: points.length, first: fmtTrendValue(first), latest: fmtTrendValue(latest),
    daysLabel, missingLabels,
    chart: { width, height, pad, segments, dots, gapTicks },
    dotsOnly, meta, hint,
  };
}

/** Ordered pending cards: pending groups first, then in-flight requests. */
export type PendingView = {
  kind: 'group' | 'request';
  key: string;
  title: string;
  status: 'needs_access' | 'awaiting_setup';
  statusLabel: string;
  message: string | null;
  progress: string | null;
  nextStep: string | null;
  requestId: string | null;
  groupId: string | null;
  href: string;
  openLabel: string;
};

export function pendingViews(report: any): PendingView[] {
  const out: PendingView[] = [];
  for (const p of Array.isArray(report?.pending_groups) ? report.pending_groups : []) {
    if (!p || typeof p !== 'object') continue;
    const status = p.display_status === 'needs_access' ? 'needs_access' : 'awaiting_setup';
    out.push({
      kind: 'group',
      key: `grp:${p.group_id || p.title}`,
      title: String(p.title || 'Tracked group'),
      status,
      statusLabel: String(p.status_label || (status === 'needs_access' ? 'Needs access' : 'Setting up')),
      message: status === 'needs_access'
        ? (p.ask ? String(p.ask) : (p.observation?.needs?.[0] ? String(p.observation.needs[0]) : null))
        : null,
      progress: status === 'awaiting_setup' ? String(p.progress || 'Waiting for first reading') : null,
      nextStep: p.next_step ? String(p.next_step) : null,
      requestId: p.request_id ? String(p.request_id) : null,
      groupId: p.group_id ? String(p.group_id) : null,
      href: p.group_id ? `/tracking/${encodeURIComponent(String(p.group_id))}` : '/tracking',
      openLabel: p.title ? `Open ${p.title}` : 'Open tracking',
    });
  }
  for (const r of Array.isArray(report?.pending_requests) ? report.pending_requests : []) {
    if (!r || typeof r !== 'object') continue;
    out.push({
      kind: 'request',
      key: `req:${r.request_id || r.prompt}`,
      title: r.prompt ? `Setting up: ${String(r.prompt)}` : 'Setting up',
      status: 'awaiting_setup',
      statusLabel: 'Setting up',
      message: r.ask ? String(r.ask) : null,
      progress: String(r.progress || 'Waiting for your agent'),
      nextStep: r.next_step ? String(r.next_step) : null,
      requestId: r.request_id ? String(r.request_id) : null,
      groupId: null,
      href: '/tracking',
      openLabel: 'See setup progress',
    });
  }
  return out;
}

/** "2 items" / "1 item" for a narrative section count. */
export function itemCountLabel(n: number): string {
  return `${n} ${n === 1 ? 'item' : 'items'}`;
}

/** Footer: "Daily report · 2 tracked groups". */
export function footerText(report: any): string {
  const n = Number(report?.footer?.tracked_groups);
  const count = Number.isFinite(n) ? n : (Array.isArray(report?.groups) ? report.groups.length : 0)
    + (Array.isArray(report?.pending_groups) ? report.pending_groups.length : 0);
  return `Daily report · ${count} tracked ${count === 1 ? 'group' : 'groups'}`;
}
