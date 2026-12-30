import React from 'react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { feedRows, sortFeed, provenanceBadge, isExternal, isDailyReportDispatch, noteHref } from '../feed-provenance';
import { FeedbackControl } from '../feedback';
import { targetFromFeedRow } from '../feedback-model.js';
import { startWorkFromSource } from './Work';
import { Markdown, fmtDate, useSaved } from '../lib';
import { CopyId } from '../copy-id';
import { appUrl } from '../appOrigin';
import { recordDispatchRead } from '../dispatch-read';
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

// Feed is deliberately dispatch-only. A dispatch exists because an agent (or a
// person) intentionally published a finding; a Work session's existence, state
// change or waiting-for-attention flag is not a Feed item. Work is its own
// destination (with its nav badge), so do not reintroduce a Work block here.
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
      <div className="fd-list">
        {loading ? <p className="empty">Loading…</p> : null}
        {!loading && items.length === 0 ? (
          <p className="empty">
            Nothing here yet. Your agent puts reports, findings and updates here as it finishes
            work. Your Daily Report arrives here each morning — <Link to="/tracking/new">add something to track</Link> and
            it will start tomorrow.
          </p>
        ) : null}
        {items.map((n: any) => {
          const badge = provenanceBadge(n);
          return (
            <div className="fd-item" key={n.slug}>
              <Link className="fd-item-link" to={noteHref(n)}>
                <p className="fd-meta">
                  <span>{n.category || 'Update'}</span>
                  <em>{fmtDate(n.pubDate)}</em>
                  {badge ? <span className={`fd-src${isExternal(n) ? ' is-external' : ''}`}>{badge}</span> : null}
                </p>
                <h2 className="fd-title">{n.title}</h2>
                {(n.description || n.summary) ? <p className="fd-excerpt">{n.description || n.summary}</p> : null}
                {n.minutes && !isDailyReportDispatch(n) ? <span className="fd-time">{n.minutes} min read</span> : null}
              </Link>
              {/* Reading, not grading: quiet marks under the excerpt. */}
              <FeedbackControl
                target={targetFromFeedRow(n)}
                label={`Feedback on ${n.title}`}
                variant="quiet"
                className="fb--feed"
              />
              {/* The canonical dispatch object id, copyable without showing it. */}
              <CopyId id={n.id} kind="dispatch" className="copyid--feed-row" />
            </div>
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
      rows.map((n: any) => <Link className="feed-item" key={n.slug} to={noteHref(n)}>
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
        <Link to={noteHref(n)}><h2 className="feed-title">{n.title}</h2>
          <div className="feed-meta"><span>{fmtDate(n.pubDate)} <span className="sep">·</span> {n.category || 'Note'}</span></div></Link>
        <button className="save-btn is-saved" onClick={() => toggle(n.slug)}>Remove</button></div>)}
  </div></div>;
}


function ArticleHeader({ type, date, title, summary, body, metaRight, objectId }: {
  type: string; date: string; title: string; summary?: string; body?: string; metaRight: string;
  objectId?: string | null;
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
        <span aria-hidden="true">✦</span><span>{metaRight}</span><i />
        <CopyId id={objectId} kind="dispatch" className="copyid--meta" />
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
      .then((d) => {
        if (!alive) return;
        setRemote(d.dispatch || null);
        // A published Dispatch opened in the Feed is one human read (once per session).
        if (d.dispatch?.id) recordDispatchRead(d.dispatch.id);
      })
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
        url: appUrl(`/notes/${note.slug}`),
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
        objectId={remote?.id || null}
      />
      <Markdown body={note.body} className="fd-body" />
      <div className="article-foot">
        <button className={`save-btn${saved.has(note.slug) ? ' is-saved' : ''}`} aria-pressed={saved.has(note.slug)} onClick={() => toggle(note.slug)}>{saved.has(note.slug) ? 'Saved' : 'Save for later'}</button>
        <button className="work-on" type="button" onClick={workOnThis} disabled={working}>{working ? 'Starting…' : 'Work on this →'}</button>
        {workErr && <span className="work-err">{workErr}</span>}
      </div>
      <FeedbackControl
        target={{ objectId: remote.id, revisionId: remote.currentRevisionId, contentHash: remote.content_hash }}
        label="Feedback on this dispatch"
      />
    </article>
  );
}

export function ReportPage({ slug: slugProp }: { slug?: string } = {}) {
  const params = useParams();
  const slug = slugProp ?? params.slug;
  // Reports are dispatches too: same workspace-scoped read, same not-found honesty.
  const [remote, setRemote] = React.useState<any>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!slug) return;
    let alive = true;
    setRemote(null); setFailed(false);
    fetch(`/api/v1/dispatches/${encodeURIComponent(slug)}`, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        if (!alive) return;
        setRemote(d.dispatch || null);
        // Reports are Dispatches too: opening one is a read in the same session unit.
        if (d.dispatch?.id) recordDispatchRead(d.dispatch.id);
      })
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
        objectId={remote?.id || null}
      />
      <Markdown body={report.body} className="fd-body" />
    </article>
  );
}
