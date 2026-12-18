import React from 'react';
import './copy-id.css';

/* One copy affordance for every surface.
 *
 * The value copied is the object's canonical id (`obj_objects.id`, exposed by the
 * API as `id` / `object_id`), which `GET /api/v1/objects/{id}` and `orbit object
 * get` resolve directly. The id itself is never rendered: the control shows
 * "Copy ID" and confirms inline for a moment, so long UUIDs cannot flood a header.
 *
 * It is a real button: reachable by keyboard, activates on Enter/Space, carries a
 * meaningful aria-label, and the confirmation is announced through a polite live
 * region. No hover-only reveal; the control is present and focusable at rest.
 */

function shortId(id: string) {
  const value = String(id);
  if (value.length <= 20) return value;
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

function legacyCopy(value: string) {
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(area);
  if (!ok) throw new Error('copy_failed');
}

async function writeClipboard(value: string) {
  // Secure contexts get the async API. Everything else (http on a LAN address, an
  // older embedded webview) falls back to a hidden textarea + execCommand, which
  // is the only clipboard write available there. The async API can also *exist*
  // and refuse — no permission, no user activation, a locked-down webview — so a
  // rejection falls back the same way instead of reporting a dead end (D15).
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch { /* fall through to the legacy path */ }
  }
  legacyCopy(value);
}

/** Same clipboard policy as the Copy ID control, for callers that already have a
 *  confirmation of their own (the Files overflow menus). */
export function copyText(value: string): Promise<void> {
  return writeClipboard(String(value));
}

export function CopyId({ id, kind = 'object', className = '', label }: {
  /** The canonical object id. Falsy renders nothing (an unloaded row has no id to copy). */
  id?: string | null;
  /** What kind of thing this is, used in the accessible name ("Copy artifact ID"). */
  kind?: string;
  className?: string;
  /** Override the accessible name when the visible context already says it. */
  label?: string;
}) {
  const [copied, setCopied] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  if (!id) return null;
  const reset = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { setCopied(false); setFailed(false); }, 1600);
  };
  const copy = async () => {
    try {
      await writeClipboard(String(id));
      setFailed(false);
      setCopied(true);
    } catch {
      setCopied(false);
      setFailed(true);
    }
    reset();
  };

  const name = label || `Copy ${kind} ID`;
  return (
    <span className={`copyid-wrap${className ? ` ${className}` : ''}`}>
      <button
        type="button"
        className={`copyid${copied ? ' is-copied' : ''}${failed ? ' is-failed' : ''}`}
        aria-label={copied ? 'Copied' : `${name} (${shortId(String(id))})`}
        title={`${name} — ${shortId(String(id))}`}
        data-copy-id={String(id)}
        onClick={copy}
      >
        {copied ? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M5 15V6a1 1 0 0 1 1-1h9" /></svg>
        )}
        <span className="copyid-text">{copied ? 'Copied' : 'Copy ID'}</span>
      </button>
      <span className="copyid-live" role="status" aria-live="polite">
        {copied ? `${kind} ID copied` : failed ? 'Could not copy the ID' : ''}
      </span>
    </span>
  );
}
