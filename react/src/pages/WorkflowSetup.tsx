import React from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import {
  StatusChip, browserTimezone, destinationLabel, displayTime, fmtWhen, timezoneOptions,
} from '../workflow-ui';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const FALLBACK_AUTH = 'I authorize my agent to run this workflow on the schedule above. It uses my agent’s configured model and may incur usage.';

type Step = 1 | 2 | 3 | 4 | 5;

export default function WorkflowSetup() {
  const { definitionId = '' } = useParams();
  const nav = useNavigate();
  const list = useQuery({
    queryKey: ['workflow-installations'],
    queryFn: () => api('/workflow-installations') as Promise<any>,
    retry: 1,
  });
  const def = (list.data?.discover || []).find((d: any) => d.definitionId === definitionId);
  const agents: any[] = list.data?.agents || [];
  const connected = agents.filter((a) => a.connected);

  const [step, setStep] = React.useState<Step>(1);
  const [runnerId, setRunnerId] = React.useState('');
  const [frequency, setFrequency] = React.useState<'daily' | 'weekly'>('daily');
  const [weekday, setWeekday] = React.useState(1);
  const [time, setTime] = React.useState('07:30');
  const [timezone, setTimezone] = React.useState(browserTimezone());
  const [focus, setFocus] = React.useState('');
  const [authorized, setAuthorized] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState('');
  const [createdId, setCreatedId] = React.useState('');

  React.useEffect(() => {
    if (!def) return;
    setFrequency(def.defaultFrequency);
    setWeekday(def.defaultWeekday ?? 1);
    setTime(def.defaultTime || '07:30');
  }, [def?.definitionId]);

  React.useEffect(() => {
    if (!runnerId && connected.length === 1) setRunnerId(connected[0].id);
  }, [connected.length]);

  const instQ = useQuery({
    queryKey: ['workflow-installation', createdId],
    queryFn: () => api(`/workflow-installations/${createdId}`) as Promise<any>,
    enabled: Boolean(createdId),
    refetchInterval: (query: any) => {
      const status = query?.state?.data?.installation?.status;
      return !status || status === 'pending' ? 3000 : false;
    },
  });
  const created = instQ.data?.installation;

  if (list.isLoading) return <div className="wf-wrap"><p className="wf-lede">Loading…</p></div>;
  if (!def) {
    return <div className="wf-wrap">
      <Link className="wf-back" to="/workflows">← Workflows</Link>
      <h1 style={{ fontFamily: 'var(--serif)' }}>That workflow is not available.</h1>
      <p className="wf-lede">It may have been renamed. Browse the four shipped workflows instead.</p>
      <Link className="wf-btn quiet" to="/workflows">Back to workflows</Link>
    </div>;
  }

  const submit = async () => {
    if (!authorized || busy) return;
    setBusy(true); setErr('');
    try {
      const res: any = await api('/workflow-installations', {
        method: 'POST',
        body: JSON.stringify({
          definitionId,
          runnerId,
          frequency,
          weekday,
          time,
          timezone,
          focus: focus.trim(),
          authorized: true,
        }),
      });
      setCreatedId(res.installation.id);
      setStep(5);
    } catch (e: any) {
      if (e?.status === 409 && e?.body?.installationId) {
        nav(`/workflows/manage/${e.body.installationId}`);
        return;
      }
      if (e?.body?.error === 'runner_not_connected' || e?.body?.error === 'runner_unknown') {
        setStep(2);
        setErr('That agent is not checking in. Start its bridge, then try again.');
        return;
      }
      setErr(e?.body?.message || e?.message || 'Could not set up this workflow.');
    } finally {
      setBusy(false);
    }
  };

  const next = () => setStep((s) => (s < 4 ? (s + 1) as Step : s));
  const back = () => setStep((s) => (s > 1 ? (s - 1) as Step : s));
  const timezones = timezoneOptions(timezone);
  const runner = agents.find((a) => a.id === runnerId);

  return <div className="wf-wrap">
    <Link className="wf-back" to="/workflows">← Workflows</Link>

    <ol className="wf-steps" aria-label="Setup steps">
      {['Workflow', 'Agent', 'Schedule', 'Confirm'].map((label, i) => {
        const n = (i + 1) as Step;
        return <li key={label} className={step === n ? 'on' : step > n ? 'done' : ''}>
          <b aria-hidden="true">{step > n ? '✓' : n}</b>{label}
        </li>;
      })}
    </ol>

    {step === 1 && <>
      <section className="wf-panel">
        <h2>{def.label}</h2>
        <p className="wf-desc">{def.summary}</p>
        <dl className="wf-dl">
          <dt>Default</dt><dd>{def.defaultFrequency === 'weekly' ? 'Once a week' : 'Once a day'} at {displayTime(def.defaultTime)}</dd>
          <dt>Findings</dt><dd>{destinationLabel(def.destination)}</dd>
          <dt>Runs on</dt><dd>Your agent’s own scheduler</dd>
        </dl>
      </section>
      <p className="wf-note">Next you will choose which agent runs it, then confirm the schedule. Nothing is installed until the final step.</p>
      <div className="wf-actions-end">
        <span className="wf-spacer" />
        <button className="wf-btn" type="button" onClick={next}>Continue</button>
      </div>
    </>}

    {step === 2 && <>
      <section className="wf-panel">
        <h2>Which agent should run it?</h2>
        <p className="wf-desc">Orbit asks this agent to install the skill and schedule, and trusts only the agent’s own confirmation.</p>
        {connected.length === 0 ? <div className="wf-empty">
          <b>No agent is checking in.</b>
          Start your bridge, or connect an agent in Settings, then come back. Orbit cannot schedule work for an agent it cannot reach.
          <div style={{ marginTop: 12 }}><Link className="wf-btn quiet" to="/settings">Open Settings</Link></div>
        </div> : connected.map((a) => <label key={a.id} className={`wf-choice ${runnerId === a.id ? 'on' : ''}`}>
          <input type="radio" name="agent" checked={runnerId === a.id} onChange={() => setRunnerId(a.id)} />
          <span><b>{a.name}</b><span>{a.kind === 'hermes' ? 'Hermes' : a.kind === 'openclaw' ? 'OpenClaw' : 'Agent'} · connected</span></span>
        </label>)}
        {connected.length > 1 && <p className="wf-hint">Each agent keeps its own schedule. Setting this up for one does not change the others.</p>}
        {err && <p className="wf-err">{err}</p>}
      </section>
      <div className="wf-actions-end">
        <button className="wf-btn quiet" type="button" onClick={back}>Back</button>
        <span className="wf-spacer" />
        <button className="wf-btn" type="button" disabled={!runnerId} onClick={next}>Continue</button>
      </div>
    </>}

    {step === 3 && <>
      <section className="wf-panel">
        <h2>When should it run?</h2>
        <p className="wf-desc">Your agent’s scheduler interprets this in the timezone you choose, including daylight-saving changes.</p>

        <div className="wf-field">
          <span className="wf-label">Frequency</span>
          <div className="wf-seg" role="group" aria-label="Frequency">
            <button type="button" className={frequency === 'daily' ? 'on' : ''} aria-pressed={frequency === 'daily'} onClick={() => setFrequency('daily')}>Daily</button>
            <button type="button" className={frequency === 'weekly' ? 'on' : ''} aria-pressed={frequency === 'weekly'} onClick={() => setFrequency('weekly')}>Weekly</button>
          </div>
        </div>

        <div className="wf-grid two">
          {frequency === 'weekly' && <div className="wf-field">
            <label htmlFor="wf-weekday">Day</label>
            <select id="wf-weekday" value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </div>}
          <div className="wf-field">
            <label htmlFor="wf-time">Time</label>
            <input id="wf-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </div>
        </div>

        <div className="wf-field">
          <label htmlFor="wf-tz">Timezone</label>
          <select id="wf-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            {timezones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
          <p className="wf-hint">Next execution is reported by your agent’s scheduler, not calculated by Orbit.</p>
        </div>

        <div className="wf-field">
          <label htmlFor="wf-focus">Focus <span style={{ textTransform: 'none', letterSpacing: 0 }}>(optional)</span></label>
          <textarea id="wf-focus" value={focus} onChange={(e) => setFocus(e.target.value)}
            placeholder="Anything your agent should pay attention to — a project, a question, a kind of finding." maxLength={400} />
          <p className="wf-hint">Plain guidance for each run. Leave it blank to let the workflow choose.</p>
        </div>
      </section>
      <div className="wf-actions-end">
        <button className="wf-btn quiet" type="button" onClick={back}>Back</button>
        <span className="wf-spacer" />
        <button className="wf-btn" type="button" onClick={next}>Review</button>
      </div>
    </>}

    {step === 4 && <>
      <section className="wf-panel">
        <h2>Confirm the schedule</h2>
        <p className="wf-desc">This is the authorization step. Check the details, then allow recurring execution.</p>
        <div className="wf-summary">
          <dl className="wf-dl">
            <dt>Workflow</dt><dd>{def.label}</dd>
            <dt>Agent</dt><dd>{runner?.name || runnerId}</dd>
            <dt>Runs</dt><dd>{frequency === 'weekly' ? `Every ${WEEKDAYS[weekday]}` : 'Every day'} at {displayTime(time)} ({timezone})</dd>
            <dt>Findings</dt><dd>{destinationLabel(def.destination)}</dd>
            {focus.trim() && <><dt>Focus</dt><dd>{focus.trim()}</dd></>}
          </dl>
        </div>
        <div className="wf-auth">
          <label>
            <input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} />
            <span>{list.data?.authorization?.text || FALLBACK_AUTH}</span>
          </label>
        </div>
        <p className="wf-note">Orbit will ask {runner?.name || 'your agent'} to install the versioned skill and configure its native schedule. The workflow appears as active only after the agent confirms both, with the next execution it reports.</p>
        {err && <p className="wf-err">{err}</p>}
      </section>
      <div className="wf-actions-end">
        <button className="wf-btn quiet" type="button" onClick={back} disabled={busy}>Back</button>
        <span className="wf-spacer" />
        <button className="wf-btn" type="button" disabled={!authorized || busy} onClick={submit}>
          {busy ? 'Setting up…' : 'Set up workflow'}
        </button>
      </div>
    </>}

    {step === 5 && <>
      <section className="wf-panel">
        <h2>{created && created.status === 'active' ? 'Your agent confirmed it.' : created && (created.status === 'diverged' || created.status === 'failed') ? 'Your agent reported something different.' : 'Setting up…'}</h2>
        {!created && <p className="wf-waiting"><span className="wf-spinner" aria-hidden="true" />Waiting for your agent’s confirmation…</p>}
        {created && <>
          <p className="wf-desc">
            {created.status === 'active'
              ? <>The skill is installed and the native schedule is enabled.{created.nextRunAt ? ` Next run: ${fmtWhen(created.nextRunAt)}.` : ''}</>
              : created.status === 'pending'
                ? 'Orbit has handed this to your agent and is waiting for the skill and native schedule to be confirmed. You can leave this page; the status stays on the workflow.'
                : (created.reasons || []).map((r: any) => r.message).join(' ')}
          </p>
          <div className="wf-row-top" style={{ marginTop: 4 }}>
            <StatusChip status={created.status} label={created.status === 'pending' ? created.statusLabel : undefined} />
            {created.verifying && <span className="wf-meta">Checking…</span>}
          </div>
          {created.status === 'pending' && <p className="wf-waiting" style={{ marginTop: 14 }}>
            <span className="wf-spinner" aria-hidden="true" />This page updates when your agent confirms.
          </p>}
          {created.status === 'diverged' || created.status === 'failed' ? <div className="wf-actions" style={{ marginTop: 14 }}>
            <Link className="wf-btn" to={`/workflows/manage/${created.id}`}>Open and check now</Link>
          </div> : null}
        </>}
      </section>
      <div className="wf-actions-end">
        {created && <Link className="wf-btn" to={`/workflows/manage/${created.id}`}>Open workflow</Link>}
        <Link className="wf-btn quiet" to="/workflows">Back to workflows</Link>
      </div>
    </>}
  </div>;
}
