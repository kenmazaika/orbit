// The origin this app is actually running on.
//
// One bundle is served from production, from staging, from a workers.dev preview and
// from any self-hosted install. A literal production host in client code therefore
// writes somebody else's environment into the product: the staging smoke
// (evidence/staging/SMOKE.md §7) found a Work session on staging whose genesis named
// the production origin, and the agent then handed the person a production setup link
// from that session.
//
// Links the app emits on the person's behalf are built from here instead.

export const APP_ORIGIN: string =
  typeof window !== 'undefined' && window.location && window.location.origin ? window.location.origin : '';

/** An absolute link on the origin that is serving this page. */
export function appUrl(path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${APP_ORIGIN}${suffix}`;
}
