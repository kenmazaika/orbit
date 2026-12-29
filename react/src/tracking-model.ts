// Pure view-model for the Tracking surfaces (`/tracking`, `/tracking/new`,
// `/tracking/:groupId`). Baijie B01 IA §2–§5, ON §4–§6.
//
// Nothing here derives a display status: `display_status`, `status_label`,
// `attention` and each metric's `status` arrive from the server (IA §4.3 is
// computed once in `worker/objects/metrics.ts`). This module only turns those
// stored/derived fields into the words and rows a user reads, so it can be
// unit-tested without a DOM.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Dec 27" from a YYYY-MM-DD string (same rule as report-model). */
function formatShortDate(value: string | null | undefined): string {
  if (!value) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!m) return String(value);
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}`;
}

/** Display-status pill class (same eight states as the Daily Report). */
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

// ───────────────────────────────────────────────────────── value formatting ──

const DEFAULT_PRECISION: Record<string, number> = {
  count: 0, currency: 2, percent: 1, rating: 2, duration: 0, position: 1, number: 0,
};

/** Mirrors `formatMetricValue` in `worker/objects/reports.ts` (MR §1). */
export function formatMetricNumber(value: unknown, metric: {
  unit?: string | null; currency?: string | null; precision?: number | null;
}): string {
  const unit = String(metric.unit || 'number');
  const precision = Number.isFinite(metric.precision as number)
    ? Number(metric.precision) : (DEFAULT_PRECISION[unit] ?? 0);
  if (value === null || value === undefined || value === '') return '';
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

/** "6:02 AM" for an ISO timestamp in the workspace timezone (UTC fallback). */
export function formatClock(iso: string | null | undefined, timezone?: string | null): string {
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

/** "Dec 27, 2026" for an ISO date/date-time. */
export function formatDayDate(value: string | null | undefined): string {
  if (!value) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!m) return String(value);
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

/** "Dec 27" for an ISO date/date-time. */
export function formatDayShort(value: string | null | undefined): string {
  if (!value) return '';
  return formatShortDate(String(value).slice(0, 10));
}

/** Today's local date in the browser's timezone, e.g. "Mon, Dec 28". */
export function todayLine(now = new Date()): string {
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][now.getDay()];
  return `${wd}, ${MONTHS[now.getMonth()]} ${now.getDate()}`;
}

/** "just now" / "20 s ago" / "3 min ago" / "2 h ago" (never negative). */
export function formatElapsed(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const secs = Math.max(0, Math.round((nowMs - t) / 1000));
  if (secs < 5) return 'just now';
  if (secs < 60) return `${secs} s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

// ───────────────────────────────────────────────────────────── period words ──

/** Period label for a metric row. `live` allows "as of now" (group detail only). */
export function periodLabel(metric: any, opts: { live?: boolean } = {}): string {
  const wk = String(metric?.window_kind || 'snapshot');
  const latest = metric?.latest;
  const okCollected = latest && latest.status === 'ok' ? latest.collected_at : null;
  if (wk === 'snapshot') {
    if (opts.live) return 'as of now';
    return okCollected ? `as of ${formatDayShort(okCollected)}` : '';
  }
  if (wk === 'day') return 'yesterday';
  if (wk === 'trailing_days') {
    const days = Number(metric?.window_days || 0);
    return days === 7 ? 'last 7 days' : `${days} days`;
  }
  if (wk === 'month_to_date') return 'this month';
  return wk;
}

/** The next reading time: the group's collection_time or "7:00 AM" default. */
export function nextReadingLabel(group: any): string {
  return group?.collection_time ? (formatClockToday(group.collection_time) || String(group.collection_time)) : '';
}

/** "06:30" -> "6:30 AM". */
export function formatClockToday(hhmm: string | null | undefined): string {
  if (!hhmm) return '';
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim());
  if (!m) return String(hhmm);
  let h = Number(m[1]);
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${m[2]} ${suffix}`;
}

// ───────────────────────────────────────────────────────────── metric rows ──

export type MetricRowState = 'working' | 'stale' | 'needs_access' | 'failed' | 'unavailable' | 'unknown' | 'paused' | 'retired';

export type MetricRowView = {
  id: string;
  label: string;
  state: MetricRowState;
  /** True when the value is a real reading the user can trust as current. */
  working: boolean;
  /** The value or the status word shown on the right. */
  valueText: string;
  valueClass: '' | 'is-missing' | 'is-blocked' | 'is-error' | 'is-stale';
  /** Short status word for the blocked list, e.g. "Needs your X sign-in". */
  statusWord: string;
  /** Meta line parts (period, source, collected). */
  meta: string[];
  /** Concrete next step for a blocked metric, verbatim from the agent when present. */
  nextStep: string | null;
  includeInReport: boolean;
};

/** Words for one metric, derived only from the server's per-metric view. */
export function metricRowView(metric: any, group: any, opts: { live?: boolean } = {}): MetricRowView {
  const status = String(metric?.status || 'unknown');
  const latest = metric?.latest || null;
  const source = metric?.source ? `Source ${metric.source}` : null;
  const collectedIso = latest?.collected_at || metric?.collected_at || null;
  const tz = group?.timezone || null;
  const askShort = metric?.ask_short ? String(metric.ask_short) : null;
  const period = periodLabel(metric, opts);
  const includeInReport = metric?.include_in_report !== false;

  const base = {
    id: String(metric?.id || ''),
    label: String(metric?.label || ''),
    includeInReport,
  };

  if (status === 'working') {
    const value = metric?.value !== null && metric?.value !== undefined
      ? formatMetricNumber(metric.value, metric)
      : formatMetricNumber(latest?.value, metric);
    return {
      ...base,
      state: 'working',
      working: true,
      valueText: value,
      valueClass: '',
      statusWord: '',
      meta: [
        period || null,
        source,
        collectedIso ? `last collected ${formatClock(collectedIso, tz)}` : null,
      ].filter(Boolean) as string[],
      nextStep: null,
    };
  }

  if (status === 'stale') {
    const value = formatMetricNumber(latest?.value ?? metric?.value, metric);
    const asOf = formatDayShort(collectedIso);
    return {
      ...base,
      state: 'stale',
      working: false,
      valueText: value,
      valueClass: 'is-stale',
      statusWord: `Stale · as of ${asOf}`.trim(),
      meta: [
        `Stale · as of ${asOf}`.trim(),
        period,
        source,
        collectedIso ? `last collected ${formatDayShort(collectedIso)}` : null,
      ].filter(Boolean) as string[],
      nextStep: nextReadingLabel(group) ? `Next reading: ${nextReadingLabel(group)}` : null,
    };
  }

  if (status === 'needs_access') {
    const word = askShort ? `Needs your ${askShort}` : 'Needs access';
    const nextStep = metric?.ask || metric?.next_step_resolved || null;
    return {
      ...base,
      state: 'needs_access',
      working: false,
      valueText: word,
      valueClass: 'is-blocked',
      statusWord: word,
      meta: [period, source, 'no reading yet'].filter(Boolean) as string[],
      nextStep: nextStep ? String(nextStep) : null,
    };
  }

  if (status === 'failed') {
    const error = latest?.provenance?.error ? String(latest.provenance.error) : null;
    return {
      ...base,
      state: 'failed',
      working: false,
      valueText: "Couldn't collect",
      valueClass: 'is-error',
      statusWord: "Couldn't collect",
      meta: [period, source, error || 'no reading'].filter(Boolean) as string[],
      nextStep: error ? `Reason: ${error}` : (metric?.next_step_resolved || null),
    };
  }

  if (status === 'unavailable') {
    const word = `Not available from ${metric?.source || 'the source'}`;
    return {
      ...base,
      state: 'unavailable',
      working: false,
      valueText: word,
      valueClass: 'is-missing',
      statusWord: word,
      meta: [period, source].filter(Boolean) as string[],
      nextStep: metric?.next_step_resolved || null,
    };
  }

  if (status === 'paused' || status === 'retired') {
    return {
      ...base,
      state: status,
      working: false,
      valueText: status === 'paused' ? 'Paused' : 'Retired',
      valueClass: 'is-missing',
      statusWord: status === 'paused' ? 'Paused' : 'Retired',
      meta: [period, source].filter(Boolean) as string[],
      nextStep: null,
    };
  }

  // unknown / no reading yet — never a zero
  const word = latest ? 'Not collected yet' : 'Waiting for first reading';
  return {
    ...base,
    state: 'unknown',
    working: false,
    valueText: word,
    valueClass: 'is-missing',
    statusWord: word,
    meta: [period, source, 'no reading yet'].filter(Boolean) as string[],
    nextStep: metric?.next_step_resolved || null,
  };
}

export function activeMetricViews(group: any): any[] {
  const list = Array.isArray(group?.metrics) ? group.metrics : [];
  return list.filter((m: any) => (m?.lifecycle_intent || 'active') === 'active');
}

/** Blocked active metrics of a group, in group order, with their own words. */
export function blockedMetrics(group: any): Array<{ label: string; word: string }> {
  return activeMetricViews(group)
    .map((m: any) => metricRowView(m, group))
    .filter((v: MetricRowView) => !v.working)
    .map((v: MetricRowView) => ({ label: v.label, word: v.statusWord || v.valueText }));
}

// ────────────────────────────────────────────────────────────── group rows ──

export type GroupRowView = {
  id: string;
  title: string;
  href: string;
  displayStatus: string;
  statusLabel: string;
  pillClass: string;
  /** One-line preview of what the group is showing right now. */
  preview: string;
  /** Server attention line, present only when some metrics are blocked. */
  attentionLine: string | null;
  /** Blocked metrics with their own status words (partial / needs access). */
  blocked: Array<{ label: string; word: string }>;
  requestId: string | null;
  cadence: string;
};

function pickWorking(group: any, rows: MetricRowView[]): { metric: any; view: MetricRowView } | null {
  const metrics = activeMetricViews(group);
  const working = metrics.filter((m: any) => metricRowView(m, group).working);
  if (!working.length) return null;
  const pick = working.find((m: any) => m.window_kind === 'day')
    || working.find((m: any) => m.window_kind === 'snapshot')
    || working[0];
  return { metric: pick, view: metricRowView(pick, group) };
}

/** One row on `/tracking` for a tracked group. */
export function groupRowView(group: any): GroupRowView {
  const status = String(group?.display_status || '');
  const label = String(group?.status_label || '');
  const total = Number(group?.total_metrics || activeMetricViews(group).length || 0);

  let preview = '';
  if (status === 'failing') {
    const failed = activeMetricViews(group).find((m: any) => String(m.status) === 'failed');
    preview = failed ? `${failed.label} couldn't be collected` : "Couldn't collect a reading";
  } else if (status === 'stale') {
    const stale = activeMetricViews(group).find((m: any) => String(m.status) === 'stale');
    if (stale) {
      const v = metricRowView(stale, group);
      preview = `${v.label} ${v.valueText} · ${v.statusWord}${nextReadingLabel(group) ? ` · next reading ${nextReadingLabel(group)}` : ''}`;
    } else {
      preview = 'The last reading is out of date';
    }
  } else if (status === 'needs_access') {
    preview = `0 of ${total} metrics readable`;
  } else if (status === 'awaiting_setup') {
    preview = group?.observation?.note || 'Waiting for the first reading';
  } else if (status === 'paused') {
    // Paused keeps history: show the last real reading even if it is old now.
    const last = activeMetricViews(group).find((m: any) => m?.latest?.status === 'ok' && m.latest.value !== null);
    if (last) {
      const asOf = periodLabel(last, { live: false });
      preview = `${last.label} ${formatMetricNumber(last.latest.value, last)}${asOf ? ` · ${asOf}` : ''}`;
    } else {
      preview = 'Paused';
    }
  } else if (status === 'retired') {
    preview = 'History kept · restore available for 30 days';
  } else {
    const w = pickWorking(group, []);
    if (w) {
      const period = periodLabel(w.metric);
      preview = period ? `${w.view.label} ${w.view.valueText} · ${period}` : `${w.view.label} ${w.view.valueText}`;
    } else {
      preview = 'Waiting for the first reading';
    }
  }

  const partialOrAccess = status === 'partial' || status === 'needs_access';
  return {
    id: String(group?.id || ''),
    title: String(group?.title || 'Tracked group'),
    href: `/tracking/${encodeURIComponent(String(group?.id || ''))}`,
    displayStatus: status,
    statusLabel: label,
    pillClass: pillClass(status),
    preview,
    attentionLine: status === 'partial' && group?.attention?.line ? String(group.attention.line) : null,
    blocked: partialOrAccess ? blockedMetrics(group) : [],
    requestId: group?.request_id ? String(group.request_id) : null,
    cadence: String(group?.collection_cadence || 'daily'),
  };
}

// ──────────────────────────────────────────────────────── pending / requests ──

export type PendingRowView = {
  kind: 'group' | 'request';
  key: string;
  title: string;
  href: string;
  status: string;
  statusLabel: string;
  pillClass: string;
  preview: string;
  ask: string | null;
  /** "Continue setup" for an interrupted setup group; null for a live request. */
  actionLabel: string | null;
  elapsed: string;
  createdAt: string | null;
};

const IN_FLIGHT_REQUEST_STATUSES = ['open', 'working', 'needs_input', 'failed'];

/** The user's words turned into a short subject: "track my Twitter audience" -> "Twitter audience". */
export function promptSubject(prompt: string): string {
  let s = String(prompt || '').trim().replace(/[.!?]+$/, '');
  s = s.replace(/^(?:i\s+(?:want|would like)\s+to\s+|please\s+|can\s+you\s+)?(?:start\s+|keep\s+)?(?:tracking|track|monitor|follow|watch|add|set\s+up\s+tracking\s+for)\s+/i, '');
  s = s.replace(/^(?:how\s+(?:is|are)\s+|how\s+)?/i, '');
  s = s.replace(/^(?:my|our|your|the|a|an)\s+/i, '');
  s = s.trim();
  if (!s) return 'your tracking';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "Setting up X audience" — the group title when there is one, else the prompt's subject. */
export function setupHeadingTitle(request: any, groupTitle?: string | null): string {
  const subject = groupTitle ? String(groupTitle) : promptSubject(String(request?.prompt || ''));
  return `Setting up ${subject}`;
}

/** Action label by intent (IA §4.4, M-9): only these three, never "Retry". */
export function requestActionLabel(request: any, opts: { interrupted?: boolean } = {}): string | null {
  const status = String(request?.status || '');
  if (status === 'failed') return 'Try again';
  if (status === 'needs_input') return 'Check again';
  if (status === 'open' || status === 'working') return opts.interrupted ? 'Continue setup' : 'Check again';
  return null;
}

/**
 * Pending / setting-up rows for `/tracking`: awaiting-setup groups and in-flight
 * setup requests that have no group yet. A group beats its own request.
 */
export function pendingRows(requests: any[], groups: any[], nowMs = Date.now()): PendingRowView[] {
  const out: Array<PendingRowView & { createdAt: string | null }> = [];
  const waitingGroups = groups.filter((g: any) => g?.display_status === 'awaiting_setup');
  const allGroupIds = new Set(groups.map((g: any) => String(g.id)));

  for (const g of waitingGroups) {
    const interrupted = Boolean(g?.request_id);
    const obsNote = g?.observation?.note ? String(g.observation.note) : null;
    const preview = interrupted
      ? 'Setup was interrupted · Continue setup'
      : (obsNote || 'Waiting for the first reading');
    out.push({
      kind: 'group',
      key: `grp:${g.id}`,
      title: String(g.title || 'Tracked group'),
      href: `/tracking/${encodeURIComponent(String(g.id))}`,
      status: 'awaiting_setup',
      statusLabel: String(g.status_label || 'Setting up'),
      pillClass: pillClass('awaiting_setup'),
      preview,
      ask: Array.isArray(g?.observation?.needs) && g.observation.needs[0] ? String(g.observation.needs[0]) : null,
      actionLabel: interrupted ? 'Continue setup' : null,
      elapsed: formatElapsed(g?.updated_at || g?.created_at, nowMs),
      createdAt: g?.created_at || null,
    });
  }

  for (const r of requests) {
    const status = String(r?.status || '');
    if (!IN_FLIGHT_REQUEST_STATUSES.includes(status)) continue;
    if (r?.group_id && allGroupIds.has(String(r.group_id))) continue; // shown as its group
    const title = promptSubject(String(r?.prompt || ''));
    let preview = 'Waiting for your agent to pick this up';
    if (status === 'working') preview = "Your agent is looking at what's measurable";
    else if (status === 'needs_input') preview = 'Your agent needs something from you';
    else if (status === 'failed') preview = `Setup didn't finish${r?.error ? `: ${String(r.error)}` : ''}`;
    out.push({
      kind: 'request',
      key: `req:${r.id}`,
      title,
      href: `/tracking/new?request=${encodeURIComponent(String(r.id))}`,
      status,
      statusLabel: status === 'failed' ? 'Didn\'t finish' : 'Setting up',
      pillClass: pillClass(status === 'failed' ? 'failing' : 'awaiting_setup'),
      preview,
      ask: r?.ask ? String(r.ask) : null,
      actionLabel: null,
      elapsed: formatElapsed(r?.created_at, nowMs),
      createdAt: r?.created_at || null,
    });
  }

  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    || (a.kind === b.kind ? 0 : a.kind === 'request' ? -1 : 1));
}

// ──────────────────────────────────────────────── existing-group prompt (M-6) ──

const STOPWORDS = new Set([
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'want', 'wanna', 'to', 'how', 'is', 'are', 'am',
  'the', 'a', 'an', 'of', 'for', 'on', 'in', 'and', 'or', 'it', 'its', 's', 'do', 'doing',
  'track', 'tracking', 'monitor', 'watch', 'follow', 'keep', 'eye', 'please', 'start', 'add',
  'something', 'stats', 'stat', 'numbers', 'number', 'data', 'metrics', 'metric',
]);

// "twitter" and "x" name the same place for the one fixture everyone types.
const TOKEN_ALIASES: Record<string, string> = {
  twitter: 'x', tweet: 'x', tweets: 'x', x: 'x',
};

export function promptTokens(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOPWORDS.has(w))
    .map((w) => TOKEN_ALIASES[w] || w);
}

function normalizeText(text: string): string {
  return String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Local match of the typed sentence against existing tracked groups (M-6 guard
 * 2). Returns the group to offer ("You already track X audience — add to it
 * instead?"), or null. Read-only and deliberately conservative: an equality or
 * containment match, or every meaningful word of the group title appearing in
 * the sentence.
 */
export function matchExistingGroup(prompt: string, groups: any[]): any | null {
  const raw = normalizeText(prompt);
  if (!raw) return null;
  const tokens = promptTokens(prompt);
  if (!tokens.length && !raw) return null;
  let best: { group: any; score: number } | null = null;
  for (const g of Array.isArray(groups) ? groups : []) {
    if (!g || g.display_status === 'retired') continue;
    const titleNorm = normalizeText(String(g.title || ''));
    const slugNorm = normalizeText(String(g.slug || '').replace(/-/g, ' '));
    let score = 0;
    if (titleNorm && raw === titleNorm) score = 100;
    else if (slugNorm && raw === slugNorm) score = 95;
    else if (titleNorm.length >= 3 && raw.includes(titleNorm)) score = 90;
    else {
      const titleTokens = promptTokens(String(g.title || ''));
      if (titleTokens.length && titleTokens.length <= 6 && titleTokens.every((t) => tokens.includes(t))) {
        score = 70 + titleTokens.length;
      }
    }
    if (score > 0 && (!best || score > best.score)) best = { group: g, score };
  }
  return best ? best.group : null;
}

// ───────────────────────────────────────────── group detail banner / actions ──

export type GroupBanner = {
  kind: 'needs_access' | 'partial' | 'setup' | 'failing' | 'stale' | 'paused' | 'retired' | 'active' | 'idle';
  /** Short bold lead phrase. */
  lead: string;
  /** The agent's ask or the supporting sentence. */
  text: string;
  /** IA §4.4 action label when the group has a request to re-run. */
  actionLabel: 'Check again' | 'Continue setup' | 'Try again' | null;
  /** "Stop tracking this" is offered when an ask cannot be satisfied (ON §4.3). */
  offerStop: boolean;
  /** Stale groups get no button — only the next reading time (IA §4.4). */
  nextReading: string | null;
};

/**
 * What the group detail banner says, from the server's derived status plus the
 * linked setup request (if any). The action label follows IA §4.4 / M-9.
 */
export function groupBanner(group: any, request: any | null): GroupBanner {
  const status = String(group?.display_status || '');
  const needs = Array.isArray(group?.observation?.needs) ? group.observation.needs.map(String) : [];
  const ask = needs[0] || null;
  const reasons = Array.isArray(group?.attention?.reasons) ? group.attention.reasons : [];
  const signIn = reasons.find((r: any) => r?.kind === 'needs_access');
  const reqStatus = String(request?.status || '');
  const hasRequest = Boolean(group?.request_id);

  if (status === 'retired') {
    return {
      kind: 'retired', lead: 'Retired.',
      text: 'History is kept. You can restore it within 30 days.',
      actionLabel: null, offerStop: false, nextReading: null,
    };
  }
  if (status === 'paused') {
    return {
      kind: 'paused', lead: 'Paused.',
      text: "It's out of your report and your agent has stopped reading it. History is kept.",
      actionLabel: null, offerStop: false, nextReading: null,
    };
  }
  if (status === 'needs_access') {
    const lead = signIn && signIn.short
      ? `${group.total_metrics || activeMetricViews(group).length} metrics need your ${signIn.short}.`
      : 'Nothing can be collected yet.';
    const text = ask
      ? `${ask} Then reply to your agent, or press Check again.`
      : 'Reply to your agent, or press Check again.';
    return {
      kind: 'needs_access', lead, text,
      actionLabel: hasRequest ? (reqStatus === 'failed' ? 'Try again' : 'Check again') : null,
      offerStop: true, nextReading: null,
    };
  }
  if (status === 'partial') {
    const lead = signIn && signIn.short
      ? `${signIn.count} ${signIn.count === 1 ? 'metric needs' : 'metrics need'} your ${signIn.short}.`
      : 'Some metrics need attention.';
    const text = ask
      ? `${ask} Then reply to your agent, or press Check again.`
      : 'Reply to your agent, or press Check again.';
    return {
      kind: 'partial', lead, text,
      actionLabel: hasRequest && signIn ? (reqStatus === 'failed' ? 'Try again' : 'Check again') : null,
      offerStop: false, nextReading: null,
    };
  }
  if (status === 'awaiting_setup') {
    const interrupted = hasRequest || reqStatus === 'failed';
    return {
      kind: 'setup',
      lead: interrupted ? 'Setup was interrupted.' : 'Waiting for a first reading.',
      text: interrupted
        ? 'Continue setup re-runs the same instruction with this group in existing groups, so your agent updates it instead of creating a second one.'
        : "Nothing is shown as Tracking until your agent has read a real number and told Orbit it succeeded.",
      actionLabel: hasRequest ? 'Continue setup' : null,
      offerStop: false, nextReading: null,
    };
  }
  if (status === 'failing') {
    const failed = activeMetricViews(group).find((m: any) => String(m.status) === 'failed');
    const reason = failed?.latest?.provenance?.error ? String(failed.latest.provenance.error) : null;
    return {
      kind: 'failing',
      lead: "Setup didn't finish.",
      text: reason ? `${reason} Nothing was lost. Try again re-runs the same request and keeps the same group.` : 'Nothing was lost. Try again re-runs the same request and keeps the same group.',
      actionLabel: hasRequest ? 'Try again' : null,
      offerStop: true, nextReading: null,
    };
  }
  if (status === 'stale') {
    const next = nextReadingLabel(group);
    const anyReading = activeMetricViews(group).find((m: any) => m?.latest?.status === 'ok');
    const last = anyReading?.latest?.collected_at ? formatDayDate(anyReading.latest.collected_at) : null;
    return {
      kind: 'stale',
      lead: last ? `Last collected ${last}.` : 'The last reading is out of date.',
      text: next
        ? `Today's reading hasn't arrived. Values shown are from the last reading. Next reading: ${next}.`
        : "Today's reading hasn't arrived. Values shown are from the last reading.",
      actionLabel: null, offerStop: false, nextReading: next || null,
    };
  }
  if (status === 'active') {
    const next = nextReadingLabel(group);
    const anyReading = activeMetricViews(group).find((m: any) => m?.latest?.status === 'ok');
    const collected = anyReading?.latest?.collected_at
      ? `${formatDayShort(anyReading.latest.collected_at)}, ${formatClock(anyReading.latest.collected_at, group?.timezone)}`
      : null;
    return {
      kind: 'active',
      lead: next ? `Next reading ${next}.` : 'All metrics are up to date.',
      text: collected ? `Last collected ${collected}.` : '',
      actionLabel: null, offerStop: false, nextReading: next || null,
    };
  }
  return { kind: 'idle', lead: '', text: '', actionLabel: null, offerStop: false, nextReading: null };
}
