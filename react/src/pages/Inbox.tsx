import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, InboxItem, InboxOutcomeName, InboxRefView, InboxWorkOption } from '../api';
import { plainText } from '../plain-text.js';
import { countLabel, groupLabelFor } from '../action-items.js';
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

const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) || []);

/* One body source (DESIGN D4 §4.2).
 *
 * The lead a reader sees is either an authored summary or the server's derived
 * prefix of the body. Showing that same opening again inside the expanded note is
 * the duplication the Inbox screenshots flagged. `bodyAfterLead` returns the body
 * minus the words the lead already carried. It compares word tokens rather than
 * raw characters so Markdown flattening, link suffixes and a server summary cut on
 * a sentence/word boundary still match; when the lead is not the body's opening
 * (an authored summary that paraphrases), the body is returned untouched.
 */
function bodyAfterLead(item: InboxItem): string {
  const body = plain(item.body);
  if (!body) return '';
  const rawSummary = plain(item.summary);
  const lt = tokens(rawSummary.replace(/…$/, ''));
  if (lt.length < 3) return body;
  const bt = tokens(body);
  let n = 0;
  while (n < lt.length && n < bt.length && lt[n] === bt[n]) n += 1;
  const exact = n === lt.length;
  const truncated = /…$/.test(rawSummary);
  const cut = !exact && (item.summary_derived === true || truncated)
    && n >= Math.max(3, Math.ceil(lt.length * 0.6));
  if (!exact && !cut) return body;
  // Character index just past the last word the lead covered.
  const re = /[A-Za-z0-9]+/g;
  let m: RegExpExecArray | null;
  let seen = 0;
  let end = 0;
  while ((m = re.exec(body))) {
    seen += 1;
    if (seen === n) { end = m.index + m[0].length; break; }
  }
  if (!end) return body;
  const paraEnd = body.indexOf('\n\n', end);
  const tail = body.slice(end, paraEnd === -1 ? body.length : paraEnd);
  const next = paraEnd === -1 ? '' : body.slice(paraEnd).replace(/^\n+/, '');
  // The rest of the lead's own paragraph is only punctuation/markdown noise:
  // drop the whole paragraph and keep what follows.
  if (tokens(tail).length === 0) return next.trim();
  const rest = tail.replace(/^[\s).,:;—–-]+/, '').trim();
  return [rest, next.trim()].filter(Boolean).join('\n\n');
}

/* Multi-item batches (DESIGN D4 §4.4, case 4): a one-line summary of what the
 * person is being asked to review, computed from the normalized `item.items`
 * (disposition counts when the server supplied them, else groups/optional), or
 * from the legacy numeric `details.items` + `details.optional_items`/`groups`.
 */
function batchLine(item: InboxItem): string {
  const items = item.items || [];
  const total = Number(item.items_count ?? items.length) || 0;
  if (!total) return '';
  const d = item.details || {};
  const optional = Array.isArray(d.optional_items) ? d.optional_items.length : 0;
  if (items.length) {
    if (items.some((i) => Boolean(i.disposition))) {
      const c = { included: 0, excluded: 0, conditional: 0, blocked: 0 };
      for (const i of items) {
        const disp = i.disposition === 'excluded' || i.disposition === 'conditional' || i.disposition === 'blocked'
          ? i.disposition : 'included';
        c[disp] += 1;
      }
      const parts = [countLabel(total), `${c.included} included`, `${c.excluded} skipped`, `${c.conditional} conditional`];
      if (c.blocked) parts.push(`${c.blocked} blocked`);
      return parts.join(' · ');
    }
    const groups = new Set(items.map((i) => i.group).filter(Boolean) as string[]);
    const parts = [countLabel(total)];
    if (groups.size > 1) parts.push(`${groups.size} groups`);
    if (optional) parts.push(`${optional} optional`);
    return parts.join(' · ');
  }
  const parts = [countLabel(total)];
  const groups = typeof d.groups === 'number' ? d.groups : 0;
  if (groups > 1) parts.push(`${groups} groups`);
  if (optional) parts.push(`${optional} optional`);
  return parts.join(' · ');
}

/* What a single decision asks for, as its choice labels (free-text options are
 * prompts for an instruction, not choices, and are left out of the line). */
function choiceLabels(item: InboxItem): string[] {
  const out: string[] = [];
  for (const c of item.choices || []) {
    const label = String(typeof c === 'string' ? c : c?.label ?? '').trim();
    if (!label || FREE_TEXT.test(label)) continue;
    out.push(label);
  }
  return out;
}

function itemStateText(it: { disposition?: string; status?: string; condition?: string; requires?: string[] }): string {
  if (it.condition) return `Only if ${it.condition}`;
  if (it.requires && it.requires.length) return `After ${it.requires.join(', ')}`;
  const DISP: Record<string, string> = { included: 'Included', excluded: 'Skipped', conditional: 'Conditional', blocked: 'Blocked' };
  const STATUS: Record<string, string> = { pending: 'Not run yet', active: 'Now', done: 'Done', failed: 'Failed', skipped: 'Skipped', not_run: 'Not run yet' };
  return [it.disposition ? DISP[it.disposition] : '', it.status ? STATUS[it.status] : ''].filter(Boolean).join(' · ');
}

function steps(v?: string[] | string) {
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v || '').split(/\n/).map((x) => x.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean);
}

const FREE_TEXT = /something else|comments|feedback|other/i;

/* Starting Work from an Inbox item (Part III).
 *
 * Every item can be started in any enabled Work mode or workflow — the list is
 * `item.work_options`, read from the installed-workflow registry by the server.
 * The browser never invents an option and never widens one: it posts the chosen
 * mode/workflow to /inbox/:id/outcome and the server validates it, authorizes it
 * and dispatches it.
 *
 *   Execute task  → outcome 'execute', mode 'execute': begin now, no plan gate
 *                   (a bounded action the item presents is still applied as
 *                   exactly that action, server-side).
 *   Guided        → outcome 'work', mode 'guided': plan first, then execute.
 *   Explore       → outcome 'work', mode 'explore': conversation first.
 *   <workflow>    → outcome 'work', mode + skill: the chosen workflow runs on
 *                   the Inbox item's context.
 *
 * The control is a split button — primary (the default for this item) plus a
 * compact caret — so an item stays visually simple and every choice is one tap. */

type MenuAnchor = { k: string; left: number; top: number; width: number; maxHeight: number };

function startLabel(opt: InboxWorkOption) {
  if (opt.kind === 'mode') {
    if (opt.mode === 'execute') return 'Execute task';
    if (opt.mode === 'guided') return 'Move to Work';
    return 'Start exploring';
  }
  return `Start ${opt.label}`;
}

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

/* Internal references (G07 server resolution, G08 presentation).
 *
 * The stored reference is `{kind, id, label}` — never a URL. The server resolves
 * live state and emits `route` only when the target is available; the link
 * target always derives from that resolution. The local fallback below mirrors
 * the same internal routes from the ref itself (still no stored URL) so a ref
 * rendered before/without a route never turns into a raw anchor or a dead end.
 */
const STATE_COPY: Record<string, string> = {
  deleted: 'Deleted',
  expired: 'Expired',
  missing: 'No longer available',
};

function refHref(item: InboxItem, ref: InboxRefView): string | null {
  if (ref.route) return ref.route;
  if (!ref.available || ref.state !== 'ok') return null;
  const id = encodeURIComponent(ref.id);
  const from = `from=inbox:${encodeURIComponent(item.object_id || item.orbit_id || item.id)}`;
  switch (ref.kind) {
    case 'file': return `/files/${id}/view?${from}`;
    case 'folder': return `/files/${id}?${from}`;
    case 'artifact': return `/artifacts/${id}`;
    case 'work': return `/work/${id}`;
    default: return null;
  }
}

/* One reference row. `variant` only changes the visual weight — the primary
 * document is a prominent link, the first two ordinary refs are compact one-line
 * links, and everything else is a quiet row inside the supporting disclosure. A
 * ref the server could not resolve is never promoted and keeps its state tag. */
function RefRow({ item, ref, variant }: { item: InboxItem; ref: InboxRefView; variant: 'primary' | 'compact' | 'supporting' }) {
  const href = refHref(item, ref);
  const label = ref.label || ref.title || ref.id;
  const cloud = ref.kind === 'file' && ref.retrieval === 'on_demand';
  return (
    <li key={`${ref.kind}:${ref.id}`} className={`ib-ref ib-ref--${ref.state}`}>
      {href ? (
        <Link className={`ib-ref-link ib-ref-${variant}`} to={href}>
          <span className="ib-ref-label">{label}</span>
          {cloud && (
            <span className="ib-ref-cloud" title="Stored in the cloud — opens and retrieves automatically.">Retrieves on open</span>
          )}
          <span className="ib-ref-kind">{ref.kind === 'folder' ? 'folder' : ref.kind}</span>
          <span className="ib-ref-arrow" aria-hidden="true">→</span>
        </Link>
      ) : (
        <span className="ib-ref-link ib-ref-dead" aria-disabled="true">
          <span className="ib-ref-label">{label}</span>
          <span className="ib-ref-state">{STATE_COPY[ref.state] || 'Unavailable'}</span>
        </span>
      )}
    </li>
  );
}

/* Linked files and items (DESIGN D4 §4.3).
 *
 * - A ref marked `primary` is the one link that speaks for the item; every other
 *   ref collapses behind "Supporting files (N)".
 * - With no primary, the first two available refs are compact links and the rest
 *   (plus anything unavailable) collapse the same way, so a six-link notification
 *   never fills a phone screen with buttons.
 * - `between` lets the caller place its own disclosure (the full note) between the
 *   primary/compact links and the supporting group.
 * - Nothing is dropped from the DOM: unavailable refs inside the disclosure keep
 *   their quiet state tag, and the group keeps its `ib-refs` container.
 */
function InboxRefs({ item, between }: { item: InboxItem; between?: React.ReactNode }) {
  const refs = item.refs || [];
  if (!refs.length) return null;
  const usable = (r: InboxRefView) => Boolean(refHref(item, r));
  const ok = refs.filter(usable);
  const dead = refs.filter((r) => !usable(r));
  const declared = refs.find((r) => r.primary === true);
  // A dead ref is never promoted: the primary falls back to the ordinary links.
  const primary = declared && ok.includes(declared) ? declared : null;
  const rest = ok.filter((r) => r !== primary);
  const compact = primary ? [] : rest.slice(0, 2);
  const overflow = primary ? rest : rest.slice(2);
  // With no usable link at all, show the unavailable rows as they are rather than
  // hiding the only information the item has behind a disclosure.
  const inlineDead = !primary && rest.length === 0 ? dead : [];
  const hidden = [...overflow, ...dead.filter((r) => !inlineDead.includes(r))];
  const single = !primary && compact.length === 1 && hidden.length === 0;
  return (
    <div className={`ib-refs${single ? ' ib-refs--single' : ''}`} role="group" aria-label="Linked files and items">
      {primary ? (
        <ul className="ib-ref-list ib-ref-list--primary">
          <RefRow item={item} ref={primary} variant="primary" />
        </ul>
      ) : null}
      {compact.length ? (
        <ul className="ib-ref-list ib-ref-list--compact">
          {compact.map((ref) => <RefRow key={`${ref.kind}:${ref.id}`} item={item} ref={ref} variant="compact" />)}
        </ul>
      ) : null}
      {inlineDead.length ? (
        <ul className="ib-ref-list ib-ref-list--dead">
          {inlineDead.map((ref) => <RefRow key={`${ref.kind}:${ref.id}`} item={item} ref={ref} variant="supporting" />)}
        </ul>
      ) : null}
      {between}
      {hidden.length ? (
        <details className="ib-ref-more">
          <summary>Supporting files ({hidden.length})</summary>
          <ul className="ib-ref-list ib-ref-list--more">
            {hidden.map((ref) => <RefRow key={`${ref.kind}:${ref.id}`} item={item} ref={ref} variant="supporting" />)}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** Read-only batch rows (case 4): what the person is being asked to review, with
 *  the current disposition/status when the server supplied one. Toggling happens in
 *  Work after approval — nothing here is a control. */
function BatchItems({ item }: { item: InboxItem }) {
  const items = item.items || [];
  const total = Number(item.items_count ?? items.length) || 0;
  const groups = (item.details || {}).groups;
  if (!items.length) {
    if (!total) return null;
    return <section><h4>Items</h4><p className="ib-batch-note">{countLabel(total)} {total === 1 ? 'is' : 'are'} listed in the linked packet.</p></section>;
  }
  return (
    <details className="ib-items">
      <summary>Review the {countLabel(items.length)}</summary>
      <ul className="ib-item-list">
        {items.map((it) => {
          const state = itemStateText(it);
          // K17-D1: the readable group name beside the item, from details.groups.
          const group = groupLabelFor(groups, it.group);
          return (
            <li key={it.id} className="ib-batch-item" data-item-id={it.id}>
              <span className="ib-batch-main">
                <span className="ib-batch-label">{it.label}</span>
                {group ? <span className="ib-batch-group">{group}</span> : null}
              </span>
              {it.detail ? <span className="ib-batch-detail">{it.detail}</span> : null}
              {state ? <span className="ib-batch-state">{state}</span> : null}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** Expanded "details" body: the same context for all three outcomes. */
function ItemDetails({ item }: { item: InboxItem }) {
  const d = item.details || {};
  const next = steps(d.next_steps);
  const body = bodyAfterLead(item);
  return (
    <div className="ib-dbody">
      <BatchItems item={item} />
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
  const [menu, setMenu] = React.useState<MenuAnchor | null>(null);

  // Close the workflow menu on an outside tap, Escape, resize, or a scroll that is
  // not inside the menu itself — a fixed popover must never outlive its anchor.
  React.useEffect(() => {
    if (!menu) return;
    const inside = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      return Boolean(el && typeof el.closest === 'function' && el.closest('.ib-wfmenu, .ib-split, .ib-wf-trigger'));
    };
    const onDown = (e: Event) => { if (!inside(e.target)) setMenu(null); };
    const onScroll = (e: Event) => { if (!inside(e.target)) setMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    const onResize = () => setMenu(null);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu]);

  /** Open the option menu anchored to the control that opened it, clamped on-screen. */
  const toggleMenu = (k: string, el: HTMLElement | null) => {
    if (menu?.k === k) { setMenu(null); return; }
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(268, vw - 16);
    const left = Math.max(8, Math.min(r.right - width, vw - width - 8));
    const spaceBelow = vh - Math.max(0, r.bottom) - 12;
    const spaceAbove = Math.min(vh, r.top) - 12;
    const placeAbove = spaceBelow < 240 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(160, Math.min(440, placeAbove ? spaceAbove : spaceBelow));
    // Clamp the top so the box always fits on screen, even if the anchor was
    // scrolled or measured while off-screen.
    const top = Math.max(8, Math.min(placeAbove ? r.top - 6 - maxHeight : r.bottom + 6, vh - maxHeight - 8));
    setMenu({ k, left, top, width, maxHeight });
  };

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

  // Back-from-viewer navigation lands on /inbox?item=<inbox_id>. Bring that
  // item into view and mark it so the round trip is legible on a phone.
  // `?item=` may carry either the object id (the element id) or an item's
  // external/orbit id (what Work's "Started from Inbox" link sends, K15).
  const focusItem = params.get('item') || '';
  const matchesFocus = (it: InboxItem, k: string) => Boolean(focusItem)
    && (focusItem === (it.object_id || '') || focusItem === (it.orbit_id || '') || focusItem === k);
  React.useEffect(() => {
    if (!focusItem || q.isLoading) return;
    let el = document.getElementById(`ib-${focusItem}`);
    if (!el) {
      const list: InboxItem[] = [...(q.data?.active || []), ...(q.data?.outbox || [])];
      const hit = list.find((it) => focusItem === (it.orbit_id || '') || focusItem === (it.id || ''));
      if (hit) el = document.getElementById(`ib-${hit.object_id || keyOf(hit)}`);
    }
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
  }, [focusItem, q.isLoading, q.data]);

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

  /** The options this item may start, as the server resolved them from the registry. */
  const optionsFor = (item: InboxItem): InboxWorkOption[] => item.work_options || [];

  /** The option the primary half of the split button runs: Execute task when the item
      presents a bounded action, Guided for any other decision, nothing for an FYI
      (which keeps its quiet "Mark as read" primary). */
  const defaultOption = (item: InboxItem): InboxWorkOption | null => {
    const opts = optionsFor(item);
    if (!opts.length) return null;
    if (offers(item, 'execute')) return opts.find((o) => o.id === 'execute') || null;
    if (offers(item, 'work')) return opts.find((o) => o.id === 'guided') || opts.find((o) => o.kind === 'mode') || null;
    return null;
  };

  const act = async (item: InboxItem, outcome: InboxOutcomeName, opts: { mode?: string; workflow?: string } = {}) => {
    const k = keyOf(item);
    if (busy[k]) return;
    const choices = picked[k] || [];
    const instruction = (note[k] || '').trim();
    if (outcome === 'work' && choices.some((c) => FREE_TEXT.test(c)) && !instruction) {
      setErr((e) => ({ ...e, [k]: 'Add your instruction before moving this to Work.' })); return;
    }
    setBusy((b) => ({ ...b, [k]: opts.mode === 'execute' ? 'execute' : opts.workflow ? `workflow:${opts.workflow}` : outcome }));
    setErr((e) => ({ ...e, [k]: '' }));
    setDenied((d) => ({ ...d, [k]: false }));
    try {
      const r = await api(`/inbox/${encodeURIComponent(k)}/outcome`, {
        method: 'POST',
        body: JSON.stringify({
          outcome,
          ...(opts.mode ? { mode: opts.mode } : {}),
          ...(opts.workflow ? { workflow: opts.workflow } : {}),
          ...(outcome === 'work' ? { choices, instruction } : {}),
          // Mark as read is a triage signal, never an approval: nothing but the
          // outcome (and an optional note) is sent, so the request cannot widen scope.
          ...(outcome === 'read' && instruction ? { instruction } : {}),
        }),
      });
      // Execute task with a server applier finishes inline (no Work). Everything
      // that creates a Work session — Guided, Explore, a workflow, or Execute task
      // run as a Work session — opens that session.
      if (outcome === 'work' || (outcome === 'execute' && (r.workId || opts.mode === 'execute'))) {
        noteBehavior(item, 'moved_to_work', { work_id: r.workId || null, mode: opts.mode || 'guided', workflow: opts.workflow || null });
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
      } else if (e?.message === 'invalid_workflow') {
        setErr((x) => ({ ...x, [k]: body.message || 'That workflow is no longer enabled in this workspace.' }));
      } else if (e?.message === 'explore_disabled') {
        setErr((x) => ({ ...x, [k]: 'Explore is turned off for this deployment.' }));
      } else {
        setErr((x) => ({ ...x, [k]: 'That did not go through. Nothing was lost — try again.' }));
      }
    } finally { setBusy((b) => ({ ...b, [k]: '' })); }
  };

  /** Run one chosen option, whatever kind it is. */
  const runOption = (item: InboxItem, opt: InboxWorkOption) => {
    setMenu(null);
    if (opt.kind === 'mode') {
      if (opt.mode === 'execute') return act(item, 'execute', { mode: 'execute' });
      return act(item, 'work', { mode: opt.mode });
    }
    return act(item, 'work', { mode: opt.mode, workflow: opt.skill });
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

  /** The option menu — Work modes plus the workspace's enabled workflows. */
  const renderMenu = (item: InboxItem) => {
    const k = keyOf(item);
    if (menu?.k !== k) return null;
    const options = optionsFor(item);
    const modes = options.filter((o) => o.kind === 'mode');
    const workflows = options.filter((o) => o.kind === 'workflow');
    const busyHere = Boolean(busy[k]);
    const detailsOpen = open.has(k);
    return (
      <div className="ib-wfmenu" role="menu" aria-label="Start in Work"
        style={{ left: menu.left, top: menu.top, width: menu.width, maxHeight: menu.maxHeight }}>
        <div className="ib-wfmenu-head">Start in Work</div>
        <div className="ib-wfmenu-group" role="group" aria-label="Work mode">
          {modes.map((o) => (
            <button key={o.id} role="menuitem" type="button" className="ib-wfmenu-item" disabled={busyHere}
              data-option={o.id} onClick={() => runOption(item, o)}>
              <span className="ib-wfmenu-label">{o.label}</span>
              <em>{o.mode === 'execute' ? 'start now' : o.mode === 'guided' ? 'plan first' : 'talk it through'}</em>
            </button>
          ))}
        </div>
        {workflows.length ? (
          <div className="ib-wfmenu-group" role="group" aria-label="Workflows">
            <div className="ib-wfmenu-head">Workflows</div>
            {workflows.map((o) => (
              <button key={o.id} role="menuitem" type="button" className="ib-wfmenu-item" disabled={busyHere}
                data-option={o.id} data-workflow={o.skill || ''} onClick={() => runOption(item, o)}>
                <span className="ib-wfmenu-label">{o.label}</span>
                <em>{o.mode === 'explore' ? 'Explore' : 'Guided'}</em>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  /* Informational items — the four-case hierarchy (DESIGN D4 §4.4).
   *
   *   short update      title · meta · the note itself (2–3 lines) · actions
   *   sprint package    title · meta · lead · primary index link · Read full note ·
   *                     Supporting files (N) · actions
   *
   * The lead is one source, never two: an authored summary is shown as the lead and
   * the body only in the disclosure; a derived summary is the body's own opening, so
   * a short note is shown once in full and a long one shows the lead then the
   * remainder. `Read full note` collapses by default when the note is long (> 280
   * chars), when it is a sprint/research package, or when there is a primary link.
   */
  const renderFyi = (item: InboxItem) => {
    const k = keyOf(item);
    const label = (item.label || 'FYI').toUpperCase();
    const unread = item.status === 'pending' && !item.submitted_at;
    const d = item.details || {};
    const refs = item.refs || [];
    // K17-D4: a message can carry a link collection in details.links (the same
    // field a decision renders under Details). It stays reachable here too, behind
    // one quiet disclosure so an FYI never turns into a wall of links.
    const links: { label?: string; url?: string }[] = Array.isArray(d.links) ? (d.links as any[]).filter((l: any) => l && l.url) : [];
    const full = plain(item.body);
    const lead = plain(item.summary);
    const authored = Boolean(lead) && item.summary_derived === false;
    const derived = Boolean(lead) && !authored;
    const rest = bodyAfterLead(item);
    const isSprint = d.kind === 'sprint-completion';
    const hasPrimary = refs.some((r) => r.primary === true && (r.state === 'ok' || !r.state));
    const collapsed = isSprint || hasPrimary || full.length > 280;
    const expanded = open.has(k);
    const bodyId = `ib-full-${item.object_id || k}`;
    const showDisclosure = collapsed && Boolean(rest);
    const noteToggle = showDisclosure ? (
      <div className="ib-fullnote">
        <button type="button" className="ib-link ib-note-toggle" aria-expanded={expanded} aria-controls={bodyId}
          aria-label={expanded ? `Hide the full note for “${item.title}”` : `Read the full note for “${item.title}”`}
          onClick={() => toggleOpen(k)}>
          {expanded ? 'Hide full note' : 'Read full note'}
        </button>
        {expanded ? <p className="ib-fyi-body" id={bodyId}>{rest}</p> : null}
      </div>
    ) : null;
    // Short notes render the note itself once: derived → the body (its opening IS
    // the lead); authored → the summary lead plus whatever the body adds.
    const shortBody = !collapsed ? (authored ? rest : full) : '';
    return (
      <article
        className={`ib-item ib-item--fyi${matchesFocus(item, k) ? ' ib-item--focus' : ''}`}
        id={`ib-${item.object_id || k}`}
        key={k}
      >
        <div className="ib-head">
          {unread ? <span className="ib-dot" aria-label="Unread" /> : null}
          <h2 className="ib-title">{item.title}</h2>
        </div>
        <div className="ib-fyi-bar">
          <div className="ib-metarow">
            <p className="ib-meta">{label}{item.created_at ? ` · ${relTime(item.created_at)}` : ''}</p>
            <CopyId id={item.orbit_id || item.id} kind="inbox item" />
          </div>
          <div className="ib-fyi-actions">
            <button type="button" className="ib-read" disabled={Boolean(busy[k])}
              onClick={() => readOnlyRead(item)}
              aria-label={`Mark “${item.title}” as read`}>
              {busy[k] === 'read' ? 'Marking…' : 'Mark as read'}
            </button>
            {optionsFor(item).length ? (
              <button type="button" className="ib-read ib-wf-trigger" aria-haspopup="menu"
                aria-expanded={menu?.k === k} aria-label={`Start “${item.title}” in Work`}
                disabled={Boolean(busy[k])} onClick={(e) => toggleMenu(k, e.currentTarget)}>
                {busy[k] ? 'Starting…' : 'Move to Work'} <span className="ib-caret" aria-hidden="true">▾</span>
              </button>
            ) : null}
          </div>
        </div>
        {authored || (collapsed && derived) ? <p className="ib-fyi-summary">{plain(item.summary)}</p> : null}
        {shortBody ? <p className="ib-fyi-body">{shortBody}</p> : null}
        {refs.length ? <InboxRefs item={item} between={noteToggle} /> : noteToggle}
        {links.length ? (
          <details className="ib-ref-more ib-fyi-links">
            <summary>Links ({links.length})</summary>
            <ul className="ib-ref-list ib-ref-list--more">
              {links.map((l, i) => (
                <li key={i} className="ib-ref-row">
                  <a className="ib-ref-link ib-ref-supporting" href={l.url} target="_blank" rel="noopener noreferrer">
                    <span className="ib-ref-label">{l.label || l.url}</span>
                  </a>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {renderMenu(item)}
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
      // Split button: the item's default action on the left, every other enabled
      // mode/workflow one tap away behind the caret. The list is the server's
      // `work_options` — never hardcoded, never widened here.
      const opt = defaultOption(item);
      const options = optionsFor(item);
      if (opt) {
        const menuOpen = menu?.k === k;
        return (
          <div className="ib-actions ib-actions--inline">
            <div className="ib-split">
              <button type="button" className="ib-btn primary ib-split-main" disabled={busyHere || isDenied}
                onClick={() => runOption(item, opt)}>{busyHere ? 'Starting…' : startLabel(opt)}</button>
              {options.length > 1 ? (
                <button type="button" className="ib-btn primary ib-split-caret" aria-haspopup="menu"
                  aria-expanded={menuOpen} aria-label="Choose how to start this"
                  disabled={busyHere || isDenied} onClick={(e) => toggleMenu(k, e.currentTarget)}>
                  <span aria-hidden="true">▾</span>
                </button>
              ) : null}
            </div>
            {/* Overflow stays secondary: Mark as read and Details, one tap away. */}
            <details className="ib-menu">
              <summary className="ib-menu-btn" aria-label="More actions">•••</summary>
              <div className="ib-menu-body">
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
      // No work options offered (an item with no declared action): one prominent
      // action, the rest one tap away.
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
              {item.summary ? <p className="ib-summary">{plain(item.summary)}</p> : null}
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
    const batch = batchLine(item);
    const decides = !batch ? choiceLabels(item) : [];
    return (
      <article
        className={`ib-item ib-item--action${matchesFocus(item, k) ? ' ib-item--focus' : ''}`}
        id={`ib-${item.object_id || k}`}
        key={k}
      >
        <div className="ib-head">
          {unread ? <span className="ib-dot" aria-label="Unread" /> : null}
          <h2 className="ib-title">{item.title}</h2>
        </div>
        {variant !== 'c' && item.summary ? <p className="ib-summary">{plain(item.summary)}</p> : null}
        {/* What the person is actually being asked: a batch's scope line
            ("12 items · 5 groups") or a single decision's choices, so the default
            view answers "whether I need to do anything" without opening Details. */}
        {batch ? <p className="ib-batch" data-inbox="batch-summary">{batch}</p> : null}
        {decides.length ? (
          <p className="ib-decide">
            <span className="ib-decide-micro">{"You'll decide"}</span>
            <span className="ib-decide-text">{decides.join(' · ')}</span>
          </p>
        ) : null}
        {item.outcome === 'execute' && proposal?.description ? (
          <p className="ib-proposal"><span>Will do</span> {proposal.description}</p>
        ) : null}
        <div className="ib-metarow">
          <p className="ib-meta">{label}{item.created_at ? ` · ${relTime(item.created_at)}` : ''}</p>
          <CopyId id={item.orbit_id || item.id} kind="inbox item" />
        </div>
        <InboxRefs item={item} />
        {item.status === 'submitted' || item.status === 'processing' ? executionLine(item) : null}
        {item.execution?.status === 'failed' ? executionLine(item) : null}
        {renderActions(item)}
        {renderMenu(item)}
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
