import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, InboxItem } from '../api';
import { plainText } from '../plain-text.js';
import { FeedbackControl } from '../feedback';
import { targetFromInboxItem } from '../feedback-model.js';
import { EvaluationView } from '../evaluation-ui';
import { CopyId } from '../copy-id';
import '../inbox.css';

/* Inbox is a triage queue, not a decision form. Two outcomes: Move to Work, or
   Mark as Read. Supporting context lives behind Details; options are secondary. */

const keyOf = (i: InboxItem) => i.orbit_id || i.id;

function relTime(iso?: string) {
  if (!iso) return '';
  const t = new Date(iso).valueOf();
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60); if (h < 24) return `${h} hr ago`;
  const d = Math.floor(h / 24); if (d < 30) return `${d} day${d === 1 ? '' : 's'} ago`;
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// Card copy is flattened Markdown; see react/src/plain-text.js for the rules
// (emphasis pairs removed, intra-word underscores preserved).
const plain = (s?: string) => plainText(s);

function steps(v?: string[] | string) {
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v || '').split(/\n/).map((x) => x.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean);
}

const FREE_TEXT = /something else|comments|feedback|other/i;

/* Raw behavioral observations (FB-1 §10.4). These are appended beside the primary
   action, never instead of it and never surfaced as an error: a triage action must
   succeed even if the observation does not. They are not preference labels — moving
   something to Work does not mean the recommendation was good. */
const noteBehavior = (item: InboxItem, signal: string, metadata?: Record<string, unknown>) => {
  const objectId = item.object_id || item.id;
  if (!objectId) return;
  api(`/objects/${encodeURIComponent(objectId)}/behavior`, {
    method: 'POST',
    body: JSON.stringify({ signal, source: 'orbit-inbox', ...(metadata ? { metadata } : {}) }),
  }).catch(() => {});
};

export default function Inbox() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['inbox'], queryFn: () => api('/inbox'), refetchInterval: 15000 });
  const [open, setOpen] = React.useState<Set<string>>(new Set());
  const [picked, setPicked] = React.useState<Record<string, string[]>>({});
  const [note, setNote] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState<Record<string, string>>({});
  const [err, setErr] = React.useState<Record<string, string>>({});

  // Evaluation is a filtered view inside Inbox, behind the workspace gate. The
  // default view is always the ordinary inbox, and nothing here forces a session.
  const [params, setParams] = useSearchParams();
  const evalStatus = useQuery({
    queryKey: ['eval-status'],
    queryFn: () => api('/evaluation/status'),
    refetchInterval: 60000,
    retry: 0,
  });
  const evalEnabled = Boolean(evalStatus.data?.enabled);
  const evalPending = Number(evalStatus.data?.counts?.pending || 0);
  // A hand-typed ?view=evaluation on a gated-off workspace still shows the inbox.
  const view = evalEnabled && params.get('view') === 'evaluation' ? 'evaluation' : 'inbox';

  const active: InboxItem[] = (q.data?.active || []).filter((x: InboxItem) => !x.outbox);
  const outbox: InboxItem[] = q.data?.outbox || [];

  const toggleOpen = (k: string) => setOpen((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const toggleChoice = (k: string, label: string) => setPicked((p) => {
    const cur = new Set(p[k] || []); cur.has(label) ? cur.delete(label) : cur.add(label);
    return { ...p, [k]: [...cur] };
  });

  const move = async (item: InboxItem) => {
    const k = keyOf(item);
    if (busy[k]) return;
    const choices = picked[k] || [];
    const instruction = (note[k] || '').trim();
    if (choices.some((c) => FREE_TEXT.test(c)) && !instruction) {
      setErr((e) => ({ ...e, [k]: 'Add your instruction before moving this to Work.' })); return;
    }
    setBusy((b) => ({ ...b, [k]: 'work' })); setErr((e) => ({ ...e, [k]: '' }));
    try {
      const r = await api(`/inbox/${encodeURIComponent(k)}/move-to-work`, {
        method: 'POST', body: JSON.stringify({ choices, instruction }),
      });
      noteBehavior(item, 'moved_to_work', { work_id: r.workId });
      await qc.invalidateQueries({ queryKey: ['inbox'] });
      await qc.invalidateQueries({ queryKey: ['work'] });
      nav(`/work/${encodeURIComponent(r.workId)}`);
    } catch (e: any) {
      setErr((x) => ({ ...x, [k]: e?.message === 'human_only'
        ? 'This action needs a signed-in session.' : 'Could not move this to Work. Try again.' }));
    } finally { setBusy((b) => ({ ...b, [k]: '' })); }
  };

  const read = async (item: InboxItem) => {
    const k = keyOf(item);
    if (busy[k]) return;
    setBusy((b) => ({ ...b, [k]: 'read' })); setErr((e) => ({ ...e, [k]: '' }));
    try {
      await api(`/inbox/${encodeURIComponent(k)}/dismiss`, { method: 'POST', body: '{}' });
      noteBehavior(item, 'marked_read');
      await qc.invalidateQueries({ queryKey: ['inbox'] });
    } catch {
      setErr((x) => ({ ...x, [k]: 'Could not mark this read. Try again.' }));
    } finally { setBusy((b) => ({ ...b, [k]: '' })); }
  };

  const renderItem = (item: InboxItem) => {
    const k = keyOf(item);
    const d = item.details || {};
    const next = steps(d.next_steps);
    const actions = item.actions || [];
    const choices = picked[k] || [];
    const needsText = choices.some((c) => FREE_TEXT.test(c));
    const body = plain(item.body);
    const hasDetails = Boolean(d.why || d.goal || d.effort || d.expected || next.length || (d.links || []).length || actions.length || body);
    const unread = item.status === 'pending' && !item.submitted_at;
    const label = (item.label || (item.type === 'decision' ? 'Decision' : 'Update')).toUpperCase();
    const isOpen = open.has(k);
    return (
      <article className="ib-item" key={k}>
        <div className="ib-head">
          {unread ? <span className="ib-dot" aria-label="Unread" /> : null}
          <h2 className="ib-title">{item.title}</h2>
        </div>
        {item.summary ? <p className="ib-summary">{item.summary}</p> : null}
        <div className="ib-metarow">
          <p className="ib-meta">{label}{item.created_at ? ` · ${relTime(item.created_at)}` : ''}</p>
          <CopyId id={item.orbit_id || item.id} kind="inbox item" />
        </div>
        <div className="ib-actions">
          <button type="button" className="ib-btn primary" disabled={Boolean(busy[k]) || item.status === 'submitted'}
            onClick={() => move(item)}>{busy[k] === 'work' ? 'Opening…' : 'Move to Work'}</button>
          <button type="button" className="ib-btn ghost" disabled={Boolean(busy[k])}
            onClick={() => read(item)}>{busy[k] === 'read' ? 'Marking…' : 'Mark as Read'}</button>
        </div>
        {err[k] ? <p className="ib-error">{err[k]}</p> : null}
        {hasDetails ? (
          <div className="ib-details">
            <button type="button" className="ib-dtoggle" aria-expanded={isOpen} onClick={() => toggleOpen(k)}>
              Details <span aria-hidden="true">{isOpen ? '⌃' : '⌄'}</span>
            </button>
            {isOpen ? (
              <div className="ib-dbody">
                {d.why ? (<section><h4>Why this matters</h4><p>{d.why}</p></section>) : null}
                {d.goal ? (<section><h4>Goal</h4><p>{d.goal}</p></section>) : null}
                {d.effort ? (<section><h4>Effort</h4><p>{d.effort}</p></section>) : null}
                {d.expected ? (<section><h4>Expected outcome</h4><p>{d.expected}</p></section>) : null}
                {next.length ? (
                  <section><h4>Next steps</h4><ol>{next.map((s, i) => <li key={i}>{s}</li>)}</ol></section>
                ) : null}
                {body ? (<section><h4>More context</h4><p className="ib-body">{body}</p></section>) : null}
                {(d.links || []).length ? (
                  <section><h4>Links</h4><ul>{d.links!.map((l, i) => (
                    <li key={i}><a href={l.url} target="_blank" rel="noopener noreferrer">{l.label || l.url}</a></li>
                  ))}</ul></section>
                ) : null}
                {actions.length ? (
                  <section className="ib-options">
                    <h4>Options</h4>
                    {actions.map((a: any) => {
                      const label = String(a.label || '');
                      return (
                        <label key={label} className="ib-option">
                          <input type="checkbox" checked={choices.includes(label)} onChange={() => toggleChoice(k, label)} />
                          <span>{label}</span>
                        </label>
                      );
                    })}
                    {needsText ? (
                      <textarea className="ib-input" rows={3} value={note[k] || ''}
                        placeholder="Add your instruction — required for this option"
                        onChange={(e) => setNote((n) => ({ ...n, [k]: e.target.value }))} />
                    ) : null}
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {/* Feedback sits below the queue actions and the optional detail: it must
            never be the most prominent thing on an inbox item. Quiet density keeps
            the rating legible but small; reasons and notes stay collapsed until
            asked for. */}
        <FeedbackControl
          target={targetFromInboxItem(item)}
          label={`Feedback on ${item.title}`}
          variant="quiet"
          className="fb--inbox"
        />
      </article>
    );
  };

  if (q.isLoading) return <div className="ib-wrap"><p className="ib-empty">Loading…</p></div>;
  if (q.error) return <div className="ib-wrap"><p className="ib-empty">Could not load the inbox.</p></div>;

  return (
    <div className="ib-wrap">
      <header className="ib-header">
        <h1>Inbox</h1>
        <p>Short, actionable items for your attention.</p>
        <span className="ib-rule" aria-hidden="true" />
      </header>
      {evalEnabled ? (
        <div className="ib-views" role="group" aria-label="Inbox views">
          <button type="button" className={`ib-view-btn${view === 'inbox' ? ' on' : ''}`}
            aria-pressed={view === 'inbox'} onClick={() => setParams({})}>Inbox</button>
          <button type="button" className={`ib-view-btn${view === 'evaluation' ? ' on' : ''}`}
            aria-pressed={view === 'evaluation'} onClick={() => setParams({ view: 'evaluation' })}>
            Evaluation{evalPending > 0 ? <span className="ib-count">{evalPending}</span> : null}
          </button>
        </div>
      ) : null}
      {view === 'evaluation' ? (
        <EvaluationView
          batches={evalStatus.data?.batches || []}
          completed={Number(evalStatus.data?.counts?.completed || 0)}
          onGraded={() => { qc.invalidateQueries({ queryKey: ['eval-status'] }); }}
        />
      ) : (
        <>
          <div className="ib-list">
            {active.length ? active.map(renderItem) : <p className="ib-empty">Nothing active. Good.</p>}
          </div>
          {outbox.length ? (
            <details className="ib-outbox">
              <summary>Outbox ({outbox.length})</summary>
              <ul>
                {outbox.slice(0, 50).map((i) => (
                  <li key={keyOf(i)}>
                    <span>{i.title}</span>
                    <em>{i.created_at ? relTime(i.created_at) : ''}</em>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}
