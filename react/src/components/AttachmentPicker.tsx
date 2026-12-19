import React from 'react';
import {
  AttachmentRole, FileRec, FolderRec, artifactFilesApi, filesApi, uploadFile,
} from '../api';
import { FileGlyph, fmtBytes, kindLabel } from '../files-common';
import { RetrievableImage, DEFAULT_PENDING_POLICY } from '../retrieval';
import '../attachment.css';

/**
 * Attachment picker for the artifact chat composer (card 07; ADDENDUM
 * "Attachment experience").
 *
 * One compact sheet, three ways in, one footer action:
 *   - Upload:    pick files from the device (any type) → uploaded into the
 *                artifact's canonical folder → attached.
 *   - This artifact: browse the artifact's folder (created lazily on first
 *                upload/attach) and reuse its files.
 *   - Orbit:     browse any folder in Orbit and attach existing files without
 *                copying them (same file identity, new relationship).
 *
 * A selection can mix images and documents in one interaction. Images keep
 * thumbnails; everything else shows its type icon, name and metadata.
 */

type Tab = 'upload' | 'artifact' | 'orbit';
type Picked = { file: File; status: 'queued' | 'uploading' | 'failed' | 'done'; progress: number; error?: string };

export default function AttachmentPicker({
  artifactId, folderId, attachedFileIds, intent = 'attach', onClose, onAttached,
}: {
  artifactId: string;
  folderId: string | null;
  attachedFileIds: Set<string>;
  /** 'masthead' restricts to images and attaches them as cover candidates. */
  intent?: 'attach' | 'masthead';
  onClose: () => void;
  onAttached: (count: number, folderId: string | null) => void;
}) {
  const mastheadMode = intent === 'masthead';
  const [tab, setTab] = React.useState<Tab>(mastheadMode ? 'upload' : (folderId ? 'artifact' : 'upload'));
  const [folder, setFolder] = React.useState<string | null>(folderId);
  const [selected, setSelected] = React.useState<Record<string, FileRec>>({});
  const [picked, setPicked] = React.useState<Picked[]>([]);
  const [listing, setListing] = React.useState<{ folders: FolderRec[]; files: FileRec[]; path: { id: string; name: string }[] } | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const sheetRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  React.useEffect(() => { sheetRef.current?.focus(); }, []);

  const loadListing = React.useCallback(async (target: string | null) => {
    setLoading(true);
    try {
      const data = await filesApi.contents(target);
      setListing({ folders: data.folders || [], files: data.files || [], path: data.path || [] });
    } catch (e: any) {
      setListing({ folders: [], files: [], path: [] });
      setError(e?.message || 'Could not load files');
    } finally {
      setLoading(false);
    }
  }, []);

  // The artifact tab always looks at the artifact's own folder; the Orbit tab
  // looks at the current browser location (root until you navigate).
  const [orbitFolder, setOrbitFolder] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (tab === 'upload') return;
    if (tab === 'artifact' && !folder) return;
    loadListing(tab === 'artifact' ? folder : orbitFolder);
  }, [tab, folder, orbitFolder, loadListing]);

  const toggle = (f: FileRec) => {
    setSelected((prev) => {
      if (prev[f.id]) { const next = { ...prev }; delete next[f.id]; return next; }
      return { ...prev, [f.id]: f };
    });
  };
  const selectedIds = Object.keys(selected);
  const selectedFiles = Object.values(selected);

  const onPickedFiles = (list: FileList | null) => {
    setError('');
    if (!list?.length) return;
    const rows: Picked[] = Array.from(list).map((file) => ({ file, status: 'queued', progress: 0 }));
    setPicked((prev) => [...prev, ...rows]);
  };

  const attachExisting = async () => {
    if (!selectedIds.length || busy) return;
    setBusy(true); setError('');
    try {
      const role: AttachmentRole | undefined = mastheadMode ? 'cover' : undefined;
      const res = await artifactFilesApi.attach(artifactId, selectedIds, role);
      if (mastheadMode) {
        // A replacement masthead starts as a candidate; the person picks it in the tray.
        for (const a of res.attachments) {
          if (a.role === 'cover' && a.state !== 'candidate' && res.attachments.length > 0) {
            await artifactFilesApi.patch(artifactId, a.file_id || a.id, { state: 'candidate' }).catch(() => {});
          }
        }
      }
      onAttached(res.attachments.length, res.folder_id);
      onClose();
    } catch (e: any) {
      setError(e?.message || 'Could not attach');
    } finally { setBusy(false); }
  };

  const uploadAndAttach = async () => {
    const pending = picked.filter((p) => p.status === 'queued' || p.status === 'failed');
    if (!pending.length || busy) return;
    setBusy(true); setError('');
    try {
      const folderRes = await artifactFilesApi.ensureFolder(artifactId);
      const target = folderRes.folder.id;
      setFolder(target);
      const fileIds: string[] = [];
      for (const row of picked) {
        if (row.status === 'done') continue;
        setPicked((prev) => prev.map((p) => (p.file === row.file ? { ...p, status: 'uploading', progress: 0, error: undefined } : p)));
        try {
          const up = await uploadFile(row.file, target, {
            onProgress: (frac) => setPicked((prev) => prev.map((p) => (p.file === row.file ? { ...p, progress: frac } : p))),
          });
          fileIds.push(up.file.id);
          setPicked((prev) => prev.map((p) => (p.file === row.file ? { ...p, status: 'done', progress: 1 } : p)));
        } catch (e: any) {
          setPicked((prev) => prev.map((p) => (p.file === row.file
            ? { ...p, status: 'failed', error: e?.message === 'name_taken' ? 'A file with this name already exists here' : (e?.message || 'Upload failed') } : p)));
        }
      }
      if (!fileIds.length) { setBusy(false); return; }
      const role: AttachmentRole | undefined = mastheadMode ? 'cover' : undefined;
      const res = await artifactFilesApi.attach(artifactId, fileIds, role);
      if (mastheadMode) {
        for (const a of res.attachments) {
          if (a.role === 'cover' && a.state !== 'candidate') {
            await artifactFilesApi.patch(artifactId, a.file_id || a.id, { state: 'candidate' }).catch(() => {});
          }
        }
      }
      onAttached(res.attachments.length, res.folder_id || target);
      onClose();
    } catch (e: any) {
      setError(e?.message || 'Upload failed');
    } finally { setBusy(false); }
  };

  const accept = mastheadMode ? 'image/*' : undefined;
  const browseVisible = listing && !loading;
  const canSubmit = tab === 'upload'
    ? picked.some((p) => p.status === 'queued' || p.status === 'failed')
    : selectedIds.length > 0;

  return <div className="att-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
    <div className="att-sheet" role="dialog" aria-modal="true" aria-label={mastheadMode ? 'Choose a masthead image' : 'Attach files'} tabIndex={-1} ref={sheetRef} data-testid="attachment-picker">
      <div className="att-head">
        <strong>{mastheadMode ? 'Choose a masthead image' : 'Attach files'}</strong>
        <button type="button" className="att-close" onClick={onClose} disabled={busy} aria-label="Close attachments">×</button>
      </div>

      {!mastheadMode && <div className="att-tabs" role="tablist" aria-label="Attachment source">
        <button type="button" role="tab" aria-selected={tab === 'upload'} className={tab === 'upload' ? 'on' : ''} onClick={() => setTab('upload')}>Upload</button>
        <button type="button" role="tab" aria-selected={tab === 'artifact'} className={tab === 'artifact' ? 'on' : ''} onClick={() => setTab('artifact')}>This artifact</button>
        <button type="button" role="tab" aria-selected={tab === 'orbit'} className={tab === 'orbit' ? 'on' : ''} onClick={() => setTab('orbit')}>Orbit</button>
      </div>}

      <div className="att-body">
        {tab === 'upload' && <>
          <input ref={inputRef} type="file" multiple hidden accept={accept}
            onChange={(e) => { onPickedFiles(e.target.files); e.target.value = ''; }} />
          <button type="button" className="att-drop" onClick={() => inputRef.current?.click()} disabled={busy || !inputRef.current}>
            <span className="att-drop-plus">+</span>
            <span><b>Choose files</b> from this device{mastheadMode ? ' (images)' : ''}</span>
          </button>
          {/* Upload-time pending-transfer disclosure (C05B/C06). */}
          <p className="att-policy-note" data-testid="pending-policy">{DEFAULT_PENDING_POLICY}</p>
          {picked.length > 0 && <ul className="att-list att-picked">
            {picked.map((p, i) => <li key={`${p.file.name}-${i}`} className={`att-row att-row--static ${p.status}`}>
              <span className="att-glyph"><FileGlyph file={{ kind: 'file', id: '', filename: p.file.name, file_kind: fileKindOf(p.file), mime: p.file.type, size: p.file.size, text: false, folder_id: null, path: '', content_hash: '', etag: '', current_version_id: null, current_version: null, artifact_id: null, position: 0, created_at: '', updated_at: '' }} /></span>
              <span className="att-text"><span className="att-name">{p.file.name}</span>
                <span className="att-meta">{p.status === 'failed' ? (p.error || 'Upload failed')
                  : p.status === 'done' ? `Uploaded · ${fmtBytes(p.file.size)}`
                  : p.status === 'uploading' ? `Uploading… ${Math.round(p.progress * 100)}%`
                  : `${kindOf(p.file)} · ${fmtBytes(p.file.size)}`}</span>
              </span>
              {p.status !== 'done' && !busy && <button type="button" className="att-x" aria-label={`Remove ${p.file.name}`}
                onClick={() => setPicked((prev) => prev.filter((x) => x !== p))}>×</button>}
            </li>)}
          </ul>}
        </>}

        {tab !== 'upload' && <>
          {tab === 'artifact' && !folder && <p className="att-empty">This artifact has no files yet. Upload a file to create its folder.</p>}
          {tab === 'artifact' && folder && listing && (
            <div className="att-crumbs"><span className="att-crumb">This artifact</span></div>
          )}
          {tab === 'orbit' && (
            <div className="att-crumbs">
              <button type="button" className="att-crumb" onClick={() => setOrbitFolder(null)} disabled={!orbitFolder}>Orbit</button>
              {(listing?.path || []).map((c) => <React.Fragment key={c.id}>
                <span className="att-sep">/</span>
                <button type="button" className="att-crumb" onClick={() => setOrbitFolder(c.id)}>{c.name}</button>
              </React.Fragment>)}
            </div>
          )}
          {loading && <p className="att-empty">Loading…</p>}
          {browseVisible && listing!.folders.length === 0 && listing!.files.length === 0 && (
            <p className="att-empty">{tab === 'artifact' ? 'No files in this artifact folder yet.' : 'This folder is empty.'}</p>
          )}
          {browseVisible && <ul className="att-list">
            {listing!.folders.map((f) => <li key={f.id}>
              <button type="button" className="att-row att-folder" onClick={() => {
                if (tab === 'artifact') setFolder(f.id); else setOrbitFolder(f.id);
                setListing(null);
              }}>
                <span className="att-glyph att-glyph--folder" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M3.5 7.5a1.5 1.5 0 0 1 1.5-1.5h4l2 2.2h7.5A1.5 1.5 0 0 1 20 9.7v7.8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" /></svg>
                </span>
                <span className="att-text"><span className="att-name">{f.name}</span>
                  <span className="att-meta">{f.file_count} file{f.file_count === 1 ? '' : 's'}</span>
                </span>
                <span className="att-chev" aria-hidden="true">›</span>
              </button>
            </li>)}
            {listing!.files.map((f) => {
              const on = Boolean(selected[f.id]);
              return <li key={f.id}>
                <button type="button" className={`att-row att-file${on ? ' on' : ''}`} aria-pressed={on}
                  onClick={() => toggle(f)} aria-label={`${on ? 'Unselect' : 'Select'} ${f.filename}`}>
                  <span className={`att-check${on ? ' on' : ''}`} aria-hidden="true">{on ? '✓' : ''}</span>
                  {f.file_kind === 'image'
                    ? <RetrievableImage className="att-thumb" src={filesApi.contentUrl(f.id)} alt="" loading="lazy" />
                    : <span className="att-glyph"><FileGlyph file={f} /></span>}
                  <span className="att-text"><span className="att-name">{f.filename}</span>
                    <span className="att-meta">{kindLabel(f)} · {fmtBytes(f.size)}</span>
                  </span>
                </button>
              </li>;
            })}
          </ul>}
        </>}
      </div>

      {error && <p className="att-error" role="alert">{error}</p>}

      <div className="att-foot">
        <span className="att-count">
          {tab === 'upload' ? `${picked.filter((p) => p.status !== 'done').length} file${picked.filter((p) => p.status !== 'done').length === 1 ? '' : 's'}`
            : `${selectedIds.length} selected`}
        </span>
        <span className="spacer" />
        <button type="button" className="att-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="att-btn att-btn--primary" disabled={!canSubmit || busy}
          onClick={tab === 'upload' ? uploadAndAttach : attachExisting}>
          {busy ? 'Attaching…'
            : tab === 'upload' ? `Upload & attach${picked.some((p) => p.status !== 'done') ? ` (${picked.filter((p) => p.status !== 'done').length})` : ''}`
            : mastheadMode ? `Use ${selectedIds.length || ''} image${selectedIds.length === 1 ? '' : 's'}`
            : `Attach ${selectedIds.length || ''} file${selectedIds.length === 1 ? '' : 's'}`}
        </button>
      </div>
      {selectedFiles.length > 0 && tab !== 'upload' && <p className="att-note">Attaching reuses the existing file — no copy of the bytes is made.</p>}
    </div>
  </div>;
}

/** The picker filters the device picker in masthead mode; the kind is a preview hint. */
function fileKindOf(file: File): FileRec['file_kind'] {
  const mime = String(file.type || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/markdown' || /\.mdx?$/i.test(file.name)) return 'markdown';
  if (mime === 'application/json' || /\.json$/i.test(file.name)) return 'data';
  if (mime.startsWith('text/')) return 'text';
  if (mime.startsWith('application/vnd.openxmlformats') || mime.startsWith('application/msword')) return 'document';
  return 'binary';
}

function kindOf(file: File): string {
  const k = fileKindOf(file);
  if (k === 'image') return 'IMAGE';
  if (k === 'pdf') return 'PDF';
  if (k === 'markdown') return 'MARKDOWN';
  if (k === 'data') return 'JSON';
  if (k === 'text') return 'TEXT';
  if (k === 'document') return 'DOCUMENT';
  return 'FILE';
}
