import React from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { TrackSetupPanel } from './Report';
import {
  activeMetricViews, formatClock, formatDayDate, formatElapsed, groupBanner,
  groupRowView, matchExistingGroup, metricRowView, nextReadingLabel, pendingRows, promptSubject,
  setupHeadingTitle, todayLine,
} from '../tracking-model';
import '../report.css';
import '../tracking.css';

// ─────────────────────────────────────────────────────────────── plumbing ──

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

async function sendJson(path: string, method: 'POST' | 'PATCH', body?: any): Promise<{ ok: boolean; status: number; body: any }> {
  try {
    const res = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let parsed: any = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    return { ok: res.ok, status: res.status, body: parsed };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

const POLL_MS = 5000;
const STILL_WORKING_MS = 10 * 60 * 1000;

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

function LockIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
    <rect x="5" y="10.5" width="14" height="9.5" rx="2" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
  </svg>;
}

function ClockIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <circle cx="12" cy="12" r="9" /><path d="M12 7.5V12l3 2" />
  </svg>;
}

// ────────────────────────────────────────────────────────────── CopyBlock ──

/** `<pre>` instruction + Copy button + the clipboard-blocked textarea fallback. */
function CopyBlock({ instruction, label = 'Instruction to paste', preId }: {
  instruction: string; label?: string; preId: string;
}) {
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'manual'>('idle');
  const areaRef = React.useRef<HTMLTextAreaElement | null>(null);
  React.useEffect(() => {
    if (copyState === 'manual' && areaRef.current) {
      areaRef.current.focus();
      areaRef.current.select();
    }
  }, [copyState]);
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
      await navigator.clipboard.writeText(instruction);
      setCopyState('copied');
      setTimeout(() => setCopyState((s) => (s === 'copied' ? 'idle' : s)), 2000);
    } catch {
      setCopyState('manual');
    }
  };
  return (
    <div className="copyblock">
      <label className="field-label" htmlFor={preId}>{label}</label>
      <pre id={preId}>{instruction}</pre>
      <div className="copy-meta">
        <button className="btn btn--quiet btn--small" type="button" onClick={copy}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true" width="15" height="15"><rect x="8" y="8" width="11" height="12" rx="2" /><path d="M5 16V6a2 2 0 0 1 2-2h8" /></svg>
          <span>{copyState === 'copied' ? 'Copied' : 'Copy instruction'}</span>
        </button>
        <span className="hint" role="status">{copyState === 'copied' ? 'Copied. Paste it into your agent conversation.' : 'Same text as the connected path, including the existing-groups line. No credential, no local path.'}</span>
      </div>
      <details className="disclosure" open={copyState === 'manual'}>
        <summary>Clipboard blocked? Select the text instead<Chevron down /></summary>
        <div className="copy-fallback">
          <label className="field-label" htmlFor={`${preId}-fallback`}>Selected for you — press Ctrl-C (or ⌘C)</label>
          <textarea
            ref={areaRef}
            className="copyarea"
            id={`${preId}-fallback`}
            rows={4}
            readOnly
            value={instruction}
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>
      </details>
    </div>
  );
}

// ────────────────────────────────────────────────────────── /tracking/new ──

type Gate = 'checking' | 'disconnected' | 'outdated' | 'form';

const STARTER_CHIPS = [
  'Your newsletter', "A book's sales", "A website's traffic",
  'A social audience', "A project's GitHub", "Your app's users",
];

export function TrackingNewPage() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const resumeId = params.get('request');

  const [gate, setGate] = React.useState<Gate>('checking');
  const [groups, setGroups] = React.useState<any[]>([]);
  const [prompt, setPrompt] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [submitError, setSubmitError] = React.useState('');
  const [deduped, setDeduped] = React.useState(false);
  const [request, setRequest] = React.useState<any>(null);
  const [group, setGroup] = React.useState<any>(null);
  const [actionError, setActionError] = React.useState('');
  const [busyAction, setBusyAction] = React.useState(false);
  const [nowMs, setNowMs] = React.useState(() => Date.now());

  // Step 0: is there an agent at all, and can its CLI do metrics (M-1, M-11)?
  React.useEffect(() => {
    let alive = true;
    (async () => {
      const [ob, gs] = await Promise.all([getJson('/api/v1/onboarding'), getJson('/api/v1/metrics/groups')]);
      if (!alive) return;
      if (gs.ok && Array.isArray(gs.body?.groups)) setGroups(gs.body.groups);
      const connected = Boolean(ob.ok && ob.body?.connected);
      const metricsSupport = ob.body?.readiness?.metricsSupport;
      if (!connected) setGate('disconnected');
      else if (metricsSupport === false) setGate('outdated');
      else setGate('form');
    })();
    return () => { alive = false; };
  }, []);

  const loadRequest = React.useCallback(async (id: string) => {
    const res = await getJson(`/api/v1/metrics/requests/${encodeURIComponent(id)}`);
    if (res.ok && res.body?.request) {
      setRequest(res.body.request);
      return res.body.request;
    }
    return null;
  }, []);

  const loadGroup = React.useCallback(async (id: string) => {
    const res = await getJson(`/api/v1/metrics/groups/${encodeURIComponent(id)}`);
    if (res.ok && res.body?.group) {
      const g = { ...res.body.group, metrics: Array.isArray(res.body.metrics) ? res.body.metrics : [] };
      setGroup(g);
      return g;
    }
    return null;
  }, []);

  // Resume ?request=<id> (an in-flight request row on /tracking or a reload).
  React.useEffect(() => {
    if (!resumeId) return;
    let alive = true;
    (async () => {
      const req = await loadRequest(resumeId);
      if (!alive || !req) return;
      if (req.group_id) await loadGroup(req.group_id);
    })();
    return () => { alive = false; };
  }, [resumeId, loadRequest, loadGroup]);

  const reqId = request?.id || null;
  const reqStatus = request?.status || null;
  const reqGroupId = request?.group_id || null;

  // Poll the request while it is open/working (~5 s); stop when done/failed/cancelled.
  React.useEffect(() => {
    if (!reqId || !['open', 'working'].includes(String(reqStatus))) return;
    const t = window.setInterval(async () => {
      const fresh = await loadRequest(String(reqId));
      if (fresh?.group_id && fresh.group_id !== reqGroupId) await loadGroup(fresh.group_id);
    }, POLL_MS);
    return () => window.clearInterval(t);
  }, [reqId, reqStatus, reqGroupId, loadRequest, loadGroup]);

  // When a request finishes (done) and has a group, read the group's derived status.
  React.useEffect(() => {
    if (!reqGroupId || group?.id === reqGroupId) return;
    loadGroup(String(reqGroupId));
  }, [reqGroupId, group?.id, loadGroup]);

  // Elapsed line updates without refetching.
  React.useEffect(() => {
    if (!request) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [request]);

  const submit = async () => {
    const text = prompt.trim();
    if (!text || busy) return;
    setBusy(true); setSubmitError(''); setActionError('');
    try {
      const res = await sendJson('/api/v1/metrics/requests', 'POST', { prompt: text });
      if (!res.ok || !res.body?.request_id) {
        setSubmitError('That did not go through. Try again in a moment.');
        return;
      }
      setDeduped(Boolean(res.body.existing));
      setPrompt('');
      const fresh = await loadRequest(String(res.body.request_id));
      if (!fresh) {
        setRequest({
          id: res.body.request_id, prompt: text, status: res.body.status || 'open',
          transport: res.body.transport || 'paste', instruction: res.body.instruction || '',
          action_id: res.body.action_id || null, group_id: null, reply: null, error: null,
          ask: null, attempts: 0, created_at: new Date().toISOString(),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const retry = async (label: string) => {
    if (!request?.id || busyAction) return;
    setBusyAction(true); setActionError('');
    try {
      const res = await sendJson(`/api/v1/metrics/requests/${encodeURIComponent(request.id)}/retry`, 'POST');
      if (res.ok && res.body?.request) {
        setRequest(res.body.request);
        setNowMs(Date.now());
        if (res.body.request.group_id) loadGroup(res.body.request.group_id);
      } else {
        setActionError(`${label} did not go through. Try again in a moment.`);
      }
    } finally {
      setBusyAction(false);
    }
  };

  const startOver = () => {
    setRequest(null); setGroup(null); setDeduped(false); setActionError(''); setSubmitError('');
    setParams({}, { replace: true });
  };

  const match = gate === 'form' && !request ? matchExistingGroup(prompt, groups) : null;
  const firstRun = groups.length === 0;

  // ── one request state machine ───────────────────────────────────────────
  if (request) {
    const status = String(request.status || 'open');
    const transport = String(request.transport || 'paste');
    const inFlight = ['open', 'working', 'needs_input'].includes(status);
    const subjectGroupTitle = group?.title || null;
    const headingTitle = setupHeadingTitle(request, subjectGroupTitle);
    const subject = promptSubject(String(request.prompt || ''));
    const elapsedMs = request.created_at ? nowMs - new Date(request.created_at).getTime() : 0;
    const stillWorking = status === 'working' && elapsedMs >= STILL_WORKING_MS;

    return (
      <div className="rpt trk">
        <Link className="report-link" to="/tracking">← Tracking</Link>
        <h1 className="report-title">Add something to track</h1>

        {deduped ? (
          <p className="quiet-line" role="status">You already asked for this — this is the same request, so nothing is duplicated.</p>
        ) : null}

        {inFlight && transport === 'action' ? (
          <div className="card" data-transport="action" data-status={status}>
            <div className="card-head">
              <span className="card-icon" aria-hidden="true">{(group?.title || subject || '?').trim().charAt(0).toUpperCase()}</span>
              <div className="card-main">
                <div className="card-title-row">
                  <h2 className="card-title">{headingTitle}</h2>
                  <span className="pill pill--setup">Setting up</span>
                </div>
                <p className="card-sub">
                  {status === 'working'
                    ? 'Your agent is working on it.'
                    : status === 'needs_input'
                      ? 'Your agent needs one thing from you before it can finish.'
                      : 'Waiting for your agent to pick this up.'}
                </p>
                <div className="progress-line" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  <span>{status === 'working' ? "Your agent is looking at what's measurable" : status === 'needs_input' ? 'Waiting for you' : 'Waiting for your agent'}</span>
                  {request.created_at ? <span className="elapsed">{formatElapsed(request.created_at, nowMs)}</span> : null}
                </div>
                {stillWorking ? (
                  <p className="quiet-line">Still working? You can paste the instruction instead — it is the same request.</p>
                ) : null}
              </div>
            </div>

            {status === 'needs_input' && request.ask ? (
              <div className="banner banner--warm" role="status">
                <LockIcon />
                <span><b>Needs access.</b> {request.ask} Then reply to your agent, or press Check again.</span>
              </div>
            ) : null}

            {status === 'needs_input' ? (
              <div className="btn-row btn-row--inline">
                <button className="btn btn--primary btn--small" type="button" onClick={() => retry('Check again')} disabled={busyAction}>
                  {busyAction ? 'Checking…' : 'Check again'}
                </button>
              </div>
            ) : null}

            <details className="disclosure">
              <summary>Show me the instruction to paste instead<Chevron down /></summary>
              <p className="hint">The same request. Pasting it re-runs the same setup; it cannot create a second group.</p>
              <CopyBlock instruction={String(request.instruction || '')} preId="trk-instr-action" />
            </details>

            <p className="quiet-line">You can leave this page. The request stays on Tracking until your agent finishes.</p>
            {actionError ? <p className="pending-error" role="alert">{actionError}</p> : null}
          </div>
        ) : null}

        {inFlight && transport !== 'action' ? (
          <div className="card" data-transport="paste" data-status={status}>
            <div className="card-head">
              <span className="card-icon is-warm" aria-hidden="true"><WarnIcon /></span>
              <div className="card-main">
                <div className="card-title-row">
                  <h2 className="card-title">Your agent isn't connected right now</h2>
                  <span className="pill pill--paused">Offline</span>
                </div>
                <p className="card-sub">You can paste the instruction into your agent now, or connect your agent first and Orbit will send it for you.</p>
                <div className="btn-row btn-row--inline">
                  <Link className="btn btn--quiet btn--small" to="/welcome">Connect your agent</Link>
                </div>
              </div>
            </div>
            {status === 'needs_input' && request.ask ? (
              <div className="banner banner--warm" role="status">
                <LockIcon />
                <span><b>Your agent asked for this.</b> {request.ask}</span>
              </div>
            ) : null}
            <CopyBlock instruction={String(request.instruction || '')} preId="trk-instr-paste" />
            <p className="quiet-line">Nothing is shown as Tracking until your agent has read a real number and told Orbit it succeeded.</p>
            {actionError ? <p className="pending-error" role="alert">{actionError}</p> : null}
          </div>
        ) : null}

        {status === 'done' ? (
          <div className="card" data-status="done" data-readings={group && group.display_status !== 'awaiting_setup' ? 'yes' : 'no'}>
            {group && group.display_status !== 'awaiting_setup' ? (
              <>
                <div className="card-head">
                  <span className="card-icon" aria-hidden="true">{(group.title || '?').trim().charAt(0).toUpperCase()}</span>
                  <div className="card-main">
                    <div className="card-title-row">
                      <h2 className="card-title">{group.title}</h2>
                      <span className={`pill ${groupRowView(group).pillClass}`}>{group.status_label}</span>
                    </div>
                    <p className="card-sub"><b>{group.title} is set up</b> — here's what your agent can read and what it needs from you.</p>
                    {group.attention?.line ? <p className="group-attention">{group.attention.line}</p> : null}
                  </div>
                </div>
                {request.reply ? <p className="agent-reply">{request.reply}</p> : null}
                <ul className="metric-list">
                  {activeMetricViews(group).map((m: any) => {
                    const v = metricRowView(m, group, { live: true });
                    return (
                      <li key={m.id} data-state={v.state}>
                        <div className="m-main">
                          <div className="m-name">{v.label}</div>
                          <div className="m-period">{v.meta.join(' · ')}</div>
                          {v.nextStep ? <div className="m-ask">{v.nextStep}</div> : null}
                        </div>
                        <span className={`m-val ${v.valueClass}`.trim()}>{v.valueText}</span>
                      </li>
                    );
                  })}
                </ul>
                <div className="btn-row">
                  <Link className="btn btn--primary btn--block" to={`/tracking/${encodeURIComponent(group.id)}`}>Open {group.title}</Link>
                </div>
                <p className="quiet-line">Only what your agent actually read is shown. Your report will include {group.title} starting with its next report.</p>
              </>
            ) : (
              <>
                <div className="card-head">
                  <span className="card-icon is-neutral" aria-hidden="true"><ClockIcon /></span>
                  <div className="card-main">
                    <div className="card-title-row">
                      <h2 className="card-title">{group ? `Setting up ${group.title}` : headingTitle}</h2>
                      <span className="pill pill--setup">Setting up</span>
                    </div>
                    <p className="card-sub">Your agent finished, but there are no readings yet.</p>
                  </div>
                </div>
                {request.reply ? <p className="agent-reply">{request.reply}</p> : null}
                <p className="quiet-line">Nothing is shown as Tracking until your agent has read a real number and told Orbit it succeeded.</p>
                <div className="btn-row btn-row--inline">
                  {group ? <Link className="btn btn--primary btn--small" to={`/tracking/${encodeURIComponent(group.id)}`}>Open {group.title}</Link> : null}
                  <Link className="btn btn--quiet btn--small" to="/tracking">Go to Tracking</Link>
                </div>
              </>
            )}
          </div>
        ) : null}

        {status === 'failed' ? (
          <div className="card" data-status="failed">
            <div className="card-head">
              <span className="card-icon is-warm" aria-hidden="true"><WarnIcon /></span>
              <div className="card-main">
                <div className="card-title-row">
                  <h2 className="card-title">Setup didn't finish</h2>
                  <span className="pill pill--failing">Failing</span>
                </div>
                <p className="card-sub">Setup didn't finish: {request.error || 'your agent stopped before it read anything'}.</p>
                <p className="quiet-line">
                  Nothing was lost. Try again re-runs the same request{Number(request.attempts) >= 2 ? ` (attempt ${Number(request.attempts)})` : ''}.
                </p>
                {request.reply ? <p className="agent-reply">{request.reply}</p> : null}
                <div className="btn-row btn-row--inline">
                  <button className="btn btn--primary btn--small" type="button" onClick={() => retry('Try again')} disabled={busyAction}>
                    {busyAction ? 'Trying…' : 'Try again'}
                  </button>
                  <button className="btn btn--quiet btn--small" type="button" onClick={startOver}>Tell me what to try instead</button>
                </div>
                {actionError ? <p className="pending-error" role="alert">{actionError}</p> : null}
              </div>
            </div>
            <details className="disclosure">
              <summary>Show me the instruction to paste instead<Chevron down /></summary>
              <CopyBlock instruction={String(request.instruction || '')} preId="trk-instr-failed" />
            </details>
          </div>
        ) : null}

        {status === 'cancelled' ? (
          <div className="card" data-status="cancelled">
            <p className="card-sub">Setup was cancelled.</p>
            <div className="btn-row btn-row--inline">
              <button className="btn btn--primary btn--small" type="button" onClick={startOver}>Add something to track</button>
            </div>
          </div>
        ) : null}

        {request.group_id ? (
          <div className="report-links">
            <Link className="report-link" to={`/tracking/${encodeURIComponent(String(request.group_id))}`}>Open the tracked group</Link>
            <Link className="report-link" to="/tracking">All tracking</Link>
          </div>
        ) : (
          <div className="report-links">
            <Link className="report-link" to="/tracking">All tracking</Link>
          </div>
        )}
      </div>
    );
  }

  // ── Step 0 gate + the one field ─────────────────────────────────────────
  return (
    <div className="rpt trk" data-gate={gate}>
      <div className="date-line"><span>Tracking</span><span>{todayLine()}</span></div>
      <p className="steps-line" aria-label="Setup path">
        <span className="on"><b>1</b> You say it</span><span className="sep" aria-hidden="true">·</span>
        <span><b>2</b> Your agent sets it up</span>
      </p>
      <h1 className="report-title">Add something to track</h1>
      <p className="card-sub">Say what you want to keep an eye on. Plain words are fine.</p>

      {gate === 'checking' ? <p className="quiet-line">Checking your agent…</p> : null}

      {gate === 'disconnected' || gate === 'outdated' ? (
        <div className="card">
          {gate === 'outdated' ? (
            <>
              <div className="banner banner--amber" role="status">
                <WarnIcon />
                <span><b>Your agent needs an update — re-pair to add tracking.</b> The paired agent predates the metrics commands, so the form is not shown.</span>
              </div>
              <div className="btn-row">
                <Link className="btn btn--primary btn--block" to="/welcome">Re-pair your agent</Link>
              </div>
            </>
          ) : (
            <>
              <label className="field-label" htmlFor="trk-ask-off">What do you want to track?</label>
              <textarea className="field" id="trk-ask-off" rows={2} placeholder="e.g. how my Twitter audience is doing" disabled />
              <p className="quiet-line is-blocking">Connect your agent first</p>
              <div className="btn-row">
                <Link className="btn btn--primary btn--block" to="/welcome">Connect your agent</Link>
              </div>
            </>
          )}
        </div>
      ) : null}

      {gate === 'form' ? (
        <div className="card">
          <label className="field-label" htmlFor="trk-ask">What do you want to track?</label>
          <textarea
            className="field"
            id="trk-ask"
            rows={2}
            placeholder="e.g. how my Twitter audience is doing"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            aria-describedby="trk-ask-hint"
          />
          <p className="hint" id="trk-ask-hint">Plain words are fine. Your agent will figure out what can be measured. You do not pick the metrics, the interval or the source.</p>
          <div className="chips">
            {STARTER_CHIPS.map((chip) => (
              <button key={chip} className="chip" type="button" onClick={() => setPrompt(chip)}>{chip}</button>
            ))}
          </div>
          {match ? (
            <p className="prompt-note" role="status">
              <span>You already track <b>{match.title}</b>.</span>{' '}
              <Link className="report-link" to={`/tracking/${encodeURIComponent(String(match.id))}`}>Add to it instead?</Link>
              <span className="hint"> You can still continue with a new request.</span>
            </p>
          ) : null}
          <div className="btn-row">
            <button className="btn btn--primary btn--block" type="button" onClick={submit} disabled={!prompt.trim() || busy}>
              {busy ? 'Setting up…' : 'Continue'}
            </button>
          </div>
          {submitError ? <p className="pending-error" role="alert">{submitError}</p> : null}
          <p className="quiet-line">{firstRun ? 'First report: tomorrow 7:00 AM' : 'Added to your existing report.'}</p>
        </div>
      ) : null}

      <ol className="next-steps">
        <li><span className="n">1</span><span><b>You say it in your own words.</b>One sentence is enough. You do not need to know which numbers exist.</span></li>
        <li><span className="n">2</span><span><b>Your agent sets it up.</b>It checks what it can measure, and tells you anything it needs from you.</span></li>
      </ol>
    </div>
  );
}

// ────────────────────────────────────────────────────────────── /tracking ──

export function TrackingPage() {
  const nav = useNavigate();
  const [groups, setGroups] = React.useState<any[] | null>(null);
  const [requests, setRequests] = React.useState<any[]>([]);
  const [connected, setConnected] = React.useState<boolean | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [showRetired, setShowRetired] = React.useState(false);
  const [busyKey, setBusyKey] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const [notice, setNotice] = React.useState('');

  const load = React.useCallback(async () => {
    const [g, r] = await Promise.all([getJson('/api/v1/metrics/groups'), getJson('/api/v1/metrics/requests')]);
    if (g.ok && Array.isArray(g.body?.groups)) { setGroups(g.body.groups); setFailed(false); }
    else if (!g.ok && g.status !== 404) setFailed(true);
    if (r.ok && Array.isArray(r.body?.requests)) setRequests(r.body.requests);
  }, []);

  React.useEffect(() => {
    load();
    getJson('/api/v1/onboarding').then((r) => setConnected(Boolean(r.ok && r.body?.connected)));
  }, [load]);

  const checkAgain = async (requestId: string) => {
    if (!requestId || busyKey) return;
    setBusyKey(`req:${requestId}`); setActionError(''); setNotice('');
    try {
      const res = await sendJson(`/api/v1/metrics/requests/${encodeURIComponent(requestId)}/retry`, 'POST');
      if (res.ok) { setNotice('Checking again — your agent will re-run the same request.'); await load(); }
      else setActionError('Check again did not go through. Try again in a moment.');
    } finally {
      setBusyKey('');
    }
  };

  const restore = async (groupId: string, title: string) => {
    if (busyKey) return;
    setBusyKey(`grp:${groupId}`); setActionError(''); setNotice('');
    try {
      const res = await sendJson(`/api/v1/metrics/groups/${encodeURIComponent(groupId)}`, 'PATCH', { lifecycle_intent: 'active' });
      if (res.ok) { setNotice(`${title} is restored.`); await load(); }
      else if (res.body?.error === 'active_requires_verified_reading') {
        setActionError(`${title} needs a verified reading before it can be restored. Ask your agent through Add something to track.`);
      } else setActionError('Restore did not go through. Try again in a moment.');
    } finally {
      setBusyKey('');
    }
  };

  const list = groups || [];
  const pending = pendingRows(requests, list);
  const tracked = list.filter((g: any) => g.display_status !== 'retired' && g.display_status !== 'awaiting_setup');
  const retired = list.filter((g: any) => g.display_status === 'retired');

  // Empty first-run state: the same one-field panel as `/report` (IA §3.1).
  if (groups && groups.length === 0 && requests.length === 0) {
    return (
      <div className="rpt trk">
        <h1 className="report-title" style={{ marginTop: 4 }}>Your Daily Report</h1>
        {connected === null
          ? <p className="quiet-line">Loading…</p>
          : <TrackSetupPanel connected={connected} onCreated={(id) => nav(`/tracking/new?request=${encodeURIComponent(id)}`)} />}
      </div>
    );
  }

  return (
    <div className="rpt trk">
      <div className="date-line"><span>Tracking</span><span>{todayLine()}</span></div>
      <h1 className="report-title">What your report watches</h1>
      <p className="report-summary">One row per thing you asked us to keep an eye on. The label on each row is the state your agent's evidence supports right now — nothing else.</p>

      {failed ? <p className="quiet-line" role="alert">Tracking is unavailable right now.</p> : null}
      {groups === null && !failed ? <p className="quiet-line">Loading tracked groups…</p> : null}
      {notice ? <p className="quiet-line" role="status">{notice}</p> : null}
      {actionError ? <p className="pending-error" role="alert">{actionError}</p> : null}

      {pending.length > 0 ? (
        <>
          <div className="section-title">
            <h2>Setting up</h2>
            <span className="small">{pending.length} in flight</span>
          </div>
          <div className="track-list">
            {pending.map((row) => (
              <div className="track-item" key={row.key} data-pending={row.kind} data-status={row.status}>
                <Link className="track-row" to={row.href}>
                  <span className="track-row-main">
                    <span className="track-top">
                      <span className="track-name">{row.title}</span>
                      <span className={`pill ${row.pillClass}`.trim()}>{row.statusLabel}</span>
                    </span>
                    <span className="track-preview">{row.preview}</span>
                    {row.ask ? <span className="track-ask">{row.ask}</span> : null}
                    {row.elapsed ? <span className="track-preview"><span className="elapsed-inline">{row.elapsed}</span></span> : null}
                  </span>
                  <Chevron />
                </Link>
              </div>
            ))}
          </div>
        </>
      ) : null}

      {tracked.length > 0 ? (
        <>
          <div className="section-title">
            <h2>Tracked groups</h2>
            <span className="small">{tracked.length} tracked</span>
          </div>
          <div className="track-list">
            {tracked.map((g: any) => {
              const v = groupRowView(g);
              const ask = Array.isArray(g?.observation?.needs) && g.observation.needs[0] ? String(g.observation.needs[0]) : null;
              return (
                <div className="track-item" key={g.id} data-status={v.displayStatus}>
                  <Link className="track-row" to={v.href}>
                    <span className="track-row-main">
                      <span className="track-top">
                        <span className="track-name">{v.title}</span>
                        <span className={`pill ${v.pillClass}`.trim()}>{v.statusLabel}</span>
                      </span>
                      {v.preview ? <span className="track-preview">{v.preview}</span> : null}
                      {v.attentionLine ? <span className="track-ask">{v.attentionLine}</span> : null}
                      {v.blocked.length > 0 ? (
                        <span className="track-metrics">
                          {v.blocked.map((b, i) => (
                            <span className="tm" key={`${g.id}-${i}`}>{b.label} · {b.word}</span>
                          ))}
                        </span>
                      ) : null}
                      {v.displayStatus === 'needs_access' && ask ? <span className="track-ask">{ask}</span> : null}
                    </span>
                    <Chevron />
                  </Link>
                  {v.displayStatus === 'needs_access' && v.requestId ? (
                    <div className="track-actions">
                      <button className="btn btn--primary btn--small" type="button" onClick={() => checkAgain(v.requestId!)} disabled={busyKey === `req:${v.requestId}`}>
                        {busyKey === `req:${v.requestId}` ? 'Checking…' : 'Check again'}
                      </button>
                      <Link className="pending-link" to={v.href}>Open {v.title}<Chevron /></Link>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </>
      ) : (pending.length > 0 ? (
        <p className="quiet-line">Nothing is shown as Tracking until your agent has read a real number and told Orbit it succeeded.</p>
      ) : null)}

      {retired.length > 0 ? (
        <>
          <div className="toggle-line">
            <label className="lbl" htmlFor="show-retired">Show retired</label>
            <label className="switch">
              <input id="show-retired" type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} aria-label="Show retired groups" />
              <span />
            </label>
          </div>
          {showRetired ? (
            <div className="track-list" data-retired-list>
              {retired.map((g: any) => {
                const v = groupRowView(g);
                return (
                  <div className="track-item" key={g.id} data-status="retired">
                    <Link className="track-row" to={v.href}>
                      <span className="track-row-main">
                        <span className="track-top">
                          <span className="track-name">{v.title}</span>
                          <span className="pill pill--retired">Retired</span>
                        </span>
                        <span className="track-preview">{v.preview}</span>
                      </span>
                      <Chevron />
                    </Link>
                    <div className="track-actions">
                      <button className="btn btn--quiet btn--small" type="button" onClick={() => restore(String(g.id), String(g.title))} disabled={busyKey === `grp:${g.id}`}>
                        {busyKey === `grp:${g.id}` ? 'Restoring…' : 'Restore'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </>
      ) : null}

      <div className="btn-row">
        <Link className="btn btn--primary btn--block" to="/tracking/new">Add something to track</Link>
      </div>
      <p className="quiet-line">A retired group stops being collected and leaves your report. Its history stays, and Restore brings it back within 30 days.</p>
    </div>
  );
}

// ────────────────────────────────────────────────────── /tracking/:groupId ──

export function TrackingGroupPage() {
  const { groupId } = useParams();
  const [data, setData] = React.useState<any>(null);
  const [request, setRequest] = React.useState<any>(null);
  const [notFound, setNotFound] = React.useState(false);
  const [busy, setBusy] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const cancelRef = React.useRef<HTMLButtonElement | null>(null);

  const load = React.useCallback(async (id: string) => {
    const res = await getJson(`/api/v1/metrics/groups/${encodeURIComponent(id)}`);
    if (res.ok && res.body?.group) {
      setData(res.body);
      setNotFound(false);
      const reqId = res.body.group?.request_id;
      if (reqId) {
        const r = await getJson(`/api/v1/metrics/requests/${encodeURIComponent(String(reqId))}`);
        setRequest(r.ok && r.body?.request ? r.body.request : null);
      } else {
        setRequest(null);
      }
      return true;
    }
    return false;
  }, []);

  React.useEffect(() => {
    let alive = true;
    if (!groupId) { setNotFound(true); return; }
    (async () => {
      const ok = await load(groupId);
      if (alive && !ok) setNotFound(true);
    })();
    return () => { alive = false; };
  }, [groupId, load]);

  React.useEffect(() => {
    if (!dialogOpen) return;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDialogOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [dialogOpen]);

  const patchGroup = async (patch: any, label: string, body?: any) => {
    if (!data?.group || busy) return;
    setBusy(label); setActionError(''); setNotice('');
    try {
      const res = await sendJson(`/api/v1/metrics/groups/${encodeURIComponent(String(data.group.id))}`, 'PATCH', patch);
      if (res.ok) {
        if (body?.notice) setNotice(body.notice);
        await load(String(data.group.id));
      } else if (res.body?.error === 'active_requires_verified_reading') {
        setActionError('Resume needs a verified reading first. Ask your agent through Add something to track.');
      } else {
        setActionError(`${label} did not go through. Try again in a moment.`);
      }
    } finally {
      setBusy('');
    }
  };

  const toggleMetric = async (metric: any) => {
    if (busy) return;
    setBusy(`met:${metric.id}`); setActionError(''); setNotice('');
    try {
      const res = await sendJson(`/api/v1/metrics/${encodeURIComponent(String(metric.id))}`, 'PATCH', { include_in_report: metric.include_in_report === false });
      if (res.ok) {
        setNotice(metric.include_in_report === false ? `${metric.label} is shown in the report again.` : `${metric.label} is hidden from the report.`);
        await load(String(data.group.id));
      } else {
        setActionError('That change did not go through. Try again in a moment.');
      }
    } finally {
      setBusy('');
    }
  };

  const retry = async (label: string) => {
    if (!request?.id || busy) return;
    setBusy('retry'); setActionError(''); setNotice('');
    try {
      const res = await sendJson(`/api/v1/metrics/requests/${encodeURIComponent(String(request.id))}/retry`, 'POST');
      if (res.ok) {
        setNotice('Your agent was asked to check again.');
        await load(String(data.group.id));
      } else {
        setActionError(`${label} did not go through. Try again in a moment.`);
      }
    } finally {
      setBusy('');
    }
  };

  if (notFound) {
    return (
      <div className="rpt trk">
        <h1 className="report-title">Tracked group not found</h1>
        <div className="btn-row btn-row--inline"><Link className="btn btn--quiet btn--small" to="/tracking">Back to Tracking</Link></div>
      </div>
    );
  }
  if (!data) return <div className="rpt trk"><p className="quiet-line">Loading tracked group…</p></div>;

  const group = data.group;
  const metrics = Array.isArray(data.metrics) ? data.metrics : [];
  const active = metrics.filter((m: any) => (m?.lifecycle_intent || 'active') === 'active');
  const banner = groupBanner(group, request);
  const status = String(group.display_status || '');
  const retired = status === 'retired';
  const paused = status === 'paused';
  const cadence = String(group.collection_cadence || 'daily');
  const observation = group.observation || null;
  const needs = Array.isArray(observation?.needs) ? observation.needs.map(String) : [];
  const source = active.find((m: any) => m?.source)?.source
    || (observation?.collection?.runtime ? String(observation.collection.runtime) : null);
  const runtimeJob = observation?.collection?.runtime_job_id || `orbit-metrics:${group.id}`;
  const bannerIcon = banner.kind === 'needs_access' || banner.kind === 'partial' ? <LockIcon />
    : banner.kind === 'stale' || banner.kind === 'failing' ? <WarnIcon />
    : banner.kind === 'setup' || banner.kind === 'paused' || banner.kind === 'retired' ? <ClockIcon />
    : null;

  return (
    <div className="rpt trk" data-group-status={status}>
      <Link className="report-link" to="/tracking">← Tracking</Link>
      <h1 className="report-title">{group.title}</h1>
      {group.purpose ? <p className="report-summary">{group.purpose}</p> : null}
      <div className="group-statusline trk-statusline">
        <span className={`pill ${groupRowView({ ...group, metrics }).pillClass}`.trim()}>{group.status_label}</span>
        {status === 'partial' && group.attention?.line ? <span className="group-attention">{group.attention.line}</span> : null}
        {String(cadence) === 'weekly' ? <span className="small">Weekly</span> : null}
      </div>

      {banner.lead ? (
        <div className={`banner banner--${banner.kind === 'active' ? 'mint' : banner.kind === 'stale' ? 'amber' : banner.kind === 'needs_access' || banner.kind === 'partial' || banner.kind === 'failing' ? 'warm' : 'plain'}`} role="status" data-banner={banner.kind}>
          {bannerIcon}
          <span className="banner-body">
            <b>{banner.lead}</b> {banner.text}
            {banner.actionLabel ? (
              <span className="banner-actions">
                <button className="btn btn--primary btn--small" type="button" onClick={() => retry(banner.actionLabel!)} disabled={busy === 'retry'}>
                  {busy === 'retry' ? 'Checking…' : banner.actionLabel}
                </button>
                {banner.offerStop ? (
                  <button className="btn btn--quiet btn--small" type="button" onClick={() => setDialogOpen(true)}>Stop tracking this</button>
                ) : null}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}

      {notice ? <p className="quiet-line" role="status">{notice}</p> : null}
      {actionError ? <p className="pending-error" role="alert">{actionError}</p> : null}

      <div className="section-title" id="group-metrics" tabIndex={-1}>
        <h2>Metrics</h2>
        <span className="small">{active.length} in this group</span>
      </div>
      <div className="mlist">
        {active.map((m: any) => {
          const v = metricRowView(m, group, { live: true });
          return (
            <div className="m-row" key={m.id} data-state={v.state}>
              <div className="m-row-top">
                <span className="m-name">{v.label}</span>
                <span className={`m-val ${v.valueClass}`.trim()}>{v.valueText}</span>
              </div>
              {v.meta.length > 0 ? (
                <div className="m-row-meta">
                  {v.meta.map((part, i) => <span key={i}>{part}</span>)}
                </div>
              ) : null}
              {v.nextStep ? <p className="m-row-next">{v.nextStep}</p> : null}
              <div className="m-row-foot">
                <button className="row-action" type="button" onClick={() => toggleMetric(m)} disabled={busy === `met:${m.id}`}>
                  {v.includeInReport ? 'Hide from report' : 'Show in report'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="section-title" id="group-manage" tabIndex={-1}><h2>Manage</h2></div>
      <div className="manage">
        <div className="manage-row">
          <span className="lbl" id="cadence-lbl">How often: Daily / Weekly</span>
          <span className="seg" role="group" aria-labelledby="cadence-lbl">
            <button
              type="button"
              aria-pressed={cadence === 'daily'}
              disabled={retired || busy === 'cadence'}
              onClick={() => { if (cadence !== 'daily') patchGroup({ collection_cadence: 'daily' }, 'cadence', { notice: `${group.title} now collects daily.` }); }}
            >Daily</button>
            <button
              type="button"
              aria-pressed={cadence === 'weekly'}
              disabled={retired || busy === 'cadence'}
              onClick={() => { if (cadence !== 'weekly') patchGroup({ collection_cadence: 'weekly' }, 'cadence', { notice: `${group.title} now collects weekly.` }); }}
            >Weekly</button>
          </span>
        </div>
        <p className="hint">Weekly reads every 7 days: the observation budget becomes 174 hours and a weekly metric goes Stale only after about 7.5 days. A daily metric's budget is 36 hours.</p>
        <div className="manage-row">
          <span className="lbl" id="inreport-lbl">Shown in the Daily Report</span>
          <label className="switch">
            <input
              type="checkbox"
              checked={group.include_in_report !== false}
              disabled={retired || busy === 'report'}
              aria-label="Shown in the Daily Report"
              onChange={(e) => patchGroup({ include_in_report: e.target.checked }, 'report', {
                notice: e.target.checked ? `${group.title} is back in your report.` : `${group.title} is left out of your report.`,
              })}
            />
            <span />
          </label>
        </div>
        <div className="manage-row">
          <span className="lbl">Next reading</span>
          <span className="val">{nextReadingLabel(group) || 'Not set yet'}</span>
        </div>
        <div className="manage-row">
          <span className="lbl">More metrics</span>
          <Link className="report-link" to="/tracking/new">Add something to track</Link>
        </div>
        <p className="hint">Adding a metric uses the same one-sentence flow. Your agent updates this group instead of creating a second one.</p>

        <div className="manage-actions">
          {retired ? (
            <button className="btn btn--quiet btn--small" type="button" onClick={() => patchGroup({ lifecycle_intent: 'active' }, 'restore', { notice: `${group.title} is restored.` })} disabled={busy === 'restore'}>
              {busy === 'restore' ? 'Restoring…' : 'Restore'}
            </button>
          ) : paused ? (
            <button className="btn btn--primary btn--small" type="button" onClick={() => patchGroup({ lifecycle_intent: 'active' }, 'resume', { notice: `${group.title} is resumed.` })} disabled={busy === 'resume'}>
              {busy === 'resume' ? 'Resuming…' : 'Resume'}
            </button>
          ) : (
            <button className="btn btn--quiet btn--small" type="button" onClick={() => patchGroup({ lifecycle_intent: 'paused' }, 'pause', { notice: `${group.title} is paused.` })} disabled={busy === 'pause'}>
              {busy === 'pause' ? 'Pausing…' : 'Pause'}
            </button>
          )}
          {!retired ? (
            <button className="btn btn--danger btn--small" type="button" onClick={() => setDialogOpen(true)}>Retire</button>
          ) : null}
        </div>
      </div>

      <details className="disclosure">
        <summary>Details<Chevron down /></summary>
        <dl className="pair-list">
          <dt>Source</dt><dd>{source || 'Not reported yet'}</dd>
          <dt>Group id</dt><dd><code>{group.id}</code></dd>
          <dt>Runtime job</dt><dd><code>{runtimeJob}</code></dd>
          <dt>Last observation</dt>
          <dd>
            {observation
              ? `${formatDayDate(observation.observed_at)}, ${formatClock(observation.observed_at, group.timezone)} · ${observation.status}${observation.fresh === false ? ' (expired)' : ''}`
              : 'None yet'}
          </dd>
          {needs.length > 0 ? <><dt>Waiting on</dt><dd>{needs.join(' · ')}</dd></> : null}
          {request ? <><dt>Setup request</dt><dd><code>{request.id}</code> · {request.status}</dd></> : null}
        </dl>
      </details>

      {dialogOpen ? (
        <div className="dialog-scrim" onClick={(e) => { if (e.target === e.currentTarget) setDialogOpen(false); }}>
          <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="retire-title" aria-describedby="retire-desc">
            <h3 id="retire-title">Stop collecting {group.title}?</h3>
            <p id="retire-desc">History is kept and you can restore it for 30 days.</p>
            <div className="btn-row">
              <button ref={cancelRef} className="btn btn--quiet" type="button" onClick={() => setDialogOpen(false)}>Cancel</button>
              <button
                className="btn btn--danger"
                type="button"
                disabled={busy === 'retire'}
                onClick={async () => {
                  await patchGroup({ lifecycle_intent: 'retired' }, 'retire', { notice: `${group.title} is retired. History is kept.` });
                  setDialogOpen(false);
                }}
              >{busy === 'retire' ? 'Retiring…' : 'Retire'}</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
