// The origin a product-emitted link may name.
//
// Orbit's worker code is shared by production, staging, a workers.dev preview and
// any self-hosted install. A literal host in that path is a lie in every
// environment but one: the staging smoke (SMOKE.md §7) found a Work session
// started on staging writing `https://orbit.notesfromtheloop.com/inbox/` into its
// genesis, which then handed the person a production setup link from a staging
// session.
//
// So: the configured base for this deployment wins (the hosted editions set
// BETTER_AUTH_URL per environment), otherwise the origin of the request being
// served. Never a literal. When neither is available the caller emits no link at
// all rather than pointing at somebody else's environment.

/** The base URL this deployment should speak for, as a bare origin, or ''. */
export function requestOrigin(env: any, url?: URL | string | null): string {
  const configured = String(env?.BETTER_AUTH_URL || env?.ORBIT_BASE_URL || '').trim();
  const raw = configured || String(url || '').trim();
  if (!raw) return '';
  try {
    // .origin drops any path, trailing slash, port-less default and credentials,
    // so 'https://host/x/' and 'https://host' resolve to the same base.
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

/** `origin + path`, or the path alone when no origin can be derived. */
export function absoluteLink(origin: string, path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  const base = String(origin || '').replace(/\/+$/, '');
  return base ? `${base}${suffix}` : '';
}
