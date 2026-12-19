import React from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { filesApi, type FileRec } from '../api';
import { Markdown } from '../lib';
import { CopyId } from '../copy-id';
import { FileGlyph, Icons, fmtBytes } from '../files-common';
import '../viewer.css';

/* Read-only file viewer — `/files/:id/view` (ARCHITECTURE.md §3.3, D8).
 *
 * This is the destination for an Inbox notification that links to a file. It
 * reads the file through the existing workspace-scoped routes
 * (`GET /files/:id` + `GET /files/:id/content`, `?download=1` for the download
 * action); it never constructs a public or signed URL and never offers an edit,
 * save or delete control. The editor lives at `/files/:id/edit` and is not
 * linked from here.
 *
 * `?from=inbox:<inbox_id>` turns the back link into **Back to Inbox**
 * (`/inbox?item=<inbox_id>`). Without it the back link returns to Files/the
 * folder.
 *
 * Graceful states (server shapes from G07):
 *   deleted  → metadata 404 / content 404 `{state:'deleted'}`
 *   expired  → content 410 `{error:'file_expired'}`
 *   missing  → 404 with no tombstone (unknown id, or another workspace's file)
 */

type ViewState = 'ok' | 'deleted' | 'expired' | 'missing';
type Preview = { state: ViewState; text?: string };

/**
 * Classify a file that the metadata route did not resolve, using the content
 * route's error shape: a deleted tombstone answers 404 `{state:'deleted'}`, an
 * expired file answers 410, everything else (unknown/foreign) is plain 404.
 */
async function classifyContent(id: string): Promise<ViewState> {
  const url = filesApi.contentUrl(id);
  try {
    const head = await fetch(url, { method: 'HEAD', credentials: 'same-origin' });
    if (head.status === 200) return 'ok';
    if (head.status === 410) return 'expired';
    if (head.status !== 404) return 'missing';
    // HEAD carries no body: a GET of a 404 is the small JSON error envelope.
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 200) return 'ok';
    if (res.status === 410) return 'expired';
    const body = await res.json().catch(() => null);
    return body?.state === 'deleted' ? 'deleted' : 'missing';
  } catch {
    return 'missing';
  }
}

/** Fetch a text/markdown file's bytes, mapping terminal states to the card. */
async function loadText(id: string): Promise<Preview> {
  try {
    const res = await fetch(filesApi.contentUrl(id), { credentials: 'same-origin' });
    if (res.ok) return { state: 'ok', text: await res.text() };
    if (res.status === 410) return { state: 'expired' };
    const body = await res.json().catch(() => null);
    if (res.status === 404) return { state: body?.state === 'deleted' ? 'deleted' : 'missing' };
    return { state: 'missing' };
  } catch {
    return { state: 'missing' };
  }
}

function stateMessage(state: ViewState) {
  if (state === 'deleted') return 'This file was deleted.';
  if (state === 'expired') return 'This file has expired from Orbit. Ask your agent to upload it again.';
  return 'This item is no longer available.';
}

function BackLink({ to, label }: { to: string; label: string }) {
  return (
    <nav className="fv-nav" aria-label="Back">
      <Link className="fv-back" to={to}>
        <Icons.back /> {label}
      </Link>
    </nav>
  );
}

function UnavailableState({ state, filename, fileId, backTo, backLabel }: {
  state: ViewState; filename?: string; fileId: string; backTo: string; backLabel: string;
}) {
  return (
    <div className="fv-wrap" data-viewer-state={state}>
      <BackLink to={backTo} label={backLabel} />
      <div className="fv-state-card" role="status">
        <span className="fv-state-mark" aria-hidden="true">!</span>
        <h1 className="fv-filename">{filename || 'File unavailable'}</h1>
        <p className="fv-state-msg">{stateMessage(state)}</p>
        {state === 'expired' && (
          <p className="fv-note">
            Re-upload the local copy with your agent: <code>orbit files rehydrate {fileId} &lt;local-path&gt;</code>
            {' '}— the same file link works again once it is back.
          </p>
        )}
        <div className="fv-state-meta">
          <CopyId id={fileId} kind="file" />
        </div>
        <Link className="files-btn primary fv-state-back" to={backTo}>{backLabel}</Link>
      </div>
    </div>
  );
}

export default function FileViewer() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const from = params.get('from') || '';
  const inboxId = from.startsWith('inbox:') ? from.slice('inbox:'.length) : '';
  const backTo = inboxId ? `/inbox?item=${encodeURIComponent(inboxId)}` : '/files';
  const backLabel = inboxId ? 'Back to Inbox' : 'Back to Files';

  const meta = useQuery({
    queryKey: ['file-view', id],
    queryFn: () => filesApi.file(id),
    retry: (count, err: any) => err?.status !== 404 && err?.status !== 410 && count < 1,
  });

  const file: FileRec | null = meta.data?.file || null;

  // When GET /files/:id 404s, distinguish deleted / expired / missing from the
  // content route's state. (A deleted file has a tombstone; a foreign id does not.)
  const [metaState, setMetaState] = React.useState<ViewState | null>(null);
  const metaError = meta.error as any;
  React.useEffect(() => {
    if (!metaError) { setMetaState(null); return; }
    const bodyState = metaError.body?.state;
    if (bodyState === 'deleted' || bodyState === 'expired') { setMetaState(bodyState); return; }
    if (metaError.status === 404) {
      let live = true;
      classifyContent(id).then((s) => { if (live) setMetaState(s === 'ok' ? 'missing' : s); });
      return () => { live = false; };
    }
    setMetaState('missing');
  }, [metaError, id]);

  const isText = file?.file_kind === 'markdown' || file?.file_kind === 'text';
  const preview = useQuery({
    queryKey: ['file-view', id, 'content'],
    enabled: Boolean(file),
    queryFn: async (): Promise<Preview> => {
      if (isText) return loadText(id);
      const state = await classifyContent(id);
      return { state: state === 'ok' ? 'ok' : state };
    },
  });

  if (meta.isLoading) {
    return <div className="fv-wrap"><BackLink to={backTo} label={backLabel} /><p className="fv-note">Loading…</p></div>;
  }

  if (meta.isError || !file) {
    if (metaState === null) {
      return <div className="fv-wrap"><BackLink to={backTo} label={backLabel} /><p className="fv-note">Opening…</p></div>;
    }
    return <UnavailableState state={metaState} fileId={id} backTo={backTo} backLabel={backLabel} />;
  }

  if (preview.isLoading) {
    return (
      <div className="fv-wrap">
        <BackLink to={backTo} label={backLabel} />
        <h1 className="fv-filename">{file.filename}</h1>
        <p className="fv-note">Loading preview…</p>
      </div>
    );
  }

  const p = preview.data;
  if (!p || p.state !== 'ok') {
    return (
      <UnavailableState
        state={p?.state && p.state !== 'ok' ? p.state : 'missing'}
        filename={file.filename}
        fileId={file.id}
        backTo={backTo}
        backLabel={backLabel}
      />
    );
  }

  const contentUrl = filesApi.contentUrl(file.id);
  const downloadUrl = filesApi.contentUrl(file.id, { download: true });
  const downloadLink = (
    <a className="files-btn primary fv-download" href={downloadUrl} download={file.filename}>
      <Icons.download /> Download
    </a>
  );

  let body: React.ReactNode;
  if (file.file_kind === 'markdown') {
    body = <article className="fv-doc fv-prose"><Markdown body={p.text || ''} /></article>;
  } else if (file.file_kind === 'text') {
    body = <pre className="fv-text">{p.text || ''}</pre>;
  } else if (file.file_kind === 'pdf') {
    body = (
      <div className="fv-pdf">
        <iframe className="fv-frame" src={contentUrl} title={`${file.filename} preview`} />
        <p className="fv-fallback">
          Can’t see the preview? <a href={downloadUrl} download={file.filename}>Download the PDF</a>.
        </p>
      </div>
    );
  } else if (file.file_kind === 'image') {
    body = (
      <div className="fv-image">
        <img className="fv-img" src={contentUrl} alt={file.filename} />
      </div>
    );
  } else {
    body = (
      <div className="fv-download-card">
        <span className="fv-download-glyph"><FileGlyph file={file} /></span>
        <p className="fv-download-name">{file.filename}</p>
        <p className="fv-note">{fmtBytes(file.size)} · {file.mime}</p>
        <p className="fv-note">This file type opens by download.</p>
        {downloadLink}
      </div>
    );
  }

  return (
    <div className="fv-wrap" data-viewer-state="ok" data-kind={file.file_kind}>
      <BackLink to={backTo} label={backLabel} />
      <header className="fv-head">
        <div className="fv-title-row">
          <span className="fv-glyph"><FileGlyph file={file} /></span>
          <div className="fv-title-main">
            <h1 className="fv-filename">{file.filename}</h1>
            <p className="fv-meta">
              <span>{fmtBytes(file.size)}</span>
              <span aria-hidden="true"> · </span>
              <span>{file.mime}</span>
              <span aria-hidden="true"> · </span>
              <span className="fv-readonly">Read-only</span>
            </p>
          </div>
        </div>
        <div className="fv-actions">
          {downloadLink}
          <CopyId id={file.id} kind="file" />
        </div>
      </header>
      <section className="fv-stage" aria-label={`${file.filename} preview`}>{body}</section>
    </div>
  );
}
