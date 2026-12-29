import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import {
  StatusChip, WorkflowMark, fmtWhen, scheduleLine,
} from '../workflow-ui';

/* The workflow library. Discovery, not a dashboard: choose something useful for
   the agent, see what is already set up, and manage it. Every status on this
   page is produced by the server from evidence the connected agent reported —
   this page never decides that something is "active". */

function Chevron() {
  return <span className="wf-ready-chevron" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="m9 5 7 7-7 7" />
    </svg>
  </span>;
}

function Header() {
  return <header className="wf-head">
    <p className="wf-kicker">Orbit</p>
    <h1>Workflows</h1>
    <p className="wf-lede">Recurring work your agent runs on its own schedule. Your Daily Report lives under Daily report in the menu.</p>
    <Link className="wf-primary" to="/workflows/guide">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path d="M12 5v14M5 12h14" />
      </svg>
      Create a workflow
    </Link>
  </header>;
}

export default function Workflows() {
  const q = useQuery({
    queryKey: ['workflow-installations'],
    queryFn: () => api('/workflow-installations') as Promise<any>,
    refetchInterval: 15000,
    retry: 1,
  });

  if (q.isLoading) return <div className="wf-wrap"><Header /><p className="wf-lede">Loading…</p></div>;
  if (q.error) {
    return <div className="wf-wrap">
      <Header />
      <p className="wf-err">Could not load workflows. Try again in a moment.</p>
    </div>;
  }

  const data = q.data || {};
  const workflows: any[] = data.workflows || [];
  const discover: any[] = data.discover || [];
  const agents: any[] = data.agents || [];
  const connected = agents.filter((a) => a.connected);

  return <div className="wf-wrap">
    <Header />

    <section className="wf-sec" aria-labelledby="wf-your">
      <div className="wf-sec-head">
        <h2 id="wf-your">Your workflows</h2>
        {workflows.length > 0 && <span className="wf-sec-note">{workflows.length} set up</span>}
      </div>

      {workflows.length === 0 ? <div className="wf-empty compact">
        <b>Nothing running yet.</b>
        <span>Anything you scheduled yourself keeps running. Your Daily Report is set up from Daily report, not here.</span>
      </div> : <div className="wf-mine-list">
        {workflows.map((inst) => {
          const next = inst.status === 'active' && inst.nextRunAt
            ? `Next run ${fmtWhen(inst.nextRunAt)}`
            : (inst.mode === 'adopted'
              ? (inst.schedule?.label || 'Your own schedule')
              : scheduleLine(inst.schedule));
          return <article className="wf-mine" key={inst.id}>
            <div className="wf-mine-main">
              <div className="wf-mine-top">
                <Link className="wf-mine-name" to={`/workflows/manage/${inst.id}`}>{inst.label}</Link>
                <StatusChip status={inst.status} label={inst.status === 'pending' ? inst.statusLabel : undefined} />
              </div>
              <p className="wf-mine-meta">
                <span>{next}</span>
              </p>
            </div>
            <Link className="wf-mine-manage" to={`/workflows/manage/${inst.id}`}>Manage</Link>
          </article>;
        })}
      </div>}
    </section>

    <section className="wf-sec" aria-labelledby="wf-ready">
      <div className="wf-sec-head">
        <h2 id="wf-ready">Ready to use</h2>
        {discover.length > 0 && <span className="wf-sec-note">Optional</span>}
      </div>

      {discover.length > 0 ? <nav className="wf-ready" aria-label="Ready to use workflows">
        {discover.map((d) => <Link className="wf-ready-row" key={d.definitionId} to={`/workflows/${d.definitionId}`}>
          <WorkflowMark className="wf-ready-mark" />
          <span className="wf-ready-body">
            <span className="wf-ready-name">{d.label}</span>
            <span className="wf-ready-desc">{d.summary}</span>
          </span>
          <Chevron />
        </Link>)}
      </nav> : <div className="wf-empty compact">
        <b>No pre-built workflows right now.</b>
        <span>To watch numbers every day, use Daily report. To put something of your own on a schedule, use Create a workflow above.</span>
      </div>}

      {connected.length === 0 && <p className="wf-note wf-ready-note">
        No agent is checking in right now. You can browse the workflows, but setup needs a connected agent.
        <Link className="wf-link" to="/settings"> Open Settings</Link>
      </p>}
    </section>
  </div>;
}
