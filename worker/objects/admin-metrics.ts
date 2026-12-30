// KPI and product-insight aggregation for the admin analytics surface
// (ARCHITECTURE §2.2–§2.5). Read-only SQL over existing tables; every number is
// computed here from rows that exist. When a source has no history the metric
// reports `insufficient_history` with a null value and when a window starts
// before the source's earliest row it reports `partial_history`, so a partial
// count is never presented as a complete one.
//
// Privacy: only ids, kinds, counts and timestamps are read. No data_json body,
// revision content, file content, agent action payload, email or workspace id
// leaves this module in a response.

import { all, first, type Db } from './repo.ts';
import { nowIso } from './types.ts';
import {
  hasColumn, loadClassification, userClass, emailClass, workspaceClass,
  type ClassificationContext, type EmailClass, type WorkspaceClass,
} from './admin-classify.ts';
import { computeProductMetrics } from './admin-product-metrics.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;

const KIND = Object.freeze({
  artifact: 'orbit.artifact',
  work: 'orbit.work',
  file: 'orbit.file',
  dispatch: 'orbit.dispatch',
});

const EXCLUDED_EVENT_PREFIXES = ['agent.', 'runner.', 'auth.', 'key.', 'membership.'];

type Branch = 'external' | 'owner';

type Identity = {
  email: string;
  userId: string | null;
  createdAt: string;
  cls: EmailClass;
};

type WorkspaceInfo = { id: string; cls: WorkspaceClass; created_at: string | null };

type Model = {
  ctx: ClassificationContext;
  identities: Identity[];
  byEmail: Map<string, Identity>;
  byUserId: Map<string, Identity>;
  workspaces: Map<string, WorkspaceInfo>;
  wsMembers: Map<string, string[]>;
  userWorkspaces: Map<string, string[]>;
  hasObjUsers: boolean;
};

type ActivityRecord = { userId: string; wsId: string | null; at: string; branch: Branch };
type MeaningfulAction = { userId: string; wsId: string | null; at: string; branch: Branch; kind: string };

const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ts: string) => String(ts || '').slice(0, 10);
const round2 = (n: number | null) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

function payloadMaintenance(payloadJson: unknown): boolean {
  if (!payloadJson) return false;
  try {
    const p = typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson;
    const m = p && typeof p === 'object' ? (p as any).maintenance : null;
    return m === true || m === 1 || m === '1' || m === 'true';
  } catch {
    return false;
  }
}

async function loadModel(db: Db, env: any): Promise<Model> {
  const ctx = await loadClassification(db, env);
  const hasObjUsers = ctx.tables.has('obj_users');

  // Identity universe: hosted `user` (Better Auth) + canonical `obj_users`,
  // deduped by lower(email), earliest timestamp kept.
  const byEmail = new Map<string, Identity>();
  const merge = (email: string, userId: string | null, createdAt: string) => {
    const key = String(email || '').trim().toLowerCase();
    if (!key || !createdAt) return;
    const existing = byEmail.get(key);
    if (!existing) {
      byEmail.set(key, { email: key, userId, createdAt, cls: 'external' });
      return;
    }
    if (!existing.userId && userId) existing.userId = userId;
    if (createdAt < existing.createdAt) existing.createdAt = createdAt;
  };

  if (ctx.tables.has('user')) {
    try {
      const rows = await all(db, 'SELECT email, "createdAt" AS created_at FROM user');
      for (const r of rows) merge(r.email, null, r.created_at);
    } catch { /* hosted-only table */ }
  }
  if (hasObjUsers) {
    try {
      const rows = await all(db,
        "SELECT id, email, created_at FROM obj_users WHERE COALESCE(status, 'active') != 'disabled'");
      for (const r of rows) merge(r.email, r.id ? String(r.id) : null, r.created_at);
    } catch { /* hosted-only table */ }
  }

  const identities = [...byEmail.values()];
  const byUserId = new Map<string, Identity>();
  for (const ident of identities) {
    ident.cls = userClass(ctx, { id: ident.userId, email: ident.email });
    if (ident.userId) byUserId.set(ident.userId, ident);
  }

  // Memberships + workspaces.
  const wsMembers = new Map<string, string[]>();
  const userWorkspaces = new Map<string, string[]>();
  const memberRows: any[] = ctx.tables.has('obj_workspace_members')
    ? await all(db, 'SELECT workspace_id, user_id FROM obj_workspace_members').catch(() => [])
    : [];
  for (const r of memberRows) {
    const wsId = String(r.workspace_id || '');
    const uid = String(r.user_id || '');
    if (!wsId || !uid) continue;
    if (!wsMembers.has(wsId)) wsMembers.set(wsId, []);
    const list = wsMembers.get(wsId)!;
    if (!list.includes(uid)) list.push(uid);
    if (!userWorkspaces.has(uid)) userWorkspaces.set(uid, []);
    const wl = userWorkspaces.get(uid)!;
    if (!wl.includes(wsId)) wl.push(wsId);
  }

  const workspaces = new Map<string, WorkspaceInfo>();
  if (ctx.tables.has('obj_workspaces')) {
    const rows = await all(db, 'SELECT id, slug, settings_json, created_at FROM obj_workspaces').catch(() => []);
    for (const r of rows) {
      const id = String(r.id || '');
      if (!id) continue;
      const members = (wsMembers.get(id) || []).map((uid) => ({
        user_id: uid, email: byUserId.get(uid)?.email ?? null,
      }));
      // Local import to avoid a cycle in the type-only dependency above.
      const cls = workspaceClassOf(ctx, r, members);
      workspaces.set(id, { id, cls, created_at: r.created_at ?? null });
    }
  }

  return { ctx, identities, byEmail, byUserId, workspaces, wsMembers, userWorkspaces, hasObjUsers };
}

function workspaceClassOf(ctx: ClassificationContext, row: any, members: any[]) {
  return workspaceClass(ctx, {
    id: String(row.id), slug: row.slug ?? null, settings_json: row.settings_json ?? null,
  }, members);
}

/** Branch of a workspace for external/owner separation; null when excluded. */
function wsBranch(model: Model, wsId: string | null | undefined): Branch | null {
  if (!wsId) return null;
  const ws = model.workspaces.get(String(wsId));
  if (!ws) return null;
  if (ws.cls === 'external') return 'external';
  if (ws.cls === 'owner') return 'owner';
  return null;
}

/**
 * Branch attribution for a human actor + workspace: the actor must be a known
 * human identity whose class matches the workspace's class.
 */
function actorBranch(model: Model, actor: string | null | undefined, wsId: string | null | undefined): Branch | null {
  if (!actor) return null;
  const ident = model.byUserId.get(String(actor));
  if (!ident) return null;
  if (ident.cls === 'test') return null;
  const branch: Branch = ident.cls === 'owner' ? 'owner' : 'external';
  const wsCls = wsBranch(model, wsId);
  if (wsId && model.workspaces.has(String(wsId)) && wsCls !== branch) return null;
  if (!wsId || !model.workspaces.has(String(wsId))) {
    // No workspace row to classify: attribute by the user's own class.
    return branch;
  }
  return branch;
}

async function loadActivity(db: Db, model: Model, fromIso: string, toIso: string) {
  const records: ActivityRecord[] = [];
  let syntheticExcluded = 0;

  if (model.ctx.tables.has('obj_events')) {
    const rows = await all(db,
      `SELECT workspace_id, actor, created_at, type, payload_json
         FROM obj_events WHERE created_at >= ? AND created_at < ?`, fromIso, toIso);
    for (const r of rows) {
      const ident = r.actor ? model.byUserId.get(String(r.actor)) : null;
      const type = String(r.type || '');
      const excludedType = EXCLUDED_EVENT_PREFIXES.some((p) => type.startsWith(p));
      if (!ident || excludedType || payloadMaintenance(r.payload_json)) { syntheticExcluded++; continue; }
      const branch = actorBranch(model, String(r.actor), r.workspace_id);
      if (!branch) { syntheticExcluded++; continue; }
      records.push({ userId: ident.userId!, wsId: r.workspace_id ?? null, at: String(r.created_at), branch });
    }
  }

  if (model.ctx.tables.has('obj_inbox_executions')) {
    const rows = await all(db,
      `SELECT workspace_id, actor, updated_at
         FROM obj_inbox_executions
        WHERE actor_kind = 'human' AND updated_at >= ? AND updated_at < ?`, fromIso, toIso);
    for (const r of rows) {
      const ident = r.actor ? model.byUserId.get(String(r.actor)) : null;
      if (!ident) continue;
      const branch = actorBranch(model, String(r.actor), r.workspace_id);
      if (!branch) continue;
      records.push({ userId: ident.userId!, wsId: r.workspace_id ?? null, at: String(r.updated_at), branch });
    }
  }

  return { records, syntheticExcluded };
}

async function loadMeaningfulActions(db: Db, model: Model): Promise<MeaningfulAction[]> {
  const out: MeaningfulAction[] = [];
  const push = (actor: any, wsId: any, at: any, kind: string) => {
    const ident = actor ? model.byUserId.get(String(actor)) : null;
    if (!ident || !at) return;
    const branch = actorBranch(model, String(actor), wsId);
    if (!branch) return;
    out.push({ userId: ident.userId!, wsId: wsId ?? null, at: String(at), branch, kind });
  };

  if (model.ctx.tables.has('obj_objects')) {
    const rows = await all(db,
      `SELECT workspace_id, kind, created_by, created_at FROM obj_objects
        WHERE kind IN (?, ?, ?) AND created_by IS NOT NULL`,
      KIND.artifact, KIND.work, KIND.file);
    for (const r of rows) push(r.created_by, r.workspace_id, r.created_at, String(r.kind));
  }

  if (model.ctx.tables.has('obj_revisions')) {
    const rows = await all(db,
      `SELECT o.workspace_id, r.actor, r.created_at
         FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id AND o.kind = ?
        WHERE r.actor IS NOT NULL`, KIND.artifact);
    for (const r of rows) push(r.actor, r.workspace_id, r.created_at, 'revision');
  }

  if (model.ctx.tables.has('obj_inbox_executions')) {
    const rows = await all(db,
      `SELECT workspace_id, actor, updated_at FROM obj_inbox_executions
        WHERE actor_kind = 'human' AND outcome IN ('work', 'execute')
          AND status IN ('queued', 'running', 'succeeded') AND actor IS NOT NULL`);
    for (const r of rows) push(r.actor, r.workspace_id, r.updated_at, 'inbox_acted');
  }

  if (model.ctx.tables.has('obj_events')) {
    const rows = await all(db,
      `SELECT workspace_id, actor, created_at FROM obj_events
        WHERE type = 'dispatch.published' AND actor IS NOT NULL`);
    for (const r of rows) push(r.actor, r.workspace_id, r.created_at, 'dispatch_published');
  }

  return out;
}

type AgentCreds = {
  byWs: Map<string, { any: boolean; used: boolean; runnerUsed: number; runnerNeverUsed: number; firstUsedAt: string | null }>;
  anyRows: boolean;
  ids: Set<string>;
};

async function loadAgentCreds(db: Db, model: Model): Promise<AgentCreds> {
  const byWs = new Map<string, { any: boolean; used: boolean; runnerUsed: number; runnerNeverUsed: number; firstUsedAt: string | null }>();
  const get = (wsId: string) => {
    if (!byWs.has(wsId)) byWs.set(wsId, { any: false, used: false, runnerUsed: 0, runnerNeverUsed: 0, firstUsedAt: null });
    return byWs.get(wsId)!;
  };
  let anyRows = false;
  const ids = new Set<string>();
  const markUsedAt = (slot: { firstUsedAt: string | null }, at: unknown) => {
    if (!at) return;
    const value = String(at);
    if (!slot.firstUsedAt || value < slot.firstUsedAt) slot.firstUsedAt = value;
  };

  if (model.ctx.tables.has('obj_api_tokens')) {
    const hasLastUsed = await hasColumn(db, 'obj_api_tokens', 'last_used_at');
    const hasKind = await hasColumn(db, 'obj_api_tokens', 'kind');
    const hasRevoked = await hasColumn(db, 'obj_api_tokens', 'revoked_at');
    const rows = await all(db,
      `SELECT id, workspace_id,
              ${hasRevoked ? 'revoked_at' : 'NULL AS revoked_at'},
              ${hasLastUsed ? 'last_used_at' : 'NULL AS last_used_at'},
              ${hasKind ? 'kind' : "'runner' AS kind"}
         FROM obj_api_tokens`).catch(() => []);
    for (const r of rows) {
      if (r.id) ids.add(String(r.id));
      if (r.revoked_at) continue;
      const wsId = String(r.workspace_id || '');
      if (!wsId) continue;
      anyRows = true;
      const slot = get(wsId);
      slot.any = true;
      const used = Boolean(r.last_used_at);
      if (used) { slot.used = true; markUsedAt(slot, r.last_used_at); }
      const isRunner = String(r.kind || 'runner') === 'runner';
      if (isRunner) {
        if (used) slot.runnerUsed++; else slot.runnerNeverUsed++;
      }
    }
  }

  if (model.ctx.tables.has('obj_runner_activity')) {
    const rows = await all(db, 'SELECT workspace_id, last_used_at FROM obj_runner_activity').catch(() => []);
    for (const r of rows) {
      const wsId = String(r.workspace_id || '');
      if (!wsId || !r.last_used_at) continue;
      anyRows = true;
      const slot = get(wsId);
      slot.any = true;
      slot.used = true;
      markUsedAt(slot, r.last_used_at);
      slot.runnerUsed++;
    }
  }

  return { byWs, anyRows, ids };
}

async function minIso(db: Db, sql: string, ...args: any[]): Promise<string | null> {
  try {
    const row: any = await first(db, sql, ...args);
    const value = row?.m ?? row?.min ?? row?.['MIN(created_at)'] ?? null;
    if (value == null) return null;
    const values = Object.values(row || {}).filter((v) => v != null);
    return values.length ? String(values[0]) : null;
  } catch {
    return null;
  }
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
    return {
      external: ext, owner: own, unit, status: 'partial_history',
      complete_since: sourceEarliest, ...out,
    };
  }
  return { external: ext, owner: own, unit, status: 'ok', ...out };
}

function branchCounts<T>(rows: T[], model: Model, getWs: (r: T) => string | null | undefined, getValue: (r: T) => number) {
  const out = { external: 0, owner: 0 };
  for (const r of rows) {
    const branch = wsBranch(model, getWs(r));
    if (branch === 'external') out.external += getValue(r);
    else if (branch === 'owner') out.owner += getValue(r);
  }
  return out;
}

async function groupedSum(db: Db, sql: string, ...args: any[]) {
  return (await all(db, sql, ...args).catch(() => [])) as any[];
}

async function earliestSources(db: Db, model: Model) {
  const events = model.ctx.tables.has('obj_events')
    ? (model.hasObjUsers
      ? await minIso(db,
        `SELECT MIN(created_at) AS m FROM obj_events
          WHERE actor IN (SELECT id FROM obj_users)
            AND type NOT LIKE 'agent.%' AND type NOT LIKE 'runner.%'
            AND type NOT LIKE 'auth.%' AND type NOT LIKE 'key.%'
            AND type NOT LIKE 'membership.%'
            AND COALESCE(json_extract(payload_json, '$.maintenance'), 0) NOT IN (1, '1', 'true')`)
      : await minIso(db, 'SELECT MIN(created_at) AS m FROM obj_events'))
    : null;
  const inboxExecutions = model.ctx.tables.has('obj_inbox_executions')
    ? await minIso(db, 'SELECT MIN(updated_at) AS m FROM obj_inbox_executions')
    : null;
  const users = model.identities.reduce<string | null>(
    (min, i) => (min == null || i.createdAt < min ? i.createdAt : min), null);
  const objects = model.ctx.tables.has('obj_objects')
    ? await minIso(db, 'SELECT MIN(created_at) AS m FROM obj_objects')
    : null;
  const revisions = model.ctx.tables.has('obj_revisions')
    ? await minIso(db, 'SELECT MIN(created_at) AS m FROM obj_revisions')
    : null;
  const agentActions = model.ctx.tables.has('obj_agent_actions')
    ? await minIso(db, 'SELECT MIN(COALESCE(completed_at, created_at)) AS m FROM obj_agent_actions')
    : null;

  let credentials: string | null = null;
  if (model.ctx.tables.has('obj_api_tokens')) {
    const revokedCol = await hasColumn(db, 'obj_api_tokens', 'revoked_at');
    const createdCol = await hasColumn(db, 'obj_api_tokens', 'created_at');
    if (createdCol) {
      credentials = await minIso(db,
        `SELECT MIN(created_at) AS m FROM obj_api_tokens ${revokedCol ? 'WHERE revoked_at IS NULL' : ''}`);
    }
  }
  if (model.ctx.tables.has('obj_runner_activity')) {
    const ra = await minIso(db, 'SELECT MIN(last_used_at) AS m FROM obj_runner_activity');
    if (ra && (!credentials || ra < credentials)) credentials = ra;
  }

  return { events, inboxExecutions, users, objects, revisions, agentActions, credentials };
}

// ---------------------------------------------------------------------------
// GET /api/v1/admin/kpis
// ---------------------------------------------------------------------------

export async function buildKpis(db: Db, env: any, opts: { now?: string } = {}) {
  const now = opts.now || nowIso();
  const nowMs = Date.parse(now);
  const since = (ms: number) => iso(nowMs - ms);

  const since24h = since(24 * HOUR);
  const since7d = since(7 * DAY);
  const since28d = since(28 * DAY);
  const since30d = since(30 * DAY);

  const model = await loadModel(db, env);
  const earliest = await earliestSources(db, model);

  // Population -----------------------------------------------------------------
  const identityCounts = { external: 0, owner: 0, test: 0 };
  for (const i of model.identities) identityCounts[i.cls]++;
  const wsCounts = { external: 0, owner: 0, test: 0 };
  for (const ws of model.workspaces.values()) {
    if (ws.cls === 'external') wsCounts.external++;
    else if (ws.cls === 'owner') wsCounts.owner++;
    else wsCounts.test++;
  }

  // Activity (30d window covers dau / wau / mau / returning) -------------------
  const activity = await loadActivity(db, model, since30d, now);
  const activeIn: Record<Branch, Record<string, Set<string>>> = {
    external: { d24: new Set(), d7: new Set(), d30: new Set(), days28: new Set() },
    owner: { d24: new Set(), d7: new Set(), d30: new Set(), days28: new Set() },
  };
  const daysByUser: Record<Branch, Map<string, Set<string>>> = { external: new Map(), owner: new Map() };
  for (const r of activity.records) {
    const bucket = activeIn[r.branch];
    bucket.d30.add(r.userId);
    if (r.at >= since7d) bucket.d7.add(r.userId);
    if (r.at >= since24h) bucket.d24.add(r.userId);
    const day = dayOf(r.at);
    if (!daysByUser[r.branch].has(r.userId)) daysByUser[r.branch].set(r.userId, new Set());
    daysByUser[r.branch].get(r.userId)!.add(day);
    if (r.at >= since28d) {
      const days28Key = `${r.userId}:${day}`;
      bucket.days28.add(days28Key);
    }
  }
  const twoDays = (branch: Branch): Set<string> => {
    const counts = new Map<string, number>();
    for (const key of activeIn[branch].days28) {
      const userId = String(key).slice(0, key.lastIndexOf(':'));
      counts.set(userId, (counts.get(userId) || 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, n]) => n >= 2).map(([u]) => u));
  };
  // >=2 distinct UTC days in the 30d window (all activity records loaded are 30d).
  const twoDays30: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const [userId, days] of daysByUser[branch]) if (days.size >= 2) twoDays30[branch].add(userId);
  }
  const twoDays28 = { external: twoDays('external'), owner: twoDays('owner') };

  // Meaningful actions (ever) and within 28d -----------------------------------
  const actions = await loadMeaningfulActions(db, model);
  const meaningfulEver: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  const meaningful28: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const a of actions) {
    meaningfulEver[a.branch].add(a.userId);
    if (a.at >= since28d) meaningful28[a.branch].add(a.userId);
  }

  // New users ------------------------------------------------------------------
  const newUsers = (cutoff: string) => {
    const out = { external: 0, owner: 0 };
    for (const i of model.identities) {
      if (i.createdAt < cutoff) continue;
      if (i.cls === 'external') out.external++;
      else if (i.cls === 'owner') out.owner++;
    }
    return out;
  };
  const new7 = newUsers(since7d);
  const new30 = newUsers(since30d);

  // Engaged users: >=2 active days (28d) AND >=1 meaningful action (28d) -------
  const engaged = { external: 0, owner: 0 };
  for (const branch of ['external', 'owner'] as Branch[]) {
    for (const userId of twoDays28[branch]) if (meaningful28[branch].has(userId)) engaged[branch]++;
  }

  // Agent connection -----------------------------------------------------------
  const creds = await loadAgentCreds(db, model);
  const agentUsers: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  const agentWorkspaces: Record<Branch, Set<string>> = { external: new Set(), owner: new Set() };
  for (const [wsId, slot] of creds.byWs) {
    if (!slot.used) continue;
    const branch = wsBranch(model, wsId);
    if (!branch) continue;
    agentWorkspaces[branch].add(wsId);
    for (const uid of model.wsMembers.get(wsId) || []) {
      const ident = model.byUserId.get(uid);
      if (!ident) continue;
      if (branch === 'external' && ident.cls === 'external') agentUsers[branch].add(uid);
      if (branch === 'owner' && ident.cls === 'owner') agentUsers[branch].add(uid);
    }
  }

  // Feature counts (30d) -------------------------------------------------------
  const dispatches = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(*) AS c FROM obj_objects
        WHERE kind = ? AND status = 'published'
          AND json_extract(data_json, '$.published_at') >= ?
          AND json_extract(data_json, '$.published_at') < ?
        GROUP BY workspace_id`, KIND.dispatch, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const inboxActed = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(DISTINCT object_id) AS c FROM obj_inbox_executions
        WHERE outcome IN ('work', 'execute') AND status IN ('queued', 'running', 'succeeded')
          AND updated_at >= ? AND updated_at < ?
        GROUP BY workspace_id`, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const inboxRead = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(DISTINCT object_id) AS c FROM obj_inbox_executions
        WHERE outcome = 'read' AND status = 'succeeded'
          AND updated_at >= ? AND updated_at < ?
        GROUP BY workspace_id`, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const artifactsCreated = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(*) AS c FROM obj_objects
        WHERE kind = ? AND created_at >= ? AND created_at < ?
        GROUP BY workspace_id`, KIND.artifact, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const artifactRevisions = branchCounts(
    await groupedSum(db,
      `SELECT o.workspace_id AS workspace_id, COUNT(*) AS c
         FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id AND o.kind = ?
        WHERE r.created_at >= ? AND r.created_at < ?
        GROUP BY o.workspace_id`, KIND.artifact, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const workStarted = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(*) AS c FROM obj_objects
        WHERE kind = ? AND created_at >= ? AND created_at < ?
        GROUP BY workspace_id`, KIND.work, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const workCompleted = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(*) AS c FROM obj_objects
        WHERE kind = ? AND json_extract(data_json, '$.state') = 'completed'
          AND COALESCE(json_extract(data_json, '$.completed_at'), updated_at) >= ?
          AND COALESCE(json_extract(data_json, '$.completed_at'), updated_at) < ?
        GROUP BY workspace_id`, KIND.work, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const failedActions = branchCounts(
    await groupedSum(db,
      `SELECT workspace_id, COUNT(*) AS c FROM obj_agent_actions
        WHERE status = 'failed'
          AND COALESCE(completed_at, created_at) >= ?
          AND COALESCE(completed_at, created_at) < ?
        GROUP BY workspace_id`, since30d, now),
    model, (r) => r.workspace_id, (r) => Number(r.c) || 0);

  const usersSource = earliest.users;
  const objectsSource = earliest.objects;
  const revisionsSource = earliest.revisions;
  const inboxSource = earliest.inboxExecutions;
  const eventsSource = earliest.events;
  const actionsSource = earliest.agentActions;
  const credsSource = earliest.credentials;
  const firstActionSource = [objectsSource, revisionsSource, inboxSource, eventsSource]
    .filter((v): v is string => Boolean(v)).sort()[0] ?? null;

  const mauDen = activeIn.external.d30.size;
  const registeredDen = identityCounts.external;

  const metrics: Record<string, any> = {
    new_users_7d: withStatus(new7.external, new7.owner, 'users', usersSource, since7d),
    new_users_30d: withStatus(new30.external, new30.owner, 'users', usersSource, since30d),
    dau: withStatus(activeIn.external.d24.size, activeIn.owner.d24.size, 'users', eventsSource, since24h),
    wau: withStatus(activeIn.external.d7.size, activeIn.owner.d7.size, 'users', eventsSource, since7d),
    mau: withStatus(activeIn.external.d30.size, activeIn.owner.d30.size, 'users', eventsSource, since30d),
    engaged_users_28d: withStatus(engaged.external, engaged.owner, 'users', eventsSource, since28d, {
      denominator: { name: 'mau', value: mauDen },
    }),
    agent_connected_users: withStatus(agentUsers.external.size, agentUsers.owner.size, 'users', credsSource, since30d, {
      denominator: { name: 'registered_users', value: registeredDen },
      workspaces_with_agent: agentWorkspaces.external.size,
      owner_workspaces_with_agent: agentWorkspaces.owner.size,
    }),
    first_action_users: withStatus(meaningfulEver.external.size, meaningfulEver.owner.size, 'users', firstActionSource, since30d, {
      denominator: { name: 'registered_users', value: registeredDen },
    }),
    returning_users_30d: withStatus(twoDays30.external.size, twoDays30.owner.size, 'users', eventsSource, since30d, {
      denominator: { name: 'active_users_30d', value: mauDen },
    }),
    dispatches_delivered_30d: withStatus(dispatches.external, dispatches.owner, 'dispatches', objectsSource, since30d),
    inbox_items_acted_30d: withStatus(inboxActed.external, inboxActed.owner, 'items', inboxSource, since30d),
    inbox_items_read_30d: withStatus(inboxRead.external, inboxRead.owner, 'items', inboxSource, since30d),
    artifacts_created_30d: withStatus(artifactsCreated.external, artifactsCreated.owner, 'artifacts', objectsSource, since30d),
    artifact_revisions_30d: withStatus(artifactRevisions.external, artifactRevisions.owner, 'revisions', revisionsSource, since30d),
    work_sessions_started_30d: withStatus(workStarted.external, workStarted.owner, 'sessions', objectsSource, since30d),
    work_sessions_completed_30d: withStatus(workCompleted.external, workCompleted.owner, 'sessions', objectsSource, since30d),
    failed_agent_actions_30d: withStatus(failedActions.external, failedActions.owner, 'actions', actionsSource, since30d),
  };

  // Product / beta metrics (R6, docs/product-metrics.md). Additive: existing
  // metric keys and their values are unchanged.
  const product = await computeProductMetrics({
    db, model, earliest, creds, activity, now, nowMs, since24h, since7d, since30d,
  });
  Object.assign(metrics, product.metrics);

  return {
    schema_version: 1,
    generated_at: now,
    as_of: now,
    scope: 'external',
    windows: { day: '24h', week: '7d', month: '30d', engaged: '28d' },
    population: {
      registered_users: {
        external: identityCounts.external, owner: identityCounts.owner, test_excluded: identityCounts.test,
      },
      workspaces: {
        external: wsCounts.external, owner: wsCounts.owner, test_excluded: wsCounts.test,
      },
    },
    metrics,
    product_metrics: product.product_metrics,
    excluded: {
      test_users: identityCounts.test,
      test_workspaces: wsCounts.test,
      owner_users: identityCounts.owner,
      owner_workspaces: wsCounts.owner,
      synthetic_events_excluded_in_window: activity.syntheticExcluded,
    },
    data_completeness: {
      sources: {
        events_since: earliest.events,
        inbox_executions_since: earliest.inboxExecutions,
        users_since: earliest.users,
        objects_since: earliest.objects,
        revisions_since: earliest.revisions,
        agent_actions_since: earliest.agentActions,
        agent_credentials_since: earliest.credentials,
      },
      notes: [
        'metrics whose window starts before a source\'s earliest row carry status=partial_history',
        'a source with no rows at all reports status=insufficient_history with a null value',
        'registered_users counts real accounts (user + obj_users deduped by email); invitations and early-access requests are onboarding-funnel inputs, not registered users',
        'dispatches_delivered counts published dispatches: no per-recipient delivery table exists',
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// GET /api/v1/admin/insights
// ---------------------------------------------------------------------------

function rate(count: number, denominator: number): number | null {
  if (!denominator) return null;
  return round2(count / denominator);
}

function observation(base: Record<string, any>, denominator: number) {
  const out: Record<string, any> = { ...base, denominator };
  if (denominator < 10) out.caveat = 'small_sample';
  return out;
}

export async function buildInsights(db: Db, env: any, opts: { now?: string } = {}) {
  const now = opts.now || nowIso();
  const nowMs = Date.parse(now);
  const since = (ms: number) => iso(nowMs - ms);
  const since30d = since(30 * DAY);
  const since60d = since(60 * DAY);
  const since37d = since(37 * DAY);

  const model = await loadModel(db, env);

  const externalUsers = model.identities.filter((i) => i.cls === 'external');
  const externalUserIds = new Set(externalUsers.map((i) => i.userId).filter(Boolean) as string[]);
  const externalWorkspaces = [...model.workspaces.values()].filter((w) => w.cls === 'external');
  const externalWsIds = new Set(externalWorkspaces.map((w) => w.id));

  // Activity in 30d and the prior 30d (for returning).
  const activity30 = await loadActivity(db, model, since30d, now);
  const activity60 = await loadActivity(db, model, since60d, since30d);

  const active30 = new Set<string>();
  const days30 = new Map<string, Set<string>>();
  for (const r of activity30.records) {
    if (r.branch !== 'external') continue;
    active30.add(r.userId);
    if (!days30.has(r.userId)) days30.set(r.userId, new Set());
    days30.get(r.userId)!.add(dayOf(r.at));
  }
  const twoDayUsers = new Set([...days30.entries()].filter(([, d]) => d.size >= 2).map(([u]) => u));
  const priorActive = new Set(activity60.records.filter((r) => r.branch === 'external').map((r) => r.userId));

  // Meaningful actions (ever) for feature/return/first-action questions.
  const actions = (await loadMeaningfulActions(db, model)).filter((a) => a.branch === 'external');
  const meaningfulUsersEver = new Set(actions.map((a) => a.userId));

  // Agent credentials.
  const creds = await loadAgentCreds(db, model);
  const wsHasAnyCred = new Set<string>();
  const wsHasUsedCred = new Set<string>();
  let runnerKeysUsed = 0;
  let runnerKeysNeverUsed = 0;
  for (const [wsId, slot] of creds.byWs) {
    if (!externalWsIds.has(wsId)) continue;
    if (slot.any) wsHasAnyCred.add(wsId);
    if (slot.used) wsHasUsedCred.add(wsId);
    runnerKeysUsed += slot.runnerUsed;
    runnerKeysNeverUsed += slot.runnerNeverUsed;
  }

  // ---- 1. onboarding.dropoff -------------------------------------------------
  const invited = new Map<string, string>(); // lower email -> earliest invite ts
  const addInvite = (email: any, at: any) => {
    const key = String(email || '').trim().toLowerCase();
    if (!key || !at || String(at) < since30d) return;
    if (emailClass(model.ctx, key) !== 'external') return;
    const prev = invited.get(key);
    if (!prev || String(at) < prev) invited.set(key, String(at));
  };
  if (model.ctx.tables.has('obj_early_access')) {
    for (const r of await all(db, 'SELECT email, created_at FROM obj_early_access').catch(() => [])) addInvite(r.email, r.created_at);
  }
  if (model.ctx.tables.has('obj_invitations')) {
    for (const r of await all(db, 'SELECT email, created_at FROM obj_invitations').catch(() => [])) addInvite(r.email, r.created_at);
  }
  if (model.ctx.tables.has('obj_workspace_invitations')) {
    for (const r of await all(db, 'SELECT email, created_at FROM obj_workspace_invitations').catch(() => [])) addInvite(r.email, r.created_at);
  }
  const invitedEmails = [...invited.keys()];
  const invitedIdentities = invitedEmails.map((e) => model.byEmail.get(e)).filter(Boolean) as Identity[];
  const invitedUserIds = invitedIdentities.map((i) => i.userId).filter(Boolean) as string[];
  const invitedUserSet = new Set(invitedUserIds);
  const memberUserIds = new Set<string>();
  for (const list of model.wsMembers.values()) for (const uid of list) memberUserIds.add(uid);
  const wsHasUsedCredForUser = (uid: string) =>
    (model.userWorkspaces.get(uid) || []).some((wsId) => externalWsIds.has(wsId) && wsHasUsedCred.has(wsId));

  const onboardDen = invitedEmails.length;
  const onboardCounts = {
    invited: onboardDen,
    registered: invitedIdentities.length,
    workspace_member: invitedUserIds.filter((uid) => memberUserIds.has(uid)).length,
    agent_connected: invitedUserIds.filter((uid) => wsHasUsedCredForUser(uid)).length,
    first_meaningful_action: invitedUserIds.filter((uid) => meaningfulUsersEver.has(uid)).length,
    returning: invitedUserIds.filter((uid) => twoDayUsers.has(uid)).length,
  };

  // ---- 2. agent.connection ---------------------------------------------------
  const connectedWorkspaceUsers = new Set<string>();
  const connectedUsedUsers = new Set<string>();
  for (const uid of externalUserIds) {
    const wsIds = model.userWorkspaces.get(uid) || [];
    if (wsIds.some((w) => externalWsIds.has(w) && wsHasAnyCred.has(w))) connectedWorkspaceUsers.add(uid);
    if (wsIds.some((w) => externalWsIds.has(w) && wsHasUsedCred.has(w))) connectedUsedUsers.add(uid);
  }
  const registeredExternal = externalUsers.length;

  // ---- 3. retention.returning ------------------------------------------------
  const retentionDen = active30.size;

  // ---- 4. features.usage -----------------------------------------------------
  const featureSets: Record<string, Set<string>> = {
    files_users: new Set(), inbox_users: new Set(), artifact_users: new Set(),
    work_users: new Set(), dispatch_users: new Set(),
  };
  const addFeature = (key: string, actor: any, wsId: any) => {
    const ident = actor ? model.byUserId.get(String(actor)) : null;
    if (!ident || ident.cls !== 'external') return;
    if (!wsId || !externalWsIds.has(String(wsId))) return;
    featureSets[key].add(ident.userId!);
  };
  if (model.ctx.tables.has('obj_objects')) {
    const rows = await all(db,
      `SELECT workspace_id, kind, created_by FROM obj_objects
        WHERE kind IN (?, ?, ?) AND created_by IS NOT NULL
          AND created_at >= ? AND created_at < ?`, KIND.file, KIND.artifact, KIND.work, since30d, now);
    for (const r of rows) {
      if (r.kind === KIND.file) addFeature('files_users', r.created_by, r.workspace_id);
      else if (r.kind === KIND.artifact) addFeature('artifact_users', r.created_by, r.workspace_id);
      else if (r.kind === KIND.work) addFeature('work_users', r.created_by, r.workspace_id);
    }
    const dispatchRows = await all(db,
      `SELECT workspace_id, created_by FROM obj_objects
        WHERE kind = ? AND created_by IS NOT NULL AND created_at >= ? AND created_at < ?`,
      KIND.dispatch, since30d, now);
    for (const r of dispatchRows) addFeature('dispatch_users', r.created_by, r.workspace_id);
  }
  if (model.ctx.tables.has('obj_revisions')) {
    const rows = await all(db,
      `SELECT o.workspace_id, r.actor FROM obj_revisions r
         JOIN obj_objects o ON o.id = r.object_id AND o.kind = ?
        WHERE r.actor IS NOT NULL AND r.created_at >= ? AND r.created_at < ?`,
      KIND.artifact, since30d, now);
    for (const r of rows) addFeature('artifact_users', r.actor, r.workspace_id);
  }
  if (model.ctx.tables.has('obj_inbox_executions')) {
    const rows = await all(db,
      `SELECT workspace_id, actor FROM obj_inbox_executions
        WHERE actor_kind = 'human' AND actor IS NOT NULL
          AND updated_at >= ? AND updated_at < ?`, since30d, now);
    for (const r of rows) addFeature('inbox_users', r.actor, r.workspace_id);
  }
  if (model.ctx.tables.has('obj_events')) {
    const rows = await all(db,
      `SELECT workspace_id, actor FROM obj_events
        WHERE type = 'dispatch.published' AND actor IS NOT NULL
          AND created_at >= ? AND created_at < ?`, since30d, now);
    for (const r of rows) addFeature('dispatch_users', r.actor, r.workspace_id);
  }

  // ---- 5. dispatches.not_acted ----------------------------------------------
  const dispatchRows = model.ctx.tables.has('obj_objects')
    ? await all(db,
      `SELECT workspace_id, json_extract(data_json, '$.published_at') AS published_at
         FROM obj_objects
        WHERE kind = ? AND status = 'published'
          AND json_extract(data_json, '$.published_at') >= ?
          AND json_extract(data_json, '$.published_at') < ?`, KIND.dispatch, since30d, now).catch(() => [])
    : [];
  const externalDispatchRows = dispatchRows.filter((r: any) => externalWsIds.has(String(r.workspace_id)) && r.published_at);

  // Workspace-level follow-up timestamps (human inbox execution, artifact revision,
  // Work session start, file upload) in the last 37 days.
  const followupsByWs = new Map<string, number[]>();
  const addFollowup = (wsId: any, at: any) => {
    const ws = String(wsId || '');
    if (!externalWsIds.has(ws) || !at) return;
    if (!followupsByWs.has(ws)) followupsByWs.set(ws, []);
    followupsByWs.get(ws)!.push(Date.parse(String(at)));
  };
  if (model.ctx.tables.has('obj_inbox_executions')) {
    for (const r of await all(db,
      `SELECT workspace_id, updated_at FROM obj_inbox_executions
        WHERE actor_kind = 'human' AND updated_at >= ? AND updated_at < ?`, since37d, now).catch(() => [])) {
      addFollowup(r.workspace_id, r.updated_at);
    }
  }
  if (model.ctx.tables.has('obj_revisions')) {
    for (const r of await all(db,
      `SELECT o.workspace_id, r.created_at FROM obj_revisions r
         JOIN obj_objects o ON o.id = r.object_id AND o.kind = ?
        WHERE r.created_at >= ? AND r.created_at < ?`, KIND.artifact, since37d, now).catch(() => [])) {
      addFollowup(r.workspace_id, r.created_at);
    }
  }
  if (model.ctx.tables.has('obj_objects')) {
    for (const r of await all(db,
      `SELECT workspace_id, created_at FROM obj_objects
        WHERE kind IN (?, ?) AND created_at >= ? AND created_at < ?`,
      KIND.work, KIND.file, since37d, now).catch(() => [])) {
      addFollowup(r.workspace_id, r.created_at);
    }
  }
  let dispatchesWithFollowup = 0;
  const wsWithFollowup = new Set<string>();
  for (const d of externalDispatchRows) {
    const pub = Date.parse(String(d.published_at));
    const list = followupsByWs.get(String(d.workspace_id)) || [];
    const has = list.some((t) => t > pub && t <= pub + 7 * DAY);
    if (has) { dispatchesWithFollowup++; wsWithFollowup.add(String(d.workspace_id)); }
  }
  const dispatchesTotal = externalDispatchRows.length;

  // ---- 6. artifacts.work.initiation ------------------------------------------
  const everArtifact = new Set<string>();
  const everWork = new Set<string>();
  const artifact30 = new Set<string>();
  const work30 = new Set<string>();
  if (model.ctx.tables.has('obj_objects')) {
    const rows = await all(db,
      `SELECT workspace_id, kind, created_by, created_at FROM obj_objects
        WHERE kind IN (?, ?) AND created_by IS NOT NULL`, KIND.artifact, KIND.work).catch(() => []);
    for (const r of rows) {
      const ident = r.created_by ? model.byUserId.get(String(r.created_by)) : null;
      if (!ident || ident.cls !== 'external') continue;
      if (!externalWsIds.has(String(r.workspace_id))) continue;
      const in30 = String(r.created_at) >= since30d && String(r.created_at) < now;
      if (r.kind === KIND.artifact) { everArtifact.add(ident.userId!); if (in30) artifact30.add(ident.userId!); }
      else if (r.kind === KIND.work) { everWork.add(ident.userId!); if (in30) work30.add(ident.userId!); }
    }
  }
  const eitherEver = new Set([...everArtifact, ...everWork]);

  // ---- 7. workflows.failures -------------------------------------------------
  const byActionResult: any[] = model.ctx.tables.has('obj_agent_actions')
    ? await all(db,
      `SELECT action, status, workspace_id FROM obj_agent_actions
        WHERE COALESCE(completed_at, created_at) >= ?
          AND COALESCE(completed_at, created_at) < ?`, since30d, now).catch(() => [])
    : [];
  const actionGroups = new Map<string, { action: string; total: number; failed: number }>();
  let actionsTotal = 0;
  let actionsFailed = 0;
  for (const r of byActionResult) {
    if (!externalWsIds.has(String(r.workspace_id))) continue;
    const action = String(r.action || 'unknown');
    if (!actionGroups.has(action)) actionGroups.set(action, { action, total: 0, failed: 0 });
    const g = actionGroups.get(action)!;
    g.total++;
    actionsTotal++;
    if (r.status === 'failed') { g.failed++; actionsFailed++; }
  }
  const byAction = [...actionGroups.values()].sort((a, b) => a.action.localeCompare(b.action));

  const inboxExecRows: any[] = model.ctx.tables.has('obj_inbox_executions')
    ? await all(db,
      `SELECT outcome, status, workspace_id FROM obj_inbox_executions
        WHERE updated_at >= ? AND updated_at < ?`, since30d, now).catch(() => [])
    : [];
  const outcomeGroups = new Map<string, { outcome: string; total: number; failed: number }>();
  for (const r of inboxExecRows) {
    if (!externalWsIds.has(String(r.workspace_id))) continue;
    const outcome = String(r.outcome || 'unknown');
    if (!outcomeGroups.has(outcome)) outcomeGroups.set(outcome, { outcome, total: 0, failed: 0 });
    const g = outcomeGroups.get(outcome)!;
    g.total++;
    if (r.status === 'failed') g.failed++;
  }
  const byInboxExecution = [...outcomeGroups.values()].sort((a, b) => a.outcome.localeCompare(b.outcome));

  const observations = [
    observation({
      id: 'onboarding.dropoff',
      question: 'Where are users dropping out during onboarding?',
      denominator_name: 'invited_external (30d)',
      counts: onboardCounts,
      rates: {
        registered: rate(onboardCounts.registered, onboardDen),
        agent_connected: rate(onboardCounts.agent_connected, onboardDen),
        first_meaningful_action: rate(onboardCounts.first_meaningful_action, onboardDen),
        returning: rate(onboardCounts.returning, onboardDen),
      },
    }, onboardDen),

    observation({
      id: 'agent.connection',
      question: 'Are users connecting agents successfully?',
      denominator_name: 'registered external',
      counts: {
        connected_workspace: connectedWorkspaceUsers.size,
        connected_and_used: connectedUsedUsers.size,
        runner_keys_used: runnerKeysUsed,
        runner_keys_never_used: runnerKeysNeverUsed,
      },
      rates: {
        connected: rate(connectedWorkspaceUsers.size, registeredExternal),
        used: rate(connectedUsedUsers.size, registeredExternal),
      },
    }, registeredExternal),

    observation({
      id: 'retention.returning',
      question: 'Are users returning after their initial session?',
      denominator_name: 'active external (30d)',
      counts: {
        active: active30.size,
        two_or_more_active_days: twoDayUsers.size,
        active_in_prior_30d: priorActive.size,
      },
      rates: { returning: rate(twoDayUsers.size, retentionDen) },
    }, retentionDen),

    observation({
      id: 'features.usage',
      question: 'Which features are actually being used?',
      denominator_name: 'registered external',
      counts: {
        files_users: featureSets.files_users.size,
        inbox_users: featureSets.inbox_users.size,
        artifact_users: featureSets.artifact_users.size,
        work_users: featureSets.work_users.size,
        dispatch_users: featureSets.dispatch_users.size,
      },
      rates: {
        files_users: rate(featureSets.files_users.size, registeredExternal),
        inbox_users: rate(featureSets.inbox_users.size, registeredExternal),
        artifact_users: rate(featureSets.artifact_users.size, registeredExternal),
        work_users: rate(featureSets.work_users.size, registeredExternal),
        dispatch_users: rate(featureSets.dispatch_users.size, registeredExternal),
      },
    }, registeredExternal),

    observation({
      id: 'dispatches.not_acted',
      question: 'Are users receiving dispatches but never acting on them?',
      denominator_name: 'external dispatches delivered (30d)',
      counts: {
        dispatches_delivered: dispatchesTotal,
        workspaces_with_followup_action_7d: wsWithFollowup.size,
        dispatches_with_followup_action_7d: dispatchesWithFollowup,
        dispatches_without_followup_action_7d: dispatchesTotal - dispatchesWithFollowup,
      },
      rates: { followup_action: rate(dispatchesWithFollowup, dispatchesTotal) },
      method: 'workspace-level heuristic: any human inbox execution, artifact revision, Work session or file upload in the 7d after publication',
    }, dispatchesTotal),

    observation({
      id: 'artifacts.work.initiation',
      question: 'Are users creating artifacts or initiating Work?',
      denominator_name: 'registered external',
      counts: {
        created_artifact: everArtifact.size,
        started_work: everWork.size,
        either: eitherEver.size,
        created_artifact_30d: artifact30.size,
        started_work_30d: work30.size,
      },
      rates: { either: rate(eitherEver.size, registeredExternal) },
    }, registeredExternal),

    observation({
      id: 'workflows.failures',
      question: 'Are particular workflows experiencing failures?',
      denominator_name: 'external agent actions (30d)',
      counts: { actions_total: actionsTotal, actions_failed: actionsFailed },
      by_action: byAction,
      by_inbox_execution: byInboxExecution,
    }, actionsTotal),
  ];

  return {
    schema_version: 1,
    generated_at: now,
    sample: {
      external_users: registeredExternal,
      external_workspaces: externalWorkspaces.length,
      window: '30d',
    },
    observations,
  };
}
