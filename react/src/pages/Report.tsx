import React from 'react';
import { Link, useParams } from 'react-router-dom';
import { Markdown } from '../lib';
import { ReportPage } from './Content';
import {
  addDays, attentionSummary, footerText, formatGeneratedTime, formatLongDate, formatNavDate,
  formatShortDate, historyDateParts, isReportDate, itemCountLabel, metricView, narrativeSections,
  pendingViews, pillClass, safeHref, trendView, type NarrativeSectionView, type PendingView,
  type TrendView,
} from '../report-model';
import '../report.css';

// ───────────────────────────────────────────────────────────── helpers ──

async function getJson(path: string): Promise<{ ok: boolean; status: number; body: any }> {
  try {
    const res = await fetch(path, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
    let body: any = null;
    try { body = await res.json(); } catch { body = null; }
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

function todayLocalDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function Chevron({ down = false }: { down?: boolean }) {
  return <svg className="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    {down ? <path d="m6 9 6 6 6-6" /> : <path d="m9 6 6 6-6 6" />}
  </svg>;
}

function WarnIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d="M12 4.5 21 19.5H3z" /><path d="M12 10v4.2" /><circle cx="12" cy="16.9" r=".7" fill="currentColor" stroke="none" />
  </svg>;
}

function CheckIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <circle cx="12" cy="12" r="9" /><path d="m8.2 12.4 2.6 2.6 5-5.4" />
  </svg>;
}

// ─────────────────────────────────────────────────────── report pieces ──

function DateNav({ date, prevDate, nextDate, latestDate }: {
  date: string; prevDate: string; nextDate: string | null; latestDate?: string | null;
}) {
  const nextAllowed = nextDate && (!latestDate || nextDate <= latestDate);
  return (
    <nav className="date-nav" aria-label="Report date">
      <Link to={`/report/${prevDate}`} aria-label={`Previous day, ${formatNavDate(prevDate)}`}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg>
        Previous
      </Link>
      <span className="current">{formatNavDate(date)}</span>
      {nextAllowed
        ? <Link to={`/report/${nextDate}`} aria-label={`Next day, ${formatNavDate(nextDate!)}`}>
            Next<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
          </Link>
        : <span className="is-next" aria-disabled="true">Next<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true" width="14" height="14"><path d="m9 6 6 6-6 6" /></svg></span>}
    </nav>
  );
}

function TrendBlock({ label, tv }: { label: string; tv: TrendView }) {
  const chart = tv.chart;
  return (
    <div className="spark-wrap" aria-label={`${label} series, ${tv.daysLabel}`}>
      {chart ? (
        <svg
          className="spark" viewBox={`0 0 ${chart.width} ${chart.height}`} preserveAspectRatio="none" role="img"
          aria-label={`${label} stored series, ${tv.daysLabel}, latest ${tv.latest}${tv.missingLabels.length ? ', has missing days' : ''}`}
        >
          {chart.segments.map((seg, i) => (
            <path key={`seg-${i}`} className="line" d={seg.map((p, j) => `${j === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ')} />
          ))}
          {chart.dots.map((p, i) => <circle key={`dot-${i}`} className="spark-dot" cx={p.x} cy={p.y} r="3" />)}
          {chart.gapTicks.map((g, i) => <path key={`gap-${i}`} className="gap-tick" d={`M${g.x},${chart.pad + 24} ${g.x},${chart.height - 4}`} />)}
        </svg>
      ) : null}
      <div className="spark-meta">
        {tv.meta.map((m, i) => <span key={i}>{m.label}</span>)}
      </div>
      {tv.count === 1 ? <p className="spark-none">1 day of data — the value is shown on its own, with no chart.</p> : null}
      <p className="hint">{tv.hint}</p>
    </div>
  );
}

function MetricCard({ card }: { card: any }) {
  const v = metricView(card);
  const periodLabel = typeof card.period_label === 'string' && card.period_label !== 'as of now' ? card.period_label : null;
  const cardClass = v.kind === 'failed' ? ' metric is-failed' : v.kind === 'unavailable' || v.kind === 'unknown' || v.kind === 'needs_access' ? ' metric is-missing' : ' metric';
  return (
    <div className={cardClass.trim()} data-state={v.kind}>
      <div className="metric-name">
        <span className="metric-label">{v.label}</span>
        {periodLabel && v.kind === 'ok' && v.comparison ? <span className="metric-period">{periodLabel}</span> : null}
      </div>
      <div className={`metric-value ${v.valueClass}`.trim()}>{v.valueText}</div>
      {v.note ? <div className={`metric-note ${v.noteClass}`.trim()}>{v.note}</div> : null}
      {v.kind === 'ok' ? (
        v.comparison ? (
          <div className="metric-delta">
            <span className={v.comparison.className}>{v.comparison.arrow} {v.comparison.deltaText}</span>
            {' '}{v.comparison.label}
          </div>
        ) : (
          <div className="metric-delta"><span className="flat">{periodLabel || ''}</span></div>
        )
      ) : null}
      {v.kind === 'stale' ? (
        <div className="metric-delta">
          <span className="pill pill--stale">Stale</span>{v.periodText ? ` ${v.periodText}` : ''}
          {v.next ? ` · ${v.next}` : ''}
        </div>
      ) : null}
      {v.kind === 'failed' && v.sub ? <div className="metric-delta">{v.sub}</div> : null}
    </div>
  );
}

function MetricRow({ row, reportDate }: { row: any; reportDate: string }) {
  const v = metricView(row, { reportDate });
  const tv = trendView(row);
  return (
    <>
      <div className={`row ${v.rowClass}`.trim()} data-state={v.kind}>
        <span className="row-label">
          {v.label}
          {v.periodText ? <span className="period"> · {v.periodText}</span> : null}
        </span>
        <span className={`row-value ${v.valueClass}`.trim()}>
          {v.valueText}
          {v.sub ? <span className="row-sub">{v.sub}</span> : null}
        </span>
        {v.note ? <p className={`row-note ${v.noteClass}`.trim()}>{v.note}</p> : null}
        {v.next ? <p className="row-next">{v.next}</p> : null}
      </div>
      {tv ? <TrendBlock label={v.label} tv={tv} /> : null}
    </>
  );
}

function GroupDisclosure({ group, reportDate }: { group: any; reportDate: string }) {
  const metrics = Array.isArray(group.metrics) ? group.metrics : [];
  return (
    <details className="group">
      <summary>
        <span className="group-head">
          <span className="group-title">{group.title}</span>
          <span className="group-statusline">
            {group.status_label ? <span className={`pill ${pillClass(group.display_status)}`.trim()}>{group.status_label}</span> : null}
            {group.needs_attention ? <span className="group-attention">{group.needs_attention}</span> : null}
          </span>
        </span>
        {group.preview ? <span className="group-preview" title={group.preview}>{group.preview}</span> : null}
        <Chevron down />
      </summary>
      <div className="group-body">
        {metrics.map((row: any, i: number) => (
          <MetricRow key={row.metric_id || `${group.group_id}-${i}`} row={row} reportDate={reportDate} />
        ))}
      </div>
    </details>
  );
}

function PendingCard({ card, onRefresh }: { card: PendingView; onRefresh: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState('');
  const runAction = async () => {
    if (busy) return;
    setBusy(true); setErr('');
    try {
      if (card.requestId) {
        const res = await fetch(`/api/v1/metrics/requests/${encodeURIComponent(card.requestId)}/retry`, {
          method: 'POST', headers: { accept: 'application/json' }, credentials: 'same-origin',
        });
        if (!res.ok) throw new Error('retry failed');
      }
      onRefresh();
    } catch {
      setErr('That did not go through. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };
  const glyph = (card.title || '?').trim().charAt(0).toUpperCase() || '?';
  return (
    <div className="pending" data-pending={card.status}>
      <div className="pending-head">
        <span className="pending-glyph" aria-hidden="true">{glyph}</span>
        <div className="pending-main">
          <div className="pending-title">
            {card.title}
            <span className={`pill ${card.status === 'needs_access' ? 'pill--needs-access' : 'pill--setup'}`}>{card.statusLabel}</span>
          </div>
          {card.message ? <p className="pending-ask">{card.message}</p> : null}
          {card.progress ? (
            <div className="progress-line">
              <span className="spinner" aria-hidden="true" />
              <span>{card.progress}</span>
            </div>
          ) : null}
          <div className="pending-actions">
            {card.nextStep && card.requestId ? (
              <button className="btn btn--primary btn--small" type="button" onClick={runAction} disabled={busy}>
                {busy ? 'Checking…' : card.nextStep}
              </button>
            ) : null}
            <Link className="pending-link" to={card.href}>
              {card.openLabel}
              <Chevron />
            </Link>
          </div>
          {err ? <p className="pending-error" role="alert">{err}</p> : null}
        </div>
      </div>
    </div>
  );
}

function NarrativeSection({ section }: { section: NarrativeSectionView }) {
  const items = section.items.map((item, i) => (
    <div className="nitem" key={`${section.kind}-${i}`}>
      <span className="nitem-title">{item.title}</span>
      {item.detail ? <Markdown body={item.detail} className="nitem-detail" /> : null}
      {item.href ? (
        item.href.startsWith('/')
          ? <Link className="nitem-link" to={item.href}>{item.href.startsWith('/work') ? 'Open work item' : 'Open'}<Chevron /></Link>
          : <a className="nitem-link" href={item.href} target="_blank" rel="noopener noreferrer nofollow">Open<Chevron /></a>
      ) : null}
    </div>
  ));
  if (section.collapsed) {
    return (
      <details className="narrative">
        <summary>
          <span className="narrative-title">{section.title}</span>
          <span className="narrative-count">{itemCountLabel(section.items.length)}</span>
          <Chevron down />
        </summary>
        <div className="narrative-body">{items}</div>
      </details>
    );
  }
  return (
    <div className="narrative narrative--single">
      <span className="narrative-title">{section.title}</span>
      {items}
    </div>
  );
}

/** Pure structured renderer for an `orbit.daily_report/v1` object. */
export function StructuredReport({ report, nav }: {
  report: any; nav?: { date: string; prevDate: string; nextDate: string; latestDate: string | null };
}) {
  const reportDate = String(report?.report_date || '');
  const attention = attentionSummary(report);
  const glance = Array.isArray(report?.glance) ? report.glance : [];
  const groups = Array.isArray(report?.groups) ? report.groups : [];
  const attentionItems = Array.isArray(report?.attention) ? report.attention : [];
  const pending = pendingViews(report);
  const sections = narrativeSections(report);
  const groupTitles = new Map<string, string>();
  for (const g of [...groups, ...(Array.isArray(report?.pending_groups) ? report.pending_groups : [])]) {
    if (g?.group_id && g?.title) groupTitles.set(String(g.group_id), String(g.title));
  }
  const focusAttention = () => {
    const el = document.getElementById('needs-you');
    if (el) { el.focus(); if (typeof (el as any).scrollIntoView === 'function') (el as any).scrollIntoView({ block: 'start' }); }
  };
  const refetch = () => { window.location.reload(); };

  return (
    <article className="rpt" aria-label="Daily report">
      {nav ? <DateNav date={nav.date} prevDate={nav.prevDate} nextDate={nav.nextDate} latestDate={nav.latestDate} /> : null}

      <div className="date-line">
        <span>{formatLongDate(reportDate)}</span>
        <span>{formatGeneratedTime(report?.generated_at, report?.timezone)}</span>
      </div>
      <h1 className="report-title">{report?.headline || 'Morning report'}</h1>
      {report?.summary ? <Markdown body={report.summary} className="report-summary" /> : null}

      {attention.clear ? (
        <div className="attention" role="status">
          <CheckIcon />
          <span className="att-text">{attention.text}</span>
        </div>
      ) : (
        <button className="attention is-attention" type="button" onClick={focusAttention}>
          <WarnIcon />
          <span className="att-text">{attention.text}</span>
          <Chevron />
        </button>
      )}

      {glance.length > 0 ? (
        <>
          <div className="section-title"><h2>At a glance</h2></div>
          <div className="metric-grid">
            {glance.map((card: any, i: number) => <MetricCard key={card.metric_id || i} card={card} />)}
          </div>
        </>
      ) : null}

      {groups.length > 0 ? (
        <>
          <div className="section-title">
            <h2>More detail</h2>
            <span className="small"><span className="only-mobile">Tap to expand</span><span className="only-desktop">Expand</span></span>
          </div>
          <div className="groups">
            {groups.map((g: any, i: number) => (
              <GroupDisclosure key={g.group_id || i} group={g} reportDate={reportDate} />
            ))}
          </div>
        </>
      ) : null}

      {pending.length > 0 ? (
        <>
          <div className="section-title"><h2>{report?.pending_section_title || 'Not in this report yet'}</h2></div>
          {pending.map((card) => <PendingCard key={card.key} card={card} onRefresh={refetch} />)}
          <div className="btn-row">
            <Link className="btn btn--ghost btn--small" to="/tracking">Add something to track</Link>
          </div>
        </>
      ) : null}

      {sections.before.map((s) => <NarrativeSection key={s.kind} section={s} />)}

      {attentionItems.length > 0 ? (
        <>
          <div className="section-title" id="needs-you" tabIndex={-1}><h2>Needs your attention</h2></div>
          {attentionItems.map((a: any, i: number) => {
            const groupId = a?.group_id ? String(a.group_id) : null;
            const groupTitle = groupId ? groupTitles.get(groupId) : null;
            return (
              <div className="attention-item" key={a?.id || `attention-${i}`}>
                <WarnIcon />
                <div className="ai-main">
                  <div className="ai-title">{a?.title}</div>
                  {a?.detail ? <Markdown body={String(a.detail)} className="ai-detail" /> : null}
                  {groupId && groupTitle ? (
                    <Link className="ai-link" to={`/tracking/${encodeURIComponent(groupId)}`}>
                      Open {groupTitle}
                      <Chevron />
                    </Link>
                  ) : null}
                </div>
              </div>
            );
          })}
        </>
      ) : null}

      {sections.after.map((s) => <NarrativeSection key={s.kind} section={s} />)}

      <div className="report-footer">
        <span>{footerText(report)}</span>
        <span>{formatShortDate(reportDate)}</span>
      </div>
    </article>
  );
}

// ─────────────────────────────────────────────────────── empty / setup ──

const STARTER_CHIPS = [
  'Your newsletter', "A book's sales", "A website's traffic",
  'A social audience', "A project's GitHub", "Your app's users",
];

export function TrackSetupPanel({ connected, onDone }: { connected: boolean; onDone?: () => void }) {
  const [prompt, setPrompt] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [sent, setSent] = React.useState(false);
  const [err, setErr] = React.useState('');
  const submit = async () => {
    const text = prompt.trim();
    if (!text || busy || !connected) return;
    setBusy(true); setErr('');
    try {
      const res = await fetch('/api/v1/metrics/requests', {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ prompt: text }),
      });
      if (!res.ok) throw new Error('request failed');
      setSent(true); setPrompt('');
      onDone?.();
    } catch {
      setErr('That did not go through. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="setup-panel" aria-label="Set up your Daily Report">
      <p className="lede">A short report each morning on the numbers you asked us to watch. Your agent does the reading; Orbit shows you the result.</p>
      <label className="field-label" htmlFor="rpt-ask">What do you want to track?</label>
      <textarea
        className="field" id="rpt-ask" rows={2} placeholder="e.g. how my Twitter audience is doing"
        value={prompt} onChange={(e) => setPrompt(e.target.value)} disabled={!connected || busy || sent}
      />
      {connected ? (
        <>
          <div className="chips">
            {STARTER_CHIPS.map((chip) => (
              <button key={chip} className="chip" type="button" disabled={busy || sent}
                onClick={() => { setPrompt(chip); }}>
                {chip}
              </button>
            ))}
          </div>
          <div className="btn-row">
            <button className="btn btn--primary btn--block" type="button" onClick={submit} disabled={!prompt.trim() || busy || sent}>
              {busy ? 'Setting up…' : sent ? 'Added — setting up' : 'Add something to track'}
            </button>
          </div>
          {sent ? (
            <div className="progress-line">
              <span className="spinner" aria-hidden="true" />
              <span>Setting up — your agent is checking what it can read</span>
              <span className="pill pill--setup">Setting up</span>
            </div>
          ) : null}
          {err ? <p className="pending-error" role="alert">{err}</p> : null}
          <p className="quiet-line">First report: tomorrow 7:00 AM</p>
        </>
      ) : (
        <>
          <p className="quiet-line is-blocking">Connect your agent first</p>
          <div className="btn-row">
            <Link className="btn btn--primary btn--block" to="/welcome">Connect your agent</Link>
          </div>
        </>
      )}
      <ol className="next-steps">
        <li><span className="n">1</span><span><b>You say it in your own words.</b>One sentence is enough. You do not need to know which numbers exist.</span></li>
        <li><span className="n">2</span><span><b>Your agent checks what it can measure.</b>It tells you what it found and anything it needs from you.</span></li>
        <li><span className="n">3</span><span><b>Your report arrives each morning.</b>Open Orbit and the latest report is in your Feed, and under Daily report in the menu.</span></li>
      </ol>
    </section>
  );
}

function EmptyReportState() {
  const [connected, setConnected] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    let alive = true;
    getJson('/api/v1/onboarding').then((r) => { if (alive) setConnected(Boolean(r.body?.connected)); });
    return () => { alive = false; };
  }, []);
  return (
    <div className="rpt">
      <h1 className="report-title" style={{ marginTop: 4 }}>Your Daily Report</h1>
      {connected === null ? <p className="quiet-line">Loading…</p> : <TrackSetupPanel connected={connected} />}
    </div>
  );
}

// ─────────────────────────────────────────────────────── report routes ──

function NoReportDay({ date, history }: { date: string; history: Array<{ report_date: string; headline: string }> }) {
  const earlier = history.filter((r) => r.report_date < date).sort((a, b) => (a.report_date < b.report_date ? 1 : -1))[0] || null;
  const latestDate = history[0]?.report_date || null;
  return (
    <div className="rpt">
      <DateNav date={date} prevDate={addDays(date, -1)} nextDate={addDays(date, 1)} latestDate={latestDate} />
      <h1 className="report-title" style={{ marginTop: 6 }}>No report for this day</h1>
      <p className="report-summary">
        Nothing was assembled on {formatShortDate(date)}.{earlier ? ' The day before still has one.' : ''}
      </p>
      <div className="btn-row btn-row--inline">
        {earlier ? (
          <Link className="btn btn--quiet btn--small" to={`/report/${earlier.report_date}`}>
            Previous report: {formatShortDate(earlier.report_date)}
          </Link>
        ) : (
          <Link className="btn btn--quiet btn--small" to="/report/history">All reports</Link>
        )}
      </div>
      <div className="report-links">
        <Link className="report-link" to="/report/history">All reports</Link>
        <Link className="report-link" to="/report">Latest report</Link>
      </div>
    </div>
  );
}

function DateReportPage({ date, latest }: { date: string; latest?: boolean }) {
  const [report, setReport] = React.useState<any>(null);
  const [legacySlug, setLegacySlug] = React.useState<string | null>(null);
  const [notFound, setNotFound] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [history, setHistory] = React.useState<Array<{ report_date: string; headline: string }>>([]);

  React.useEffect(() => {
    let alive = true;
    setReport(null); setLegacySlug(null); setNotFound(false); setFailed(false);
    (async () => {
      // Decide from the stored lists first so a legacy day or an absent day
      // never probes the report endpoint with a 404.
      const [listRes, dispRes] = await Promise.all([
        getJson('/api/v1/reports?limit=100'),
        getJson('/api/v1/dispatches?status=all&limit=100'),
      ]);
      if (!alive) return;
      const rows = listRes.ok && Array.isArray(listRes.body?.reports) ? listRes.body.reports : [];
      setHistory(rows);
      if (rows.some((r: any) => r.report_date === date)) {
        const res = await getJson(`/api/v1/reports/${encodeURIComponent(date)}`);
        if (!alive) return;
        if (res.ok && res.body?.report) { setReport(res.body.report); return; }
        setFailed(true);
        return;
      }
      const dispatches = dispRes.ok && Array.isArray(dispRes.body?.dispatches) ? dispRes.body.dispatches : [];
      if (dispatches.some((d: any) => d.slug === date)) {
        // Legacy fallback: a workspace with only Markdown dispatches has no
        // report object; render the old /report/:slug page byte-for-byte.
        setLegacySlug(date);
        return;
      }
      if (date === todayLocalDate()) {
        // The API assembles the current local date read-only when metric
        // state exists; only ask when there is a tracked group to show.
        const g = await getJson('/api/v1/metrics/groups');
        if (!alive) return;
        if (g.ok && Array.isArray(g.body?.groups) && g.body.groups.length) {
          const res = await getJson(`/api/v1/reports/${encodeURIComponent(date)}`);
          if (!alive) return;
          if (res.ok && res.body?.report) { setReport(res.body.report); return; }
        }
      }
      setNotFound(true);
    })();
    return () => { alive = false; };
  }, [date]);

  if (legacySlug) return <ReportPage slug={legacySlug} />;
  if (notFound) return <NoReportDay date={date} history={history} />;
  if (failed) return <div className="rpt"><p className="quiet-line">Report unavailable right now.</p></div>;
  if (!report) return <div className="rpt"><p className="quiet-line">Loading report…</p></div>;

  const reportDate = String(report.report_date || date);
  const latestDate = history[0]?.report_date || (latest ? reportDate : null);
  return <StructuredReport report={report} nav={{
    date: reportDate, prevDate: addDays(reportDate, -1), nextDate: addDays(reportDate, 1), latestDate,
  }} />;
}

/** `/report` — today's/latest report, or the first-run empty state. */
export function LatestReportPage() {
  const [state, setState] = React.useState<{ kind: 'loading' } | { kind: 'date'; date: string } | { kind: 'empty' } | { kind: 'error' }>({ kind: 'loading' });
  React.useEffect(() => {
    let alive = true;
    (async () => {
      const list = await getJson('/api/v1/reports?limit=1');
      if (!alive) return;
      if (list.ok && Array.isArray(list.body?.reports) && list.body.reports.length) {
        setState({ kind: 'date', date: String(list.body.reports[0].report_date) });
        return;
      }
      if (list.status === 0 || list.status >= 500) { setState({ kind: 'error' }); return; }
      // No stored report yet: only ask the API for today's live read-only
      // assembly when the workspace has a tracked group to show.
      const groups = await getJson('/api/v1/metrics/groups');
      if (!alive) return;
      if (groups.ok && Array.isArray(groups.body?.groups) && groups.body.groups.length) {
        const today = todayLocalDate();
        const todayRes = await getJson(`/api/v1/reports/${today}`);
        if (!alive) return;
        if (todayRes.ok && todayRes.body?.report) { setState({ kind: 'date', date: today }); return; }
      }
      setState({ kind: 'empty' });
    })();
    return () => { alive = false; };
  }, []);
  if (state.kind === 'loading') return <div className="rpt"><p className="quiet-line">Loading report…</p></div>;
  if (state.kind === 'error') return <div className="rpt"><p className="quiet-line">Report unavailable right now.</p></div>;
  if (state.kind === 'empty') return <EmptyReportState />;
  return <DateReportPage date={state.date} latest />;
}

/** `/report/:param` — a dated structured report or a legacy Markdown slug. */
export function ReportSlugPage() {
  const { param } = useParams();
  if (!param) return <LatestReportPage />;
  if (param === 'history') return <ReportHistoryPage />;
  if (isReportDate(param)) return <DateReportPage date={param} />;
  // Legacy Markdown dispatch (old /report/:slug behaviour, untouched).
  return <ReportPage slug={param} />;
}

/** `/report/history` — every stored report, newest first. */
export function ReportHistoryPage() {
  const [rows, setRows] = React.useState<Array<{ report_date: string; headline: string; generated_at?: string | null }> | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    getJson('/api/v1/reports?limit=100').then((r) => {
      if (!alive) return;
      if (r.ok && Array.isArray(r.body?.reports)) setRows(r.body.reports);
      else setFailed(true);
    });
    return () => { alive = false; };
  }, []);
  return (
    <div className="rpt">
      <Link className="report-link" to="/report">← Latest report</Link>
      <h1 className="report-title">Daily report history</h1>
      <p className="report-summary">Each row is one morning report, newest first.</p>
      {failed ? <p className="quiet-line">History is unavailable right now.</p> : null}
      {rows === null && !failed ? <p className="quiet-line">Loading reports…</p> : null}
      {rows && rows.length === 0 ? (
        <div className="empty-block">
          <p className="quiet-line" style={{ marginTop: 16 }}>No reports yet. Add something to track and your first report arrives tomorrow morning.</p>
          <div className="btn-row btn-row--inline">
            <Link className="btn btn--primary btn--small" to="/report">Set up your Daily Report</Link>
          </div>
        </div>
      ) : null}
      {rows && rows.length > 0 ? (
        <>
          <div className="history">
            {rows.map((r) => {
              const d = historyDateParts(r.report_date);
              return (
                <Link className="history-row" key={r.report_date} to={`/report/${r.report_date}`}>
                  <span className="h-date" aria-hidden="true">{d.month}<br />{d.day}</span>
                  <span className="h-main">
                    <span className="h-title">{r.headline || 'Morning report'}</span>
                    <span className="h-sub">{formatLongDate(r.report_date)}</span>
                  </span>
                </Link>
              );
            })}
          </div>
          <p className="quiet-line">Days with no report are not listed here. Opening one shows the last report before it.</p>
        </>
      ) : null}
    </div>
  );
}

// ──────────────────────────────────────── minimal Tracking surfaces ─────

export function TrackingPage() {
  const [groups, setGroups] = React.useState<any[] | null>(null);
  const [connected, setConnected] = React.useState<boolean | null>(null);
  const [failed, setFailed] = React.useState(false);
  const load = React.useCallback(() => {
    getJson('/api/v1/metrics/groups').then((r) => {
      if (r.ok && Array.isArray(r.body?.groups)) setGroups(r.body.groups);
      else setFailed(true);
    });
  }, []);
  React.useEffect(() => {
    load();
    getJson('/api/v1/onboarding').then((r) => setConnected(Boolean(r.body?.connected)));
  }, [load]);
  if (groups && groups.length === 0) {
    return (
      <div className="rpt">
        <h1 className="report-title" style={{ marginTop: 4 }}>Your Daily Report</h1>
        {connected === null ? <p className="quiet-line">Loading…</p> : <TrackSetupPanel connected={connected} onDone={load} />}
      </div>
    );
  }
  return (
    <div className="rpt">
      <h1 className="report-title">Tracking</h1>
      <p className="report-summary">The numbers your agent is watching. Open a group to see its metrics.</p>
      {failed ? <p className="quiet-line">Tracking is unavailable right now.</p> : null}
      {groups === null && !failed ? <p className="quiet-line">Loading tracked groups…</p> : null}
      {groups && groups.length > 0 ? (
        <div className="track-list">
          {groups.map((g: any) => (
            <Link className="track-row" key={g.id} to={`/tracking/${encodeURIComponent(g.id)}`}>
              <span className="track-row-main">
                <span className="track-top">
                  <span className="track-name">{g.title}</span>
                  <span className={`pill ${pillClass(g.display_status)}`.trim()}>{g.status_label}</span>
                </span>
                {g.purpose ? <span className="track-purpose">{g.purpose}</span> : null}
                {g.latest?.display_value ? (
                  <span className="track-preview">{g.latest.display_value} · as of {formatShortDate(String(g.latest.collected_at || '').slice(0, 10))}</span>
                ) : null}
              </span>
              <Chevron />
            </Link>
          ))}
        </div>
      ) : null}
      <div className="btn-row">
        <Link className="btn btn--ghost btn--small" to="/tracking/new">Add something to track</Link>
      </div>
    </div>
  );
}

export function TrackingGroupPage() {
  const { groupId } = useParams();
  const [data, setData] = React.useState<any>(null);
  const [notFound, setNotFound] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    if (!groupId) { setNotFound(true); return; }
    getJson(`/api/v1/metrics/groups/${encodeURIComponent(groupId)}`).then((r) => {
      if (!alive) return;
      if (r.ok && r.body?.group) setData(r.body);
      else setNotFound(true);
    });
    return () => { alive = false; };
  }, [groupId]);
  if (notFound) {
    return (
      <div className="rpt">
        <h1 className="report-title">Tracked group not found</h1>
        <div className="btn-row btn-row--inline"><Link className="btn btn--quiet btn--small" to="/tracking">Back to Tracking</Link></div>
      </div>
    );
  }
  if (!data) return <div className="rpt"><p className="quiet-line">Loading tracked group…</p></div>;
  const g = data.group;
  const metrics = Array.isArray(data.metrics) ? data.metrics : [];
  return (
    <div className="rpt">
      <Link className="report-link" to="/tracking">← Tracking</Link>
      <h1 className="report-title">{g.title}</h1>
      <div className="group-statusline" style={{ marginBottom: 8 }}>
        <span className={`pill ${pillClass(g.display_status)}`.trim()}>{g.status_label}</span>
        {g.attention?.line ? <span className="group-attention">{g.attention.line}</span> : null}
      </div>
      {g.purpose ? <p className="report-summary">{g.purpose}</p> : null}
      {g.observation?.needs?.[0] ? <p className="quiet-line">{g.observation.needs[0]}</p> : null}
      <div className="mlist">
        {metrics.map((m: any) => (
          <div className="m-row" key={m.id}>
            <div className="m-row-top">
              <span className="m-name">{m.label}</span>
              <span className="m-val">{m.latest?.display_value || m.status_label}</span>
            </div>
            <div className="m-row-meta">
              <span>{m.status_label}</span>
              {m.source ? <span>{m.source}</span> : null}
              {m.collected_at ? <span>as of {formatShortDate(String(m.collected_at).slice(0, 10))}</span> : null}
            </div>
            {m.ask || m.next_step_resolved ? <p className="m-row-next">{m.ask || m.next_step_resolved}</p> : null}
          </div>
        ))}
      </div>
      <div className="btn-row">
        <Link className="btn btn--quiet btn--small" to="/report">Open the Daily Report</Link>
      </div>
    </div>
  );
}
