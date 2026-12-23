import React from 'react';
import { filesApi, uploadFile, FileKind, FileRec, FolderRec, type UploadPendingTerms } from './api';
import {
  DEFAULT_PENDING_POLICY, RetrievableImage, downloadWithRetrieval,
  downloadZipWithRetrieval, retrievalUnavailableCopy,
} from './retrieval';
import { copyText } from './copy-id';
import './copy-id.css';

/* Shared Files frontend primitives (card 05).
 * Files.tsx (index) and FolderDetail.tsx (detail) both use these: the icon
 * language, the overflow menu, the small dialogs, the upload queue and the
 * full-screen image preview. Card 06+ should extend this file rather than
 * fork a second copy of any of it. */

/* ───────────────────────────────────────────────────────────── formatting ── */

const DAY = 86_400_000;

function startOfDay(d: Date) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }

/** "Just now" / "12 min ago" / "Today" / "Yesterday" / "Dec 12" — the compact
 *  voice the Files listings use (mockup: "Updated today", "Just now"). */
export function relTime(iso?: string | null): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const now = Date.now();
  const diff = Math.max(0, now - t);
  if (diff < 45_000) return 'Just now';
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))} min ago`;
  const today = startOfDay(new Date(now));
  const day = startOfDay(new Date(t));
  if (day === today) return 'Today';
  if (day === today - DAY) return 'Yesterday';
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Longer form for "Updated …" lines. */
export function relDay(iso?: string | null): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const today = startOfDay(new Date());
  const day = startOfDay(new Date(t));
  if (day === today) return 'today';
  if (day === today - DAY) return 'yesterday';
  return 'on ' + new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function fmtBytes(n?: number | null): string {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) {
    const kb = v / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

export function extOf(filename: string): string {
  const m = /\.([a-z0-9]{1,6})$/i.exec(filename || '');
  return m ? m[1].toUpperCase() : '';
}

/** The uppercase type chip shown on each file row (MARKDOWN · PNG · PDF). */
export function kindLabel(file: Pick<FileRec, 'filename' | 'file_kind' | 'mime'>): string {
  const ext = extOf(file.filename);
  switch (file.file_kind) {
    case 'markdown': return 'MARKDOWN';
    case 'text': return ext || 'TEXT';
    case 'data': return ext || 'JSON';
    case 'pdf': return 'PDF';
    default: return ext || (file.file_kind || 'FILE').toUpperCase();
  }
}

export function fileMeta(file: Pick<FileRec, 'filename' | 'file_kind' | 'mime' | 'size' | 'updated_at'>): string {
  return `${kindLabel(file)} · ${fmtBytes(file.size)} · ${relTime(file.updated_at)}`;
}

/**
 * Retention chip text (ARCHITECTURE §5.6): only `temp` files auto-expire, so only they
 * show a promise. Authored / artifact / pinned / legacy files show nothing.
 */
export function expiryLabel(file: Pick<FileRec, 'retention_class' | 'expires_at' | 'retention_state'>): string | null {
  if (!file || file.retention_class !== 'temp') return null;
  if (file.retention_state === 'expired') return 'Expired — re-upload to restore';
  if (!file.expires_at) return null;
  const ms = Date.parse(file.expires_at) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 'Expired — re-upload to restore';
  if (ms < 24 * 3600 * 1000) return 'Expires soon';
  const d = new Date(file.expires_at);
  return `Expires ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** Format an ISO deadline as "Jan 18" (compact, used on chips and warnings). */
export function fmtDeadline(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** C05B pending-transfer chip copy: "Pending — removed on <date> unless your agent saves it". */
export function pendingLabel(file: Pick<FileRec, 'pending_expires_at' | 'retention_state' | 'state'>): string | null {
  if (!file.pending_expires_at) return null;
  if (file.retention_state === 'expired' || file.state === 'expired') return 'Expired — removed from Orbit';
  const date = fmtDeadline(file.pending_expires_at);
  return date
    ? `Pending — removed on ${date} unless your agent saves it`
    : 'Pending — removed unless your agent saves it';
}

const EXPIRES_SOON_MS = 48 * 3600 * 1000;
const PENDING_WARN_WINDOW_MS = 7 * 86_400_000;

/**
 * K12 (DESIGN D6): list rows stay quiet about retention unless something is
 * genuinely actionable right now — already expired, an attested temporary copy
 * expiring within 48 h, or an unconfirmed transfer inside its 7-day warning
 * window. Everything else shows its date in the viewer, not as chrome on rows.
 */
export function isExpiryActionable(
  file: Pick<FileRec, 'retention_class' | 'expires_at' | 'pending_expires_at' | 'retention_state' | 'state'>,
  now = Date.now(),
): boolean {
  if (!file) return false;
  if (file.retention_state === 'expired' || file.state === 'expired') return true;
  if (file.pending_expires_at) {
    const ms = Date.parse(file.pending_expires_at) - now;
    return !Number.isFinite(ms) || ms <= PENDING_WARN_WINDOW_MS;
  }
  if (file.retention_class === 'temp' && file.expires_at) {
    const ms = Date.parse(file.expires_at) - now;
    return !Number.isFinite(ms) || ms <= EXPIRES_SOON_MS;
  }
  return false;
}

/**
 * Viewer/detail retention line (K12): the full date always, with the honest
 * durable-copy wording when the agent has confirmed a copy of an attested temp
 * file. Never claims a durable copy that the API did not attest.
 */
export function detailExpiryLabel(
  file: Pick<FileRec, 'retention_class' | 'expires_at' | 'pending_expires_at' | 'retention_state' | 'state' | 'durable' | 'durable_at'>,
): string | null {
  if (!file) return null;
  if (file.pending_expires_at) {
    if (file.retention_state === 'expired' || file.state === 'expired') return 'Expired — removed from Orbit';
    const date = fmtDeadline(file.pending_expires_at);
    return date
      ? `Pending — removed on ${date} unless your agent saves it`
      : 'Pending — removed unless your agent saves it';
  }
  if (file.retention_class !== 'temp') return null;
  if (file.retention_state === 'expired') return 'Expired — re-upload to restore';
  if (!file.expires_at) return null;
  const d = new Date(file.expires_at);
  if (!Number.isFinite(d.getTime())) return null;
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  if (file.durable || file.durable_at) {
    return `Your agent has a durable copy — this temporary copy expires ${date}`;
  }
  return `Temporary copy — kept until ${date}`;
}

/** C04 on-demand retrieval chip: the file lives in the cloud and returns when opened. */
export function cloudLabel(file: Pick<FileRec, 'state' | 'retrieval'>): string | null {
  if (file.state === 'evicted' || file.state === 'rehydrating' || file.retrieval === 'on_demand') {
    return 'In the cloud — retrieves on open';
  }
  return null;
}

/**
 * Retention chip (K12, DESIGN D6).
 *
 * Lists (`detail` false, the default) only show an actionable state: expired,
 * expiring within 48 h, or a pending transfer inside its 7-day window. The
 * "in the cloud" state and the full dates belong to the viewer (`detail`).
 */
export function ExpiryChip({ file, detail = false }: { file: FileRec; detail?: boolean }) {
  const actionable = isExpiryActionable(file);
  const pending = detail || actionable ? pendingLabel(file) : null;
  const cloud = detail ? cloudLabel(file) : null;
  let label: string | null = null;
  if (detail) label = pending ? null : detailExpiryLabel(file);
  else if (!pending && actionable) label = expiryLabel(file);
  if (!pending && !cloud && !label) return null;
  const expired = Boolean(
    (pending && pending.startsWith('Expired')) || (label && label.startsWith('Expired')),
  );
  return (
    <span className="files-chipline">
      {pending && (
        <span
          className={`files-expiry is-pending${expired ? ' is-expired' : ''}`}
          data-file-chip="pending"
          title={file.pending_expires_at ? `Temporary transfer — removed after ${file.pending_expires_at} unless your agent confirms a durable copy, or you download it.` : undefined}
        >
          {pending}
        </span>
      )}
      {cloud && (
        <span className="files-state-chip" data-file-chip="cloud" title="Stored in Orbit's cache while your agent holds the durable copy. Opening it retrieves it automatically.">
          {cloud}
        </span>
      )}
      {label && (
        <span
          className={`files-expiry${expired ? ' is-expired' : ''}`}
          data-file-chip="expiry"
          title={file.expires_at ? `Temporary file — kept until ${file.expires_at}` : undefined}
        >
          {label}
        </span>
      )}
    </span>
  );
}

/**
 * One standing explanation of the Files mental model (K12, DESIGN D6), shown at
 * the top of the Files root. The visible sentence is the mental model; the
 * mechanics live behind the disclosure so nothing repeats on rows, folders,
 * links or cards.
 */
export function RetentionModelNote({ policy }: { policy?: string | null }) {
  return (
    <section className="files-retention" data-testid="retention-model-note" aria-label="How Orbit Files works">
      <p className="files-retention-model">
        <Icons.info className="files-retention-icon" />
        <span>
          <strong>Orbit is a collaboration and sync layer, not a backup.</strong>{' '}
          Your agent keeps the canonical copies in its own durable storage; Orbit holds a copy here for review and collaboration.
        </span>
      </p>
      <details className="files-retention-more" data-testid="retention-mechanics">
        <summary>How Files retention works</summary>
        <ul>
          <li>Documents you or an agent write in Orbit (Markdown, text) stay until you delete them.</li>
          <li>{policy || DEFAULT_PENDING_POLICY}</li>
          <li>Orbit never auto-removes a file that is attached to a live artifact, referenced by an authored document, or used by a live Work session.</li>
          <li>A file your agent has confirmed a durable copy of can still carry a temporary Orbit window; the file&rsquo;s details show the date.</li>
        </ul>
      </details>
    </section>
  );
}

/** Upload-time disclosure of the C05B pending-transfer policy (wording mirrors the API).
 *  K12: no longer a standing banner on Files root/folder — the upload tray shows it
 *  once only when that upload actually created a pending transfer. */
export function PendingPolicyNote({ policy, className = '' }: { policy?: string | null; className?: string }) {
  return (
    <p className={`files-policy-note ${className}`.trim()} data-testid="pending-policy">
      <Icons.info />
      <span>{policy || DEFAULT_PENDING_POLICY}</span>
    </p>
  );
}

/** "Sprints / Timely Rain" from a file path "/Sprints/Timely Rain/doc.md". */
export function folderPathOf(path?: string | null): string {
  const parts = String(path || '').split('/').filter(Boolean);
  parts.pop();
  return parts.join(' / ');
}

export function isImage(file: Pick<FileRec, 'file_kind'>) { return file.file_kind === 'image'; }

/* ───────────────────────────────────────────────────────────────── icons ── */

const I = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true } as const;

export const Icons = {
  folder: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} strokeWidth={1.6} className={p.className}>
      <path d="M3.5 7.2A1.7 1.7 0 0 1 5.2 5.5h4.1l2 2.2h7.5a1.7 1.7 0 0 1 1.7 1.7v8.4a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7z" />
    </svg>
  ),
  doc: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <path d="M6.5 3.5h7.2L17.5 7.3v13.2h-11z" /><path d="M13.5 3.5v4h4" />
      <path d="M9 12h6M9 15.2h6M9 18h3.6" />
    </svg>
  ),
  image: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" /><circle cx="8.8" cy="9.6" r="1.4" />
      <path d="m4.4 17.4 4.9-4.6 3.3 3 2.6-2.3 4.4 4.1" />
    </svg>
  ),
  pdf: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <path d="M6.5 3.5h7.2L17.5 7.3v13.2h-11z" /><path d="M13.5 3.5v4h4" />
      <path d="M8.6 16.6c2.6-.6 4.1-2.9 4.6-5.3.3-1.4-.3-2.3-1.1-2-.9.4-.4 2.6.9 4.6 1 1.6 2.4 2.4 3.4 2.2" />
    </svg>
  ),
  code: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <path d="M6.5 3.5h7.2L17.5 7.3v13.2h-11z" /><path d="M13.5 3.5v4h4" />
      <path d="m10.2 13-1.6 1.8 1.6 1.8M13.8 13l1.6 1.8-1.6 1.8" />
    </svg>
  ),
  file: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <path d="M6.5 3.5h7.2L17.5 7.3v13.2h-11z" /><path d="M13.5 3.5v4h4" />
    </svg>
  ),
  chevron: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} strokeWidth={1.8} className={p.className}><path d="m9 5.5 7 6.5-7 6.5" /></svg>
  ),
  ellipsis: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={p.className}>
      <circle cx="5.5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="18.5" cy="12" r="1.5" />
    </svg>
  ),
  plus: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} strokeWidth={2} className={p.className}><path d="M12 5.5v13M5.5 12h13" /></svg>
  ),
  upload: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <path d="M12 16.5V5.5M8 9.2 12 5.2l4 4" /><path d="M4.5 15.5v2.6a1.9 1.9 0 0 0 1.9 1.9h11.2a1.9 1.9 0 0 0 1.9-1.9v-2.6" />
    </svg>
  ),
  download: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <path d="M12 4.5v11M8 11.6l4 4 4-4" /><path d="M4.5 16.5v1.6a1.9 1.9 0 0 0 1.9 1.9h11.2a1.9 1.9 0 0 0 1.9-1.9v-1.6" />
    </svg>
  ),
  search: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}><circle cx="11" cy="11" r="6.3" /><path d="m15.8 15.8 4 4" /></svg>
  ),
  list: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}><path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11" /><circle cx="4.6" cy="6.5" r=".9" fill="currentColor" /><circle cx="4.6" cy="12" r=".9" fill="currentColor" /><circle cx="4.6" cy="17.5" r=".9" fill="currentColor" /></svg>
  ),
  grid: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}><rect x="4.5" y="4.5" width="6.2" height="6.2" rx="1.2" /><rect x="13.3" y="4.5" width="6.2" height="6.2" rx="1.2" /><rect x="4.5" y="13.3" width="6.2" height="6.2" rx="1.2" /><rect x="13.3" y="13.3" width="6.2" height="6.2" rx="1.2" /></svg>
  ),
  play: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}><path d="M8 5.5 18 12 8 18.5z" /></svg>
  ),
  arrowRight: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} strokeWidth={1.7} className={p.className}><path d="M4.5 12h15M13.5 6l6 6-6 6" /></svg>
  ),
  close: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} strokeWidth={1.9} className={p.className}><path d="m6 6 12 12M18 6 6 18" /></svg>
  ),
  back: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} strokeWidth={1.8} className={p.className}><path d="M14.5 5.5 8 12l6.5 6.5" /></svg>
  ),
  info: (p: { className?: string } = {}) => (
    <svg viewBox="0 0 24 24" {...I} className={p.className}>
      <circle cx="12" cy="12" r="8.4" /><path d="M12 11v5.2" /><circle cx="12" cy="7.9" r=".9" fill="currentColor" stroke="none" />
    </svg>
  ),
};

/** The file's own glyph: a Thumbnail for images, a kind icon for everything else. */
export function FileGlyph({ file, thumb = false }: { file: FileRec; thumb?: boolean }) {
  const cls = `files-glyph files-glyph--${file.file_kind}`;
  if (file.file_kind === 'image' && thumb) {
    // An evicted image has no bytes to thumbnail; show the glyph instead of
    // firing an on-demand retrieval for every row in a listing.
    if (file.content_available === false || file.state === 'evicted' || file.state === 'rehydrating') {
      return <span className={cls}><Icons.image /></span>;
    }
    return <img className="files-thumb-img" src={filesApi.contentUrl(file.id)} alt="" loading="lazy" decoding="async" />;
  }
  switch (file.file_kind) {
    case 'markdown': return <span className={cls}><Icons.doc /></span>;
    case 'text': return <span className={cls}><Icons.doc /></span>;
    case 'data': return <span className={cls}><Icons.code /></span>;
    case 'image': return <span className={cls}><Icons.image /></span>;
    case 'pdf': return <span className={cls}><Icons.pdf /></span>;
    default: return <span className={cls}><Icons.file /></span>;
  }
}

/* ─────────────────────────────────────────────────────────────── overflow ── */

export type MenuAction =
  | { label: string; run: () => void | Promise<void>; danger?: boolean; separator?: boolean }
  | { separator: true };

/** One "···" overflow. Closes on outside click, Escape, and after an action. */
export function OverflowMenu({ label, actions, className = '', disabled }: {
  label: string; actions: MenuAction[]; className?: string; disabled?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div className={`files-menu-wrap ${className}`.trim()} ref={ref}>
      <button
        type="button" className="files-more" aria-label={label} aria-haspopup="menu"
        aria-expanded={open} disabled={disabled} onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((v) => !v); }}
      >
        <Icons.ellipsis />
      </button>
      {open && (
        <div className="files-menu" role="menu">
          {actions.map((a, i) => 'separator' in a && a.separator ? (
            <div key={`sep-${i}`} className="files-menu-sep" role="separator" />
          ) : (
            <button
              key={(a as any).label} type="button" role="menuitem"
              className={`files-menu-item${(a as any).danger ? ' danger' : ''}`}
              onClick={async (e) => { e.preventDefault(); e.stopPropagation(); setOpen(false); await (a as any).run(); }}
            >
              {(a as any).label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ──────────────────────────────────────────────────────────────── dialogs ── */

export function Dialog({ title, onClose, children, labelledBy = 'files-dlg-title' }: {
  title: string; onClose: () => void; children: React.ReactNode; labelledBy?: string;
}) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector<HTMLElement>('input,select,textarea,button');
    first?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="files-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="files-dlg" role="dialog" aria-modal="true" aria-labelledby={labelledBy} ref={ref}>
        <div className="files-dlg-head">
          <h2 id={labelledBy}>{title}</h2>
          <button type="button" className="files-dlg-x" aria-label="Close" onClick={onClose}><Icons.close /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function PromptDialog({ title, label, initial = '', placeholder, confirmLabel = 'Save', hint, busy, error, onCancel, onConfirm, selectStem }: {
  title: string; label: string; initial?: string; placeholder?: string; confirmLabel?: string;
  hint?: string; busy?: boolean; error?: string;
  onCancel: () => void; onConfirm: (value: string) => void | Promise<void>;
  /** Select the name without its extension, the way a file manager does. */
  selectStem?: boolean;
}) {
  const [value, setValue] = React.useState(initial);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  React.useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (selectStem) {
      const dot = initial.lastIndexOf('.');
      if (dot > 0) el.setSelectionRange(0, dot); else el.select();
    } else el.select();
  }, []);
  const submit = () => { const v = value.trim(); if (!v || busy) return; void onConfirm(v); };
  return (
    <Dialog title={title} onClose={onCancel}>
      <form className="files-dlg-body" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label className="files-field">
          <span>{label}</span>
          <input ref={inputRef} type="text" value={value} placeholder={placeholder}
            onChange={(e) => setValue(e.target.value)} spellCheck={false} autoComplete="off" />
        </label>
        {hint && <p className="files-hint">{hint}</p>}
        {error && <p className="files-err" role="alert">{error}</p>}
        <div className="files-dlg-actions">
          <button type="button" className="files-btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="files-btn primary" disabled={busy || !value.trim()}>{busy ? 'Saving…' : confirmLabel}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({ title, body, confirmLabel = 'Delete', danger, busy, error, onCancel, onConfirm }: {
  title: string; body: React.ReactNode; confirmLabel?: string; danger?: boolean;
  busy?: boolean; error?: string; onCancel: () => void; onConfirm: () => void | Promise<void>;
}) {
  return (
    <Dialog title={title} onClose={onCancel}>
      <div className="files-dlg-body">
        <div className="files-dlg-text">{body}</div>
        {error && <p className="files-err" role="alert">{error}</p>}
        <div className="files-dlg-actions">
          <button type="button" className="files-btn" onClick={onCancel}>Cancel</button>
          <button type="button" className={`files-btn${danger ? ' danger' : ' primary'}`} disabled={busy} onClick={() => void onConfirm()}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export type MoveTarget = { id: string | null; label: string };

export function MoveDialog({ title, targets, current, busy, error, onCancel, onConfirm }: {
  title: string; targets: MoveTarget[]; current: string | null; busy?: boolean; error?: string;
  onCancel: () => void; onConfirm: (targetId: string | null) => void | Promise<void>;
}) {
  const [picked, setPicked] = React.useState<string | null | undefined>(undefined);
  return (
    <Dialog title={title} onClose={onCancel}>
      <div className="files-dlg-body">
        <div className="files-picklist" role="radiogroup" aria-label="Destination folder">
          {targets.map((t) => {
            const key = t.id || 'root';
            const disabled = t.id === current;
            return (
              <label key={key} className={`files-pick${picked === t.id ? ' on' : ''}${disabled ? ' is-off' : ''}`}>
                <input type="radio" name="files-move-target" checked={picked === t.id} disabled={disabled}
                  onChange={() => setPicked(t.id)} />
                <span>{t.label}{disabled ? ' (current)' : ''}</span>
              </label>
            );
          })}
        </div>
        {error && <p className="files-err" role="alert">{error}</p>}
        <div className="files-dlg-actions">
          <button type="button" className="files-btn" onClick={onCancel}>Cancel</button>
          <button type="button" className="files-btn primary" disabled={busy || picked === undefined}
            onClick={() => { if (picked !== undefined) void onConfirm(picked); }}>
            {busy ? 'Moving…' : 'Move here'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/* ──────────────────────────────────────── folder list for Move destinations ── */

export type FolderOption = { id: string | null; label: string; path: string };

/** Walk the folder tree (breadth-first, bounded) for the Move dialog. */
export async function loadFolderOptions(max = 200): Promise<FolderOption[]> {
  const out: FolderOption[] = [{ id: null, label: 'Files (top level)', path: '/' }];
  const queue: { id: string | null; prefix: string }[] = [{ id: null, prefix: '' }];
  const seen = new Set<string>();
  while (queue.length && out.length < max) {
    const { id, prefix } = queue.shift()!;
    let listing: any;
    try { listing = await filesApi.contents(id, { limit: 100 }); } catch { continue; }
    for (const f of listing.folders || []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const path = `${prefix}/${f.name}`;
      out.push({ id: f.id, label: `${'— '.repeat(Math.max(0, path.split('/').length - 2))}${f.name}`, path });
      queue.push({ id: f.id, prefix: path });
    }
  }
  return out;
}

/* ──────────────────────────────────────────────────────────────── toasts ── */

export type ToastState = { message: string; undo?: () => void | Promise<void> } | null;

export function Toast({ toast, onDismiss }: { toast: ToastState; onDismiss: () => void }) {
  React.useEffect(() => {
    if (!toast) return;
    const t = setTimeout(onDismiss, toast.undo ? 6500 : 3200);
    return () => clearTimeout(t);
  }, [toast]);
  if (!toast) return null;
  return (
    <div className="files-toast" role="status" aria-live="polite">
      <span>{toast.message}</span>
      {toast.undo && (
        <button type="button" className="files-toast-undo" onClick={async () => { onDismiss(); await toast.undo?.(); }}>
          Undo
        </button>
      )}
    </div>
  );
}

/* ────────────────────────────────────────────────────────────── uploader ── */

export type UploadItem = {
  id: string; file: File; name: string; size: number;
  progress: number; status: 'queued' | 'uploading' | 'done' | 'failed'; error?: string;
  /** C05B pending-transfer terms returned by POST /files. */
  pending?: UploadPendingTerms;
};

/**
 * Multi-file upload queue: at most two requests in flight (ARCHITECTURE §9.9 —
 * bounds Worker memory), real per-file progress, failures kept for retry.
 * `lastPending` carries the server's upload-time pending-transfer policy so the
 * upload surface can echo the exact configured wording (C05B/C06).
 */
export function useUploader(folderId: string | null, onUploaded: () => void) {
  const [items, setItems] = React.useState<UploadItem[]>([]);
  const [lastPending, setLastPending] = React.useState<UploadPendingTerms | null>(null);
  const ref = React.useRef<UploadItem[]>([]);
  const inFlight = React.useRef(0);
  const uploadedCb = React.useRef(onUploaded);
  uploadedCb.current = onUploaded;

  const commit = (next: UploadItem[]) => { ref.current = next; setItems(next); };
  const patch = (id: string, p: Partial<UploadItem>) =>
    commit(ref.current.map((it) => (it.id === id ? { ...it, ...p } : it)));

  const pump = React.useCallback(() => {
    while (inFlight.current < 2) {
      const next = ref.current.find((it) => it.status === 'queued');
      if (!next) return;
      inFlight.current += 1;
      patch(next.id, { status: 'uploading', progress: 0, error: undefined });
      uploadFile(next.file, folderId, {
        idempotencyKey: next.id,
        onProgress: (f) => patch(next.id, { progress: Math.min(0.99, f) }),
      })
        .then((res) => {
          if (res.pending?.pending_expires_at) setLastPending(res.pending);
          patch(next.id, { status: 'done', progress: 1, pending: res.pending });
          uploadedCb.current();
        })
        .catch((e: any) => patch(next.id, { status: 'failed', error: humanUploadError(e) }))
        .finally(() => { inFlight.current -= 1; pump(); });
    }
  }, [folderId]);

  const add = React.useCallback((files: FileList | File[]) => {
    const list = Array.from(files as ArrayLike<File>);
    if (!list.length) return;
    setLastPending(null);
    const fresh: UploadItem[] = list.map((file, i) => ({
      id: `up-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
      file, name: file.name, size: file.size, progress: 0, status: 'queued',
    }));
    commit([...ref.current, ...fresh]);
    pump();
  }, [pump]);

  const retry = React.useCallback((id: string) => {
    patch(id, { status: 'queued', progress: 0, error: undefined });
    pump();
  }, [pump]);

  const dismiss = React.useCallback((id: string) => {
    commit(ref.current.filter((it) => it.id !== id));
  }, []);

  const clearFinished = React.useCallback(() => {
    commit(ref.current.filter((it) => it.status === 'failed' || it.status === 'uploading' || it.status === 'queued'));
  }, []);

  // When every file succeeded, clear the tray after a beat so the listing shows.
  React.useEffect(() => {
    if (!items.length) return;
    if (items.every((it) => it.status === 'done')) {
      const t = setTimeout(clearFinished, 1800);
      return () => clearTimeout(t);
    }
  }, [items, clearFinished]);

  const busy = items.some((it) => it.status === 'queued' || it.status === 'uploading');
  return { items, add, retry, dismiss, clearFinished, busy, lastPending };
}

export function humanUploadError(e: any): string {
  const code = String(e?.message || '');
  switch (code) {
    case 'file_too_large': return `Too large (max ${fmtBytes(e?.body?.max || 25 * 1024 * 1024)})`;
    case 'quota_exceeded': return 'Workspace storage is full';
    case 'name_taken': return 'A file with that name is already here';
    case 'empty_file': return 'The file is empty';
    case 'storage_unavailable': return 'File storage is unavailable';
    case 'invalid_name': return 'That filename is not allowed';
    case 'network_error': return 'Network error — check your connection';
    default: return code || 'Upload failed';
  }
}

export function UploadTray({ items, onRetry, onDismiss, onClear, policy }: {
  items: UploadItem[]; onRetry: (id: string) => void; onDismiss: (id: string) => void; onClear: () => void;
  /** C05B policy sentence, shown once when this upload created a pending transfer (K12). */
  policy?: string | null;
}) {
  if (!items.length) return null;
  const failed = items.filter((i) => i.status === 'failed').length;
  return (
    <div className="files-uploads" aria-label="Uploads">
      <div className="files-uploads-head">
        <span>{failed ? `${failed} upload${failed === 1 ? '' : 's'} failed` : 'Uploading…'}</span>
        <button type="button" className="files-linkbtn" onClick={onClear}>Dismiss</button>
      </div>
      <ul className="files-upload-list">
        {items.map((it) => (
          <li key={it.id} className={`files-upload ${it.status}`}>
            <div className="files-upload-main">
              <span className="files-upload-name">{it.name}</span>
              <span className="files-upload-meta">
                {it.status === 'done'
                  ? (it.pending?.pending_expires_at
                    ? `Uploaded · Pending — removed on ${fmtDeadline(it.pending.pending_expires_at)} unless your agent saves it`
                    : 'Uploaded')
                  : it.status === 'failed' ? (it.error || 'Upload failed') : `${fmtBytes(it.size)} · ${Math.round(it.progress * 100)}%`}
              </span>
              <div className="files-progress" role="progressbar" aria-label={`${it.name} upload progress`}
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(it.progress * 100)}>
                <span style={{ width: `${it.status === 'failed' ? 100 : Math.round(it.progress * 100)}%` }} />
              </div>
            </div>
            {it.status === 'failed' && (
              <div className="files-upload-act">
                <button type="button" className="files-linkbtn strong" onClick={() => onRetry(it.id)}>Retry</button>
                <button type="button" className="files-linkbtn" onClick={() => onDismiss(it.id)}>Dismiss</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {policy && <PendingPolicyNote policy={policy} className="files-tray-policy" />}
    </div>
  );
}

/* ───────────────────────────────────────────────────────── image preview ── */

export function ImagePreview({ images, index, onIndex, onClose }: {
  images: FileRec[]; index: number; onIndex: (i: number) => void; onClose: () => void;
}) {
  const file = images[index];
  const prev = React.useRef(onIndex); prev.current = onIndex;
  const closeRef = React.useRef(onClose); closeRef.current = onClose;
  React.useEffect(() => {
    const n = images.length;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
      else if (e.key === 'ArrowRight' && n > 1) prev.current((index + 1) % n);
      else if (e.key === 'ArrowLeft' && n > 1) prev.current((index - 1 + n) % n);
    };
    document.addEventListener('keydown', onKey);
    const body = document.body;
    const before = body.style.overflow;
    body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); body.style.overflow = before; };
  }, [index, images.length]);

  if (!file) return null;
  return (
    <div className="files-preview" role="dialog" aria-modal="true" aria-label={`${file.filename} preview`}>
      <div className="files-preview-top">
        <div className="files-preview-name">
          <strong>{file.filename}</strong>
          <span>{images.length > 1 ? `${index + 1} of ${images.length}` : kindLabel(file)}</span>
        </div>
        <button type="button" className="files-preview-x" aria-label="Close preview" onClick={onClose}><Icons.close /></button>
      </div>
      <div className="files-preview-stage" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        {images.length > 1 && (
          <button type="button" className="files-preview-nav prev" aria-label="Previous image"
            onClick={() => onIndex((index - 1 + images.length) % images.length)}><Icons.back /></button>
        )}
        <RetrievableImage className="files-preview-img" src={filesApi.contentUrl(file.id)} alt={file.filename} />
        {images.length > 1 && (
          <button type="button" className="files-preview-nav next" aria-label="Next image"
            onClick={() => onIndex((index + 1) % images.length)}><Icons.chevron /></button>
        )}
      </div>
      <div className="files-preview-foot">
        <span className="files-preview-meta">{fmtBytes(file.size)} · {relTime(file.updated_at)}</span>
        <a className="files-btn" href={filesApi.contentUrl(file.id, { download: true })} download={file.filename}>
          <Icons.download /> Download
        </a>
      </div>
    </div>
  );
}

/* ────────────────────────────────────────────────────────────── downloads ── */

/** Trigger a download without leaving the page (same-origin, cookie auth). */
export function downloadUrl(url: string, filename?: string) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  if (filename) a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  requestAnimationFrame(() => a.remove());
}

/** Route for a file: text kinds open the editor; others open/download content. */
export function openFileRoute(file: Pick<FileRec, 'id' | 'text' | 'file_kind'>) {
  return `/files/${encodeURIComponent(file.id)}/edit`;
}

export function defaultMarkdownName(existing: Iterable<string> = []): string {
  const taken = new Set(Array.from(existing, (n) => n.toLowerCase()));
  if (!taken.has('untitled.md')) return 'Untitled.md';
  for (let i = 2; i < 500; i++) if (!taken.has(`untitled ${i}.md`)) return `Untitled ${i}.md`;
  return `Untitled ${Date.now()}.md`;
}

/* ─────────────────────────────────────────── actions shared by both pages ── */

/** Per-file overflow (Copy ID / Rename / Move / Download / Delete) + its dialogs.
 *  Both the Files index and the folder detail mount one of these, so a file row
 *  behaves the same everywhere. */
export function useFileActions(opts: {
  onChanged: () => void;
  setToast: (t: ToastState) => void;
  onOpen?: (file: FileRec) => void;
}) {
  const [renaming, setRenaming] = React.useState<FileRec | null>(null);
  const [moving, setMoving] = React.useState<FileRec | null>(null);
  const [deleting, setDeleting] = React.useState<FileRec | null>(null);
  const [targets, setTargets] = React.useState<FolderOption[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const { onChanged, setToast, onOpen } = opts;

  const openMove = async (file: FileRec) => {
    setError('');
    setTargets(await loadFolderOptions());
    setMoving(file);
  };

  const actionsFor = (file: FileRec): MenuAction[] => {
    const list: MenuAction[] = [];
    if (onOpen && (file.text || file.file_kind === 'image' || file.file_kind === 'pdf')) {
      list.push({ label: file.text ? 'Open' : 'View', run: () => onOpen(file) });
    }
    list.push({ label: 'Copy ID', run: async () => {
      try { await copyText(file.id); setToast({ message: 'File ID copied' }); }
      catch { setToast({ message: 'Could not copy the ID' }); }
    } });
    list.push({ label: 'Rename', run: () => { setError(''); setRenaming(file); } });
    list.push({ label: 'Move…', run: () => openMove(file) });
    list.push({ label: 'Download', run: async () => {
      const needsRetrieval = file.content_available === false || file.state === 'evicted' || file.state === 'rehydrating';
      if (needsRetrieval) setToast({ message: 'Retrieving file…' });
      const res = await downloadWithRetrieval(file.id, file.filename);
      if (!res.ok) setToast({ message: retrievalUnavailableCopy('reason' in res ? res.reason : 'unavailable') });
      else if (needsRetrieval) setToast({ message: `Downloaded ${file.filename}` });
    } });
    list.push({ separator: true });
    list.push({ label: 'Delete', danger: true, run: () => { setError(''); setDeleting(file); } });
    return list;
  };

  const dialogs = (
    <>
      {renaming && (
        <PromptDialog
          title="Rename file" label="Filename" initial={renaming.filename} selectStem confirmLabel="Rename"
          busy={busy} error={error}
          onCancel={() => { setRenaming(null); setError(''); }}
          onConfirm={async (name) => {
            setBusy(true); setError('');
            try { await filesApi.renameFile(renaming.id, name); setRenaming(null); onChanged(); }
            catch (e: any) { setError(e?.message === 'name_taken' ? 'That name is already used in this folder.' : (e?.message || 'Rename failed')); }
            finally { setBusy(false); }
          }}
        />
      )}
      {moving && (
        <MoveDialog
          title={`Move “${moving.filename}”`} targets={targets} current={moving.folder_id}
          busy={busy} error={error}
          onCancel={() => { setMoving(null); setError(''); }}
          onConfirm={async (target) => {
            setBusy(true); setError('');
            try { await filesApi.moveFile(moving.id, target); setMoving(null); onChanged(); setToast({ message: 'File moved' }); }
            catch (e: any) { setError(e?.message === 'name_taken' ? 'That name is already used in the destination.' : (e?.message || 'Move failed')); }
            finally { setBusy(false); }
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Delete file" confirmLabel="Delete file" danger busy={busy} error={error}
          body={<><p>Delete <strong>{deleting.filename}</strong>?</p><p className="files-hint">Deletion is immediate and cannot be undone. Files used by an artifact or a Work session stay protected.</p></>}
          onCancel={() => { setDeleting(null); setError(''); }}
          onConfirm={async () => {
            setBusy(true); setError('');
            try {
              await filesApi.deleteFile(deleting.id);
              const gone = deleting; setDeleting(null); onChanged();
              setToast({ message: `Deleted ${gone.filename}` });
            } catch (e: any) {
              setError(e?.message === 'file_in_use' ? 'This file is attached to an artifact. Remove the attachment first.' : (e?.message || 'Delete failed'));
            } finally { setBusy(false); }
          }}
        />
      )}
    </>
  );

  return { actionsFor, dialogs };
}

/** Folder-level overflow (Rename / Move / Download ZIP / Delete) + its dialogs.
 *  Copy ID is rendered separately as a one-tap control on the detail header. */
export function useFolderActions(opts: {
  folder: FolderRec | null;
  onChanged: () => void;
  setToast: (t: ToastState) => void;
  onDeleted?: () => void;
}) {
  const [renaming, setRenaming] = React.useState<FolderRec | null>(null);
  const [moving, setMoving] = React.useState<FolderRec | null>(null);
  const [deleting, setDeleting] = React.useState<FolderRec | null>(null);
  const [targets, setTargets] = React.useState<FolderOption[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const { folder, onChanged, setToast, onDeleted } = opts;

  /** A folder may not move into itself or its own subtree. */
  const moveTargets = (targets: FolderOption[], moved: FolderRec) => targets.filter((t) => {
    if (!t.id) return true;
    if (t.id === moved.id) return true; // rendered disabled as "(current)"
    return !(t.path === moved.path || t.path.startsWith(`${moved.path}/`));
  });

  const actionsFor = (f: FolderRec): MenuAction[] => [
    { label: 'Rename', run: () => { setError(''); setRenaming(f); } },
    { label: 'Move…', run: async () => { setError(''); setTargets(await loadFolderOptions()); setMoving(f); } },
    { label: 'Download ZIP', run: async () => {
      setToast({ message: 'Preparing ZIP…' });
      const res = await downloadZipWithRetrieval(f.id, `${f.name}.zip`);
      if (!res.ok) setToast({ message: retrievalUnavailableCopy('reason' in res ? res.reason : 'unavailable') });
    } },
    { separator: true },
    { label: 'Delete folder', danger: true, run: () => { setError(''); setDeleting(f); } },
  ];

  const dialogs = (
    <>
      {renaming && (
        <PromptDialog
          title="Rename folder" label="Folder name" initial={renaming.name} confirmLabel="Rename"
          busy={busy} error={error}
          onCancel={() => { setRenaming(null); setError(''); }}
          onConfirm={async (name) => {
            setBusy(true); setError('');
            try { await filesApi.renameFolder(renaming.id, name); setRenaming(null); onChanged(); }
            catch (e: any) { setError(e?.message === 'name_taken' ? 'A folder with that name is already here.' : (e?.message || 'Rename failed')); }
            finally { setBusy(false); }
          }}
        />
      )}
      {moving && (
        <MoveDialog
          title={`Move “${moving.name}”`} targets={moveTargets(targets, moving)} current={moving.parent_id}
          busy={busy} error={error}
          onCancel={() => { setMoving(null); setError(''); }}
          onConfirm={async (target) => {
            setBusy(true); setError('');
            try { await filesApi.moveFolder(moving.id, target); setMoving(null); onChanged(); setToast({ message: 'Folder moved' }); }
            catch (e: any) {
              setError(e?.message === 'name_taken' ? 'That name is already used in the destination.'
                : e?.message === 'cycle' ? 'A folder cannot move inside itself.' : (e?.message || 'Move failed'));
            } finally { setBusy(false); }
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Delete folder" confirmLabel="Delete folder" danger busy={busy} error={error}
          body={<>
            <p>Delete <strong>{deleting.name}</strong>{deleting.file_count || deleting.folder_count
              ? ` and everything in it (${deleting.file_count} file${deleting.file_count === 1 ? '' : 's'}${deleting.folder_count ? `, ${deleting.folder_count} folder${deleting.folder_count === 1 ? '' : 's'}` : ''})`
              : ''}?</p>
            <p className="files-hint">Deletion is immediate and cannot be undone. Artifact attachments and Work inputs stay protected.</p>
          </>}
          onCancel={() => { setDeleting(null); setError(''); }}
          onConfirm={async () => {
            setBusy(true); setError('');
            try {
              await filesApi.deleteFolder(deleting.id);
              const gone = deleting; setDeleting(null);
              if (folder?.id === gone.id) onDeleted?.(); else onChanged();
              setToast({ message: `Deleted ${gone.name}` });
            } catch (e: any) { setError(e?.message || 'Delete failed'); }
            finally { setBusy(false); }
          }}
        />
      )}
    </>
  );

  return { actionsFor, dialogs };
}

export type { FileKind, FileRec, FolderRec };
