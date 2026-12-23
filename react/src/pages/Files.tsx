import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { filesApi, FileRec, FolderRec } from '../api';
import {
  Icons, FileGlyph, OverflowMenu, PromptDialog, Toast, UploadTray, useUploader, useFileActions,
  folderPathOf, relTime, relDay, defaultMarkdownName, ExpiryChip, RetentionModelNote,
  type ToastState,
} from '../files-common';

/* Files index — `/files`.
 *
 * The workspace-level front door: one serif heading, search over folders and
 * files, one prominent New control (folder / markdown / upload), the folder
 * listing, and recent files. Rows are the listing primitive used by the folder
 * detail too, so the metadata voice ("MARKDOWN · 4.2 KB · TODAY") is identical. */

function useDebounced<T>(value: T, ms = 220): T {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function NewMenu({ onFolder, onMarkdown, onUpload }: { onFolder: () => void; onMarkdown: () => void; onUpload: () => void }) {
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
  const pick = (fn: () => void) => () => { setOpen(false); fn(); };
  return (
    <div className="files-new" ref={ref}>
      <button type="button" className="files-new-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icons.plus /><span>New</span>
      </button>
      {open && (
        <div className="files-menu files-newmenu" role="menu" aria-label="Create new">
          <button type="button" role="menuitem" className="files-menu-item" onClick={pick(onFolder)}>New folder</button>
          <button type="button" role="menuitem" className="files-menu-item" onClick={pick(onMarkdown)}>New markdown</button>
          <button type="button" role="menuitem" className="files-menu-item" onClick={pick(onUpload)}>Upload files</button>
        </div>
      )}
    </div>
  );
}

function folderMeta(f: FolderRec): string {
  const bits: string[] = [];
  if (f.folder_count) bits.push(`${f.folder_count} folder${f.folder_count === 1 ? '' : 's'}`);
  if (f.file_count) bits.push(`${f.file_count} file${f.file_count === 1 ? '' : 's'}`);
  if (!bits.length) return 'Empty';
  return `${bits.join(' · ')} · Updated ${relDay(f.updated_at)}`;
}

export default function Files() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [toast, setToast] = React.useState<ToastState>(null);
  const [rawQuery, setRawQuery] = React.useState('');
  const query = useDebounced(rawQuery, 200).trim();
  const [showAll, setShowAll] = React.useState(false);
  const [newFolderOpen, setNewFolderOpen] = React.useState(false);
  const [newMdOpen, setNewMdOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const fileInput = React.useRef<HTMLInputElement | null>(null);

  const root = useQuery({ queryKey: ['files', 'root'], queryFn: () => filesApi.contents(null, { limit: 100 }) });
  const recent = useQuery({ queryKey: ['files', 'recent'], queryFn: () => filesApi.recent(20) });
  const search = useQuery({
    queryKey: ['files', 'search', query],
    queryFn: () => filesApi.search(query, 20),
    enabled: query.length > 0,
  });

  const refresh = React.useCallback(() => {
    qc.invalidateQueries({ queryKey: ['files'] });
  }, [qc]);

  const uploader = useUploader(null, refresh);
  const fileActions = useFileActions({
    onChanged: refresh,
    setToast,
    onOpen: (file) => nav(`/files/${encodeURIComponent(file.id)}/edit`),
  });

  const folders: FolderRec[] = root.data?.folders || [];
  const rootFiles: FileRec[] = root.data?.files || [];
  const recentFiles: FileRec[] = recent.data?.files || [];
  const shownRecent = showAll ? recentFiles : recentFiles.slice(0, 5);

  const createFolder = async (name: string) => {
    setBusy(true); setError('');
    try { await filesApi.createFolder(name, null); setNewFolderOpen(false); refresh(); }
    catch (e: any) { setError(e?.message === 'name_taken' ? 'A folder with that name is already here.' : (e?.message || 'Could not create the folder')); }
    finally { setBusy(false); }
  };

  const createMarkdown = async (name: string) => {
    setBusy(true); setError('');
    try {
      const res = await filesApi.createMarkdown(null, name, '');
      setNewMdOpen(false); refresh();
      nav(`/files/${encodeURIComponent(res.file.id)}/edit`);
    } catch (e: any) {
      setError(e?.message === 'name_taken' ? 'A file with that name is already here.' : (e?.message || 'Could not create the file'));
    } finally { setBusy(false); }
  };

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) uploader.add(e.target.files);
    e.target.value = '';
  };

  const loading = root.isLoading && recent.isLoading;
  const empty = !loading && folders.length === 0 && recentFiles.length === 0;

  return (
    <div className="files-wrap">
      <header className="files-head">
        <h1>Files</h1>
        <p className="files-sub">Your organized notes, files, and context for work with your agent.</p>
        <span className="files-rule" aria-hidden="true" />
      </header>

      {/* K12 (DESIGN D6): the one standing explanation of Files — collaboration and
          sync layer, not a backup — with the retention mechanics behind the disclosure. */}
      <RetentionModelNote policy={uploader.lastPending?.policy} />

      <div className="files-searchbar">
        <div className="files-search">
          <Icons.search className="files-search-icon" />
          <input
            type="search" value={rawQuery} onChange={(e) => setRawQuery(e.target.value)}
            placeholder="Find files or folders…" aria-label="Find files or folders" enterKeyHint="search"
          />
        </div>
        <NewMenu
          onFolder={() => { setError(''); setNewFolderOpen(true); }}
          onMarkdown={() => { setError(''); setNewMdOpen(true); }}
          onUpload={() => fileInput.current?.click()}
        />
        <input ref={fileInput} type="file" multiple hidden onChange={onPick} aria-hidden="true" tabIndex={-1} />
      </div>

      <UploadTray
        items={uploader.items} onRetry={uploader.retry} onDismiss={uploader.dismiss}
        onClear={uploader.clearFinished} policy={uploader.lastPending?.policy}
      />

      {query ? (
        <section className="files-sec" aria-label="Search results">
          <div className="files-sec-head">
            <h2>Results</h2>
            <span className="files-sec-count">{search.isFetching ? 'Searching…' : search.data ? `${search.data.total} found` : ''}</span>
          </div>
          {search.isLoading ? <p className="files-note">Searching…</p>
            : (search.data?.results || []).length === 0 ? <p className="files-note">No matches for “{query}”.</p>
            : <ul className="files-rows">
              {(search.data?.results || []).map((hit) => (
                <li key={`${hit.kind}-${hit.id}`} className="files-row-item">
                  <Link className="files-row" to={hit.kind === 'folder' ? `/files/${encodeURIComponent(hit.id)}` : `/files/${encodeURIComponent(hit.id)}/edit`}>
                    <span className={`files-tile${hit.kind === 'folder' ? ' folder' : ''}`}>
                      {hit.kind === 'folder' ? <Icons.folder /> : <span className="files-glyph files-glyph--file"><Icons.doc /></span>}
                    </span>
                    <span className="files-row-main">
                      <span className="files-name">{hit.name}</span>
                      <span className="files-meta">
                        {hit.kind === 'folder' ? 'Folder' : 'File'}
                        {hit.path ? ` · ${hit.path}` : ''}
                      </span>
                    </span>
                    {hit.kind === 'folder' && <span className="files-chev"><Icons.chevron /></span>}
                  </Link>
                </li>
              ))}
            </ul>}
        </section>
      ) : empty ? (
        <div className="files-empty">
          <p className="files-empty-title">Nothing here yet.</p>
          <p className="files-note">Create a folder for a project, write a markdown note, or upload the files you already have.</p>
          <div className="files-empty-actions">
            <button type="button" className="files-btn primary" onClick={() => setNewFolderOpen(true)}><Icons.plus /> New folder</button>
            <button type="button" className="files-btn" onClick={() => fileInput.current?.click()}><Icons.upload /> Upload files</button>
          </div>
        </div>
      ) : (
        <>
          <section className="files-sec" aria-label="Folders">
            <div className="files-sec-head">
              <h2>Folders</h2>
            </div>
            {loading ? <p className="files-note">Loading…</p>
              : folders.length === 0 ? <p className="files-note">No folders yet.</p>
              : <ul className="files-rows">
                {folders.map((f) => (
                  <li key={f.id} className="files-row-item">
                    <Link className="files-row" to={`/files/${encodeURIComponent(f.id)}`}>
                      <span className="files-tile folder"><Icons.folder /></span>
                      <span className="files-row-main">
                        <span className="files-name">{f.name}</span>
                        <span className="files-meta">{folderMeta(f)}</span>
                      </span>
                      <span className="files-chev"><Icons.chevron /></span>
                    </Link>
                  </li>
                ))}
              </ul>}
          </section>

          <section className="files-sec" aria-label="Recent files">
            <div className="files-sec-head">
              <h2>Recent files</h2>
              {recentFiles.length > 5 && (
                <button type="button" className="files-viewall" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? 'Show fewer' : 'View all'} <Icons.chevron />
                </button>
              )}
            </div>
            {loading ? <p className="files-note">Loading…</p>
              : recentFiles.length === 0 ? <p className="files-note">Nothing here yet.</p>
              : <ul className="files-rows">
                {shownRecent.map((file) => {
                  const dir = folderPathOf(file.path);
                  return (
                    <li key={file.id} className="files-row-item">
                      <Link className="files-row" to={`/files/${encodeURIComponent(file.id)}/edit`}>
                        <span className={`files-tile${file.file_kind === 'image' ? ' has-thumb' : ''}`}>
                          <FileGlyph file={file} thumb={file.file_kind === 'image'} />
                        </span>
                        <span className="files-row-main">
                          <span className="files-name">{file.filename}</span>
                          <span className="files-meta">{dir ? `${dir} · ` : ''}{relTime(file.updated_at)}</span>
                          <ExpiryChip file={file} />
                        </span>
                      </Link>
                      <OverflowMenu label={`More actions for ${file.filename}`} actions={fileActions.actionsFor(file)} />
                    </li>
                  );
                })}
              </ul>}
          </section>
        </>
      )}

      {newFolderOpen && (
        <PromptDialog
          title="New folder" label="Folder name" initial="" placeholder="e.g. Sprints" confirmLabel="Create folder"
          busy={busy} error={error}
          onCancel={() => { setNewFolderOpen(false); setError(''); }}
          onConfirm={createFolder}
        />
      )}
      {newMdOpen && (
        <PromptDialog
          title="New markdown" label="Filename" initial={defaultMarkdownName(rootFiles.map((f) => f.filename))}
          placeholder="notes.md" confirmLabel="Create markdown" selectStem busy={busy} error={error}
          hint="You can rename it later. It opens in the editor next."
          onCancel={() => { setNewMdOpen(false); setError(''); }}
          onConfirm={createMarkdown}
        />
      )}
      {fileActions.dialogs}
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
