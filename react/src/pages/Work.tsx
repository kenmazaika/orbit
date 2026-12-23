import React from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, filesApi, type InboxActionItem } from '../api';
import { Markdown, fmtDate, fmtDateTime, normalizeContent, plainSummary, readManual, readDecision } from '../lib';
import { useWorkIndex, type WorkIndexRow, workStateLabel } from '../work-index';
import Dock from '../components/Dock';
import { MastheadNav } from '../components/PrimaryNav';
import { CopyId, copyText } from '../copy-id';
import { countLabel, groupLabelFor } from '../action-items.js';
import { ChatList, ChatTurn, ChatNote, ChatComposer, ChatStatus } from '../chat-ui';

type WorkMode = 'guided' | 'explore';
export type WorkflowOption = { skill: string; label: string; description?: string; workflow: 'explore' | 'artifact'; resultKind?: string };
export function useWorkflowCatalog(type: 'explore' | 'artifact') {
  const { data } = useQuery({
    queryKey: ['workflows', type],
    queryFn: () => api(`/workflows?type=${type}`) as Promise<{ workflows: WorkflowOption[] }>,
    staleTime: 60_000,
  });
  return data?.workflows || [];
}
type OriginRef = {
  kind: string; id: string; label: string; title?: string; state?: string; primary?: boolean;
};
type OriginItem = { id: string; label: string; detail?: string; group?: string; requires?: string[] };
/** The structured origin of a Work session moved from Inbox (DESIGN D1 §1.1).
 *  Additive: legacy sessions have no `origin` and render their genesis note as
 *  an expandable disclosure instead. */
type GenesisOrigin = {
  inbox_ref?: string; inbox_url?: string; title?: string; summary?: string;
  explanation?: string; expected?: string | null; state?: string; kind?: string | null;
  mode?: string; unsaved_changes?: boolean; body?: string;
  details?: Record<string, any> | null;
  items?: OriginItem[]; items_count?: number; refs?: OriginRef[];
};
type WorkRow = WorkIndexRow & {
  genesis?: {
    type?: string; ref?: string; title?: string; url?: string;
    origin?: GenesisOrigin | null;
    captured_at?: string | null;
  } | null;
};
type WorkBrief = {
  id: string; revision: number; createdAt?: string;
  content: {
    intended_outcome?: string; motivation?: string; success_criteria?: string;
    supporting_material?: string[];
    current_direction?: string; emerging_thesis?: string; working_thesis?: string;
    tension?: string; angle?: string; reader_takeaway?: string;
    audience?: string; argument?: string;
    decisions?: ({ text: string; status?: string } | string)[];
    evidence?: string[]; context?: string[];
    unresolved?: string[]; open_questions?: string[];
    not_pursuing?: string[]; boundaries?: string[]; constraints?: string[];
    in_scope?: string[]; out_of_scope?: string[]; alternatives?: string[]; sources?: string[];
  };
};
type WorkMessage = { id: string; role: string; text: string; kind?: string; actionId?: string; createdAt: string };
type WorkStep = { id?: string; title: string; detail?: string; status?: string };
type DeliverTo = { kind: 'artifact' | 'session'; mode?: 'new' | 'existing' | 'session'; artifact_id?: string | null; title?: string | null };
type WorkDestination = { kind: 'artifact' | 'session'; mode?: string; artifact_id?: string; title?: string; label: string };
type WorkPlanCounts = { total: number; included: number; excluded: number; conditional: number; blocked: number };
type WorkPlanScope = { plan_id?: string; items: InboxActionItem[]; counts: WorkPlanCounts; hash?: string };
type WorkPlan = {
  id: string; revision: number; goal: string; rationale?: string; status: string; steps: WorkStep[];
  skill?: string | null; deliverTo?: DeliverTo | null; defaultAction?: boolean; createdAt?: string;
  // Structured multi-item scope (K09A/K09B, DESIGN D3). Empty on legacy plans.
  items?: InboxActionItem[]; counts?: WorkPlanCounts; source?: string; acceptedScope?: WorkPlanScope;
};
type WorkInteraction = {
  id: string; type: string; prompt: string; context?: string; state: string;
  options?: { id: string; label: string }[]; payload?: any; response?: any;
};
type WorkInputEntry = {
  path: string; file_id: string; version_id?: string | null; content_hash?: string | null;
  size?: number; mime?: string; folder_id?: string | null;
};
type WorkInputsView = {
  folders: { folder_id: string; name: string; path: string; folders?: { id: string; path: string }[]; truncated?: boolean }[];
  file_ids: string[];
  manifest: WorkInputEntry[];
  manifest_hash: string;
  captured_at?: string | null;
  frozen_at?: string | null;
  frozen_by_action_id?: string | null;
  frozen: boolean;
  live?: { changed: boolean | null; manifest_hash?: string | null; files?: number | null; missing?: boolean };
};
type WorkOutput = {
  file_id: string; path?: string; filename?: string; version_id?: string | null;
  size?: number; mime?: string; action_id?: string | null; at?: string;
};
type WorkState = {
  work: WorkRow & {
    result?: any; results?: any[]; feedbackPending?: boolean; planId?: string;
    playbook?: 'editorial' | null;
    deliverTo?: DeliverTo | null;
    titleSource?: string | null;
    dictation?: { likely?: boolean; score?: number; signals?: string[] } | null;
    draft?: WorkDraft | null;
    draftError?: { code: string; message?: string; workflow?: string | null } | null;
  };
  messages: WorkMessage[];
  plans: WorkPlan[];
  currentPlan: WorkPlan | null;
  interactions: WorkInteraction[];
  brief?: WorkBrief | null;
  briefRevision?: number;
  activeAction?: { id: string; status: string; mode?: string; kind?: string | null; workflow?: string | null; createdAt?: string } | null;
  lastAction?: { id: string; status: string; reply?: string; error?: string; attempts?: number; maxAttempts?: number; nextAttemptAt?: string | null } | null;
  inputs?: WorkInputsView | null;
  outputs?: WorkOutput[];
};

type WorkDraft = {
  workflow?: string; label?: string | null;
  deliver_to?: DeliverTo | null; delivered_to?: 'artifact' | 'session';
  artifact_id?: string; artifact_title?: string;
  revision_id?: string | null; revision_number?: number | null;
  brief_revision?: number | null; authorized_at?: string; created_at?: string;
};
type DraftOptions = {
  canCreate: boolean;
  blocker: string | null;
  state: string;
  eligible: WorkflowOption[];
  skills?: WorkflowOption[];
  destinations?: WorkDestination[];
  default: string | null;
  defaultDeliverTo?: DeliverTo | null;
  planSkillAvailable?: boolean;
  briefRevision: number;
  draft: WorkDraft | null;
  draftError: { code: string; message?: string } | null;
  activeActionId?: string | null;
};

const TERMINAL = ['completed', 'cancelled'];

// Deterministic one-line description for the index: the brief when it says
// something the title does not, otherwise the latest turn cleaned of markdown.
function summaryOf(w: WorkRow): string {
  const goal = plainSummary(w.goal || '', 170);
  if (goal && goal.toLowerCase() !== String(w.title || '').toLowerCase()) return goal;
  return plainSummary(w.lastLine || '', 170);
}

export function WorkList() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [showClosed, setShowClosed] = React.useState(false);
  const [mode, setMode] = React.useState<WorkMode>('guided');
  const [workflow, setWorkflow] = React.useState('');
  const exploreWfs = useWorkflowCatalog('explore');
  const artifactWfs = useWorkflowCatalog('artifact');
  const { data, isLoading } = useWorkIndex();

  // Work from a folder: the folder detail's "Start work with this folder" opens
  // this same composer with the folder as an explicit input (`?folder=<id>`).
  // The session is created when the person starts it — opening the composer
  // never starts an agent run, and the folder stays live and editable.
  const folderParam = params.get('folder') || '';
  const folderQuery = useQuery({
    queryKey: ['folder', folderParam],
    queryFn: () => filesApi.folder(folderParam),
    enabled: Boolean(folderParam),
    retry: false,
  });
  const folder = folderQuery.data?.folder || null;
  const folderMissing = folderQuery.isError;
  const runWfs = mode === 'explore' ? exploreWfs : artifactWfs;

  // Guided and Explore draw from different workflow types; a pick from the other
  // registry is not valid for the mode being started.
  React.useEffect(() => { setWorkflow(''); }, [mode]);

  const clearFolder = () => {
    const next = new URLSearchParams(params);
    next.delete('folder');
    setParams(next, { replace: true });
  };

  const start = async () => {
    if (busy) return;
    const instruction = text.trim();
    if (!instruction && !folderParam) return;
    setBusy(true); setError('');
    try {
      const res: any = folderParam
        ? await filesApi.startWork({ id: folderParam, name: folder?.name || 'Folder' }, {
            message: instruction, mode, workflow: workflow || undefined,
          })
        : await api('/work', {
            method: 'POST',
            body: JSON.stringify({ message: instruction, mode, idempotencyKey: crypto.randomUUID(),
              ...(workflow ? { workflow } : {}) }),
          });
      setText('');
      qc.invalidateQueries({ queryKey: ['work'] });
      nav(`/work/${res.work.id}`);
    } catch (e: any) {
      const code = e?.message || 'error';
      setError(code === 'folder_not_found' ? 'That folder no longer exists.'
        : code === 'invalid_workflow' ? 'That workflow is not installed on this connection.'
          : `Could not start work (${code})`);
    } finally { setBusy(false); }
  };

  const rows = data?.work || [];
  const isClosed = (w: WorkRow) => w.state === 'completed' || w.state === 'cancelled';
  const openRows = rows.filter((w) => !isClosed(w));
  const closed = rows.filter(isClosed);
  const visible = showClosed ? [...openRows, ...closed] : openRows;
  return <div className="wrap work-list">
    <section className="intro"><h1>Work</h1>
      <p className="intro-sub">Hand the agent an observation. It plans, works, and brings you in when your judgment matters.</p>
      <span className="wrule" aria-hidden="true" /></section>

    <div className={`work-new${folderParam ? ' work-new--folder' : ''}`}>
      {folderParam && (
        <div className="work-input" aria-label="Folder input">
          <span className="work-input-kicker">Input</span>
          {folder ? (
            <Link className="work-input-chip" to={`/files/${encodeURIComponent(folder.id)}`}
              title="Open the live folder — it stays editable while work runs">
              <span className="work-input-kind">Folder</span>
              <span className="work-input-name">{folder.name}</span>
              <span className="work-input-meta">{folder.file_count} file{folder.file_count === 1 ? '' : 's'} · live</span>
            </Link>
          ) : folderMissing ? (
            <span className="work-input-chip work-input-chip--missing">This folder is no longer available.</span>
          ) : (
            <span className="work-input-chip work-input-chip--loading">Loading folder…</span>
          )}
          <button type="button" className="work-input-clear" onClick={clearFolder} aria-label="Remove folder input">×</button>
        </div>
      )}
      <div className="work-controls">
        <div className="work-mode-pick" role="group" aria-label="Work mode">
          <button type="button" className={mode === 'guided' ? 'on' : ''} aria-pressed={mode === 'guided'} onClick={() => setMode('guided')}>Guided</button>
          <button type="button" className={mode === 'explore' ? 'on' : ''} aria-pressed={mode === 'explore'} onClick={() => setMode('explore')}>Explore</button>
        </div>
        {runWfs.length > 0 && <>
          <span className="work-controls-sep" aria-hidden="true" />
          <label className="work-wf">
            <span className="work-wf-label">Workflow</span>
            <select className="work-wf-pick" value={workflow} onChange={(e) => setWorkflow(e.target.value)}
              aria-label={mode === 'explore' ? 'Explore workflow' : 'Workflow'}>
              <option value="">Default</option>
              {runWfs.map((w) => <option key={w.skill} value={w.skill}>{w.label}</option>)}
            </select>
          </label>
        </>}
      </div>
      <textarea rows={2}
        placeholder={folderParam
          ? "What should the agent do with this folder? Or leave it blank to let it read the folder and propose…"
          : mode === 'explore' ? "What’s on your mind? Dictate an idea, question, or rough thought…" : "Start from a rough idea, a note, or a problem…"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') start(); }} />
      <div className="work-new-row"><span className="work-hint">⌘↵ to start</span><span className="spacer" />
        <button className="primary" type="button" onClick={start} disabled={busy || (!text.trim() && !folderParam)}>
          {busy ? 'Starting…' : (mode === 'explore' ? 'Start explore' : 'Start work')}</button></div>
      {error && <p className="work-error" role="alert">{error}</p>}
    </div>
    <div className="feed work-feed">
      {isLoading ? <p className="empty">Loading…</p> : visible.length === 0 ? <p className="empty">{closed.length ? 'No open sessions. Use “Show completed” to see closed ones.' : 'No sessions yet. Start one above, or press “Work on this” on a note.'}</p> :
        visible.map((w) => <div className="work-item-row" key={w.id}>
          <Link className="feed-item work-item" to={`/work/${w.id}`}>
            <div className="feed-meta"><span>{fmtDate(w.lastActivity || w.updatedAt)} <span className="sep">·</span> {workStateLabel(w)}</span>
              {w.attention && <span className="work-dot" aria-label={w.awaitingReview ? 'Ready for review' : 'Needs attention'} />}</div>
            <h2 className="feed-title">{w.title}</h2>
            {summaryOf(w) && <p className="feed-excerpt">{summaryOf(w)}</p>}
          </Link>
          <CopyId id={w.id} kind="work session" className="copyid--work-row" />
        </div>)}
      {closed.length > 0 && <p className="work-more">
        <button className="work-more-link" type="button" onClick={() => setShowClosed((v) => !v)} aria-pressed={showClosed}>
          {showClosed ? 'Hide completed' : `Show completed (${closed.length})`}
        </button>
      </p>}
    </div>
  </div>;
}

function BriefCard({ brief }: { brief: WorkBrief }) {
  const c = brief.content || {};
  const decisions = Array.isArray(c.decisions) ? c.decisions : [];
  const thesis = c.working_thesis || c.emerging_thesis;
  const tension = c.tension;
  const angle = c.angle || c.current_direction;
  const evidence = c.evidence || c.context || [];
  const unresolved = c.unresolved || c.open_questions || [];
  const notPursuing = c.not_pursuing || [];
  const boundaries = c.boundaries || c.constraints || [];
  const inScope = c.in_scope || [];
  const outScope = c.out_of_scope || [];
  const alternatives = c.alternatives || [];
  const sources = c.sources || [];
  const material = c.supporting_material || [];
  const has = thesis || tension || angle || c.audience || c.argument || c.reader_takeaway || c.intended_outcome || c.motivation || c.success_criteria
    || decisions.length || evidence.length || unresolved.length || notPursuing.length || boundaries.length
    || inScope.length || outScope.length || alternatives.length || sources.length || material.length;
  if (!has) return null;
  const statusLabel = (status: string) => status === 'rejected' ? 'rejected' : status === 'tentative' || status === 'hypothesis' ? 'tentative' : '';
  return <details className="wbrief">
    <summary>Current thinking <span className="wbrief-rev">rev {brief.revision}</span></summary>
    <div className="wbrief-body">
      {c.intended_outcome && <p><b>Outcome.</b> {c.intended_outcome}</p>}
      {c.motivation && <p><b>Why now.</b> {c.motivation}</p>}
      {thesis && <p><b>Thesis.</b> {thesis}</p>}
      {c.argument && c.argument !== thesis && <p><b>Argument.</b> {c.argument}</p>}
      {tension && <p><b>Tension.</b> {tension}</p>}
      {angle && <p><b>Angle.</b> {angle}</p>}
      {c.audience && <p><b>For.</b> {c.audience}</p>}
      {decisions.length > 0 && <div><b>Decisions</b><ul>{decisions.map((d, i) => {
        const text = typeof d === 'string' ? d : d.text;
        const status = typeof d === 'string' ? '' : statusLabel(d.status || '');
        return <li key={i}>{text}{status ? <em className="wbrief-hyp"> {status}</em> : null}</li>;
      })}</ul></div>}
      {!!inScope.length && <div><b>In</b><ul>{inScope.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!outScope.length && <div><b>Out</b><ul>{outScope.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!evidence.length && <div><b>Evidence</b><ul>{evidence.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!sources.length && <div><b>Sources</b><ul>{sources.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!material.length && <div><b>Material</b><ul>{material.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!alternatives.length && <div><b>Also considered</b><ul>{alternatives.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!unresolved.length && <div><b>Unresolved</b><ul>{unresolved.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {!!notPursuing.length && <div><b>Not pursuing</b><ul>{notPursuing.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
      {c.reader_takeaway && <p><b>Reader takeaway.</b> {c.reader_takeaway}</p>}
      {!!boundaries.length && <div><b>Boundaries</b><ul>{boundaries.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
    </div>
  </details>;
}

// The explicit hand-off: an Explore conversation becomes a draft.
//
// Three states, and nothing else:
//   1. not ready — say what is missing (a brief, an installed authoring skill, a
//      running step) instead of showing a dead button;
//   2. ready — pick from the installed authoring skills and create the draft;
//   3. created — the artifact and the closed session, with the artifact linked.
//
// Draft creation is not publication: the copy says so once, plainly.
const BLOCKER_COPY: Record<string, string> = {
  brief_required: 'The draft becomes available when the brief has something to execute. Keep going — the brief updates as you talk.',
  no_authoring_skill: 'No authoring skill is installed on this connection. Orbit will offer one here as soon as it is.',
  busy: 'A step is running. Once it finishes you can start the draft.',
  already_closed: 'This session was closed without a draft.',
  cancelled: '',
  not_explore: '',
};

function DraftPanel({ id, work, briefRevision }: {
  id: string;
  work: WorkRow & { state: string; draft?: WorkDraft | null; draftError?: { code: string; message?: string } | null };
  briefRevision: number;
}) {
  const qc = useQueryClient();
  const [choice, setChoice] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const { data, isLoading } = useQuery({
    queryKey: ['work-draft', id, work.state, briefRevision],
    queryFn: () => api(`/work/${encodeURIComponent(id)}/draft`) as Promise<DraftOptions>,
    staleTime: 3000,
  });
  if (isLoading || !data) return null;
  const created = data.draft?.artifact_id ? data.draft : null;
  if (created) {
    return <section className="wdraft wdraft-done" aria-label="Draft">
      <div className="wdraft-head"><span className="wdraft-kicker">Draft</span>
        <span className="wdraft-state">Created{created.revision_number ? ` · V${created.revision_number}` : ''}</span></div>
      <p className="wdraft-line">{created.artifact_title || 'The draft'} is in Artifacts, and this Work is closed.</p>
      <div className="wdraft-actions">
        <Link className="wdraft-open" to={`/artifacts/${created.artifact_id}`}>Open the artifact →</Link>
        {created.label && <span className="wdraft-skill">{created.label}</span>}
      </div>
    </section>;
  }
  if (work.state === 'cancelled' || data.blocker === 'not_explore') return null;
  const blockerCopy = data.blocker ? (BLOCKER_COPY[data.blocker] ?? '') : '';
  const canCreate = data.canCreate && data.eligible.length > 0;
  const selected = choice || data.default || data.eligible[0]?.skill || '';
  const start = async () => {
    if (busy || !selected) return;
    setBusy(true); setError('');
    try {
      await api(`/work/${encodeURIComponent(id)}/draft`, {
        method: 'POST',
        // No client idempotency key: the server derives one from the brief
        // revision, the skill and the attempt, so a double click collapses onto
        // one draft while a deliberate retry after a failure still runs.
        body: JSON.stringify({ workflow: selected }),
      });
      qc.invalidateQueries({ queryKey: ['work', id] });
      qc.invalidateQueries({ queryKey: ['work-draft', id] });
    } catch (e: any) {
      setError(e.message === 'authoring_skill_unavailable'
        ? 'That skill is no longer installed on this connection. Pick another.'
        : e.message === 'brief_required'
          ? 'The brief is not ready yet.'
          : `Could not start the draft: ${e.message}`);
      qc.invalidateQueries({ queryKey: ['work-draft', id] });
    } finally { setBusy(false); }
  };
  return <section className="wdraft" aria-label="Draft">
    <div className="wdraft-head">
      <span className="wdraft-kicker">Draft</span>
      <span className="wdraft-state">{data.draftError ? 'Last attempt failed' : canCreate ? 'Ready' : 'Not yet'}</span>
    </div>
    {data.draftError && <p className="wdraft-error">
      Nothing was published. The last attempt did not create an artifact ({data.draftError.code}).
    </p>}
    {!data.draftError && !canCreate && blockerCopy && <p className="wdraft-line">{blockerCopy}</p>}
    {canCreate && <>
      <p className="wdraft-line">Turns the brief into an artifact you can mark up. <b>Nothing is published.</b></p>
      <div className="wdraft-controls">
        <label className="wdraft-pick">
          <span>Authoring skill</span>
          <select value={selected} onChange={(e) => setChoice(e.target.value)} disabled={busy} aria-label="Authoring skill">
            {data.eligible.map((w) => <option key={w.skill} value={w.skill}>{w.label}</option>)}
          </select>
        </label>
        <button type="button" className="primary" onClick={start} disabled={busy || !selected}>
          {busy ? 'Starting…' : data.draftError ? 'Try the draft again' : 'Create the draft'}
        </button>
      </div>
    </>}
    {error && <p className="wdraft-error">{error}</p>}
  </section>;
}

/** A menu positioned against its trigger, clamped inside the visual viewport.
 *  Absolute positioning inside a flex header pushed the Guided/Explore menu off
 *  the left edge on phones; fixed + measured geometry keeps it on-screen at any
 *  width, flips it above when there is no room below, and lets long option
 *  labels wrap instead of widening the page. */
function AnchoredMenu({ anchorRef, onClose, children, className = 'work-mode-menu', label }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  label?: string;
}) {
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = React.useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  // Phones get a bottom sheet instead of a popover anchored to a small chip
  // (DESIGN §1.4): it can never clip, and the targets are full-width 44px rows.
  const isSheet = () => typeof window !== 'undefined' && window.innerWidth <= 480;
  const [sheet, setSheet] = React.useState<boolean>(isSheet);

  const place = React.useCallback(() => {
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const vv = window.visualViewport;
    const ox = vv ? vv.offsetLeft : 0;
    const oy = vv ? vv.offsetTop : 0;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const margin = 8;
    const width = Math.min(Math.max(r.width, 200), vw - margin * 2);
    const natural = menu ? menu.scrollHeight : 120;
    const spaceBelow = (oy + vh) - r.bottom - margin - 6;
    const spaceAbove = r.top - oy - margin - 6;
    const placeAbove = spaceBelow < Math.min(natural, 120) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(96, Math.min(placeAbove ? spaceAbove : spaceBelow, 320));
    const usedH = Math.min(natural, maxHeight);
    let left = r.left;
    left = Math.max(ox + margin, Math.min(left, ox + vw - margin - width));
    let top = placeAbove ? r.top - usedH - 6 : r.bottom + 6;
    top = Math.max(oy + margin, Math.min(top, oy + vh - margin - usedH));
    setPos({ left, top, width, maxHeight });
  }, [anchorRef]);

  React.useLayoutEffect(() => {
    const next = isSheet();
    setSheet(next);
    if (next) return;
    place();
    const onResize = () => {
      if (isSheet()) { setSheet(true); return; }
      place();
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || anchorRef.current?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    window.visualViewport?.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('scroll', onResize);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
      window.visualViewport?.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('scroll', onResize);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [place, onClose, anchorRef]);

  React.useEffect(() => {
    if (!sheet) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sheet, onClose]);

  if (sheet) {
    return <>
      <div className="work-menu-scrim" onClick={onClose} aria-hidden="true" />
      <div ref={menuRef} className={`${className} is-sheet`} role="menu" aria-label={label}>
        <span className="work-sheet-grab" aria-hidden="true" />
        {children}
      </div>
    </>;
  }
  return <div ref={menuRef} className={`${className} is-fixed`} role="menu" aria-label={label}
    style={pos ? { left: pos.left, top: pos.top, width: pos.width, maxWidth: `calc(100vw - 16px)`, maxHeight: pos.maxHeight, overflowY: 'auto' } : { visibility: 'hidden' }}>
    {children}
  </div>;
}

// A supporting-file reference resolves to the same internal route the Inbox
// uses; unavailable/deleted targets stay plain text with a quiet state tag.
function originRefHref(r: OriginRef): string | null {
  if (r.state && r.state !== 'ok') return null;
  if (r.kind === 'file') return `/files/${encodeURIComponent(r.id)}/view`;
  if (r.kind === 'folder') return `/files/${encodeURIComponent(r.id)}`;
  if (r.kind === 'artifact') return `/artifacts/${encodeURIComponent(r.id)}`;
  if (r.kind === 'work') return `/work/${encodeURIComponent(r.id)}`;
  return null;
}
const REF_KIND_LABEL: Record<string, string> = { file: 'File', folder: 'Folder', artifact: 'Artifact', work: 'Work' };

function OriginRefRow({ r }: { r: OriginRef }) {
  const href = originRefHref(r);
  const kind = REF_KIND_LABEL[r.kind] || r.kind;
  const unavailable = r.state && r.state !== 'ok';
  return <li className={`origin-ref-row${unavailable ? ' is-unavailable' : ''}`}>
    {href ? <Link className="origin-ref-link" to={href}>{r.label}</Link> : <span className="origin-ref-link">{r.label}</span>}
    <span className="origin-ref-kind">{kind}</span>
    {unavailable && <span className="origin-ref-state">{r.state}</span>}
  </li>;
}

/**
 * Where this work started: a small, readable origin card built from
 * `genesis.origin` (DESIGN D1 §1.2). It replaces the old centred system note:
 * concise explanation, what the person decides / expects, the primary
 * supporting file, a subtle link back to the Inbox item and, closed by default,
 * the full original item. The model-facing `genesis.snapshot` is never shown.
 */
function OriginCard({ origin, capturedAt }: { origin: GenesisOrigin; capturedAt?: string | null }) {
  const refs = origin.refs || [];
  const primary = refs.find((r) => r.primary === true && (!r.state || r.state === 'ok')) || null;
  const visibleRefs = primary ? [primary] : refs.slice(0, 2);
  const moreRefs = primary ? refs.filter((r) => r !== primary) : refs.slice(2);
  const inboxRef = origin.inbox_ref || '';
  const inboxTo = inboxRef ? `/inbox?item=${encodeURIComponent(inboxRef)}` : '';
  const det = origin.details && typeof origin.details === 'object' ? origin.details : {};
  const nextSteps: string[] = Array.isArray(det.next_steps)
    ? det.next_steps.map(String).filter(Boolean)
    : (det.next_steps ? String(det.next_steps).split('\n').map((s) => s.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean) : []);
  const links: { label: string; url: string }[] = Array.isArray(det.links)
    ? det.links.map((l: any) => ({ label: String(l?.label || l?.url || ''), url: String(l?.url || '') })).filter((l: any) => l.url)
    : [];
  const explain = origin.explanation || origin.summary || '';
  const expectedLabel = origin.mode === 'execute' ? 'Expected outcome' : "You'll decide";
  const when = capturedAt ? fmtDate(capturedAt) : '';
  const hasOriginal = Boolean(origin.body || det.why || det.goal || det.effort || nextSteps.length || links.length || inboxTo);
  return <section className="origincard" aria-label="Where this work started">
    {explain && <p className="origin-explain">{explain}</p>}
    {origin.expected && <p className="origin-decide">
      <span className="origin-micro">{expectedLabel}</span>
      <span className="origin-decide-text">{origin.expected}</span>
    </p>}
    {(visibleRefs.length > 0 || moreRefs.length > 0) && <div className="origin-files">
      {primary ? (
        originRefHref(primary)
          ? <Link className="origin-primary" to={originRefHref(primary)!}>Open {primary.label} →</Link>
          : <span className="origin-primary is-unavailable">{primary.label}</span>
      ) : visibleRefs.map((r) => {
        const href = originRefHref(r);
        return <div className="origin-ref-line" key={`${r.kind}:${r.id}`}>
          {href ? <Link className="origin-ref-link" to={href}>{r.label}</Link> : <span className="origin-ref-link">{r.label}</span>}
          <span className="origin-ref-kind">{REF_KIND_LABEL[r.kind] || r.kind}</span>
          {r.state && r.state !== 'ok' && <span className="origin-ref-state">{r.state}</span>}
        </div>;
      })}
      {moreRefs.length > 0 && <details className="origin-more">
        <summary>Supporting files ({moreRefs.length})</summary>
        <ul>{moreRefs.map((r) => <OriginRefRow key={`${r.kind}:${r.id}`} r={r} />)}</ul>
      </details>}
    </div>}
    <p className="origin-line">
      {inboxTo ? <Link to={inboxTo}>Started from Inbox</Link> : <span>Started from Inbox</span>}
      {when ? ` · ${when}` : ''}
    </p>
    {hasOriginal && <details className="origin-original">
      <summary>Show original Inbox item</summary>
      <div className="origin-original-body">
        {origin.body && <Markdown body={origin.body} className="prose origin-body-text" />}
        {det.why && <p><b>Why.</b> {String(det.why)}</p>}
        {det.goal && <p><b>Goal.</b> {String(det.goal)}</p>}
        {det.effort && <p><b>Effort.</b> {String(det.effort)}</p>}
        {nextSteps.length > 0 && <div><b>Next steps</b><ol>{nextSteps.map((s, i) => <li key={i}>{s}</li>)}</ol></div>}
        {links.length > 0 && <ul className="origin-links">{links.map((l, i) => <li key={i}><a href={l.url} target="_blank" rel="noreferrer">{l.label || l.url.replace(/^https?:\/\//, '')}</a></li>)}</ul>}
        {inboxTo && <p><Link to={inboxTo}>Open the Inbox item →</Link></p>}
      </div>
    </details>}
  </section>;
}

/** The original submission, shown as the source it is. The transcript is the
 *  verbatim message; nothing here rewrites it. */
function DictationCard({ text, at }: { text: string; at?: string }) {
  const [open, setOpen] = React.useState(false);
  const long = text.length > 260;
  const shown = open || !long ? text : `${text.slice(0, 220).trimEnd()}…`;
  return <section className="wdict" aria-label="Captured dictation">
    <div className="wdict-head">
      <span className="wdict-ico" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>
      </span>
      <div className="wdict-titles"><b>Captured dictation</b><span>Your input source</span></div>
    </div>
    <p className="wdict-text">{shown}</p>
    <div className="wdict-foot">
      {at && <span>Captured {fmtDate(at)}</span>}
      {long && <button type="button" className="wdict-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? 'Collapse transcript ⌃' : 'Expand transcript ⌄'}
      </button>}
    </div>
  </section>;
}

function draftDone(draft: WorkDraft | null | undefined) {
  if (!draft) return null;
  if (draft.delivered_to === 'session') {
    return <section className="wdraft wdraft-done" aria-label="Delivery">
      <div className="wdraft-head"><span className="wdraft-kicker">Delivered</span><span className="wdraft-state">In this session</span></div>
      <p className="wdraft-line">The document is in this conversation. Nothing was created in Artifacts, and this Work is closed.</p>
      {draft.label && <div className="wdraft-actions"><span className="wdraft-skill">{draft.label}</span></div>}
    </section>;
  }
  if (!draft.artifact_id) return null;
  return <section className="wdraft wdraft-done" aria-label="Delivery">
    <div className="wdraft-head"><span className="wdraft-kicker">Delivered</span>
      <span className="wdraft-state">Orbit artifact{draft.revision_number ? ` · V${draft.revision_number}` : ''}</span></div>
    <p className="wdraft-line"><b>{draft.artifact_title || 'The artifact'}</b> is linked to this Work session and stays available for chat and revision.</p>
    <div className="wdraft-actions">
      <Link className="wdraft-open" to={`/artifacts/${draft.artifact_id}`}>Open the artifact →</Link>
      {draft.label && <span className="wdraft-skill">{draft.label}</span>}
    </div>
  </section>;
}

const destinationValue = (d?: DeliverTo | null) =>
  !d ? '' : (d.kind === 'session' ? 'session' : (d.mode === 'existing' && d.artifact_id ? `artifact:${d.artifact_id}` : 'artifact:new'));

function parseDestination(value: string): DeliverTo {
  if (value === 'session') return { kind: 'session' };
  if (value.startsWith('artifact:')) {
    const id = value.slice('artifact:'.length);
    if (id && id !== 'new') return { kind: 'artifact', mode: 'existing', artifact_id: id };
  }
  return { kind: 'artifact', mode: 'new' };
}

const destinationKey = (d: WorkDestination) =>
  d.kind === 'session' ? 'session' : (d.mode === 'existing' && d.artifact_id ? `artifact:${d.artifact_id}` : 'artifact:new');

/** The plan's own verdict, from its status word and its steps. A plan that can
 *  be approved is Proposed even if the stored status has not caught up; a plan
 *  with a blocked step is Blocked no matter what else it says. */
function planVerdict(plan: WorkPlan, canAccept: boolean, workState: string): { cls: string; label: string } {
  const steps = plan.steps || [];
  const done = steps.filter((s) => s.status === 'done').length;
  const status = String(plan.status || '');
  // Only a plan that can actually be approved is "proposed" — the stored status
  // can lag the session, and advertising approval that cannot happen is worse
  // than showing nothing.
  if (canAccept) return { cls: 'proposed', label: 'Proposed' };
  if (steps.length > 0 && done === steps.length) return { cls: 'completed', label: 'Completed' };
  // One blocked step does not stop a plan that is still being worked: say what
  // is happening, and let the blocked section carry the exception.
  if (workState === 'blocked') return { cls: 'blocked', label: 'Blocked' };
  if (steps.some((s) => s.status === 'active') || workState === 'working') return { cls: 'in-progress', label: 'In progress' };
  if (steps.some((s) => s.status === 'blocked')) return { cls: 'blocked', label: 'Blocked' };
  if (status === 'accepted' || status === 'applied' || workState !== 'awaiting_direction') return { cls: 'approved', label: 'Approved' };
  return { cls: 'proposed', label: 'Proposed' };
}

type PlanPick = {
  skills: WorkflowOption[];
  destinations: WorkDestination[];
  skill: string;
  deliverTo: string;
  defaultAction: boolean;
  skillObsolete?: boolean;
  onPick: (patch: { skill?: string; deliver_to?: DeliverTo }) => void;
};

function itemStateWord(disposition: string): string {
  if (disposition === 'excluded') return 'Skipped';
  if (disposition === 'conditional') return 'Conditional';
  if (disposition === 'blocked') return 'Blocked';
  return 'Included';
}

function itemStatusWord(status?: string, disposition?: string): string {
  if (status === 'done') return 'Done';
  if (status === 'failed') return 'Failed';
  if (status === 'active') return 'Now';
  // K17-D2: an excluded item reported `skipped` already reads "Skipped" from its
  // disposition — the read-only scope row shows that word once, not twice.
  if (status === 'skipped') return disposition === 'excluded' ? '' : 'Skipped';
  if (disposition === 'conditional') return 'Not run yet';
  if (status === 'not_run') return 'Not run';
  return '';
}

function PlanCard({ plan, onAccept, onChange, busy, canAccept, workState, picks, groups }: {
  plan: WorkPlan; onAccept: (dispositions?: Record<string, string>) => void; onChange: () => void; busy: boolean; canAccept: boolean; workState: string;
  picks?: PlanPick;
  /** Group names from the originating Inbox item (`details.groups`), so plan rows
   *  read "Newsletter submissions" rather than the raw group letter (K17-D1). */
  groups?: unknown;
}) {
  const [showAll, setShowAll] = React.useState(false);
  // Local disposition picks (K09B §3.5): never silently persisted; only a changed
  // id is sent with the explicit approval. Reset when the plan revision changes.
  const [itemPick, setItemPick] = React.useState<Record<string, 'included' | 'excluded' | 'conditional'>>({});
  React.useEffect(() => { setItemPick({}); }, [plan.id]);
  const items = plan.items || [];
  const showItems = items.length > 0;
  const canEditItems = canAccept;
  const stateOf = (it: InboxActionItem): 'included' | 'excluded' | 'conditional' | 'blocked' =>
    (canEditItems && itemPick[it.id]) || (it.disposition as any) || 'included';
  const liveCounts = { total: items.length, included: 0, excluded: 0, conditional: 0, blocked: 0 };
  for (const it of items) liveCounts[stateOf(it)] += 1;
  const changedDispositions = () => {
    const out: Record<string, string> = {};
    for (const it of items) {
      const current = stateOf(it);
      if (canEditItems && current !== ((it.disposition as any) || 'included')) out[it.id] = current;
    }
    return out;
  };
  const emptyPick = canEditItems && showItems && liveCounts.included + liveCounts.conditional === 0;
  const steps = plan.steps || [];
  const verdict = planVerdict(plan, canAccept, workState);
  const done = steps.filter((s) => s.status === 'done').length;
  const blocked = steps.filter((s) => s.status === 'blocked');
  const active = steps.find((s) => s.status === 'active');
  const next = active || steps.find((s) => s.status !== 'done' && s.status !== 'blocked');
  const first = steps.find((s) => s.status !== 'done');
  const skills = picks?.skills || [];
  const destinations = picks?.destinations || [];
  const declaredSkill = plan.skill && !picks?.skillObsolete ? plan.skill : null;
  const skillOptions: WorkflowOption[] = skills.length
    ? skills
    : (declaredSkill ? [{ skill: declaredSkill, label: declaredSkill } as WorkflowOption] : []);
  const showSkill = skillOptions.length > 0;
  const showDest = destinations.length > 0;
  const defaultAction = picks ? picks.defaultAction : plan.defaultAction === true;
  // The one line that says what happens if the person does nothing: it is the
  // difference between a plan that reads well and a plan someone can act on.
  const nextLine = canAccept
    ? ''
    : active ? `Now: ${active.title}`
      : next ? `Next: ${next.title}`
        : steps.length > 0 && done === steps.length ? 'Every step in this plan is done.'
          : '';
  return <section className="plan" aria-label="Plan">
    <div className="plan-head">
      <span className="plan-kicker">{verdict.cls === 'proposed' ? 'Proposed plan' : 'Plan'}</span>
      <span className={`plan-status ${verdict.cls}`} data-plan="status">{verdict.label}</span>
      <span className="spacer" />
      <span className="plan-rev">rev {plan.revision}</span>
    </div>

    {plan.goal && <h2 className="plan-goal" data-plan="goal">{plan.goal}</h2>}

    <p className="plan-meta" data-plan="next">
      {steps.length} step{steps.length === 1 ? '' : 's'} · {done} done
      {blocked.length ? ` · ${blocked.length} blocked` : ''}
      {nextLine ? <>{' · '}<b>{nextLine}</b></> : null}
    </p>

    {blocked.length > 0 && <div className="plan-block" data-plan="risks">
      <span className="plan-block-label">{blocked.length === 1 ? 'Blocked' : 'Blocked steps'}</span>
      {blocked.map((s, i) => <p key={s.id || i}>
        <b>{s.title}</b>
      </p>)}
    </div>}

    {showItems && <div className={`plan-scope${canEditItems ? '' : ' is-readonly'}`} data-plan={canEditItems ? 'scope' : 'approved-scope'}>
      <div className="plan-scope-head">
        <span className="plan-scope-label">{canEditItems || !['accepted', 'applied'].includes(String(plan.status)) ? "What you're approving" : 'Approved scope'}</span>
        <span className="plan-scope-counts" data-plan="scope-counts">
          {countLabel(liveCounts.total)} · {liveCounts.included} included · {liveCounts.excluded} skipped · {liveCounts.conditional} conditional
          {liveCounts.blocked ? ` · ${liveCounts.blocked} blocked` : ''}
        </span>
      </div>
      <ul className="plan-items">
        {items.map((it) => {
          const st = stateOf(it);
          const holdable = Boolean((it.requires && it.requires.length) || it.condition);
          const gate = it.requires && it.requires.length
            ? `Runs after ${it.requires.join(', ')}`
            : (it.condition ? `Only if ${it.condition}` : '');
          const statusWord = canEditItems ? '' : itemStatusWord(it.status, st);
          const stateWord = canEditItems ? '' : itemStateWord(st);
          const showStatusWord = Boolean(statusWord) && statusWord !== stateWord;
          const groupName = groupLabelFor(groups, it.group);
          return <li key={it.id} className={`plan-item is-${st}`} data-item-id={it.id} data-disposition={st}>
            <div className="plan-item-main">
              <span className="plan-item-id">{it.id}</span>
              <span className="plan-item-label">{it.label}</span>
              {groupName && <span className="plan-item-group">{groupName}</span>}
              {it.detail && <p className="plan-item-detail">{it.detail}</p>}
              {gate && <p className="plan-item-gate">{gate}</p>}
              {showStatusWord && <span className={`plan-item-status st-${it.status || 'pending'}`}>{statusWord}</span>}
            </div>
            {canEditItems ? <div className="plan-item-control" role="group" aria-label={`Disposition for ${it.label}`}>
              <button type="button" className={st === 'included' ? 'on' : ''} aria-pressed={st === 'included'} disabled={busy}
                onClick={() => setItemPick((p) => ({ ...p, [it.id]: 'included' }))}>Include</button>
              <button type="button" className={st === 'excluded' ? 'on' : ''} aria-pressed={st === 'excluded'} disabled={busy}
                onClick={() => setItemPick((p) => ({ ...p, [it.id]: 'excluded' }))}>Skip</button>
              <button type="button" className={st === 'conditional' ? 'on' : ''} aria-pressed={st === 'conditional'} disabled={busy || !holdable}
                title={holdable ? undefined : 'Add a condition to hold this item'}
                onClick={() => setItemPick((p) => ({ ...p, [it.id]: 'conditional' }))}>Hold</button>
            </div> : <span className="plan-item-state">{stateWord}</span>}
          </li>;
        })}
      </ul>
      {canEditItems && <p className="plan-scope-hint" data-plan="scope-hint">
        {emptyPick
          ? 'Nothing is included — keep at least one item to approve.'
          : 'Only what is included here runs. Hold an item to gate it behind its condition.'}
      </p>}
      {!canEditItems && plan.acceptedScope?.counts && (
        (plan.acceptedScope.counts.total !== liveCounts.total
          || plan.acceptedScope.counts.included !== liveCounts.included
          || plan.acceptedScope.counts.excluded !== liveCounts.excluded
          || plan.acceptedScope.counts.conditional !== liveCounts.conditional)
        && <p className="plan-scope-hint">Approved counts: {plan.acceptedScope.counts.included} included · {plan.acceptedScope.counts.excluded} skipped · {plan.acceptedScope.counts.conditional} conditional</p>
      )}
    </div>}

    {showItems && <p className="plan-subhead">How it runs</p>}
    <ol className="plan-steps">
      {steps.map((s, i) => {
        const st = s.status || 'pending';
        const stateWord = st === 'done' ? '✓' : st === 'active' ? 'now' : st === 'blocked' ? 'blocked' : '';
        const showDetail = !!s.detail && (showAll || st === 'active' || st === 'blocked' || (canAccept && i < 2));
        return <li key={s.id || i} className={`plan-step is-${st}`}>
          <span className="plan-step-num" aria-hidden="true">{i + 1}</span>
          <span className="plan-step-title">{s.title}</span>
          <span className="plan-step-state">{stateWord}</span>
          {showDetail && <p className="plan-detail">{s.detail}</p>}
        </li>;
      })}
    </ol>

    {canAccept && <div className="plan-approve" data-plan="approval">
      {/* Controls live only here — while the plan is proposed. Ordinary Explore
          turns never show workflow or destination configuration, and an ordinary
          guided plan (default action) shows neither picker nor a made-up default. */}
      {(showSkill || showDest) ? <div className="plan-picks">
        {showSkill && <label className="plan-pick">
          <span>Skill</span>
          <select className="plan-select" data-plan="skill" value={picks?.skill || ''} disabled={busy}
            onChange={(e) => picks?.onPick({ skill: e.target.value })} aria-label="Drafting skill">
            {skillOptions.map((w) => <option key={w.skill} value={w.skill}>{w.label || w.skill}</option>)}
          </select>
        </label>}
        {showDest && <label className="plan-pick">
          <span>Deliver to</span>
          <select className="plan-select" data-plan="deliver-to" value={picks?.deliverTo || ''} disabled={busy}
            onChange={(e) => picks?.onPick({ deliver_to: parseDestination(e.target.value) })} aria-label="Deliver to">
            {destinations.map((d) => <option key={destinationKey(d)} value={destinationKey(d)}>{d.label}</option>)}
          </select>
        </label>}
      </div> : (defaultAction && <p className="plan-default-action" data-plan="default-action">
        Runs with your agent's default capabilities — no specialized skill, no Artifact.
      </p>)}
      {picks?.skillObsolete && <p className="plan-note" data-plan="skill-obsolete">
        That workflow is no longer installed. Running with your agent's default capabilities.
      </p>}
      <div className="plan-approve-actions">
        <button type="button" className="primary" onClick={() => onAccept(changedDispositions())} disabled={busy || emptyPick}>Approve &amp; start</button>
        <button type="button" className="ghost" onClick={onChange} disabled={busy}>Change approach</button>
      </div>
      <p className="plan-approve-what">
        {first ? <>Starts with: {first.title}. </> : null}Nothing runs until you approve.
      </p>
    </div>}

    <div className="plan-foot">
      {plan.rationale
        ? <details className="plan-why"><summary>Why this plan</summary><p>{plan.rationale}</p></details>
        : <span />}
      {steps.some((s) => s.detail) && <button type="button" className="plan-toggle" aria-pressed={showAll}
        onClick={() => setShowAll((v) => !v)}>{showAll ? 'Hide step details' : 'Step details'}</button>}
    </div>
  </section>;
}

function ManualPayload({ payload }: { payload: any }) {
  const m = readManual(payload);
  const usable = m.steps.length > 0 || !!m.why || !!m.url || m.verify.length > 0 || m.title !== 'Manual step';
  if (!usable) {
    const d = readDecision(payload);
    if (!d) return <pre className="wint-payload">{JSON.stringify(payload, null, 2)}</pre>;
    return <div className="wint-task">
      {d.lines.map((l, i) => <div className="wdec-row" key={i}>
        <span className="wdec-label">{l.label}</span>
        <p className="wdec-text">{l.text}</p>
      </div>)}
      {d.steps.length > 0 && <ol className="wint-steps">{d.steps.map((x, i) => <li key={i}>{x}</li>)}</ol>}
      <details className="wint-tech"><summary>Technical details</summary>
        <pre>{JSON.stringify(payload, null, 2)}</pre></details>
    </div>;
  }
  let host = 'link';
  try { host = new URL(m.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
  return <div className="wint-task">
    <h3 className="wint-task-title">{m.title}</h3>
    {m.why && <p className="wint-task-why">{m.why}</p>}
    {m.steps.length > 0 && <ol className="wint-steps">{m.steps.map((x, i) => <li key={i}>{x}</li>)}</ol>}
    {m.verify.length > 0 && <div className="wint-verify"><span>Looks right when</span>
      <ul>{m.verify.map((x, i) => <li key={i}>{x}</li>)}</ul></div>}
    {m.url && <a className="wint-open" href={m.url} target="_blank" rel="noreferrer">Open {host} ↗</a>}
    <details className="wint-tech"><summary>Technical details</summary>
      <pre>{JSON.stringify(payload, null, 2)}</pre></details>
  </div>;
}

function maybeLink(value: any, key: number) {
  // A structured link ({label, url}) is the only shape that carries where to go, and
  // the result block used to print its label as dead text — so an artifact the agent
  // saved for the person could not be opened from the turn that saved it.
  if (value && typeof value === 'object' && value.url) {
    return <a key={key} href={value.url} target="_blank" rel="noreferrer">{value.label || String(value.url).replace(/^https?:\/\//, '')}</a>;
  }
  const text = typeof value === 'string' ? value : String(value?.label || value?.url || '');
  const url = typeof value === 'string' ? (/(^|\s)(https?:\/\/\S+)/.test(value) ? value.match(/https?:\/\/\S+/)![0] : '') : value?.url;
  if (!url) return <span key={key}>{text}</span>;
  const [before, after] = text.split(url);
  return <span key={key}>{before}<a href={url} target="_blank" rel="noreferrer">{url.replace(/^https?:\/\//, '')}</a>{after}</span>;
}

function ResultBlock({ result, title, prose, older }: { result: any; title: string; prose?: string; older?: boolean }) {
  const r = result || {};
  const summary = normalizeContent(r.summary || r.outcome || '');
  const dedupe = summary.trim().toLowerCase() === String(title || '').trim().toLowerCase();
  const changes: any[] = Array.isArray(r.changes) ? r.changes : [];
  // Keep structured links intact: reducing {label,url} to its label turned the
  // artifact a result changed into dead text (the bridge only supplies the URL).
  const evidence: any[] = [
    ...(Array.isArray(r.verified) ? r.verified : []),
    ...(Array.isArray(r.links) ? r.links : []),
  ].filter(Boolean);
  const remaining: any[] = Array.isArray(r.remaining) ? r.remaining : (r.remaining ? [r.remaining] : []);
  return <section className="wresult">
    <div className="wresult-head">
      <h2>{older ? 'Earlier result' : 'Result'}</h2>
      {r.at && <span className="wresult-time">{fmtDateTime(r.at)}</span>}
    </div>
    {summary && !dedupe && <Markdown body={summary} className="wresult-outcome" />}
    {r.artifactId && <p className="wresult-art">
      <Link to={`/artifacts/${r.artifactId}`}>Open the artifact this changed →</Link>
    </p>}
    {prose && prose.trim() && prose.trim() !== summary.trim() && <details className="wresult-prose">
      <summary>Agent note</summary><Markdown body={prose} />
    </details>}
    {changes.length > 0 && <div className="wresult-sec"><h3>Changes</h3>
      <Markdown body={changes.map((c: any) => `- ${typeof c === 'string' ? c : (c.text || c.label || '')}`).join('\n')} /></div>}
    {evidence.length > 0 && <div className="wresult-sec"><h3>Evidence</h3>
      <ul className="wresult-list">{evidence.map((e, i) => <li key={i}>{maybeLink(e, i)}</li>)}</ul></div>}
    {remaining.length > 0 && <div className="wresult-sec"><h3>Remaining</h3>
      <ul className="wresult-list">{remaining.map((e, i) => <li key={i}>{maybeLink(e, i)}</li>)}</ul></div>}
  </section>;
}

function payloadText(v: any): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(payloadText).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    if ('sender' in v || 'recipients' in v) {
      const to = Array.isArray(v.recipients) ? v.recipients.join(', ') : (v.recipients || '');
      return [v.sender, to].filter(Boolean).join(' → ');
    }
    return Object.entries(v).map(([k, val]) => `${k}: ${payloadText(val)}`).join(' · ');
  }
  return String(v);
}

function ApprovalPayload({ payload }: { payload: any }) {
  const p = payload || {};
  return <div className="wapproval">
    {p.what != null && p.what !== '' && <div className="wappr-row"><span>What</span><p>{payloadText(p.what)}</p></div>}
    {p.where != null && p.where !== '' && <div className="wappr-row"><span>Where</span><p>{payloadText(p.where)}</p></div>}
    {p.why != null && p.why !== '' && <div className="wappr-row"><span>Why</span><p>{payloadText(p.why)}</p></div>}
    {p.content != null && p.content !== '' && <details className="wappr-content"><summary>Exact content</summary><pre>{typeof p.content === 'string' ? p.content : JSON.stringify(p.content, null, 2)}</pre></details>}
  </div>;
}

function InteractionCard({ item, onRespond, onCustom, busy }: { item: WorkInteraction; onRespond: (option: string | null, text: string) => void; onCustom: () => void; busy: boolean }) {
  const typeLabel = item.type === 'authorization' ? 'Authorization' : item.type === 'manual' ? 'Manual step' : 'Your call';
  return <section className={`wint ${item.type}`} aria-label={typeLabel}>
    <div className="wint-head"><span className="wint-kicker">{typeLabel}</span>
      {item.type === 'authorization' && <span className="wint-test">nothing happens until you approve</span>}</div>
    <p className="wint-prompt">{item.prompt}</p>
    {item.context && <p className="wint-context">{item.context}</p>}
    {item.payload && (item.payload.what || item.payload.where || item.payload.why)
      ? <ApprovalPayload payload={item.payload} />
      : item.payload ? <ManualPayload payload={item.payload} /> : null}
    {(item.options || []).length > 0 && <div className="wint-options">
      {(item.options || []).map((o) => <button key={o.id} type="button" className={item.type === 'authorization' ? 'primary' : 'ghost'}
        onClick={() => onRespond(o.id, '')} disabled={busy}>{o.label}</button>)}
    </div>}
    <button type="button" className="wint-custom" disabled={busy} onClick={onCustom}>Answer in your own words</button>
  </section>;
}

function bytesLabel(n?: number) {
  const v = Number(n || 0);
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
}

// The recorded input snapshot (§4.6.1): folder + pinned file versions as they
// were when execution started. It is deliberately separate from the live folder
// (linked, never re-read) and from the files execution produced.
function InputsPanel({ id, inputs, outputs, busy, onChanged, onNotice }: {
  id: string;
  inputs?: WorkInputsView | null;
  outputs?: WorkOutput[];
  busy: boolean;
  onChanged: () => void;
  onNotice: (text: string) => void;
}) {
  const [ref, setRef] = React.useState('');
  const [adding, setAdding] = React.useState(false);
  const hasInputs = Boolean(inputs && (inputs.folders.length || inputs.manifest.length));
  const hasOutputs = Boolean(outputs && outputs.length);
  if (!hasInputs && !hasOutputs) return null;
  const frozen = Boolean(inputs?.frozen_at);
  const live = inputs?.live;
  const addInput = async () => {
    const value = ref.trim();
    if (!value || adding) return;
    setAdding(true);
    try {
      const body = value.startsWith('file_') ? { file_ids: [value] } : { folder_ids: [value] };
      await api(`/work/${encodeURIComponent(id)}/inputs`, { method: 'POST', body: JSON.stringify(body) });
      setRef('');
      onChanged();
    } catch (e: any) {
      onNotice(e?.message === 'inputs_frozen' ? 'The input snapshot is frozen — execution already started from it.'
        : e?.message === 'folder_not_found' ? 'No folder with that ID in this workspace.'
          : e?.message === 'file_not_found' ? 'No file with that ID in this workspace.'
            : `Could not add input (${e?.message || 'error'})`);
    } finally { setAdding(false); }
  };
  return <section className="winputs" aria-label="Input snapshot">
    {hasInputs && inputs && <>
      <div className="winputs-head">
        <span className="winputs-kicker">Input snapshot</span>
        {frozen
          ? <span className="winputs-state frozen">Frozen · {fmtDateTime(inputs.frozen_at)}</span>
          : <span className="winputs-state open">Recorded at start · freezes when the agent picks this up</span>}
      </div>
      {inputs.folders.map((f) => <div className="winputs-folder" key={f.folder_id}>
        <Link className="winputs-folder-link" to={`/files/${encodeURIComponent(f.folder_id)}`}>{f.path || f.name}</Link>
        <span className="winputs-live">live folder · stays editable</span>
      </div>)}
      {inputs.file_ids.map((fid) => <div className="winputs-folder" key={fid}>
        <Link className="winputs-folder-link mono" to={`/files/${encodeURIComponent(fid)}/edit`}>{fid}</Link>
        <span className="winputs-live">file</span>
      </div>)}
      <p className="winputs-meta">
        <span>{inputs.manifest.length} file{inputs.manifest.length === 1 ? '' : 's'} pinned</span>
        <span className="sep">·</span>
        <span>manifest <span className="mono">{inputs.manifest_hash.slice(0, 12)}</span></span>
        {live?.missing && <span className="winputs-changed"> · The live folder is gone; this snapshot stays as recorded.</span>}
        {!live?.missing && live?.changed === true && <span className="winputs-changed"> · The live folder has changed since this snapshot; the snapshot stays as recorded.</span>}
      </p>
      <details className="winputs-list">
        <summary>Manifest ({inputs.manifest.length} file{inputs.manifest.length === 1 ? '' : 's'})</summary>
        <ul>
          {inputs.manifest.map((e) => <li key={e.file_id}>
            <Link className="winputs-path mono" to={`/files/${encodeURIComponent(e.file_id)}/edit`}>{e.path}</Link>
            <span className="winputs-entry-meta">{bytesLabel(e.size)} · {e.mime}{e.version_id ? <> · <span className="mono">{e.version_id}</span></> : null}</span>
          </li>)}
        </ul>
      </details>
      {!frozen && <form className="winputs-add" onSubmit={(e) => { e.preventDefault(); addInput(); }}>
        <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Add a folder or file ID…"
          aria-label="Folder or file ID" />
        <button type="submit" disabled={busy || adding || !ref.trim()}>{adding ? 'Adding…' : 'Add input'}</button>
      </form>}
    </>}
    {hasOutputs && outputs && <div className="winputs-outputs">
      <span className="winputs-kicker">Produced by this session</span>
      <ul>
        {outputs.map((o) => <li key={`${o.file_id}:${o.version_id || ''}`}>
          <Link className="winputs-path mono" to={`/files/${encodeURIComponent(o.file_id)}/edit`}>{o.path || o.filename || o.file_id}</Link>
          <span className="winputs-entry-meta">{bytesLabel(o.size)} · {o.mime}</span>
        </li>)}
      </ul>
    </div>}
  </section>;
}

export default function WorkThread() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  const [modeMenu, setModeMenu] = React.useState(false);
  const modeBtn = React.useRef<HTMLButtonElement | null>(null);
  const [sessionMenu, setSessionMenu] = React.useState(false);
  const sessionBtn = React.useRef<HTMLButtonElement | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [farUp, setFarUp] = React.useState(false);
  const atBottomRef = React.useRef(true);
  const [pick, setPick] = React.useState<{ skill?: string; deliver_to?: DeliverTo }>({});
  const exploreWfs = useWorkflowCatalog('explore');
  const [pendingInteraction, setPendingInteraction] = React.useState<WorkInteraction | null>(null);
  const [atBottom, setAtBottom] = React.useState(true);
  const [now, setNow] = React.useState(Date.now());
  const scroller = React.useRef<HTMLDivElement | null>(null);
  const input = React.useRef<HTMLTextAreaElement | null>(null);
  const state = useQuery({
    queryKey: ['work', id],
    queryFn: () => api(`/work/${encodeURIComponent(id)}`) as Promise<WorkState>,
    refetchInterval: (q) => {
      const s = q.state.data?.work?.state || '';
      if (TERMINAL.includes(s)) return false;
      // Blocked is settled, not running: slow the poll down but keep it alive so a
      // late agent result (the step may have finished after contact was lost) still
      // lands without a manual refresh.
      return s === 'blocked' ? 5000 : 1600;
    },
  });
  const s = state.data;
  const proposedPlan = Boolean(s?.currentPlan && s.currentPlan.status === 'proposed' && s.work?.state === 'awaiting_direction');
  // Skill + destination options are loaded only while a plan is proposed. The
  // proposed-plan card is the single place these controls exist.
  const draftQuery = useQuery({
    queryKey: ['work-draft', id, s?.work?.state, s?.currentPlan?.id],
    queryFn: () => api(`/work/${encodeURIComponent(id)}/draft`) as Promise<DraftOptions>,
    enabled: Boolean(id && proposedPlan),
    staleTime: 3000,
  });
  const planOptions = draftQuery.data;
  const planSkills = planOptions?.skills || planOptions?.eligible || [];
  const planDestinations = planOptions?.destinations || [];
  React.useEffect(() => { setPick({}); }, [s?.currentPlan?.id]);
  const exploreMode = s?.work?.mode === 'explore';
  // A stored skill no longer in the installed catalog is treated as no skill.
  const planSkillObsolete = Boolean(s?.currentPlan?.skill) && planOptions?.planSkillAvailable === false;
  const declaredSkill = s?.currentPlan?.skill && !planSkillObsolete ? s.currentPlan.skill : null;
  const declaredDeliverTo = s?.currentPlan?.deliverTo || null;
  // Ordinary (non-explore) execution: a plan that declares neither a skill nor a
  // destination runs with the agent's default capabilities and creates no Artifact.
  const planDefaultAction = !exploreMode && !declaredSkill && !declaredDeliverTo;
  // Show the plan's declared choice or an explicit human pick — never the old
  // /draft fallback (a drafting skill + Orbit Artifact) that coerced ordinary
  // guided plans into a writing workflow.
  const chosenSkill = pick.skill ?? declaredSkill
    ?? (exploreMode ? (planOptions?.default || '') : '');
  const chosenDeliverTo = pick.deliver_to ?? declaredDeliverTo
    ?? (exploreMode ? (planOptions?.defaultDeliverTo ?? { kind: 'artifact' as const, mode: 'new' as const }) : null);
  const activeStatus = s?.activeAction?.status || '';
  const running = ['claimed', 'working', 'needs_input'].includes(activeStatus);
  const queued = activeStatus === 'pending';
  const elapsed = running && s?.activeAction ? Math.max(0, Math.round((now - +new Date(s.activeAction.createdAt || now)) / 1000)) : 0;

  React.useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  React.useEffect(() => { atBottomRef.current = atBottom; }, [atBottom]);
  const jumpToBottom = React.useCallback(() => {
    const el = scroller.current; if (!el) return;
    el.scrollTop = el.scrollHeight; setAtBottom(true); setFarUp(false);
  }, []);
  // Opening a session starts at the latest turn, like a chat.
  const initialized = React.useRef('');
  React.useEffect(() => { initialized.current = ''; }, [id]);
  React.useEffect(() => {
    if (!s || initialized.current === id) return;
    initialized.current = id;
    const jump = () => {
      const el = scroller.current; if (!el) return;
      // Opening a session shows the session: title, status and the start of the
      // thread are in the first paint. Scrolling is what moves the title out of
      // view (D04); opening must never land on the last line of a thread and push
      // the heading under the sticky header. When the thread is taller than the
      // viewport, `atBottom` is false and the "Scroll to latest" control is offered.
      el.scrollTop = 0;
      const dist = el.scrollHeight - el.clientHeight;
      setAtBottom(dist < 120);
      setFarUp(dist > el.clientHeight + 120);
    };
    requestAnimationFrame(jump); const t = setTimeout(jump, 180); return () => clearTimeout(t);
  }, [s, id]);
  React.useEffect(() => {
    if (!atBottom) return;
    const el = scroller.current; if (el) el.scrollTop = el.scrollHeight;
  }, [s?.messages?.length, s?.currentPlan?.id, s?.interactions?.length, atBottom]);

  React.useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    const onViewport = () => {
      const kb = vv ? Math.max(0, window.innerHeight - vv.height - (vv.offsetTop || 0)) : 0;
      root.style.setProperty('--work-kb', `${kb}px`);
      // The page height follows the visual viewport so the composer sits
      // directly above the on-screen keyboard rather than under it.
      if (vv?.height) root.style.setProperty('--vvh', `${vv.height}px`);
    };
    onViewport();
    vv?.addEventListener('resize', onViewport);
    vv?.addEventListener('scroll', onViewport);
    return () => {
      vv?.removeEventListener('resize', onViewport);
      vv?.removeEventListener('scroll', onViewport);
      root.style.removeProperty('--work-kb');
      root.style.removeProperty('--vvh');
      document.body.classList.remove('keyboard-open');
    };
  }, []);

  // Keyboard behaviour (DESIGN §1.4): on a touch device, focusing the composer
  // slides the bottom Dock out of the way and keeps the latest message in view.
  const touchDevice = () => typeof window !== 'undefined'
    && ((window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || window.innerWidth <= 1023);
  const composerFocus = () => {
    if (!touchDevice()) return;
    document.body.classList.add('keyboard-open');
    requestAnimationFrame(() => { if (atBottomRef.current) jumpToBottom(); });
  };
  const composerBlur = () => { document.body.classList.remove('keyboard-open'); };

  const onScroll = () => {
    const el = scroller.current; if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAtBottom(distance < 120);
    // Only after the reader has scrolled more than one viewport up from the
    // bottom (DESIGN §1.4), not on every small scroll.
    setFarUp(distance > el.clientHeight + 120);
  };
  const refresh = () => qc.invalidateQueries({ queryKey: ['work', id] });
  const setSessionWorkflow = async (skill: string) => {
    if (busy) return;
    setBusy(true); setNotice('');
    try {
      await api(`/work/${encodeURIComponent(id)}/workflow`, {
        method: 'POST',
        body: JSON.stringify({ workflow: skill || null, idempotencyKey: crypto.randomUUID() }),
      });
      refresh();
    } catch (e: any) {
      setNotice(`Could not change workflow: ${e.message}`);
    } finally { setBusy(false); }
  };

  const answerInComposer = (item: WorkInteraction) => {
    setPendingInteraction(item);
    setText('');
    input.current?.focus();
  };

  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true); setNotice('');
    const body = text.trim();
    if (pendingInteraction) {
      try {
        await api(`/work/${encodeURIComponent(id)}/interactions/${encodeURIComponent(pendingInteraction.id)}/respond`, {
          method: 'POST', body: JSON.stringify({ option: null, text: body, idempotencyKey: crypto.randomUUID() }),
        });
        setText(''); setPendingInteraction(null); refresh();
      } catch (e: any) { setNotice(`Not sent: ${e.message}`); } finally { setBusy(false); }
      return;
    }
    try {
      const res: any = await api(`/work/${encodeURIComponent(id)}/messages`, {
        method: 'POST', body: JSON.stringify({ text: body, idempotencyKey: crypto.randomUUID() }),
      });
      setText('');
      setNotice(res.queued ? 'Feedback received — applying after the current step.' : '');
      setAtBottom(true);
      refresh();
    } catch (e: any) { setNotice(`Not sent: ${e.message}`); } finally { setBusy(false); }
  };
  const accept = async (dispositions?: Record<string, string>) => {
    if (busy || !s?.currentPlan) return;
    setBusy(true); setNotice('');
    try {
      const body: any = {
        planId: s.currentPlan.id,
        idempotencyKey: crypto.randomUUID(),
      };
      // Only an explicit human picker change is sent as an override; an ordinary
      // default plan posts neither skill nor deliver_to (DESIGN D2 §2.3).
      if (pick.skill !== undefined) body.skill = pick.skill;
      if (pick.deliver_to !== undefined) body.deliver_to = pick.deliver_to;
      // Structured approval scope (K09A §3.5): only the ids the person changed,
      // never prose. An untouched item keeps the plan's proposed disposition.
      if (dispositions && Object.keys(dispositions).length) body.dispositions = dispositions;
      await api(`/work/${encodeURIComponent(id)}/plan/accept`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      refresh();
    } catch (e: any) {
      const code = String(e.message || '');
      const friendly = code === 'empty_scope'
        ? 'Nothing is included — keep at least one item to approve.'
        : code === 'conditional_requires_condition'
          ? 'That item needs a condition before it can be held.'
          : code === 'invalid_disposition'
            ? 'That item change was not accepted — review the list and try again.'
            : '';
      setNotice(friendly ? `Could not accept: ${friendly}` : `Could not accept: ${e.message}`);
    } finally { setBusy(false); }
  };
  const pickPlan = async (patch: { skill?: string; deliver_to?: DeliverTo }) => {
    if (!s?.currentPlan || busy) return;
    setPick((p) => ({ ...p, ...patch }));
    setNotice('');
    try {
      await api(`/work/${encodeURIComponent(id)}/plan`, {
        method: 'POST',
        body: JSON.stringify({ planId: s.currentPlan.id, ...patch }),
      });
      refresh();
    } catch (e: any) {
      setPick({});
      setNotice(`Could not update the plan: ${e.message}`);
    }
  };
  const changeApproach = () => {
    setText('Change approach: ');
    input.current?.focus();
  };
  const respond = async (item: WorkInteraction, option: string | null, answer: string) => {
    if (busy) return;
    setBusy(true); setNotice('');
    try {
      await api(`/work/${encodeURIComponent(id)}/interactions/${encodeURIComponent(item.id)}/respond`, {
        method: 'POST', body: JSON.stringify({ option, text: answer, idempotencyKey: crypto.randomUUID() }),
      });
      refresh();
    } catch (e: any) { setNotice(`Could not respond: ${e.message}`); } finally { setBusy(false); }
  };
  const switchMode = async (target: WorkMode) => {
    if (busy || !s) return;
    setModeMenu(false); setBusy(true); setNotice('');
    try {
      const res: any = await api(`/work/${encodeURIComponent(id)}/mode`, {
        method: 'POST', body: JSON.stringify({ mode: target, idempotencyKey: crypto.randomUUID() }),
      });
      setNotice(res.pending ? `Switching to ${target === 'explore' ? 'Explore' : 'Guided'} after the current step.` : '');
      refresh();
    } catch (e: any) { setNotice(`Could not switch: ${e.message}`); } finally { setBusy(false); }
  };
  const closeWork = async () => {
    if (busy) return;
    setBusy(true); setNotice('');
    try { await api(`/work/${encodeURIComponent(id)}/close`, { method: 'POST', body: '{}' }); refresh(); }
    catch (e: any) { setNotice(`Could not close: ${e.message}`); } finally { setBusy(false); }
  };
  const stop = async () => {
    if (!confirm('Stop this Work session? Queued actions will not run.')) return;
    setBusy(true);
    try { await api(`/work/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }); refresh(); }
    catch (e: any) { setNotice(e.message); } finally { setBusy(false); }
  };

  if (state.isLoading) return <div className="work-page"><div className="work-main"><p className="empty">Loading…</p></div></div>;
  if (state.error || !s) return <div className="work-page"><div className="work-main"><p className="empty">Could not load this session.</p></div></div>;

  const w = s.work;
  // Structured origin (new sessions) or a legacy genesis note (older sessions).
  const origin = w.genesis?.origin || null;
  // Group names travel with the origin (`details.groups`); the plan card joins
  // them to each item's group id so a batch reads by name, not by letter (K17-D1).
  const planGroups = origin?.details && typeof origin.details === 'object' ? (origin.details as any).groups : undefined;
  const legacyInboxRef = !origin && w.genesis && w.genesis.type === 'inbox' ? (w.genesis.ref || '') : '';
  const originTo = origin?.inbox_ref
    ? `/inbox?item=${encodeURIComponent(origin.inbox_ref)}`
    : (legacyInboxRef ? `/inbox?item=${encodeURIComponent(legacyInboxRef)}` : '');
  const copyId = async () => {
    try {
      await copyText(w.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard unavailable: the menu simply stays open */ }
  };
  const closeConfirmed = async () => {
    setSessionMenu(false);
    if (!confirm('Close this Work session? Queued actions will not run.')) return;
    await closeWork();
  };
  const explore = w.mode === 'explore';
  // An Execute-task session is its own mode: it starts working immediately and
  // has no plan gate. Name it honestly in the header rather than calling it Guided.
  const execute = String((w as any).mode || '') === 'execute';
  const modeLabel = execute ? 'Execute' : explore ? 'Explore' : 'Guided';
  // A retry is genuinely scheduled when the last action is stale below its cap;
  // that is different from a settled failure, which the thread explains in words.
  const retrying = !running && !queued && s.lastAction?.status === 'stale'
    && (s.lastAction.attempts ?? 0) < (s.lastAction.maxAttempts ?? 3);
  const otherMode: WorkMode = explore ? 'guided' : 'explore';
  const openInteractions = s.interactions.filter((i) => i.state === 'open' && !TERMINAL.includes(w.state));
  const lastPlanMessage = s.messages.filter((m) => m.kind === 'plan').at(-1)?.id;
  // Stored results are the record of what the agent actually did. A result is
  // attached to every turn that shares its actionId — not only to turns whose
  // kind happened to be 'result'. A plan turn that also reported a result (the
  // shape in the audit) stored the result and rendered nothing.
  const results = (Array.isArray(s.work.results) ? s.work.results : []).filter(Boolean);
  const allResults = results.length ? results : (s.work.result ? [s.work.result] : []);
  const resultsByAction = new Map(allResults.filter((r: any) => r && r.actionId).map((r: any) => [r.actionId, r]));
  const latestResult = allResults.length ? allResults[allResults.length - 1] : null;
  const isLatestResult = (r: any) => Boolean(r) && r === latestResult;
  // A plan may only claim "proposed" while approval is actually possible. A plan
  // that was executed is persisted as applied; older rows that still say
  // proposed are rendered without an approval claim instead of advertising a
  // button that cannot exist. PlanCard derives the visible verdict from both the
  // stored status and the steps, so this is the single approval gate.
  const canAccept = w.state === 'awaiting_direction' && s.currentPlan?.status === 'proposed';
  const planPicks = {
    skills: planSkills,
    destinations: planDestinations,
    skill: chosenSkill,
    deliverTo: destinationValue(chosenDeliverTo),
    defaultAction: planDefaultAction,
    skillObsolete: planSkillObsolete,
    onPick: pickPlan,
  };
  const lastActionFailure = !running && !queued && !retrying && s.lastAction && (
    s.lastAction.status === 'failed'
    || (s.lastAction.status === 'stale' && (s.lastAction.attempts ?? 0) >= (s.lastAction.maxAttempts ?? 3))
  );
  // The settled failure path already writes a system message explaining the
  // outcome. Only add the notice when no such message exists (older rows).
  const failureExplained = s.messages.some((m) => m.kind === 'action_failed');
  const orphanResults = allResults.filter((r: any) => !r.actionId || !s.messages.some((m) => m.actionId === r.actionId));
  const renderedResultActions = new Set<string>();

  return <div className="work-page">
    <header className="work-top"><div className="work-top-in">
      <Link className="work-back" to="/work" aria-label="Back to Work">←</Link>
      <span className="work-head-title" title={w.title}>{w.title}</span>
      <div className="work-mode">
        <button ref={modeBtn} className="work-mode-btn" type="button" aria-haspopup="menu" aria-expanded={modeMenu} onClick={() => setModeMenu((v) => !v)}>
          {modeLabel} <span aria-hidden="true">⌄</span>
        </button>
        {modeMenu && <AnchoredMenu anchorRef={modeBtn} onClose={() => setModeMenu(false)} label="Work mode">
          {execute ? (<>
            <button type="button" role="menuitem" onClick={() => switchMode('guided')}>Switch to Guided</button>
            <button type="button" role="menuitem" onClick={() => switchMode('explore')}>Switch to Explore</button>
          </>) : (
            <button type="button" role="menuitem" onClick={() => switchMode(otherMode)}>Switch to {otherMode === 'explore' ? 'Explore' : 'Guided'}</button>
          )}
          <button type="button" role="menuitem" className="muted" onClick={() => setModeMenu(false)}>Cancel</button>
        </AnchoredMenu>}
      </div>
      {explore && exploreWfs.length > 0 && <select className="work-wf-select work-wf-header"
        value={(w as any).workflow || ''} onChange={(e) => setSessionWorkflow(e.target.value)}
        disabled={busy} aria-label="Explore workflow">
        <option value="">Default</option>
        {exploreWfs.map((wf) => <option key={wf.skill} value={wf.skill}>{wf.label}</option>)}
      </select>}
      <span className={`work-state ${w.awaitingReview ? 'review' : w.state}`} title={workStateLabel(w)}>{workStateLabel(w)}</span>
      {running && <span className="work-live"><i />{elapsed}s</span>}
      {!TERMINAL.includes(w.state) && <button className="work-stop" type="button" onClick={stop} disabled={busy}>Stop</button>}
      <div className="work-menu-wrap">
        <button ref={sessionBtn} className="work-overflow-btn" type="button" aria-label="Session menu"
          aria-haspopup="menu" aria-expanded={sessionMenu} onClick={() => setSessionMenu((v) => !v)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" />
          </svg>
        </button>
        {sessionMenu && <AnchoredMenu anchorRef={sessionBtn} onClose={() => setSessionMenu(false)}
          className="work-mode-menu work-overflow-menu" label="Session menu">
          <button type="button" role="menuitem" onClick={copyId}>{copied ? 'ID copied' : 'Copy ID'}</button>
          {originTo && <Link role="menuitem" className="menu-link" to={originTo} onClick={() => setSessionMenu(false)}>Open in Inbox</Link>}
          {!TERMINAL.includes(w.state) && <button type="button" role="menuitem" onClick={closeConfirmed}>Close session</button>}
          {explore && exploreWfs.length > 0 && <label className="work-sheet-wf">
            <span>Explore workflow</span>
            <select className="work-wf-select work-wf-sheet"
              value={(w as any).workflow || ''} onChange={(e) => setSessionWorkflow(e.target.value)}
              disabled={busy} aria-label="Explore workflow">
              <option value="">Default</option>
              {exploreWfs.map((wf) => <option key={wf.skill} value={wf.skill}>{wf.label}</option>)}
            </select>
          </label>}
          <div className="work-menu-sep" role="separator" />
          <Link role="menuitem" className="menu-link" to="/workflows" onClick={() => setSessionMenu(false)}>Workflows</Link>
          <Link role="menuitem" className="menu-link" to="/saved" onClick={() => setSessionMenu(false)}>Saved</Link>
          <Link role="menuitem" className="menu-link" to="/settings" onClick={() => setSessionMenu(false)}>Settings</Link>
          <form method="post" action="/__orbit/logout">
            <button type="submit" role="menuitem" className="menu-danger">Lock Orbit</button>
          </form>
        </AnchoredMenu>}
      </div>
    </div>
    <div className="work-top-nav"><MastheadNav /></div>
    </header>

    <div className="work-scroll" ref={scroller} onScroll={onScroll}>
      <main className="work-main">
        <h1 className="work-title">{w.title}</h1>
        {origin ? <OriginCard origin={origin} capturedAt={w.genesis?.captured_at} /> : (() => {
          // No structured origin: an Inbox move shows the deep link, and any other
          // genesis (artifact, note, folder, blank) keeps the link back to its
          // source that the pre-K07 meta line carried — never dropping it, and
          // never labelling an artifact or note session as "Inbox".
          const g: any = (w as any).genesis || null;
          const gKind = String(g?.type || '');
          const gText = g?.title || g?.ref || '';
          if (!originTo && !g?.url && !gText) return null;
          const kindLabel = gKind === 'artifact' ? 'Artifact' : gKind === 'folder' ? 'folder' : gKind === 'note' ? 'note' : 'source';
          return (
            <p className="work-meta">
              {originTo
                ? <Link to={originTo}>Started from Inbox</Link>
                : <>
                    <span>Started from {kindLabel}</span>
                    {gText ? <>{' · '}{g?.url ? <a href={String(g.url)} target="_blank" rel="noreferrer">{gText}</a> : gText}</> : null}
                  </>}
              {g?.captured_at ? ` · ${fmtDate(g.captured_at)}` : ''}
            </p>
          );
        })()}
        <InputsPanel id={id} inputs={s.inputs} outputs={s.outputs} busy={busy} onChanged={refresh} onNotice={setNotice} />
        {s.brief?.content && <BriefCard brief={s.brief} />}
        {explore && !s.currentPlan && <DraftPanel id={id} work={w} briefRevision={s.brief?.revision || 0} />}
        {(s.currentPlan || !explore) && w.draft && draftDone(w.draft)}
        <ChatList>
        {s.messages.map((m) => <React.Fragment key={m.id}>
          {m.role === 'user' ? (() => {
            const t = normalizeContent(m.text);
            if (m.kind === 'genesis' && (w as any).dictation?.likely) {
              return <DictationCard text={m.text} at={m.createdAt} />;
            }
            const doc = t.length > 600 || /^#{1,6}\s/m.test(t);
            return <ChatTurn role="user" className={doc ? 'doc' : ''}><Markdown body={m.text} /></ChatTurn>;
          })()
            : m.role === 'system' ? (
              m.kind === 'genesis' ? (
                origin ? null /* rendered once as the OriginCard above */
                  : <details className="origin-legacy"><summary>{String((w as any).genesis?.type || '') === 'inbox' ? 'Original Inbox context' : 'Original context'}</summary><Markdown body={m.text} /></details>
              ) : m.kind === 'action_failed' ? <ChatNote className="note-warn">{m.text}</ChatNote>
                : <ChatNote>{m.text}</ChatNote>
            )
              : (() => {
                  const attached = m.actionId ? resultsByAction.get(m.actionId) : null;
                  const r = attached && !renderedResultActions.has(String(m.actionId)) ? attached : null;
                  if (r) renderedResultActions.add(String(m.actionId));
                  if (!r) return <ChatTurn role="agent" className={m.kind || ''}><Markdown body={m.text} /></ChatTurn>;
                  const older = !isLatestResult(r);
                  const block = <ResultBlock result={r} title={w.title} prose={m.text} older={older} />;
                  return older
                    ? <details className="wresult-wrap"><summary>Earlier result · {fmtDateTime(r.at)}</summary>{block}</details>
                    : block;
                })()}
          {m.id === lastPlanMessage && s.currentPlan && <PlanCard plan={s.currentPlan} onAccept={accept} onChange={changeApproach} busy={busy} canAccept={canAccept} workState={w.state} picks={canAccept ? planPicks : undefined} groups={planGroups} />}
        </React.Fragment>)}
        {s.currentPlan && !lastPlanMessage && <PlanCard plan={s.currentPlan} onAccept={accept} onChange={changeApproach} busy={busy} canAccept={canAccept} workState={w.state} picks={canAccept ? planPicks : undefined} groups={planGroups} />}
        {openInteractions.map((i) => <InteractionCard key={i.id} item={i} busy={busy} onRespond={(o, t) => respond(i, o, t)} onCustom={() => answerInComposer(i)} />)}
        {running && <ChatTurn role="agent" className="activity" aria-live="polite">
          <span className="pulse" aria-hidden="true" />
          <span>{s.activeAction?.kind === 'draft' ? 'Writing the draft from the brief…' : s.activeAction?.mode === 'explore' ? 'Thinking this through…' : s.activeAction?.mode === 'plan' ? 'Reading the source and building a plan…' : 'Working — progress will appear here.'}</span>
        </ChatTurn>}
        {queued && <ChatNote className="work-pending">Queued — waiting for the agent to pick this up.</ChatNote>}
        {retrying && <ChatNote className="work-pending">The agent was interrupted. Orbit will retry automatically.</ChatNote>}
        {lastActionFailure && !failureExplained && <ChatTurn role="agent" className="failed work-failed">
          The last step failed{s.lastAction?.error ? ` — ${s.lastAction.error}` : ''}. Nothing is running; reply below to start a new step.
        </ChatTurn>}
        {!running && !queued && w.state === 'blocked' && <ChatNote className="work-pending">Nothing is running. Reply below to start the next step.</ChatNote>}
        {w.pendingMode && <ChatNote className="work-pending">Switching to {w.pendingMode === 'explore' ? 'Explore' : 'Guided'} after the current step.</ChatNote>}
        <div className="work-end" />
        </ChatList>
        {orphanResults.map((r: any, i: number) => {
          const older = !isLatestResult(r);
          const key = r.actionId || r.at || `orphan-result-${i}`;
          const block = <ResultBlock result={r} title={w.title} older={older} />;
          return older
            ? <details key={key} className="wresult-wrap"><summary>Earlier result · {fmtDateTime(r.at)}</summary>{block}</details>
            : <React.Fragment key={key}>{block}</React.Fragment>;
        })}
      </main>
    </div>

    {farUp && <button className="work-jump" type="button" aria-label="Scroll to latest" title="Scroll to latest" onClick={jumpToBottom}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 5v14m0 0 6-6m-6 6-6-6"/></svg>
    </button>}

    {notice && <div className="work-notice">{notice}</div>}
    <div className="work-composer">
      {pendingInteraction && <div className="work-answering">
        <span>Answering: {pendingInteraction.prompt.slice(0, 90)}</span>
        <button type="button" onClick={() => setPendingInteraction(null)} aria-label="Cancel answer">×</button>
      </div>}
      {w.feedbackPending && <div className="work-pending">Feedback queued — applying at the next safe step.</div>}
      <ChatComposer
        value={text}
        onChange={setText}
        onSend={send}
        inputRef={input}
        disabled={w.state === 'cancelled'}
        busy={busy}
        enterKeyHint="send"
        onFocus={composerFocus}
        onBlur={composerBlur}
        legend={explore ? 'Add a thought to this session' : 'Reply to this session'}
        placeholder={w.state === 'cancelled' ? 'This session is stopped.' : w.state === 'completed' ? 'Reply to continue this completed session…' : explore ? 'Add a thought, challenge, or direction…' : running ? 'Redirect or add context — applies after the current step…' : 'Reply, redirect, or add context…'}
        foot={running || queued || retrying
          ? <ChatStatus state={running ? 'working' : ''} text={running ? 'Working' : queued ? 'Queued' : 'Retrying'}
              timing={running && elapsed ? `${elapsed}s` : undefined} />
          : undefined}
      />
    </div>

    <Dock className="work-dock" />
  </div>;
}

export async function startWorkFromSource(input: {
  type: string; ref: string; title: string; url: string; snapshot: string; summary?: string; mode?: WorkMode;
}): Promise<string> {
  const artifactId = input.type === 'artifact' ? input.ref : '';
  const res: any = await api('/work', {
    method: 'POST',
    body: JSON.stringify({
      title: input.title,
      goal: input.summary || input.title,
      mode: input.mode || 'guided',
      ...(artifactId ? { artifact_id: artifactId } : {}),
      genesis: {
        type: input.type, ref: input.ref, title: input.title, url: input.url,
        snapshot: input.snapshot, summary: input.summary || '',
        ...(artifactId ? { artifact_id: artifactId } : {}),
      },
      idempotencyKey: crypto.randomUUID(),
    }),
  });
  return res.work.id;
}
