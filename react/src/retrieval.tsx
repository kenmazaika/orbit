import React from 'react';
import { filesApi, type ContentStatus } from './api';
import './retrieval.css';

/* Transparent on-demand retrieval in the UI (C06, ARCHITECTURE §9.3/§9.4).
 *
 * Every byte-serving read goes through `GET /api/v1/files/:id/content`, which
 * answers 202 `{error:'rehydrating'}` when a durably-attested file has been
 * evicted from the cloud and the agent must restore it. This module owns the
 * one state machine the viewer, Downloads, image consumers and ZIP use:
 *
 *   200 → ready
 *   202 → "Retrieving file…", poll /files/:id/content-status (~1.5 s) until
 *         `active`, then re-request the bytes
 *   503 → clearly-unavailable state with Retry (never a silent 404)
 *   410 → legacy unattested expiry (unchanged)
 *   404 → deleted / missing (unchanged)
 *
 * After 20 s the loading copy softens ("Still retrieving — this can take a
 * moment"); when the agent has not been seen recently, or after 60 s, we stop
 * and offer Retry. No LLM, no approval — pure HTTP polling.
 */

export const POLL_MS = 1500;
export const SLOW_MS = 20_000;
export const MAX_WAIT_MS = 60_000;
export const OFFLINE_GRACE_MS = 12_000;
export const BRIDGE_STALE_MS = 10 * 60 * 1000;

/** Default pending-transfer rule — kept in step with C05B `pendingPolicyText` (30 d).
 *  Shown as the second bullet of the Files retention disclosure when the API has
 *  not supplied the configured sentence, and in AttachmentPicker before upload. */
export const DEFAULT_PENDING_POLICY =
  'Uploaded files that are not confirmed as saved by your agent are removed after 30 days, and Orbit warns you in Inbox before that happens.';

export type RetrievalPhase =
  | 'loading' | 'retrieving' | 'slow' | 'ok'
  | 'unavailable' | 'expired' | 'deleted' | 'missing';

export type RetrievalState = {
  phase: RetrievalPhase;
  text?: string;
  reason?: string;
  offline?: boolean;
  /** Changes when the bytes became available; used to cache-bust the preview URL. */
  token?: number;
};

export function isBridgeOffline(iso?: string | null): boolean {
  if (!iso) return true;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return true;
  return Date.now() - t > BRIDGE_STALE_MS;
}

function clamp(v: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, v)); }

function pause(ms: number, cancelled: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const step = 250;
    let waited = 0;
    const tick = () => {
      if (cancelled() || waited >= ms) { resolve(); return; }
      const d = Math.min(step, ms - waited);
      waited += d;
      setTimeout(tick, d);
    };
    tick();
  });
}

export type ProbeResult =
  | { kind: 'active'; text?: string }
  | { kind: 'rehydrating' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'expired' }
  | { kind: 'deleted' }
  | { kind: 'missing' };

async function errorBody(url: string): Promise<any> {
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    return await res.json().catch(() => null);
  } catch { return null; }
}

async function classifyResponse(url: string, res: Response): Promise<ProbeResult> {
  if (res.status === 202) return { kind: 'rehydrating' };
  if (res.status === 410) return { kind: 'expired' };
  if (res.status === 503) {
    const body = await errorBody(url);
    return { kind: 'unavailable', reason: body?.unavailable_reason || 'rehydration_unavailable' };
  }
  if (res.status === 404) {
    const body = await errorBody(url);
    return body?.state === 'deleted' ? { kind: 'deleted' } : { kind: 'missing' };
  }
  return { kind: 'unavailable', reason: `http_${res.status}` };
}

/**
 * One read of the content route: 200 (active), 202 (retrieving), 503
 * (unavailable), 410 (legacy expired) or 404 (deleted/missing).
 * Text files read the body; binary files probe with HEAD so a PDF/image is not
 * downloaded twice (HEAD 202 still enqueues the retrieval server-side).
 */
export async function probeContent(fileId: string, text: boolean): Promise<ProbeResult> {
  const url = filesApi.contentUrl(fileId);
  if (text) {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 200) return { kind: 'active', text: await res.text() };
    return classifyResponse(url, res);
  }
  const head = await fetch(url, { method: 'HEAD', credentials: 'same-origin' });
  if (head.status === 200) return { kind: 'active' };
  if (head.status === 202) return { kind: 'rehydrating' };
  return classifyResponse(url, head);
}

export type PollOutcome =
  | { outcome: 'active' }
  | { outcome: 'unavailable'; reason: string; offline?: boolean }
  | { outcome: 'expired' | 'deleted' | 'missing' };

/** Poll `/files/:id/content-status` until the bytes are back or we give up. */
async function pollStatus(
  fileId: string,
  started: number,
  cancelled: () => boolean,
  onSlow?: () => void,
  onEvicted?: () => Promise<void>,
): Promise<PollOutcome> {
  let slow = false;
  while (!cancelled()) {
    const elapsed = Date.now() - started;
    if (elapsed >= MAX_WAIT_MS) return { outcome: 'unavailable', reason: 'timeout' };
    let st: ContentStatus;
    try {
      st = await filesApi.status(fileId);
    } catch (e: any) {
      if (e?.status === 404) return { outcome: 'missing' };
      await pause(POLL_MS, cancelled);
      continue;
    }
    if (cancelled()) return { outcome: 'unavailable', reason: 'cancelled' };
    if (st.state === 'active' || st.content_available) return { outcome: 'active' };
    if (st.state === 'deleted') return { outcome: 'deleted' };
    if (st.state === 'expired') return { outcome: 'expired' };
    if (st.unavailable_reason) {
      return { outcome: 'unavailable', reason: st.unavailable_reason, offline: isBridgeOffline(st.bridge_last_seen_at) };
    }
    const offline = isBridgeOffline(st.bridge_last_seen_at);
    if (offline && elapsed >= OFFLINE_GRACE_MS) {
      return { outcome: 'unavailable', reason: 'agent_offline', offline: true };
    }
    if (!slow && elapsed >= SLOW_MS) { slow = true; onSlow?.(); }
    // A previous restore failed and its cooldown has elapsed: a fresh content
    // read re-enqueues the job (never a metadata-only spin).
    if (st.state === 'evicted' && (!st.job || st.job.state === 'failed')) {
      try { await onEvicted?.(); } catch { /* keep polling */ }
    }
    await pause(clamp(Number(st.retry_after_ms) || POLL_MS, 400, 4000), cancelled);
  }
  return { outcome: 'unavailable', reason: 'cancelled' };
}

/**
 * The viewer's retrieval state machine. `phase` drives the loading/slow/
 * unavailable UI; `text` carries markdown/plain-text bytes when the file is
 * ready; `token` changes when the bytes become available (cache-busting).
 */
export function useContentRetrieval(
  fileId: string | null | undefined,
  opts: { text?: boolean } = {},
) {
  const text = opts.text === true;
  const [state, setState] = React.useState<RetrievalState>({ phase: 'loading' });
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (!fileId) return;
    let cancelled = false;
    const isCancelled = () => cancelled;
    const started = Date.now();
    setState({ phase: 'loading' });

    (async () => {
      try {
        const first = await probeContent(fileId, text);
        if (cancelled) return;
        // Already cached: render as before (no cache-busting token needed).
        if (first.kind === 'active') { setState({ phase: 'ok', text: first.text }); return; }
        if (first.kind === 'expired' || first.kind === 'deleted' || first.kind === 'missing') {
          setState({ phase: first.kind }); return;
        }
        if (first.kind === 'unavailable') {
          setState({ phase: 'unavailable', reason: first.reason }); return;
        }
        // 202: the retrieval is queued/running — poll the status route.
        setState({ phase: 'retrieving' });
        const res = await pollStatus(
          fileId, started, isCancelled,
          () => { if (!cancelled) setState((s) => ({ ...s, phase: 'slow' })); },
          async () => { await probeContent(fileId, false); },
        );
        if (cancelled) return;
        if (res.outcome === 'active') {
          if (text) {
            const final = await probeContent(fileId, true);
            if (cancelled) return;
            if (final.kind === 'active') { setState({ phase: 'ok', text: final.text, token: Date.now() }); return; }
            if (final.kind === 'unavailable') { setState({ phase: 'unavailable', reason: final.reason }); return; }
            if (final.kind === 'expired' || final.kind === 'deleted' || final.kind === 'missing') {
              setState({ phase: final.kind }); return;
            }
            setState({ phase: 'unavailable', reason: 'rehydration_unavailable' });
            return;
          }
          setState({ phase: 'ok', token: Date.now() });
          return;
        }
        if (res.outcome === 'unavailable') {
          setState({ phase: 'unavailable', reason: res.reason, offline: res.offline });
          return;
        }
        setState({ phase: res.outcome });
      } catch {
        if (!cancelled) setState({ phase: 'unavailable', reason: 'network' });
      }
    })();

    return () => { cancelled = true; };
  }, [fileId, text, attempt]);

  const retry = React.useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, retry };
}

/* ─────────────────────────────────────────────────────────────── copy ── */

export function retrievalLoadingCopy(slow: boolean, offline?: boolean): string {
  if (offline) return 'Temporarily unavailable — your agent is offline. We’ll keep trying; tap Retry.';
  if (slow) return 'Still retrieving — this can take a moment.';
  return 'Retrieving file…';
}

const UNAVAILABLE_COPY: Record<string, string> = {
  agent_offline: 'Temporarily unavailable — your agent is offline. We’ll keep trying; tap Retry.',
  durable_copy_missing: 'Temporarily unavailable — your agent doesn’t have a saved copy right now. Tap Retry to try again.',
  durable_copy_unavailable: 'Temporarily unavailable — your agent doesn’t have a saved copy right now. Tap Retry to try again.',
  timeout: 'This is taking longer than expected — your agent hasn’t finished yet. Tap Retry to try again.',
  network: 'Couldn’t reach Orbit just now. Check your connection and tap Retry.',
  rehydration_unavailable: 'Temporarily unavailable — we couldn’t retrieve this file right now. Tap Retry.',
};

export function retrievalUnavailableCopy(reason?: string | null): string {
  if (reason && UNAVAILABLE_COPY[reason]) return UNAVAILABLE_COPY[reason];
  return 'Temporarily unavailable — we couldn’t retrieve this file right now. Tap Retry.';
}

/* ────────────────────────────────────────────── retrievable image ── */

/** Extract `/api/v1/files/:id/content` → file id (null for legacy image URLs). */
export function fileIdFromContentUrl(url?: string | null): string | null {
  if (!url) return null;
  const m = /\/api\/v1\/files\/([^/?#]+)\/content(?:\?|#|$)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}

function withBust(url: string, token: number): string {
  if (!token) return url;
  return url + (url.includes('?') ? '&' : '?') + `r=${token}`;
}

/**
 * An <img> whose bytes live in Orbit Files. Active images render exactly as
 * before; an evicted image shows "Retrieving…" while the agent restores it and
 * re-renders with a cache-busting query once active; failures offer a quiet
 * Retry. Legacy `/api/v1/images/…` URLs bypass retrieval entirely.
 */
export function RetrievableImage({
  src, alt, className, ...rest
}: React.ImgHTMLAttributes<HTMLImageElement> & { src: string }) {
  const fileId = fileIdFromContentUrl(src);
  const [phase, setPhase] = React.useState<'loading' | 'retrieving' | 'slow' | 'ok' | 'unavailable'>(fileId ? 'loading' : 'ok');
  const [bust, setBust] = React.useState(0);
  const [reason, setReason] = React.useState<string | undefined>(undefined);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (!fileId) { setPhase('ok'); return; }
    let cancelled = false;
    const isCancelled = () => cancelled;
    const started = Date.now();
    setPhase('loading'); setReason(undefined);
    (async () => {
      try {
        const first = await probeContent(fileId, false);
        if (cancelled) return;
        if (first.kind === 'active') { setPhase('ok'); return; }
        if (first.kind === 'unavailable' || first.kind === 'expired' || first.kind === 'deleted' || first.kind === 'missing') {
          setReason(first.kind === 'unavailable' ? first.reason : first.kind);
          setPhase('unavailable');
          return;
        }
        setPhase('retrieving');
        const res = await pollStatus(
          fileId, started, isCancelled,
          () => { if (!cancelled) setPhase('slow'); },
          async () => { await probeContent(fileId, false); },
        );
        if (cancelled) return;
        if (res.outcome === 'active') { setBust(Date.now()); setPhase('ok'); return; }
        setReason(res.outcome === 'unavailable' ? res.reason : res.outcome);
        setPhase('unavailable');
      } catch {
        if (!cancelled) { setReason('network'); setPhase('unavailable'); }
      }
    })();
    return () => { cancelled = true; };
  }, [fileId, attempt]);

  if (!fileId || phase === 'ok') {
    return <img src={fileId ? withBust(src, bust) : src} alt={alt || ''} className={className} {...rest} />;
  }
  const retry = (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); setAttempt((n) => n + 1); };
  if (phase === 'unavailable') {
    return (
      <button type="button" className={`retrievable-ph is-unavailable ${className || ''}`.trim()}
        data-retrieval-state="unavailable" title={retrievalUnavailableCopy(reason)} onClick={retry}>
        <span>Unavailable</span>
        <span className="retrievable-ph-retry">Retry</span>
      </button>
    );
  }
  return (
    <span className={`retrievable-ph ${className || ''}`.trim()} data-retrieval-state={phase} role="img" aria-label={`${alt || 'Image'} — retrieving`}>
      <span className="retrievable-spin" aria-hidden="true" />
      <span>{phase === 'slow' ? 'Still retrieving…' : 'Retrieving…'}</span>
    </span>
  );
}

/* ────────────────────────────────────────────────────────── downloads ── */

export type DownloadOutcome = { ok: true } | { ok: false; reason: string };

function triggerAnchorDownload(url: string, filename?: string) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  if (filename) a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  requestAnimationFrame(() => a.remove());
}

/**
 * Download a single file, waiting for retrieval first when it is evicted.
 * Returns `{ok:false, reason}` when the file cannot be retrieved right now so
 * the caller can show the same non-alarming message instead of a silent 404.
 */
export async function downloadWithRetrieval(fileId: string, filename?: string): Promise<DownloadOutcome> {
  const started = Date.now();
  let probe = await probeContent(fileId, false);
  if (probe.kind === 'expired' || probe.kind === 'deleted' || probe.kind === 'missing') {
    return { ok: false, reason: probe.kind };
  }
  if (probe.kind === 'unavailable') return { ok: false, reason: probe.reason };
  if (probe.kind === 'rehydrating') {
    const res = await pollStatus(fileId, started, () => false, undefined, async () => { await probeContent(fileId, false); });
    if (res.outcome !== 'active') return { ok: false, reason: 'reason' in res ? res.reason : res.outcome };
  }
  triggerAnchorDownload(filesApi.contentUrl(fileId, { download: true }), filename);
  return { ok: true };
}

/**
 * Folder ZIP: `/folders/:id/zip` answers 202 with the entries that need
 * retrieval while the server enqueues them; retry until the archive streams.
 */
export async function downloadZipWithRetrieval(folderId: string, filename?: string): Promise<DownloadOutcome> {
  const started = Date.now();
  while (Date.now() - started < MAX_WAIT_MS) {
    let res: Response;
    try {
      res = await fetch(filesApi.zipUrl(folderId), { credentials: 'same-origin' });
    } catch {
      return { ok: false, reason: 'network' };
    }
    if (res.status === 200) {
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      triggerAnchorDownload(url, filename);
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      return { ok: true };
    }
    let body: any = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (res.status === 202) {
      await pause(clamp(Number(body?.retry_after_ms) || POLL_MS, 400, 4000), () => false);
      continue;
    }
    if (res.status === 503) return { ok: false, reason: body?.unavailable_reason || 'rehydration_unavailable' };
    if (res.status === 410) return { ok: false, reason: 'expired' };
    if (res.status === 404) return { ok: false, reason: body?.state === 'deleted' ? 'deleted' : 'missing' };
    return { ok: false, reason: `http_${res.status}` };
  }
  return { ok: false, reason: 'timeout' };
}

/** Small reusable spinner + label for inline loading states. */
export function RetrievingSpinner({ label = 'Retrieving…' }: { label?: string }) {
  return (
    <span className="retrievable-inline" role="status" aria-live="polite">
      <span className="retrievable-spin" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
