// Human-session Dispatch read signal (Sun Wukong R6 / S07).
//
// The Feed is dispatch-only; a Dispatch is "read" when a signed-in person opens its
// detail view. Opening that view records one raw behavioral observation
// (`behavior.dispatch_read`) — never a rating, never a preference label.
//
// Idempotent per browser session: the first open of a Dispatch in a session stores
// a token in sessionStorage and posts with an idempotency key derived from it. A
// reload, a second click, or a re-render in the same session sends nothing new (and
// the server dedupes the key anyway). A later session records a fresh read, which
// is the honest unit: "opened in a session", not "ever opened".
//
// Never throws: a read is an observation beside the page, not a precondition for it.
// If the request fails the session token is cleared so a later open can retry.

const KEY_PREFIX = 'orbit:dispatch-read:';

function token(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* fall through */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function recordDispatchRead(objectId?: string | null): void {
  if (!objectId) return;
  const key = KEY_PREFIX + objectId;
  let stored: string | null = null;
  try { stored = sessionStorage.getItem(key); } catch { /* storage unavailable */ }
  if (stored) return;
  const t = token();
  try { sessionStorage.setItem(key, t); } catch { /* storage unavailable: the key still dedupes this attempt */ }
  try {
    fetch(`/api/v1/objects/${encodeURIComponent(objectId)}/behavior`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      keepalive: true,
      body: JSON.stringify({
        signal: 'dispatch_read',
        source: 'orbit-feed',
        idempotencyKey: `dispatch-read:${objectId}:${t}`,
        metadata: { surface: 'feed' },
      }),
    }).then((r) => {
      if (r.ok) return;
      try { if (sessionStorage.getItem(key) === t) sessionStorage.removeItem(key); } catch { /* ignore */ }
    }).catch(() => {
      try { if (sessionStorage.getItem(key) === t) sessionStorage.removeItem(key); } catch { /* ignore */ }
    });
  } catch { /* fetch unavailable: a read observation must never break the page */ }
}
