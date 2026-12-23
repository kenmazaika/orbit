// Inbox → Work routing (Part III of the sprint: workflow choice + Execute task).
//
// Two server-owned jobs, both read from real rows:
//
//   1. The options an Inbox item offers a person: the Work modes (Execute task,
//      Guided, Explore) plus every enabled workflow in this workspace's installed
//      workflow registry. Nothing here is a hardcoded list of skills; a workflow
//      that is inactive, unknown or disabled by the deployment is never offered.
//   2. The trace back from a Work session to the Inbox item it came from. An
//      Execute task Work session records its inbox item at creation; when the
//      session finishes, the item's execution row is closed with the same truth
//      instead of sitting `queued` forever.
//
// This module imports only repo/types/workflows so work.ts can use it without a
// circular import (inbox-outcomes.ts imports work.ts).

import { all, first, run, type Db } from './repo.ts';
import { json, nowIso } from './types.ts';
import { listWorkflows } from './workflows.ts';
import type { Principal } from './service.ts';

export const INBOX_WORK_MODES = Object.freeze(['execute', 'guided', 'explore'] as const);
export type InboxWorkMode = (typeof INBOX_WORK_MODES)[number];

export const WORK_MODE_LABELS: Record<InboxWorkMode, string> = {
  execute: 'Execute task',
  guided: 'Guided',
  explore: 'Explore',
};

export type InboxWorkOption = {
  id: string;
  kind: 'mode' | 'workflow';
  mode: InboxWorkMode;
  label: string;
  workflow?: 'artifact' | 'explore';
  skill?: string;
};

export function normalizeWorkMode(value: unknown): InboxWorkMode | null {
  const v = String(value ?? '').trim().toLowerCase();
  return (INBOX_WORK_MODES as readonly string[]).includes(v) ? (v as InboxWorkMode) : null;
}

/**
 * Build the option list from a workspace's installed-workflow catalog.
 *
 * Pure on purpose: the caller passes the rows `listWorkflows` already filters to
 * `active = 1`, and `exploreEnabled` reflects the deployment flag that also
 * guards POST /work, so the menu and the server agree on what can run.
 */
export function inboxWorkOptionsFrom(
  catalog: Array<{ skill?: string; label?: string; workflow?: string }> | null | undefined,
  opts: { exploreEnabled?: boolean } = {},
): InboxWorkOption[] {
  const exploreEnabled = opts.exploreEnabled !== false;
  const options: InboxWorkOption[] = [
    { id: 'execute', kind: 'mode', mode: 'execute', label: WORK_MODE_LABELS.execute },
    { id: 'guided', kind: 'mode', mode: 'guided', label: WORK_MODE_LABELS.guided },
  ];
  if (exploreEnabled) options.push({ id: 'explore', kind: 'mode', mode: 'explore', label: WORK_MODE_LABELS.explore });

  const seen = new Set<string>();
  for (const row of catalog || []) {
    const workflow = String(row?.workflow || '');
    if (workflow !== 'artifact' && workflow !== 'explore') continue;
    if (workflow === 'explore' && !exploreEnabled) continue;
    const skill = String(row?.skill || '').trim();
    if (!skill || seen.has(`${workflow}:${skill}`)) continue;
    seen.add(`${workflow}:${skill}`);
    options.push({
      id: `workflow:${workflow}:${skill}`,
      kind: 'workflow',
      mode: workflow === 'explore' ? 'explore' : 'guided',
      label: String(row?.label || skill),
      workflow,
      skill,
    });
  }
  return options;
}

/** The option list for this workspace (one query per request). */
export async function inboxWorkOptions(
  db: Db,
  principal: Principal,
  opts: { exploreEnabled?: boolean } = {},
): Promise<InboxWorkOption[]> {
  const catalog = await listWorkflows(db, principal);
  return inboxWorkOptionsFrom((catalog as any)?.workflows, opts);
}

/** Attach the options to one item's public projection. A read-only item offers none. */
export function withInboxWorkOptions<T extends { read_only?: boolean }>(
  item: T,
  options: InboxWorkOption[],
): T & { work_options: InboxWorkOption[] } {
  return { ...item, work_options: item?.read_only ? [] : options };
}

// ------------------------------------------------------- context for the handoff ---

export type InboxContextExtras = {
  links: Array<{ label: string; url: string }>;
  references: Array<{ kind: string; id: string }>;
  feedback: Array<{ tags: string[]; comment: string }>;
  relations: Array<{ relation: string; kind: string; id: string; title: string }>;
};

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

/**
 * Everything an Inbox item carries that is not already in the body: links, referenced
 * files/artifacts, the person's ratings on the item, and the objects it is related
 * to. Ids and retrieval routes only — bytes are never inlined.
 */
export async function inboxContextExtras(db: Db, principal: Principal, objectId: string): Promise<InboxContextExtras> {
  const row: any = await first(db,
    'SELECT data_json FROM obj_objects WHERE id = ? AND workspace_id = ?', objectId, principal.workspaceId);
  const data = json(row?.data_json, {});
  const details = data?.details && typeof data.details === 'object' ? data.details : {};

  const links: Array<{ label: string; url: string }> = [];
  for (const raw of [...(Array.isArray(details.links) ? details.links : []), ...(Array.isArray(data?.links) ? data.links : [])]) {
    const url = String(raw?.url || '').trim();
    if (url) links.push({ label: String(raw?.label || url), url });
  }

  // File / artifact references. Files land on Inbox items through details or a
  // top-level `file_ids` / `artifact_id`; both shapes are read defensively so the
  // handoff works the day the Files API starts attaching them.
  const references: Array<{ kind: string; id: string }> = [];
  const seenRefs = new Set<string>();
  const addRef = (kind: string, id: unknown) => {
    const value = String(id ?? '').trim();
    if (!value) return;
    const key = `${kind}:${value}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    references.push({ kind, id: value });
  };
  for (const id of stringList(data?.file_ids)) addRef('file', id);
  for (const id of stringList(details?.file_ids)) addRef('file', id);
  for (const id of stringList(data?.artifact_id)) addRef('artifact', id);
  for (const id of stringList(details?.artifact_id)) addRef('artifact', id);
  for (const raw of [...(Array.isArray(data?.references) ? data.references : []), ...(Array.isArray(details?.references) ? details.references : [])]) {
    if (typeof raw === 'string') addRef(/^file[_-]/i.test(raw) ? 'file' : 'artifact', raw);
    else if (raw && typeof raw === 'object') addRef(String(raw.kind || raw.type || 'file'), raw.id || raw.file_id || raw.artifact_id);
  }

  // The person's ratings on this item (feedback is an immutable object bound by
  // content hash; withdrawn and superseded rows do not count).
  const feedback: Array<{ tags: string[]; comment: string }> = [];
  const ratingRows: any[] = await all(db,
    `SELECT data_json FROM obj_objects
      WHERE workspace_id = ? AND kind = 'orbit.feedback_rating' AND deleted_at IS NULL
        AND json_extract(data_json, '$.target_object_id') = ?
      ORDER BY created_at ASC`, principal.workspaceId, objectId);
  for (const r of ratingRows) {
    const f = json(r?.data_json, {});
    if (f?.withdrawn === true || f?.superseded_by) continue;
    const tags = Array.isArray(f?.tags) ? f.tags.map(String) : [];
    const comment = String(f?.comment || '').trim();
    if (tags.length || comment) feedback.push({ tags, comment });
  }

  // Original relationships: what this item came from / points at (excluding the
  // moved_to link this handoff creates).
  const relRows: any[] = await all(db,
    `SELECT r.relation, r.from_object_id, r.to_object_id, o.id, o.kind, o.title
       FROM obj_relationships r
       JOIN obj_objects o ON o.id = CASE WHEN r.from_object_id = ? THEN r.to_object_id ELSE r.from_object_id END
      WHERE r.workspace_id = ? AND (r.from_object_id = ? OR r.to_object_id = ?)
        AND o.deleted_at IS NULL AND o.id != ?
      ORDER BY r.created_at ASC`,
    objectId, principal.workspaceId, objectId, objectId, objectId);
  const relations: Array<{ relation: string; kind: string; id: string; title: string }> = [];
  for (const r of relRows) {
    if (r.relation === 'moved_to' || r.relation === 'started_from') continue;
    if (r.kind === 'orbit.feedback_rating') continue;
    relations.push({ relation: String(r.relation || ''), kind: String(r.kind || ''), id: String(r.id), title: String(r.title || '') });
  }

  return { links, references, feedback, relations };
}

// --------------------------------------------------------- completion trace ---

/**
 * When an Inbox-born Work session finishes, close the item's execution row with
 * the same truth. Only the row created for that session is touched; a bounded
 * direct execution has its own verification path and is never rewritten here.
 */
export async function traceInboxWorkCompletion(db: Db, principal: Principal, session: any, state: string) {
  const d = session?.data || {};
  const auth = d.authorization && typeof d.authorization === 'object' ? d.authorization : null;
  if (!auth || auth.kind !== 'inbox_outcome' || !auth.inbox_item_id) return null;
  const sessionId = String(session?.externalId || session?.id || '');
  if (!sessionId || String(state || '') !== 'completed') return null;

  const at = nowIso();
  // State honesty (DESIGN §2.6): append the terminal truth to the item's
  // disposition only when a result was actually recorded. A session closed
  // without a result records "(no result)"; the base wording stays. This runs
  // even when there is no queued execution row to close (a `work` move already
  // marks its row succeeded at handoff).
  const produced = Boolean(d.result && typeof d.result === 'object' && !d.result.unclosed);
  const itemRow: any = await first(db,
    'SELECT data_json FROM obj_objects WHERE id = ? AND workspace_id = ?',
    auth.inbox_item_id, principal.workspaceId);
  if (itemRow) {
    const itemData = json(itemRow.data_json, {});
    const base = String(itemData.disposition || '').replace(/\s*\((completed|no result)\)\s*$/i, '').trim();
    if (base) {
      const disposition = `${base}${produced ? ' (completed)' : ' (no result)'}`;
      if (disposition !== itemData.disposition) {
        itemData.disposition = disposition;
        await run(db,
          'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
          JSON.stringify(itemData), at, auth.inbox_item_id, principal.workspaceId);
      }
    }
  }

  for (const outcome of ['execute', 'work'] as const) {
    const row: any = await first(db,
      `SELECT * FROM obj_inbox_executions
        WHERE workspace_id = ? AND object_id = ? AND outcome = ? AND status IN ('queued', 'running')`,
      principal.workspaceId, auth.inbox_item_id, outcome);
    if (!row) continue;
    const result = json(row.result_json, {});
    // Never close a row that belongs to a different session or a bounded action.
    if (String(result?.work_id || '') !== sessionId) continue;
    if (outcome === 'execute' && (row.bounded_action_json || row.action_id)) continue;
    await run(db,
      `UPDATE obj_inbox_executions SET status = 'succeeded', completed_at = ?, updated_at = ?,
          error = NULL, result_json = ?
        WHERE id = ? AND workspace_id = ?`,
      at, at, JSON.stringify({ ...result, completed_at: at, state: 'completed' }), row.id, principal.workspaceId);
    await run(db,
      `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
       VALUES (?, ?, ?, 'inbox.work_completed', ?, ?, ?)`,
      `event_inbox_work_done_${row.id}`, principal.workspaceId, auth.inbox_item_id, principal.id,
      JSON.stringify({ work_id: sessionId, execution_id: row.id, outcome }), at);
    return { executionId: row.id, outcome };
  }
  return null;
}
