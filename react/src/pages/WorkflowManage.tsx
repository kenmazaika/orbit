import React from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import {
  StatusChip, ago, browserTimezone, destinationLabel, fmtDate, fmtWhen,
  lastRunLine, scheduleLine, timezoneOptions,
} from '../workflow-ui';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* One workflow: desired configuration, observed state, and the operations that
   change the real native schedule. A control is only offered when Orbit can
   ask the owning agent to perform it. */

export default function WorkflowManage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['workflow-installation', id],
    queryFn: () => api(`/workflow-installations/${id}`) as Promise<any>,
    refetchInterval: (query: any) => {
      const st = query?.state?.data?.installation;
      return !st || st.status === 'pending' || st.verifying ? 4000 : 20000;
    },
    retry: 1,
  });
  const inst = q.data?.installation;

  const [editing, setEditing] = React.useState(false);
  const [frequency, setFrequency] = React.useState<'daily' | 'weekly'>('daily');
  const [weekday, setWeekday] = React.useState(1);
  const [time, setTime] = React.useState('07:30');
  const [timezone, setTimezone] = React.useState(browserTimezone());
  const [focus, setFocus] = React.useState('');
  const [confirmRemove, setConfirmRemove] = React.useState(false);
  const [confirmReplace, setConfirmReplace] = React.useState(false);
  const [busy, setBusy] = React.useState('');
  const [msg, setMsg] = React.useState('');
  const [err, setErr] = React.useState('');

  React.useEffect(() => {
    if (!inst || editing) return;
    setFrequency(inst.desired.frequency);
    setWeekday(inst.desired.weekday ?? 1);
    setTime(inst.desired.time);
    setTimezone(inst.desired.timezone);
    setFocus(inst.desired.focus || '');
  }, [inst?.id, inst?.desired?.revision, editing]);

  const refresh = async () => { await qc.invalidateQueries({ queryKey: ['workflow-installation', id] }); };

  const run = async (label: string, fn: () => Promise<any>) => {
    setBusy(label); setMsg(''); setErr('');
    try {
      const out = await fn();
      if (out?.message) setMsg(out.message);
      await refresh();
      return out;
    } catch (e: any) {
      setErr(e?.body?.message || e?.message || 'That did not work. Try again.');
      return null;
    } finally {
      setBusy('');
    }
  };

  const pause = () => run('pause', async () => {
    await api(`/workflow-installations/${id}`, { method: 'PATCH', body: JSON.stringify({ paused: !inst.desired.paused }) });
    return { message: inst.desired.paused ? 'Resume requested. Waiting for your agent to enable the schedule.' : 'Pause requested. Waiting for your agent to disable the schedule.' };
  });

  const saveSchedule = () => run('save', async () => {
    const out: any = await api(`/workflow-installations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ frequency, weekday, time, timezone, focus: focus.trim() }),
    });
    setEditing(false);
    return { message: `Schedule change sent to ${out.installation.runnerName}. It is confirmed when the agent reports the new job.` };
  });

  const checkNow = () => run('check', async () => {
    await api(`/workflow-installations/${id}/reconcile`, { method: 'POST', body: '{}' });
    return { message: 'Asked your agent to check the skill and native schedule. This page updates when it answers.' };
  });

  const runNow = () => run('run', async () => {
    const out: any = await api(`/workflow-installations/${id}/run`, { method: 'POST', body: '{}' });
    return { message: out.duplicate ? 'A run was already requested this minute.' : 'Run requested. Your agent will pick it up on its next poll.' };
  });

  const remove = () => run('remove', async () => {
    await api(`/workflow-installations/${id}`, { method: 'DELETE' });
    setConfirmRemove(false);
    return {
      message: adopted
        ? 'Unregister requested. Your own schedule keeps running; Orbit will stop tracking it once your agent confirms.'
        : 'Removal requested. Orbit will show it removed after your agent confirms the native job is gone. Other schedules are not touched.',
    };
  });

  // The answer to a pre-existing-loop collision. Both values are explicit; the
  // primary button is the documented default (keep both). `replace` pauses the
  // person's job — it never deletes it — and every decision is retried as a
  // fresh install so the answer survives a bridge restart.
  const decideConflict = (decision: 'keep-both' | 'replace') => run(decision, async () => {
    const out: any = await api(`/workflow-installations/${id}/conflict`, {
      method: 'POST', body: JSON.stringify({ decision }),
    });
    setConfirmReplace(false);
    await qc.invalidateQueries({ queryKey: ['workflow-installations'] });
    return {
      message: decision === 'keep-both'
        ? 'Sent to your agent: keep both. Your existing automation stays enabled and the new schedule is installed beside it.'
        : 'Sent to your agent: replace. Your existing automation is paused (not deleted) once the new schedule is confirmed.',
    };
  });

  if (q.isLoading) return <div className="wf-wrap"><p className="wf-lede">Loading…</p></div>;
  if (q.error || !inst) {
    return <div className="wf-wrap">
      <Link className="wf-back" to="/workflows">← Workflows</Link>
      <h1 style={{ fontFamily: 'var(--serif)' }}>Workflow not found.</h1>
      <p className="wf-lede">It may have been removed from this workspace.</p>
      <Link className="wf-btn quiet" to="/workflows">Back to workflows</Link>
    </div>;
  }

  const removed = inst.desired.removed;
  const adopted = inst.mode === 'adopted';
  const statusLine = inst.status === 'active'
    ? (inst.nextRunAt ? <>Next run <b>{fmtWhen(inst.nextRunAt)}</b>. {lastRunLine(inst)}</> : lastRunLine(inst))
    : inst.status === 'paused'
      ? (adopted
        ? 'Paused through Orbit. Your own schedule is disabled until you resume.'
        : 'Paused. The native schedule is disabled.')
      : inst.status === 'pending'
        ? (adopted
          ? 'Waiting for your agent to confirm your schedule is still there.'
          : 'Waiting for your agent to confirm the current configuration.')
        : inst.status === 'failed'
          ? 'Your agent reported a failure. The details are below.'
          : 'Your agent’s native schedule does not match what you set. The details are below.';

  return <div className="wf-wrap">
    <Link className="wf-back" to="/workflows">← Workflows</Link>

    <section className="wf-status-card">
      <div className="wf-status-top">
        <h1>{inst.label}</h1>
        <StatusChip status={inst.status} label={inst.status === 'pending' ? inst.statusLabel : undefined} />
      </div>
      <p className="wf-status-line">{statusLine}</p>
      <div className="wf-checkbar">
        <span>{inst.evidenceAt ? `Checked ${ago(inst.evidenceAt)}` : 'Not checked yet'}</span>
        <span className="dot">·</span>
        <span>{inst.runnerName}{inst.runnerConnected ? '' : ' · not checking in'}</span>
        {!removed && <button className="wf-btn quiet small" type="button" disabled={busy === 'check'} onClick={checkNow}>
          {busy === 'check' ? 'Checking…' : 'Check now'}
        </button>}
      </div>
      {inst.reasons?.length > 0 && <ul className="wf-reasons">
        {inst.reasons.map((r: any) => <li key={r.code} className={inst.status === 'failed' ? 'failed' : ''}>{r.message}</li>)}
      </ul>}
      {!inst.runnerConnected && !removed && <p className="wf-note">
        Your agent is not checking in, so Orbit cannot verify or change the native schedule right now. Start the bridge on the agent’s machine; pending changes are kept.
      </p>}
      {msg && <p className="wf-ok">{msg}</p>}
      {err && <p className="wf-err">{err}</p>}
    </section>

    {inst.conflict && !inst.desired.conflictDecision && !removed && <section className="wf-block" aria-labelledby="wf-conflict">
      <h2 id="wf-conflict">Existing automation found</h2>
      <p className="wf-desc">{inst.conflict.summary || 'Your agent found an automation that would collide with this workflow.'}</p>
      <p className="wf-note">
        Your agent installed nothing yet. <b>Keep both</b> leaves that automation exactly as it is and adds this
        workflow beside it. <b>Replace</b> pauses the existing job once the new schedule is confirmed — it is
        never deleted, and it can be resumed from your agent’s own scheduler.
      </p>
      {!confirmReplace ? <div className="wf-actions">
        <button className="wf-btn" type="button" onClick={() => decideConflict('keep-both')} disabled={Boolean(busy)}>
          {busy === 'keep-both' ? 'Sending…' : 'Keep both (default)'}
        </button>
        <button className="wf-btn quiet" type="button" onClick={() => setConfirmReplace(true)} disabled={Boolean(busy)}>
          Replace the existing job
        </button>
      </div> : <div className="wf-confirm">
        <p>Pause the automation that was found? It stays on your agent and can be resumed later. Nothing is deleted.</p>
        <div className="wf-actions">
          <button className="wf-btn danger" type="button" onClick={() => decideConflict('replace')} disabled={Boolean(busy)}>
            {busy === 'replace' ? 'Sending…' : 'Yes, replace it'}
          </button>
          <button className="wf-btn quiet" type="button" onClick={() => setConfirmReplace(false)} disabled={Boolean(busy)}>
            Keep both instead
          </button>
        </div>
      </div>}
    </section>}

    <section className="wf-block" aria-labelledby="wf-schedule">
      <h2 id="wf-schedule">{adopted ? 'Your schedule' : 'Schedule'}</h2>
      <dl className="wf-dl">
        <dt>{adopted ? 'Registered schedule' : 'Orbit expects'}</dt>
        <dd>{adopted ? (inst.schedule?.label || 'Your own schedule') : scheduleLine(inst.schedule)}</dd>
        <dt>Agent reports</dt><dd>
          {inst.observed
            ? inst.observed.schedulePresent
              ? `${inst.observed.scheduleCron || 'expression not reported'} · ${inst.observed.scheduleTimezone || 'timezone not reported'} · ${inst.observed.scheduleEnabled ? 'enabled' : 'disabled'}`
              : 'No matching native job.'
            : 'No observation yet.'}
        </dd>
        <dt>Next run</dt><dd>{inst.nextRunAt ? `${fmtWhen(inst.nextRunAt)} (reported)` : inst.desired.paused ? 'None — paused' : 'Reported by your agent after it confirms'}</dd>
        <dt>Findings</dt><dd>{destinationLabel(inst.destination)}</dd>
        {!adopted && <dt>Focus</dt>}
        {!adopted && <dd>{inst.desired.focus || 'None — the workflow chooses.'}</dd>}
      </dl>

      {!removed && !editing && !adopted && <div className="wf-actions" style={{ marginTop: 12 }}>
        <button className="wf-btn quiet small" type="button" onClick={() => setEditing(true)}>Edit schedule</button>
      </div>}
      {adopted && <p className="wf-note" style={{ marginTop: 12 }}>
        This schedule is yours. Orbit registered it and never edits it; to change the time or the job itself,
        edit it where you created it, then re-register it here.
      </p>}

      {editing && <div style={{ marginTop: 14 }}>
        <div className="wf-field">
          <span className="wf-label">Frequency</span>
          <div className="wf-seg" role="group" aria-label="Frequency">
            <button type="button" className={frequency === 'daily' ? 'on' : ''} aria-pressed={frequency === 'daily'} onClick={() => setFrequency('daily')}>Daily</button>
            <button type="button" className={frequency === 'weekly' ? 'on' : ''} aria-pressed={frequency === 'weekly'} onClick={() => setFrequency('weekly')}>Weekly</button>
          </div>
        </div>
        <div className="wf-grid two">
          {frequency === 'weekly' && <div className="wf-field">
            <label htmlFor="edit-weekday">Day</label>
            <select id="edit-weekday" value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </div>}
          <div className="wf-field">
            <label htmlFor="edit-time">Time</label>
            <input id="edit-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </div>
        </div>
        <div className="wf-field">
          <label htmlFor="edit-tz">Timezone</label>
          <select id="edit-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            {timezoneOptions(timezone).map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </div>
        <div className="wf-field">
          <label htmlFor="edit-focus">Focus <span style={{ textTransform: 'none', letterSpacing: 0 }}>(optional)</span></label>
          <textarea id="edit-focus" value={focus} maxLength={400} onChange={(e) => setFocus(e.target.value)} />
        </div>
        <p className="wf-note">Saving replaces this workflow’s own native schedule. It does not create a second job, and it does not touch anything else your agent runs.</p>
        <div className="wf-actions-end">
          <button className="wf-btn quiet" type="button" onClick={() => setEditing(false)} disabled={busy === 'save'}>Cancel</button>
          <span className="wf-spacer" />
          <button className="wf-btn" type="button" onClick={saveSchedule} disabled={busy === 'save'}>{busy === 'save' ? 'Saving…' : 'Save changes'}</button>
        </div>
      </div>}
    </section>

    <section className="wf-block" aria-labelledby="wf-agent">
      <h2 id="wf-agent">Connected agent</h2>
      <dl className="wf-dl">
        <dt>Agent</dt><dd>{inst.runnerName} ({inst.runnerKind}){inst.runnerConnected ? '' : ' — not checking in'}</dd>
        <dt>Native job</dt><dd>{inst.runtimeJobId ? <code>{inst.runtimeJobId}</code> : 'Not reported'}</dd>
        <dt>Skill</dt><dd>{adopted
          ? (inst.skillVersion ? `${inst.skillVersion} · ${inst.skillContentHash}` : 'Your own job — no Orbit skill package required')
          : <>{inst.skillVersion ? `${inst.skillVersion} · ` : ''}{inst.skillContentHash || 'No content hash reported'}</>}</dd>
        {adopted && <dt>Registered fingerprint</dt>}
        {adopted && <dd>{inst.adoption?.fingerprint ? <code>{inst.adoption.fingerprint}</code> : '—'}</dd>}
        <dt>Authorized</dt><dd>{inst.desired.authorizedAt ? fmtDate(inst.desired.authorizedAt) : '—'}</dd>
      </dl>
    </section>

    <section className="wf-block" aria-labelledby="wf-last">
      <h2 id="wf-last">Last execution</h2>
      <p className="wf-desc">{lastRunLine(inst)}</p>
      {inst.observed?.lastError && <p className="wf-err">{inst.observed.lastError}</p>}
      {!inst.lastRunAt && <p className="wf-desc">Orbit shows a last run only after your agent’s scheduler has recorded one.</p>}
    </section>

    {!removed && <section className="wf-block" aria-labelledby="wf-actions">
      <h2 id="wf-actions">Actions</h2>
      <div className="wf-actions">
        <button className="wf-btn quiet" type="button" onClick={pause} disabled={Boolean(busy) || inst.status === 'pending'}>
          {inst.desired.paused ? 'Resume' : 'Pause'}
        </button>
        <button className="wf-btn quiet" type="button" onClick={runNow} disabled={Boolean(busy) || inst.desired.paused}>
          {busy === 'run' ? 'Requesting…' : 'Run now'}
        </button>
      </div>
      <p className="wf-hint">{adopted
        ? 'Pause and resume change whether your own schedule runs. Run now asks the agent for one extra execution without changing the schedule. Orbit never edits the schedule itself.'
        : 'Pause and resume change the real native schedule. Run now asks the agent for one extra execution without changing the schedule.'}</p>
    </section>}

    <section className="wf-danger-zone">
      <h2>{adopted ? (removed ? 'Registration' : 'Unregister from Orbit') : (removed ? 'Removal' : 'Remove this workflow')}</h2>
      {removed ? <p className="wf-desc">
        {adopted
          ? (inst.status === 'removed'
            ? 'Unregistered. Your own schedule was not touched and keeps running; Orbit no longer tracks it.'
            : `Unregistration requested ${inst.statusLabel.toLowerCase()}. Your own schedule keeps running while Orbit waits for confirmation.`)
          : (inst.status === 'removed'
            ? 'Removed. The native schedule was confirmed gone; the skill package may remain for other workflows.'
            : `Removal requested ${inst.statusLabel.toLowerCase()}. Orbit is waiting for your agent to confirm the native job is gone.`)}
      </p> : !confirmRemove ? <>
        <p className="wf-desc">{adopted
          ? 'Removes this workflow from Orbit only. Your own schedule keeps running exactly as it does now, and you can still manage it where you created it.'
          : 'Stops the recurring work by removing the native schedule this workflow installed. Other schedules and the skill package are left alone.'}</p>
        <button className="wf-btn danger" type="button" onClick={() => setConfirmRemove(true)}>{adopted ? 'Unregister' : 'Remove workflow'}</button>
      </> : <div className="wf-confirm">
        <p>{adopted
          ? <>Stop showing <b>{inst.label}</b> in Orbit? Your own schedule on {inst.runnerName} keeps running. This does not pause or delete it.</>
          : <>Remove <b>{inst.label}</b> from {inst.runnerName}? Your agent will stop running it. This does not delete other scheduled jobs.</>}</p>
        <div className="wf-actions">
          <button className="wf-btn danger" type="button" onClick={remove} disabled={busy === 'remove'}>{busy === 'remove' ? (adopted ? 'Unregistering…' : 'Removing…') : (adopted ? 'Yes, unregister it' : 'Yes, remove it')}</button>
          <button className="wf-btn quiet" type="button" onClick={() => setConfirmRemove(false)} disabled={busy === 'remove'}>{adopted ? 'Keep tracking it' : 'Keep it'}</button>
        </div>
      </div>}
    </section>
  </div>;
}
