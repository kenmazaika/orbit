import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import {
  StatusChip, ago, destinationLabel, fmtWhen, lastRunLine, scheduleLine,
} from '../workflow-ui';

/* Workflows is a library, not a dashboard: discover, enable, manage. Every
   status shown here was produced by the server from evidence the connected
   agent reported — this page never decides that something is "active". */

export default function Workflows() {
  const q = useQuery({
    queryKey: ['workflow-installations'],
    queryFn: () => api('/workflow-installations') as Promise<any>,
    refetchInterval: 15000,
    retry: 1,
  });

  if (q.isLoading) return <div className="wf-wrap"><p className="wf-lede">Loading…</p></div>;
  if (q.error) {
    return <div className="wf-wrap">
      <header className="wf-head">
        <p className="wf-kicker">Orbit</p>
        <h1>Workflows</h1>
        <p className="wf-lede">Set up recurring work for your agent. Useful findings appear in Feed or Inbox.</p>
      </header>
      <p className="wf-err">Could not load workflows. Try again in a moment.</p>
    </div>;
  }

  const data = q.data || {};
  const workflows: any[] = data.workflows || [];
  const discover: any[] = data.discover || [];
  const agents: any[] = data.agents || [];
  const connected = agents.filter((a) => a.connected);
  const installedIds = new Set(workflows.map((w) => w.workflowDefinitionId));

  return <div className="wf-wrap">
    <header className="wf-head">
      <p className="wf-kicker">Orbit</p>
      <h1>Workflows</h1>
      <p className="wf-lede">Set up recurring work for your agent. Useful findings appear in Feed or Inbox.</p>
    </header>

    <section className="wf-sec" aria-labelledby="wf-your">
      <div className="wf-sec-head">
        <h2 id="wf-your">Your workflows</h2>
        {workflows.length > 0 && <span className="wf-sec-note">{workflows.length} set up</span>}
      </div>
      {workflows.length === 0 ? <div className="wf-empty">
        <b>Nothing running yet.</b>
        Choose a workflow below and your agent can have something useful waiting for you tomorrow.
        Nothing is installed or scheduled until you confirm it.
      </div> : workflows.map((inst) => <article className="wf-row" key={inst.id}>
        <div className="wf-row-main">
          <div className="wf-row-top">
            <h3 className="wf-name"><Link to={`/workflows/manage/${inst.id}`}>{inst.label}</Link></h3>
            <StatusChip status={inst.status} label={inst.status === 'pending' ? inst.statusLabel : undefined} />
            {inst.mode === 'adopted' && <span className="wf-chip added">Your schedule</span>}
          </div>
          <p className="wf-meta">
            <span>{inst.mode === 'adopted' ? (inst.schedule?.label || 'Your own schedule') : scheduleLine(inst.schedule)}</span>
            <span className="dot">·</span>
            <span>{destinationLabel(inst.destination)}</span>
          </p>
          <p className="wf-desc" style={{ marginTop: 7, marginBottom: 0 }}>
            {inst.status === 'active' && inst.nextRunAt
              ? `Next run ${fmtWhen(inst.nextRunAt)}. ${lastRunLine(inst)}`
              : inst.status === 'paused'
                ? 'Paused through Orbit. Your own schedule is disabled until you resume.'
                : inst.status === 'pending'
                  ? (inst.mode === 'adopted'
                    ? 'Waiting for your agent to confirm your schedule is still there.'
                    : 'Waiting for your agent to confirm the skill and native schedule.')
                  : (inst.reasons || []).map((r: any) => r.message).join(' ')}
          </p>
          <p className="wf-meta" style={{ marginTop: 8 }}>
            <span>{inst.runnerName}</span>
            {inst.evidenceAt && <><span className="dot">·</span><span>Checked {ago(inst.evidenceAt)}</span></>}
          </p>
        </div>
        <div className="wf-row-side">
          <div className="wf-actions">
            <Link className="wf-btn quiet small" to={`/workflows/manage/${inst.id}`}>Manage</Link>
          </div>
        </div>
      </article>)}
    </section>

    <section className="wf-sec" aria-labelledby="wf-discover">
      <div className="wf-sec-head">
        <h2 id="wf-discover">Discover workflows</h2>
        <span className="wf-sec-note">Built for recurring work</span>
      </div>
      {discover.map((d) => <article className="wf-row" key={d.definitionId}>
        <div className="wf-row-main">
          <div className="wf-row-top">
            <h3 className="wf-name">{d.label}</h3>
            {d.adoptedOn?.length > 0 && <span className="wf-chip added">Registered</span>}
            {d.installed?.length > 0 && d.adoptedOn?.length === 0 && <span className="wf-chip added">Added</span>}
          </div>
          <p className="wf-desc">{d.summary}</p>
          <p className="wf-meta">
            <span>{d.defaultFrequency === 'weekly' ? 'Weekly' : 'Daily'}</span>
            <span className="dot">·</span>
            <span>{destinationLabel(d.destination)}</span>
            {!d.availableOnAgent && <><span className="dot">·</span><span>Installs with setup</span></>}
          </p>
        </div>
        <div className="wf-row-side">
          <div className="wf-actions">
            {(d.installed?.length > 0 || d.adoptedOn?.length > 0)
              ? <Link className="wf-btn quiet small" to={`/workflows/manage/${(d.installed?.[0] || d.adoptedOn?.[0]).id}`}>Manage</Link>
              : <Link className="wf-btn quiet small" to={`/workflows/setup/${d.definitionId}`}>Set up</Link>}
          </div>
        </div>
      </article>)}

      <div className={connected.length ? 'wf-ok' : 'wf-note'} style={{ marginTop: 16 }}>
        {connected.length
          ? `Ready on ${connected.map((a) => a.name).join(', ')}. Setup always asks for confirmation before anything is scheduled.`
          : 'No agent is checking in right now. Connect one in Settings before setting up a workflow.'}
        {!connected.length && <><br /><Link className="wf-link" to="/settings">Open Settings</Link></>}
      </div>
    </section>

    <section className="wf-callout" aria-labelledby="wf-custom">
      <h2 id="wf-custom">Create a custom workflow</h2>
      <p>Have something else in mind? Teach your agent to do it regularly and bring the results to Orbit.</p>
      <Link className="wf-btn quiet" to="/workflows/guide">View guide</Link>
    </section>

    <p className="wf-foot">
      Workflows run on your agent’s own scheduler. Orbit keeps the configuration you chose and shows only
      what your agent has confirmed. If the agent and Orbit disagree, Orbit says so instead of assuming it worked.
    </p>
  </div>;
}
