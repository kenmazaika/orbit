import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import {
  TROUBLESHOOTING_URL,
  copyText,
  recoveryCategory,
  recoveryView,
  troubleshootingPrompt,
} from '../troubleshooting';

type Check = { ok: boolean; label: string; detail: string };

/* The workspace page introduces the Daily Report instead of a catalog of
   proactive skills. The tracked state comes from the same metrics API the
   Daily Report and Tracking pages use: the server's own display status and
   status label, never a status derived in the browser. Before it loads the
   button is still the one action worth taking. */
function useTrackedGroups() {
  const q = useQuery({
    queryKey: ['metrics-groups-welcome'],
    queryFn: () => api('/metrics/groups') as Promise<any>,
    retry: 1,
  });
  const all: any[] = Array.isArray(q.data?.groups) ? q.data.groups : [];
  const groups = all
    .filter((g) => g && g.display_status !== 'retired')
    .map((g) => ({
      id: String(g.id || g.slug || g.title),
      title: String(g.title || 'Tracked group'),
      status: String(g.status_label || g.display_status || ''),
      display: String(g.display_status || ''),
    }));
  return { loading: q.isLoading, groups };
}

function ago(iso?: string | null) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
}

export default function Welcome() {
  const nav = useNavigate();
  const reportState = useTrackedGroups();
  const [agent, setAgent] = React.useState<'OpenClaw' | 'Hermes'>('OpenClaw');
  const [instruction, setInstruction] = React.useState('');
  const [expires, setExpires] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState('');
  const [copied, setCopied] = React.useState(false);
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'manual'>('idle');
  const promptRef = React.useRef<HTMLTextAreaElement | null>(null);
  const instructionRef = React.useRef<HTMLTextAreaElement | null>(null);

  const ob = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => api('/onboarding') as Promise<any>,
    refetchInterval: 5000,
    retry: 1,
  });
  const connected = !!ob.data?.connected;
  const r = ob.data?.readiness;
  const state: string = r?.state || (connected ? 'unverified' : 'none');

  // The failure categories are derived only from checks that actually ran.
  const category = recoveryCategory(r);
  const failing = state === 'attention' || state === 'offline' || state === 'unverified';
  const view = recoveryView(category, { lastSeen: ago(r?.lastUsedAt) });
  const prompt = troubleshootingPrompt(category);

  React.useEffect(() => {
    if (copyState === 'manual' && promptRef.current) {
      promptRef.current.focus();
      promptRef.current.select();
    }
  }, [copyState]);

  React.useEffect(() => {
    if (!copied || !instructionRef.current) return;
    instructionRef.current.focus();
    instructionRef.current.select();
  }, [copied]);

  const generate = async () => {
    setBusy(true); setErr(''); setCopied(false);
    try {
      const res: any = await api('/pairings', { method: 'POST', body: JSON.stringify({ runner: agent }) });
      setInstruction(res.instruction); setExpires(res.expiresAt);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  const copy = async () => {
    const outcome = await copyText(instruction);
    setCopied(outcome === 'manual');
    if (outcome === 'copied') setTimeout(() => setCopied(false), 2000);
  };
  const copyPrompt = async () => {
    const outcome = await copyText(prompt);
    setCopyState(outcome === 'copied' ? 'copied' : 'manual');
  };
  const skip = async () => {
    try { await api('/onboarding/skip', { method: 'POST', body: '{}' }); } catch {}
    nav('/');
  };

  // Each row exists only because its check actually ran. A failed check is shown
  // as a failure, never as a claim that succeeded. A stored report always carries
  // both booleans (the server rejects a report missing either), so `ran.communication`
  // is also the signal that the connection check ran — `ran.connected` alone is false
  // when that check ran and failed.
  const checks: Check[] = [];
  if (r?.ran?.connected || r?.ran?.communication) checks.push({
    ok: !!r?.claims?.connected,
    label: 'Bridge connected',
    detail: r.claims.connected
      ? `${r.runner?.name || 'Your agent'} is signed in to this workspace.`
      : 'The bridge could not reach Orbit’s work queue.',
  });
  if (r?.ran?.communication) checks.push({
    ok: !!r.claims.communication,
    label: 'Two-way communication',
    detail: r.claims.communication
      ? 'Your agent answered a test message from Orbit.'
      : 'Your agent did not answer the test message.',
  });
  if (r?.ran?.capabilities) checks.push({
    ok: !!r.claims.capabilities,
    label: 'Orbit tools',
    detail: r.claims.capabilities
      ? `${r.workflows} workflow${r.workflows === 1 ? '' : 's'} available to your agent.`
      : 'No workflows are published yet.',
  });

  const headline = failing ? view.headline : 'Your agent is connected.';

  // Installation evidence is separate from liveness and from the round trip. A service
  // unit is not automatically durable: a per-user unit without lingering stops at
  // logout, and no machine is called reboot-verified until a boot start was observed.
  const installNote = (() => {
    if (r?.durability === 'verified') {
      return { kind: 'ok', text: 'Installed as a managed service and verified to start at boot.' };
    }
    if (r?.durability === 'no_linger') {
      const who = r?.installDetail?.supervisor === 'systemd-user' ? 'This per-user service' : 'This service';
      return {
        kind: 'warn',
        text: `${who} will stop when you log out and is not configured to start at boot. Run loginctl enable-linger (it may need administrator approval), then reinstall.`,
      };
    }
    if (r?.durability === 'not_verified') {
      return {
        kind: 'note',
        text: 'Installed as a managed service, so it restarts if it crashes. Survival across a reboot has not been verified yet.',
      };
    }
    if (r?.durability === 'manual') {
      return {
        kind: 'warn',
        text: 'This bridge is not running as a managed service. It works now, but it may not come back if the machine restarts. Install it as a service to keep the connection.',
      };
    }
    return null;
  })();

  return <div className="wel-wrap">
    <div className="wel-card">
      <p className="wel-kicker">Orbit Cloud</p>
      <h1>{connected ? headline : 'Welcome to Orbit.'}</h1>
      {connected ? <>

        {failing ? <>
          <p className="wel-sub">{view.explanation}</p>
          {checks.length > 0 && <ul className="wel-checks" aria-label="Connection checks">
            {checks.map((c) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
              <span className="wel-check-mark" aria-hidden="true">{c.ok ? '✓' : '!'}</span>
              <span><b>{c.label}</b><span>{c.detail}</span></span>
            </li>)}
          </ul>}

          {/* The primary path: the person's own agent can read the same evidence and
              fix the cause. The prompt carries the public guide link and nothing
              machine-specific. */}
          <section className="wel-help" aria-labelledby="wel-help-title">
            <h2 id="wel-help-title">Ask your agent to fix it</h2>
            <p className="wel-help-note">Paste this into your OpenClaw or Hermes conversation. Your agent can investigate the connection and help fix it.</p>
            <button className="wel-btn primary wel-copy" type="button" onClick={copyPrompt}>Copy troubleshooting prompt</button>
            {copyState === 'copied' && <p className="wel-copied" role="status">Copied. Paste it into your agent’s conversation.</p>}
            {copyState === 'manual' && <div className="wel-manual">
              <p className="wel-note">Your browser did not allow automatic copying. The prompt is selected below — press <kbd>⌘C</kbd> or <kbd>Ctrl-C</kbd> to copy it.</p>
              <textarea
                ref={promptRef}
                className="wel-prompt"
                aria-label="Troubleshooting prompt"
                readOnly
                rows={Math.min(28, Math.max(12, Math.ceil(prompt.length / 34)))}
                value={prompt}
                onFocus={(e) => e.currentTarget.select()}
              />
            </div>}
            <p className="wel-note">The prompt contains no credentials, pairing codes or private paths — only a link to the public guide.</p>
          </section>

          <div className="wel-row wel-actions">
            <button className="wel-btn ghost wel-check-again" type="button" onClick={() => ob.refetch()} disabled={ob.isFetching}>
              {ob.isFetching ? 'Checking…' : 'Check again'}
            </button>
            <button className="wel-btn ghost wel-continue" type="button" onClick={() => nav('/')}>Continue to Orbit</button>
          </div>
          <p className="wel-note">Feed, Inbox and Artifacts stay readable while this is fixed. Nothing in your workspace is lost.</p>

          <details className="wel-details">
            <summary>Technical details</summary>
            <div className="wel-tech">
              <p>These are the files the bridge writes on the machine where your agent runs. They are here for you or your agent when the prompt above is not enough.</p>
              <ul>
                <li><b>Last self-check</b><code>~/.cache/orbit-bridge/selfcheck.json</code> — the check results and the cause; <code>node bridge.mjs --check</code> rewrites it.</li>
                <li><b>Running build</b><code>~/.cache/orbit-bridge/status.json</code> — pid, version, commit and whether an action is in flight.</li>
                <li><b>Undelivered results</b><code>~/.local/state/orbit-bridge/outbox/</code> — finished work that could not be posted; it is retried, never re-run.</li>
                <li><b>What is installed</b><code>./upgrade.sh --check</code> in the bridge checkout reports the service manager, unit path and running build instead of guessing at one.</li>
              </ul>
              <p>Full guide: <a href={TROUBLESHOOTING_URL} target="_blank" rel="noreferrer">{TROUBLESHOOTING_URL}</a></p>
            </div>
          </details>
        </> : <>

          <p className="wel-sub">Orbit is a shared workspace where you and your AI agent plan, write, and finish work together.</p>
          {checks.length > 0 && <ul className="wel-checks" aria-label="Connection checks">
            {checks.map((c) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
              <span className="wel-check-mark" aria-hidden="true">{c.ok ? '✓' : '!'}</span>
              <span><b>{c.label}</b><span>{c.detail}</span></span>
            </li>)}
          </ul>}
          {r?.checkedAt && <p className="wel-note">Checked {ago(r.checkedAt)}.</p>}
          {state === 'partial' && <p className="wel-note">No Orbit workflows are published yet, so the workflow picker will be empty until they are.</p>}
          {installNote?.kind === 'warn' && <p className="wel-warn">{installNote.text}</p>}
          {installNote?.kind === 'note' && <p className="wel-note">{installNote.text}</p>}
          {installNote?.kind === 'ok' && <p className="wel-note">{installNote.text}</p>}
          <p className="wel-note wel-starter">A welcome note in Feed — and an Inbox item, when setup found something worth a decision — is optional starter content. It is separate from the connection above.</p>
        </>}

        {!failing && <button className="wel-btn" type="button" onClick={() => nav('/')}>Enter Orbit</button>}
      </> : <>
        <p className="wel-sub">Your personal workspace is ready. Connect your agent once, then start working.</p>
        <div className="wel-pick" role="group" aria-label="Agent">
          {(['OpenClaw', 'Hermes'] as const).map((a) => <button key={a} type="button" className={agent === a ? 'on' : ''} onClick={() => setAgent(a)}>{a}</button>)}
        </div>
        {!instruction ? <button className="wel-btn" type="button" onClick={generate} disabled={busy}>{busy ? 'Generating…' : 'Generate setup instruction'}</button>
          : <>

            <p className="wel-note">Paste this into your {agent} conversation. It expires at {new Date(expires).toLocaleTimeString()}. Your agent will confirm here when it is connected.</p>
            <details className="wel-details">
              <summary>Show the full instruction</summary>
              <pre className="wel-pre">{instruction}</pre>
            </details>
            <div className="wel-row">
              <button className="wel-btn" type="button" onClick={copy}>{copied ? 'Select and copy' : 'Copy instruction'}</button>
              <button className="wel-btn ghost" type="button" onClick={generate} disabled={busy}>New code</button>
            </div>
            {copied && <textarea
              ref={instructionRef}
              className="wel-prompt"
              aria-label="Setup instruction"
              readOnly
              value={instruction}
              onFocus={(e) => e.currentTarget.select()}
            />}
            <p className="wel-status"><span className={connected ? 'dot ok' : 'dot'} />{connected ? 'Connected' : 'Waiting for your agent to connect…'}</p>
          </>}
        {err && <p className="wel-err">{err}</p>}
        <button className="wel-skip" type="button" onClick={skip}>Skip for now</button>
      </>}

      <section className="wel-start" aria-labelledby="wel-start-title">
        <h2 id="wel-start-title">Your Daily Report</h2>
        <p className="wel-start-intro">A short report each morning on the numbers you asked your agent to watch: the latest reading, what changed, and anything that needs your attention. Say what you want to keep an eye on in one sentence — your agent checks what it can measure and sets it up.</p>
        {reportState.loading
          ? <p className="wel-note wel-report-state">Checking what you track…</p>
          : reportState.groups.length === 0
            ? <p className="wel-note wel-report-state">Not set up yet — nothing is tracked. Add the first thing you want to keep an eye on and the report starts arriving each morning.</p>
            : <>
              <p className="wel-note wel-report-state">{reportState.groups.length === 1 ? 'Set up — tracking one group:' : `Set up — tracking ${reportState.groups.length} groups:`}</p>
              <ul className="wel-start-list" aria-label="What you track">
                {reportState.groups.slice(0, 5).map((g) => <li key={g.id}>
                  <span className="wel-start-top"><b>{g.title}</b><span className="wel-start-status">{g.status}</span></span>
                </li>)}
                {reportState.groups.length > 5 && <li><span className="wel-start-what">and {reportState.groups.length - 5} more</span></li>}
              </ul>
            </>}
        <div className="wel-row">
          <Link className="wel-btn" to="/tracking/new">{reportState.groups.length === 0 ? 'Set up your report' : 'Add something to track'}</Link>
          <Link className="wel-btn ghost" to="/report">Open Daily report</Link>
        </div>
        <p className="wel-note">
          Your report arrives in Feed and under Daily report in the menu.
          {reportState.groups.length > 0 && <> Pause, resume or retire anything under Tracking in the menu.</>}
        </p>
      </section>
    </div>
  </div>;
}
