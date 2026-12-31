// Product metrics for the beta readiness requirements (Sun Wukong R6).
//
// Definitions and formulas live in docs/product-metrics.md and are mirrored in
// docs/admin-api.md. Everything here is read-only SQL over existing tables and
// returns aggregate counts, rates and timestamps only: no emails, names, user
// ids, workspace ids, titles, bodies or payloads.
//
// This module never invents an approximation. A signal that does not exist is
// reported as `insufficient_history` with a null value; a window that starts
// before the source's earliest row is `partial_history`.

import { all, first, type Db } from './repo.ts';
import { emailClass } from './admin-classify.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;

const KIND = Object.freeze({
  artifact: 'orbit.artifact',
  inbox: 'orbit.inbox',
  decision: 'orbit.decision',
  dispatch: 'orbit.dispatch',
  dispatchFeedback: 'orbit.dispatch_feedback',
  work: 'orbit.work',
  file: 'orbit.file',
});

// Actors that are clearly agent principals: known token ids (passed in from
// obj_api_tokens), config-scoped bridge principals, or explicit system prefixes.
// `early-access` and friends are automation/system records, never a genuine
// agent deliverable.
const AGENT_ACTOR_IDS = new Set(['openclaw', 'inbox-sync']);
const AGENT_ACTOR_PREFIXES = ['key_', 'agent:', 'bridge:', 'runner:', 'tok_'];
const NON_AGENT_ACTORS = new Set([
  'early-access', 'system', 'maintenance', 'migration', 'import', 'admin', 'setup',
]);

export const PRODUCT_METRIC_LIMITATIONS: readonly string[] = [
  'dispatches_delivered counts published dispatches: there is no per-recipient delivery table, so published = delivered/available',
  'dispatch read is instrumented by one human-session signal (behavior.dispatch_read, posted when a signed-in person opens a published Dispatch detail in the Feed or the structured Daily Report at /report/<date>, once per browser session); reads before instrumented_since were never recorded and are never estimated, and before any read is recorded instrumented_since is null with status partial_history so a zero is never presented as a complete week',
  'activation time is the later of a workspace\'s first durable agent-use signal (the one-time onboarding.runner_first_auth obj_events row or earliest obj_agent_actions row) and its first genuine agent deliverable, falling back to the first deliverable when no durable first-use timestamp exists; obj_api_tokens.last_used_at and obj_runner_activity.last_used_at roll forward on every agent request and are never used for timing',
  'obj_early_access.status=invited is not a live invitation; outstanding/expired use live obj_invitations / obj_workspace_invitations rows (unused/unaccepted and expires_at compared with now)',
  'returned_7d and movements use a 30-day lookback of qualifying human activity; history older than 30 days is not examined',
  'native openclaw cron / hermes cron schedules are not visible to Orbit: recurring-workflow counts cover Orbit-managed obj_workflow_installations only',
  'engaged_beta_users_7d is distinct from engaged_users_28d (kept unchanged) and requires a connected agent, a genuine agent-generated deliverable and qualifying human activity on >=3 distinct UTC days in the rolling 7-day window',
  'inbox surfaced acted/read counts are distinct inbox items per window (an item acted twice counts once), attributed human > agent > other so total = human + agent + other',
  'owner accounts/workspaces, test/synthetic/clean-room classified accounts, synthetic or maintenance events, agent-only background activity and early-access/system-authored records are excluded from every product metric',
];

type Branch = 'external' | 'owner';
type AuthorKind = 'human' | 'agent' | 'other';

type Split = { external: number; owner: number };
type SurfaceSplit = { total: Split; human: Split; agent: Split; other: Split };
type SurfaceBranch = { total: number; human: number; agent: number; other: number };
type Annotated = {
  branch: Branch;
  kind: AuthorKind;
  userId: string | null;
  wsId: string;
  at: string;
  type?: string;
  objId?: string;
};

export function isAgentAuthor(actor: unknown, agentIds: Set<string>): boolean {
  if (actor == null) return false;
  const a = String(actor);
  if (!a) return false;
  const lower = a.toLowerCase();
  if (NON_AGENT_ACTORS.has(lower)) return false;
  if (agentIds.has(a)) return true;
  if (AGENT_ACTOR_IDS.has(lower)) return true;
  return AGENT_ACTOR_PREFIXES.some((p) => lower.startsWith(p));
}

const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ts: string) => String(ts || '').slice(0, 10);
const round2 = (n: number | null) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

function rate(count: number, denominator: number): number | null {
  if (!denominator) return null;
  return round2(count / denominator);
}

function emptySplit(): Split {
  return { external: 0, owner: 0 };
}

function emptySurfaceSplit(): SurfaceSplit {
  return { total: emptySplit(), human: emptySplit(), agent: emptySplit(), other: emptySplit() };
}

function addSplit(split: SurfaceSplit, branch: Branch, kind: AuthorKind) {
  split.total[branch]++;
  split[kind][branch]++;
}

function wsBranch(model: any, wsId: string | null | undefined): Branch | null {
  if (!wsId) return null;
  const ws = model.workspaces.get(String(wsId));
  if (!ws) return null;
  if (ws.cls === 'external') return 'external';
  if (ws.cls === 'owner') return 'owner';
  return null;
}

/**
 * Classify one author into a branch + kind. A human identity must belong to the
 * same branch as the workspace (external user in external workspace, owner in
 * owner workspace); test-class identities and mismatches count in neither.
 */
function annotate(
  model: any, agentIds: Set<string>, wsId: any, actor: any, at: any, extra: Partial<Annotated> = {},
): Annotated | null {
  if (!at) return null;
  const branch = wsBranch(model, wsId);
  if (!branch) return null;
  const ident = actor ? model.byUserId.get(String(actor)) : null;
  if (ident) {
    if (ident.cls === 'test') return null;
    const userBranch: Branch = ident.cls === 'owner' ? 'owner' : 'external';
    if (userBranch !== branch) return null;
    return { branch, kind: 'human', userId: ident.userId, wsId: String(wsId), at: String(at), ...extra };
  }
  if (isAgentAuthor(actor, agentIds)) {
    return { branch, kind: 'agent', userId: null, wsId: String(wsId), at: String(at), ...extra };
  }
  return { branch, kind: 'other', userId: null, wsId: String(wsId), at: String(at), ...extra };
}

function branchMembers(model: any, wsId: string, branch: Branch): string[] {
  const out: string[] = [];
  for (const uid of model.wsMembers.get(wsId) || []) {
    const ident = model.byUserId.get(String(uid));
    if (!ident || ident.cls === 'test') continue;
    const userBranch: Branch = ident.cls === 'owner' ? 'owner' : 'external';
    if (userBranch === branch && ident.userId) out.push(ident.userId);
  }
  return out;
}

function withStatus(
  ext: number | null, own: number | null, unit: string,
  sourceEarliest: string | null, windowStart: string,
  extra: Record<string, any> = {},
) {
  const out: Record<string, any> = { ...extra };
  if (sourceEarliest == null) {
    if (out.denominator && typeof out.denominator === 'object') {
      out.denominator = { ...out.denominator, value: null };
    }
    return { external: null, owner: null, unit, status: 'insufficient_history', ...out };
  }
  if (windowStart < sourceEarliest) {
    return { external: ext, owner: own, unit, status: 'partial_history', complete_since: sourceEarliest, ...out };
  }
  return { external: ext, owner: own, unit, status: 'ok', ...out };
}

function earliestOf(...values: (string | null | undefined)[]): string | null {
  const list = values.filter((v): v is string => Boolean(v)).sort();
  return list.length ? list[0] : null;
}

// A multi-source metric is only as complete as its NEWEST required source: if
// any component's history starts inside the window, the metric is partial.
function latestOf(...values: (string | null | undefined)[]): string | null {
  const list = values.filter((v): v is string => Boolean(v)).sort();
  return list.length ? list[list.length - 1] : null;
}

export type ProductMetricInput = {
  db: Db;
  model: any;
  earliest: Record<string, string | null>;
  creds: {
    byWs: Map<string, { any: boolean; used: boolean; runnerUsed: number; runnerNeverUsed: number; firstUsedAt?: string | null }>;
    anyRows: boolean;
    ids?: Set<string>;
  };
  activity: { records: { userId: string; wsId: string | null; at: string; branch: Branch }[]; syntheticExcluded: number };
  now: string;
  nowMs: number;
  since24h: string;
  since7d: string;
  since30d: string;
};

export type ProductMetricResult = {
  metrics: Record<string, any>;
  product_metrics: Record<string, any>;
};

export async function computeProductMetrics(input: ProductMetricInput): Promise<ProductMetricResult> {
  const { db, model, earliest, creds, activity, now, nowMs, since24h, since7d, since30d } = input;
  const agentIds = creds.ids || new Set<string>();
  const tables: Set<string> = model.ctx.tables;

  const objectsSource = earliest.objects ?? null;
  const revisionsSource = earliest.revisions ?? null;
  const inboxSource = earliest.inboxExecutions ?? null;
  const eventsSource = earliest.events ?? null;
  const credsSource = earliest.credentials ?? null;

  // Registered identities per branch ------------------------------------------
  const identityUsers: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  const identityCounts: Record<Branch, number> = { external: 0, owner: 0 };
  for (const i of model.identities) {
    if (i.cls === 'external') { identityCounts.external++; if (i.userId) identityUsers.external.add(i.userId); }
    else if (i.cls === 'owner') { identityCounts.owner++; if (i.userId) identityUsers.owner.add(i.userId); }
  }

  // Connected agent per user (used, non-revoked runner credential) ------------
  const connectedUsers: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const [wsId, slot] of creds.byWs) {
    if (!slot.used) continue;
    const branch = wsBranch(model, wsId);
    if (!branch) continue;
    for (const uid of branchMembers(model, wsId, branch)) connectedUsers[branch].add(uid);
  }

  // Genuine agent-generated deliverables --------------------------------------
  // A human-visible object authored by an agent principal: a published Dispatch,
  // an Inbox item, an Inbox decision, or an Artifact (creation or revision).
  const deliverableWsFirst: Record<Branch, Map<string, string>> = { external: new Map(), owner: new Map() };
  const recordDeliverable = (branch: Branch, wsId: string, at: string) => {
    if (!at) return;
    const map = deliverableWsFirst[branch];
    const prev = map.get(wsId);
    if (!prev || at < prev) map.set(wsId, at);
  };
  const scanDeliverableObject = (row: any, at: any) => {
    const branch = wsBranch(model, row.workspace_id);
    if (!branch) return;
    const ident = row.created_by ? model.byUserId.get(String(row.created_by)) : null;
    if (ident) return; // human-authored, not an agent deliverable
    if (!isAgentAuthor(row.created_by, agentIds)) return;
    recordDeliverable(branch, String(row.workspace_id), String(at || ''));
  };

  if (tables.has('obj_objects')) {
    const rows = await all(db,
      `SELECT workspace_id, kind, status, created_by, created_at, updated_at,
              COALESCE(json_extract(data_json, '$.published_at'), updated_at, created_at) AS published_at
         FROM obj_objects
        WHERE kind IN (?, ?, ?, ?) AND created_by IS NOT NULL`,
      KIND.dispatch, KIND.inbox, KIND.decision, KIND.artifact).catch(() => []);
    for (const r of rows) {
      if (r.kind === KIND.dispatch) {
        if (r.status !== 'published') continue;
        scanDeliverableObject(r, r.published_at);
      } else {
        scanDeliverableObject(r, r.created_at);
      }
    }
  }
  if (tables.has('obj_revisions')) {
    // The revision author is `r.actor`; alias it to `created_by` so the shared
    // authorship classifier reads the actor (C04-2: a revision-only deliverable
    // never matched when the row was read as `created_by`).
    const rows = await all(db,
      `SELECT o.workspace_id, r.actor AS created_by, r.created_at AS created_at
         FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id AND o.kind = ?
        WHERE r.actor IS NOT NULL`, KIND.artifact).catch(() => []);
    for (const r of rows) scanDeliverableObject(r, r.created_at);
  }

  const deliverableUsers: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const wsId of deliverableWsFirst[branch].keys()) {
      for (const uid of branchMembers(model, wsId, branch)) deliverableUsers[branch].add(uid);
    }
  }

  // First durable agent-use evidence per workspace (C04-1). Activation TIME must
  // never come from obj_api_tokens.last_used_at / obj_runner_activity.last_used_at:
  // those columns are rewritten on every authenticated agent request, so they
  // roll forward and would report every polling workspace as newly activated.
  // Durable one-time signals instead:
  //   * `onboarding.runner_first_auth` obj_events rows (written once per key by
  //     the hosted verifyKey path at the key's first successful use), and
  //   * the earliest obj_agent_actions row for the workspace (a one-time record
  //     of agent work).
  const firstAgentUseByWs = new Map<string, string>();
  const markFirstUse = (wsId: unknown, at: unknown) => {
    if (!wsId || !at) return;
    const ws = String(wsId);
    const value = String(at);
    const prev = firstAgentUseByWs.get(ws);
    if (!prev || value < prev) firstAgentUseByWs.set(ws, value);
  };
  let runnerAuthSource: string | null = null;
  if (tables.has('obj_events')) {
    const rows = await all(db,
      `SELECT workspace_id, MIN(created_at) AS m FROM obj_events
        WHERE type = 'onboarding.runner_first_auth' GROUP BY workspace_id`).catch(() => []);
    for (const r of rows) {
      if (!r.m) continue;
      markFirstUse(r.workspace_id, r.m);
      if (!runnerAuthSource || String(r.m) < runnerAuthSource) runnerAuthSource = String(r.m);
    }
  }
  if (tables.has('obj_agent_actions')) {
    const rows = await all(db,
      `SELECT workspace_id, MIN(COALESCE(completed_at, created_at)) AS m FROM obj_agent_actions
        GROUP BY workspace_id`).catch(() => []);
    for (const r of rows) markFirstUse(r.workspace_id, r.m);
  }
  const firstUseSource: string | null = earliestOf(runnerAuthSource, earliest.agentActions);

  // Activation: connected agent AND genuine agent deliverable in the same
  // external/owner workspace; activation_at = the later of the workspace's
  // first durable agent use and its first genuine agent deliverable, earliest
  // across the user's workspaces. When no durable first-use timestamp exists
  // (legacy history), the first genuine deliverable is the earliest durable
  // evidence the agent was live and is used as the timing fallback.
  const activationAt: Record<Branch, Map<string, string>> = { external: new Map(), owner: new Map() };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const uid of identityUsers[branch]) {
      for (const wsId of model.userWorkspaces.get(uid) || []) {
        if (wsBranch(model, wsId) !== branch) continue;
        const connected = Boolean(creds.byWs.get(wsId)?.used);
        const deliveredAt = deliverableWsFirst[branch].get(wsId) || null;
        if (!connected || !deliveredAt) continue;
        const durableUseAt = firstAgentUseByWs.get(wsId) || null;
        const at = durableUseAt && durableUseAt > deliveredAt ? durableUseAt : deliveredAt;
        const prev = activationAt[branch].get(uid);
        if (!prev || at < prev) activationAt[branch].set(uid, at);
      }
    }
  }
  const activeUsers: Record<Branch, Set<string>> = {
    external: new Set(activationAt.external.keys()),
    owner: new Set(activationAt.owner.keys()),
  };
  const newActivations: Record<Branch, number> = { external: 0, owner: 0 };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const at of activationAt[branch].values()) if (at >= since7d && at <= now) newActivations[branch]++;
  }

  // Activity: distinct days, 3-of-7, returned, last meaningful activity --------
  const days7: Record<Branch, Map<string, Set<string>>> = { external: new Map(), owner: new Map() };
  const activeIn24: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  const activeIn7: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  const activeIn30: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  const earliestActivity: Record<Branch, Map<string, string>> = { external: new Map(), owner: new Map() };
  const lastActivity: Record<Branch, Map<string, string>> = { external: new Map(), owner: new Map() };

  for (const r of activity.records) {
    const branch = r.branch;
    if (!branch) continue;
    const at = r.at;
    activeIn30[branch].add(r.userId);
    if (at >= since7d) activeIn7[branch].add(r.userId);
    if (at >= since24h) activeIn24[branch].add(r.userId);
    const prevFirst = earliestActivity[branch].get(r.userId);
    if (!prevFirst || at < prevFirst) earliestActivity[branch].set(r.userId, at);
    const prevLast = lastActivity[branch].get(r.userId);
    if (!prevLast || at > prevLast) lastActivity[branch].set(r.userId, at);
    if (at >= since7d) {
      if (!days7[branch].has(r.userId)) days7[branch].set(r.userId, new Set());
      days7[branch].get(r.userId)!.add(dayOf(at));
    }
  }
  const active3: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const [uid, days] of days7[branch]) if (days.size >= 3) active3[branch].add(uid);
  }
  const returned7: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const uid of activeIn7[branch]) {
      const first = earliestActivity[branch].get(uid);
      if (first && first < since7d) returned7[branch].add(uid);
    }
  }

  // Engaged beta: connected agent + genuine deliverable + >=3 active days / 7d --
  const engagedBeta: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const uid of active3[branch]) {
      if (activeUsers[branch].has(uid)) engagedBeta[branch].add(uid);
    }
  }

  // Invitations ---------------------------------------------------------------
  const inviteTables = ['obj_early_access', 'obj_invitations', 'obj_workspace_invitations'].filter((t) => tables.has(t));
  let inviteRows = 0;
  const outstandingEmails = new Set<string>();
  const acceptedEmails = new Set<string>();
  const expiredEmails = new Set<string>();
  const externalOnly = (email: any): string | null => {
    const key = String(email || '').trim().toLowerCase();
    if (!key) return null;
    return emailClass(model.ctx, key) === 'external' ? key : null;
  };
  if (tables.has('obj_invitations')) {
    const rows = await all(db, 'SELECT email, created_at, expires_at, used_at FROM obj_invitations').catch(() => []);
    for (const r of rows) {
      inviteRows++;
      const key = externalOnly(r.email);
      if (!key) continue;
      if (r.used_at) { acceptedEmails.add(key); continue; }
      if (r.expires_at && String(r.expires_at) > now) outstandingEmails.add(key);
      else if (r.expires_at && String(r.expires_at) <= now) expiredEmails.add(key);
    }
  }
  if (tables.has('obj_workspace_invitations')) {
    const rows = await all(db, 'SELECT email, created_at, expires_at, accepted_at FROM obj_workspace_invitations').catch(() => []);
    for (const r of rows) {
      inviteRows++;
      const key = externalOnly(r.email);
      if (!key) continue;
      if (r.accepted_at) { acceptedEmails.add(key); continue; }
      if (r.expires_at && String(r.expires_at) > now) outstandingEmails.add(key);
      else if (r.expires_at && String(r.expires_at) <= now) expiredEmails.add(key);
    }
  }
  let staleEarlyAccessInvitedEmails = 0;
  if (tables.has('obj_early_access')) {
    const rows = await all(db, 'SELECT email, status, accepted_at FROM obj_early_access').catch(() => []);
    const stale = new Set<string>();
    for (const r of rows) {
      inviteRows++;
      const key = externalOnly(r.email);
      if (!key) continue;
      if (r.accepted_at) acceptedEmails.add(key);
      if (String(r.status) === 'invited' && !r.accepted_at && !outstandingEmails.has(key)) stale.add(key);
    }
    staleEarlyAccessInvitedEmails = stale.size;
  }
  const invitationSourceReady = inviteTables.length > 0 && inviteRows > 0;
  const inviteMetric = (value: number, extra: Record<string, any> = {}) => ({
    external: invitationSourceReady ? value : null,
    owner: invitationSourceReady ? 0 : null,
    unit: 'invitations',
    status: invitationSourceReady ? 'ok' : 'insufficient_history',
    ...extra,
  });

  // Surface activity (trailing 24h / 7d, plus 30d lookback for movements) -----
  const loadObjects = async (kind: string, timeExpr: string, extraWhere = '') => {
    if (!tables.has('obj_objects')) return [];
    return all(db,
      `SELECT workspace_id, created_by AS actor, ${timeExpr} AS at,
              json_extract(data_json, '$.type') AS type
         FROM obj_objects
        WHERE kind = ? AND ${timeExpr} >= ? AND ${timeExpr} < ? ${extraWhere}
          AND created_by IS NOT NULL`,
      kind, since30d, now).catch(() => []);
  };

  const dispatchRows = await loadObjects(KIND.dispatch,
    "COALESCE(json_extract(data_json, '$.published_at'), updated_at, created_at)", "AND status = 'published'");
  const feedbackRows = await loadObjects(KIND.dispatchFeedback, 'created_at');
  const inboxDeliveredRows = await loadObjects(KIND.inbox, 'created_at');
  const artifactCreatedRows = await loadObjects(KIND.artifact, 'created_at');
  const fileCreatedRows = await loadObjects(KIND.file, 'created_at');
  const workCreatedRows = await loadObjects(KIND.work, 'created_at');
  const workCompletedRows = await loadObjects(KIND.work,
    "COALESCE(json_extract(data_json, '$.completed_at'), updated_at)", "AND json_extract(data_json, '$.state') = 'completed'");

  const revisionRows = tables.has('obj_revisions')
    ? await all(db,
      `SELECT o.workspace_id, r.actor, r.created_at AS at
         FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id AND o.kind = ?
        WHERE r.created_at >= ? AND r.created_at < ? AND r.actor IS NOT NULL`,
      KIND.artifact, since30d, now).catch(() => [])
    : [];

  const inboxExecRows = tables.has('obj_inbox_executions')
    ? await all(db,
      `SELECT workspace_id, object_id, outcome, status, actor_kind, actor, updated_at AS at
         FROM obj_inbox_executions
        WHERE updated_at >= ? AND updated_at < ?`, since30d, now).catch(() => [])
    : [];

  // Dispatch reads (S07): one `behavior.dispatch_read` observation per signed-in
  // human session that opened a published Dispatch detail in the Feed. The write
  // route refuses non-user principals; attribution below still separates any row
  // by actor so an unexpected actor can never be counted as a human reader.
  const dispatchReadRows = tables.has('obj_events')
    ? await all(db,
      `SELECT workspace_id, object_id, actor, created_at AS at
         FROM obj_events
        WHERE type = 'behavior.dispatch_read' AND created_at >= ? AND created_at < ?
          AND actor IS NOT NULL`, since30d, now).catch(() => [])
    : [];
  const readFirstRow: any = eventsSource
    ? await first(db, "SELECT MIN(created_at) AS first_at FROM obj_events WHERE type = 'behavior.dispatch_read'").catch(() => null)
    : null;
  const readInstrumentedSince: string | null = readFirstRow?.first_at ? String(readFirstRow.first_at) : null;

  const annotateAll = (rows: any[], extra: (r: any) => Partial<Annotated> = () => ({})) => {
    const out: Annotated[] = [];
    for (const r of rows) {
      const a = annotate(model, agentIds, r.workspace_id, r.actor, r.at, { ...extra(r), objId: r.object_id ? String(r.object_id) : undefined });
      if (a) out.push(a);
    }
    return out;
  };

  const dispatchItems = annotateAll(dispatchRows);
  const dispatchReadItems = annotateAll(dispatchReadRows);
  const feedbackItems = annotateAll(feedbackRows, (r) => ({ type: String(r.type || 'unknown') }));
  const inboxDeliveredItems = annotateAll(inboxDeliveredRows);
  const artifactCreatedItems = annotateAll(artifactCreatedRows);
  const fileCreatedItems = annotateAll(fileCreatedRows);
  const workCreatedItems = annotateAll(workCreatedRows);
  const workCompletedItems = annotateAll(workCompletedRows);
  const revisionItems = annotateAll(revisionRows);
  // Inbox executions: actor_kind is authoritative for human vs agent.
  const inboxItemsFromExec = (outcomes: string[] | null, statuses: string[] | null) => {
    const out: Annotated[] = [];
    for (const r of inboxExecRows) {
      if (outcomes && !outcomes.includes(String(r.outcome))) continue;
      if (statuses && !statuses.includes(String(r.status))) continue;
      const branch = wsBranch(model, r.workspace_id);
      if (!branch) continue;
      const actorKind = String(r.actor_kind || '');
      let kind: AuthorKind;
      let userId: string | null = null;
      if (actorKind === 'human') {
        const ident = r.actor ? model.byUserId.get(String(r.actor)) : null;
        if (!ident || ident.cls === 'test') continue;
        const userBranch: Branch = ident.cls === 'owner' ? 'owner' : 'external';
        if (userBranch !== branch) continue;
        kind = 'human';
        userId = ident.userId;
      } else if (actorKind === 'agent') {
        kind = 'agent';
      } else {
        kind = 'other';
      }
      out.push({
        branch, kind, userId, wsId: String(r.workspace_id), at: String(r.at),
        objId: r.object_id ? String(r.object_id) : undefined,
      });
    }
    return out;
  };
  // C04-6: inbox.executions are rows, not items. Count each Inbox item once
  // per window (same unit as the pre-existing inbox_items_acted_30d /
  // inbox_items_read_30d), attributing an item to human if any qualifying
  // human execution exists in the window, else agent, else other — so
  // total = human + agent + other stays consistent.
  const dedupeItems = (items: Annotated[]): Annotated[] => {
    const rank: Record<AuthorKind, number> = { human: 0, agent: 1, other: 2 };
    const byKey = new Map<string, Annotated>();
    const noId: Annotated[] = [];
    for (const it of items) {
      if (!it.objId) { noId.push(it); continue; }
      const key = `${it.wsId}\u0000${it.objId}`;
      const prev = byKey.get(key);
      if (!prev || rank[it.kind] < rank[prev.kind]) byKey.set(key, it);
    }
    return [...byKey.values(), ...noId];
  };
  const inboxActedItems = dedupeItems(inboxItemsFromExec(['work', 'execute'], ['queued', 'running', 'succeeded']));
  const inboxReadItems = dedupeItems(inboxItemsFromExec(['read'], ['succeeded']));
  const inboxAnyHumanItems = dedupeItems(inboxItemsFromExec(null, ['queued', 'running', 'succeeded']));

  const splitAt = (items: Annotated[], from: string): { external: SurfaceBranch; owner: SurfaceBranch } => {
    const s = emptySurfaceSplit();
    for (const it of items) if (it.at >= from && it.at < now) addSplit(s, it.branch, it.kind);
    const out = (b: Branch): SurfaceBranch => ({
      total: s.total[b], human: s.human[b], agent: s.agent[b], other: s.other[b],
    });
    return { external: out('external'), owner: out('owner') };
  };
  const humanUsersAt = (items: Annotated[], from: string, branch: Branch = 'external'): Set<string> => {
    const set = new Set<string>();
    for (const it of items) if (it.kind === 'human' && it.branch === branch && it.userId && it.at >= from && it.at < now) set.add(it.userId);
    return set;
  };
  const agentRecipientsAt = (items: Annotated[], from: string, branch: Branch = 'external'): Set<string> => {
    const wsSet = new Set<string>();
    for (const it of items) if (it.kind === 'agent' && it.branch === branch && it.at >= from && it.at < now) wsSet.add(it.wsId);
    const users = new Set<string>();
    for (const wsId of wsSet) for (const uid of branchMembers(model, wsId, branch)) users.add(uid);
    return users;
  };
  const windowPair = (items: Annotated[]) => ({
    '24h': splitAt(items, since24h),
    '7d': splitAt(items, since7d),
  });
  const usersPair = (items: Annotated[]) => ({
    human_users_7d: humanUsersAt(items, since7d).size,
    agent_recipient_users_7d: agentRecipientsAt(items, since7d).size,
  });

  // Dispatch feedback by reaction type (separate explicit signal) -------------
  const feedbackByType = (from: string) => {
    const counts: Record<string, number> = { useful: 0, already_knew: 0, not_relevant: 0, acted_on: 0, other: 0 };
    let total = 0;
    const users = new Set<string>();
    for (const it of feedbackItems) {
      if (it.branch !== 'external' || it.at < from || it.at >= now) continue;
      const t = String(it.type || 'unknown');
      const bucket = t in counts && t !== 'other' ? t : 'other';
      counts[bucket]++;
      total++;
      if (it.kind === 'human' && it.userId) users.add(it.userId);
    }
    return { ...counts, total, external_users: users.size };
  };

  // Dispatch reads: distinct (human reader, Dispatch) pairs and distinct readers.
  const readPairsAt = (from: string, branch: Branch = 'external'): Set<string> => {
    const set = new Set<string>();
    for (const it of dispatchReadItems) {
      if (it.kind !== 'human' || it.branch !== branch) continue;
      if (!it.userId || !it.objId || it.at < from || it.at >= now) continue;
      set.add(`${it.userId}\u0000${it.objId}`);
    }
    return set;
  };
  const readPairs7d = readPairsAt(since7d);
  const readPairs7dOwner = readPairsAt(since7d, 'owner');
  // C04-5: a zero-read week is not a complete week of zero reads. When no
  // behavior.dispatch_read row exists yet, the instrumentation start is unknown,
  // so the read metric is partial_history rather than a confident ok/0.
  const readStatus = !eventsSource
    ? 'insufficient_history'
    : readInstrumentedSince == null
      ? 'partial_history'
      : since7d < readInstrumentedSince ? 'partial_history' : 'ok';

  const dispatchesSurface = {
    delivered: {
      ...windowPair(dispatchItems),
      users_7d: usersPair(dispatchItems),
      definition: 'published orbit.dispatch objects in external/owner workspaces; author = created_by (human identity vs agent principal)',
    },
    read: {
      ...windowPair(dispatchReadItems),
      users_7d: usersPair(dispatchReadItems),
      dispatches_read_7d: readPairs7d.size,
      readers_7d: humanUsersAt(dispatchReadItems, since7d).size,
      instrumented_since: readInstrumentedSince,
      status: readStatus,
      definition: 'behavior.dispatch_read observations posted by a signed-in human session when a published Dispatch detail is opened in the Feed including the structured Daily Report route (/report/<date>), one per session and Dispatch via idempotency key; dispatches_read_7d = distinct (human reader, Dispatch) pairs in the trailing 7d; readers_7d = distinct external human readers in the trailing 7d; status is partial_history while the window starts before instrumented_since or when no read has been recorded yet',
      note: 'The write route refuses agent/bridge principals, so no automated activity can be recorded as a read. Reads before instrumented_since were never recorded and are never estimated; a repeat session opening the same Dispatch posts a new observation, which the 7d pair count collapses. Before any read is recorded instrumented_since is null and status is partial_history, never ok/0.',
    },
    feedback: {
      '24h': feedbackByType(since24h),
      '7d': feedbackByType(since7d),
      definition: 'orbit.dispatch_feedback objects by data_json.type (useful / already_knew / not_relevant / acted_on) in external workspaces',
    },
  };

  const inboxSurface = {
    delivered: {
      ...windowPair(inboxDeliveredItems),
      users_7d: usersPair(inboxDeliveredItems),
      definition: 'orbit.inbox objects created in the window, split by created_by (human identity vs agent principal vs other)',
    },
    acted: {
      ...windowPair(inboxActedItems),
      users_7d: usersPair(inboxActedItems),
      definition: 'distinct orbit.inbox items with an obj_inbox_executions row outcome IN (work, execute) and status IN (queued, running, succeeded) in the window (one item counted once; attributed human if any qualifying human execution, else agent, else other)',
    },
    read: {
      ...windowPair(inboxReadItems),
      users_7d: usersPair(inboxReadItems),
      definition: 'distinct orbit.inbox items with an obj_inbox_executions row outcome=read and status=succeeded in the window (one item counted once; attributed human if any qualifying human execution, else agent, else other)',
    },
  };
  const artifactsSurface = {
    created: {
      ...windowPair(artifactCreatedItems),
      users_7d: usersPair(artifactCreatedItems),
      definition: 'orbit.artifact objects created in the window, split by created_by (human identity vs agent principal vs other)',
    },
    revised: {
      ...windowPair(revisionItems),
      users_7d: usersPair(revisionItems),
      definition: 'obj_revisions rows on orbit.artifact objects in the window, split by actor (human identity vs agent principal vs other)',
    },
  };
  const workSurface = {
    initiated: {
      ...windowPair(workCreatedItems),
      users_7d: usersPair(workCreatedItems),
      definition: 'orbit.work objects created in the window, split by created_by (human identity vs agent principal vs other)',
    },
    completed: {
      ...windowPair(workCompletedItems),
      users_7d: usersPair(workCompletedItems),
      definition: 'orbit.work objects with data_json.state=completed and COALESCE(data_json.completed_at, updated_at) in the window, split by who initiated them',
    },
  };

  // Adoption depth (trailing 7d, external) ------------------------------------
  const surfaceSets = new Map<string, Set<string>>();
  const addSurface = (uid: string | null, surface: string) => {
    if (!uid) return;
    if (!surfaceSets.has(uid)) surfaceSets.set(uid, new Set());
    surfaceSets.get(uid)!.add(surface);
  };
  for (const it of inboxAnyHumanItems) if (it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'inbox');
  for (const it of inboxActedItems) if (it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'work');
  for (const it of workCreatedItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'work');
  for (const it of artifactCreatedItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'artifacts');
  for (const it of revisionItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'artifacts');
  for (const it of fileCreatedItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'files');
  for (const it of dispatchItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'dispatches');
  for (const it of dispatchReadItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'dispatches');
  for (const it of feedbackItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d) addSurface(it.userId, 'dispatches');

  const multiSurfaceUsers = new Set<string>();
  for (const [uid, set] of surfaceSets) if (set.size >= 2) multiSurfaceUsers.add(uid);

  const initiatedWorkUsers = new Set<string>();
  for (const it of workCreatedItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d && it.userId) initiatedWorkUsers.add(it.userId);
  for (const it of inboxActedItems) if (it.kind === 'human' && it.branch === 'external' && it.at >= since7d && it.userId) initiatedWorkUsers.add(it.userId);

  // Full loop (same external workspace, all within trailing 7d): a human Inbox
  // act (work/execute queued/running/succeeded), a completed Work session, and a
  // genuine agent-generated deliverable.
  const fullLoopWs = new Set<string>();
  const inboxActWs = new Set(inboxActedItems.filter((it) => it.kind === 'human' && it.branch === 'external' && it.at >= since7d).map((it) => it.wsId));
  const workDoneWs = new Set(workCompletedItems.filter((it) => it.branch === 'external' && it.at >= since7d).map((it) => it.wsId));
  const agentDelivWs = new Set<string>();
  for (const list of [dispatchItems, inboxDeliveredItems, artifactCreatedItems, revisionItems]) {
    for (const it of list) if (it.kind === 'agent' && it.branch === 'external' && it.at >= since7d) agentDelivWs.add(it.wsId);
  }
  for (const wsId of inboxActWs) if (workDoneWs.has(wsId) && agentDelivWs.has(wsId)) fullLoopWs.add(wsId);
  const fullLoopUsers = new Set<string>();
  for (const wsId of fullLoopWs) for (const uid of branchMembers(model, wsId, 'external')) fullLoopUsers.add(uid);

  // Recurring workflows (Orbit-managed installations only) --------------------
  let recurringStatus = 'insufficient_history';
  let usersWithRecurring = { external: 0 as number | null, owner: 0 as number | null };
  let workspacesWithRecurring = 0;
  let workspacesWithMultipleWorkflows = 0;
  if (tables.has('obj_workflow_installations')) {
    const rows = await all(db, 'SELECT workspace_id, workflow_definition_id, status FROM obj_workflow_installations').catch(() => []);
    const active = rows.filter((r: any) => String(r.status || '') !== 'removed');
    const byWs = new Map<string, Set<string>>();
    for (const r of active) {
      const wsId = String(r.workspace_id || '');
      if (!wsId) continue;
      if (!byWs.has(wsId)) byWs.set(wsId, new Set());
      byWs.get(wsId)!.add(String(r.workflow_definition_id || 'unknown'));
    }
    const extUsers = new Set<string>();
    for (const [wsId, defs] of byWs) {
      const branch = wsBranch(model, wsId);
      if (!branch) continue;
      if (branch === 'external') {
        workspacesWithRecurring++;
        if (defs.size >= 2) workspacesWithMultipleWorkflows++;
        for (const uid of branchMembers(model, wsId, 'external')) extUsers.add(uid);
      }
    }
    recurringStatus = rows.length > 0 ? 'ok' : 'insufficient_history';
    usersWithRecurring = { external: rows.length > 0 ? extUsers.size : null, owner: rows.length > 0 ? 0 : null };
  }

  // Last meaningful activity buckets (registered external users) --------------
  const buckets = { active_24h: 0, active_2_to_7d: 0, active_8_to_30d: 0, inactive_over_30d_or_none: 0 };
  for (const ident of model.identities) {
    if (ident.cls !== 'external') continue;
    const last = ident.userId ? lastActivity.external.get(ident.userId) : undefined;
    if (!last) buckets.inactive_over_30d_or_none++;
    else if (last >= since24h) buckets.active_24h++;
    else if (last >= since7d) buckets.active_2_to_7d++;
    else buckets.active_8_to_30d++;
  }
  const activatedQuiet7d = { external: 0, owner: 0 };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const uid of activeUsers[branch]) {
      const last = lastActivity[branch].get(uid);
      if (!last || last < since7d) activatedQuiet7d[branch]++;
    }
  }

  // Movements -----------------------------------------------------------------
  const firstWorkCompletionByWs = new Map<string, string>();
  if (tables.has('obj_objects')) {
    const rows = await all(db,
      `SELECT workspace_id, MIN(COALESCE(json_extract(data_json, '$.completed_at'), updated_at)) AS m
         FROM obj_objects
        WHERE kind = ? AND json_extract(data_json, '$.state') = 'completed'
        GROUP BY workspace_id`, KIND.work).catch(() => []);
    for (const r of rows) if (r.workspace_id && r.m) firstWorkCompletionByWs.set(String(r.workspace_id), String(r.m));
  }
  const userFirstCompletion = new Map<string, string>();
  for (const [wsId, at] of firstWorkCompletionByWs) {
    if (wsBranch(model, wsId) !== 'external') continue;
    for (const uid of branchMembers(model, wsId, 'external')) {
      const prev = userFirstCompletion.get(uid);
      if (!prev || at < prev) userFirstCompletion.set(uid, at);
    }
  }

  // Surfaces used by each external user over the 30d lookback, for new-surface.
  const surfaceHistory: { at: string; branch: Branch; kind: AuthorKind; userId: string | null; wsId: string; surface: string }[] = [];
  const pushHist = (items: Annotated[], surface: string, onlyHuman = true) => {
    for (const it of items) {
      if (onlyHuman && it.kind !== 'human') continue;
      surfaceHistory.push({ at: it.at, branch: it.branch, kind: it.kind, userId: it.userId, wsId: it.wsId, surface });
    }
  };
  pushHist(dispatchItems, 'dispatches');
  pushHist(dispatchReadItems, 'dispatches');
  pushHist(feedbackItems, 'dispatches');
  pushHist(inboxAnyHumanItems, 'inbox');
  pushHist(inboxActedItems, 'work');
  pushHist(workCreatedItems, 'work');
  pushHist(artifactCreatedItems, 'artifacts');
  pushHist(revisionItems, 'artifacts');
  pushHist(fileCreatedItems, 'files');

  const movementsFor = (windowMs: number) => {
    const from = iso(nowMs - windowMs);
    const newlyActivated = { external: 0, owner: 0 };
    for (const branch of ['external', 'owner'] as Branch[]) {
      for (const at of activationAt[branch].values()) if (at >= from && at <= now) newlyActivated[branch]++;
    }
    let returned = 0;
    for (const uid of activeIn30.external) {
      const last = lastActivity.external.get(uid);
      if (!last || last < from) continue;
      const first = earliestActivity.external.get(uid);
      if (first && first < from) returned++;
    }
    let firstWorkCompleted = 0;
    for (const at of userFirstCompletion.values()) if (at >= from && at <= now) firstWorkCompleted++;
    // new-surface: a surface used in the window with no use by that user in the
    // 30-day lookback before the window.
    const newSurfaceUsers = new Set<string>();
    const priorSurfaces = new Map<string, Set<string>>();
    const windowSurfaces = new Map<string, Set<string>>();
    for (const h of surfaceHistory) {
      if (h.branch !== 'external' || !h.userId) continue;
      if (h.at >= from && h.at < now) {
        if (!windowSurfaces.has(h.userId)) windowSurfaces.set(h.userId, new Set());
        windowSurfaces.get(h.userId)!.add(h.surface);
      } else if (h.at >= since30d && h.at < from) {
        if (!priorSurfaces.has(h.userId)) priorSurfaces.set(h.userId, new Set());
        priorSurfaces.get(h.userId)!.add(h.surface);
      }
    }
    for (const [uid, surfaces] of windowSurfaces) {
      const prior = priorSurfaces.get(uid) || new Set<string>();
      for (const s of surfaces) if (!prior.has(s)) { newSurfaceUsers.add(uid); break; }
    }
    let quietAfterActivation = 0;
    for (const uid of activeUsers.external) {
      const last = lastActivity.external.get(uid);
      if (!last || last < from) quietAfterActivation++;
    }
    const status = !eventsSource ? 'insufficient_history'
      : since30d < eventsSource ? 'partial_history' : 'ok';
    return {
      window: windowMs === DAY ? '24h' : '7d',
      newly_activated: newlyActivated.external,
      returned,
      first_work_completed: firstWorkCompleted,
      new_surface: newSurfaceUsers.size,
      quiet_after_activation: quietAfterActivation,
      status,
    };
  };

  // ---------------------------------------------------------------------------
  // KPI metric entries (additive to /admin/kpis metrics)
  // ---------------------------------------------------------------------------
  // Multi-source status uses the NEWEST required source (C04-4): a metric is
  // only as complete as its least-complete dependency.
  const deliverableSource = latestOf(objectsSource, revisionsSource);
  const activationSource = latestOf(credsSource, deliverableSource, firstUseSource);
  const engagedSource = latestOf(credsSource, deliverableSource, eventsSource);
  const connectedExt = connectedUsers.external.size;
  const connectedOwn = connectedUsers.owner.size;
  const deliverableExt = deliverableUsers.external.size;
  const deliverableOwn = deliverableUsers.owner.size;

  const readKpiExtra = {
    readers: {
      external: humanUsersAt(dispatchReadItems, since7d).size,
      owner: humanUsersAt(dispatchReadItems, since7d, 'owner').size,
    },
    read_events_7d: splitAt(dispatchReadItems, since7d),
    instrumented_since: readInstrumentedSince,
    definition: 'distinct (human reader, published Dispatch) pairs opened in the Feed or Daily Report route in the trailing 7d; one behavior.dispatch_read observation per browser session and Dispatch; agent principals are refused by the write route and never counted as readers; partial_history while the window predates instrumented_since or when no read has been recorded yet',
  };
  const readKpi = !eventsSource
    ? withStatus(null, null, 'dispatches', null, since7d, readKpiExtra)
    : readInstrumentedSince == null
      ? { external: readPairs7d.size, owner: readPairs7dOwner.size, unit: 'dispatches', status: 'partial_history', ...readKpiExtra }
      : withStatus(readPairs7d.size, readPairs7dOwner.size, 'dispatches', readInstrumentedSince, since7d, readKpiExtra);

  const metrics: Record<string, any> = {
    users_with_connected_agent: withStatus(connectedExt, connectedOwn, 'users', credsSource, since30d, {
      denominator: { name: 'registered_users', value: identityCounts.external },
      same_as: 'agent_connected_users',
      definition: 'external users who are members of a workspace with an unrevoked, used agent credential (obj_api_tokens.last_used_at IS NOT NULL or obj_runner_activity row)',
    }),
    users_with_genuine_agent_deliverable: withStatus(deliverableExt, deliverableOwn, 'users', deliverableSource, since30d, {
      denominator: { name: 'registered_users', value: identityCounts.external },
      definition: 'external users who are members of a workspace that received a published Dispatch, Inbox item, decision, or Artifact creation/revision authored by an agent principal (never early-access/system)',
    }),
    activated_users: withStatus(activeUsers.external.size, activeUsers.owner.size, 'users', activationSource, since30d, {
      denominator: { name: 'registered_users', value: identityCounts.external },
      components: {
        connected_agent: { external: connectedExt, owner: connectedOwn },
        genuine_agent_deliverable: { external: deliverableExt, owner: deliverableOwn },
      },
      definition: 'external user with a connected agent AND at least one genuine agent-generated deliverable in the same workspace; components report both sets',
    }),
    signup_to_activation_conversion: withStatus(
      rate(activeUsers.external.size, identityCounts.external),
      rate(activeUsers.owner.size, identityCounts.owner),
      'ratio', activationSource, since30d, {
        numerator: { external: activeUsers.external.size, owner: activeUsers.owner.size },
        denominator: { name: 'registered_users', value: identityCounts.external },
        definition: 'activated_users / registered_users (rate rounded to 2 decimals, null at denominator 0)',
      },
    ),
    active_3_days_7d: withStatus(active3.external.size, active3.owner.size, 'users', eventsSource, since7d, {
      denominator: { name: 'wau', value: activeIn7.external.size },
      definition: 'external users with qualifying human activity on at least 3 distinct UTC days in the trailing 7-day window',
    }),
    returned_7d: withStatus(returned7.external.size, returned7.owner.size, 'users', eventsSource, since30d, {
      denominator: { name: 'wau', value: activeIn7.external.size },
      definition: 'external users active in the trailing 7d whose earliest observed qualifying activity (30-day lookback) is before the 7-day window',
    }),
    new_activations_7d: withStatus(newActivations.external, newActivations.owner, 'users', activationSource, since7d, {
      definition: 'activated users whose activation time (max of first durable agent use — onboarding.runner_first_auth event or earliest obj_agent_actions row — and first genuine agent deliverable; never last_used_at) falls in the trailing 7-day window',
    }),
    engaged_beta_users_7d: withStatus(engagedBeta.external.size, engagedBeta.owner.size, 'users', engagedSource, since7d, {
      goal: 5,
      denominator: { name: 'registered_users', value: identityCounts.external },
      components: {
        connected_agent: { external: connectedExt, owner: connectedOwn },
        genuine_agent_deliverable: { external: deliverableExt, owner: deliverableOwn },
        active_3_days_7d: { external: active3.external.size, owner: active3.owner.size },
      },
      definition: 'external user with a connected agent, a genuine agent-generated deliverable, and qualifying human activity on >=3 distinct UTC days in the rolling 7-day window',
    }),
    invitations_outstanding: inviteMetric(outstandingEmails.size, {
      definition: 'distinct external emails with an unexpired, unused/unaccepted invitation row',
    }),
    invitations_accepted: inviteMetric(acceptedEmails.size, {
      definition: 'distinct external emails with an accepted invitation or accepted early-access request',
    }),
    invitations_expired: inviteMetric(expiredEmails.size, {
      definition: 'distinct external emails with an expired, unused/unaccepted invitation row',
    }),
    early_access_invited_without_live_invitation: inviteMetric(staleEarlyAccessInvitedEmails, {
      definition: 'distinct external emails with obj_early_access.status=invited and no live invitation',
    }),
    dispatches_read_7d: readKpi,
  };

  const engagedGoal = {
    metric: 'engaged_beta_users_7d',
    goal: 5,
    current_external: engagedBeta.external.size,
    current_owner: engagedBeta.owner.size,
    remaining_to_goal: Math.max(0, 5 - engagedBeta.external.size),
    met: engagedBeta.external.size >= 5,
    components: {
      connected_agent: { external: connectedExt, owner: connectedOwn },
      genuine_agent_deliverable: { external: deliverableExt, owner: deliverableOwn },
      active_3_days_7d: { external: active3.external.size, owner: active3.owner.size },
    },
    definition: 'external user with a used agent credential, a genuine agent-generated deliverable, and qualifying human activity on >=3 distinct UTC days in the rolling 7-day window',
  };

  const product_metrics = {
    schema_version: 1,
    as_of: now,
    scope: 'external',
    engaged_beta: engagedGoal,
    last_meaningful_activity: {
      scope: 'registered external users',
      buckets,
      activated_quiet_7d: activatedQuiet7d,
      definition: 'buckets from the latest qualifying human activity per external user within a 30-day lookback; inactive_over_30d_or_none counts registered users with no activity in that lookback',
      status: !eventsSource ? 'insufficient_history' : since30d < eventsSource ? 'partial_history' : 'ok',
    },
    surfaces: {
      dispatches: dispatchesSurface,
      inbox: inboxSurface,
      artifacts: artifactsSurface,
      work: workSurface,
      attribution: {
        human: 'author is a known human identity in a workspace of the same class (external user in external workspace, owner in owner workspace)',
        agent: 'author is an agent principal (known obj_api_tokens id, openclaw/inbox-sync bridge principal, or key_/agent:/bridge:/runner:/tok_ prefix)',
        other: 'any other author (early-access/system/maintenance/unknown) is counted separately and never as human or agent',
      },
      windows: { day: '24h', week: '7d' },
    },
    adoption: {
      users_multi_surface_7d: multiSurfaceUsers.size,
      users_initiated_work_7d: initiatedWorkUsers.size,
      users_full_loop_7d: fullLoopUsers.size,
      workspaces_full_loop_7d: fullLoopWs.size,
      users_with_recurring_workflow: usersWithRecurring,
      workspaces_with_recurring_workflow: workspacesWithRecurring,
      workspaces_with_multiple_workflows: workspacesWithMultipleWorkflows,
      recurring_workflow_status: recurringStatus,
      full_loop_definition: 'same external workspace in the trailing 7d: a human Inbox act (outcome work/execute, status queued/running/succeeded), a completed Work session, and a genuine agent-generated deliverable',
      recurring_workflow_limitation: 'counts Orbit-managed obj_workflow_installations only; native openclaw cron / hermes cron schedules are invisible to Orbit and never estimated',
    },
    movements: {
      '24h': movementsFor(24 * HOUR),
      '7d': movementsFor(7 * DAY),
      definitions: {
        newly_activated: 'activated users whose activation time (max of first durable agent use — onboarding.runner_first_auth event or earliest obj_agent_actions row — and first genuine agent deliverable; never last_used_at) falls in the window',
        returned: 'external users active in the window whose earliest observed qualifying activity is before the window',
        first_work_completed: 'external users whose first ever completed Work session (by workspace) falls in the window',
        new_surface: 'external users with a human surface action in the window and none on that surface in the 30-day lookback before the window',
        quiet_after_activation: 'activated external users with no qualifying human activity in the window',
      },
    },
    limitations: PRODUCT_METRIC_LIMITATIONS,
  };

  return { metrics, product_metrics };
}
