import React from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { WorkflowMark, destinationLabel, displayTime } from '../workflow-ui';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The default schedule is the definition's own default, not a schedule Orbit
 *  has applied. The exact time is chosen and confirmed later in setup. */
function whenItRuns(d: any): string {
  const time = displayTime(d.defaultTime);
  if (d.defaultFrequency === 'weekly') {
    return `Once a week on ${WEEKDAYS[Number(d.defaultWeekday ?? 1) % 7]} at ${time}, by default.`;
  }
  return `Once a day at ${time}, by default.`;
}

function notReported(): string {
  return 'Not reported by your agent yet';
}

/* A dedicated reading surface for one workflow: what it does, when it runs,
   where the results go, and what you will get. This page is discovery only.
   Opening it reads one endpoint and mutates nothing; the purple action leads
   into the existing setup flow, where the schedule is confirmed before any
   skill is installed or job is created. */
export default function WorkflowDetail() {
  const { definitionId = '' } = useParams();
  const q = useQuery({
    queryKey: ['workflow-installations'],
    queryFn: () => api('/workflow-installations') as Promise<any>,
    refetchInterval: 15000,
    retry: 1,
  });

  const data = q.data || {};
  const discover: any[] = data.discover || [];
  const agents: any[] = data.agents || [];
  const connected = agents.filter((a) => a.connected);
  const d = discover.find((x: any) => x.definitionId === definitionId);

  if (q.isLoading) return <div className="wf-wrap wf-detail"><p className="wf-lede">Loading…</p></div>;
  if (q.error) {
    return <div className="wf-wrap wf-detail">
      <Link className="wf-back" to="/workflows">← Workflows</Link>
      <h1 className="wf-detail-title">Could not load this workflow.</h1>
      <p className="wf-lede">Try again in a moment, or go back to the library.</p>
      <Link className="wf-primary wf-detail-cta" to="/workflows">Back to workflows</Link>
    </div>;
  }
  if (!d) {
    return <div className="wf-wrap wf-detail">
      <Link className="wf-back" to="/workflows">← Workflows</Link>
      <h1 className="wf-detail-title">That workflow is not available.</h1>
      <p className="wf-lede">It may have been renamed. Browse the workflows that ship with Orbit instead.</p>
      <Link className="wf-primary wf-detail-cta" to="/workflows">Back to workflows</Link>
    </div>;
  }

  const readyNames = connected.map((a) => a.name).join(', ');
  const isReady = connected.length > 0;

  return <div className="wf-wrap wf-detail">
    <Link className="wf-back" to="/workflows">← Workflows</Link>

    <header className="wf-detail-head">
      <WorkflowMark className="wf-detail-mark" />
      <p className="wf-kicker">Workflow</p>
      <h1 className="wf-detail-title">{d.label}</h1>
      <p className="wf-detail-lede">{d.summary}</p>
    </header>

    <dl className="wf-facts">
      <div className="wf-fact">
        <dt>When it runs</dt>
        <dd>{whenItRuns(d)}</dd>
      </div>
      <div className="wf-fact">
        <dt>Where results go</dt>
        <dd>{destinationLabel(d.destination)}</dd>
      </div>
      <div className="wf-fact">
        <dt>What you’ll get</dt>
        <dd>{d.outcome}</dd>
      </div>
    </dl>

    <Link className="wf-primary wf-detail-cta" to={`/workflows/setup/${d.definitionId}`}>
      Set up {d.label}
    </Link>

    {d.example && <details className="wf-detail-details wf-detail-example">
      <summary>See an example</summary>
      <blockquote>{d.example}</blockquote>
    </details>}

    <p className={`wf-readiness ${isReady ? 'ok' : 'off'}`}>
      {isReady
        ? <>Ready on {readyNames}. <span>You’ll confirm your schedule before anything starts.</span></>
        : <><b>No agent is checking in right now.</b> Start your agent’s bridge, then come back — or open
          <Link className="wf-link" to="/settings"> Settings</Link> to check the connection.</>}
    </p>

    <details className="wf-detail-details wf-detail-tech">
      <summary>Technical details</summary>
      <dl className="wf-dl">
        <dt>Identifier</dt><dd><code>{d.definitionId}</code></dd>
        <dt>Skill</dt><dd><code>{d.skill}</code></dd>
        <dt>Version</dt><dd>{d.skillVersion || notReported()}</dd>
        <dt>Content hash</dt><dd>{d.skillContentHash ? <code>{d.skillContentHash}</code> : notReported()}</dd>
        <dt>Scheduled by</dt><dd>Your agent’s own scheduler</dd>
        <dt>Delivered to</dt><dd>{destinationLabel(d.destination)}</dd>
      </dl>
    </details>
  </div>;
}
