import React from 'react';
import { Link, NavLink, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ArtifactState, Action, Asset, Review, Revision, artifactFilesApi, ArtifactAttachment } from '../api';
import { Markdown, fmtDateTime, fmtDate, esc, stripDuplicateTitle } from '../lib';
import AttachmentPicker from '../components/AttachmentPicker';
import { FileGlyph, fmtBytes, kindLabel } from '../files-common';
import { RetrievableImage } from '../retrieval';
import { startWorkFromSource, useWorkflowCatalog } from './Work';
import { CopyId } from '../copy-id';
import NavMenu from '../components/NavMenu';
import { ChatTurn, ChatComposer, ChatStatus } from '../chat-ui';
import { WorkBadge } from '../components/PrimaryNav';
import { appUrl } from '../appOrigin';

const TERMINAL = ['completed', 'failed', 'stale', 'cancelled'];
// Labels for revisions created before the workspace catalog existed. Rendering is
// history-only; selection comes from the workspace's own catalog.
const WF_LABELS: Record<string, string> = {
  'blog-author': 'Blog author', 'blog-critic': 'Blog critic', 'seo-retrofit': 'SEO retrofit',
  'signup-retrofit': 'Sign-up retrofit', 'generate-masthead': 'Generate masthead',
  'publish-post': 'Publish blog post', '': 'Feedback only',
};
const wfLabel = (id: string) => WF_LABELS[id]
  || (id ? id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Feedback only');
const draftKey = (id: string) => `orbit:draft:${id}`;
const wfKey = (id: string) => `orbit:workflow:${id}`;

function splitBlocks(md: string): string[] {
  const out: string[] = []; let buf: string[] = []; let fence = false;
  for (const line of String(md || '').split(/\r?\n/)) {
    if (/^```/.test(line.trim())) fence = !fence;
    if (!fence && !line.trim()) { if (buf.length) { out.push(buf.join('\n')); buf = []; } continue; }
    buf.push(line);
  }
  if (buf.length) out.push(buf.join('\n'));
  return out;
}

function frontMatter(md: string) {
  const m = String(md || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return [];
  return m[1].split(/\r?\n/).map((line) => {
    const hit = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
    return hit ? [hit[1], hit[2].replace(/^['"]|['"]$/g, '')] : null;
  }).filter(Boolean) as [string, string][];
}

function diffLines(prev: string, cur: string) {
  const a = String(prev || '').split('\n'), b = String(cur || '').split('\n');
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops: [' ' | '-' | '+', string][] = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i++; }
    else { ops.push(['+', b[j]]); j++; }
  }
  while (i < n) ops.push(['-', a[i++]]);
  while (j < m) ops.push(['+', b[j++]]);
  return ops;
}

function NoteEditor({ review, finding, onSaved }: { review: Review; finding: any; onSaved: () => void }) {
  const [text, setText] = React.useState(review.notes?.[finding.id] || '');
  const [state, setState] = React.useState('');
  React.useEffect(() => setText(review.notes?.[finding.id] || ''), [review.id, finding.id]);
  const save = async () => {
    setState('Saving…');
    try {
      await api(`/reviews/${review.id}/findings/${finding.id}/note`, {
        method: text.trim() ? 'PUT' : 'DELETE', body: JSON.stringify({ note: text }),
      });
      setState('Saved'); onSaved();
    } catch (e: any) { setState(`Failed: ${e.message}`); }
  };
  return <div className="notewrap"><textarea rows={1} placeholder="Add a note about this finding…" value={text}
    onChange={(e) => setText(e.target.value)} /><div className="nrow"><span className="nstat">{state}</span>
    <span className="spacer" /><button type="button" className="primary" onClick={save}>Save note</button></div></div>;
}

function FindingCard({ review, finding, order, extras, onSaved }: any) {
  const [open, setOpen] = React.useState(true);
  const quote = (finding.anchors || []).find((a: any) => a.exact)?.exact || '';
  return <div className={`find${open ? ' open' : ''}`} id={`find-${finding.id}`} data-fid={finding.id}>
    <button className="find-head" type="button" onClick={() => setOpen(!open)}>
      <span className="find-num">{order[finding.id] || '•'}</span>
      <span className="find-cat">{finding.category}</span><span className="find-chev">⌄</span>
    </button>
    <div className="find-body">
      <p className="find-sum">{finding.summary}</p>
      {finding.explanation && <p className="find-exp">{finding.explanation}</p>}
      {quote && <p className="find-quote">{quote}</p>}
      {extras?.length > 0 && <p className="find-quote">Also anchored to {extras.length} other passage{extras.length > 1 ? 's' : ''}.</p>}
      <NoteEditor review={review} finding={finding} onSaved={onSaved} />
    </div>
  </div>;
}

function DiffView({ prev, cur }: { prev: string; cur: string }) {
  const ops = React.useMemo(() => diffLines(prev, cur), [prev, cur]);
  const edits = ops.filter(([t]) => t !== ' ').length;
  if (!edits) return <div className="diffwrap"><div className="dl empty">No line changes between these revisions.</div></div>;
  return <div className="diffwrap">{ops.map(([t, line], i) => (
    <div key={i} className={`dl${t === '-' ? ' del' : t === '+' ? ' ins' : ''}`}>
      <span className="g">{t === ' ' ? '' : t === '-' ? '−' : '+'}</span><span className="t">{line || '\u00a0'}</span>
    </div>))}</div>;
}

function Critique({ markdown, review, loading, onSaved }: any) {
  const blocks = React.useMemo(() => splitBlocks(markdown), [markdown]);
  const ref = React.useRef<HTMLDivElement>(null);
  const findings = review?.findings || [];
  const order: Record<string, number> = {}; findings.forEach((f: any, i: number) => { order[f.id] = i + 1; });
  const anchorBlock = (f: any) => {
    for (const a of f.anchors || []) {
      if (typeof a.blockIndex === 'number' && a.blockIndex >= 0 && a.blockIndex < blocks.length) return a.blockIndex;
      if (a.exact) { const idx = blocks.findIndex((b) => b.includes(a.exact)); if (idx >= 0) return idx; }
    }
    return -1;
  };
  const first: Record<number, any> = {};
  findings.forEach((f: any) => { const b = anchorBlock(f); if (b >= 0 && first[b] === undefined) first[b] = f; });
  React.useEffect(() => {
    if (!ref.current) return;
    findings.forEach((f: any) => {
      const a = (f.anchors || []).find((x: any) => x.exact);
      if (!a) return;
      const walker = document.createTreeWalker(ref.current!, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const idx = (node.textContent || '').indexOf(a.exact);
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx); range.setEnd(node, idx + a.exact.length);
          const mark = document.createElement('mark'); mark.className = 'hit'; mark.title = f.category || 'finding';
          try { range.surroundContents(mark); } catch {}
          break;
        }
      }
    });
  }, [markdown, review?.id]);
  if (loading) return <p className="empty">Loading critique…</p>;
  if (!review) return <div className="crit-more">No critique for this revision.</div>;
  const unanchored = findings.filter((f: any) => anchorBlock(f) < 0);
  return <div ref={ref}><p className="find-sum" style={{ marginBottom: 12 }}>{review.summary}</p>
    {blocks.map((block, i) => <React.Fragment key={i}>
      <div className={`blk${first[i] ? ' flag' : ''}`}><Markdown body={block} /></div>
      {first[i] && <FindingCard review={review} finding={first[i]} order={order} extras={[]} onSaved={onSaved} />}
    </React.Fragment>)}
    {unanchored.length > 0 && <div className="crit-more"><b>Not anchored to a passage</b>
      {unanchored.map((f: any) => <FindingCard key={f.id} review={review} finding={f} order={order} extras={[]} onSaved={onSaved} />)}</div>}
  </div>;
}

function attFileRec(filename: string, file_kind: any, mime = ''): any {
  return {
    kind: 'file', id: '', filename, file_kind, mime, size: 0, text: false, folder_id: null, path: '',
    content_hash: '', etag: '', current_version_id: null, current_version: null, artifact_id: null,
    position: 0, created_at: '', updated_at: '',
  };
}

export default function ArtifactDetail() {
  const { id = '' } = useParams();
  const loc = useLocation();
  // Where the reader came from (tab + scroll), so the menu returns them there.
  const backTo = (loc.state as any)?.from || '/artifacts';
  const backLabel = 'All artifacts';
  const nav = useNavigate();
  const qc = useQueryClient();
  const [workBusy, setWorkBusy] = React.useState(false);
  const [workErr, setWorkErr] = React.useState('');
  const workOnThis = async (title: string, markdown: string) => {
    if (workBusy) return;
    setWorkBusy(true); setWorkErr('');
    try {
      const workId = await startWorkFromSource({
        type: 'artifact', ref: id, title,
        url: appUrl(`/artifacts/${id}`),
        snapshot: markdown, summary: `Artifact: ${title}`,
      });
      nav(`/work/${workId}`);
    } catch (e: any) { setWorkErr(e.message); } finally { setWorkBusy(false); }
  };
  const [mode, setMode] = React.useState<'read' | 'diff' | 'critique'>('read');
  const [selectedRevId, setSelectedRevId] = React.useState<string | null>(null);
  const [text, setText] = React.useState(() => sessionStorage.getItem(draftKey(id)) || '');
  const [workflow, setWorkflow] = React.useState(() => sessionStorage.getItem(wfKey(id)) || '');
  const [actionId, setActionId] = React.useState<string | null>(null);
  const [lastAction, setLastAction] = React.useState<Action | null>(null);
  const [dismissedActionId, setDismissedActionId] = React.useState<string | null>(null);
  const [convoOpen, setConvoOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  const [now, setNow] = React.useState(Date.now());
  const applied = React.useRef<string | null>(null);
  // The last submission, kept so Retry re-opens the same server request (same
  // idempotency key) instead of appending a second copy of the message.
  const lastSubmitRef = React.useRef<{
    idempotencyKey: string; text: string; kind: 'feedback' | 'workflow';
    workflow: string; imageIds: string[]; fileIds: string[]; baseRevisionId: string;
  } | null>(null);
  // Card 07: the attachment picker replaces the hidden <input>. It uploads new
  // files into the artifact's canonical folder and reuses existing Orbit files.
  const [picker, setPicker] = React.useState<'attach' | 'masthead' | null>(null);
  const [trayOpen, setTrayOpen] = React.useState(false);
  const [mastheadOpen, setMastheadOpen] = React.useState(false);
  const convoListRef = React.useRef<HTMLDivElement | null>(null);
  const composerRef = React.useRef<HTMLTextAreaElement | null>(null);
  const state = useQuery({ queryKey: ['artifact', id], queryFn: () => api(`/artifacts/${encodeURIComponent(id)}`) as Promise<ArtifactState>, retry: 2 });
  React.useEffect(() => {
    document.body.classList.add('artifact-body');
    return () => document.body.classList.remove('artifact-body');
  }, []);

  // Keyboard inset (iOS visualViewport) for the conversation modal.
  React.useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    const onViewport = () => {
      const height = vv ? vv.height : window.innerHeight;
      const offset = vv ? vv.offsetTop : 0;
      root.style.setProperty('--kb', Math.max(0, window.innerHeight - height - offset) + 'px');
    };
    onViewport();
    vv?.addEventListener('resize', onViewport);
    vv?.addEventListener('scroll', onViewport);
    window.addEventListener('resize', onViewport);
    return () => {
      vv?.removeEventListener('resize', onViewport);
      vv?.removeEventListener('scroll', onViewport);
      window.removeEventListener('resize', onViewport);
      root.style.removeProperty('--kb');
    };
  }, []);

  // Scroll lock while the conversation modal is open; restore the artifact position on close.
  React.useEffect(() => {
    if (!convoOpen) return;
    const y = window.scrollY;
    const body = document.body;
    const prev = { position: body.style.position, top: body.style.top, width: body.style.width };
    body.style.position = 'fixed'; body.style.top = `-${y}px`; body.style.width = '100%';
    const el = convoListRef.current;
    requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight; });
    return () => {
      body.style.position = prev.position; body.style.top = prev.top; body.style.width = prev.width;
      window.scrollTo(0, y);
    };
  }, [convoOpen]);

  React.useEffect(() => {
    const t = setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
    return () => clearTimeout(t);
  }, [convoOpen, mode, text, workflow]);
  React.useEffect(() => {
    if (!convoOpen) return;
    const el = convoListRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [convoOpen, state.data?.events?.length, busy, lastAction?.status]);
  // Composer grows from one line as the message gets longer, capped before it eats the modal.
  React.useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(38, el.scrollHeight))}px`;
  }, [text, convoOpen]);
  React.useEffect(() => { sessionStorage.setItem(draftKey(id), text); }, [id, text]);
  React.useEffect(() => { sessionStorage.setItem(wfKey(id), workflow); }, [id, workflow]);
  React.useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);

  const s = state.data;
  // Discovered artifact workflows (installed skills that opt in). Static ids stay
  // as a fallback for historical revisions created before discovery existed.
  const artifactWfs = useWorkflowCatalog('artifact');
  const labelFor = (id: string) => artifactWfs.find((wf) => wf.skill === id)?.label || wfLabel(id);
  const workflowIds = React.useMemo(() => {
    const fromServer = Object.keys((s as any)?.workflowResultKinds || {});
    const catalog = artifactWfs.map((wf) => wf.skill);
    // Workspace catalog first, then anything the server still resolves for history.
    // No global default: an empty workspace shows "Feedback only" rather than
    // opening on someone else's blog workflow (D5).
    const base = [...catalog, ...fromServer.filter((x) => !catalog.includes(x))];
    return [...base, ''];
  }, [s, artifactWfs]);
  // Conversation timeline: persisted messages and persisted revision events, merged by
  // timestamp. Ids are stable, so polling/refresh cannot duplicate an event.
  const timeline = React.useMemo(() => {
    type Item = { kind: 'msg' | 'rev'; id: string; at: string; role?: string; text?: string; revId?: string; num?: number; requestId?: string };
    const items: Item[] = [];
    for (const e of (s?.events || [])) items.push({ kind: 'msg', id: e.id, at: e.created_at || '', role: e.role, text: e.text, requestId: e.request_id || undefined });
    for (const r of (s?.revisions || [])) items.push({ kind: 'rev', id: `rev-event-${r.id}`, at: r.created_at || '', revId: r.id, num: r.number });
    return items.sort((a, b) => {
      if (a.at !== b.at) return a.at.localeCompare(b.at);
      // Same millisecond: keep messages in arrival order, and put a revision that
      // shares the timestamp after the message that prompted it.
      if (a.kind !== b.kind) return a.kind === 'rev' ? 1 : -1;
      return 0;
    });
  }, [s]);
  const relTime = (iso?: string) => {
    if (!iso) return '';
    const t = +new Date(iso);
    if (!t) return '';
    const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return fmtDate(iso);
  };
  const revisions = React.useMemo(() => [...(s?.revisions || [])].sort((a, b) => a.number - b.number), [s]);
  const currentId = s?.currentRevisionId || '';
  const revId = selectedRevId || currentId;
  const revQuery = useQuery({
    queryKey: ['revision', id, revId], enabled: !!revId,
    queryFn: () => api(`/revisions/${encodeURIComponent(revId)}`) as Promise<any>,
  });
  const markdown: string = revQuery.data?.content || '';
  const selected = revisions.find((r) => r.id === revId);
  const currentNumber = s?.currentNumber || 0;
  const prevRev = revisions.find((r) => r.number === (selected?.number || 0) - 1);
  const prevQuery = useQuery({
    queryKey: ['revision', id, prevRev?.id], enabled: !!prevRev,
    queryFn: () => api(`/revisions/${encodeURIComponent(prevRev!.id)}`) as Promise<any>,
  });
  const reviewSummary = React.useMemo(() => {
    const list = [...(s?.reviews || [])].filter((r) => r.targetRevisionId === revId);
    return (list[0] || (s?.reviews || [])[0] || null) as any;
  }, [s, revId]);
  const reviewQuery = useQuery({
    queryKey: ['review', reviewSummary?.id], enabled: !!reviewSummary?.id,
    queryFn: () => api(`/reviews/${encodeURIComponent(reviewSummary!.id)}`) as Promise<{ review: Review }>,
  });
  const action = useQuery({
    queryKey: ['action', actionId], enabled: !!actionId,
    queryFn: () => api(`/agent/actions/${encodeURIComponent(actionId!)}`) as Promise<{ action: Action }>,
    refetchInterval: (q) => { const a = q.state.data?.action; return a && TERMINAL.includes(a.status) ? false : 1200; },
    refetchIntervalInBackground: true, retry: 4,
  });

  React.useEffect(() => {
    const a = action.data?.action; if (!a) return;
    if (!TERMINAL.includes(a.status)) { setLastAction(a); return; }
    if (applied.current === a.id) return;
    applied.current = a.id; setLastAction(a); setActionId(null);
    if (s && a.article_id === s.article.id) {
      (async () => {
        await qc.invalidateQueries({ queryKey: ['artifact', id] });
        await qc.refetchQueries({ queryKey: ['artifact', id] });
        if (a.result_kind === 'review') setMode('critique');
        else if (a.revision_id) { setMode('diff'); setSelectedRevId(null); }
      })();
      setBusy(false);
    } else setBusy(false);
  }, [action.data]);

  if (state.isLoading) return <div className="wrap"><p className="empty">Loading artifact…</p></div>;
  if (state.error || !s) return <div className="wrap"><p className="empty">Could not load artifact.</p></div>;

  const persistedFailure = [lastAction, s.lastRequest].find((a) => a && a.id !== dismissedActionId && (a.status === 'failed' || a.status === 'stale')) || null;
  const active = (actionId ? action.data?.action : null)
    || (s.activeRequest && !TERMINAL.includes(s.activeRequest.status) ? s.activeRequest : null)
    || persistedFailure;
  const isCurrent = revId === currentId;
  const fm = frontMatter(markdown);
  const bodyMarkdown = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  // The page prints the title as its heading; a body that opens with the same H1
  // would print it twice (D02). Presentation only — the revision is untouched.
  const readMarkdown = stripDuplicateTitle(markdown, s.article.title);
  const wordCount = bodyMarkdown.trim() ? bodyMarkdown.trim().split(/\s+/).length : 0;
  const send = async (retry = false) => {
    if (busy) return;
    // Retry re-opens the request that failed. After a reload the in-memory copy is
    // gone, so the persisted action (its idempotency key, text and attached
    // images) is the fallback — never a brand-new key.
    const persisted = retry && active ? {
      idempotencyKey: active.idempotency_key || '',
      text: active.text || '',
      kind: (active.kind === 'workflow' ? 'workflow' : 'feedback') as 'feedback' | 'workflow',
      workflow: active.workflow || '',
      imageIds: (s?.files || []).filter((a) => a.request_id === active.id && !a.file_id).map((a) => a.legacy_asset_id || a.id),
      fileIds: (s?.files || []).filter((a) => a.request_id === active.id && a.file_id).map((a) => a.id),
      baseRevisionId: active.base_revision_id || '',
    } : null;
    const prior = retry ? (lastSubmitRef.current || persisted) : null;
    if (retry && (!prior || !prior.idempotencyKey)) { setNotice('Nothing to retry.'); return; }
    const useWorkflow = prior ? prior.kind === 'workflow' : !!workflow;
    const messageText = prior ? prior.text : text;
    if (!useWorkflow && !messageText.trim()) { setNotice('Write feedback or pick a workflow.'); return; }
    if (!isCurrent) { setNotice('Viewing an older revision — switch to the current one to submit.'); return; }
    setBusy(true); setNotice(''); setDismissedActionId(null);
    let fresh = s;
    try { fresh = await api(`/artifacts/${encodeURIComponent(id)}`) as ArtifactState; qc.setQueryData(['artifact', id], fresh); }
    catch (e: any) { setBusy(false); setNotice(`Could not refresh: ${e.message}`); return; }
    const payload = {
      articleId: id, baseRevisionId: prior ? (prior.baseRevisionId || fresh.currentRevisionId) : fresh.currentRevisionId,
      text: prior ? prior.text : text,
      kind: useWorkflow ? 'workflow' : 'feedback',
      workflow: useWorkflow ? (prior ? prior.workflow : workflow) : undefined,
      idempotencyKey: prior ? prior.idempotencyKey : crypto.randomUUID(),
      // Legacy asset-backed images go through imageIds (asset ids); every
      // file-backed attachment (any type) goes through fileIds (attachment ids).
      imageIds: prior ? prior.imageIds
        : (fresh.files || []).filter((a) => !a.request_id && !a.file_id).map((a) => a.legacy_asset_id || a.id),
      fileIds: prior ? prior.fileIds
        : (fresh.files || []).filter((a) => !a.request_id && a.file_id).map((a) => a.id),
    };
    if (!retry) {
      lastSubmitRef.current = {
        idempotencyKey: payload.idempotencyKey, text: payload.text,
        kind: payload.kind as 'feedback' | 'workflow', workflow: payload.workflow || '',
        imageIds: payload.imageIds, fileIds: payload.fileIds, baseRevisionId: payload.baseRevisionId,
      };
    }
    try {
      const res: any = await api(`/artifacts/${encodeURIComponent(id)}/feedback`, { method: 'POST', body: JSON.stringify(payload) });
      // The feedback is persisted before this response, so read the conversation
      // back now: the person's exact words appear immediately, not only after the
      // agent finishes. A retry returns the same request id, so this cannot duplicate.
      try {
        const after = await api(`/artifacts/${encodeURIComponent(id)}`) as ArtifactState;
        qc.setQueryData(['artifact', id], after);
      } catch { /* the action poll below still reconciles */ }
      if (res.requestId) { setActionId(res.requestId); setConvoOpen(true); }
      if (!retry) setText('');
    } catch (e: any) {
      setBusy(false); setNotice(e.message === 'stale_base' ? 'A newer revision exists — reloading.' : `Submit failed: ${e.message}`);
      if (e.message === 'stale_base') qc.invalidateQueries({ queryKey: ['artifact', id] });
    }
  };
  // Card 07 attachment actions. `fileRef` is the file id when the relationship is
  // backed by a file; a pre-migration legacy asset is addressed by its asset id
  // (and only that legacy row can be removed the old way).
  const refreshArtifact = () => qc.invalidateQueries({ queryKey: ['artifact', id] });
  const patchAttachment = async (fileRef: string, patch: { include?: boolean; state?: 'active' | 'candidate' | 'historical' }) => {
    try {
      await artifactFilesApi.patch(id, fileRef, patch);
      await refreshArtifact();
    } catch (e: any) { setNotice(`Attachment: ${e.message}`); }
  };
  const detachAttachment = async (fileRef: string, legacyUnbackfilled: boolean) => {
    try {
      if (legacyUnbackfilled) await api(`/images/${encodeURIComponent(fileRef)}`, { method: 'DELETE' });
      else await artifactFilesApi.detach(id, fileRef);
      await refreshArtifact();
    } catch (e: any) { setNotice(`Remove failed: ${e.message}`); }
  };
  const useMasthead = async (fileRef: string, legacyUnbackfilled: boolean) => {
    try {
      if (legacyUnbackfilled) {
        await api(`/artifacts/${encodeURIComponent(id)}/masthead`, { method: 'POST', body: JSON.stringify({ assetId: fileRef }) });
      } else {
        await artifactFilesApi.patch(id, fileRef, { state: 'active' });
      }
      setNotice('Masthead updated');
      await qc.refetchQueries({ queryKey: ['artifact', id] });
    } catch (e: any) { setNotice(`Masthead: ${e.message}`); }
  };
  const onPickerAttach = async (_count: number) => {
    setTrayOpen(true);
    await qc.invalidateQueries({ queryKey: ['artifact', id] });
  };
  const downloadMarkdown = () => {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (s.article.title || 'artifact').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.md';
    a.click(); URL.revokeObjectURL(a.href);
  };
  const copyMarkdown = async () => {
    try { await navigator.clipboard.writeText(markdown); setNotice('Markdown copied'); }
    catch { setNotice('Copy failed'); }
  };
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(location.href); setNotice('Link copied'); }
    catch { setNotice('Copy failed'); }
  };
  const shareArtifact = async () => {
    const url = location.href;
    if (navigator.share) { try { await navigator.share({ title: s.article.title, url }); } catch {} }
    else { try { await navigator.clipboard.writeText(url); setNotice('Link copied'); } catch {} }
  };
  const toggleClosed = async () => {
    setWorkErr('');
    try {
      await api(`/artifacts/${encodeURIComponent(id)}/close`, {
        method: 'POST',
        body: JSON.stringify({ closed: !s.article.closed_at }),
      });
      qc.invalidateQueries({ queryKey: ['artifact', id] });
      qc.invalidateQueries({ queryKey: ['artifacts'] });
    } catch (e: any) {
      setWorkErr(`Could not ${s.article.closed_at ? 'reopen' : 'close'}: ${e.message}`);
    }
  };
  const artifactActions = [
    { label: s.article.closed_at ? 'Reopen artifact' : 'Close artifact', run: toggleClosed },
    { label: 'Work on this artifact', run: () => workOnThis(s.article.title, markdown) },
    { label: 'Copy link', run: copyLink },
    { label: 'Share', run: shareArtifact },
    { label: 'Download', run: downloadMarkdown },
  ];
  // Unified attachment view for the tray: non-cover relationships first, then
  // cover candidates. Every row is addressed by its file ref (file id when the
  // relationship is file-backed; a pre-migration legacy asset by its asset id).
  const artifactFiles: ArtifactAttachment[] = ((s as any).files || []) as ArtifactAttachment[];
  const coverCandidates: Asset[] = ((s as any).mastheadCandidates || []) as Asset[];
  type TrayView = {
    key: string; filename: string; url: string; isImage: boolean; kind: ArtifactAttachment['file_kind'];
    size: number; includeFlag: number; cover: boolean; coverState?: string | null;
    fileRef: string; legacyUnbackfilled: boolean; fileDeleted: boolean;
  };
  const trayView: TrayView[] = [
    ...artifactFiles.map((a) => ({
      key: a.id, filename: a.filename, url: a.url || '', isImage: a.file_kind === 'image',
      kind: a.file_kind, size: a.size, includeFlag: a.include_flag, cover: false, coverState: null,
      fileRef: a.file_id || a.legacy_asset_id || a.id, legacyUnbackfilled: Boolean(a.legacy),
      fileDeleted: a.file_deleted,
    })),
    ...coverCandidates.map((c: any) => ({
      key: `cover-${c.attachment_id || c.id}`, filename: c.filename,
      url: c.url || `/api/v1/images/${c.id}`, isImage: true, kind: 'image' as const,
      size: c.size, includeFlag: 0, cover: true, coverState: c.state || null,
      fileRef: c.file_id || c.legacy_asset_id || c.id, legacyUnbackfilled: !c.attachment_id,
      fileDeleted: false,
    })),
  ];
  const tray = trayView;
  const currentMastheadRef = s.masthead
    ? ((s.masthead as any).file_id || (s.masthead as any).legacy_asset_id || s.masthead.id)
    : null;
  const elapsed = active ? Math.max(0, Math.round((now - +new Date(active.claimed_at || active.created_at || now)) / 1000)) : 0;
  const statusView = (() => {
    if (active && !TERMINAL.includes(active.status)) {
      if (active.status === 'pending') return { cls: 'working', text: 'Queued — waiting for pickup', timing: '' };
      if (active.status === 'claimed') return { cls: 'working', text: 'Agent starting…', timing: '' };
      if (active.status === 'working') return { cls: 'working', text: `Working on V${currentNumber}`, timing: `${elapsed}s` };
      return { cls: '', text: 'Submitted — waiting for pickup', timing: '' };
    }
    if (lastAction?.status === 'stale') return { cls: 'working', text: 'Retrying…', timing: '' };
    if (lastAction?.status === 'failed') return { cls: 'failed', text: 'Failed', timing: '' };
    return { cls: 'ready', text: 'Ready', timing: '' };
  })();

  return <div className={`artifact-page${convoOpen ? ' convo-open' : ''}`}>
    <header className="top"><div className="top-in">
      <div className="brandrow"><Link to="/" aria-label="Orbit home"><svg className="mark" viewBox="0 0 34 24" fill="none" aria-hidden="true"><ellipse cx="17" cy="12" rx="15" ry="6.4" stroke="#6D35C5" strokeWidth="1.5" transform="rotate(-18 17 12)"/><ellipse cx="17" cy="12" rx="10.5" ry="10" stroke="#72D7B8" strokeWidth="1.3"/><circle cx="17" cy="12" r="2.4" fill="#171619"/></svg></Link><span className="word">Orbit</span><NavMenu className="navmenu-mobile" actions={artifactActions} back={{ to: backTo, label: backLabel }} /><span className="private">Private</span></div>
      <div className="crumbs"><Link to="/artifacts">Artifacts</Link><span>/</span><b>{s.article.closed_at ? 'Closed' : 'Drafts'}</b>{s.article.closed_at && <span className="closed-pill">Closed</span>}</div>
      <div className="toolrow">
        <span className="revpill"><span>V{selected?.number || currentNumber}</span><span className="upd">· {fmtDate(selected?.created_at)}</span></span>
        <span className="spacer" />
        <select className="select" value={revId} onChange={(e) => { setSelectedRevId(e.target.value); setMode('read'); }}>
          {[...revisions].reverse().map((r) => <option key={r.id} value={r.id}>V{r.number}{r.id === currentId ? ' · current' : ''}</option>)}
        </select>
        <button className="iconbtn" type="button" title="Download Markdown" aria-label="Download Markdown" onClick={downloadMarkdown}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19h14"/></svg></button>
        <button className="iconbtn" type="button" title="Share" aria-label="Share" onClick={shareArtifact}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M12 15V4m0 0 4 4m-4-4L8 8M5 13v6h14v-6"/></svg></button>
        <button className="iconbtn" type="button" title="Copy Markdown" aria-label="Copy Markdown" onClick={copyMarkdown}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/></svg></button>
        <button className="work-on" type="button" title="Work on this" onClick={() => workOnThis(s.article.title, markdown)} disabled={workBusy}>{workBusy ? 'Starting…' : 'Work on this'}</button>
        {workErr && <span className="work-err">{workErr}</span>}
        <NavMenu className="navmenu-desktop" actions={artifactActions} back={{ to: backTo, label: backLabel }} />
      </div>
    </div></header>

    <main className="wrap">
      <h1 id="title">{s.article.title}</h1>
      <div className="metarow"><span className="chip">V{selected?.number || currentNumber}</span>
        <span>{fmtDateTime(selected?.created_at)}</span><span>{wordCount.toLocaleString()} words</span>
        <CopyId id={s.article.id} kind="artifact" className="copyid--artifact-head" /></div>
      {s.masthead && <figure className={`mhead${mastheadOpen ? ' open' : ''}`}>
        <button className="mhead-toggle" type="button" onClick={() => setMastheadOpen((v) => !v)} aria-expanded={mastheadOpen} aria-label={mastheadOpen ? 'Collapse masthead' : 'Expand masthead'}>
          <RetrievableImage src={(s.masthead as any).url || `/api/v1/images/${s.masthead.id}`} alt="Masthead" />
        </button>
        <figcaption><span className="mh-label">Current masthead</span>
          <span className="mh-meta">· {s.masthead.provider ? `generated with ${s.masthead.provider}` : s.masthead.filename}</span>
          <span className="spacer" />
          <button className="mh-btn" type="button" onClick={() => setPicker('masthead')}>Replace</button>
          <a className="mh-btn" href={(s.masthead as any).url || `/api/v1/images/${s.masthead.id}`} target="_blank" rel="noreferrer">View image</a>
        </figcaption>
      </figure>}
      {fm.length > 0 && <details className="front"><summary>Front matter</summary><div className="fm"><dl>
        {fm.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl></div></details>}
      <div className="modebar"><div className="modes">
        <button className={`mode${mode === 'read' ? ' on' : ''}`} onClick={() => setMode('read')} aria-selected={mode === 'read'}>Read</button>
        <button className={`mode${mode === 'diff' ? ' on' : ''}`} onClick={() => setMode('diff')} aria-selected={mode === 'diff'} disabled={!prevRev}>Diff</button>
        <button className={`mode${mode === 'critique' ? ' on' : ''}`} onClick={() => setMode('critique')} aria-selected={mode === 'critique'}>Critique</button>
      </div><span className="diffmeta">{mode === 'diff' && selected ? `V${selected.number - 1} → V${selected.number}` : ''}</span></div>
      <article id="article">
        {mode === 'read' && (revQuery.isLoading ? <p className="empty">Loading revision…</p> : <Markdown body={readMarkdown} />)}
        {mode === 'diff' && <DiffView prev={stripDuplicateTitle(prevQuery.data?.content || '', s.article.title)} cur={readMarkdown} />}
        {mode === 'critique' && <Critique markdown={readMarkdown} review={reviewQuery.data?.review} loading={reviewQuery.isLoading} onSaved={() => qc.invalidateQueries({ queryKey: ['review', reviewSummary?.id] })} />}
      </article>
    </main>

    {!convoOpen && (
      <button className="convo-fab" type="button" onClick={() => setConvoOpen(true)} aria-label="Open chat to give feedback or start a workflow">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 6.5h16v10H9l-4 4v-4H4z"/></svg>
        <span className="convo-fab-label">Chat{(s.events || []).length ? ` · ${(s.events || []).length}` : ''}</span>
      </button>
    )}

    {convoOpen && (
      <div className="convo-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) setConvoOpen(false); }}>
        <section className="convo" role="dialog" aria-modal="true" aria-labelledby="convo-title">
          <div className="convo-toprow">
            <span className="convo-grab" aria-hidden="true" />
            <button className="convo-close" type="button" onClick={() => setConvoOpen(false)} aria-label="Close conversation">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
            </button>
          </div>
          <header className="convo-head">
            <h2 id="convo-title">{s.article.title}</h2>
            <p className="convo-sub">Refine the artifact, plan next steps, and run a workflow.</p>
            <div className="convo-wf">
              <label htmlFor="convo-workflow">Workflow</label>
              <select id="convo-workflow" value={workflow} onChange={(e) => setWorkflow(e.target.value)} disabled={!!s.article.closed_at}>
                {workflowIds.map((wfId) => <option key={wfId || 'none'} value={wfId}>{labelFor(wfId)}</option>)}
              </select>
              <svg className="convo-wf-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </div>
          </header>
          <div className="convo-list" ref={convoListRef}>
            {timeline.map((it) => {
              if (it.kind === 'rev') {
                return <button key={it.id} type="button" className="rev-event"
                  onClick={() => { setConvoOpen(false); setSelectedRevId(it.revId!); setMode('read'); }}
                  aria-label={`View version ${it.num}`}>
                  <span className="rev-dot" aria-hidden="true" />V{it.num} created · {relTime(it.at)}
                </button>;
              }
              const mine = /human|user|owner/i.test(it.role || '');
              const atts = it.requestId ? artifactFiles.filter((a) => a.request_id === it.requestId) : [];
              return <ChatTurn key={it.id} role={mine ? 'user' : 'agent'}>
                {mine ? <p>{it.text}</p> : <Markdown body={it.text || ''} />}
                {atts.length > 0 && <div className="bubble-att">
                  {atts.map((a) => a.file_kind === 'image'
                    ? <a key={a.id} href={a.url || `/api/v1/images/${a.legacy_asset_id || a.id}`} target="_blank" rel="noreferrer" title={a.filename} aria-label={`Attachment ${a.filename}`}>
                        <RetrievableImage src={a.url || `/api/v1/images/${a.legacy_asset_id || a.id}`} alt={a.filename} loading="lazy" />
                      </a>
                    : <a key={a.id} className="att-chip" href={a.url || '#'} target="_blank" rel="noreferrer" title={a.filename} aria-label={`Attachment ${a.filename}`}>
                        <FileGlyph file={attFileRec(a.filename, a.file_kind, a.mime)} />
                        <span><b>{a.filename}</b><small>{kindLabel({ filename: a.filename, file_kind: a.file_kind, mime: a.mime })} · {fmtBytes(a.size)}</small></span>
                      </a>)}
                </div>}
              </ChatTurn>;
            })}
            {active && !TERMINAL.includes(active.status) && <div className="bubble them activity" aria-live="polite">
              <span className="pulse" aria-hidden="true" />
              <span>{active.status === 'pending' ? 'Queued — waiting for pickup'
                : active.status === 'claimed' ? 'Agent starting…'
                : active.status === 'working' ? `Drafting the update… ${elapsed}s`
                : 'Submitted — waiting for pickup'}</span>
            </div>}
            {active && TERMINAL.includes(active.status) && active.status === 'failed' && <div className="bubble them failed">
              {active.error || 'That run failed.'}
            </div>}
            {notice && <p className="convo-note">{notice}</p>}
          </div>
          <div className="convo-compose">
            {trayOpen && <div className={`tray att-tray${tray.length ? ' show' : ''}`} data-testid="attachment-tray">
              {tray.length === 0 && <p className="att-empty">No attachments yet — use + to add files.</p>}
              {tray.map((a) => <div key={a.key} className={`att-item${!a.cover && (!a.isImage || a.includeFlag === 0) ? ' off' : ''}`}
                title={a.filename} data-attachment={a.filename} data-role={a.cover ? 'cover' : (a.includeFlag ? 'include' : 'reference')}>
                <div className="att-item-media">
                  {a.isImage
                    ? <RetrievableImage className="att-item-img" src={a.url} alt={a.filename} loading="lazy" />
                    : <div className="att-item-doc"><FileGlyph file={attFileRec(a.filename, a.kind)} />
                        <small>{kindLabel({ filename: a.filename, file_kind: a.kind, mime: '' })}</small></div>}
                  <button type="button" className="thumb-remove" onClick={() => detachAttachment(a.fileRef, a.legacyUnbackfilled)}
                    aria-label={`Remove ${a.filename}`}>×</button>
                </div>
                <span className="att-item-name">{a.filename}</span>
                <div className="att-item-actions">
                  {a.cover ? (currentMastheadRef === a.fileRef
                    ? <span className="thumb-badge current">Current masthead</span>
                    : <button type="button" className="thumb-action" onClick={() => useMasthead(a.fileRef, a.legacyUnbackfilled)}>Set as masthead</button>)
                    : a.isImage
                      ? <label className="thumb-include"><input type="checkbox" checked={a.includeFlag !== 0}
                          onChange={() => patchAttachment(a.fileRef, { include: a.includeFlag === 0 })} /> Include in article</label>
                      : <span className="thumb-badge muted">Reference</span>}
                </div>
                {!a.cover && a.isImage && a.includeFlag === 0 && <span className="thumb-badge muted">Reference only</span>}
                {!a.cover && !a.isImage && <span className="att-meta">{fmtBytes(a.size)}</span>}
                {a.fileDeleted && <span className="thumb-badge muted">File deleted</span>}
              </div>)}
            </div>}
            <ChatComposer
              className="convo-chat"
              value={text}
              onChange={setText}
              onSend={() => send()}
              inputRef={composerRef}
              disabled={!!s.article.closed_at}
              busy={busy}
              allowEmpty={!!workflow}
              legend="Message or feedback"
              placeholder="Message or feedback…"
              left={<>
                <button className="plus chat-plus" type="button" title="Attach files" aria-label="Attach files" onClick={() => setPicker('attach')}>+</button>
              </>}
              foot={<ChatStatus state={statusView.cls as any} text={statusView.text} timing={statusView.timing}
                right={<button type="button" className="tray-toggle" onClick={() => setTrayOpen((v) => !v)} aria-expanded={trayOpen}>
                  {tray.length} file{tray.length === 1 ? '' : 's'}
                </button>} />}
            />
            {active && TERMINAL.includes(active.status) && active.status === 'failed' && <div className="actionbar">
              <span className="actionbar-text">Failed: {active.error || 'unknown error'}</span>
              <button className="actionbar-btn" type="button" onClick={() => send(true)}>Retry</button>
              <button className="actionbar-btn ghost" type="button" onClick={() => { setDismissedActionId(active.id); setLastAction(null); }}>Dismiss</button>
            </div>}
          </div>
        </section>
      </div>
    )}

    {picker && <AttachmentPicker
      artifactId={id}
      folderId={(s as any).files_folder_id || null}
      attachedFileIds={new Set(artifactFiles.map((a) => a.file_id).filter(Boolean) as string[])}
      intent={picker}
      onClose={() => setPicker(null)}
      onAttached={onPickerAttach}
    />}

    <nav className="nav" aria-label="Orbit">
      <NavLink to="/" end><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M4 10.5 12 4l8 6.5V20H14v-6h-4v6H4z"/></svg>Feed</NavLink>
      <NavLink to="/inbox"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M4 6.5h16v11H4z"/><path d="M4 13h4l1.5 2h5L16 13h4"/></svg>Inbox</NavLink>
      <NavLink to="/artifacts"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>Artifacts</NavLink>
      <NavLink to="/work"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M5 7h14M5 12h9M5 17h11"/><circle cx="3" cy="7" r=".8"/><circle cx="3" cy="12" r=".8"/><circle cx="3" cy="17" r=".8"/></svg>Work<WorkBadge /></NavLink>
    </nav>
  </div>;
}
