import React from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { filesApi, type FileRec } from '../api';
import { Markdown } from '../lib';
import { CopyId } from '../copy-id';
import { FileGlyph, Icons, fmtBytes, ExpiryChip } from '../files-common';
import {
  useContentRetrieval, retrievalUnavailableCopy, probeContent,
} from '../retrieval';
import '../viewer.css';

/* Read-only file viewer — `/files/:id/view` (ARCHITECTURE.md §3.3, §9.3, D8).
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
 * Graceful states:
 *   deleted     → metadata 404 / content 404 `{state:'deleted'}`
 *   expired     → content 410 `{error:'file_expired'}` (legacy unattested)
 *   missing     → 404 with no tombstone (unknown id, or another workspace's file)
 *   rehydrating → content 202 `{error:'rehydrating'}`: brief "Retrieving file…"
 *                 state, poll content-status until active, then render
 *   unavailable → 503 / failed restore / timeout: non-alarming message + Retry
 */

type TerminalState = 'deleted' | 'expired' | 'missing' | 'unavailable';

function stateMessage(state: TerminalState) {
  if (state === 'deleted') return 'This file was deleted.';
  if (state === 'expired') return 'This file has expired from Orbit. Ask your agent to upload it again.';
  if (state === 'unavailable') return retrievalUnavailableCopy();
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

function UnavailableState({ state, filename, fileId, backTo, backLabel, reason, onRetry }: {
  state: TerminalState; filename?: string; fileId: string; backTo: string; backLabel: string;
  reason?: string; onRetry?: () => void;
}) {
  const message = state === 'unavailable' ? retrievalUnavailableCopy(reason) : stateMessage(state);
  return (
    <div className="fv-wrap" data-viewer-state={state}>
      <BackLink to={backTo} label={backLabel} />
      <div className="fv-state-card" role="status">
        <span className="fv-state-mark" aria-hidden="true">{state === 'unavailable' ? '↻' : '!'}</span>
        <h1 className="fv-filename">{filename || (state === 'unavailable' ? 'File unavailable right now' : 'File unavailable')}</h1>
        <p className="fv-state-msg">{message}</p>
        {state === 'unavailable' && (
          <p className="fv-note">
            Nothing was lost — the file is still part of this workspace. Your agent can restore it, or you can retry now.
          </p>
        )}
        {state === 'expired' && (
          <p className="fv-note">
            Re-upload the local copy with your agent: <code>orbit files rehydrate {fileId} &lt;local-path&gt;</code>
            {' '}— the same file link works again once it is back.
          </p>
        )}
        <div className="fv-state-meta">
          <CopyId id={fileId} kind="file" />
        </div>
        <div className="fv-state-actions">
          {state === 'unavailable' && onRetry && (
            <button type="button" className="files-btn primary fv-retry" onClick={onRetry}>
              Retry
            </button>
          )}
          <Link className={`files-btn fv-state-back${state === 'unavailable' ? '' : ' primary'}`} to={backTo}>{backLabel}</Link>
        </div>
      </div>
    </div>
  );
}

/** Spinner card shown while a durably-stored file is being retrieved. */
function RetrievingState({ file, slow, backTo, backLabel }: {
  file: FileRec; slow: boolean; backTo: string; backLabel: string;
}) {
  return (
    <div className="fv-wrap" data-viewer-state="rehydrating" data-retrieving-phase={slow ? 'slow' : 'retrieving'}>
      <BackLink to={backTo} label={backLabel} />
      <h1 className="fv-filename">{file.filename}</h1>
      <div className="fv-retrieving" role="status" aria-live="polite">
        <p className="fv-retrieving-msg">
          <span className="retrievable-spin" aria-hidden="true" />
          <span>{slow ? 'Still retrieving — this can take a moment.' : 'Retrieving file…'}</span>
        </p>
        <p className="fv-retrieving-sub">
          This file is stored with your agent and is fetched automatically. You don’t need to re-upload it.
        </p>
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
  const isText = file?.file_kind === 'markdown' || file?.file_kind === 'text';

  // On-demand retrieval state for the bytes (C06). Runs once the file metadata
  // resolves; handles 202 → poll → active, and the unavailable/Retry path.
  const retrieval = useContentRetrieval(file?.id, { text: isText });

  // When GET /files/:id 404s, distinguish deleted / expired / missing from the
  // content route's state. (A deleted file has a tombstone; a foreign id does not.)
  const [metaState, setMetaState] = React.useState<TerminalState | null>(null);
  const metaError = meta.error as any;
  React.useEffect(() => {
    if (!metaError) { setMetaState(null); return; }
    const bodyState = metaError.body?.state;
    if (bodyState === 'deleted' || bodyState === 'expired') { setMetaState(bodyState); return; }
    if (metaError.status === 404) {
      let live = true;
      probeContent(id, false)
        .then((r) => {
          if (!live) return;
          if (r.kind === 'expired') setMetaState('expired');
          else if (r.kind === 'deleted') setMetaState('deleted');
          else setMetaState('missing');
        })
        .catch(() => { if (live) setMetaState('missing'); });
      return () => { live = false; };
    }
    setMetaState('missing');
  }, [metaError, id]);

  if (meta.isLoading) {
    return <div className="fv-wrap"><BackLink to={backTo} label={backLabel} /><p className="fv-note">Loading…</p></div>;
  }

  if (meta.isError || !file) {
    if (metaState === null) {
      return <div className="fv-wrap"><BackLink to={backTo} label={backLabel} /><p className="fv-note">Opening…</p></div>;
    }
    return <UnavailableState state={metaState} fileId={id} backTo={backTo} backLabel={backLabel} />;
  }

  if (retrieval.phase === 'loading') {
    return (
      <div className="fv-wrap">
        <BackLink to={backTo} label={backLabel} />
        <h1 className="fv-filename">{file.filename}</h1>
        <p className="fv-note">Loading preview…</p>
      </div>
    );
  }

  if (retrieval.phase === 'retrieving' || retrieval.phase === 'slow') {
    return (
      <RetrievingState
        file={file}
        slow={retrieval.phase === 'slow'}
        backTo={backTo}
        backLabel={backLabel}
      />
    );
  }

  if (retrieval.phase === 'unavailable') {
    return (
      <UnavailableState
        state="unavailable"
        filename={file.filename}
        reason={retrieval.reason}
        onRetry={retrieval.retry}
        fileId={file.id}
        backTo={backTo}
        backLabel={backLabel}
      />
    );
  }

  if (retrieval.phase === 'expired' || retrieval.phase === 'deleted' || retrieval.phase === 'missing') {
    return (
      <UnavailableState
        state={retrieval.phase}
        filename={file.filename}
        fileId={file.id}
        backTo={backTo}
        backLabel={backLabel}
      />
    );
  }

  // Ready: bytes are in the cache. Cache-bust the preview URL only when the
  // file came back through a retrieval (the token is absent for an active file).
  const bust = retrieval.token ? `?r=${retrieval.token}` : '';
  const contentUrl = filesApi.contentUrl(file.id);
  const retrieveUrl = contentUrl + bust;
  const downloadUrl = filesApi.contentUrl(file.id, { download: true });
  const downloadLink = (
    <a className="files-btn primary fv-download" href={downloadUrl} download={file.filename}>
      <Icons.download /> Download
    </a>
  );

  let body: React.ReactNode;
  if (file.file_kind === 'markdown') {
    body = <article className="fv-doc fv-prose"><Markdown body={retrieval.text || ''} /></article>;
  } else if (file.file_kind === 'text') {
    body = <pre className="fv-text">{retrieval.text || ''}</pre>;
  } else if (file.file_kind === 'pdf') {
    body = (
      <div className="fv-pdf">
        <iframe className="fv-frame" src={retrieveUrl} title={`${file.filename} preview`} />
        <p className="fv-fallback">
          Can’t see the preview? <a href={downloadUrl} download={file.filename}>Download the PDF</a>.
        </p>
      </div>
    );
  } else if (file.file_kind === 'image') {
    body = (
      <div className="fv-image">
        <img className="fv-img" src={retrieveUrl} alt={file.filename} />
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
            <ExpiryChip file={file} detail />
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
