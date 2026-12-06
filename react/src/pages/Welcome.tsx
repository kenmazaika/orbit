import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';

type Check = { ok: boolean; label: string; detail: string };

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
  const [agent, setAgent] = React.useState<'OpenClaw' | 'Hermes'>('OpenClaw');
  const [instruction, setInstruction] = React.useState('');
  const [expires, setExpires] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState('');
  const [copied, setCopied] = React.useState(false);

  const ob = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => api('/onboarding') as Promise<any>,
    refetchInterval: 5000,
    retry: 1,
  });
  const connected = !!ob.data?.connected;
  const r = ob.data?.readiness;
  const state: string = r?.state || (connected ? 'unverified' : 'none');

  const generate = async () => {
    setBusy(true); setErr(''); setCopied(false);
    try {
      const res: any = await api('/pairings', { method: 'POST', body: JSON.stringify({ runner: agent }) });
      setInstruction(res.instruction); setExpires(res.expiresAt);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  const copy = async () => {
    await navigator.clipboard?.writeText(instruction);
    setCopied(true); setTimeout(() => setCopied(false), 2000);
  };
  const skip = async () => {
    try { await api('/onboarding/skip', { method: 'POST', body: '{}' }); } catch {}
    nav('/');
  };

  // Each row exists only because its check actually ran. A failed check is shown
  // as a failure, never as a claim that succeeded.
  const checks: Check[] = [];
  if (r?.ran?.connected) checks.push({
    ok: !!r.claims.connected,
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

  const queueUnreachable = state === 'attention' && !r?.claims?.connected;
  const headline = queueUnreachable
    ? 'Your agent is signed in, but the connection is incomplete.'
    : state === 'attention'
      ? 'Your agent reached Orbit, but it isn’t answering yet.'
      : state === 'offline'
        ? 'Your agent has stopped checking in.'
        : 'Your agent is connected.';

  const supervisor = r?.installDetail?.supervisor;
  const restart = r?.install === 'service'
    ? supervisor === 'systemd-user'
      ? 'systemctl --user restart orbit-bridge'
      : supervisor === 'launchd'
        ? 'launchctl kickstart -k gui/$(id -u)/orbit-bridge'
        : 'sudo systemctl restart orbit-bridge'
    : 'the same command you used to start it';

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

        {state === 'attention' ? <>
          <p className="wel-sub">{queueUnreachable
            ? 'The bridge is signed in, but it could not read Orbit’s work queue, so work would not reach your agent.'
            : 'The bridge on your machine is signed in and talking to Orbit. The agent behind it did not answer a test message, so work would sit here unanswered.'}</p>
          {checks.length > 0 && <ul className="wel-checks" aria-label="Connection checks">
            {checks.map((c) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
              <span className="wel-check-mark" aria-hidden="true">{c.ok ? '✓' : '!'}</span>
              <span><b>{c.label}</b><span>{c.detail}</span></span>
            </li>)}
          </ul>}
          <p className="wel-note">On the machine running the bridge, <code>cat ~/.cache/orbit-bridge/selfcheck.json</code> names the cause. Fix that, then restart with <code>{restart}</code>. This page updates when the check passes.</p>
        </> : state === 'offline' ? <>
          <p className="wel-sub">Orbit has not heard from your agent since {ago(r?.lastUsedAt) || 'earlier'}. Nothing is lost — this page updates when it checks in again.</p>
          <p className="wel-note">Start the bridge again on the machine where your agent runs.</p>
        </> : <>
          <p className="wel-sub">Orbit is a shared workspace where you and your AI agent plan, write, and finish work together.</p>
          {checks.length > 0 && <ul className="wel-checks" aria-label="Connection checks">
            {checks.map((c) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
              <span className="wel-check-mark" aria-hidden="true">{c.ok ? '✓' : '!'}</span>
              <span><b>{c.label}</b><span>{c.detail}</span></span>
            </li>)}
          </ul>}
          {r?.checkedAt && <p className="wel-note">Checked {ago(r.checkedAt)}.</p>}
          {state === 'unverified' && <p className="wel-note">This bridge has not reported a round-trip check, so Orbit can see it checking in but cannot confirm your agent answers.</p>}
          {state === 'partial' && <p className="wel-note">No Orbit workflows are published yet, so the workflow picker will be empty until they are.</p>}
          {installNote?.kind === 'warn' && <p className="wel-warn">{installNote.text}</p>}
          {installNote?.kind === 'note' && <p className="wel-note">{installNote.text}</p>}
          {installNote?.kind === 'ok' && <p className="wel-note">{installNote.text}</p>}
          <p className="wel-note wel-starter">A welcome note in Feed — and an Inbox item, when setup found something worth a decision — is optional starter content. It is separate from the connection above.</p>
        </>}

        <section className="wel-workflows">
          <h2>Recurring work</h2>
          <p>Orbit becomes more useful when your agent can do recurring work independently. Choose a workflow today, and your agent can have something useful waiting for you tomorrow.</p>
          <Link className="wel-btn ghost" to="/workflows">Browse workflows</Link>
          <p className="wel-note" style={{ marginTop: 10 }}>Nothing runs until you choose an agent and confirm a schedule.</p>
        </section>

        <button className="wel-btn" type="button" onClick={() => nav('/')}>Enter Orbit</button>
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
              <button className="wel-btn" type="button" onClick={copy}>{copied ? 'Copied' : 'Copy instruction'}</button>
              <button className="wel-btn ghost" type="button" onClick={generate} disabled={busy}>New code</button>
            </div>
            <p className="wel-status"><span className={connected ? 'dot ok' : 'dot'} />{connected ? 'Connected' : 'Waiting for your agent to connect…'}</p>
          </>}
        {err && <p className="wel-err">{err}</p>}
        <button className="wel-skip" type="button" onClick={skip}>Skip for now</button>
      </>}
    </div>
  </div>;
}
