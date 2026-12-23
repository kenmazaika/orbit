// Orbit Work — agent-led sessions that start from an observation and end in a result.
// Additive domain on the existing object model: sessions/messages/plans/interactions are
// obj_objects rows, execution is obj_agent_actions, and the bridge is the only consumer.

import { first, all, run, stmt, batch, type Db } from './repo.ts';
import { nowIso, uuid, json, clampText, LEASE_MS, MAX_ATTEMPTS } from './types.ts';
import { completeAction, addRelation, updateObject, recordEvent, getInboxItem, resolveArtifact, listObjects } from './service.ts';
import type { Principal } from './service.ts';
import { resolveWorkflow, listWorkflows } from './workflows.ts';
import { deriveWorkTitle, detectDictation } from './work-title.ts';
import { buildContextPack, ensureHandoffForWork } from './context.ts';
import { absoluteLink, requestOrigin } from './origin.ts';
import { resolveRef, isFilesError, getFile } from './files.ts';
import { buildWorkInputs, describeWorkInputs, workInputsView, type WorkInputs } from './work-inputs.ts';
import { recomputeFileRetention, reclassifyWorkSessionFiles, tempTtlFrom } from './files-retention.ts';
import { WORK_MODE_LABELS, inboxContextExtras, traceInboxWorkCompletion } from './inbox-routing.ts';
import { normalizeActionItems, actionItemCounts, type ActionItem } from './inbox-items.ts';
import {
  applyDispositions, defaultStatusFor, mergeItemProgress, scopeChanged, scopeHash, validateDispositions,
  validateItemResults, scopeHashInput, type ItemLedger,
} from './work-scope.ts';

export const WORK_KINDS = Object.freeze({
  session: 'orbit.work',
  message: 'orbit.work_message',
  plan: 'orbit.work_plan',
  interaction: 'orbit.work_interaction',
  brief: 'orbit.work_brief',
});

export const WORK_STATES = Object.freeze([
  'preparing', 'awaiting_direction', 'working', 'exploring', 'awaiting_feedback',
  'awaiting_authorization', 'awaiting_manual', 'blocked', 'completed', 'cancelled',
]);

// The general authoring default: the portable working-draft package ships in the
// bridge bundle, so a fresh install can draft without the operator's private
// blog-author. A workspace with no artifact workflow at all refuses cleanly
// instead of inventing a path it cannot execute.
export const DRAFT_DEFAULT_SKILL = 'working-draft';

export type DeliverTo = { kind: 'artifact' | 'session'; mode?: 'new' | 'existing'; artifact_id?: string | null; title?: string | null };

/** Normalise a Deliver-to selection. Unknown kinds collapse to null so a bad
 *  client value can never masquerade as a destination. */
export function normalizeDeliverTo(value: any): DeliverTo | null {
  if (!value || typeof value !== 'object') return null;
  const kind = value.kind === 'artifact' ? 'artifact' : (value.kind === 'session' ? 'session' : null);
  if (!kind) return null;
  if (kind === 'session') return { kind: 'session' };
  const artifactId = clean(value.artifact_id || value.artifactId || '', 120).trim() || null;
  const mode = value.mode === 'existing' || artifactId ? 'existing' : 'new';
  return {
    kind: 'artifact',
    mode,
    ...(mode === 'existing' && artifactId ? { artifact_id: artifactId } : {}),
    ...(value.title ? { title: clean(value.title, 160) } : {}),
  };
}

const ACTIVE_ACTION = ['pending', 'claimed', 'working', 'needs_input'];
const TERMINAL_ACTION = ['completed', 'failed', 'stale', 'cancelled'];
// A session may only claim to be live while some action can still make progress.
// These are the session states that assert exactly that.
const LIVE_WORK_STATES = ['preparing', 'working', 'exploring'];
const IN_FLIGHT_ACTION = ['claimed', 'working', 'needs_input'];

const ok = (data: any, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const bad = (code: string, status = 400, extra: any = {}) => ok({ error: code, ...extra }, status);

function parse(value: any, fallback: any = {}) {
  try { return typeof value === 'string' ? JSON.parse(value) : (value || fallback); } catch { return fallback; }
}

function clean(value: any, max = 20000) {
  return clampText(String(value ?? ''), max);
}

// A structured result must never reach the conversation as raw JSON. The bridge
// normally parses the model output before posting it, but an older adapter, a
// repair round, or a proxy can hand us a serialised object as the reply text.
// Unwrap it at this boundary so the human sees prose, not a payload.
function unwrapReply(value: any): string {
  const text = String(value ?? '').trim();
  if (!text.startsWith('{')) return text;
  const obj = parse(text, null);
  if (!obj || typeof obj !== 'object') return text;
  const innerReply = typeof obj.reply === 'string' ? obj.reply
    : (typeof obj.markdown === 'string' ? obj.markdown : '');
  if (!innerReply.trim()) return text;
  return innerReply.trim();
}

// Who the agent is working with. The bridge uses this to speak to the person in
// front of the product instead of a hard-coded name. Agent tokens resolve to the
// workspace owner; a user principal resolves to itself. Empty means "the user".
async function ownerName(db: Db, principal: Principal) {
  try {
    const self: any = principal.kind === 'user'
      ? await first(db, 'SELECT name FROM obj_users WHERE id = ?', principal.id)
      : null;
    const owner: any = self?.name ? self : await first(db,
      `SELECT u.name FROM obj_workspace_members m JOIN obj_users u ON u.id = m.user_id
        WHERE m.workspace_id = ?
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC
        LIMIT 1`, principal.workspaceId);
    return clean(owner?.name || '', 80).trim();
  } catch {
    // Identity tables are optional on legacy single-user installs. A missing name
    // must never break reading a Work session.
    return '';
  }
}

function workId() {
  return `work_${uuid().replace(/-/g, '').slice(0, 12)}`;
}

async function sessionRow(db: Db, principal: Principal, idOrExternal: string) {
  return first(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND (id = ? OR external_id = ? OR slug = ?) LIMIT 1`,
    principal.workspaceId, WORK_KINDS.session, idOrExternal, idOrExternal, idOrExternal);
}

function hydrate(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    externalId: row.external_id || row.slug || row.id,
    title: row.title,
    status: row.status,
    data: parse(row.data_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sessionView(row: any, awaitingReview = false) {
  const s = hydrate(row);
  if (!s) return null;
  const d = s.data;
  return {
    awaitingReview,
    id: s.externalId,
    objectId: s.id,
    title: s.title,
    goal: d.goal || '',
    state: d.state || 'preparing',
    mode: d.mode === 'explore' ? 'explore' : (d.mode === 'execute' ? 'execute' : 'guided'),
    workflow: d.workflow || null,
    exploreWorkflow: d.explore_workflow || null,
    deliverTo: normalizeDeliverTo(d.deliver_to),
    titleSource: d.title_source || null,
    originTextHash: d.origin_text_hash || null,
    dictation: d.dictation && typeof d.dictation === 'object' ? d.dictation : null,
    authorization: d.authorization && typeof d.authorization === 'object' ? d.authorization : null,
    pendingMode: d.pending_mode === 'explore' ? 'explore' : (d.pending_mode === 'guided' ? 'guided' : null),
    briefId: d.brief_id || null,
    playbook: d.playbook === 'editorial' ? 'editorial' : null,
    draft: d.draft && typeof d.draft === 'object' ? d.draft : null,
    draftError: d.draft_error && typeof d.draft_error === 'object' ? d.draft_error : null,
    attention: Boolean(d.attention),
    lastActivity: d.last_activity || s.updatedAt,
    genesis: d.genesis || null,
    planId: d.plan_id || null,
    activeActionId: d.active_action_id || null,
    feedbackPending: Boolean(d.feedback_pending),
    result: d.result || null,
    results: Array.isArray(d.results) ? d.results : [],
    // Per-item execution ledger (K09A): {[itemId]: {status, note?, at, actionId}}.
    itemResults: d.item_results && typeof d.item_results === 'object' && !Array.isArray(d.item_results) ? d.item_results : {},
    // D3b: schedules the bridge observed the agent change during an unapproved
    // plan turn. Shown beside the plan so the divergence is never silent.
    planSideEffects: d.plan_side_effects || null,
    autoCount: Number(d.auto_count || 0),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

async function touch(db: Db, session: any, patch: any) {
  const data = { ...(session.data || {}), ...patch, last_activity: nowIso() };
  await run(db,
    'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
    JSON.stringify(data), nowIso(), session.id);
  session.data = data;
  return data;
}

async function appendMessage(db: Db, principal: Principal, session: any, msg: {
  role: 'user' | 'agent' | 'system'; text: string; kind?: string;
  interactionId?: string | null; planId?: string | null; actionId?: string | null;
}) {
  const id = uuid();
  const at = nowIso();
  const text = clean(msg.text, 40000);
  const data = {
    session_id: session.id,
    role: msg.role,
    text,
    kind: msg.kind || 'message',
    interaction_id: msg.interactionId || null,
    plan_id: msg.planId || null,
    action_id: msg.actionId || null,
  };
  await run(db,
    `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    id, principal.workspaceId, WORK_KINDS.message, id, text.slice(0, 120) || '(message)',
    JSON.stringify(data), at, at, principal.id);
  await run(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 'belongs_to', '{}', ?)`, uuid(), principal.workspaceId, id, session.id, at);
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'work.message', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ message_id: id, role: msg.role, kind: data.kind }), at);
  return { id, ...data, createdAt: at };
}

async function messageRows(db: Db, principal: Principal, sessionId: string) {
  return all(db,
    `SELECT m.* FROM obj_objects m
       JOIN obj_relationships r ON r.from_object_id = m.id AND r.relation = 'belongs_to'
      WHERE m.workspace_id = ? AND m.kind = ? AND m.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY m.created_at ASC, m.id ASC`,
    principal.workspaceId, WORK_KINDS.message, sessionId);
}

async function planRows(db: Db, principal: Principal, sessionId: string) {
  return all(db,
    `SELECT p.* FROM obj_objects p
       JOIN obj_relationships r ON r.from_object_id = p.id AND r.relation = 'belongs_to'
      WHERE p.workspace_id = ? AND p.kind = ? AND p.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY p.created_at ASC`,
    principal.workspaceId, WORK_KINDS.plan, sessionId);
}

// ---- accepted plans that are still running (13e) ----------------------------
//
// A turn that arrives after a human accepted a plan is executing that plan. Told
// nothing, the domain treated any plan object in it as a fresh proposal: revision
// 1 was flipped to `superseded` with every step still `pending`, revision 2 landed
// `proposed`, and the turn's result was withheld as "awaiting approval" — the
// person who approved the plan got a second question and no evidence anything ran.

function planStepsOf(data: any): any[] {
  return Array.isArray(data?.steps) ? data.steps : [];
}

function stepKey(value: any) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.…:;]+$/, '');
}

function planTextKey(value: any) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** An accepted revision whose work is not finished: at least one step pending or
 *  active. Once every step is terminal the plan is spent and a new plan is a
 *  legitimate proposal, not progress on it. */
function planInProgress(data: any) {
  if (String(data?.status || '') !== 'accepted') return false;
  const steps = planStepsOf(data);
  return steps.some((s: any) => ['pending', 'active'].includes(String(s?.status || 'pending')));
}

/** The same plan said again: same step titles in the same order, and the same
 *  goal when the turn bothered to send one. A restatement carries no new decision,
 *  so it must not become a revision or move the approval gate. A plan with no
 *  steps is never evidence of a different plan. */
function planRestates(accepted: any, incoming: any) {
  const before = planStepsOf(accepted).map((s: any) => stepKey(s?.title));
  const after = planStepsOf(incoming).map((s: any) => stepKey(s?.title));
  if (!after.length) return true;
  if (before.length !== after.length) return false;
  if (before.some((t, i) => t !== after[i])) return false;
  const goal = planTextKey(incoming?.goal);
  return !goal || goal === planTextKey(accepted?.goal);
}

/** Fold the progress a restating turn reports into the accepted revision. Only
 *  forward movement is adopted: a turn that repeats `pending` cannot un-finish a
 *  step the accepted plan already shows as active or done. Items progress the
 *  same way (K09A): dispositions and prerequisites stay as approved. */
function applyPlanProgress(accepted: any, incoming: any) {
  const incomingSteps = planStepsOf(incoming);
  const steps = planStepsOf(accepted).map((s: any, i: number) => {
    const match = incomingSteps.find((x: any) => stepKey(x?.title) === stepKey(s?.title)) || incomingSteps[i];
    const next: any = { ...s };
    if (match) {
      const status = String(match.status || '');
      if (['active', 'done', 'blocked'].includes(status)) next.status = status;
      if (match.detail) next.detail = clean(String(match.detail), 2000);
    }
    return next;
  });
  const out: any = { ...accepted, steps };
  const acceptedItems = Array.isArray(accepted?.items) ? accepted.items : [];
  const incomingRaw = incoming && Array.isArray(incoming.items) ? incoming.items : null;
  if (acceptedItems.length && incomingRaw) {
    const normalized = normalizeActionItems(incomingRaw);
    if (normalized.ok) out.items = mergeItemProgress(acceptedItems, normalized.items);
  }
  if (incoming?.goal) out.goal = clean(String(incoming.goal), 2000);
  if (incoming?.rationale) out.rationale = clean(String(incoming.rationale), 4000);
  return out;
}

async function interactionRows(db: Db, principal: Principal, sessionId: string) {
  return all(db,
    `SELECT i.* FROM obj_objects i
       JOIN obj_relationships r ON r.from_object_id = i.id AND r.relation = 'belongs_to'
      WHERE i.workspace_id = ? AND i.kind = ? AND i.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY i.created_at ASC`,
    principal.workspaceId, WORK_KINDS.interaction, sessionId);
}

/** Sessions in this workspace with an open interaction, in one read. The index
 *  needs it to tell a delivered result from a genuine decision without a query
 *  per row. */
async function sessionsWithOpenInteraction(db: Db, principal: Principal) {
  const rows = await all(db,
    `SELECT DISTINCT r.to_object_id AS session_id
       FROM obj_objects i
       JOIN obj_relationships r ON r.from_object_id = i.id AND r.relation = 'belongs_to'
      WHERE i.workspace_id = ? AND i.kind = ? AND i.deleted_at IS NULL
        AND json_extract(i.data_json, '$.state') = 'open'`,
    principal.workspaceId, WORK_KINDS.interaction);
  return new Set(rows.map((r: any) => String(r.session_id)));
}

/** Delivered work vs. a required decision.
 *
 *  'awaiting_feedback' is the ordinary ending of a turn, and it covers two
 *  different situations: the agent handed over a result the person has not read
 *  yet, or it asked something only they can answer. The state alone cannot tell
 *  them apart — and labelling both "Needs your input" turned finished
 *  deliverables into obligations. The result and the interactions are already
 *  stored, so the distinction is derived on read rather than persisted:
 *
 *    - the session is awaiting feedback,
 *    - the latest turn stored a result (it is newer than every message, so no
 *      later turn has said anything else), and
 *    - no interaction is open (an open card is a real ask).
 *
 *  A genuine question always has an open interaction or a later message, so it
 *  keeps "Needs your input". Nothing is written: replying, resolving the card or
 *  delivering a newer turn flips this with no migration. */
function reviewReady(data: any, msgs: any[], hasOpenInteraction: boolean) {
  if (String(data?.state) !== 'awaiting_feedback') return false;
  if (hasOpenInteraction) return false;
  const result = data?.result;
  if (!result || typeof result !== 'object') return false;
  const at = Date.parse(String(result.at || ''));
  if (!Number.isFinite(at)) return false;
  for (const m of msgs || []) {
    const t = Date.parse(String(m?.createdAt || m?.created_at || ''));
    if (!Number.isFinite(t)) continue;
    // The person has spoken since this result, or a later turn said something
    // else: the delivered result is no longer the last word.
    if (m.role === 'user' ? t >= at : t > at) return false;
  }
  return true;
}


function modeOf(session: any) {
  return session?.data?.mode === 'explore' ? 'explore' : (session?.data?.mode === 'execute' ? 'execute' : 'guided');
}

async function briefRows(db: Db, principal: Principal, sessionId: string) {
  return all(db,
    `SELECT b.* FROM obj_objects b
       JOIN obj_relationships r ON r.from_object_id = b.id AND r.relation = 'belongs_to'
      WHERE b.workspace_id = ? AND b.kind = ? AND b.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY b.created_at ASC`,
    principal.workspaceId, WORK_KINDS.brief, sessionId);
}

function briefView(row: any) {
  const d = parse(row.data_json, {});
  return {
    id: row.external_id || row.id,
    objectId: row.id,
    revision: Number(d.revision || 1),
    content: d.content || {},
    createdAt: row.created_at,
  };
}

function listOf(value: any, maxItems = 20, maxLen = 500, objects = false) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value.slice(0, maxItems)) {
    if (item && typeof item === 'object') {
      const text = clean(item.text || item.value || item.label || '', maxLen);
      if (!text) continue;
      const status = ['established', 'tentative', 'rejected', 'hypothesis'].includes(item.status) ? item.status : 'established';
      out.push(objects ? { text, status } : text);
    } else {
      const text = clean(item, maxLen);
      if (text) out.push(text);
    }
  }
  return out;
}

function normalizeBrief(brief: any) {
  const b = brief && typeof brief === 'object' ? brief : {};
  // The editorial brief is the same object as before plus the fields an author
  // actually needs: who it is for, the central argument and the alternatives that
  // were rejected, what is in and out of scope, and the sources it rests on.
  // Everything is additive — an older brief keeps its exact shape.
  return {
    working_thesis: clean(b.working_thesis || b.emerging_thesis || b.thesis || '', 2000),
    tension: clean(b.tension || '', 2000),
    angle: clean(b.angle || b.current_direction || b.direction || '', 2000),
    audience: clean(b.audience || b.reader || b.readers || b.intended_audience || '', 2000),
    argument: clean(b.argument || b.central_argument || b.claim || '', 2000),
    evidence: listOf(b.evidence || b.context, 8, 400),
    decisions: listOf(b.decisions, 12, 400, true),
    unresolved: listOf(b.unresolved || b.open_questions || b.questions, 8, 400),
    not_pursuing: listOf(b.not_pursuing, 8, 400),
    reader_takeaway: clean(b.reader_takeaway || '', 2000),
    boundaries: listOf(b.boundaries || b.constraints, 8, 400),
    in_scope: listOf(b.in_scope || b.whats_in || b.includes, 12, 400),
    out_of_scope: listOf(b.out_of_scope || b.whats_out || b.excludes, 8, 400),
    alternatives: listOf(b.alternatives || b.angles_considered || b.options_considered, 8, 400),
    sources: listOf(b.sources || b.source_material, 12, 400),
    // The editorial-explorer contract from an installed explore skill: what the
    // piece is for, why now, and what the reader should be able to do after it.
    intended_outcome: clean(b.intended_outcome || b.outcome || '', 2000),
    motivation: clean(b.motivation || b.why_now || '', 2000),
    success_criteria: clean(b.success_criteria || b.success || '', 2000),
    supporting_material: listOf(b.supporting_material || b.material, 12, 400),
  };
}

async function saveBrief(db: Db, principal: Principal, session: any, brief: any) {
  const content = normalizeBrief(brief);
  const hash = await sha256Hex(JSON.stringify(content));
  const rows = await briefRows(db, principal, session.id);
  const latest = rows[rows.length - 1];
  if (latest) {
    const d = parse(latest.data_json, {});
    if (d.hash === hash) return briefView(latest);
  }
  const at = nowIso();
  const id = uuid();
  const revision = latest ? Number(parse(latest.data_json, {}).revision || rows.length) + 1 : 1;
  await run(db,
    `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    id, principal.workspaceId, WORK_KINDS.brief, id,
    content.working_thesis || content.tension || 'Working brief',
    JSON.stringify({ session_id: session.id, revision, content, hash }), at, at, principal.id);
  await run(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
    VALUES (?, ?, ?, ?, 'belongs_to', '{}', ?)`, uuid(), principal.workspaceId, id, session.id, at);
  if (latest) {
    await run(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
      VALUES (?, ?, ?, ?, 'supersedes', '{}', ?)`, uuid(), principal.workspaceId, id, latest.id, at);
  }
  await touch(db, session, { brief_id: id, brief_updated_at: at });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.brief', ?, ?, ?)`, uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ brief_id: id, revision }), at);
  return { id, objectId: id, revision, content, createdAt: at };
}

function planView(row: any, mode = 'guided') {
  const d = parse(row.data_json, {});
  const skill = d.skill || null;
  const deliverTo = normalizeDeliverTo(d.deliver_to);
  const items: ActionItem[] = Array.isArray(d.items) ? d.items : [];
  const counts = actionItemCounts(items);
  const status = d.status || 'proposed';
  return {
    id: row.external_id || row.id,
    objectId: row.id,
    revision: Number(d.revision || 1),
    goal: d.goal || '',
    rationale: d.rationale || '',
    status,
    steps: Array.isArray(d.steps) ? d.steps : [],
    // Structured scope (K09A, DESIGN §3.2). Empty for legacy plans; nothing in
    // the UI renders a checklist unless items are present.
    items,
    counts,
    source: d.items_source || 'plan',
    ...(status === 'accepted' && d.accepted_scope ? { acceptedScope: d.accepted_scope } : {}),
    skill,
    deliverTo,
    // Derived, never stored (DESIGN D2 §2.1): an ordinary guided plan that
    // declares neither a specialized skill nor a delivery destination runs with
    // the agent's normal capabilities and produces no Artifact.
    defaultAction: mode !== 'explore' && !skill && !deliverTo,
    createdAt: row.created_at,
  };
}

// ---- proposed plan: skill + destination ------------------------------------
// The plan object is the carrier for what the person can still change before
// approving: which authoring skill writes the deliverable, and where it lands.
// Both are optional; the defaults come from the installed workflow catalog.

async function artifactWorkflowResultKind(db: Db, principal: Principal, skill: string): Promise<string | null> {
  if (!skill) return null;
  const row: any = await first(db,
    `SELECT result_kind FROM obj_workflows WHERE workspace_id = ? AND skill = ? AND workflow = 'artifact' AND active = 1`,
    principal.workspaceId, skill);
  return row ? String(row.result_kind || 'other') : null;
}

const DEFAULT_DRAFT_DELIVER_TO: DeliverTo = { kind: 'artifact', mode: 'new' };

/** Resolve the plan's skill and destination against the installed catalog.
 *  An insecure/unknown skill is dropped (never stored as a plan choice), and the
 *  destination defaults to an artifact for drafting skills, session otherwise. */
async function planSelections(db: Db, principal: Principal, session: any, plan: any): Promise<{ skill: string | null; deliver_to: DeliverTo | null }> {
  const requestedSkill = clean(plan?.skill || '', 120).trim();
  let skill: string | null = null;
  if (requestedSkill) {
    const found = await resolveWorkflow(db, principal, requestedSkill, 'artifact');
    if (found) skill = found.skill;
  }
  if (!skill && modeOf(session) === 'explore') {
    // Editorial explore plans propose a drafting skill by default: the portable
    // default when installed, else the first installed authoring skill.
    const catalog = (await listWorkflows(db, principal, 'artifact')).workflows;
    skill = catalog.some((w: any) => w.skill === DRAFT_DEFAULT_SKILL)
      ? DRAFT_DEFAULT_SKILL
      : (catalog[0]?.skill || null);
  }
  const explicit = normalizeDeliverTo(plan?.deliver_to || plan?.deliverTo);
  let deliver_to: DeliverTo | null = explicit;
  if (!deliver_to) {
    const resultKind = skill ? await artifactWorkflowResultKind(db, principal, skill) : null;
    deliver_to = resultKind === 'revision' ? { ...DEFAULT_DRAFT_DELIVER_TO } : null;
  }
  if (deliver_to?.kind === 'artifact' && deliver_to.mode === 'existing') {
    const target = deliver_to.artifact_id ? await resolveArtifact(db, principal, String(deliver_to.artifact_id)) : null;
    if (!target) deliver_to = { kind: 'artifact', mode: 'new' };
    else deliver_to = { kind: 'artifact', mode: 'existing', artifact_id: String(deliver_to.artifact_id) };
  }
  return { skill, deliver_to };
}

/** Normalize the item list a proposed plan carries (K09A, DESIGN §3.4):
 *  explicit `plan.items` first, else the structured source items, keeping any
 *  item the prior revision had that this one omits (never silently dropped).
 *  Conditional items without a condition or prerequisite are coerced to included. */
function resolvePlanItems(session: any, plan: any, priorData: any): { items: ActionItem[]; items_source: 'plan' | 'inbox' } {
  const priorItems: ActionItem[] = Array.isArray(priorData?.items) ? priorData.items : [];
  // Ids an incoming list may depend on without restating them: the items this
  // revision omits are kept from the prior revision below, so a `requires`
  // pointing at one of them is still a real prerequisite (K15).
  const knownIds = new Set<string>(priorItems.map((p) => String(p?.id || '')).filter(Boolean));
  if (Array.isArray(plan?.items)) {
    for (const entry of plan.items) {
      const id = typeof (entry as any)?.id === 'string' ? (entry as any).id.trim() : '';
      if (id) knownIds.add(id);
    }
  }
  const normalized = normalizeActionItems(plan?.items, { knownIds });
  let items: ActionItem[] = normalized.ok ? normalized.items : [];
  let items_source: 'plan' | 'inbox' = 'plan';
  if (!items.length) {
    const sourceItems = Array.isArray(session?.data?.source_items) ? session.data.source_items : [];
    if (sourceItems.length) {
      const seeded = normalizeActionItems(sourceItems);
      if (seeded.ok && seeded.items.length) {
        // Inbox items carry no plan state of their own (DESIGN §3.2/§3.4): the
        // server decides disposition and status at seed time, while a proposed
        // `condition` (the agent's "hold this until…") and `requires` travel with
        // the item so Hold is available. An agent-authored disposition or status on
        // an Inbox item can never pre-exclude or pre-complete a plan item.
        items = seeded.items.map((seed) => ({ ...seed, disposition: 'included', status: 'pending' }));
        items_source = 'inbox';
      }
    }
  }
  if (priorItems.length) {
    const seen = new Set(items.map((i) => i.id));
    for (const prev of priorItems) {
      if (seen.has(prev.id)) continue;
      items.push({ ...prev });
      seen.add(prev.id);
    }
    if (!normalized.ok || !normalized.items.length) {
      if (!items_source || items_source === 'plan') items_source = priorData?.items_source === 'inbox' ? 'inbox' : items_source;
    }
  }
  // A restated item that omits a field does not erase it (K17-O1, K17-D1): the gate
  // (condition / requires), the group and the detail from the prior revision — or,
  // for a first revision, from the Inbox source items — stay unless this revision
  // states its own. A restated item that quietly lost its condition came back
  // unholdable (accept refused with conditional_requires_condition), and one that
  // lost its group lost the batch's readable grouping. This is the same rule the
  // omitted-item carry-over above already applies.
  {
    const carry = new Map<string, ActionItem>();
    const sourceItems = Array.isArray(session?.data?.source_items) ? session.data.source_items : [];
    if (sourceItems.length) {
      const seededSource = normalizeActionItems(sourceItems);
      for (const s of seededSource.items) carry.set(s.id, s);
    }
    for (const p of priorItems) carry.set(p.id, p); // the latest revision wins
    if (carry.size) {
      items = items.map((item) => {
        const prev = carry.get(item.id);
        if (!prev) return item;
        const out: ActionItem = { ...item };
        if (!out.group && prev.group) out.group = prev.group;
        if (!out.detail && prev.detail) out.detail = prev.detail;
        if (!out.condition && prev.condition) out.condition = prev.condition;
        if (!(out.requires && out.requires.length) && prev.requires && prev.requires.length) out.requires = [...prev.requires];
        return out;
      });
    }
  }
  items = items.map((item) => {
    const out: ActionItem = { ...item };
    let disposition = out.disposition || 'included';
    if (disposition === 'conditional' && !out.condition && !(out.requires && out.requires.length)) disposition = 'included';
    out.disposition = disposition;
    if (!out.status) out.status = defaultStatusFor(disposition);
    return out;
  });
  return { items, items_source };
}

async function saveProposedPlan(db: Db, principal: Principal, session: any, row: any, plan: any, opts: { status?: string } = {}) {
  const priorPlans = await planRows(db, principal, row.id);
  const revision = priorPlans.length ? Number(parse(priorPlans[priorPlans.length - 1].data_json, {}).revision || priorPlans.length) + 1 : 1;
  if (priorPlans.length) {
    await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
      JSON.stringify({ ...parse(priorPlans[priorPlans.length - 1].data_json, {}), status: 'superseded' }),
      nowIso(), priorPlans[priorPlans.length - 1].id);
  }
  const selections = await planSelections(db, principal, session, plan);
  const priorData = priorPlans.length ? parse(priorPlans[priorPlans.length - 1].data_json, {}) : null;
  const scope = resolvePlanItems(session, plan, priorData);
  const pid = uuid();
  const at = nowIso();
  const steps = Array.isArray(plan.steps) ? plan.steps.slice(0, 20).map((s: any, i: number) => ({
    id: String(s.id || `s${i + 1}`),
    title: clean(s.title || s.step || '', 300),
    detail: clean(s.detail || s.description || '', 2000),
    status: ['pending', 'active', 'done', 'blocked'].includes(String(s.status)) ? String(s.status) : 'pending',
  })) : [];
  await batch(db, [
    stmt(db,
      `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      pid, principal.workspaceId, WORK_KINDS.plan, pid,
      clean(plan.goal || row.title, 160),
      JSON.stringify({
        session_id: row.id, revision, goal: clean(plan.goal || '', 2000), rationale: clean(plan.rationale || '', 4000),
        steps, status: opts.status || 'proposed',
        // Additive scope keys: legacy plans with no items keep their old shape.
        ...(scope.items.length ? { items: scope.items, items_source: scope.items_source } : {}),
        skill: selections.skill, deliver_to: selections.deliver_to,
      }),
      at, at, principal.id),
    stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
      VALUES (?, ?, ?, ?, 'belongs_to', '{}', ?)`, uuid(), principal.workspaceId, pid, row.id, at),
  ]);
  if (priorPlans.length) {
    await run(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
      VALUES (?, ?, ?, ?, 'supersedes', '{}', ?)`, uuid(), principal.workspaceId, pid, priorPlans[priorPlans.length - 1].id, at);
  }
  return pid;
}

export async function patchWorkPlan(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row) as any;
  const plans = await planRows(db, principal, row.id);
  const plan = plans[plans.length - 1];
  if (!plan) return { error: 'no_plan' as const };
  const d = parse(plan.data_json, {});
  if (String(d.status || '') !== 'proposed') return { error: 'plan_not_proposed' as const, status: d.status || null };
  const next: any = { ...d };
  if (input && input.skill !== undefined) {
    const skill = clean(input.skill || '', 120).trim();
    if (skill) {
      const found = await resolveWorkflow(db, principal, skill, 'artifact');
      if (!found) return { error: 'invalid_workflow' as const };
      next.skill = found.skill;
    } else next.skill = null;
  }
  if (input && (input.deliver_to !== undefined || input.deliverTo !== undefined)) {
    const wanted = normalizeDeliverTo(input.deliver_to !== undefined ? input.deliver_to : input.deliverTo);
    if (wanted?.kind === 'artifact' && wanted.mode === 'existing') {
      const target = wanted.artifact_id ? await resolveArtifact(db, principal, String(wanted.artifact_id)) : null;
      if (!target) return { error: 'invalid_destination' as const };
    }
    next.deliver_to = wanted;
  }
  await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
    JSON.stringify(next), nowIso(), plan.id);
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.plan_selections', ?, ?, ?)`,
    uuid(), principal.workspaceId, row.id, principal.id,
    JSON.stringify({ plan_id: plan.external_id || plan.id, skill: next.skill || null, deliver_to: next.deliver_to || null }), nowIso());
  return { ok: true, plan: planView({ ...plan, data_json: JSON.stringify(next) }, modeOf(session)) };
}

function interactionView(row: any) {
  const d = parse(row.data_json, {});
  return {
    id: row.external_id || row.id,
    objectId: row.id,
    type: d.type || 'collaboration',
    prompt: d.prompt || '',
    context: d.context || '',
    options: Array.isArray(d.options) ? d.options : [],
    state: d.state || 'open',
    response: d.response || null,
    payload: d.payload || null,
    createdAt: row.created_at,
  };
}

function messageView(row: any) {
  const d = parse(row.data_json, {});
  return {
    id: row.external_id || row.id,
    role: d.role || 'system',
    text: d.text || '',
    kind: d.kind || 'message',
    interactionId: d.interaction_id || null,
    planId: d.plan_id || null,
    actionId: d.action_id || null,
    createdAt: row.created_at,
  };
}

function actionView(row: any) {
  if (!row) return null;
  const input = parse(row.input_json, {});
  return {
    id: row.id, status: row.status, action: row.action,
    mode: input.mode || null, reply: row.reply || '', error: row.error || null,
    // Additive: a draft action is a distinct kind of execute step, and the pane
    // says "writing the draft" instead of "working" because of it.
    kind: input.draft === true ? 'draft' : null,
    workflow: input.workflow || row.workflow || null,
    createdAt: row.created_at, claimedAt: row.started_at || null, completedAt: row.completed_at || null,
    attempts: Number(row.attempts || 0), maxAttempts: Number(row.max_attempts || 3),
    nextAttemptAt: row.next_attempt_at || null,
  };
}

async function actionsFor(db: Db, principal: Principal, sessionId: string) {
  return all(db,
    `SELECT * FROM obj_agent_actions WHERE workspace_id = ? AND object_id = ?
      ORDER BY created_at DESC, rowid DESC`, principal.workspaceId, sessionId);
}

async function createAction(db: Db, principal: Principal, session: any, mode: 'plan' | 'execute' | 'explore', input: any, idem: string, actionWorkflow?: string | null) {
  // A closed session must never gain new work, including from continuation or feedback.
  if (['completed', 'cancelled'].includes(String(session.data?.state))) return null;
  const actionId = uuid();
  const at = nowIso();
  // A draft step names the skill that will write it. Every other step inherits the
  // session's workflow, so the column keeps meaning "what ran this turn".
  const workflow = actionWorkflow === undefined ? (session.data?.workflow || null) : (actionWorkflow || null);
  try {
    await run(db,
      `INSERT INTO obj_agent_actions
        (id, workspace_id, object_id, agent, action, status, idempotency_key, input_json, created_at, request_kind, workflow)
       VALUES (?, ?, ?, 'openclaw', ?, 'pending', ?, ?, ?, 'work', ?)`,
      actionId, principal.workspaceId, session.id, `work.${mode}`,
      `${session.externalId}:${mode}:${idem}`,
      JSON.stringify({ mode, ...input, workflow }), at,
      workflow);
  } catch (error: any) {
    if (/UNIQUE|constraint/i.test(String(error?.message))) {
      const existing: any = await first(db,
        'SELECT id FROM obj_agent_actions WHERE workspace_id = ? AND idempotency_key = ?',
        principal.workspaceId, `${session.externalId}:${mode}:${idem}`);
      return existing?.id || null;
    }
    throw error;
  }
  await touch(db, session, {
    active_action_id: actionId,
    state: mode === 'plan' ? 'preparing' : (mode === 'explore' ? 'exploring' : 'working'),
    attention: false,
  });
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'work.action', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ action_id: actionId, mode, workflow }), at);
  // Automatic linking: a work action that names its target artifact ties the
  // exploration record to it. No artifact id, no link.
  const targetArtifact = String(input?.artifact_id || input?.artifactId || '');
  if (targetArtifact) {
    await ensureHandoffForWork(db, principal, targetArtifact, session.externalId || session.id);
  }
  return actionId;
}

// ---------------------------------------------------------------- services ---

// ----------------------------------------------------- artifact identity ---
// A Work session may start from an artifact ("Work on this"). In that case the
// deliverable belongs to the source artifact unless the caller explicitly asks
// for a separate one. These two reads are the single source of truth used by the
// object-write routes, so identity does not depend on the model remembering to
// revise instead of create.
export async function resolveWorkGenesisArtifact(db: Db, principal: Principal, sessionRef: string) {
  const ref = String(sessionRef || '').trim();
  if (!ref) return null;
  const row: any = await first(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND (id = ? OR external_id = ? OR slug = ?) LIMIT 1`,
    principal.workspaceId, WORK_KINDS.session, ref, ref, ref);
  if (!row) return null;
  const data = parse(row.data_json, {});
  const genesis = data.genesis && typeof data.genesis === 'object' ? data.genesis : null;
  if (!genesis || String(genesis.type || '') !== 'artifact') return null;
  const hint = String(genesis.artifact_id || genesis.ref || '').trim();
  if (!hint) return null;
  const artifact = await resolveArtifact(db, principal, hint);
  if (!artifact) return null;
  return { session: hydrate(row), artifact };
}

// The revision endpoints are the last gate. A client that skipped the create
// contract must not attach a Work turn's document to a sibling artifact: it may
// write to the genesis artifact, or to an artifact it explicitly created as a
// separate deliverable (marked at creation).
export async function workArtifactIdentityConflict(
  db: Db, principal: Principal, sessionRef: string, artifactRef: string,
) {
  const genesis = await resolveWorkGenesisArtifact(db, principal, sessionRef);
  if (!genesis) return null;
  const target = await resolveArtifact(db, principal, String(artifactRef || ''));
  if (!target) return null;
  const sameObject = target.id === genesis.artifact.id;
  const sameExternal = Boolean(target.externalId && genesis.artifact.externalId
    && target.externalId === genesis.artifact.externalId);
  if (sameObject || sameExternal) return null;
  if (target.data && target.data.separate === true) return null;
  return {
    artifactId: genesis.artifact.id,
    currentRevisionId: genesis.artifact.currentRevisionId || null,
  };
}

export async function createWork(db: Db, principal: Principal, input: any, ctx: { baseUrl?: string } = {}) {
  const genesis = input?.genesis && typeof input.genesis === 'object' ? input.genesis : null;
  const message = clean(input?.message || '', 20000).trim();
  if (!genesis && !message) return { error: 'genesis_or_message_required' as const };

  const idem = String(input?.idempotencyKey || '').trim();
  if (idem) {
    const hit: any = await first(db, 'SELECT v FROM obj_meta WHERE k = ?', `work_create:${principal.workspaceId}:${idem}`);
    if (hit?.v) {
      const existing = await sessionRow(db, principal, String(hit.v));
      if (existing) return { work: sessionView(existing), duplicate: true };
    }
  }

  // A folder is an explicit input (ARCHITECTURE.md §4.6.1): resolve it against
  // the live tree, walk it once and record the manifest. Starting Work never
  // writes to the folder — the live folder stays exactly as the person left it.
  const baseUrl = String(ctx.baseUrl || '').trim();
  let folderInput: { folder_id: string; name: string; path: string } | null = null;
  let folderInputs: WorkInputs | null = null;
  if (genesis && String(genesis.type || '') === 'folder') {
    const folderRef = String(genesis.ref || genesis.folder_id || input?.folder_id || '').trim();
    if (!folderRef) return { error: 'folder_required' as const };
    const resolved: any = await resolveRef(db, principal, { ref: folderRef, kind: 'folder' });
    if (isFilesError(resolved)) {
      if (resolved.error === 'not_found') return { error: 'folder_not_found' as const };
      if (resolved.error === 'ambiguous') return { error: 'ambiguous_folder' as const, candidates: (resolved as any).candidates };
      return { error: String(resolved.error) as any };
    }
    const built = await buildWorkInputs(db, principal, { folderIds: [resolved.id] });
    if ('error' in built) return { error: built.error as any };
    folderInputs = built.inputs;
    folderInput = {
      folder_id: folderInputs.folders[0].folder_id,
      name: folderInputs.folders[0].name,
      path: folderInputs.folders[0].path,
    };
  }

  const externalId = workId();
  const explicitTitle = clean(input?.title || genesis?.title || (folderInput ? folderInput.name : ''), 160).trim();
  const titleSource: 'explicit' | 'derived' = explicitTitle ? 'explicit' : 'derived';
  // A short, meaningful title is derived from the original submission; the
  // submission itself stays verbatim in the genesis message and origin hash.
  const title = explicitTitle || clean(deriveWorkTitle(message || String(genesis?.summary || genesis?.title || folderInput?.name || '')), 80) || 'Work session';
  const at = nowIso();
  const snapshot = folderInputs
    ? describeWorkInputs(folderInputs, { origin: baseUrl })
    : (genesis ? clean(genesis.snapshot || genesis.content || '', 60000) : '');
  const mode: 'explore' | 'guided' | 'execute' = input?.mode === 'explore' ? 'explore' : (input?.mode === 'execute' ? 'execute' : 'guided');
  const deliverToInput = normalizeDeliverTo(input?.deliver_to || input?.deliverTo);
  // A workflow is an installed skill name; it must exist in the synchronized
  // catalog for this workspace and match the mode's workflow type.
  const workflowInput = clean(input?.workflow || '', 120).trim();
  const workflowRow = workflowInput
    ? await resolveWorkflow(db, principal, workflowInput, mode === 'explore' ? 'explore' : 'artifact')
    : null;
  if (workflowInput && !workflowRow) return { error: 'invalid_workflow' as const };
  // The editorial playbook is a property of how the session talks, not a second
  // engine: the editorial explore skill implies it, and a caller may declare it.
  // Nothing here depends on it — it only lets the prompt and the pane say what
  // kind of conversation this is.
  const playbook = input?.playbook === 'editorial' || (workflowRow && /editorial/i.test(workflowRow.skill))
    ? 'editorial' : null;
  // Resolve the genesis artifact at session creation. This records a stable
  // target id and the revision the session started from, so later writes do not
  // depend on the caller re-sending the right reference.
  const genesisRef = String(genesis?.artifact_id || input?.artifact_id || genesis?.ref || genesis?.slug || '').trim();
  const genesisArtifact = genesis && String(genesis.type || '') === 'artifact' && genesisRef
    ? await resolveArtifact(db, principal, genesisRef)
    : null;
  const genesisUrl = folderInput
    ? absoluteLink(baseUrl, `/files/${folderInput.folder_id}`)
    : String(genesis?.url || '');
  // Conservative dictation inference. Only a hint (stored on the session so the
  // prompt and the transcript view can use it); the text itself is untouched.
  const dictation = detectDictation(message);
  const authorization = input?.authorization && typeof input.authorization === 'object'
    ? input.authorization
    : { kind: 'human_start', at };
  const data = {
    goal: clean(input?.goal || genesis?.summary || message, 4000),
    mode,
    playbook,
    workflow: workflowRow ? workflowRow.skill : null,
    explore_workflow: mode === 'explore' && workflowRow ? workflowRow.skill : null,
    deliver_to: deliverToInput || null,
    title_source: titleSource,
    origin_text_hash: message ? await sha256Hex(message) : null,
    dictation: dictation.likely ? { likely: true, score: dictation.score, signals: dictation.signals } : { likely: false },
    authorization,
    state: mode === 'explore' ? 'exploring' : (mode === 'execute' ? 'working' : 'preparing'),
    genesis: genesis ? {
      type: folderInput ? 'folder' : String(genesis.type || 'note'),
      ref: folderInput ? folderInput.folder_id : String(genesis.ref || genesis.slug || ''),
      title: folderInput ? folderInput.name : String(genesis.title || title),
      url: genesisUrl,
      snapshot,
      snapshot_hash: await sha256Hex(snapshot),
      captured_at: at,
      ...(folderInput ? {
        folder_id: folderInput.folder_id,
        folder_path: folderInput.path,
        folder_files: folderInputs!.manifest.length,
        manifest_hash: folderInputs!.manifest_hash,
      } : {}),
      ...(genesisArtifact ? {
        artifact_id: genesisArtifact.id,
        base_revision_id: genesisArtifact.currentRevisionId || null,
      } : {}),
      // The human-facing origin card (DESIGN D1 §1.1). Additive: older sessions
      // have no origin and render their genesis note as an expandable legacy
      // disclosure. The model-facing snapshot above is unchanged by this block.
      ...(genesis.origin && typeof genesis.origin === 'object' ? { origin: genesis.origin } : {}),
    } : { type: 'blank', ref: '', title, url: '', snapshot: message, snapshot_hash: await sha256Hex(message), captured_at: at },
    // Structured source scope, so a later plan can seed from it even when the
    // planner omits `items` (K09A reads these; additive and optional).
    ...(Array.isArray(input?.source_items) ? { source_items: input.source_items } : {}),
    ...(input?.source_kind ? { source_kind: String(input.source_kind) } : {}),
    // Explicit inputs: the manifest recorded at creation; frozen at execution
    // start (first claimed work.* action) by freezeWorkInputs in claimAction.
    inputs: folderInputs || null,
    outputs: [],
    plan_id: null,
    active_action_id: null,
    feedback_pending: false,
    attention: true,
    result: null,
    last_activity: at,
  };

  await batch(db, [
    stmt(db,
      `INSERT INTO obj_objects (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      uuid(), principal.workspaceId, WORK_KINDS.session, externalId, externalId, title,
      JSON.stringify(data), at, at, principal.id),
  ]);

  const row = await sessionRow(db, principal, externalId);
  if (!row) return { error: 'create_failed' as const };
  const session = hydrate(row);
  // Files recorded in the initial input manifest are pinned while the session is live.
  await reclassifyWorkSessionFiles(db, principal.workspaceId, data, null);
  // The genesis message is the first user turn.
  if (message || genesis) {
    await appendMessage(db, principal, session, {
      role: genesis && !message ? 'system' : 'user',
      text: message || String(genesis?.start_text || '').trim() || `Started from: ${genesis?.title || genesis?.ref || 'source'}`,
      kind: 'genesis',
    });
  }
  if (mode === 'explore') await createAction(db, principal, session, 'explore', { reason: 'genesis', artifact_id: genesisArtifact?.id || undefined }, idem || uuid());
  else if (mode === 'execute') await createAction(db, principal, session, 'execute', { reason: 'genesis', mode: 'execute', artifact_id: genesisArtifact?.id || undefined, deliver_to: deliverToInput || undefined }, idem || uuid(), workflowRow?.skill || undefined);
  else await createAction(db, principal, session, 'plan', { reason: 'genesis', artifact_id: genesisArtifact?.id || undefined }, idem || uuid());
  if (idem) await run(db, 'INSERT OR REPLACE INTO obj_meta (k, v) VALUES (?, ?)', `work_create:${principal.workspaceId}:${idem}`, externalId);
  const fresh = await sessionRow(db, principal, externalId);
  return { work: sessionView(fresh) };
}

async function sha256Hex(text: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------- reconciliation ------
// A Work session is only honest while an action can still make progress: it is
// queued, a live lease says an agent is running it, or a retry is scheduled.
// When none of those hold, the newest action already explains what happened and
// the session must say so instead of showing "Working" for ever. This is derived
// entirely from existing state (session data + action rows/leases/tokens); it
// never invents a result, never records success, and never retries on its own.

/** True while a lease is recent enough that a slow heartbeat is still plausible. */
function claimIsLive(action: any, at = Date.now()) {
  const lease = Date.parse(String(action?.lease_expires_at || ''));
  return Number.isFinite(lease) && lease + LEASE_MS > at;
}

function actionViable(action: any, at = Date.now()) {
  const status = String(action?.status || '');
  if (status === 'pending') return true;
  if (IN_FLIGHT_ACTION.includes(status)) return claimIsLive(action, at);
  if (status === 'stale') {
    // A stale action below the attempt cap has a retry coming. Above the cap it
    // can never be claimed again, so it is terminal in effect.
    return Number(action?.attempts || 0) < Number(action?.max_attempts || MAX_ATTEMPTS);
  }
  return false;
}

/** Compare-and-set on the session's state string, so concurrent readers settle once. */
async function casSessionState(db: Db, id: string, expectedState: string, data: any) {
  const res = await run(db,
    `UPDATE obj_objects SET data_json = ?, updated_at = ?
      WHERE id = ? AND json_extract(data_json, '$.state') = ?`,
    JSON.stringify(data), nowIso(), id, expectedState);
  return Number(res?.meta?.changes ?? res?.changes ?? 0) > 0;
}

// One reconciliation rule for every read surface and every terminal action path.
// Returns the settled session data when it moved the session, otherwise null.
export async function settleWorkSession(db: Db, principal: Principal, sessionId: string) {
  const row = await sessionRow(db, principal, sessionId);
  if (!row) return null;
  const session = hydrate(row) as any;
  const state = String(session.data.state || '');
  if (!LIVE_WORK_STATES.includes(state)) return null;

  const actions = await actionsFor(db, principal, row.id);
  if (!actions.length) return null;              // session still being created
  const at = Date.now();
  if (actions.some((a) => actionViable(a, at))) return null;

  const newest = actions[0];
  const status = String(newest.status || '');
  const attempts = Number(newest.attempts || 0);
  const maxAttempts = Number(newest.max_attempts || MAX_ATTEMPTS);
  const running = IN_FLIGHT_ACTION.includes(status);   // dead claim: no result, no live lease
  const exhausted = status === 'stale' && attempts >= maxAttempts;

  // Cancellation is owned by cancel/close/mode-switch, which write the session
  // themselves. Never reinterpret a cancelled action as a failure.
  if (status === 'cancelled') return null;

  if (status === 'completed') {
    // The agent reported and its result was applied, but nothing was scheduled
    // next. Only a guided run can be stranded like that; explore and preparing
    // have their own steady state. Same rule as the successful-result handler:
    // no action means the ball is back with the person.
    if (state !== 'working') return null;
    const settled = {
      ...session.data, state: 'awaiting_feedback', attention: true,
      active_action_id: null, last_activity: nowIso(),
    };
    return (await casSessionState(db, row.id, state, settled)) ? settled : null;
  }

  // Anything else that cannot progress: an outright failure, a retry that has
  // exhausted its attempts, or a worker that vanished mid-step.
  if (status !== 'failed' && !exhausted && !running) return null;

  const queuedMode = Boolean(session.data.pending_mode);
  const queuedFeedback = Boolean(session.data.feedback_pending);
  const reason = String(newest.error || '').trim();
  // A draft step that died is not an ordinary failure: the person explicitly asked
  // for a document, and nothing was published. Say that, and leave a retry marker
  // the pane can act on, instead of the generic "check the current state".
  const draftStep = parse(newest.input_json, {}).draft === true;
  if (draftStep) {
    const text = 'Writing the draft did not finish, so no artifact was created and nothing was published. '
      + 'This Work is still open and the brief is unchanged — start the draft again when you are ready.'
      + (reason ? `\n\nLast error: ${reason}` : '');
    const settled: any = {
      ...session.data, state: 'blocked', attention: true, active_action_id: null,
      feedback_pending: false, last_activity: nowIso(),
      draft_error: { code: 'agent_failed', workflow: parse(newest.input_json, {}).workflow || null, at: nowIso(), message: 'Writing the draft did not finish.' },
    };
    if (settled.pending_mode) { settled.pending_mode = null; settled.pending_mode_at = null; }
    if (!(await casSessionState(db, row.id, state, settled))) return null;
    await appendMessage(db, principal, session, { role: 'system', kind: 'draft_failed', text });
    await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
      VALUES (?, ?, ?, 'work.draft_failed', ?, ?, ?)`,
      uuid(), principal.workspaceId, session.id, principal.id,
      JSON.stringify({
        action_id: newest.id, action: newest.action || null, status,
        attempts, max_attempts: maxAttempts, reason: reason || null,
      }), nowIso());
    return settled;
  }
  const lead = running
    ? 'Orbit lost contact with the agent after this step started'
    : 'The agent stopped before reporting a result';
  const text = `${lead} (${newest.action || 'work'}, attempt ${attempts || 1} of ${maxAttempts}). `
    + 'Orbit cannot confirm whether that step completed, so it will not retry automatically. '
    + 'Check the current state, then reply here to start a new step.'
    + (queuedMode ? '\n\nThe queued mode switch was not applied.' : '')
    + (queuedFeedback ? '\n\nYour queued message was not applied; send it again when you are ready.' : '')
    + (reason ? `\n\nLast error: ${reason}` : '');

  const settled: any = {
    ...session.data, state: 'blocked', attention: true, active_action_id: null,
    feedback_pending: false, last_activity: nowIso(),
  };
  if (settled.pending_mode) { settled.pending_mode = null; settled.pending_mode_at = null; }
  if (!(await casSessionState(db, row.id, state, settled))) return null;  // another reader got there first

  await appendMessage(db, principal, session, { role: 'system', kind: 'action_failed', text });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.action_failed', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({
      action_id: newest.id, action: newest.action || null, status,
      attempts, max_attempts: maxAttempts, outcome: 'unknown',
    }), nowIso());
  return settled;
}

export async function listWork(db: Db, principal: Principal) {
  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT 100`, principal.workspaceId, WORK_KINDS.session);
  // One read for the whole index: a session with an open interaction is waiting
  // on a decision, whatever its stored result says.
  const openInteractions = await sessionsWithOpenInteraction(db, principal);
  const out = [];
  for (const original of rows) {
    let row = original;
    // Self-heal the index: a stranded session must show its real state here, not
    // only after somebody opens it. Terminal/awaiting rows need no work.
    if (LIVE_WORK_STATES.includes(String(parse(row.data_json, {}).state || ''))) {
      const settled = await settleWorkSession(db, principal, row.id);
      if (settled) row = { ...row, data_json: JSON.stringify(settled), updated_at: settled.last_activity };
    }
    const view: any = sessionView(row);
    const msgs = (await messageRows(db, principal, row.id)).map(messageView);
    // Derived on read, never stored: the same session is delivered work here and
    // a required decision there, depending on what actually happened last.
    view.awaitingReview = reviewReady(view, msgs, openInteractions.has(String(row.id)));
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    out.push({ ...view, lastLine: last ? String(last.text).replace(/\s+/g, ' ').slice(0, 180) : '' });
  }
  return { work: out };
}

export async function getWork(db: Db, principal: Principal, id: string) {
  let row = await sessionRow(db, principal, id);
  if (!row) return null;
  // Reconcile before the view is built, so this response already tells the truth
  // instead of showing "Working" for one more poll.
  const settled = await settleWorkSession(db, principal, row.id);
  if (settled) row = { ...row, data_json: JSON.stringify(settled), updated_at: settled.last_activity };
  const session = hydrate(row);
  const messages = (await messageRows(db, principal, row.id)).map(messageView);
  const planMode = modeOf(session);
  const plans = (await planRows(db, principal, row.id)).map((p: any) => planView(p, planMode));
  const interactions = (await interactionRows(db, principal, row.id)).map(interactionView);
  // The detail and the index must agree about delivered work vs. a required
  // decision, so both derive it from the same stored result and open cards.
  const awaitingReview = reviewReady(session.data, messages, interactions.some((i) => i.state === 'open'));
  const actions = await actionsFor(db, principal, row.id);
  const active = actions.find((a) => ACTIVE_ACTION.includes(String(a.status)) && actionViable(a)) || null;
  const last = actions.find((a) => TERMINAL_ACTION.includes(String(a.status))) || null;
  const events = await all(db,
    `SELECT id, type, actor, payload_json, created_at FROM obj_events
      WHERE workspace_id = ? AND object_id = ? ORDER BY created_at ASC LIMIT 500`,
    principal.workspaceId, row.id);
  const currentPlan = session.data.plan_id
    ? plans.find((p) => p.objectId === session.data.plan_id || p.id === session.data.plan_id) || plans[plans.length - 1] || null
    : plans[plans.length - 1] || null;
  const briefs = (await briefRows(db, principal, row.id)).map(briefView);
  const currentBrief = session.data.brief_id
    ? briefs.find((b) => b.objectId === session.data.brief_id || b.id === session.data.brief_id) || briefs[briefs.length - 1] || null
    : briefs[briefs.length - 1] || null;
  // Guided continuity: if this session has an artifact handoff, expose the
  // same budgeted context pack the revision engine uses.
  const handoff = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = 'orbit.context_handoff'
       AND deleted_at IS NULL AND json_extract(data_json, '$.explore_session_id') = ?
     ORDER BY created_at DESC LIMIT 1`, principal.workspaceId, row.id);
  const handoffData = handoff ? parse(handoff.data_json, {}) : null;
  const contextPack = handoffData?.artifact_id
    ? await buildContextPack(db, principal, String(handoffData.artifact_id))
    : null;
  const inputs = await workInputsView(db, principal, session.data);
  const outputs = Array.isArray(session.data.outputs) ? session.data.outputs : [];
  return {
    work: sessionView(row, awaitingReview),
    owner: { name: await ownerName(db, principal) },
    messages,
    plans,
    currentPlan,
    brief: currentBrief,
    briefRevision: currentBrief ? currentBrief.revision : 0,
    interactions,
    activeAction: actionView(active),
    lastAction: actionView(last),
    events: events.map((e) => ({ id: e.id, type: e.type, actor: e.actor, payload: parse(e.payload_json, {}), createdAt: e.created_at })),
    contextPack,
    // §4.6: the recorded input snapshot (never the live folder) and the files
    // execution produced.
    inputs,
    outputs,
  };
}

/**
 * POST /work/:id/inputs — attach more folders/files to an existing session.
 *
 * Before execution starts the inputs are still open, so a later folder or file
 * can be added. Once frozen at the first dispatch the manifest is the record of
 * what the agent was given: attaching more is refused (`409 inputs_frozen`)
 * unless a human explicitly re-freezes while no action is running
 * (`409 action_active` otherwise). A re-freeze rebuilds the manifest from live
 * state and leaves `frozen_at` null so the next dispatch pins the new versions.
 */
export async function postWorkInputs(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row)!;
  if (['completed', 'cancelled'].includes(String(session.data.state))) return { error: 'work_closed' as const };
  const existing: WorkInputs | null = session.data.inputs && typeof session.data.inputs === 'object'
    ? (session.data.inputs as WorkInputs) : null;
  const addFolders = Array.isArray(input?.folder_ids)
    ? input.folder_ids.map((x: any) => String(x || '').trim()).filter(Boolean) : [];
  const addFiles = Array.isArray(input?.file_ids)
    ? input.file_ids.map((x: any) => String(x || '').trim()).filter(Boolean) : [];
  const refreeze = input?.refreeze === true;
  if (!addFolders.length && !addFiles.length && !refreeze) return { error: 'inputs_required' as const };
  if (existing?.frozen_at && !refreeze) return { error: 'inputs_frozen' as const, frozen_at: existing.frozen_at };
  if (existing?.frozen_at && refreeze) {
    if (principal.kind !== 'user') return { error: 'forbidden' as const };
    const actions = await actionsFor(db, principal, row.id);
    const active = actions.find((a: any) => ACTIVE_ACTION.includes(String(a.status)) && actionViable(a));
    if (active) return { error: 'action_active' as const, action_id: active.id };
  }

  const folderIds: string[] = [];
  for (const f of existing?.folders || []) if (f.folder_id) folderIds.push(String(f.folder_id));
  for (const ref of addFolders) {
    const resolved: any = await resolveRef(db, principal, { ref, kind: 'folder' });
    if (isFilesError(resolved)) {
      if (resolved.error === 'not_found') return { error: 'folder_not_found' as const };
      if (resolved.error === 'ambiguous') return { error: 'ambiguous_folder' as const, candidates: (resolved as any).candidates };
      return { error: String(resolved.error) as any };
    }
    folderIds.push(resolved.id);
  }
  const fileIds: string[] = [];
  for (const f of existing?.file_ids || []) fileIds.push(String(f));
  for (const ref of addFiles) {
    const resolved: any = await resolveRef(db, principal, { ref, kind: 'file' });
    if (isFilesError(resolved)) {
      if (resolved.error === 'not_found') return { error: 'file_not_found' as const };
      return { error: String(resolved.error) as any };
    }
    fileIds.push(resolved.id);
  }

  const built = await buildWorkInputs(db, principal, { folderIds, fileIds });
  if ('error' in built) return { error: built.error };
  const inputs: WorkInputs = { ...built.inputs, captured_at: nowIso(), frozen_at: null, frozen_by_action_id: null };
  await touch(db, session, { inputs });
  // Newly attached inputs are pinned by this session's manifest.
  await reclassifyWorkSessionFiles(db, principal.workspaceId, { inputs }, null);
  // The bridge builds its prompt from the session state, so a manifest change
  // after creation is recorded as a system note (the prompt's conversation
  // block) as well as in `inputs` — the agent reads pinned ids/versions, the
  // person sees what was attached.
  const lines = [
    `Inputs updated for this session (${inputs.folders.length} folder${inputs.folders.length === 1 ? '' : 's'}, ${inputs.manifest.length} file${inputs.manifest.length === 1 ? '' : 's'}, manifest sha256 ${inputs.manifest_hash}).`,
    ...inputs.folders.map((f) => `Folder: ${f.name} — ${f.path} (${f.folder_id})`),
    ...inputs.file_ids.map((f) => `File: ${f}`),
    'Pinned versions:',
    ...inputs.manifest.map((e) => `- ${e.path} · ${e.file_id} · ${e.version_id || '(no version)'}`),
    'These pinned versions are the input; the live folder may keep changing.',
  ];
  await appendMessage(db, principal, session, {
    role: 'system', kind: 'inputs', text: lines.join('\n').slice(0, 6000),
  });
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'work.inputs', ?, ?, ?)`,
    uuid(), principal.workspaceId, row.id, principal.id,
    JSON.stringify({
      added_folders: addFolders.length, added_files: addFiles.length,
      folders: inputs.folders.map((f) => f.folder_id),
      files: inputs.manifest.length, manifest_hash: inputs.manifest_hash,
      refrozen: Boolean(existing?.frozen_at),
    }), nowIso());
  return { ok: true, inputs: await workInputsView(db, principal, { inputs }) };
}

export async function postWorkMessage(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row);
  if (session.data.state === 'cancelled') return { error: 'cancelled' as const };
  const text = clean(input?.text || '', 20000).trim();
  if (!text) return { error: 'empty_message' as const };
  // A completed session is a milestone, not a locked door. Agents routinely end a turn
  // with the ball in the human's court ("changes are uncommitted — commit when you're
  // ready"), and a human replying to that is a decision to continue. Refusing it left a
  // composer that accepted typing and then failed with work_completed, with no way to
  // reopen anywhere in the UI. A stopped ('cancelled') session stays closed.
  let reopened = false;
  if (session.data.state === 'completed') {
    await touch(db, session, { state: 'awaiting_feedback', attention: false, feedback_pending: false });
    reopened = true;
  }
  const message = await appendMessage(db, principal, session, { role: 'user', text, kind: 'feedback' });

  const actions = await actionsFor(db, principal, row.id);
  // Only a live claim (or a retry that will actually run) counts as "busy". A
  // worker that stopped renewing its lease is not going to consume this message.
  const active = actions.find((a) =>
    (ACTIVE_ACTION.includes(String(a.status)) && actionViable(a))
    || (String(a.status) === 'stale' && actionViable(a))) || null;
  if (active) {
    // Honest queueing: the running tool call is not interrupted; this applies at its boundary.
    await touch(db, session, { feedback_pending: true, attention: true });
    return { message, queued: true, appliedAfter: active.id, reopened };
  }
  if (modeOf(session) === 'explore') {
    const actionId = await createAction(db, principal, session, 'explore', { reason: 'message', feedback: text }, uuid());
    return { message, actionId, queued: false, reopened };
  }
  // 'preparing' is the first thing a session created from Inbox sits in: no plan,
  // no action. Without it here, a human's first line was stored and then ignored —
  // no action, no reply, no error. 'working' with no active action is the old dead
  // state. A reply must revive either one.
  if (['preparing', 'awaiting_direction', 'awaiting_feedback', 'blocked', 'awaiting_authorization', 'awaiting_manual', 'working'].includes(session.data.state)) {
    // A guided session cannot execute honestly until the bridge has persisted a
    // plan AND the human accepted it. A message against a merely proposed plan is
    // feedback on that plan, so it re-plans instead of silently starting execution.
    const plans = await planRows(db, principal, row.id);
    const latestPlan = plans.length ? parse(plans[plans.length - 1].data_json, {}) : null;
    const planAccepted = String(latestPlan?.status || '') === 'accepted';
    const actionMode = session.data.plan_id && planAccepted ? 'execute' : 'plan';
    const actionId = await createAction(db, principal, session, actionMode, { reason: 'feedback', feedback: text }, uuid());
    if (!actionId) return { error: 'work_closed' as const };
    return { message, actionId, queued: false, reopened };
  }
  return { message, queued: false, reopened };
}

export async function acceptWorkPlan(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row) as any;
  if (session.data.state === 'cancelled') return { error: 'cancelled' as const };
  const plans = await planRows(db, principal, row.id);
  const plan = plans[plans.length - 1];
  if (!plan) return { error: 'no_plan' as const };
  const requested = String(input?.planId || '');
  if (requested && requested !== (plan.external_id || plan.id)) return { error: 'stale_plan' as const };
  const d = parse(plan.data_json, {});
  if (d.status === 'accepted') return { ok: true, duplicate: true };
  if (session.data.state !== 'awaiting_direction') return { error: 'invalid_state' as const, state: session.data.state };

  // Any late override from the approval request is applied to the plan first, and
  // then carried to the execution action so the agent actually receives it.
  const accepted: any = { ...d };
  if (input && input.skill !== undefined) {
    const skill = clean(input.skill || '', 120).trim();
    if (skill) {
      const found = await resolveWorkflow(db, principal, skill, 'artifact');
      if (!found) return { error: 'invalid_workflow' as const };
      accepted.skill = found.skill;
    } else accepted.skill = null;
  }
  if (input && (input.deliver_to !== undefined || input.deliverTo !== undefined)) {
    const wanted = normalizeDeliverTo(input.deliver_to !== undefined ? input.deliver_to : input.deliverTo);
    if (wanted?.kind === 'artifact' && wanted.mode === 'existing') {
      const target = wanted.artifact_id ? await resolveArtifact(db, principal, String(wanted.artifact_id)) : null;
      if (!target) return { error: 'invalid_destination' as const };
    }
    accepted.deliver_to = wanted;
  }
  // A stored plan may name a skill the catalog no longer installs (legacy). It is
  // never carried onto the action: an uninstalled skill is treated as no skill,
  // so ordinary execution runs with the agent's normal capabilities (§2.7).
  let acceptedSkill = clean(accepted.skill || '', 120).trim() || null;
  if (acceptedSkill) {
    const found = await resolveWorkflow(db, principal, acceptedSkill, 'artifact');
    if (found) acceptedSkill = found.skill;
    else { acceptedSkill = null; accepted.skill = null; }
  }
  const acceptedDeliverTo = normalizeDeliverTo(accepted.deliver_to);

  // Structured scope (K09A, DESIGN §3.6): the human's explicit dispositions are
  // validated against the plan's own item ids; when none are sent the plan's
  // proposed dispositions stand. An approval that leaves nothing to run is
  // refused rather than silently treated as done.
  const hasItems = Array.isArray(accepted.items) && accepted.items.length > 0;
  const acceptedItems: ActionItem[] = hasItems ? accepted.items.map((i: any) => ({ ...i })) : [];
  if (input && input.dispositions !== undefined && input.dispositions !== null) {
    if (!hasItems) return { error: 'invalid_disposition' as const };
    const validated = validateDispositions(acceptedItems, input.dispositions);
    if (!validated.ok) return validated;
    accepted.items = applyDispositions(acceptedItems, validated.dispositions);
  } else if (hasItems) {
    const counts = actionItemCounts(acceptedItems);
    if (counts.included + counts.conditional === 0) return { error: 'empty_scope' as const };
  }
  let acceptedScope: any = null;
  if (hasItems) {
    const scopeItems: ActionItem[] = accepted.items;
    const counts = actionItemCounts(scopeItems);
    acceptedScope = {
      plan_id: plan.external_id || plan.id,
      items: scopeItems,
      counts,
      hash: await scopeHash(scopeItems),
    };
    accepted.accepted_scope = acceptedScope;
  }

  // Accepting a revision retires the acceptance it replaces. A cover revision is
  // proposed while the accepted plan is still running (13e), so the old acceptance
  // is only spent here — by a human choosing the replacement, never by the turn
  // that proposed it.
  for (const other of plans.slice(0, -1)) {
    const od = parse(other.data_json, {});
    if (String(od.status) !== 'accepted') continue;
    await run(db,
      'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
      JSON.stringify({ ...od, status: 'superseded', superseded_by: plan.external_id || plan.id, superseded_at: nowIso() }),
      nowIso(), other.id);
  }

  await run(db,
    'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
    JSON.stringify({ ...accepted, status: 'accepted', accepted_at: nowIso() }), nowIso(), plan.id);
  // An Explore plan is a drafting plan: approval authorizes writing the document
  // with the chosen skill, delivered to the chosen destination.
  const isExplorePlan = modeOf(session) === 'explore';
  const brief = isExplorePlan ? await currentBrief(db, principal, session) : null;
  const actionInput: any = {
    reason: 'plan_accepted', planId: plan.external_id || plan.id,
    skill: acceptedSkill, deliver_to: acceptedDeliverTo,
  };
  if (acceptedScope) {
    // Belt-and-braces for dispatch: the approved scope travels on the action
    // itself as well as on the plan the prompt reads.
    actionInput.scope = { items: acceptedScope.items, counts: acceptedScope.counts, hash: acceptedScope.hash };
  }
  if (isExplorePlan) {
    Object.assign(actionInput, {
      draft: true,
      ...(brief ? { brief_id: brief.id, brief_revision: brief.revision, brief: brief.content } : {}),
      title: session.title,
    });
  }
  // The accepted skill is the only thing that may put a workflow on the action.
  // A default ordinary plan (no skill) passes null so createAction never inherits
  // a transcript/legacy workflow and the agent runs with its normal capabilities.
  const actionWorkflow = acceptedSkill || null;
  const actionId = await createAction(db, principal, session, 'execute', actionInput,
    String(input?.idempotencyKey || `accept:${plan.id}`),
    actionWorkflow);
  if (acceptedDeliverTo) await touch(db, session, { deliver_to: acceptedDeliverTo });
  await appendMessage(db, principal, session, {
    role: 'system', text: 'Plan accepted — work started.', kind: 'plan_accepted', planId: plan.external_id || plan.id,
  });
  return { ok: true, actionId };
}

export async function respondWorkInteraction(db: Db, principal: Principal, id: string, interactionId: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row);
  if (['completed', 'cancelled'].includes(String(session.data.state))) return { error: 'work_closed' as const };
  const rows = await interactionRows(db, principal, row.id);
  const target = rows.find((r) => (r.external_id || r.id) === interactionId || r.id === interactionId);
  if (!target) return { error: 'interaction_not_found' as const };
  const d = parse(target.data_json, {});
  if (d.state !== 'open') return { ok: true, duplicate: true, response: d.response || null };
  const response = {
    option: input?.option ? String(input.option) : null,
    text: clean(input?.text || '', 20000).trim() || null,
    at: nowIso(),
  };
  await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
    JSON.stringify({ ...d, state: 'answered', response }), nowIso(), target.id);
  await appendMessage(db, principal, session, {
    role: 'user', kind: 'interaction_response',
    text: response.text || `Chose: ${response.option || '(none)'}`,
    interactionId: target.external_id || target.id,
  });
  await touch(db, session, { attention: false, feedback_pending: true });
  // Answering an interaction always resumes the agent at a safe boundary.
  const actions = await actionsFor(db, principal, row.id);
  const active = actions.find((a) => ACTIVE_ACTION.includes(String(a.status))) || null;
  if (active) return { ok: true, queued: true, appliedAfter: active.id };
  const actionId = await createAction(db, principal, session, 'execute', {
    reason: 'interaction_response', interactionId: target.external_id || target.id,
    response: response.text || response.option,
  }, uuid());
  return { ok: true, actionId };
}

export async function cancelWork(db: Db, principal: Principal, id: string, env: any = null) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row);
  if (session.data.state === 'cancelled') return { ok: true, duplicate: true };
  await run(db,
    `UPDATE obj_agent_actions SET status = 'cancelled', completed_at = ?, lease_expires_at = NULL,
            claim_token = NULL, next_attempt_at = NULL
      WHERE workspace_id = ? AND object_id = ? AND status IN ('pending','claimed','working','needs_input')`,
    nowIso(), principal.workspaceId, row.id);
  await touch(db, session, { state: 'cancelled', active_action_id: null, attention: false, cancelled_at: nowIso() });
  await appendMessage(db, principal, session, { role: 'system', text: 'Work stopped.', kind: 'cancelled' });
  // The execution is over: files it pinned fall back to their own class (ARCHITECTURE §5.3).
  await reclassifyWorkSessionFiles(db, principal.workspaceId, session?.data, env);
  return { ok: true };
}

async function supersedeOpenInteractions(db: Db, principal: Principal, sessionId: string, note: string) {
  const rows = await interactionRows(db, principal, sessionId);
  for (const r of rows) {
    const d = parse(r.data_json, {});
    if (d.state !== 'open') continue;
    await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
      JSON.stringify({ ...d, state: 'superseded', response: { auto: true, note, at: nowIso() } }),
      nowIso(), r.id);
  }
}

// A human rename: the title is theirs from now on, and an agent refinement can
// never overwrite it (title_source 'explicit'). The original message is untouched.
export async function renameWorkTitle(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const title = clean(input?.title || '', 160).trim();
  if (!title) return { error: 'title_required' as const };
  const session = hydrate(row) as any;
  await run(db, 'UPDATE obj_objects SET title = ?, updated_at = ? WHERE id = ?', title, nowIso(), row.id);
  await touch(db, session, { title_source: 'explicit' });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.title_updated', ?, ?, ?)`,
    uuid(), principal.workspaceId, row.id, principal.id,
    JSON.stringify({ title, source: 'explicit' }), nowIso());
  return { ok: true, title };
}

export async function closeWork(db: Db, principal: Principal, id: string, env: any = null) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row);
  if (session.data.state === 'completed') return { ok: true, duplicate: true };
  if (session.data.state === 'cancelled') return { error: 'cancelled' as const };
  await run(db,
    `UPDATE obj_agent_actions SET status = 'cancelled', completed_at = ?, lease_expires_at = NULL,
            claim_token = NULL, next_attempt_at = NULL
      WHERE workspace_id = ? AND object_id = ? AND status IN ('pending','claimed','working','needs_input')`,
    nowIso(), principal.workspaceId, row.id);
  const result = session.data.result || {
    // No result was recorded: say so plainly. The old copy claimed "the work
    // is done", which was false for a session closed before anything ran.
    summary: 'Closed before a result was recorded.',
    unclosed: true,
    links: [], verified: [], remaining: '',
  };
  await touch(db, session, {
    state: 'completed', active_action_id: null, attention: false, feedback_pending: false,
    closed_at: nowIso(), result,
  });
  await supersedeOpenInteractions(db, principal, row.id, 'work closed');
  await appendMessage(db, principal, session, { role: 'system', text: 'Closed.', kind: 'closed' });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.closed', ?, '{}', ?)`, uuid(), principal.workspaceId, row.id, principal.id, nowIso());
  // An Inbox-born session closed without a result says so on its Inbox item too
  // (DESIGN §2.6): the disposition suffix becomes `(no result)`, never `(completed)`.
  const settled = hydrate(await sessionRow(db, principal, row.id));
  await traceInboxWorkCompletion(db, principal, settled, 'completed').catch(() => null);
  // The execution is over: files it pinned fall back to their own class (ARCHITECTURE §5.3).
  await reclassifyWorkSessionFiles(db, principal.workspaceId, session?.data, env);
  return { ok: true };
}

// ------------------------------------------------------------- modes ------

async function cancelPendingWorkActions(db: Db, principal: Principal, sessionId: string) {
  await run(db,
    `UPDATE obj_agent_actions SET status = 'cancelled', completed_at = ?, lease_expires_at = NULL,
            claim_token = NULL, next_attempt_at = NULL
      WHERE workspace_id = ? AND object_id = ? AND status = 'pending'`,
    nowIso(), principal.workspaceId, sessionId);
}

async function applyMode(db: Db, principal: Principal, session: any, target: 'guided' | 'explore', opts: any = {}) {
  const label = target === 'explore' ? 'Explore' : 'Guided';
  await touch(db, session, {
    mode: target, pending_mode: null, pending_mode_at: null, active_action_id: null,
    mode_updated_at: nowIso(), mode_idem: opts.idem || null, attention: false,
    // Guided always runs Default planning; keep the originate Explore workflow
    // for context and history, but never keep invoking an explore-only skill.
    ...(target === 'guided'
      ? { workflow: null, explore_workflow: session.data?.workflow || session.data?.explore_workflow || null }
      : {}),
  });
  await appendMessage(db, principal, session, {
    role: 'system', text: `Switched to ${label}.`, kind: 'mode_changed',
  });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.mode_changed', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ mode: target, from: opts.from || null, reason: opts.reason || 'user_switch' }), nowIso());
  const actions = await actionsFor(db, principal, session.id);
  const active = actions.find((a) => ACTIVE_ACTION.includes(String(a.status))) || null;
  if (target === 'guided') {
    if (!active) await createAction(db, principal, session, 'plan', { reason: opts.reason || 'mode_switch', brief: true }, opts.idem ? `${opts.idem}:plan` : uuid());
  } else {
    await touch(db, session, { state: 'exploring', feedback_pending: false });
  }
}

async function resolvePendingMode(db: Db, principal: Principal, sessionId: string) {
  const row = await sessionRow(db, principal, sessionId);
  if (!row) return null;
  const session = hydrate(row);
  const pending = session.data.pending_mode;
  if (!pending) return null;
  if (pending === modeOf(session)) { await touch(db, session, { pending_mode: null }); return null; }
  const actions = await actionsFor(db, principal, sessionId);
  if (actions.some((a) => ACTIVE_ACTION.includes(String(a.status)))) return null;
  await applyMode(db, principal, session, pending, { reason: 'pending_switch' });
  return pending;
}

export async function switchWorkMode(db: Db, principal: Principal, id: string, input: any) {
  const target = input?.mode === 'explore' ? 'explore' : (input?.mode === 'guided' ? 'guided' : null);
  if (!target) return { error: 'invalid_mode' as const };
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row);
  if (['completed', 'cancelled'].includes(String(session.data.state))) return { error: 'work_closed' as const };
  const current = modeOf(session);
  if (current === target) return { ok: true, mode: current, duplicate: true };
  const idem = String(input?.idempotencyKey || '');
  if (idem && session.data.mode_idem === idem) return { ok: true, mode: current, duplicate: true };

  const actions = await actionsFor(db, principal, row.id);
  const active = actions.find((a) => ACTIVE_ACTION.includes(String(a.status))) || null;
  if (active && String(active.status) !== 'pending') {
    await touch(db, session, {
      pending_mode: target, pending_mode_at: nowIso(), attention: true, mode_idem: idem || null,
    });
    await appendMessage(db, principal, session, {
      role: 'system',
      text: `Switch to ${target === 'explore' ? 'Explore' : 'Guided'} queued — applying after the current step.`,
      kind: 'mode_pending',
    });
    return { ok: true, mode: current, pendingMode: target, pending: true };
  }
  if (active) await cancelPendingWorkActions(db, principal, row.id);
  await applyMode(db, principal, session, target, { idem, from: current, reason: 'user_switch' });
  return { ok: true, mode: target };
}

export async function setWorkWorkflow(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row);
  if (['completed', 'cancelled'].includes(String(session.data.state))) return { error: 'work_closed' as const };
  if (modeOf(session) !== 'explore') return { error: 'workflow_only_in_explore' as const };

  const skill = clean(input?.workflow || '', 120).trim();
  if (!skill) {
    if (!session.data.workflow) return { ok: true, workflow: null, duplicate: true };
    await touch(db, session, { workflow: null, attention: false });
    await appendMessage(db, principal, session, {
      role: 'system', text: 'Workflow set to Default.', kind: 'workflow_changed',
    });
    return { ok: true, workflow: null };
  }
  if (session.data.workflow === skill) return { ok: true, workflow: skill, duplicate: true };
  const found = await resolveWorkflow(db, principal, skill, 'explore');
  if (!found) return { error: 'invalid_workflow' as const };

  await touch(db, session, { workflow: skill, explore_workflow: skill, attention: false });
  await appendMessage(db, principal, session, {
    role: 'system', text: `Workflow set to ${found.label}.`, kind: 'workflow_changed',
  });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.workflow_changed', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ workflow: skill, label: found.label }), nowIso());
  return { ok: true, workflow: skill, label: found.label };
}

// ------------------------------------------------------- editorial draft ------
// The explicit hand-off from an editorial Explore conversation to an authoring
// skill. Two reads and one write path:
//
//   draftOptions()  — what could be drafted and why not (the picker's truth)
//   startDraft()    — the person's explicit authorization, recorded
//
// Draft creation is not publication. The action carries `draft: true` to the
// bridge, which loads the chosen skill, writes from the brief carried in the
// action, and returns a document. The deliverable is an Orbit artifact inside
// the workspace; nothing is sent anywhere.

async function currentBrief(db: Db, principal: Principal, session: any) {
  const briefs = (await briefRows(db, principal, session.id)).map(briefView);
  if (!briefs.length) return null;
  const wanted = session.data?.brief_id;
  if (wanted) {
    const match = briefs.find((b: any) => b.objectId === wanted || b.id === wanted);
    if (match) return match;
  }
  return briefs[briefs.length - 1];
}

export async function draftOptions(db: Db, principal: Principal, id: string) {
  const row = await sessionRow(db, principal, id);
  if (!row) return null;
  const session = hydrate(row) as any;
  const state = String(session.data.state || '');
  const mode = modeOf(session);
  // Ordinary execution (guided, or execute) has no authoring-skill picker and no
  // destination picker: it runs with the agent's normal capabilities and creates
  // no Artifact (DESIGN D2 §2.2). Only Explore — or a plan that explicitly
  // declared a skill/destination — exposes the picker contents.
  const explore = mode === 'explore';
  const brief = await currentBrief(db, principal, session);
  const catalog = await listWorkflows(db, principal, 'artifact');
  const allSkills = catalog.workflows;
  const eligible = explore ? allSkills : [];
  const plans = await planRows(db, principal, row.id);
  const latestPlanRow = plans.length ? plans[plans.length - 1] : null;
  const latestPlan = latestPlanRow ? planView(latestPlanRow, mode) : null;
  const declaredSkill = latestPlan?.status === 'proposed' && latestPlan.skill
    && allSkills.some((w: any) => w.skill === latestPlan.skill)
    ? latestPlan.skill : null;
  // A stored plan whose skill is no longer installed is presented as the default
  // action (with a notice in the UI); it is never sent back on accept.
  const planSkillAvailable = !latestPlan?.skill || allSkills.some((w: any) => w.skill === latestPlan.skill);
  // An obsolete skill is presented as the default action, never as a choice.
  if (latestPlan && !planSkillAvailable) latestPlan.defaultAction = true;
  const defaultSkill = explore
    ? (declaredSkill
      || (eligible.some((w: any) => w.skill === DRAFT_DEFAULT_SKILL) ? DRAFT_DEFAULT_SKILL : (eligible[0]?.skill || null)))
    : (declaredSkill || null);
  const draft = session.data.draft && typeof session.data.draft === 'object' ? session.data.draft : null;
  const proposals = latestPlan?.status === 'proposed' ? latestPlan : null;
  const defaultDeliverTo = explore
    ? (normalizeDeliverTo(draft?.deliver_to)
      || normalizeDeliverTo(session.data.deliver_to)
      || (proposals?.deliverTo || null)
      || { kind: 'artifact' as const, mode: 'new' as const })
    : (proposals?.deliverTo || null);
  const showDestinations = explore || Boolean(proposals?.deliverTo);
  // Destination picker: the current session, a new Orbit artifact, or an existing
  // artifact in this workspace. Built from real rows, not a hardcoded list.
  const destinations: any[] = [];
  if (showDestinations) {
    const artifacts = (await listObjects(db, principal, { kind: 'orbit.artifact', limit: 50 })).objects || [];
    destinations.push(
      { kind: 'session', mode: 'session', label: 'This Work session' },
      { kind: 'artifact', mode: 'new', label: 'Orbit Artifact (new)' },
      ...artifacts.map((a: any) => ({
        kind: 'artifact', mode: 'existing', artifact_id: a.externalId || a.id,
        title: a.title, label: a.title || 'Untitled artifact',
      })),
    );
  }
  const actions = await actionsFor(db, principal, row.id);
  const busy = actions.find((a: any) => ACTIVE_ACTION.includes(String(a.status)) && actionViable(a)) || null;
  // One blocker at a time, in the order the person would hit it. The pane renders
  // the first true reason a draft cannot start, so a missing skill never hides
  // behind a missing brief.
  let blocker: string | null = null;
  if (state === 'cancelled') blocker = 'cancelled';
  else if (state === 'completed') blocker = draft?.artifact_id ? 'already_created' : 'already_closed';
  else if (!explore) blocker = 'not_explore';
  else if (!brief) blocker = 'brief_required';
  else if (!eligible.length) blocker = 'no_authoring_skill';
  else if (busy) blocker = 'busy';
  return {
    ok: true,
    canCreate: !blocker,
    blocker,
    state,
    eligible,
    skills: eligible,
    destinations,
    default: defaultSkill,
    defaultDeliverTo,
    planSkillAvailable,
    plan: proposals,
    brief,
    briefRevision: brief?.revision || 0,
    draft,
    draftError: session.data.draft_error || null,
    activeActionId: busy?.id || null,
  };
}

export async function startDraft(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row) as any;
  const state = String(session.data.state || '');
  if (state === 'cancelled') return { error: 'cancelled' as const };
  if (state === 'completed') {
    const done = session.data.draft && typeof session.data.draft === 'object' ? session.data.draft : null;
    if (done?.artifact_id) return { ok: true, duplicate: true, draft: done };
    return { error: 'work_closed' as const };
  }
  if (modeOf(session) !== 'explore') return { error: 'not_explore' as const };

  // The brief is the hand-off. Without one there is nothing to execute, and the
  // fix is to keep talking — never to draft from a half-formed conversation.
  const brief = await currentBrief(db, principal, session);
  if (!brief) return { error: 'brief_required' as const };

  const catalog = await listWorkflows(db, principal, 'artifact');
  const eligible = catalog.workflows;
  if (!eligible.length) return { error: 'no_authoring_skill' as const, eligible: [] };
  const plans = await planRows(db, principal, row.id);
  const latestPlan = plans.length ? planView(plans[plans.length - 1], modeOf(session)) : null;
  const proposedSkill = latestPlan?.status === 'proposed' ? latestPlan.skill : null;
  const requested = clean(input?.workflow || '', 120).trim();
  const skill = requested || (proposedSkill && eligible.some((w: any) => w.skill === proposedSkill) ? proposedSkill : null)
    || (eligible.some((w: any) => w.skill === DRAFT_DEFAULT_SKILL)
      ? DRAFT_DEFAULT_SKILL
      : String(eligible[0].skill));
  // Eligibility is the synchronized installed catalog, not a name the caller made
  // up. An uninstalled skill is a clean refusal that leaves the Work open.
  const found = await resolveWorkflow(db, principal, skill, 'artifact');
  if (!found) return { error: 'authoring_skill_unavailable' as const, skill, eligible: eligible.map((w: any) => w.skill) };

  // Destination: the caller's choice, else the proposed plan's choice, else the
  // session's, else a new Orbit artifact. An existing artifact must resolve in
  // this workspace — a destination is honoured, never silently dropped.
  const requestedDeliverTo = normalizeDeliverTo(input?.deliver_to || input?.deliverTo);
  const deliverTo = requestedDeliverTo
    || normalizeDeliverTo(session.data.draft?.deliver_to)
    || normalizeDeliverTo(session.data.deliver_to)
    || normalizeDeliverTo(latestPlan?.deliverTo)
    || { kind: 'artifact' as const, mode: 'new' as const };
  if (deliverTo.kind === 'artifact' && deliverTo.mode === 'existing') {
    const target = deliverTo.artifact_id ? await resolveArtifact(db, principal, String(deliverTo.artifact_id)) : null;
    if (!target) return { error: 'invalid_destination' as const };
  }

  const actions = await actionsFor(db, principal, row.id);
  const active = actions.find((a: any) => ACTIVE_ACTION.includes(String(a.status)) && actionViable(a)) || null;
  if (active) {
    const ai = parse(active.input_json, {});
    if (ai.draft === true) return { ok: true, duplicate: true, actionId: active.id };
    return { error: 'busy' as const, actionId: active.id };
  }

  // Duplicate clicks collapse onto one action: the default key is derived from the
  // content (brief revision + skill + attempt number), so two requests that race
  // compute the same key and the second resolves to the first action instead of
  // queueing a second draft. A deliberate retry after a failure gets attempt N+1,
  // which is a new action — and still the same artifact, because the bridge's
  // artifact id is derived from the session.
  const attempts = actions.filter((a: any) => parse(a.input_json, {}).draft === true).length;
  const idem = clean(input?.idempotencyKey || '', 120).trim() || `draft:${skill}:r${brief.revision}:${attempts + 1}`;
  const actionId = await createAction(db, principal, session, 'execute', {
    reason: 'create_draft',
    draft: true,
    brief_id: brief.id,
    brief_revision: brief.revision,
    // The brief travels with the action: the bridge does not need to be told, and
    // the person never copies context into a second conversation.
    brief: brief.content,
    title: session.title,
    deliver_to: deliverTo,
  }, idem, skill);
  if (!actionId) return { error: 'work_closed' as const };

  await touch(db, session, {
    draft: {
      workflow: skill,
      label: found.label || skill,
      brief_id: brief.id,
      brief_revision: brief.revision,
      action_id: actionId,
      deliver_to: deliverTo,
      authorized_at: nowIso(),
    },
    deliver_to: deliverTo,
    draft_error: null,
    attention: false,
  });
  await appendMessage(db, principal, session, {
    role: 'system', kind: 'draft_authorized',
    text: `Draft authorised with ${found.label || skill} — writing from the current brief (rev ${brief.revision}). Nothing is published.`,
  });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.draft_authorized', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ action_id: actionId, workflow: skill, brief_revision: brief.revision }), nowIso());
  return { ok: true, actionId, workflow: skill, label: found.label || skill, briefRevision: brief.revision };
}

/** Resolve a Work session by id / external id / slug inside this workspace. */
export async function findWorkSession(db: Db, principal: Principal, ref: string) {
  const key = String(ref || '').trim();
  if (!key) return null;
  const row = await sessionRow(db, principal, key);
  return row ? hydrate(row) : null;
}

export type WorkOutput = {
  file_id: string; path: string; filename: string;
  version_id: string | null; content_hash: string | null;
  size: number; mime: string; action_id: string | null; at: string;
};

/**
 * Record Orbit files as outputs of a Work session (ARCHITECTURE §4.6): they go
 * into `data.outputs` (never the input manifest), are linked to the session by
 * a `produced` relationship, and the file itself carries
 * `data_json.produced_by_work` so a file knows which session produced it.
 * Two callers share this: the agent-result path (`outputs.file_ids`) and a file
 * upload that names the session (`work_session_id` on the files API — how the
 * CLI links what it pushed during a Work turn). Returns the entries added, or
 * null when the session is not in this workspace.
 */
export async function recordWorkOutputs(
  db: Db, principal: Principal, sessionRef: string, files: any[],
  opts: { actionId?: string | null; env?: any } = {},
): Promise<WorkOutput[] | null> {
  const row = await sessionRow(db, principal, String(sessionRef || '').trim());
  if (!row) return null;
  const session = hydrate(row) as any;
  const prior: any[] = Array.isArray(session.data?.outputs) ? session.data.outputs : [];
  const seen = new Set(prior.map((o: any) => `${o.file_id}|${o.version_id || ''}`));
  const actionId = opts.actionId || null;
  const at = nowIso();
  const added: WorkOutput[] = [];
  for (const f of (Array.isArray(files) ? files : []).slice(0, 50)) {
    if (!f || !f.id) continue;
    const key = `${f.id}|${f.current_version_id || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({
      file_id: f.id, path: f.path, filename: f.filename,
      version_id: f.current_version_id || null, content_hash: f.content_hash || null,
      size: Number(f.size ?? 0), mime: f.mime || 'application/octet-stream',
      action_id: actionId, at,
    });
    // json_set keeps the rest of the file's data intact: only this key is ours.
    await run(db,
      `UPDATE obj_objects
          SET data_json = json_set(data_json, '$.produced_by_work', ?), updated_at = ?
        WHERE id = ? AND workspace_id = ? AND kind = ?`,
      session.externalId || session.id, at, f.id, principal.workspaceId, 'orbit.file');
    // An output of a live Work session is pinned (expires_at NULL) while the session
    // is active; when the session closes it falls back to temp (close + TTL).
    await recomputeFileRetention(db, principal.workspaceId, String(f.id), {
      now: at, tempTtlSeconds: tempTtlFrom(opts.env), activity: true,
    });
    await addRelation(db, principal, session.id, {
      toObjectId: f.id, relation: 'produced',
      metadata: {
        action_id: actionId, version_id: f.current_version_id || null,
        manifest_hash: session.data?.inputs?.manifest_hash || null,
      },
    });
  }
  if (!added.length) return added;
  await touch(db, session, { outputs: [...prior, ...added].slice(-100) });
  await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, ?, 'work.outputs', ?, ?, ?)`,
    uuid(), principal.workspaceId, session.id, principal.id,
    JSON.stringify({ action_id: actionId, file_ids: added.map((o) => o.file_id) }), at);
  return added;
}

// The bridge is the only caller. It has already parsed/validated the model output.
export async function applyAgentResult(db: Db, principal: Principal, id: string, input: any) {
  const row = await sessionRow(db, principal, id);
  if (!row) return { error: 'not_found' as const };
  const session = hydrate(row) as any;
  const actionId = String(input?.actionId || '');
  if (!actionId) {
    // Fencing (status, claim token, action↔session binding) is keyed by the action
    // id. A result without one cannot prove it belongs to this session, so once a
    // session has actions it is refused rather than allowed to publish unfenced.
    const existing = await actionsFor(db, principal, row.id);
    if (existing.length) return { error: 'action_required' as const };
  }
  const action: any = actionId
    ? await first(db, 'SELECT * FROM obj_agent_actions WHERE id = ? AND workspace_id = ?', actionId, principal.workspaceId)
    : null;
  if (action && action.object_id !== row.id) return { error: 'action_mismatch' as const };
  // Retries are normal at a network boundary. A completed action must not write again.
  if (action && String(action.status) === 'completed') return { ok: true, duplicate: true };
  // Fence stale workers before they can append messages or mutate session state.
  // completeAction validates this too, but doing it after persistence lets an
  // expired/reclaimed claim publish a result and even close newer work.
  if (action && !ACTIVE_ACTION.includes(String(action.status))) return { error: 'stale_action' as const };
  if (action?.claim_token && action.claim_token !== String(input?.token || '')) {
    return { error: 'claim_lost' as const };
  }
  if (['cancelled', 'completed'].includes(String(session.data.state))) return { error: 'work_closed' as const };

  const actionInput = action ? parse(action.input_json, {}) : {};
  const actionMode = actionInput.mode === 'explore' ? 'explore' : 'guided';
  const reply = clean(unwrapReply(input?.reply), 40000).trim();

  // The agent's first turn may replace a derived title with a short one. A human
  // rename (title_source 'explicit') is never overwritten; the original message
  // row is never touched.
  let titleAccepted: string | null = null;
  if (typeof input?.title === 'string' && String(session.data.title_source || 'derived') !== 'explicit') {
    const nextTitle = clean(input.title, 80).trim();
    if (nextTitle && nextTitle !== session.title) {
      titleAccepted = nextTitle;
      await run(db, 'UPDATE obj_objects SET title = ?, updated_at = ? WHERE id = ?', nextTitle, nowIso(), row.id);
      await touch(db, session, { title_source: 'agent' });
      await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
        VALUES (?, ?, ?, 'work.title_updated', ?, ?, ?)`,
        uuid(), principal.workspaceId, row.id, principal.id,
        JSON.stringify({ title: nextTitle, source: 'agent', action_id: actionId || null }), nowIso());
      row.title = nextTitle;
    }
  }

  if (actionMode === 'explore') {
    const hadFeedback = Boolean(session.data.feedback_pending);
    if (reply) {
      await appendMessage(db, principal, session, {
        role: 'agent', text: reply, kind: input?.plan ? 'plan' : 'explore', actionId: actionId || null,
      });
    }
    if (input?.brief && typeof input.brief === 'object') await saveBrief(db, principal, session, input.brief);
    // An editorial Explore turn may propose a plan. It is stored like a Guided
    // plan (one object per revision) and carries the drafting skill and delivery
    // destination, so the controls live on the plan and vanish everywhere else.
    const explorePlan = input?.plan && typeof input.plan === 'object' ? input.plan : null;
    if (explorePlan) {
      const planId = await saveProposedPlan(db, principal, session, row, explorePlan);
      await touch(db, session, {
        state: 'awaiting_direction', active_action_id: null, plan_id: planId,
        attention: true, feedback_pending: false,
      });
    } else {
      await touch(db, session, {
        state: 'exploring', active_action_id: null, attention: false, feedback_pending: false,
      });
    }
    if (actionId) {
      const done: any = await completeAction(db, principal, actionId, {
        reply, token: input?.token ? String(input.token) : undefined,
      });
      if (!done.ok && done.reason !== 'not_found') console.warn('work explore complete:', done.reason);
    }
    const switched = explorePlan ? null : await resolvePendingMode(db, principal, row.id);
    if (!switched && !explorePlan && hadFeedback) {
      const fresh = hydrate(await sessionRow(db, principal, row.id));
      if (modeOf(fresh) === 'explore') {
        await createAction(db, principal, fresh, 'explore', { reason: 'queued_feedback' }, uuid());
      }
    }
    const out = await getWork(db, principal, id);
    return { ok: true, work: out?.work, ...(titleAccepted ? { title: titleAccepted } : {}) };
  }

  const plan = input?.plan && typeof input.plan === 'object' ? input.plan : null;
  const interaction = input?.interaction && typeof input.interaction === 'object' ? input.interaction : null;
  const result = input?.result && typeof input.result === 'object' ? input.result : null;
  const nextState = WORK_STATES.includes(String(input?.state)) ? String(input.state) : null;
  // A turn that arrives while an accepted plan still has steps pending or active is
  // executing that plan. A plan object in it restates or revises the accepted
  // revision; it is never evidence that a new plan needs approving. (13e)
  const priorPlans = plan ? await planRows(db, principal, row.id) : [];
  const latestPlanRow = priorPlans.length ? priorPlans[priorPlans.length - 1] : null;
  const latestPlanData = latestPlanRow ? parse(latestPlanRow.data_json, {}) : null;
  const acceptedInProgress = Boolean(latestPlanData && planInProgress(latestPlanData));
  // Structured scope (K09A, DESIGN §3.4): a turn during an accepted plan may
  // restate it, report progress, or propose a materially different scope. Any
  // change to included/conditional ids, dispositions or prerequisites is a new
  // decision and is never folded into the acceptance silently.
  const incomingScopeItems: ActionItem[] = plan && Array.isArray(plan.items)
    ? (normalizeActionItems(plan.items).ok ? normalizeActionItems(plan.items).items : [])
    : [];
  const planScopeChange = acceptedInProgress && plan
    ? scopeChanged(Array.isArray(latestPlanData!.items) ? latestPlanData!.items : [], incomingScopeItems)
    : { changed: false, added: [] as string[], removed: [] as string[], changedIds: [] as string[] };
  const scopeRevises = Boolean(acceptedInProgress && plan && planScopeChange.changed);
  const planUpdatesAccepted = Boolean(acceptedInProgress && plan && !scopeRevises && planRestates(latestPlanData, plan));
  const planRevisesAccepted = Boolean(acceptedInProgress && plan && !planUpdatesAccepted);
  // A plan in this turn is a NEW revision (created below with status 'proposed').
  // Its arrival is an approval gate, never evidence that work happened: the agent
  // may declare any state it likes, and it may also co-deliver a `result`. Neither
  // can make an unapproved plan executed. See D3 in the clean-room report.
  //
  // The one exception is an accepted plan already in flight (13e): the person has
  // approved, so the turn's plan is progress on that acceptance, not a new gate.
  // Execute-mode sessions are explicit authorization to run: a plan they report
  // is progress, never an approval gate (D15).
  const proposesPlan = plan !== null && !acceptedInProgress && session.data.mode !== 'execute';
  // The bridge may observe the agent's scheduler during a plan turn. A schedule it
  // changed before a human approved is a divergence the product must surface, not
  // silently accept (D3b).
  const reportedSideEffects = input?.sideEffects && typeof input.sideEffects === 'object'
    ? input.sideEffects : null;
  const planSideEffects = reportedSideEffects && (Array.isArray(reportedSideEffects.added) || Array.isArray(reportedSideEffects.removed))
    ? { added: (reportedSideEffects.added || []).slice(0, 20), removed: (reportedSideEffects.removed || []).slice(0, 20) }
    : null;
  const hasPlanSideEffects = Boolean(planSideEffects && (planSideEffects.added.length || planSideEffects.removed.length));

  if (reply) {
    await appendMessage(db, principal, session, {
      role: 'agent', text: reply, kind: plan ? 'plan' : (result ? 'result' : 'message'), actionId: actionId || null,
    });
  }

  let planId = session.data.plan_id || null;
  if (plan) {
    if (acceptedInProgress) {
      // An accepted revision is never replaced by the turn that executes it. Progress
      // folds into it in place; a genuinely different plan becomes the next revision
      // with the accepted one left accepted until a human approves the replacement.
      // A material scope change is different again: the accepted scope is not
      // extended by a running turn, no progress is folded in, and the new scope is
      // proposed for a fresh human decision (K09A, DESIGN §3.4).
      if (!scopeRevises) {
        const merged = applyPlanProgress(latestPlanData, plan);
        await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
          JSON.stringify(merged), nowIso(), latestPlanRow!.id);
        planId = latestPlanRow!.external_id || latestPlanRow!.id;
        await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
          VALUES (?, ?, ?, 'work.plan_progress', ?, ?, ?)`,
          uuid(), principal.workspaceId, row.id, principal.id,
          JSON.stringify({
            action_id: actionId || null,
            plan_id: planId,
            revision: Number(latestPlanData?.revision || 1),
            revision_proposed: planRevisesAccepted,
          }), nowIso());
      }
      if (planRevisesAccepted) {
        const at = nowIso();
        const pid = uuid();
        const revision = Number(latestPlanData?.revision || 1) + 1;
        const steps = planStepsOf(plan).slice(0, 20).map((s: any, i: number) => ({
          id: String(s.id || `s${i + 1}`),
          title: clean(s.title || s.step || '', 300),
          detail: clean(s.detail || s.description || '', 2000),
          status: ['pending', 'active', 'done', 'blocked'].includes(String(s.status)) ? String(s.status) : 'pending',
        }));
        const planSel = await planSelections(db, principal, session, plan);
        const scope = resolvePlanItems(session, plan, latestPlanData);
        await batch(db, [
          stmt(db,
            `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
            pid, principal.workspaceId, WORK_KINDS.plan, pid,
            clean(plan.goal || row.title, 160),
            JSON.stringify({
              session_id: row.id, revision, goal: clean(plan.goal || '', 2000), rationale: clean(plan.rationale || '', 4000), steps, status: 'proposed',
              ...(scope.items.length ? { items: scope.items, items_source: scope.items_source } : {}),
              skill: planSel.skill, deliver_to: planSel.deliver_to,
            }),
            at, at, principal.id),
          stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
            VALUES (?, ?, ?, ?, 'belongs_to', '{}', ?)`, uuid(), principal.workspaceId, pid, row.id, at),
          stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
            VALUES (?, ?, ?, ?, 'supersedes', '{}', ?)`, uuid(), principal.workspaceId, pid, latestPlanRow!.id, at),
        ]);
        planId = pid;
        if (scopeRevises) {
          await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
            VALUES (?, ?, ?, 'work.scope_change', ?, ?, ?)`,
            uuid(), principal.workspaceId, row.id, principal.id,
            JSON.stringify({
              action_id: actionId || null,
              from: latestPlanRow!.external_id || latestPlanRow!.id,
              to: pid,
              added: planScopeChange.added,
              removed: planScopeChange.removed,
              changed: planScopeChange.changedIds,
            }), at);
          await appendMessage(db, principal, session, {
            role: 'system', kind: 'plan',
            text: 'Scope changed — review needed before this runs.',
          });
        }
      }
    } else {
      planId = await saveProposedPlan(db, principal, session, row, plan, {
        status: session.data.mode === 'execute' ? 'applied' : 'proposed',
      });
    }
  }

  let interactionId: string | null = null;
  if (interaction && interaction.prompt) {
    const iid = uuid();
    const at = nowIso();
    const type = ['collaboration', 'authorization', 'manual'].includes(String(interaction.type)) ? String(interaction.type) : 'collaboration';
    await batch(db, [
      stmt(db,
        `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        iid, principal.workspaceId, WORK_KINDS.interaction, iid,
        clean(interaction.prompt, 160),
        JSON.stringify({
          session_id: row.id, type, prompt: clean(interaction.prompt, 4000),
          context: clean(interaction.context || '', 8000),
          options: Array.isArray(interaction.options) ? interaction.options.slice(0, 8) : [],
          payload: interaction.payload || null, state: 'open', response: null,
        }), at, at, principal.id),
      stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
        VALUES (?, ?, ?, ?, 'belongs_to', '{}', ?)`, uuid(), principal.workspaceId, iid, row.id, at),
    ]);
    interactionId = iid;

    // A newer card supersedes an older open card with the same ask. Stale deploy
    // and citation cards were surviving every retry and stacking up in the UI.
    const priorInteractions = await interactionRows(db, principal, row.id);
    for (const r of priorInteractions) {
      if (r.id === iid) continue;
      const d = parse(r.data_json, {});
      if (d.state !== 'open' || String(d.type) !== type) continue;
      if (String(d.prompt || '') !== clean(interaction.prompt, 4000)) continue;
      await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
        JSON.stringify({ ...d, state: 'superseded', response: { auto: true, note: 'superseded by a newer card', at: nowIso() } }),
        nowIso(), r.id);
    }
  }

  const patch: any = { plan_id: planId, active_action_id: actionId || null };
  if (interactionId) {
    patch.attention = true;
    patch.state = ({ authorization: 'awaiting_authorization', manual: 'awaiting_manual' } as any)[String(interaction.type)] || 'awaiting_feedback';
  } else if (proposesPlan) {
    // The gate. A plan proposed in this turn has not been accepted by anyone, so
    // the session waits for a human — whatever state the agent declared and even
    // if the same turn carried a result. This is the D3 rule: a plan is never
    // evidence of execution.
    patch.state = 'awaiting_direction';
    patch.attention = true;
  } else if (planRevisesAccepted) {
    // A revision proposed on top of an accepted plan waits for the human, but the
    // accepted revision stays accepted: its result is recorded and its steps are
    // not orphaned. Accepting the revision retires the old acceptance. (13e)
    patch.state = 'awaiting_direction';
    patch.attention = true;
  } else if (nextState) {
    patch.state = nextState;
    patch.attention = !['working', 'completed', 'cancelled'].includes(nextState);
  } else {
    // Never leave a session in 'working' without an action. The default result is
    // an honest pause: the agent reported, and the ball is back with Ken.
    patch.state = 'awaiting_feedback';
    patch.attention = true;
  }
  if (hasPlanSideEffects) {
    // The bridge saw the agent's schedule change during an unapproved plan turn.
    // Store the divergence so the plan card can say what already happened, and keep
    // the ball with the human.
    patch.plan_side_effects = planSideEffects;
    patch.attention = true;
    await appendMessage(db, principal, session, {
      role: 'system', kind: 'plan_side_effects',
      text: `Before you approved the plan, the agent changed its own schedule (${[
        ...planSideEffects!.added.map((j: any) => `added ${j.name || j.id || j}`),
        ...planSideEffects!.removed.map((j: any) => `removed ${j.name || j.id || j}`),
      ].join('; ')}). Nothing in Orbit treats that as approved. Review it before you continue.`,
    });
  }
  if (['completed', 'cancelled'].includes(String(patch.state))) {
    patch.feedback_pending = false;
    await supersedeOpenInteractions(db, principal, row.id, 'work is terminal');
  }

  // Explicitly resolved cards stop being actionable.
  const resolvedIds = Array.isArray(input?.resolvedInteractionIds)
    ? input.resolvedInteractionIds.map((x: any) => String(x)).filter(Boolean).slice(0, 20) : [];
  if (resolvedIds.length) {
    const rows = await interactionRows(db, principal, row.id);
    for (const r of rows) {
      const rid = r.external_id || r.id;
      if (!resolvedIds.includes(rid) && !resolvedIds.includes(r.id)) continue;
      const d = parse(r.data_json, {});
      if (d.state !== 'open') continue;
      await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
        JSON.stringify({ ...d, state: 'answered', response: { auto: true, note: 'resolved by agent result', at: nowIso() } }),
        nowIso(), r.id);
    }
  }

  let resultWithheld = false;
  if (result) {
    const resultRow: any = {
      actionId: actionId || null,
      summary: clean(result.summary || '', 6000),
      links: Array.isArray(result.links) ? result.links.slice(0, 20) : [],
      artifactId: result.artifactId || null,
      commit: result.commit || null,
      verified: Array.isArray(result.verified) ? result.verified.slice(0, 20) : [],
      remaining: clean(result.remaining || '', 4000),
      at: nowIso(),
    };
    if (proposesPlan) {
      // The server refuses to treat a co-delivered result as execution of a plan
      // no human accepted. Keep it as a proposal-side note only; `results` (which
      // the UI and review surfaces read as what the agent did) stays untouched.
      patch.withheld_result = { ...resultRow, withheld: true, reason: 'plan_awaiting_approval' };
      resultWithheld = true;
      await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
        VALUES (?, ?, ?, 'work.result_withheld', ?, ?, ?)`,
        uuid(), principal.workspaceId, row.id, principal.id,
        JSON.stringify({ action_id: actionId || null, plan_id: planId, reason: 'plan_awaiting_approval' }), nowIso());
    } else {
      const prior = Array.isArray((session as any)?.data?.results) ? (session as any).data.results : [];
      patch.results = [...prior, resultRow].slice(-50);
      patch.result = resultRow; // backward-compatible latest
    }
    // Structured per-item results against the approved scope (K09A, DESIGN §3.6).
    // Only a human-accepted scope is enforced; a turn that proposed a plan (or a
    // material scope revision) has no authority to report items done.
    const rawItemResults = Array.isArray((result as any).items) ? (result as any).items : null;
    if (rawItemResults && !resultWithheld && !scopeRevises) {
      const allPlans = await planRows(db, principal, row.id);
      const acceptedRow = [...allPlans].reverse().find((p: any) => String(parse(p.data_json, {}).status || '') === 'accepted') || null;
      const ad = acceptedRow ? parse(acceptedRow.data_json, {}) : null;
      const scopeItems: ActionItem[] = ad?.accepted_scope?.items || (Array.isArray(ad?.items) ? ad.items : []);
      if (acceptedRow && ad && scopeItems.length) {
        const priorLedger: ItemLedger = session.data.item_results && typeof session.data.item_results === 'object' && !Array.isArray(session.data.item_results)
          ? session.data.item_results : {};
        const validated = validateItemResults(rawItemResults, scopeItems, priorLedger);
        const at = nowIso();
        const ledger: ItemLedger = validated.ledger;
        for (const entry of validated.accepted) {
          ledger[entry.id] = {
            ...(ledger[entry.id] || {}),
            status: entry.status,
            ...(entry.note ? { note: entry.note } : {}),
            at,
            actionId: actionId || null,
          };
        }
        const touched = validated.accepted.length > 0
          || validated.violations.some((v) => v.reason === 'excluded_executed' || v.reason === 'blocked_executed');
        if (touched) {
          const nextItems = scopeItems.map((item) => {
            const rowLedger = ledger[item.id];
            if (!rowLedger) return item;
            const out: ActionItem = { ...item };
            if (rowLedger.status === 'violation') {
              out.status_note = 'Reported as done although it was out of scope';
              return out;
            }
            if (item.status === 'done') return out; // done is sticky
            if (['done', 'failed', 'skipped'].includes(rowLedger.status)) out.status = rowLedger.status as any;
            if (rowLedger.note) out.status_note = rowLedger.note;
            return out;
          });
          const nextData: any = { ...ad, items: nextItems };
          if (ad.accepted_scope) nextData.accepted_scope = { ...ad.accepted_scope, items: nextItems };
          await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ?',
            JSON.stringify(nextData), at, acceptedRow.id);
        }
        let violationNoted = false;
        for (const v of validated.violations) {
          await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
            VALUES (?, ?, ?, 'work.scope_violation', ?, ?, ?)`,
            uuid(), principal.workspaceId, row.id, principal.id,
            JSON.stringify({
              id: v.id, reason: v.reason, ...(v.missing ? { missing: v.missing } : {}),
              action_id: actionId || null, plan_id: ad.accepted_scope?.plan_id || acceptedRow.external_id || acceptedRow.id,
            }), at);
          if ((v.reason === 'excluded_executed' || v.reason === 'blocked_executed') && !violationNoted) {
            violationNoted = true;
            await appendMessage(db, principal, session, {
              role: 'system', kind: 'scope_violation',
              text: 'Agent reported an excluded item as done — flagged for review.',
            });
          }
        }
        patch.item_results = ledger;
        resultRow.items = validated.accepted.map((e) => ({ id: e.id, status: e.status, ...(e.note ? { note: e.note } : {}) }));
      }
    }
    // A plan is evidence of a decision, never of execution. Nothing in this turn
    // advances it: only `acceptWorkPlan` (a signed-in human) sets `accepted`, and
    // that is the terminal plan status. Rows written `applied` by the old rule are
    // read as approved by the UI and are left untouched. (D3)
  }

  // Produced files: the agent names the Orbit files it wrote back (§4.6). They
  // are recorded as outputs — separate from the input manifest — and linked to
  // the session with a `produced` relationship. An unknown id is ignored rather
  // than failing the whole result.
  const outputRefs = Array.isArray(input?.outputs?.file_ids) ? input.outputs.file_ids : [];
  if (outputRefs.length) {
    const produced: any[] = [];
    for (const ref of outputRefs.slice(0, 50)) {
      const got: any = await getFile(db, principal, String(ref || '').trim());
      if (!got || isFilesError(got) || !got.file) continue;
      produced.push(got.file);
    }
    if (produced.length) {
      const added = await recordWorkOutputs(db, principal, row.id, produced, { actionId: actionId || null });
      if (added && added.length) {
        // Keep the pending patch in step with the row `recordWorkOutputs` just
        // wrote: `touch(db, session, patch)` below spreads this `session` copy,
        // so an absent `outputs` here would erase the link.
        const priorOut: any[] = Array.isArray((session as any).data?.outputs) ? (session as any).data.outputs : [];
        patch.outputs = [...priorOut, ...added].slice(-100);
      }
    }
  }

  // ---- delivery: create/revise the chosen destination, link, close ----------
  // A draft action (or any action that carries a Deliver-to selection) ends in a
  // destination, not in prose. The selection is honoured: a session destination
  // keeps the document in the conversation, an artifact destination requires the
  // artifact the person named (existing revised, or new created), and a missing
  // or wrong destination leaves the Work open and retryable instead of closing.
  const actionDeliverTo = normalizeDeliverTo(actionInput.deliver_to);
  const sessionDeliverTo = normalizeDeliverTo(session.data.deliver_to) || normalizeDeliverTo(input?.deliver_to);
  const isDraftAction = actionInput.draft === true;
  const deliverTo = actionDeliverTo || sessionDeliverTo || (isDraftAction ? { kind: 'artifact' as const, mode: 'new' as const } : null);
  if (isDraftAction || deliverTo) {
    const now = nowIso();
    // The skill actually used: an approved Explore plan stores it on the action
    // as `skill`, startDraft stores it as the action workflow and on session.draft.
    // Resolve its display label from the installed catalog so close-out names the
    // skill rather than showing a bare id (or nothing).
    const actionSkill = String(actionInput.skill || actionInput.workflow || session.data.draft?.workflow || '').trim();
    const skillRow = actionSkill && !session.data.draft?.label
      ? await resolveWorkflow(db, principal, actionSkill, 'artifact')
      : null;
    const workflowName = actionSkill;
    const workflowLabel = session.data.draft?.label || String(skillRow?.label || actionSkill || '');
    if (deliverTo?.kind === 'session') {
      // Delivered into this Work session: the document is the conversation. No
      // artifact is created or revised, and the session closes with the record.
      patch.draft = {
        workflow: workflowName,
        label: workflowLabel || null,
        brief_id: actionInput.brief_id || null,
        brief_revision: actionInput.brief_revision || null,
        deliver_to: deliverTo,
        delivered_to: 'session',
        created_at: now,
      };
      patch.deliver_to = deliverTo;
      patch.draft_error = null;
      patch.state = 'completed';
      patch.attention = false;
      patch.feedback_pending = false;
      patch.pending_mode = null;
      patch.pending_mode_at = null;
      patch.closed_at = now;
      patch.result = {
        ...(patch.result || {}),
        delivery: { confirmed: true, destination: 'session' },
        summary: (patch.result && patch.result.summary) || 'Delivered in this Work session.',
      };
      await supersedeOpenInteractions(db, principal, row.id, 'delivered in session; work closed');
      await run(db,
        `UPDATE obj_agent_actions SET status = 'cancelled', completed_at = ?, lease_expires_at = NULL,
                claim_token = NULL, next_attempt_at = NULL
          WHERE workspace_id = ? AND object_id = ? AND status = 'pending'`,
        now, principal.workspaceId, row.id);
      await appendMessage(db, principal, session, {
        role: 'system', kind: 'draft_created',
        text: 'Delivered in this Work session — nothing was created in Artifacts. Work closed.',
      });
      await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
        VALUES (?, ?, ?, 'work.draft_created', ?, ?, ?)`,
        uuid(), principal.workspaceId, session.id, principal.id,
        JSON.stringify({ action_id: actionId || null, workflow: patch.draft.workflow || null, destination: 'session' }), now);
      await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
        VALUES (?, ?, ?, 'work.closed', ?, '{}', ?)`,
        uuid(), principal.workspaceId, session.id, principal.id, now);
    } else {
      const delivery = result?.delivery && typeof result.delivery === 'object' ? result.delivery : null;
      const artifactRef = String(delivery?.artifactId || '').trim();
      let artifact = delivery?.confirmed === true && artifactRef
        ? await resolveArtifact(db, principal, artifactRef)
        : null;
      // An existing artifact destination is a contract: revising some other
      // artifact does not satisfy it.
      let destinationMismatch = false;
      if (artifact && deliverTo?.mode === 'existing' && deliverTo.artifact_id) {
        const wanted = await resolveArtifact(db, principal, String(deliverTo.artifact_id));
        if (!wanted || (wanted.id !== artifact.id && wanted.externalId !== artifact.externalId)) {
          destinationMismatch = true;
          artifact = null;
        }
      }
      if (artifact) {
        // Work → artifact linkage, explicit and readable: the session produced this
        // document. The artifact also carries the work_session_id set at creation.
        await addRelation(db, principal, row.id, {
          toObjectId: artifact.id,
          relation: 'produced',
          metadata: {
            workflow: workflowName || null,
            action_id: actionId || null,
            brief_revision: actionInput.brief_revision || null,
          },
        });
        patch.draft = {
          workflow: workflowName,
          label: workflowLabel || null,
          brief_id: actionInput.brief_id || null,
          brief_revision: actionInput.brief_revision || null,
          deliver_to: deliverTo || { kind: 'artifact', mode: 'new' },
          delivered_to: 'artifact',
          artifact_id: artifact.id,
          artifact_title: artifact.title,
          revision_id: delivery.revisionId || null,
          revision_number: delivery.number ?? null,
          created_at: now,
        };
        patch.deliver_to = deliverTo || { kind: 'artifact', mode: 'new' };
        patch.draft_error = null;
        // The lifecycle ends here: a delivered draft closes the Work. The artifact
        // remains in Artifacts for chat and revision.
        patch.state = 'completed';
        patch.attention = false;
        patch.feedback_pending = false;
        patch.pending_mode = null;
        patch.pending_mode_at = null;
        patch.closed_at = now;
        patch.result = {
          ...(patch.result || {}),
          artifactId: artifact.id,
          delivery: { confirmed: true, artifactId: artifact.id, revisionId: delivery.revisionId || null },
          summary: (patch.result && patch.result.summary) || `Draft created: ${artifact.title}`,
        };
        await supersedeOpenInteractions(db, principal, row.id, 'draft delivered; work closed');
        await run(db,
          `UPDATE obj_agent_actions SET status = 'cancelled', completed_at = ?, lease_expires_at = NULL,
                  claim_token = NULL, next_attempt_at = NULL
            WHERE workspace_id = ? AND object_id = ? AND status = 'pending'`,
          now, principal.workspaceId, row.id);
        await appendMessage(db, principal, session, {
          role: 'system', kind: 'draft_created',
          text: 'Draft created in Artifacts — Work closed. The artifact stays available for chat and revision.',
        });
        await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
          VALUES (?, ?, ?, 'work.draft_created', ?, ?, ?)`,
          uuid(), principal.workspaceId, session.id, principal.id,
          JSON.stringify({
            action_id: actionId || null, workflow: patch.draft.workflow || null,
            brief_revision: patch.draft.brief_revision || null,
            artifact_id: artifact.id, revision_id: delivery.revisionId || null,
          }), now);
        await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
          VALUES (?, ?, ?, 'work.closed', ?, '{}', ?)`,
          uuid(), principal.workspaceId, session.id, principal.id, now);
      } else {
        const reason = destinationMismatch ? 'wrong_destination' : String(delivery?.reason || 'no_artifact').trim();
        patch.state = 'awaiting_feedback';
        patch.attention = true;
        patch.feedback_pending = false;
        patch.draft_error = {
          code: reason,
          workflow: workflowName,
          at: now,
          message: destinationMismatch
            ? 'The draft landed in a different artifact than the one chosen, so it was not accepted.'
            : 'The draft was not created, so nothing was published.',
        };
        patch.result = { ...(patch.result || {}), delivery: { confirmed: false, reason } };
        await appendMessage(db, principal, session, {
          role: 'system', kind: 'draft_failed',
          text: destinationMismatch
            ? `The deliverable went to a different artifact than the destination chosen (${deliverTo?.artifact_id}). Nothing was linked and this Work stays open — approve again to retry into the chosen artifact.`
            : `The draft was not created (${reason}), so this Work stays open and nothing was published. Try again when you are ready — the brief is still here.`,
        });
        await run(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
          VALUES (?, ?, ?, 'work.draft_failed', ?, ?, ?)`,
          uuid(), principal.workspaceId, session.id, principal.id,
          JSON.stringify({ action_id: actionId || null, workflow: workflowName || null, reason }), now);
      }
    }
  }
  await touch(db, session, patch);

  // Apply queued feedback only at a safe boundary: after this run completes.
  // A plan boundary is one of them: a message typed while the plan was building
  // must re-plan with her words, not sit unconsumed in feedback_pending for ever.
  const fresh = hydrate(await sessionRow(db, principal, row.id));
  if (!fresh.data.pending_mode && fresh.data.feedback_pending && ['working', 'awaiting_feedback', 'blocked', 'awaiting_direction'].includes(String(fresh.data.state)) && !interactionId) {
    const boundaryPlans = await planRows(db, principal, row.id);
    const boundaryPlan = boundaryPlans.length ? parse(boundaryPlans[boundaryPlans.length - 1].data_json, {}) : null;
    const boundaryAccepted = String(boundaryPlan?.status || '') === 'accepted';
    await touch(db, fresh, { feedback_pending: false });
    await createAction(db, principal, fresh,
      String(fresh.data.state) === 'awaiting_direction' && !boundaryAccepted ? 'plan' : 'execute',
      { reason: 'queued_feedback' }, uuid());
  }

  if (actionId) {
    // The bridge holds the claim token; completing validates it. A stale token leaves
    // the action to lease recovery instead of publishing a result against a new claim.
    const done: any = await completeAction(db, principal, actionId, {
      reply, token: input?.token ? String(input.token) : undefined,
    });
    if (!done.ok && done.reason !== 'not_found') {
      // Result rows are already persisted; surface the claim issue instead of hiding it.
      return { ok: true, warning: done.reason || 'complete_rejected', interactionId, planId };
    }
  }

  // Explicit continuation: the agent can take the next turn without a human nudge.
  // Bounded, and never against a closed session, queued feedback, an open decision,
  // or an unapproved plan — auto-continuing past the gate is the same bypass as
  // executing from a result. (D3)
  if (input?.continue === true && !interactionId && !proposesPlan) {
    const live = hydrate(await sessionRow(db, principal, row.id));
    const acts = await actionsFor(db, principal, row.id);
    const hasActive = acts.some((a) => ACTIVE_ACTION.includes(String(a.status)));
    const autoCount = Number(live.data.auto_count || 0);
    if (!hasActive && !live.data.pending_mode && !live.data.feedback_pending
        && !['completed', 'cancelled'].includes(String(live.data.state)) && autoCount < 6) {
      await touch(db, live, { auto_count: autoCount + 1 });
      await createAction(db, principal, live, 'execute', { reason: 'continue', auto: true }, uuid());
    }
  }
  // A turn can end by reporting state 'working' and asking for no continuation.
  // Then nobody is working, no action exists, and the UI spins "WORKING" for ever —
  // the human is never told the ball is with them. Same rule as the default patch
  // above: no action means the work is waiting on the person.
  const settled = hydrate(await sessionRow(db, principal, row.id));
  if (String(settled.data.state) === 'working'
      && !settled.data.pending_mode && !settled.data.feedback_pending) {
    const live = await actionsFor(db, principal, row.id);
    if (!live.some((a) => ACTIVE_ACTION.includes(String(a.status)))) {
      await touch(db, settled, { state: 'awaiting_feedback', attention: true });
    }
  }
  // An Inbox-born session that finished closes its Inbox record with the same
  // truth: the execution row created for it stops reading `queued` for ever.
  if (String(settled?.data?.state) === 'completed') {
    await traceInboxWorkCompletion(db, principal, settled, 'completed').catch(() => null);
  }
  await resolvePendingMode(db, principal, row.id);
  const out = await getWork(db, principal, id);
  return {
    ok: true,
    work: out?.work,
    interactionId,
    planId,
    // D3: the plan is the gate. A result that arrived with it was withheld, not
    // executed, so the caller can never read this response as "the work is done".
    ...(resultWithheld ? { warning: 'plan_awaiting_approval', resultWithheld: true } : {}),
  };
}

// ------------------------------------------------------------------ routing ---

export async function handleWorkApi(
  request: Request,
  ctx: { db: Db; principal: Principal; agent: Principal | null; url: URL; route: string; env?: any },
) {
  const { db, principal, agent, url, route, env } = ctx;
  if (!db) return null;
  if (route !== '/work' && !route.startsWith('/work/')) return null;

  if (route === '/work' && request.method === 'GET') return ok(await listWork(db, principal));
  if (route === '/work' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    if (body.mode === 'explore' && env?.ORBIT_WORK_EXPLORE === 'false') return bad('explore_disabled', 403);
    const result = await createWork(db, principal, body, { baseUrl: requestOrigin(env, url) });
    if ('error' in result) {
      const code = String((result as any).error);
      const status = code === 'folder_not_found' || code === 'file_not_found' ? 404
        : (code === 'ambiguous_folder' ? 409 : 400);
      return bad(code, status, result);
    }
    return ok(result, 201);
  }

  const one = route.match(/^\/work\/([^/]+)$/);
  if (one && request.method === 'GET') {
    const state = await getWork(db, principal, decodeURIComponent(one[1]));
    return state ? ok(state) : bad('not_found', 404);
  }

  const messages = route.match(/^\/work\/([^/]+)\/messages$/);
  if (messages && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result = await postWorkMessage(db, principal, decodeURIComponent(messages[1]), body);
    if ('error' in result) return bad(String((result as any).error), (result as any).error === 'not_found' ? 404 : 400);
    return ok(result, 201);
  }

  // Explicit inputs: attach folders/files to an existing session, or re-freeze a
  // frozen snapshot while no action is running (§4.6).
  const inputsRoute = route.match(/^\/work\/([^/]+)\/inputs$/);
  if (inputsRoute && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result = await postWorkInputs(db, principal, decodeURIComponent(inputsRoute[1]), body);
    if ('error' in result) {
      const code = String((result as any).error);
      const status = code === 'not_found' || code === 'folder_not_found' || code === 'file_not_found' ? 404
        : (code === 'forbidden' ? 403 : (code === 'inputs_required' ? 400 : 409));
      return bad(code, status, result);
    }
    return ok(result);
  }

  const modeRoute = route.match(/^\/work\/([^/]+)\/mode$/);
  if (modeRoute && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { body = {}; }
    if (body.mode === 'explore' && env?.ORBIT_WORK_EXPLORE === 'false') return bad('explore_disabled', 403);
    const result = await switchWorkMode(db, principal, decodeURIComponent(modeRoute[1]), body);
    if ('error' in result) return bad(String((result as any).error), (result as any).error === 'not_found' ? 404 : 409);
    return ok(result);
  }

  const workflowRoute = route.match(/^\/work\/([^/]+)\/workflow$/);
  if (workflowRoute && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const result = await setWorkWorkflow(db, principal, decodeURIComponent(workflowRoute[1]), body);
    if ('error' in result) return bad(String((result as any).error), (result as any).error === 'not_found' ? 404 : 409);
    return ok(result);
  }

  // Editorial draft: the explicit hand-off from Explore to an authoring skill.
  // GET states what is eligible and why a draft cannot start; POST records the
  // person's authorization and queues exactly one generation step.
  const draftRoute = route.match(/^\/work\/([^/]+)\/draft$/);
  if (draftRoute) {
    const workId = decodeURIComponent(draftRoute[1]);
    if (request.method === 'GET') {
      const options = await draftOptions(db, principal, workId);
      return options ? ok(options) : bad('not_found', 404);
    }
    if (request.method === 'POST') {
      let body: any; try { body = await request.json(); } catch { body = {}; }
      const result = await startDraft(db, principal, workId, body);
      if ('error' in result) {
        const code = String((result as any).error);
        return bad(code, code === 'not_found' ? 404 : 409, result);
      }
      return ok(result, 202);
    }
  }

  // Proposed-plan selections: the person edits skill / Deliver-to before approval.
  // Human-only: an agent must never pick its own destination or skill on the plan.
  const planPatch = route.match(/^\/work\/([^/]+)\/plan$/);
  if (planPatch && request.method === 'POST') {
    if (principal.kind !== 'user') return bad('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result = await patchWorkPlan(db, principal, decodeURIComponent(planPatch[1]), body);
    if ('error' in result) {
      const code = String((result as any).error);
      const status = code === 'not_found' ? 404 : (code === 'invalid_workflow' || code === 'invalid_destination' ? 400 : 409);
      return bad(code, status, result);
    }
    return ok(result);
  }

  const titleRoute = route.match(/^\/work\/([^/]+)\/title$/);
  if (titleRoute && request.method === 'POST') {
    if (principal.kind !== 'user') return bad('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result = await renameWorkTitle(db, principal, decodeURIComponent(titleRoute[1]), body);
    if ('error' in result) return bad(String((result as any).error), (result as any).error === 'not_found' ? 404 : 400);
    return ok(result);
  }

  const accept = route.match(/^\/work\/([^/]+)\/plan\/accept$/);
  if (accept && request.method === 'POST') {
    if (principal.kind !== 'user') return bad('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const result = await acceptWorkPlan(db, principal, decodeURIComponent(accept[1]), body);
    if ('error' in result) {
      const code = String((result as any).error);
      const status = code === 'not_found' ? 404
        : (code === 'invalid_workflow' || code === 'invalid_destination' || code === 'invalid_disposition'
          || code === 'conditional_requires_condition' || code === 'empty_scope' ? 400 : 409);
      return bad(code, status, result);
    }
    return ok(result);
  }

  const respond = route.match(/^\/work\/([^/]+)\/interactions\/([^/]+)\/respond$/);
  if (respond && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const result = await respondWorkInteraction(db, principal, decodeURIComponent(respond[1]), decodeURIComponent(respond[2]), body);
    if ('error' in result) return bad(String((result as any).error), (result as any).error === 'not_found' ? 404 : 409);
    return ok(result);
  }

  const close = route.match(/^\/work\/([^/]+)\/close$/);
  if (close && request.method === 'POST') {
    const result = await closeWork(db, principal, decodeURIComponent(close[1]), env);
    if ('error' in result) return bad(String((result as any).error), (result as any).error === 'not_found' ? 404 : 409);
    return ok(result);
  }

  const cancel = route.match(/^\/work\/([^/]+)\/cancel$/);
  if (cancel && request.method === 'POST') {
    const result = await cancelWork(db, principal, decodeURIComponent(cancel[1]), env);
    if ('error' in result) return bad(String((result as any).error), 404);
    return ok(result);
  }

  const resultRoute = route.match(/^\/work\/([^/]+)\/agent-result$/);
  if (resultRoute && request.method === 'POST') {
    if (!agent) return bad('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { return bad('bad_json'); }
    const result = await applyAgentResult(db, principal, decodeURIComponent(resultRoute[1]), body);
    if ('error' in result) return bad(String((result as any).error), 409);
    // A plan turn that also carried a result is accepted as a *plan*, not as an
    // executed outcome: 202 tells the bridge the turn was recorded but the plan is
    // still awaiting a human, and the result was withheld (D3).
    if ((result as any).resultWithheld) return ok(result, 202);
    return ok(result);
  }

  return null;
}

// ------------------------------------------------- inbox → work handoff ---
// The Inbox is a triage queue; Work is where an item is processed. This is the
// single seam between them: it turns an Inbox item (plus any selected option, a
// chosen Work mode or workflow, and a custom instruction) into one Work session,
// then closes the Inbox item.
//
// Routing (ARCHITECTURE §7.1, one table):
//   mode 'guided'  (default) → a Guided session; the agent proposes a plan.
//   mode 'explore'           → an Explore session (conversation first).
//   mode 'execute'           → an Execute-task session: created in 'working' with
//                              one work.execute action and no plan gate. Choosing
//                              it is the authorization to begin the requested task
//                              within the existing approval boundaries.
// `workflow` is an installed skill from this workspace's catalog, validated for
// the mode's workflow type; an unknown or inactive skill is refused, never
// guessed. Human-only at the API boundary. Idempotent per Inbox object: the first
// Work session created wins and every retry returns it.
//
// The human's turn is their own words. Selection-only moves carry no message at
// all (createWork records a system genesis note), because the choices and the
// item body are already in the model-facing source.
function interactionLine(instruction: string) {
  return instruction ? instruction : '';
}

// O2: a session moved from the Inbox carries the item's own words in its first
// message, not only the model-facing source snapshot. The genesis note names the
// item and includes its summary and body so a human reading the conversation (and
// the agent reading the transcript) sees what the session is about.
function inboxGenesisNote(item: any) {
  const head = `Started from: [${item.orbit_id || item.id}] ${item.title || 'Inbox item'}`;
  const summary = clean(item.summary || '', 1000).trim();
  const body = clean(item.body || '', 4000).trim();
  return [head, summary, body].filter(Boolean).join('\n\n');
}

// A plain-text short explanation for the human-facing origin card. Markers are
// stripped and the text cuts at a sentence boundary when one fits; it never
// renders raw Markdown (DESIGN D1 §1.2).
function plainLead(text: string, max: number): string {
  const flat = clean(String(text || '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'), 4000)
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max);
  const sentence = /^([\s\S]*?[.!?])(?=\s|$)/.exec(flat.slice(0, max + 1));
  if (sentence && sentence[1].trim().length >= 16 && sentence[1].trim().length <= max) return sentence[1].trim();
  let cut = head;
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  return cut.replace(/[\s,;:.-]+$/, '').trim() + '…';
}

// `details` for disclosure must stay small enough to keep the Work row compact.
// Keys are kept in their original order while the serialized size fits; values
// that alone would blow the budget are clamped first.
function trimDetailsForOrigin(det: Record<string, any>, max = 4000): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(det || {})) {
    let next: any = value;
    if (typeof value === 'string') next = clean(value, 1200);
    else if (Array.isArray(value)) next = value.slice(0, 20).map((v) => (typeof v === 'string' ? clean(v, 400) : v));
    const candidate = { ...out, [key]: next };
    if (JSON.stringify(candidate).length > max) continue;
    out[key] = next;
  }
  return out;
}

// The structured origin snapshot (DESIGN D1 §1.1). Every field is derived from
// the item at the moment of handoff, so the Work session never has to re-read
// the Inbox item to explain itself. `snapshot` stays the model-facing document;
// this object is what the human sees.
function inboxOriginOf(item: any, det: Record<string, any>, mode: 'guided' | 'explore' | 'execute', baseUrl: string) {
  const inboxRef = String(item.orbit_id || item.id || '');
  const inboxUrl = inboxRef ? absoluteLink(baseUrl, `/inbox?item=${encodeURIComponent(inboxRef)}`) : '';
  const normalized = normalizeActionItems(det.items);
  const items = normalized.ok ? normalized.items : [];
  const itemsCount = Number.isFinite(Number(item.items_count))
    ? Number(item.items_count)
    : (items.length || (typeof det.items === 'number' ? det.items : 0));
  const choices = (Array.isArray(item.choices) ? item.choices : []).map((c: any) => String(c?.label ?? c ?? '')).filter(Boolean);
  const explanation = plainLead(det.goal || item.summary || item.body || '', 280);
  const expectedRaw = det.expected || item.instruction || choices[0] || '';
  const expected = expectedRaw ? plainLead(expectedRaw, 200) || null : null;
  const authoredSummary = item.summary_derived === false ? clean(item.summary || '', 1000).trim() : '';
  const refs = (Array.isArray(item.refs) ? item.refs : []).map((r: any) => ({
    kind: r.kind, id: r.id, label: r.label, title: r.title || r.label || '',
    state: r.state || 'ok', ...(r.primary === true ? { primary: true } : {}),
  }));
  return {
    inbox_ref: inboxRef,
    inbox_url: inboxUrl,
    title: String(item.title || ''),
    summary: authoredSummary,
    explanation,
    expected,
    state: String(item.status || ''),
    kind: det.kind ? String(det.kind) : null,
    mode,
    unsaved_changes: false,
    body: clean(item.body || '', 4000).trim(),
    details: trimDetailsForOrigin(det, 4000),
    items,
    items_count: itemsCount,
    refs,
  };
}

function inboxWorkingAgreement(mode: 'guided' | 'explore' | 'execute'): string[] {
  if (mode === 'execute') {
    return [
      '## Working agreement',
      'This is an explicit Execute task: the person chose it and initiated it, which is authorization to begin',
      'the requested task now, within the existing safety and permission boundaries.',
      'Begin immediately. Do not open an exploratory conversation, do not propose a plan for approval, do not',
      'ask for confirmation of routine reversible steps, and do not wait for a second instruction.',
      'Do the work, then verify what you changed. Anything that needs no outside effect is yours to do.',
      'Sending messages or email, posting or publishing, opening third-party PRs, spending money, deleting',
      'data, deploying to production, or any other external, irreversible, or elevated action still requires',
      'explicit human approval at the normal checkpoint — stop and ask there, and never claim it happened.',
      'If a genuinely important detail is missing, ask one concise question; do not ask one merely because',
      'the item was moved to Work.',
      '',
      '## First response',
      'Start the work now and report what you did and verified. Do not restate this context document or',
      'describe it as a handoff.',
    ];
  }
  return [
    '## Working agreement',
    'This is a collaborative request. Understand the goal, inspect the real state, and propose a plan.',
    'Publishing, sending messages, opening third-party PRs, or any other external action still requires',
    'explicit human approval at the normal checkpoint. Do not treat the Inbox action as blanket authorization.',
    '',
    '## First response',
    'Open with one or two sentences explaining that Work is where you and the user investigate and finish',
    'this together, then state your plan. Do not restate this context document or describe it as a handoff.',
  ];
}

export async function moveInboxToWork(db: Db, principal: Principal, id: string, input: {
  choices?: string[]; instruction?: string;
  /**
   * The origin this deployment speaks for (see origin.ts). The genesis link is
   * built from it, so a staging session never hands the person a production URL.
   */
  baseUrl?: string;
  /** Work mode chosen on the Inbox item. Absent = guided (the long-standing default). */
  mode?: string;
  /** Installed workflow skill chosen on the Inbox item (validated against the registry). */
  workflow?: string;
  /** Optional delivery destination for the result (artifact / this session). */
  deliverTo?: any;
}) {
  const item: any = await getInboxItem(db, principal, id);
  if (!item) return { error: 'not_found' as const };
  // Retry after a partial success: reuse the Work session already created. One
  // Inbox item never produces two Work sessions, whatever the retry asks for.
  if (item.work_id) return { ok: true, workId: item.work_id, reused: true };
  if (item.outbox || ['closed', 'dismissed', 'outboxed', 'outbox'].includes(item.status)) {
    return { error: 'not_actionable' as const };
  }

  const rawMode = input.mode === undefined || input.mode === null || String(input.mode).trim() === ''
    ? 'guided' : String(input.mode).trim().toLowerCase();
  const mode = rawMode === 'guided' || rawMode === 'explore' || rawMode === 'execute' ? rawMode : null;
  if (!mode) return { error: 'invalid_mode' as const, allowed: ['guided', 'explore', 'execute'] };

  // A workflow is an installed skill name; it must exist in this workspace's
  // active catalog and match the mode's workflow type. explore skills run in
  // Explore; artifact skills run in Guided or Execute task.
  const workflowWanted = clampText(String(input.workflow || ''), 120).trim();
  let workflowRow: any = null;
  if (workflowWanted) {
    workflowRow = await resolveWorkflow(db, principal, workflowWanted, mode === 'explore' ? 'explore' : 'artifact');
    if (!workflowRow) return { error: 'invalid_workflow' as const, workflow: workflowWanted };
  }

  const allowed = new Set((item.actions || []).map((a: any) => String(a.label || '')).filter(Boolean));
  const choices = Array.isArray(input.choices)
    ? [...new Set(input.choices.filter((c) => typeof c === 'string' && allowed.has(c)))]
    : [];
  const instruction = clampText(input.instruction || '', 4000).trim();
  const FREE_TEXT = /something else|comments|feedback|other/i;
  if (choices.some((c) => FREE_TEXT.test(c)) && !instruction) return { error: 'instruction_required' as const };

  const det = item.details && typeof item.details === 'object' ? item.details : {};
  const origin = inboxOriginOf(item, det, mode, input.baseUrl || '');
  const actionItemsBlock = origin.items.length
    ? `\n## Action items (structured)\n${origin.items.map((it, i) => `- ${i + 1}. ${it.id} — ${it.label}${it.requires && it.requires.length ? ` [requires: ${it.requires.join(', ')}]` : ''}`).join('\n')}`
    : (origin.items_count > 0 ? `\n## Action items\nThe source lists ${origin.items_count} items in a linked file.` : '');
  const nextSteps: string[] = Array.isArray(det.next_steps)
    ? det.next_steps.map((s: any) => String(s)).filter(Boolean)
    : String(det.next_steps || '').split(/\n/).map((s) => s.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean);

  // Everything else the item carries travels with it: links, referenced files and
  // artifacts, the person's own feedback on the item, and the objects it is
  // related to. The Work session must never have to rediscover its own source.
  const extras = await inboxContextExtras(db, principal, item.object_id);

  const lines: string[] = [
    `# Inbox → Work: ${item.title}`,
    '',
    `Source Inbox item: ${item.orbit_id}`,
    `Type: ${item.type}${item.label ? ` · ${item.label}` : ''}`,
    `Chosen Work mode: ${WORK_MODE_LABELS[mode]}`,
    workflowRow ? `Chosen workflow: ${workflowRow.label || workflowRow.skill} (${workflowRow.skill})` : '',
    origin.kind ? `Item kind: ${origin.kind}` : '',
    item.summary ? `\nSummary: ${item.summary}` : '',
    item.body ? `\n## Original item\n${item.body}` : '',
    actionItemsBlock,
    det.why ? `\n## Why it matters\n${det.why}` : '',
    det.goal ? `\n## Goal\n${det.goal}` : '',
    det.effort ? `\n## Effort\n${det.effort}` : '',
    det.expected ? `\n## Expected outcome\n${det.expected}` : '',
    nextSteps.length ? `\n## Suggested next steps\n${nextSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
    allowed.size ? `\n## Available options\n${[...allowed].map((c) => `- ${c}`).join('\n')}` : '',
    choices.length ? `\n## Selected option(s)\n${choices.map((c) => `- ${c}`).join('\n')}` : '',
    instruction ? `\n## Instruction from the user\n${instruction}` : '',
    extras.feedback.length ? `\n## Feedback the user left on this item\n${extras.feedback.map((f) => `- ${[...f.tags, f.comment].filter(Boolean).join(' · ')}`).join('\n')}` : '',
    extras.links.length ? `\n## Links\n${extras.links.map((l) => `- ${l.label}: ${l.url}`).join('\n')}` : '',
    extras.references.length ? `\n## Referenced files and artifacts\n${extras.references.map((r) => (r.kind === 'file'
      ? `- file ${r.id} — retrieve with \`GET /api/v1/files/${r.id}\``
      : `- artifact ${r.id} — retrieve with \`GET /api/v1/artifacts/${r.id}\``)).join('\n')}` : '',
    extras.relations.length ? `\n## Related objects\n${extras.relations.map((r) => `- ${r.relation}: ${r.kind} ${r.id}${r.title ? ` (${r.title})` : ''}`).join('\n')}` : '',
    '',
    ...inboxWorkingAgreement(mode),
  ].filter(Boolean);
  const context = lines.join('\n').slice(0, 20000);

  // The context document is model-facing, not conversation. It travels as the
  // genesis snapshot (buildWorkPrompt renders it as <<<SOURCE>>>), so the human
  // sees the item and the agent's first response — never the prompt that governs
  // the agent. Only the human's own words become a message.
  const created: any = await createWork(db, principal, {
    title: item.title,
    goal: det.goal || item.summary || item.title,
    message: interactionLine(instruction),
    mode,
    workflow: workflowRow?.skill || undefined,
    deliver_to: input.deliverTo || undefined,
    // Traceability both ways: the session names the Inbox item it came from, and
    // the relation graph records the origin.
    authorization: { kind: 'inbox_outcome', inbox_item_id: item.object_id, inbox_ref: item.orbit_id, mode, at: nowIso() },
    genesis: {
      type: 'inbox', ref: item.orbit_id, title: item.title,
      // Deep link to this Inbox item (`Inbox.tsx` reads ?item=); was the Inbox root.
      url: origin.inbox_url,
      snapshot: context, summary: item.summary || item.title,
      start_text: inboxGenesisNote(item),
      origin,
    },
    source_items: origin.items,
    source_kind: origin.kind,
    // Mode is part of the key: a retry of the same choice finds its own session;
    // the item's work_id short-circuit above is the primary guard.
    idempotencyKey: `inbox:${item.object_id}:${mode}`,
  });
  if (created?.error) return { error: String(created.error) };
  const work = created.work;
  const workId = work?.id;
  const workObjectId = work?.objectId;
  if (!workId || !workObjectId) return { error: 'work_create_failed' as const };

  if (!created.duplicate) {
    await addRelation(db, principal, item.object_id, { toObjectId: workObjectId, relation: 'moved_to' });
    await addRelation(db, principal, workObjectId, { toObjectId: item.object_id, relation: 'started_from' });
  }
  if (item.status !== 'closed') {
    const label = WORK_MODE_LABELS[mode];
    await updateObject(db, principal, item.object_id, {
      status: 'closed',
      data: {
        outbox: true, completed_at: nowIso(), work_id: workId, work_mode: mode,
        disposition: mode === 'guided'
          ? `Moved to Work ${workId}`
          : `Moved to Work ${workId} (${label})`,
      },
    });
    await recordEvent(db, principal, {
      objectId: item.object_id, type: 'inbox.moved',
      payload: { work_id: workId, mode, workflow: workflowRow?.skill || null },
    });
  }
  return { ok: true, workId, reused: Boolean(created.duplicate), mode, workflow: workflowRow?.skill || null };
}
