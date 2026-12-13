import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, InboxItem, InboxOutcomeName } from '../api';
import { plainText } from '../plain-text.js';
import { FeedbackControl } from '../feedback';
import { targetFromInboxItem } from '../feedback-model.js';
import { EvaluationView } from '../evaluation-ui';
import { CopyId } from '../copy-id';
import '../inbox.css';

/* Inbox is a triage queue with three outcomes, not a form.
 *
 *   Mark as read                     informational, no Work, no execution
 *   Mark as read and move to Work    explore / plan / collaborate / approve
 *   Mark as read and execute         one bounded, low-risk action, already approved
 *
 * FYIs are compact: a title, a meta line, a quiet text button. Actionable items get
 * one prominent contextual action and secondary ones behind progressive disclosure.
 * No item ever shows three equally prominent buttons.
 *
 * The server decides which outcomes an item offers (`item.outcomes`) and whether a
 * direct execution is authorized. This surface renders that decision; it never
 * invents one. `?inbox_variant=` keeps the three researched layouts reachable for
 * the UX comparison captured in evidence/inbox/UX-DECISION.md; the default is the
 * selected layout.
 */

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

type Variant = 'a' | 'b' | 'c';
const VARIANTS: Variant[] = ['a', 'b', 'c'];

/** Expanded "details" body: the same context for all three outcomes. */
function ItemDetails({ item }: { item: InboxItem }) {
  const d = item.details || {};
  const next = steps(d.next_steps);
  const body = plain(item.body);
  return (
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
        <section><h4>Links</h4><ul>{d.links!.map((l: any, i: number) => (
          <li key={i}><a href={l.url} target="_blank" rel="noopener noreferrer">{l.label || l.url}</a></li>
        ))}</ul></section>
      ) : null}
    </div>
  );
}

export default function Inbox() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['inbox'], queryFn: () => api('/inbox'), refetchInterval: 15000 });
  const [open, setOpen] = React.useState<Set<string>>(new Set());
  const [picked, setPicked] = React.useState<Record<string, string[]>>({});
  const [note, setNote] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState<Record<string, string>>({});
  const [err, setErr] = React.useState<Record<string, string>>({});
  const [denied, setDenied] = React.useState<Record<string, boolean>>({});

  // Evaluation is a filtered view inside Inbox, behind the workspace gate. The
  // default view is always the ordinary inbox, and nothing here forces a session.
  const [params, setParams] = useSearchParams();
  const rawVariant = String(params.get('inbox_variant') || 'b') as Variant;
  const variant: Variant = VARIANTS.includes(rawVariant) ? rawVariant : 'b';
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

  const offers = (item: InboxItem, outcome: InboxOutcomeName) =>
    (item.outcomes || []).some((o) => o.outcome === outcome);

  const labelFor = (item: InboxItem, outcome: InboxOutcomeName) =>
    (item.outcomes || []).find((o) => o.outcome === outcome)?.label
    || (outcome === 'read' ? 'Mark as read' : outcome === 'work' ? 'Mark as read and move to Work' : 'Mark as read and execute');

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['inbox'] });
    await qc.invalidateQueries({ queryKey: ['work'] });
  };

  const act = async (item: InboxItem, outcome: InboxOutcomeName) => {
    const k = keyOf(item);
    if (busy[k]) return;
    const choices = picked[k] || [];
    const instruction = (note[k] || '').trim();
    if (outcome === 'work' && choices.some((c) => FREE_TEXT.test(c)) && !instruction) {
      setErr((e) => ({ ...e, [k]: 'Add your instruction before moving this to Work.' })); return;
    }
    setBusy((b) => ({ ...b, [k]: outcome }));
    setErr((e) => ({ ...e, [k]: '' }));
    setDenied((d) => ({ ...d, [k]: false }));
    try {
      const r = await api(`/inbox/${encodeURIComponent(k)}/outcome`, {
        method: 'POST',
        body: JSON.stringify({
          outcome,
          ...(outcome === 'work' ? { choices, instruction } : {}),
          ...(outcome === 'read' ? { instruction } : {}),
        }),
      });
      if (outcome === 'work') {
        noteBehavior(item, 'moved_to_work', { work_id: r.workId });
        await refresh();
        if (r.workId) nav(`/work/${encodeURIComponent(r.workId)}`);
      } else if (outcome === 'read') {
        noteBehavior(item, 'marked_read');
        await refresh();
      } else {
        noteBehavior(item, 'executed');
        await refresh();
      }
    } catch (e: any) {
      const body = e?.body || {};
      if (e?.message === 'escalate_to_work') {
        // A typed refusal the server owns. Render it and offer the safe outcome.
        setDenied((d) => ({ ...d, [k]: true }));
        setErr((x) => ({ ...x, [k]: body.message || 'This action needs Guided Work.' }));
      } else if (e?.message === 'human_only') {
        setErr((x) => ({ ...x, [k]: 'This action needs a signed-in session.' }));
      } else if (e?.message === 'read_only') {
        setErr((x) => ({ ...x, [k]: body.message || 'This item can only be marked read.' }));
      } else {
        setErr((x) => ({ ...x, [k]: 'That did not go through. Nothing was lost — try again.' }));
      }
    } finally { setBusy((b) => ({ ...b, [k]: '' })); }
  };

  const readOnlyRead = (item: InboxItem) => act(item, 'read');

  /** The prominent action for an actionable item: execute when offered, else Work. */
  const primaryOutcome = (item: InboxItem): InboxOutcomeName | null =>
    offers(item, 'execute') ? 'execute' : offers(item, 'work') ? 'work' : null;

  const actionText = (item: InboxItem, outcome: InboxOutcomeName) => {
    if (outcome === 'execute') return busy[item.orbit_id || item.id] === 'execute' ? 'Starting…' : 'Do it now';
    return busy[item.orbit_id || item.id] === 'work' ? 'Opening…' : 'Move to Work';
  };

  const executionLine = (item: InboxItem) => {
    const ex = item.execution;
    if (!ex) return null;
    if (ex.status === 'queued') return <p className="ib-exec queued">Queued for your agent. You will see the result here.</p>;
    if (ex.status === 'running') return <p className="ib-exec queued">Your agent is carrying this out…</p>;
    if (ex.status === 'failed') {
      return (
        <p className="ib-exec failed">
          {ex.error || 'The action did not complete.'}{' '}
          {ex.retryable ? (
            <button type="button" className="ib-link" onClick={() => act(item, 'execute')}>Retry</button>
          ) : null}
        </p>
      );
    }
    return null;
  };

  const renderFyi = (item: InboxItem) => {
    const k = keyOf(item);
    const label = (item.label || 'FYI').toUpperCase();
    const unread = item.status === 'pending' && !item.submitted_at;
    // An FYI exists to be read. The summary is the lead line; the body is the
    // note itself, shown in full (paragraph breaks preserved) rather than left in
    // the API response. Without this an informational item is a headline with no
    // way to read it — see D01.
    const body = plain(item.body);
    return (
      <article className="ib-item ib-item--fyi" key={k}>
        <div className="ib-fyi-row">
          <div className="ib-fyi-main">
            <div className="ib-head">
              {unread ? <span className="ib-dot" aria-label="Unread" /> : null}
              <h2 className="ib-title">{item.title}</h2>
            </div>
            <div className="ib-metarow">
              <p className="ib-meta">{label}{item.created_at ? ` · ${relTime(item.created_at)}` : ''}</p>
              <CopyId id={item.orbit_id || item.id} kind="inbox item" />
            </div>
          </div>
          <button type="button" className="ib-read" disabled={Boolean(busy[k])}
            onClick={() => readOnlyRead(item)}
            aria-label={`Mark “${item.title}” as read`}>
            {busy[k] === 'read' ? 'Marking…' : 'Mark as read'}
          </button>
        </div>
        {item.summary ? <p className="ib-fyi-summary">{item.summary}</p> : null}
        {body ? <p className="ib-fyi-body">{body}</p> : null}
        {err[k] ? <p className="ib-error">{err[k]}</p> : null}
      </article>
    );
  };

  const renderActions = (item: InboxItem) => {
    const k = keyOf(item);
    const primary = primaryOutcome(item);
    const busyHere = Boolean(busy[k]);
    const detailsOpen = open.has(k);
    const isDenied = Boolean(denied[k]);
    const secondaryWork = primary === 'execute' && offers(item, 'work');
    const dToggle = (
      <button type="button" className="ib-link ib-dtoggle" aria-expanded={detailsOpen} onClick={() => toggleOpen(k)}>
        {detailsOpen ? 'Hide details' : 'Details'}
      </button>
    );

    if (variant === 'b') {
      // Inline primary + overflow menu: one prominent action, the rest one tap away.
      return (
        <div className="ib-actions ib-actions--inline">
          {primary ? (
            <button type="button" className="ib-btn primary" disabled={busyHere || isDenied}
              onClick={() => act(item, primary)}>{actionText(item, primary)}</button>
          ) : null}
          <details className="ib-menu">
            <summary className="ib-menu-btn" aria-label="More actions">•••</summary>
            <div className="ib-menu-body">
              {secondaryWork ? (
                <button type="button" className="ib-menu-item" disabled={busyHere} onClick={() => act(item, 'work')}>
                  Move to Work instead
                </button>
              ) : null}
              <button type="button" className="ib-menu-item" disabled={busyHere} onClick={() => act(item, 'read')}>
                Mark as read
              </button>
              <button type="button" className="ib-menu-item" onClick={() => toggleOpen(k)}>
                {detailsOpen ? 'Hide details' : 'Details'}
              </button>
            </div>
          </details>
        </div>
      );
    }

    if (variant === 'c') {
      // Disclosure: the item stays a compact line until you open it.
      return (
        <>
          <div className="ib-actions ib-actions--disclose">
            <button type="button" className="ib-btn primary" aria-expanded={detailsOpen} onClick={() => toggleOpen(k)}>
              {detailsOpen ? 'Close' : primary === 'execute' ? 'Review and run' : 'Review'}
            </button>
            <button type="button" className="ib-read" disabled={busyHere} onClick={() => act(item, 'read')}>
              Mark as read
            </button>
          </div>
          {detailsOpen ? (
            <div className="ib-disclosure">
              {item.summary ? <p className="ib-summary">{item.summary}</p> : null}
              {primary ? (
                <button type="button" className="ib-btn primary" disabled={busyHere || isDenied}
                  onClick={() => act(item, primary)}>{actionText(item, primary)}</button>
              ) : null}
              {secondaryWork ? (
                <button type="button" className="ib-btn ghost" disabled={busyHere} onClick={() => act(item, 'work')}>
                  Move to Work instead
                </button>
              ) : null}
              <ItemDetails item={item} />
            </div>
          ) : null}
        </>
      );
    }

    // variant 'a': one prominent primary with a quiet secondary beside it.
    return (
      <div className="ib-actions ib-actions--bar">
        {primary ? (
          <button type="button" className="ib-btn primary" disabled={busyHere || isDenied}
            onClick={() => act(item, primary)}>{actionText(item, primary)}</button>
        ) : null}
        <button type="button" className="ib-btn ghost" disabled={busyHere} onClick={() => act(item, 'read')}>
          Mark as read
        </button>
        {secondaryWork ? (
          <button type="button" className="ib-link" disabled={busyHere} onClick={() => act(item, 'work')}>
            Move to Work instead
          </button>
        ) : null}
      </div>
    );
  };

  const renderItem = (item: InboxItem) => {
    const k = keyOf(item);
    const d = item.details || {};
    const next = steps(d.next_steps);
    const actions = item.actions || [];
    const choices = picked[k] || [];
    const needsText = choices.some((c) => FREE_TEXT.test(c));
    const hasDetails = Boolean(d.why || d.goal || d.effort || d.expected || next.length || (d.links || []).length || actions.length || plain(item.body));
    const unread = item.status === 'pending' && !item.submitted_at;
    const label = (item.label || (item.type === 'decision' ? 'Decision' : 'Update')).toUpperCase();
    const isOpen = open.has(k);
    const fyi = !item.actionable && !offers(item, 'execute') && !offers(item, 'work');
    if (fyi) return renderFyi(item);

    const proposal = item.execution_proposal;
    return (
      <article className="ib-item ib-item--action" key={k}>
        <div className="ib-head">
          {unread ? <span className="ib-dot" aria-label="Unread" /> : null}
          <h2 className="ib-title">{item.title}</h2>
        </div>
        {variant !== 'c' && item.summary ? <p className="ib-summary">{item.summary}</p> : null}
        {item.outcome === 'execute' && proposal?.description ? (
          <p className="ib-proposal"><span>Will do</span> {proposal.description}</p>
        ) : null}
        <div className="ib-metarow">
          <p className="ib-meta">{label}{item.created_at ? ` · ${relTime(item.created_at)}` : ''}</p>
          <CopyId id={item.orbit_id || item.id} kind="inbox item" />
        </div>
        {item.status === 'submitted' || item.status === 'processing' ? executionLine(item) : null}
        {item.execution?.status === 'failed' ? executionLine(item) : null}
        {renderActions(item)}
        {err[k] ? (
          <p className="ib-error">
            {err[k]}
            {denied[k] && offers(item, 'work') ? (
              <button type="button" className="ib-link ib-error-action" onClick={() => act(item, 'work')}>
                Move it to Work instead
              </button>
            ) : null}
          </p>
        ) : null}
        {variant === 'a' && hasDetails ? (
          <div className="ib-details">
            <button type="button" className="ib-dtoggle" aria-expanded={isOpen} onClick={() => toggleOpen(k)}>
              Details <span aria-hidden="true">{isOpen ? '⌃' : '⌄'}</span>
            </button>
            {isOpen ? (
              <>
                <ItemDetails item={item} />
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
              </>
            ) : null}
          </div>
        ) : null}
        {variant !== 'c' && actions.length && isOpen ? (
          <section className="ib-options">
            <h4>Options</h4>
            {actions.map((a: any) => {
              const optionLabel = String(a.label || '');
              return (
                <label key={optionLabel} className="ib-option">
                  <input type="checkbox" checked={choices.includes(optionLabel)} onChange={() => toggleChoice(k, optionLabel)} />
                  <span>{optionLabel}</span>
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
        {variant === 'b' && isOpen ? (
          <div className="ib-details">
            <ItemDetails item={item} />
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
    <div className={`ib-wrap ib-variant-${variant}`}>
      <header className="ib-header">
        <h1>Inbox</h1>
        <p>What your agent found, and what it needs from you.</p>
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
