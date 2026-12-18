// Orbit workflow catalog — synchronized, workspace-scoped view of the skills a
// connected agent exposes as Orbit workflows.
//
// Installed skill metadata is the source of truth. This module never holds skill
// instructions; it stores only what the UI needs to build a selector, and it
// deactivates rather than deletes so historical sessions still resolve labels.

import { first, all, run, type Db } from './repo.ts';
import { DEFAULT_WORKSPACE, RESULT_KINDS, LEGACY_PERSONAL_WORKFLOW_KINDS, nowIso } from './types.ts';
import type { Principal } from './service.ts';

const ok = (data: any, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = (code: string, status = 400, extra: any = {}) => ok({ error: code, ...extra }, status);

export const WORKFLOW_TYPES = Object.freeze(['explore', 'artifact']);
const MAX_WORKFLOWS = 500;
const SKILL_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function fallbackLabel(skill: string) {
  return String(skill).split(/[-_]+/).filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function clean(value: any, max: number) {
  return String(value ?? '').trim().slice(0, max);
}

export async function listWorkflows(db: Db, principal: Principal, type?: string | null) {
  const rows = type
    ? await all(db, `SELECT skill, label, description, workflow, result_kind, version, content_hash, synced_at FROM obj_workflows
        WHERE workspace_id = ? AND active = 1 AND workflow = ? ORDER BY label COLLATE NOCASE`, principal.workspaceId, type)
    : await all(db, `SELECT skill, label, description, workflow, result_kind, version, content_hash, synced_at FROM obj_workflows
        WHERE workspace_id = ? AND active = 1 ORDER BY workflow, label COLLATE NOCASE`, principal.workspaceId);
  return {
    workflows: rows.map((r: any) => ({
      skill: r.skill, label: r.label, description: r.description,
      workflow: r.workflow, resultKind: r.result_kind || 'other', version: r.version || null, contentHash: r.content_hash || null,
      syncedAt: r.synced_at,
    })),
  };
}

/** Resolve one workflow for a session. Returns null when it is not in the catalog. */
export async function resolveWorkflow(db: Db, principal: Principal, skill: string, type: string) {
  const row = await first(db, `SELECT skill, label, workflow FROM obj_workflows
    WHERE workspace_id = ? AND skill = ? AND workflow = ? AND active = 1`,
  principal.workspaceId, skill, type);
  return row || null;
}

/**
 * Result kinds for the artifact workflow picker, scoped to one workspace.
 *
 * D5: the picker used to be served a global constant holding the personal
 * workspace's publication workflows, so every new workspace opened on
 * "Blog author" with no blog. Installed-skill metadata is the source of truth;
 * the personal workspace keeps its legacy set only until its catalog is synced.
 */
export async function workflowKindsFor(db: Db, principal: Principal): Promise<Record<string, string>> {
  const rows = await all(db, `SELECT skill, result_kind FROM obj_workflows
    WHERE workspace_id = ? AND active = 1 AND workflow = 'artifact' ORDER BY label COLLATE NOCASE`,
  principal.workspaceId);
  if (rows.length) {
    return Object.fromEntries(rows.map((r: any) => [r.skill, r.result_kind || 'other']));
  }
  return principal.workspaceId === DEFAULT_WORKSPACE.id
    ? { ...LEGACY_PERSONAL_WORKFLOW_KINDS }
    : {};
}

export async function syncWorkflows(db: Db, principal: Principal, body: any) {
  if (!body || !Array.isArray(body.workflows)) return bad('workflows_required');
  if (body.workflows.length > MAX_WORKFLOWS) return bad('too_many_workflows');
  if (body.workspaceId && String(body.workspaceId) !== principal.workspaceId) return bad('workspace_mismatch', 403);

  const incoming: Array<{ skill: string; workflow: string; label: string; description: string; path: string; resultKind: string; version: string | null; contentHash: string | null }> = [];
  const seen = new Set<string>();
  for (const raw of body.workflows) {
    if (!raw || typeof raw !== 'object') return bad('invalid_workflow_entry');
    const skill = clean(raw.skill, 120);
    const workflow = clean(raw.workflow, 20).toLowerCase();
    if (!SKILL_RE.test(skill)) return bad('invalid_skill_name', 400, { skill });
    if (!WORKFLOW_TYPES.includes(workflow)) return bad('invalid_workflow_type', 400, { skill, workflow });
    // The output contract the artifact UI renders (revision, review, asset, ...).
    // Only meaningful for artifact workflows; explore sessions produce a plan.
    const declared = clean(raw.resultKind, 20).toLowerCase();
    if (declared && !RESULT_KINDS.includes(declared)) {
      return bad('invalid_result_kind', 400, { skill, resultKind: declared });
    }
    // WF-1 §6.4: version is advisory, content hash is authoritative. A catalog
    // entry without a hash stays unknown rather than assumed current.
    const version = clean(raw.version, 40) || null;
    if (version && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
      return bad('invalid_version', 400, { skill, version });
    }
    const contentHash = clean(raw.contentHash ?? raw.content_hash, 80) || null;
    if (contentHash && !/^sha256:[0-9a-f]{64}$/.test(contentHash)) {
      return bad('invalid_content_hash', 400, { skill });
    }
    const key = `${workflow}:${skill}`;
    if (seen.has(key)) continue;
    seen.add(key);
    incoming.push({
      skill,
      workflow,
      label: clean(raw.label, 120) || fallbackLabel(skill),
      description: clean(raw.description, 400),
      path: clean(raw.path, 500),
      resultKind: declared || 'other',
      version,
      contentHash,
    });
  }

  const existing: any = await first(db, `SELECT COUNT(*) AS n FROM obj_workflows WHERE workspace_id = ? AND active = 1`,
    principal.workspaceId);
  const activeCount = Number(existing?.n || 0);
  // An empty catalog from a live agent can be legitimate (all skills uninstalled),
  // but it can also be a broken scan. Require an explicit `complete` flag in that
  // case so a failed discovery never wipes the last known good catalog.
  if (incoming.length === 0 && activeCount > 0 && body.complete !== true) {
    return bad('empty_catalog_rejected', 409, { activeCount });
  }

  const at = nowIso();
  for (const w of incoming) {
    await run(db, `INSERT INTO obj_workflows
        (workspace_id, skill, workflow, label, description, path, result_kind, version, content_hash, active, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(workspace_id, skill, workflow) DO UPDATE SET
        label = excluded.label, description = excluded.description,
        path = excluded.path, result_kind = excluded.result_kind,
        version = excluded.version, content_hash = excluded.content_hash,
        active = 1, synced_at = excluded.synced_at`,
    principal.workspaceId, w.skill, w.workflow, w.label, w.description, w.path, w.resultKind,
    w.version, w.contentHash, at);
  }

  let deactivated = 0;
  if (incoming.length === 0) {
    const res: any = await run(db, `UPDATE obj_workflows SET active = 0, synced_at = ?
      WHERE workspace_id = ? AND active = 1`, at, principal.workspaceId);
    deactivated = Number(res?.meta?.changes || res?.changes || 0);
  } else {
    const keep = incoming.map((w) => w.skill);
    const marks = keep.map(() => '?').join(',');
    for (const type of WORKFLOW_TYPES) {
      const skillsOfType = incoming.filter((w) => w.workflow === type).map((w) => w.skill);
      const keepMarks = skillsOfType.length ? skillsOfType.map(() => '?').join(',') : "''";
      const res: any = await run(db, `UPDATE obj_workflows SET active = 0, synced_at = ?
        WHERE workspace_id = ? AND workflow = ? AND active = 1 AND skill NOT IN (${keepMarks})`,
      at, principal.workspaceId, type, ...skillsOfType);
      deactivated += Number(res?.meta?.changes || res?.changes || 0);
    }
  }

  return ok({ ok: true, synced: incoming.length, deactivated, syncedAt: at });
}

export async function handleWorkflowApi(
  request: Request,
  ctx: { db: Db; principal: Principal; agent: Principal | null; url: URL; route: string; env?: any },
) {
  const { db, principal, url, route } = ctx;
  if (!db) return null;
  if (route !== '/workflows' && route !== '/workflows/sync') return null;

  if (route === '/workflows' && request.method === 'GET') {
    const type = url.searchParams.get('type');
    if (type && !WORKFLOW_TYPES.includes(type)) return bad('invalid_workflow_type');
    return ok(await listWorkflows(db, principal, type));
  }

  if (route === '/workflows/sync' && request.method === 'POST') {
    let body: any;
    try { body = await request.json(); } catch { return bad('bad_json'); }
    return syncWorkflows(db, principal, body);
  }

  return bad('method_not_allowed', 405);
}
