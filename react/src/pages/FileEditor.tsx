import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { filesApi, FileRec } from '../api';
import { CopyId } from '../copy-id';
import { Icons, fileMeta, folderPathOf, fmtBytes } from '../files-common';

/* Minimal placeholder for `/files/:id/edit` (card 05).
 *
 * Card 06 replaces this file with the real markdown editor (basic + source,
 * autosave, local draft, conflict recovery, revisions). Until then the route
 * exists, opens the file, and shows the raw text read-only — no half-built
 * editor, no fake save. Binary kinds get a download instead of a body. */

export default function FileEditor() {
  const { id = '' } = useParams();
  const meta = useQuery({ queryKey: ['file', id], queryFn: () => filesApi.file(id), retry: (c, e: any) => e?.status !== 404 && c < 1 });
  const file: FileRec | null = meta.data?.file || null;
  const text = useQuery({
    queryKey: ['file', id, 'text'],
    queryFn: () => filesApi.fileText(id),
    enabled: !!file && file.text,
    retry: false,
  });

  if (meta.isLoading && !file) return <div className="files-wrap"><p className="files-note">Loading…</p></div>;
  if (!file) {
    return (
      <div className="files-wrap">
        <header className="files-head">
          <nav className="files-crumbs" aria-label="Breadcrumb"><Link to="/files">Files</Link></nav>
          <h1>File not found</h1>
          <p className="files-sub">{(meta.error as any)?.status === 404 ? 'It may have been deleted.' : 'Try again in a moment.'}</p>
        </header>
        <Link className="files-btn" to="/files">Back to Files</Link>
      </div>
    );
  }

  const dir = folderPathOf(file.path);
  const back = file.folder_id ? `/files/${encodeURIComponent(file.folder_id)}` : '/files';

  return (
    <div className="files-wrap files-editor">
      <header className="files-head">
        <nav className="files-crumbs" aria-label="Breadcrumb">
          <Link to="/files">Files</Link>
          {dir
            ? dir.split(' / ').filter(Boolean).map((name, i) => (
              <React.Fragment key={`${name}-${i}`}>
                <span className="files-crumb-sep" aria-hidden="true">/</span>
                <span>{name}</span>
              </React.Fragment>
            ))
            : null}
          <span className="files-crumb-sep" aria-hidden="true">/</span>
          <span className="files-crumb-leaf" aria-current="page">{file.filename}</span>
        </nav>
        <h1>{file.filename}</h1>
        <div className="files-title-meta">
          <span>{fileMeta(file)}</span>
          <CopyId id={file.id} kind="file" className="copyid--files-head" />
        </div>
        <span className="files-rule" aria-hidden="true" />
      </header>

      <div className="files-actions">
        <Link className="files-btn" to={back}><Icons.back /> Back to folder</Link>
        <a className="files-btn" href={filesApi.contentUrl(file.id, { download: true })} download={file.filename}>
          <Icons.download /> Download
        </a>
      </div>

      <p className="files-editor-note" role="note">
        Read-only preview. The editor — basic and source modes, autosave and conflict recovery — arrives in the next release.
      </p>

      {file.text ? (
        text.isLoading
          ? <p className="files-note">Loading file…</p>
          : text.error
            ? <p className="files-err" role="alert">Couldn’t load the file ({(text.error as any)?.message || 'error'}).</p>
            : <pre className="files-raw" aria-label={`${file.filename} contents`}>{(text.data || '').trim() ? text.data : '(empty file)'}</pre>
      ) : file.file_kind === 'image' ? (
        <div className="files-editor-image">
          <img src={filesApi.contentUrl(file.id)} alt={file.filename} />
          <span className="files-meta">{fmtBytes(file.size)}</span>
        </div>
      ) : (
        <div className="files-editor-binary">
          <p className="files-note">This file can’t be shown inline ({fmtBytes(file.size)}).</p>
          <a className="files-btn primary" href={filesApi.contentUrl(file.id)} target="_blank" rel="noopener noreferrer">Open file</a>
        </div>
      )}
    </div>
  );
}
