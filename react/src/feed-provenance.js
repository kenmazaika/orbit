// Feed provenance (defect D6).
//
// The Feed is a *private* surface: "Reports and updates from your agents." It must only ever
// show dispatches belonging to the workspace the reader is signed in to. Two ways that rule
// used to be broken:
//
//   1. the React bundle baked the builder's publication content (notes + daily reports from
//      a build-time JSON bake of the publication's markdown) in at build time and merged it
//      into every user's Feed;
//   2. nothing labelled where a row came from, so foreign content looked like the reader's own.
//
// (1) is fixed by removing the bake — rows now come only from the workspace-scoped
// `/api/v1/dispatches` API. (2) is fixed here: every row carries a provenance, workspace rows
// are silent because the page header already states the source, and anything external is
// labelled loudly. An unknown provenance fails safe to the external label — never to silence.

export const WORKSPACE = 'workspace';
export const PUBLIC_EXAMPLE = 'public-example';

const SOURCES = {
  [WORKSPACE]: { badge: '', external: false, title: 'From your agent' },
  [PUBLIC_EXAMPLE]: { badge: 'Public example · external', external: true, title: 'Public example' },
};

/** Resolve a row's source. Unknown or missing provenance is treated as external (labelled). */
export function feedSource(row) {
  const declared = row && typeof row.provenance === 'string' ? row.provenance : '';
  if (Object.prototype.hasOwnProperty.call(SOURCES, declared)) return SOURCES[declared];
  return SOURCES[PUBLIC_EXAMPLE];
}

/** Badge text to render for a row ('' means: say nothing, the page header already scopes it). */
export function provenanceBadge(row) {
  return feedSource(row).badge;
}

export function isExternal(row) {
  return feedSource(row).external;
}

/**
 * A Work session is not a dispatch, even though both carry a slug and a title.
 * Dispatches carry a publication `status` (draft/published/archived); sessions
 * carry a work `state` plus session-only fields such as `attention` and
 * `lastActivity`. If a future API or client merge ever mixes the two, the Feed
 * must drop the session rather than list routine Work progress. Feed is for
 * intentionally published dispatches; Work is its own destination.
 */
export const WORK_SESSION_STATES = new Set([
  'preparing', 'awaiting_direction', 'working', 'exploring', 'awaiting_feedback',
  'awaiting_authorization', 'awaiting_manual', 'blocked', 'completed', 'cancelled',
]);

export function isWorkSessionRow(row) {
  if (!row || typeof row !== 'object') return false;
  const kind = String(row.kind || row.objectKind || row.object_kind || '').toLowerCase();
  if (kind === 'work' || kind === 'orbit.work' || kind === 'orbit.work_session') return true;
  if (!WORK_SESSION_STATES.has(String(row.state || ''))) return false;
  return row.attention !== undefined || row.lastActivity !== undefined
    || row.last_line !== undefined || row.lastLine !== undefined;
}

/**
 * Turn workspace dispatch rows from `/api/v1/dispatches` into Feed rows.
 * Everything here is this workspace's own content — the API is workspace-scoped — so every
 * row is stamped with the workspace provenance. A row that arrives flagged public/shared is
 * *not* silently merged: it is kept but labelled as an external example.
 */
export function feedRows(dispatches) {
  const list = Array.isArray(dispatches) ? dispatches : [];
  return list
    .filter((d) => d && !isWorkSessionRow(d) && d.slug && d.title)
    .map((d) => {
      const shared = d.public === true || d.shared === true || d.visibility === 'public';
      return {
        slug: String(d.slug),
        title: String(d.title),
        // Feedback target identity. The row is only rateable against the revision the
        // API rendered; a dispatch without one offers no reaction rather than guessing.
        id: d.id ? String(d.id) : null,
        revisionId: d.currentRevisionId || d.current_revision_id || null,
        contentHash: d.content_hash || null,
        description: d.summary || '',
        summary: d.summary || '',
        status: d.status,
        // A draft dispatch is private to this workspace; it is not waiting to be published.
        category: d.status === 'draft' ? 'Private' : ((Array.isArray(d.tags) && d.tags[0]) || 'Update'),
        pubDate: d.published_at || d.created_at || '',
        minutes: Number(d.minutes || 1),
        kind: 'dispatch',
        provenance: shared ? PUBLIC_EXAMPLE : WORKSPACE,
      };
    });
}

/** Newest first, stable on equal dates. */
export function sortFeed(rows) {
  const list = Array.isArray(rows) ? [...rows] : [];
  return list.sort((a, b) => {
    const at = +new Date(a.pubDate || 0);
    const bt = +new Date(b.pubDate || 0);
    if (bt !== at) return bt - at;
    return String(a.slug).localeCompare(String(b.slug));
  });
}

/**
 * A Daily Report dispatch opens the structured Daily Report surface, not the
 * generic Markdown note article. Other dispatches (Curiosity, Strategy, …) stay
 * notes. A dated legacy Daily report still routes to /report/:date, whose
 * legacy fallback renders the old Markdown article.
 */
export function isDailyReportDispatch(row) {
  const category = String((row && row.category) || '').trim().toLowerCase();
  const slug = String((row && row.slug) || '');
  return category === 'daily report' && /^\d{4}-\d{2}-\d{2}$/.test(slug);
}

export function noteHref(row) {
  const slug = String((row && row.slug) || '');
  return isDailyReportDispatch(row) ? `/report/${encodeURIComponent(slug)}` : `/notes/${encodeURIComponent(slug)}`;
}
