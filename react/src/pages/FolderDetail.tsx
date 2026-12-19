import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { filesApi, FileRec, FolderRec } from '../api';
import { CopyId } from '../copy-id';
import {
  Icons, FileGlyph, OverflowMenu, PromptDialog, Toast, UploadTray, ImagePreview,
  useUploader, useFileActions, useFolderActions, defaultMarkdownName, fileMeta,
  isImage, relDay, ExpiryChip, PendingPolicyNote,
  type ToastState,
} from '../files-common';

/* Folder detail — `/files/:id`.
 *
 * Reading-first layout: breadcrumb, serif title, file count + last updated, the
 * one-tap Copy ID, then the two dominant actions (New markdown / Upload files).
 * Everything else — rename, move, ZIP, delete — sits behind the overflow so the
 * page still invites accumulating context rather than managing it.
 *
 * "Start work with this folder" opens the existing Work experience
 * (`/work?folder=<id>`): instruction entry + workflow selection, with the folder
 * as an explicit input. The session is created when the person starts it; the
 * server records the input manifest and freezes it at execution start. Opening
 * this page or editing the folder never starts an agent run. */

const VIEW_KEY = 'orbit:files:view';

function readView(): 'list' | 'grid' {
  try { return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
}

export default function FolderDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [toast, setToast] = React.useState<ToastState>(null);
  const [view, setView] = React.useState<'list' | 'grid'>(readView);
  const [newMdOpen, setNewMdOpen] = React.useState(false);
  const [newFolderOpen, setNewFolderOpen] = React.useState(false);
  const [dlgBusy, setDlgBusy] = React.useState(false);
  const [dlgError, setDlgError] = React.useState('');
  const [preview, setPreview] = React.useState<number | null>(null);
  const fileInput = React.useRef<HTMLInputElement | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['folder', id],
    queryFn: () => filesApi.folder(id),
    retry: (count, err: any) => err?.status !== 404 && count < 1,
  });

  const refresh = React.useCallback(() => {
    qc.invalidateQueries({ queryKey: ['folder', id] });
    qc.invalidateQueries({ queryKey: ['files'] });
  }, [qc, id]);

  const folder: FolderRec | null = data?.folder || null;
  const folders: FolderRec[] = data?.folders || [];
  const files: FileRec[] = data?.files || [];
  const crumbs = (data?.path || []).slice(0, -1); // ancestors only; the title is the leaf
  const images = files.filter(isImage);

  const setViewPref = (next: 'list' | 'grid') => {
    setView(next);
    try { localStorage.setItem(VIEW_KEY, next); } catch { /* private mode */ }
  };

  const uploader = useUploader(id, refresh);
  const openFile = React.useCallback((file: FileRec) => {
    // Local-first (ARCHITECTURE §6): an expired file keeps its metadata and id but
    // has no bytes — open the read-only viewer's expired state instead of a broken
    // image/PDF request.
    if (file.retention_state === 'expired' || file.content_available === false) {
      nav(`/files/${encodeURIComponent(file.id)}/view`);
      return;
    }
    if (isImage(file)) {
      const at = images.findIndex((f) => f.id === file.id);
      setPreview(at >= 0 ? at : 0);
    } else if (file.text) {
      nav(`/files/${encodeURIComponent(file.id)}/edit`);
    } else {
      window.open(filesApi.contentUrl(file.id), '_blank', 'noopener');
    }
  }, [images, nav]);

  const fileActions = useFileActions({ onChanged: refresh, setToast, onOpen: openFile });
  const folderActions = useFolderActions({
    folder, setToast, onChanged: refresh,
    onDeleted: () => { qc.invalidateQueries({ queryKey: ['files'] }); nav('/files'); },
  });

  const createMarkdown = async (name: string) => {
    if (!folder) return;
    setDlgBusy(true); setDlgError('');
    try {
      const res = await filesApi.createMarkdown(folder.id, name, '');
      setNewMdOpen(false); refresh();
      nav(`/files/${encodeURIComponent(res.file.id)}/edit`);
    } catch (e: any) {
      setDlgError(e?.message === 'name_taken' ? 'A file with that name is already here.' : (e?.message || 'Could not create the file'));
    } finally { setDlgBusy(false); }
  };

  const createSubfolder = async (name: string) => {
    if (!folder) return;
    setDlgBusy(true); setDlgError('');
    try { await filesApi.createFolder(name, folder.id); setNewFolderOpen(false); refresh(); }
    catch (e: any) { setDlgError(e?.message === 'name_taken' ? 'A folder with that name is already here.' : (e?.message || 'Could not create the folder')); }
    finally { setDlgBusy(false); }
  };

  // Leads into the existing Work experience with this folder as an explicit
  // input; the session (and its input snapshot) is created there, on Start.
  const startWork = () => {
    if (!folder) return;
    nav(`/work?folder=${encodeURIComponent(folder.id)}`);
  };

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) uploader.add(e.target.files);
    e.target.value = '';
  };

  if (error && (error as any).status === 404) {
    return (
      <div className="files-wrap">
        <header className="files-head">
          <nav className="files-crumbs" aria-label="Breadcrumb"><Link to="/files">Files</Link></nav>
          <h1>Folder not found</h1>
          <p className="files-sub">It may have been deleted.</p>
        </header>
        <Link className="files-btn" to="/files">Back to Files</Link>
      </div>
    );
  }
  if (isLoading && !folder) {
    return <div className="files-wrap"><p className="files-note">Loading…</p></div>;
  }
  if (!folder) {
    return (
      <div className="files-wrap">
        <header className="files-head">
          <nav className="files-crumbs" aria-label="Breadcrumb"><Link to="/files">Files</Link></nav>
          <h1>Folder unavailable</h1>
          <p className="files-sub">{(error as any)?.message || 'Try again in a moment.'}</p>
        </header>
        <button type="button" className="files-btn" onClick={refresh}>Retry</button>
      </div>
    );
  }

  const leafName = folder.name;
  const rowHead = (file: FileRec) => (
    <>
      <span className={`files-tile${isImage(file) ? ' has-thumb' : ''}`}>
        <FileGlyph file={file} thumb={isImage(file)} />
      </span>
      <span className="files-row-main">
        <span className="files-name">{file.filename}</span>
        <span className="files-meta mono">{fileMeta(file)}</span>
        <ExpiryChip file={file} />
      </span>
    </>
  );

  const filesEmpty = files.length === 0 && folders.length === 0;

  return (
    <div className="files-wrap">
      <header className="files-head">
        <nav className="files-crumbs" aria-label="Breadcrumb">
          <Link to="/files">Files</Link>
          {crumbs.map((c) => (
            <React.Fragment key={c.id}>
              <span className="files-crumb-sep" aria-hidden="true">/</span>
              <Link to={`/files/${encodeURIComponent(c.id)}`}>{c.name}</Link>
            </React.Fragment>
          ))}
          <span className="files-crumb-sep" aria-hidden="true">/</span>
          <span className="files-crumb-leaf" aria-current="page">{leafName}</span>
        </nav>
        <h1>{leafName}</h1>
        <div className="files-title-meta">
          <span>{folder.file_count} file{folder.file_count === 1 ? '' : 's'} · Updated {relDay(folder.updated_at)}</span>
          <CopyId id={folder.id} kind="folder" className="copyid--files-head" />
        </div>
        <span className="files-rule" aria-hidden="true" />
      </header>

      <div className="files-actions">
        <button type="button" className="files-btn primary" onClick={() => { setDlgError(''); setNewMdOpen(true); }}>
          <Icons.doc /> New markdown
        </button>
        <button type="button" className="files-btn" onClick={() => fileInput.current?.click()}>
          <Icons.upload /> Upload files
        </button>
        <input ref={fileInput} type="file" multiple hidden onChange={onPick} aria-hidden="true" tabIndex={-1} />
      </div>

      <PendingPolicyNote policy={uploader.lastPending?.policy} />

      <UploadTray items={uploader.items} onRetry={uploader.retry} onDismiss={uploader.dismiss} onClear={uploader.clearFinished} />

      <section className="files-sec" aria-label="Files in this folder">
        <div className="files-sec-head">
          <h2>Files</h2>
          <div className="files-sec-tools">
            <div className="files-toggle" role="group" aria-label="View">
              <button type="button" aria-label="List view" aria-pressed={view === 'list'}
                className={view === 'list' ? 'on' : ''} onClick={() => setViewPref('list')}>
                <Icons.list />
              </button>
              <button type="button" aria-label="Grid view" aria-pressed={view === 'grid'}
                className={view === 'grid' ? 'on' : ''} onClick={() => setViewPref('grid')}>
                <Icons.grid />
              </button>
            </div>
            <OverflowMenu
              label={`Folder actions for ${leafName}`}
              actions={[
                ...folderActions.actionsFor(folder),
                { separator: true },
                { label: 'New folder here', run: () => { setDlgError(''); setNewFolderOpen(true); } },
              ]}
            />
          </div>
        </div>

        {folders.length > 0 && (
          <ul className="files-rows files-subfolders">
            {folders.map((f) => (
              <li key={f.id} className="files-row-item">
                <Link className="files-row" to={`/files/${encodeURIComponent(f.id)}`}>
                  <span className="files-tile folder"><Icons.folder /></span>
                  <span className="files-row-main">
                    <span className="files-name">{f.name}</span>
                    <span className="files-meta">
                      {f.folder_count} folder{f.folder_count === 1 ? '' : 's'} · {f.file_count} file{f.file_count === 1 ? '' : 's'} · Updated {relDay(f.updated_at)}
                    </span>
                  </span>
                  <span className="files-chev"><Icons.chevron /></span>
                </Link>
              </li>
            ))}
          </ul>
        )}

        {filesEmpty ? (
          <div className="files-empty">
            <p className="files-empty-title">This folder is empty.</p>
            <p className="files-note">Create a markdown note, or upload files and screenshots to build up the context.</p>
          </div>
        ) : view === 'list' ? (
          files.length > 0 && (
            <ul className="files-rows">
              {files.map((file) => (
                <li key={file.id} className="files-row-item">
                  <Link
                    className="files-row"
                    to={`/files/${encodeURIComponent(file.id)}/edit`}
                    onClick={(e) => {
                      if (!file.text) { e.preventDefault(); openFile(file); }
                    }}
                  >
                    {rowHead(file)}
                  </Link>
                  <OverflowMenu label={`More actions for ${file.filename}`} actions={fileActions.actionsFor(file)} />
                </li>
              ))}
            </ul>
          )
        ) : (
          files.length > 0 && (
            <ul className="files-grid">
              {files.map((file) => (
                <li key={file.id} className="files-cell-item">
                  <div className="files-cell">
                    <Link
                      className="files-cell-link"
                      to={`/files/${encodeURIComponent(file.id)}/edit`}
                      onClick={(e) => {
                        if (!file.text) { e.preventDefault(); openFile(file); }
                      }}
                    >
                      <span className={`files-cell-media${isImage(file) && file.content_available !== false ? ' has-thumb' : ''}`}>
                        {isImage(file) && file.content_available !== false
                          ? <img src={filesApi.contentUrl(file.id)} alt="" loading="lazy" decoding="async" />
                          : <FileGlyph file={file} />}
                      </span>
                      <span className="files-cell-name">{file.filename}</span>
                      <span className="files-cell-meta">{fileMeta(file)}</span>
                      <ExpiryChip file={file} />
                    </Link>
                    <OverflowMenu label={`More actions for ${file.filename}`} actions={fileActions.actionsFor(file)} />
                  </div>
                </li>
              ))}
            </ul>
          )
        )}
      </section>

      <div className="files-startwork-wrap">
        <button type="button" className="files-startwork" onClick={startWork}>
          <Icons.play className="files-startwork-play" />
          <span>Start work with this folder</span>
          <Icons.arrowRight className="files-startwork-arrow" />
        </button>
      </div>

      {newMdOpen && (
        <PromptDialog
          title="New markdown" label="Filename"
          initial={defaultMarkdownName([...files.map((f) => f.filename), ...folders.map((f) => f.name)])}
          placeholder="notes.md" confirmLabel="Create markdown" selectStem busy={dlgBusy} error={dlgError}
          hint="You can rename it later. It opens in the editor next."
          onCancel={() => { setNewMdOpen(false); setDlgError(''); }}
          onConfirm={createMarkdown}
        />
      )}
      {newFolderOpen && (
        <PromptDialog
          title="New folder here" label="Folder name" initial="" placeholder="e.g. mockups" confirmLabel="Create folder"
          busy={dlgBusy} error={dlgError}
          onCancel={() => { setNewFolderOpen(false); setDlgError(''); }}
          onConfirm={createSubfolder}
        />
      )}
      {folderActions.dialogs}
      {fileActions.dialogs}
      {preview !== null && images.length > 0 && (
        <ImagePreview images={images} index={Math.min(preview, images.length - 1)} onIndex={setPreview} onClose={() => setPreview(null)} />
      )}
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
