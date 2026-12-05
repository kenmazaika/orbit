import React from 'react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { feedRows, sortFeed, provenanceBadge, isExternal } from '../feed-provenance';
import { startWorkFromSource } from './Work';
import WorkStatus from '../components/WorkStatus';
import { Markdown, fmtDate, useSaved } from '../lib';
import '../feed.css';

// No publication content is imported here. The Feed, Archive and Saved surfaces read the
// workspace-scoped dispatch API only — a bundle-baked note or daily report would show one
// workspace's private content to every other user (defect D6).

type DispatchRow = {
  slug: string; title: string; status?: string; summary?: string; tags?: string[];
  published_at?: string | null; created_at?: string; minutes?: number;
};

// Published dispatches live in D1 (see worker/objects); the Astro feed merged them client-side.
// React must do the same, or published dispatches silently never appear in the feed.
function useDispatches() {
  const [list, setList] = React.useState<DispatchRow[] | null>(null);
  React.useEffect(() => {
    let alive = true;
    fetch('/api/v1/dispatches?status=all&limit=100', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => { if (alive) setList(Array.isArray(d.dispatches) ? d.dispatches : []); })
      .catch(() => { if (alive) setList([]); });
    return () => { alive = false; };
  }, []);
  return list;
}

export default function Feed() {
  const dispatches = useDispatches();
  const items = sortFeed(feedRows(dispatches || []));
  const loading = dispatches === null;
  return (
    <div className="fd-wrap">
      <header className="fd-head">
        <h1>Feed</h1>
        <p>Reports and updates your agent has dispatched to this workspace.</p>
        <span className="fd-accent" aria-hidden="true" />
      </header>
      <WorkStatus />
      <div className="fd-list">
        {loading ? <p className="empty">Loading…</p> : null}
        {!loading && items.length === 0 ? (
          <p className="empty">
            Nothing here yet. Your agent puts reports, findings and updates here as it finishes
            work — ask it for one any time.
          </p>
        ) : null}
        {items.map((n: any) => {
          const badge = provenanceBadge(n);
          return (
            <Link className="fd-item" key={n.slug} to={`/notes/${n.slug}`}>
              <p className="fd-meta">
                <span>{n.category || 'Update'}</span>
                <em>{fmtDate(n.pubDate)}</em>
                {badge ? <span className={`fd-src${isExternal(n) ? ' is-external' : ''}`}>{badge}</span> : null}
              </p>
              <h2 className="fd-title">{n.title}</h2>
              {(n.description || n.summary) ? <p className="fd-excerpt">{n.description || n.summary}</p> : null}
              {n.minutes ? <span className="fd-time">{n.minutes} min read</span> : null}
            </Link>
          );
        })}
      </div>
    </div>
  );
}

export function Archive() {
  const dispatches = useDispatches();
  const rows = sortFeed(feedRows(dispatches || []));
  return <div className="wrap"><section className="intro compact"><h1>Archive</h1></section><div className="feed">
    {rows.length === 0 ? <p className="empty">Nothing archived yet. Everything your agent dispatches to this workspace stays here.</p> :
      rows.map((n: any) => <Link className="feed-item" key={n.slug} to={`/notes/${n.slug}`}>
        <div className="feed-meta"><span>{fmtDate(n.pubDate)} <span className="sep">·</span> {n.category}</span></div>
        <h2 className="feed-title">{n.title}</h2></Link>)}
  </div></div>;
}

export function Saved() {
  const { saved, toggle } = useSaved();
  const dispatches = useDispatches();
  const rows = sortFeed(feedRows(dispatches || [])).filter((n: any) => saved.has(n.slug));
  return <div className="wrap"><section className="intro compact"><h1>Saved</h1></section><div className="feed">
    {rows.length === 0 ? <p className="empty">Nothing saved yet. Open a note and choose Save for later.</p> :
      rows.map((n: any) => <div className="feed-item" key={n.slug}>
        <Link to={`/notes/${n.slug}`}><h2 className="feed-title">{n.title}</h2>
          <div className="feed-meta"><span>{fmtDate(n.pubDate)} <span className="sep">·</span> {n.category || 'Note'}</span></div></Link>
        <button className="save-btn is-saved" onClick={() => toggle(n.slug)}>Remove</button></div>)}
  </div></div>;
}


const FB_TYPES = [
  { id: 'useful', label: 'Useful' },
  { id: 'already_knew', label: 'Already knew this' },
  { id: 'not_relevant', label: 'Not relevant' },
  { id: 'acted_on', label: 'Acted on it' },
] as const;

function fbKey(slug: string) { return `orbit-fb:${slug}`; }

function NoteFeedback({ slug }: { slug: string }) {
  const [sent, setSent] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem(fbKey(slug)) || '[]'); } catch { return []; }
  });
  const [pending, setPending] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function send(type: string) {
    setBusy(true); setErr(null);
    const eventId = (crypto as any).randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      await api(`/dispatches/${encodeURIComponent(slug)}/feedback`, {
        method: 'POST',
        body: JSON.stringify({ type, comment: comment.trim() || null, event_id: eventId, source: 'orbit-web' }),
      });
      const next = Array.from(new Set([...sent, type]));
      setSent(next); localStorage.setItem(fbKey(slug), JSON.stringify(next));
      setPending(null); setComment('');
    } catch (e: any) {
      setErr(e?.status === 401 ? 'Sign in to save feedback.' : 'Could not save — try again.');
    }
    setBusy(false);
  }

  return (
    <div className="fb-strip">
      <span className="fb-q">Was this useful?</span>
      <div className="fb-chips">
        {FB_TYPES.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`fb-chip${sent.includes(t.id) ? ' is-sent' : ''}${pending === t.id ? ' is-picked' : ''}`}
            disabled={busy}
            onClick={() => setPending(pending === t.id ? null : t.id)}
          >
            {sent.includes(t.id) ? '\u2713 ' : ''}{t.label}
          </button>
        ))}
      </div>
      {pending && (
        <div className="fb-comment">
          <input
            className="fb-input"
            placeholder="Add a note (optional)"
            value={comment}
            maxLength={500}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !busy) send(pending); }}
          />
          <button className="fb-send" type="button" disabled={busy} onClick={() => send(pending)}>
            {busy ? 'Saving…' : 'Send'}
          </button>
        </div>
      )}
      {err && <span className="fb-err">{err}</span>}
    </div>
  );
}


function ArticleHeader({ type, date, title, summary, body, metaRight }: {
  type: string; date: string; title: string; summary?: string; body?: string; metaRight: string;
}) {
  const mins = Math.max(1, Math.round(String(body || '').split(/\s+/).filter(Boolean).length / 220));
  return (
    <>
      <Link className="fd-back" to="/">← Back to Feed</Link>
      <p className="fd-kicker"><span>{type}</span><em>{date}</em></p>
      <h1 className="fd-title detail">{title}</h1>
      {summary ? <p className="fd-summary">{summary}</p> : null}
      <span className="fd-accent" aria-hidden="true" />
      <p className="fd-readmeta">
        <span aria-hidden="true">◷</span><span>{mins} min read</span><i />
        <span aria-hidden="true">✦</span><span>{metaRight}</span>
      </p>
      <hr className="fd-rule" />
    </>
  );
}

export function NotePage() {
  const { slug } = useParams();
  const nav = useNavigate();
  const [working, setWorking] = useState(false);
  const [workErr, setWorkErr] = useState('');
  const [remote, setRemote] = React.useState<any>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!slug) return;
    let alive = true;
    setRemote(null); setFailed(false);
    fetch(`/api/v1/dispatches/${encodeURIComponent(slug)}`, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => { if (alive) setRemote(d.dispatch || null); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [slug]);
  const note = remote ? {
    slug: remote.slug, title: remote.title, description: remote.summary,
    category: (Array.isArray(remote.tags) && remote.tags[0]) || 'Dispatch',
    pubDate: remote.published_at || remote.created_at, body: remote.content || '', minutes: remote.minutes,
  } : null;
  const { saved, toggle } = useSaved();
  const workOnThis = async () => {
    if (!note || working) return;
    setWorking(true); setWorkErr('');
    try {
      const id = await startWorkFromSource({
        type: 'note', ref: note.slug, title: note.title,
        url: `https://orbit.notesfromtheloop.com/notes/${note.slug}`,
        snapshot: `${note.description || ''}\n\n${note.body || ''}`,
        summary: note.description || '',
      });
      nav(`/work/${id}`);
    } catch (e: any) { setWorkErr(e.message); } finally { setWorking(false); }
  };
  if (!note) return <div className="wrap"><p className="empty">{failed ? 'Dispatch not found.' : 'Loading dispatch…'}</p></div>;
  return (
    <article className="fd-wrap fd-article">
      <ArticleHeader
        type={note.category || 'Dispatch'} date={fmtDate(note.pubDate)} title={note.title}
        summary={note.description} body={note.body} metaRight={note.category || 'Note'}
      />
      <Markdown body={note.body} className="fd-body" />
      <div className="article-foot">
        <button className={`save-btn${saved.has(note.slug) ? ' is-saved' : ''}`} aria-pressed={saved.has(note.slug)} onClick={() => toggle(note.slug)}>{saved.has(note.slug) ? 'Saved' : 'Save for later'}</button>
        <button className="work-on" type="button" onClick={workOnThis} disabled={working}>{working ? 'Starting…' : 'Work on this →'}</button>
        {workErr && <span className="work-err">{workErr}</span>}
      </div>
      <NoteFeedback slug={note.slug} />
    </article>
  );
}

export function ReportPage() {
  const { slug } = useParams();
  // Reports are dispatches too: same workspace-scoped read, same not-found honesty.
  const [remote, setRemote] = React.useState<any>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!slug) return;
    let alive = true;
    setRemote(null); setFailed(false);
    fetch(`/api/v1/dispatches/${encodeURIComponent(slug)}`, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => { if (alive) setRemote(d.dispatch || null); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [slug]);
  if (!slug) return <div className="wrap"><p className="empty">Open a report from the Feed.</p></div>;
  if (!remote) return <div className="wrap"><p className="empty">{failed ? 'Report not found.' : 'Loading report…'}</p></div>;
  const report = {
    title: remote.title, description: remote.summary, body: remote.content || '',
    pubDate: remote.published_at || remote.created_at,
  };
  return (
    <article className="fd-wrap fd-article">
      <ArticleHeader
        type="Daily Report" date={fmtDate(report.pubDate)} title={report.title}
        summary={report.description || ''}
        body={report.body} metaRight="Daily summary"
      />
      <Markdown body={report.body} className="fd-body" />
    </article>
  );
}
