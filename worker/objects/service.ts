// Application services — all object-model behavior lives here.
// HTTP handlers and the agent bridge call these; nothing else writes obj_* tables.

import { first, all, run, batch, stmt, type Db } from './repo.ts';
import {
  DEFAULT_WORKSPACE, KINDS, LEGACY_ACTION_STATUS, ACTION_TO_LEGACY,
  clampText, nowIso, uuid, sha256, json, LEASE_MS, WORKFLOWS, workflowResultKind,
  MAX_ATTEMPTS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, IMMUTABLE_OBJECT_KINDS, PROTECTED_OBJECT_KINDS,
} from './types.ts';
import { anchorFindings, splitBlocks } from './markdown-blocks.ts';
import { workflowKindsFor } from './workflows.ts';
import { normalizeProvenance, provenanceState } from './provenance.ts';
import {
  MESSAGE_KINDS, artifactMessages, messageView, messageStatement, messageIdFor, messageIdOfAction,
  baseRevisionOfAction, findRequestMessage, setMessageExecution, conversationIdFor,
} from './conversation.ts';
import {
  normalizeOutcome, outcomesFor, OUTCOME_LABELS, OUTCOME_SHORT_LABELS,
  type InboxOutcome,
} from './inbox-policy.ts';
import { verifyBoundedActionApplied, type ApplicationVerdict } from './inbox-verification.ts';
import {
  artifactAttachments, resolveFeedbackFiles, markAttachmentsInRequest, attachmentIdsForRequest,
  detachFile as detachFileAttachment,
} from './files-artifacts.ts';
import { freezeWorkInputs } from './work-inputs.ts';
import { prepareInboxRefs, resolveInboxRefs } from './inbox-refs.ts';
import { normalizeActionItems } from './inbox-items.ts';

export type Principal = { kind: 'user' | 'agent'; id: string; workspaceId: string; scopes: string[] };

export function userPrincipal(workspaceId = DEFAULT_WORKSPACE.id): Principal {
  return { kind: 'user', id: 'ken', workspaceId, scopes: ['*'] };
}

export async function ensureWorkspace(db: Db, ws = DEFAULT_WORKSPACE) {
  await run(db,
    `INSERT INTO obj_workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    ws.id, ws.slug, ws.name, nowIso());
  return ws.id;
}

// ---------------------------------------------------------------- objects ---

export async function createObject(db: Db, principal: Principal, input: {
  kind: string; title: string; externalId?: string | null; slug?: string | null;
  status?: string; data?: any; createdBy?: string; legacyTable?: string | null;
}) {
  const id = input.externalId && input.kind === KINDS.artifact ? input.externalId : uuid();
  const at = nowIso();
  await run(db,
    `INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    id, principal.workspaceId, input.kind, input.externalId ?? null, input.slug ?? null,
    input.title, input.status || 'active', JSON.stringify(input.data || {}), at, at,
    input.createdBy || principal.id, input.legacyTable ?? null);
  return getObject(db, principal, id);
}

export async function getObject(db: Db, principal: Principal, id: string) {
  const row = await first(db,
    'SELECT * FROM obj_objects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
    id, principal.workspaceId);
  return row ? hydrate(row) : null;
}

/**
 * Resolve the identifier a person actually has in hand.
 *
 * Every surface hands out one stable id — a UUID for a dispatch or inbox item, the
 * external slug for an artifact, `work_…` for a Work session. Only `id` used to
 * resolve through `/objects/{id}`, so pasting the copied value into an agent chat
 * failed for anything identified by its external id. This resolves id first, then
 * external_id, then slug, always inside the caller's workspace.
 *
 * Ambiguity is not resolved by guessing: if two live objects in the workspace
 * share the alias, the lookup returns null (the API reports not_found) rather
 * than returning whichever row sorted first.
 */
export async function getObjectAny(db: Db, principal: Principal, idOrAlias: string) {
  const byId = await getObject(db, principal, idOrAlias);
  if (byId) return byId;
  const rows = await all(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND deleted_at IS NULL AND (external_id = ? OR slug = ?)
      ORDER BY created_at ASC LIMIT 2`,
    principal.workspaceId, idOrAlias, idOrAlias);
  return rows.length === 1 ? hydrate(rows[0]) : null;
}

export async function getObjectByExternal(db: Db, principal: Principal, kind: string, externalId: string) {
  const row = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL',
    principal.workspaceId, kind, externalId);
  return row ? hydrate(row) : null;
}

/**
 * Resolve an artifact from either identifier the product hands out: the
 * canonical external article id, or the internal object id that artifact list
 * links and object-API callers use. Objects created through POST /objects have
 * no external_id, so resolving by external id alone strands every follow-up
 * write (revisions, feedback, images, publication) on those artifacts.
 * Kind and workspace are enforced here, so an id from another object never
 * resolves as an artifact.
 */
export async function resolveArtifact(db: Db, principal: Principal, idOrExternal: string) {
  const byExternal = await getObjectByExternal(db, principal, KINDS.artifact, idOrExternal);
  if (byExternal) return byExternal;
  const byId = await getObject(db, principal, idOrExternal);
  return byId && byId.kind === KINDS.artifact ? byId : null;
}

export async function getObjectBySlug(db: Db, principal: Principal, kind: string, slug: string) {
  const row = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND slug = ? AND deleted_at IS NULL',
    principal.workspaceId, kind, slug);
  return row ? hydrate(row) : null;
}

export async function listObjects(db: Db, principal: Principal, opts: {
  kind?: string; status?: string; limit?: number; offset?: number; order?: 'asc' | 'desc';
  excludeKinds?: string[];
} = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const offset = Math.max(opts.offset ?? 0, 0);
  const where = ['workspace_id = ?', 'deleted_at IS NULL'];
  const args: any[] = [principal.workspaceId];
  if (opts.kind) { where.push('kind = ?'); args.push(opts.kind); }
  if (opts.status) { where.push('status = ?'); args.push(opts.status); }
  // Judgment/evaluation kinds are readable only through their dedicated,
  // human-authorized routes. This keeps them out of a generic list even when the
  // caller asks for no kind filter at all.
  if (opts.excludeKinds?.length) {
    where.push(`kind NOT IN (${opts.excludeKinds.map(() => '?').join(',')})`);
    args.push(...opts.excludeKinds);
  }
  const dir = opts.order === 'asc' ? 'ASC' : 'DESC';
  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE ${where.join(' AND ')}
     ORDER BY created_at ${dir}, id ASC LIMIT ? OFFSET ?`, ...args, limit, offset);
  return { objects: rows.map(hydrate), limit, offset };
}

export async function updateObject(db: Db, principal: Principal, id: string, patch: {
  title?: string; status?: string; data?: any;
}) {
  const current = await getObject(db, principal, id);
  if (!current) return null;
  if (IMMUTABLE_OBJECT_KINDS.includes(current.kind)) return { error: 'immutable_object' as const };
  const data = patch.data === undefined ? current.data : { ...current.data, ...patch.data };
  await run(db,
    `UPDATE obj_objects SET title = ?, status = ?, data_json = ?, updated_at = ?
     WHERE id = ? AND workspace_id = ?`,
    patch.title ?? current.title, patch.status ?? current.status,
    JSON.stringify(data), nowIso(), id, principal.workspaceId);
  return getObject(db, principal, id);
}

function hydrate(row: any) {
  const provenance = json(row.provenance_json, null);
  return {
    id: row.id, workspaceId: row.workspace_id, kind: row.kind,
    externalId: row.external_id, slug: row.slug, title: row.title, status: row.status,
    data: json(row.data_json), createdAt: row.created_at, updatedAt: row.updated_at,
    createdBy: row.created_by, currentRevisionId: row.current_revision_id,
    revisionCount: row.revision_count, legacyTable: row.legacy_table,
    // Absent provenance is an explicit unknown, never an empty or guessed record.
    provenance,
    provenanceState: provenanceState(provenance),
  };
}

// ---------------------------------------------------------- dispatch views ---

function dispatchMetadata(input: any = {}) {
  return {
    slug: String(input.slug || '').trim(),
    summary: clampText(input.summary, 2000),
    tags: Array.isArray(input.tags)
      ? [...new Set(input.tags.map((x: any) => String(x).trim()).filter(Boolean))].slice(0, 50) : [],
    source_urls: Array.isArray(input.source_urls || input.sourceUrls)
      ? [...new Set((input.source_urls || input.sourceUrls).map((x: any) => String(x).trim()).filter(Boolean))].slice(0, 100) : [],
    author: clampText(input.author || 'Ken', 200) || 'Ken',
    published_at: input.published_at || input.publishedAt || null,
    archived_at: input.archived_at || input.archivedAt || null,
    legacy_path: input.legacy_path || input.legacyPath || null,
    idempotency_key: input.idempotency_key || input.idempotencyKey || null,
  };
}

async function dispatchRevision(db: Db, objectId: string, revisionId: string | null) {
  if (!revisionId) return null;
  return first(db,
    `SELECT id, number, content, content_hash, source, actor, created_at, status
       FROM obj_revisions WHERE id = ? AND object_id = ?`, revisionId, objectId);
}

export async function dispatchView(db: Db, principal: Principal, object: any, includeContent = true) {
  const d = object.data || {};
  const revision: any = includeContent
    ? await dispatchRevision(db, object.id, object.currentRevisionId || null) : null;
  const content = String(revision?.content || '');
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const minutes = Math.max(1, Math.round(body.trim().split(/\s+/).filter(Boolean).length / 210));
  return {
    id: object.id, slug: object.slug || d.slug || object.externalId, title: object.title,
    summary: d.summary || plainSummary(d.body), tags: Array.isArray(d.tags) ? d.tags : [],
    source_urls: Array.isArray(d.source_urls) ? d.source_urls : [], author: d.author || 'Ken',
    published_at: d.published_at || null, archived_at: d.archived_at || null,
    legacy_path: d.legacy_path || null, status: object.status,
    currentRevisionId: object.currentRevisionId || null,
    revisionCount: Number(object.revisionCount || 0),
    content: revision?.content ?? undefined,
    content_hash: revision?.content_hash || null,
    minutes,
    created_at: object.createdAt, updated_at: object.updatedAt,
  };
}

async function getDispatchObject(db: Db, principal: Principal, idOrSlug: string) {
  const row = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND (id = ? OR slug = ? OR external_id = ?) LIMIT 1`,
    principal.workspaceId, KINDS.dispatch, idOrSlug, idOrSlug, idOrSlug);
  return row ? hydrate(row) : null;
}

export async function getDispatch(db: Db, principal: Principal, idOrSlug: string) {
  const object = await getDispatchObject(db, principal, idOrSlug);
  return object ? dispatchView(db, principal, object, true) : null;
}

export async function listDispatches(db: Db, principal: Principal, opts: {
  status?: 'draft' | 'published' | 'archived' | 'all'; limit?: number; offset?: number;
} = {}) {
  const status = opts.status || 'published';
  // 'all' is the member-facing feed view: the workspace's own drafts plus what it published.
  // Drafts never leave the workspace; public publishing is a separate step.
  const statuses = status === 'all' ? ['draft', 'published'] : [status];
  const marks = statuses.map(() => '?').join(',');
  const limit = Math.min(Math.max(Number(opts.limit || 20), 1), 100);
  const offset = Math.max(Number(opts.offset || 0), 0);
  const rows = await all(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND status IN (${marks}) AND deleted_at IS NULL
      ORDER BY COALESCE(json_extract(data_json, '$.published_at'), created_at) DESC, id ASC
      LIMIT ? OFFSET ?`, principal.workspaceId, KINDS.dispatch, ...statuses, limit, offset);
  const total: any = await first(db,
    `SELECT COUNT(*) AS n FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND status IN (${marks}) AND deleted_at IS NULL`,
    principal.workspaceId, KINDS.dispatch, ...statuses);
  const dispatches = [];
  for (const row of rows) {
    const item: any = await dispatchView(db, principal, hydrate(row), true);
    delete item.content;
    dispatches.push(item);
  }
  return { dispatches, limit, offset, total: Number(total?.n || 0), nextOffset: offset + dispatches.length < Number(total?.n || 0) ? offset + dispatches.length : null };
}

export async function createDispatchDraft(db: Db, principal: Principal, input: {
  slug: string; title: string; content: string; summary?: string; tags?: string[];
  sourceUrls?: string[]; author?: string; publishedAt?: string | null; legacyPath?: string | null;
  idempotencyKey?: string | null; source?: string; createdAt?: string;
  provenance?: any; requireProvenance?: boolean;
}) {
  const slug = String(input.slug || '').trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return { error: 'bad_slug' as const };
  if (!String(input.title || '').trim()) return { error: 'missing_title' as const };
  let provenance = null;
  if (input.provenance !== undefined && input.provenance !== null) {
    const normalized = normalizeProvenance(input.provenance);
    if ('error' in normalized) return { error: 'invalid_provenance' as const, detail: normalized };
    provenance = normalized.provenance;
  }
  if (input.requireProvenance && !provenance) return { error: 'provenance_required' as const };
  const hash = await sha256(String(input.content || ''));
  const existing = await getDispatchObject(db, principal, slug);
  if (existing) {
    const current: any = await dispatchRevision(db, existing.id, existing.currentRevisionId || null);
    if (current?.content_hash === hash) {
      return { dispatch: await dispatchView(db, principal, existing, true), duplicate: true };
    }
    return { error: 'slug_collision' as const, existingId: existing.id, currentRevisionId: existing.currentRevisionId };
  }
  const at = input.createdAt || nowIso();
  const id = uuid();
  const revisionId = uuid();
  const provenanceJson = provenance ? JSON.stringify(provenance) : null;
  const data = dispatchMetadata({
    slug, summary: input.summary, tags: input.tags, source_urls: input.sourceUrls,
    author: input.author, published_at: input.publishedAt || null, archived_at: null,
    legacy_path: input.legacyPath, idempotency_key: input.idempotencyKey,
  });
  await batch(db, [
    stmt(db, `INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at,
       created_by, current_revision_id, revision_count, provenance_json, legacy_table)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, 1, ?, ?)`,
      id, principal.workspaceId, KINDS.dispatch, slug, slug, clampText(input.title, 500),
      JSON.stringify(data), at, at, principal.id, revisionId, provenanceJson,
      input.legacyPath ? 'src/content/notes' : null),
    stmt(db, `INSERT INTO obj_revisions
      (id, object_id, number, content, content_hash, source, actor, created_at, status, provenance_json)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'draft', ?)`,
      revisionId, id, String(input.content || ''), hash, input.source || 'api', principal.id, at, provenanceJson),
    stmt(db, `INSERT INTO obj_events
      (id, workspace_id, object_id, type, actor, payload_json, created_at)
      VALUES (?, ?, ?, 'dispatch.created', ?, ?, ?)`,
      uuid(), principal.workspaceId, id, principal.id, JSON.stringify({ slug }), at),
  ]);
  return { dispatch: await getDispatch(db, principal, id), duplicate: false };
}

export async function publishDispatch(db: Db, principal: Principal, idOrSlug: string, input: {
  publishedAt?: string | null; publishedFromId?: string | null;
} = {}) {
  const object = await getDispatchObject(db, principal, idOrSlug);
  if (!object) return { error: 'not_found' as const };
  if (object.status === 'archived') return { error: 'archived' as const };
  const at = object.data.published_at || input.publishedAt || nowIso();
  const data = { ...object.data, published_at: at, archived_at: null };
  if (object.status !== 'published') {
    await batch(db, [
      stmt(db, `UPDATE obj_objects SET status = 'published', data_json = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`, JSON.stringify(data), nowIso(), object.id, principal.workspaceId),
      stmt(db, `UPDATE obj_revisions SET status = 'published' WHERE id = ? AND object_id = ?`, object.currentRevisionId, object.id),
      stmt(db, `INSERT INTO obj_events
        (id, workspace_id, object_id, type, actor, payload_json, created_at)
        VALUES (?, ?, ?, 'dispatch.published', ?, ?, ?)`,
        uuid(), principal.workspaceId, object.id, principal.id, JSON.stringify({ published_at: at }), nowIso()),
    ]);
  }
  if (input.publishedFromId) {
    await addRelation(db, principal, object.id, {
      toObjectId: input.publishedFromId, relation: 'published_from', metadata: {},
    });
  }
  return { dispatch: await getDispatch(db, principal, object.id), duplicate: object.status === 'published' };
}

export async function reviseDispatch(db: Db, principal: Principal, idOrSlug: string, input: {
  content: string; expectedRevisionId?: string | null; source?: string;
}) {
  const object = await getDispatchObject(db, principal, idOrSlug);
  if (!object) return { error: 'not_found' as const };
  if (object.status === 'archived') return { error: 'archived' as const };
  if (input.expectedRevisionId === undefined) return { error: 'expected_revision_required' as const };
  const result = await createRevision(db, principal, object.id, {
    content: String(input.content || ''), source: input.source || 'cli', actor: principal.id,
    expectedRevisionId: input.expectedRevisionId, status: object.status === 'published' ? 'published' : 'draft',
  });
  if ('error' in result) return result;
  await recordEvent(db, principal, { objectId: object.id, type: 'dispatch.revised', payload: result.revision });
  return { dispatch: await getDispatch(db, principal, object.id), revision: result.revision };
}

export async function patchDispatch(db: Db, principal: Principal, idOrSlug: string, patch: any) {
  const object = await getDispatchObject(db, principal, idOrSlug);
  if (!object) return { error: 'not_found' as const };
  const data = { ...object.data };
  if (patch.summary !== undefined) data.summary = clampText(patch.summary, 2000);
  if (patch.tags !== undefined) data.tags = dispatchMetadata({ tags: patch.tags }).tags;
  if (patch.source_urls !== undefined || patch.sourceUrls !== undefined) {
    data.source_urls = dispatchMetadata({ source_urls: patch.source_urls || patch.sourceUrls }).source_urls;
  }
  if (patch.author !== undefined) data.author = clampText(patch.author, 200) || 'Ken';
  if (patch.legacy_path !== undefined || patch.legacyPath !== undefined) data.legacy_path = patch.legacy_path ?? patch.legacyPath;
  const updated = await updateObject(db, principal, object.id, {
    title: patch.title === undefined ? object.title : clampText(patch.title, 500), data,
  });
  await recordEvent(db, principal, { objectId: object.id, type: 'dispatch.metadata.updated' });
  return { dispatch: await dispatchView(db, principal, updated, true) };
}

export async function archiveDispatch(db: Db, principal: Principal, idOrSlug: string) {
  const object = await getDispatchObject(db, principal, idOrSlug);
  if (!object) return { error: 'not_found' as const };
  if (object.status === 'draft') return { error: 'not_published' as const };
  if (object.status === 'archived') return { dispatch: await getDispatch(db, principal, object.id), duplicate: true };
  const at = nowIso();
  await updateObject(db, principal, object.id, { status: 'archived', data: { archived_at: at } });
  await recordEvent(db, principal, { objectId: object.id, type: 'dispatch.archived', payload: { archived_at: at } });
  return { dispatch: await getDispatch(db, principal, object.id), duplicate: false };
}

// -------------------------------------------------------------- revisions ---

export async function createRevision(db: Db, principal: Principal, objectId: string, input: {
  content: string; source?: string; actor?: string; expectedRevisionId?: string | null;
  id?: string; createdAt?: string; status?: string; provenance?: any; requireProvenance?: boolean;
  requestId?: string | null; messageId?: string | null;
  requestAssociation?: 'explicit' | 'inferred' | null;
}) {
  const object = await getObject(db, principal, objectId);
  if (!object) return { error: 'not_found' as const };
  if (PROTECTED_OBJECT_KINDS.includes(object.kind)) return { error: 'immutable_object' as const };

  // Provenance is validated before any write. Unknown fields are kept as null;
  // invalid refs (paths, conversation text, bad hashes) are refused.
  let provenance = null;
  if (input.provenance !== undefined && input.provenance !== null) {
    const normalized = normalizeProvenance(input.provenance);
    if ('error' in normalized) return { error: 'invalid_provenance' as const, detail: normalized };
    provenance = normalized.provenance;
  }
  if (input.requireProvenance && !provenance) return { error: 'provenance_required' as const };

  if (input.id) {
    const existing = await first(db,
      'SELECT id, number, content_hash, source, actor, created_at, provenance_json FROM obj_revisions WHERE id = ? AND object_id = ?',
      input.id, objectId);
    if (existing) return {
      revision: {
        id: existing.id, number: existing.number, sha256: existing.content_hash,
        source: existing.source, actor: existing.actor, createdAt: existing.created_at,
        provenance: json(existing.provenance_json, null),
        provenanceState: provenanceState(existing.provenance_json),
      }, duplicate: true,
    };
  }
  // A revision is a document body, not a transport slot. An empty or whitespace-only
  // body (a dropped file payload, an unresolved reference, a truncated response) is a
  // failed publication, not a new version: refusing it here keeps the previous
  // revision current and makes the failure visible. There is deliberately no minimum
  // length — a one-line revision is legitimate.
  const content = typeof input.content === 'string' ? input.content : '';
  if (!content.trim()) return { error: 'empty_content' as const };
  if (input.expectedRevisionId !== undefined && input.expectedRevisionId !== object.currentRevisionId) {
    return { error: 'conflict' as const, currentRevisionId: object.currentRevisionId };
  }
  const latest = await first(db,
    'SELECT number FROM obj_revisions WHERE object_id = ? ORDER BY number DESC LIMIT 1', objectId);
  const number = (latest?.number || 0) + 1;
  const id = input.id || uuid();
  const at = input.createdAt || nowIso();
  const hash = await sha256(content);
  const source = input.source || 'feedback';
  const actor = input.actor || principal.id;
  const status = input.status || 'published';
  const provenanceJson = provenance ? JSON.stringify(provenance) : null;
  const stmts = [
    stmt(db, `INSERT INTO obj_revisions
        (id, object_id, number, content, content_hash, source, actor, created_at, legacy_id, base_revision_id, status, provenance_json,
         request_id, message_id, request_association)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, objectId, number, content, hash, source, actor, at,
      input.id || null, object.currentRevisionId || null, status, provenanceJson,
      input.requestId || null, input.messageId || null,
      input.requestId ? (input.requestAssociation || 'explicit') : null),
    // The object copy always mirrors the current revision. A revision with no
    // provenance therefore leaves the object copy NULL rather than a stale value.
    stmt(db, `UPDATE obj_objects SET current_revision_id = ?, revision_count = ?, updated_at = ?, provenance_json = ?
              WHERE id = ? AND workspace_id = ?`,
      id, number, at, provenanceJson, objectId, principal.workspaceId),
  ];
  await batch(db, stmts);
  return {
    revision: {
      id, number, sha256: hash, source, actor, createdAt: at,
      provenance, provenanceState: provenance ? provenance.provenance_completeness : 'unknown',
      requestId: input.requestId || null, messageId: input.messageId || null,
      requestAssociation: input.requestId ? (input.requestAssociation || 'explicit') : null,
    }, duplicate: false,
  };
}

/**
 * Attribute a revision to the interaction that produced it.
 *
 * Explicit: the writer names requestId/messageId; the action must belong to this
 * artifact and workspace or nothing is recorded (a foreign id is never trusted).
 * Inferred: an agent/workflow revision that lands while exactly one action is in
 * flight for the artifact. Ambiguity records nothing. A human-published revision
 * is never attributed by inference.
 */
export async function attributeRevisionRequest(db: Db, principal: Principal, objectId: string, declared: {
  requestId?: string | null; messageId?: string | null; source?: string | null;
}) {
  if (declared.requestId) {
    const row: any = await first(db,
      'SELECT id, input_json FROM obj_agent_actions WHERE id = ? AND workspace_id = ? AND object_id = ?',
      declared.requestId, principal.workspaceId, objectId);
    if (!row) return null;
    return {
      requestId: row.id, messageId: declared.messageId || messageIdOfAction(row),
      association: 'explicit' as const,
    };
  }
  if (!['agent', 'workflow'].includes(String(declared.source || 'agent'))) return null;
  const rows = await all(db,
    `SELECT id, input_json FROM obj_agent_actions
      WHERE workspace_id = ? AND object_id = ? AND status IN ('claimed', 'working')
      ORDER BY created_at DESC LIMIT 2`, principal.workspaceId, objectId);
  if (rows.length !== 1) return null;
  return {
    requestId: String(rows[0].id), messageId: messageIdOfAction(rows[0]),
    association: 'inferred' as const,
  };
}

export async function listRevisions(db: Db, principal: Principal, objectId: string) {
  const object = await getObject(db, principal, objectId);
  if (!object) return null;
  const rows = await all(db,
    `SELECT id, number, content_hash, source, actor, created_at, status, provenance_json
       FROM obj_revisions WHERE object_id = ? ORDER BY number ASC`, objectId);
  return rows.map((row: any) => ({
    ...row,
    provenance: json(row.provenance_json, null),
    provenanceState: provenanceState(row.provenance_json),
  }));
}

export async function getRevision(db: Db, principal: Principal, objectId: string, revisionId: string) {
  const object = await getObject(db, principal, objectId);
  if (!object) return null;
  const row: any = await first(db, 'SELECT * FROM obj_revisions WHERE id = ? AND object_id = ?', revisionId, objectId);
  return row ? { ...row, provenance: json(row.provenance_json, null), provenanceState: provenanceState(row.provenance_json) } : null;
}

// ------------------------------------------------------------ relations ---

export async function addRelation(db: Db, principal: Principal, fromId: string, input: {
  toObjectId: string; relation: string; metadata?: any;
}) {
  const from = await getObject(db, principal, fromId);
  const to = await getObject(db, principal, input.toObjectId);
  if (!from || !to) return { error: 'not_found' as const };
  const id = uuid();
  await run(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(from_object_id, to_object_id, relation) DO NOTHING`,
    id, principal.workspaceId, fromId, input.toObjectId, input.relation,
    JSON.stringify(input.metadata || {}), nowIso());
  return { relation: { id, fromId, toId: input.toObjectId, relation: input.relation } };
}

export async function listRelations(db: Db, principal: Principal, objectId: string) {
  const object = await getObject(db, principal, objectId);
  if (!object) return null;
  return all(db,
    `SELECT id, from_object_id, to_object_id, relation, metadata_json, created_at
       FROM obj_relationships WHERE workspace_id = ? AND (from_object_id = ? OR to_object_id = ?)
       ORDER BY created_at ASC`, principal.workspaceId, objectId, objectId);
}

// --------------------------------------------------------------- events ---

export async function recordEvent(db: Db, principal: Principal, input: {
  objectId?: string | null; type: string; actor?: string; payload?: any; id?: string; createdAt?: string;
}) {
  const id = input.id || uuid();
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    id, principal.workspaceId, input.objectId ?? null, input.type,
    input.actor || principal.id, JSON.stringify(input.payload || {}), input.createdAt || nowIso());
  return id;
}

// --------------------------------------------------------- agent actions ---

export async function createAction(db: Db, principal: Principal, input: {
  objectId: string; action: string; agent?: string; idempotencyKey?: string | null;
  payload?: any; id?: string; createdAt?: string; status?: string; kind?: string;
  workflow?: string | null; legacyId?: string | null;
}) {
  if (input.idempotencyKey) {
    const existing = await first(db,
      'SELECT * FROM obj_agent_actions WHERE workspace_id = ? AND idempotency_key = ?',
      principal.workspaceId, input.idempotencyKey);
    if (existing) return { action: existing, duplicate: true };
  }
  const id = input.id || uuid();
  await run(db,
    `INSERT INTO obj_agent_actions
      (id, workspace_id, object_id, agent, action, status, idempotency_key, input_json,
       created_at, request_kind, workflow, legacy_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    id, principal.workspaceId, input.objectId, input.agent || 'openclaw', input.action,
    input.status || 'pending', input.idempotencyKey ?? null, JSON.stringify(input.payload || {}),
    input.createdAt || nowIso(), input.kind ?? null, input.workflow ?? null, input.legacyId ?? null);
  return { action: await first(db, 'SELECT * FROM obj_agent_actions WHERE id = ?', id), duplicate: false };
}

export async function getAction(db: Db, principal: Principal, id: string) {
  const row: any = await first(db,
    'SELECT * FROM obj_agent_actions WHERE id = ? AND workspace_id = ?', id, principal.workspaceId);
  return row ? viewAction(row) : null;
}

export async function listActions(db: Db, principal: Principal, opts: { status?: string; limit?: number } = {}) {
  const status = opts.status || 'pending';
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 20);
  return all(db,
    `SELECT * FROM obj_agent_actions WHERE workspace_id = ? AND status = ?
     ORDER BY created_at ASC LIMIT ?`, principal.workspaceId, status, limit);
}

export async function claimAction(db: Db, principal: Principal, id: string, worker = 'bridge') {
  const at = nowIso();
  const lease = new Date(Date.now() + LEASE_MS).toISOString();
  const token = uuid();
  const res = await run(db,
    `UPDATE obj_agent_actions
        SET status = 'claimed', started_at = COALESCE(started_at, ?), lease_expires_at = ?,
            attempts = attempts + 1, agent = ?, claim_token = ?
      WHERE id = ? AND workspace_id = ? AND status IN ('pending','stale')
        AND attempts < COALESCE(max_attempts, ?)
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
    at, lease, worker, token, id, principal.workspaceId, MAX_ATTEMPTS, at);
  const changes = res?.meta?.changes ?? res?.changes ?? 0;
  if (!changes) return { ok: false, reason: 'not_claimable' };
  const action: any = await first(db,
    'SELECT action, object_id, attempts, max_attempts, input_json FROM obj_agent_actions WHERE id = ?', id);
  if (action?.action === 'inbox.decision' && action.object_id) {
    const object = await getObject(db, principal, action.object_id);
    if (object) await updateObject(db, principal, object.id, { status: 'processing', data: { processed_at: at } });
  }
  // A queued direct execution records the start of the attempt here, so attempt
  // count and started_at live on the execution record, not only on the action.
  const execId = json(action?.input_json)?.execution_id;
  if (execId) {
    const exec = await first(db,
      'SELECT id, attempt FROM obj_inbox_executions WHERE id = ? AND workspace_id = ?', execId, principal.workspaceId);
    if (exec) await updateInboxExecution(db, principal, exec.id, {
      status: 'running', attempt: Number(exec.attempt || 0) + 1, startedAt: at,
    });
  }
  // Execution start for a Work session with recorded inputs: the snapshot is
  // frozen here (the first claimed work.* action) and never changes afterwards.
  // A failure to freeze must not block the claim; the session still shows the
  // manifest captured at creation.
  if (String(action?.action || '').startsWith('work.') && action?.object_id) {
    try {
      await freezeWorkInputs(db, principal, String(action.object_id), id);
    } catch (e: any) {
      console.warn('work input freeze failed:', e?.message || e);
    }
  }
  return {
    ok: true, id, token, claimedAt: at, leaseExpiresAt: lease,
    attempt: Number(action?.attempts || 1), maxAttempts: Number(action?.max_attempts || MAX_ATTEMPTS),
  };
}

/** Renew the lease for a live claim. Any claim/working status is renewable. */
export async function heartbeatAction(db: Db, principal: Principal, id: string, token: string) {
  if (!token) return { ok: false, reason: 'missing_token' as const };
  const lease = new Date(Date.now() + LEASE_MS).toISOString();
  const res = await run(db,
    `UPDATE obj_agent_actions SET lease_expires_at = ?
      WHERE id = ? AND workspace_id = ? AND claim_token = ?
        AND status IN ('claimed','working','needs_input')`,
    lease, id, principal.workspaceId, token);
  const changes = res?.meta?.changes ?? res?.changes ?? 0;
  if (!changes) return { ok: false, reason: 'claim_lost' as const };
  return { ok: true, leaseExpiresAt: lease };
}

export async function progressAction(db: Db, principal: Principal, id: string, input: {
  status: 'claimed' | 'working' | 'needs_input'; reply?: string; error?: string; token?: string;
}) {
  const lease = new Date(Date.now() + LEASE_MS).toISOString();
  const res = await run(db,
    `UPDATE obj_agent_actions SET status = ?, reply = COALESCE(NULLIF(?, ''), reply), error = ?, lease_expires_at = ?
      WHERE id = ? AND workspace_id = ? AND status IN ('claimed','working','needs_input')
        AND (claim_token = ? OR claim_token IS NULL)`,
    input.status, clampText(input.reply, 8000), input.error ? clampText(input.error, 800) : null,
    lease, id, principal.workspaceId, input.token || null);
  const changes = res?.meta?.changes ?? res?.changes ?? 0;
  if (!changes) return { ok: false, reason: 'claim_lost' as const };
  return { ok: true, leaseExpiresAt: lease };
}

export async function completeAction(db: Db, principal: Principal, id: string, input: {
  reply?: string; revisionId?: string; token?: string; dispositions?: unknown; assetId?: string;
  /**
   * Application proof from the runner (see inbox-verification.ts). Untrusted
   * input: the product either checks the effect itself or requires the runner's
   * attestation with the evidence it observed.
   */
  proof?: unknown;
}) {
  const action = await first(db,
    'SELECT action, object_id, status, claim_token, input_json, request_kind FROM obj_agent_actions WHERE id = ? AND workspace_id = ?',
    id, principal.workspaceId);
  if (!action) return { ok: false, reason: 'not_found' };
  if (action.status === 'completed') return { ok: true, duplicate: true };
  // Fencing: a worker that lost its claim (lease swept + re-claimed) must not finish it.
  if (action.claim_token && action.claim_token !== input.token) {
    return { ok: false, reason: 'claim_lost' };
  }
  if (!['claimed', 'working', 'needs_input'].includes(String(action.status))) {
    return { ok: false, reason: 'invalid_transition', status: action.status };
  }
  const at = nowIso();
  const res = await run(db,
    `UPDATE obj_agent_actions SET status = 'completed', reply = COALESCE(NULLIF(?, ''), reply),
       output_json = ?, completed_at = ?, lease_expires_at = NULL, claim_token = NULL, next_attempt_at = NULL
     WHERE id = ? AND workspace_id = ? AND status IN ('claimed','working','needs_input')
       AND (claim_token = ? OR claim_token IS NULL)`,
    clampText(input.reply, 8000),
    JSON.stringify({
      revisionId: input.revisionId || null,
      assetId: input.assetId || null,
      dispositions: Array.isArray(input.dispositions) ? input.dispositions.slice(0, 50) : [],
    }),
    at, id, principal.workspaceId, input.token || null);
  const changes = res?.meta?.changes ?? res?.changes ?? 0;
  if (!changes) return { ok: false, reason: 'claim_lost' };
  if (action.action === 'inbox.decision' && action.object_id) {
    const actInput = json(action.input_json) || {};
    const object = await getObject(db, principal, action.object_id);
    const executing = actInput.outcome === 'execute';
    // An execution is recorded as executed only when the bounded action was
    // actually applied. The verdict is computed here — from product state for a
    // kind Orbit tracks, otherwise from the runner's attestation and a reply that
    // does not report a refusal. The presence of a reply is not evidence of
    // anything (t_3f391359: a `403 human_only` refusal was recorded succeeded).
    const verdict: ApplicationVerdict | null = executing
      ? await verifyBoundedActionApplied(db, principal, {
          action: actInput.bounded_action || null, proof: input.proof, reply: input.reply,
        })
      : null;
    const applied = Boolean(verdict?.ok);
    const failureReason = clampText(
      // The reason a human needs is why it was not accepted; for a reported
      // refusal that is the agent's own words (the verdict carries them).
      String(verdict?.message || '').trim() || String(input.reply || '').trim() || 'The action was not applied.', 800,
    );
    const verification = verdict
      ? { ok: verdict.ok, source: verdict.source || null, code: verdict.code || null,
          message: verdict.message || null, evidence: verdict.evidence || null }
      : null;

    if (object) {
      if (executing && !applied) {
        // Nothing was applied, so the item is not done: it stays outstanding with
        // the agent's own reason, and the durable record says failed. No
        // "Executed:" disposition, no outbox, no success event.
        await updateObject(db, principal, object.id, {
          status: 'blocked',
          data: { action_error: failureReason, execution_failed: true, outcome: 'execute' },
        });
        await recordEvent(db, principal, {
          objectId: object.id, type: 'inbox.execution_failed',
          payload: {
            action_id: id, execution_id: actInput.execution_id || null,
            code: verdict?.code || 'not_applied', verified: verdict?.source || null,
          },
        });
      } else {
        const outcome = executing ? 'execute' : null;
        await updateObject(db, principal, object.id, {
          status: 'completed',
          data: outcome
            ? { outbox: true, completed_at: at, outcome, disposition: `Executed: ${clampText(actInput.bounded_action?.label || object.title, 300)}` }
            : { outbox: true, completed_at: at, disposition: clampText(input.reply, 8000) },
        });
        await recordEvent(db, principal, {
          objectId: object.id,
          type: outcome ? 'inbox.executed' : 'inbox.completed',
          payload: {
            action_id: id, execution_id: actInput.execution_id || null,
            ...(verification?.ok ? { verified: verification.source } : {}),
          },
        });
      }
    }
    if (actInput.execution_id) {
      const exec = await first(db,
        'SELECT id, outcome FROM obj_inbox_executions WHERE id = ? AND workspace_id = ?',
        actInput.execution_id, principal.workspaceId);
      if (exec) {
        if (executing && !applied) {
          // The record keeps the agent's reason and why it was not accepted. A
          // failed attempt stays retryable: no attempt is consumed here.
          await updateInboxExecution(db, principal, exec.id, {
            status: 'failed', completedAt: at, error: failureReason,
            result: {
              reply: clampText(input.reply, 8000), verification,
              revisionId: input.revisionId || null, assetId: input.assetId || null,
            },
          });
        } else {
          // Mark read *and executed* in one record: a direct execution is never a bare read.
          await updateInboxExecution(db, principal, exec.id, {
            status: 'succeeded', completedAt: at, error: null,
            result: {
              reply: clampText(input.reply, 8000), verification,
              revisionId: input.revisionId || null, assetId: input.assetId || null,
            },
          });
          await createInboxExecution(db, principal, {
            objectId: action.object_id, outcome: 'read', status: 'succeeded',
            actorId: principal.id, actorKind: 'system', result: { via: 'execute', execution_id: exec.id },
          });
        }
      }
    }
    if (executing) {
      return {
        ok: true, applied, execution: { status: applied ? 'succeeded' : 'failed', verification },
      };
    }
  }
  if (action.action !== 'inbox.decision' && action.object_id && input.reply) {
    const target = await getObject(db, principal, action.object_id);
    if (target && target.kind === KINDS.artifact) {
      // Same logical conversation as the request: the reply carries the request
      // id, the revision it was written against, and the revision it produced.
      const replyId = `msg_reply_${id}`;
      await appendMessage(db, principal, target.id, {
        id: replyId,
        role: 'agent',
        kind: MESSAGE_KINDS.agentReply,
        text: clampText(input.reply, 8000),
        requestId: id,
        createdAt: at,
        baseRevisionId: baseRevisionOfAction(action),
        revisionId: input.revisionId || null,
        authorKind: 'agent',
      });
      await setMessageExecution(db, principal.workspaceId, id, {
        status: 'completed',
        revision_id: input.revisionId || null,
        completed_at: at,
        updated_at: at,
        error: null,
      }, messageIdOfAction(action));
    } else {
      await appendMessage(db, principal, action.object_id, {
        role: 'agent', kind: MESSAGE_KINDS.agentReply,
        text: clampText(input.reply, 8000), requestId: id, createdAt: at,
      });
    }
  }
  return { ok: true };
}

export async function failAction(db: Db, principal: Principal, id: string, error: string, retryable = true, token?: string) {
  const row: any = await first(db,
    'SELECT action, object_id, status, attempts, max_attempts, claim_token, input_json FROM obj_agent_actions WHERE id = ? AND workspace_id = ?',
    id, principal.workspaceId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.claim_token && token !== undefined && row.claim_token !== token) {
    return { ok: false, reason: 'claim_lost' };
  }
  // Only a live claim or a pending retry can fail. A terminal row (completed,
  // failed, cancelled) must never be moved back into the queue: a late report
  // after Stop or after a lease sweep was already adjudicated elsewhere.
  if (!['claimed', 'working', 'needs_input', 'stale'].includes(String(row.status))) {
    return { ok: false, reason: 'invalid_transition', status: row.status };
  }
  const attempts = Number(row.attempts || 0);
  const maxAttempts = Number(row.max_attempts || MAX_ATTEMPTS);
  // A Work step that already reported progress may have performed external side
  // effects before it failed. Re-running it automatically could duplicate them,
  // so it ends here and the human decides what to do. An action that never
  // reported progress (still `claimed`) is safe to retry.
  const sideEffectRisk = String(row.action || '').startsWith('work.')
    && ['working', 'needs_input'].includes(String(row.status));
  const canRetry = Boolean(retryable) && attempts < maxAttempts && !sideEffectRisk;
  // Exponential backoff with jitter: 30s, 60s, 120s … capped. Never an instant re-run.
  let next = null;
  if (canRetry) {
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempts - 1)));
    const jitter = Math.floor(base * 0.2 * Math.random());
    next = new Date(Date.now() + base + jitter).toISOString();
  }
  const at = nowIso();
  const res = await run(db,
    `UPDATE obj_agent_actions
        SET status = ?, error = ?, lease_expires_at = NULL, claim_token = NULL,
            next_attempt_at = ?, completed_at = ?
      WHERE id = ? AND workspace_id = ? AND status IN ('claimed','working','needs_input','stale')
        AND (claim_token IS NULL OR claim_token = ?)`,
    canRetry ? 'stale' : 'failed', clampText(error, 800), next, canRetry ? null : at,
    id, principal.workspaceId, token || null);
  const changes = res?.meta?.changes ?? res?.changes ?? 0;
  if (!changes) return { ok: false, reason: 'claim_lost' };
  const action = row;
  if (action?.action === 'inbox.decision' && action.object_id) {
    const object = await getObject(db, principal, action.object_id);
    if (object) await updateObject(db, principal, object.id, {
      status: canRetry ? 'submitted' : 'blocked', data: { action_error: clampText(error, 800), execution_failed: !canRetry },
    });
  }
  // A direct execution that fails is never discarded: the record keeps the error,
  // stays linked to the item, and reports whether a retry is still possible.
  const execId = json(row?.input_json)?.execution_id;
  if (execId) {
    const exec = await first(db,
      'SELECT id, attempt, max_attempts FROM obj_inbox_executions WHERE id = ? AND workspace_id = ?',
      execId, principal.workspaceId);
    if (exec) {
      const exhausted = !canRetry || Number(exec.attempt || 0) >= Number(exec.max_attempts || MAX_ATTEMPTS);
      await updateInboxExecution(db, principal, exec.id, {
        status: exhausted ? 'failed' : 'queued',
        error: clampText(error, 800),
        completedAt: exhausted ? at : null,
      });
      if (exhausted && row.object_id) {
        await recordEvent(db, principal, {
          objectId: row.object_id, type: 'inbox.execution_failed',
          payload: { execution_id: exec.id, error: clampText(error, 800) },
        });
      }
    }
  }
  // Mirror the outcome onto the conversation. The action row stays authoritative;
  // this is what keeps a failed run visible after a later request displaces it as
  // "last request". No-op for objects with no message.
  if (row?.object_id) {
    await setMessageExecution(db, principal.workspaceId, id, {
      status: canRetry ? 'retrying' : 'failed',
      error: clampText(error, 800),
      failed_at: at,
      updated_at: at,
      attempts,
      next_attempt_at: next,
    }, messageIdOfAction(row));
  }
  return {
    ok: true, status: canRetry ? 'stale' : 'failed', attempts, maxAttempts, nextAttemptAt: next,
    // The owning object lets the API reconcile a Work session at the failure seam.
    action: row.action || null, objectId: row.object_id || null,
  };
}

// ------------------------------------------------------------ inbox views ---

function choiceRows(value: any) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).map((v) => typeof v === 'string'
    ? { label: clampText(v, 500), checked: false }
    : { label: clampText(v?.label, 500), checked: Boolean(v?.checked) })
    .filter((v) => v.label.trim());
}

async function getInboxObject(db: Db, principal: Principal, id: string) {
  const row = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND deleted_at IS NULL
      AND kind IN (?, ?) AND (id = ? OR external_id = ?) LIMIT 1`,
    principal.workspaceId, KINDS.inbox, KINDS.decision, id, id);
  return row ? hydrate(row) : null;
}

// Summary text shown on cards. New rows cut at a logical boundary instead of a
// hard character count: the first sentence/paragraph when it fits in 200 chars,
// otherwise a word boundary at 180 chars plus an ellipsis. Never mid-word. Stored
// summaries were computed when the row was written and are never recomputed, so
// existing items and their mounted feedback keep the text they were shown.
const SUMMARY_SENTENCE_LIMIT = 200;
const SUMMARY_WORD_LIMIT = 180;

function flattenSummary(text: string): string {
  return String(text || '')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, path, label) => label || String(path).split('/').pop() || path)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function plainSummary(text: string): string {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  const whole = flattenSummary(raw);
  if (whole.length <= SUMMARY_SENTENCE_LIMIT) return whole;
  // A paragraph break inside the first 200 characters is the strongest logical cut.
  const firstParaRaw = raw.split(/\n\s*\n/)[0];
  if (firstParaRaw !== raw) {
    const firstPara = flattenSummary(firstParaRaw);
    if (firstPara && firstPara.length <= SUMMARY_SENTENCE_LIMIT) return firstPara;
  }
  // Otherwise the first complete sentence inside the 200-character window.
  const head = whole.slice(0, SUMMARY_SENTENCE_LIMIT);
  const sentence = head.match(/^([\s\S]*?[.!?])(?=\s|$)/);
  if (sentence && sentence[1].trim().length >= 16) return sentence[1].trim();
  // No sentence or paragraph boundary: cut on a word boundary at 180 + ellipsis.
  let cut = whole.slice(0, SUMMARY_WORD_LIMIT);
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  return cut.replace(/[\s,;:.-]+$/, '').trim() + '…';
}

/**
 * Content identity for a revisionless inbox projection.
 *
 * Inbox items carry no revisions, but feedback must still bind to what the person
 * actually saw. The hash covers the projected content (title, summary, body, choices,
 * instruction, label, details) and is stored as `source_hash` when the item is created
 * or updated, so a later edit changes the identity instead of silently re-pointing
 * existing feedback at new content.
 */
export async function inboxSourceHash(title: string, data: any = {}) {
  const actions = Array.isArray(data.actions) ? data.actions : [];
  const payload = JSON.stringify({
    title: String(title || ''),
    summary: String(data.summary || ''),
    body: String(data.body || ''),
    instruction: data.instruction ?? null,
    label: String(data.label || ''),
    details: data.details ?? null,
    actions: actions.map((a: any) => String(a?.label ?? a ?? '')),
    // The declared outcome and the proposed action are part of what a person is
    // evaluating, so changing them changes the item's identity.
    outcome: data.outcome ?? null,
    execution: data.execution ? JSON.stringify(data.execution) : null,
    // Internal references are visible content too. Empty refs are omitted so a
    // no-ref item keeps the hash it had before this feature existed.
    ...(Array.isArray(data.refs) && data.refs.length
      ? { refs: data.refs.map((r: any) => ({ kind: r.kind, id: r.id, label: r.label })) }
      : {}),
  });
  return sha256(payload);
}

export function inboxView(object: any, execution: any = null, refs: any[] = []) {
  const d = object.data || {};
  const outbox = Boolean(d.outbox) || ['completed', 'closed', 'dismissed', 'outboxed'].includes(object.status);
  const choices = choiceRows(d.actions || d.choices);
  const actionable = choices.length > 0 || Boolean(String(d.instruction || '').trim());
  // The declared outcome is the item's own contract. An item that declares one this
  // release does not know is read-only: it can be dismissed, never executed or moved.
  const declared = d.outcome === undefined || d.outcome === null ? null : String(d.outcome);
  const known = normalizeOutcome(declared);
  const readOnly = declared !== null && known === null;
  const proposal = d.execution && typeof d.execution === 'object' ? d.execution : null;
  const outcomes = readOnly ? ['read' as InboxOutcome]
    : outcomesFor({ actionable, declaredOutcome: declared, executionProposal: proposal, knownOutcome: known });
  const currentOutcome = known || (outbox ? 'read' : null);
  const exec = executionView(execution);
  // Structured action items (DESIGN §3.2): optional `details.items`. The stored
  // JSON is kept verbatim (unknown/obsolete keys survive); the projection carries
  // the normalized list, its count and whether the source was a valid list. A
  // legacy numeric `details.items: 9` keeps its count with no rows.
  const rawItems = d.details && typeof d.details === 'object' ? (d.details as any).items : undefined;
  const normalized = normalizeActionItems(rawItems);
  const items = normalized.ok ? normalized.items : [];
  const itemsListed = Array.isArray(rawItems)
    || Boolean(rawItems && typeof rawItems === 'object' && Array.isArray((rawItems as any).items));
  const itemsValid = itemsListed && normalized.ok;
  const legacyItemCount = typeof rawItems === 'number' && Number.isFinite(rawItems) && rawItems >= 0
    ? Math.floor(rawItems) : 0;
  const authoredSummary = String(d.summary || '').trim();
  return {
    id: object.id,
    orbit_id: object.externalId || object.id,
    object_id: object.id,
    type: actionable ? 'decision' : 'message',
    summary: authoredSummary || plainSummary(d.body),
    // True when the lead shown is a derivation of the body (no authored summary),
    // so the UI renders one body source instead of summary + body twice.
    summary_derived: !authoredSummary,
    items,
    items_count: itemsValid ? items.length : legacyItemCount,
    items_valid: itemsValid,
    actionable,
    kind: d.kind || (object.kind === KINDS.decision ? 'decision' : 'message'),
    folder: d.folder || (outbox ? 'outbox' : 'active'),
    title: object.title,
    body: d.body || '',
    actions: choices,
    choices,
    instruction: d.instruction ?? null,
    selections: Array.isArray(d.selections) ? d.selections : [],
    selected_instruction: d.selected_instruction || '',
    created_at: d.created_at || object.createdAt,
    created_precision: d.created_precision || 'datetime',
    updated_at: d.updated_at || object.updatedAt,
    submitted_at: d.submitted_at || null,
    processed_at: d.processed_at || null,
    completed_at: d.completed_at || null,
    status: outbox && ['closed', 'dismissed', 'outboxed'].includes(object.status) ? 'outbox' : object.status,
    disposition: d.disposition || null,
    source_path: d.source_path || '',
    // Feedback target identity. Legacy projections that never declared a hash expose
    // null rather than a guess: a rating may not attach to content we cannot pin.
    content_hash: d.source_hash || null,
    details: d.details && typeof d.details === 'object' ? d.details : null,
    label: d.label || '',
    // Resolved server-side for the caller's workspace (ARCHITECTURE.md §3.2).
    // Stored data carries kind/id/label only; routes and live state come from here.
    refs: Array.isArray(refs) ? refs : [],
    work_id: d.work_id || null,
    outbox,
    // The three outcomes, resolved server-side. The UI renders this list; it never
    // invents an outcome the API would refuse.
    outcome: currentOutcome,
    outcomes: outcomes.map((o) => ({ outcome: o, label: OUTCOME_LABELS[o], short: OUTCOME_SHORT_LABELS[o] })),
    read_only: readOnly,
    declared_outcome: declared,
    execution_proposal: proposal ? {
      kind: proposal.kind || null,
      label: proposal.label || null,
      description: proposal.description || null,
      reversible: proposal.reversible === true,
      external: proposal.external === true,
    } : null,
    execution: exec,
  };
}

/** Public projection of an execution row. No internal policy hashes leak here. */
export function executionView(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    outcome: row.outcome,
    status: row.status,
    attempt: Number(row.attempt || 0),
    max_attempts: Number(row.max_attempts || 5),
    error: row.error || null,
    result: json(row.result_json, null),
    policy: json(row.policy_json, null),
    action_id: row.action_id || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    started_at: row.started_at || null,
    completed_at: row.completed_at || null,
    // A failed execution stays recoverable; the UI needs to know it may retry.
    retryable: row.status === 'failed' && Number(row.attempt || 0) < Number(row.max_attempts || 5),
  };
}

export async function getInboxExecution(db: Db, principal: Principal, objectId: string, outcome: string) {
  return first(db,
    `SELECT * FROM obj_inbox_executions WHERE workspace_id = ? AND object_id = ? AND outcome = ?`,
    principal.workspaceId, objectId, outcome);
}

export async function latestInboxExecutions(db: Db, principal: Principal) {
  const rows = await all(db,
    `SELECT * FROM obj_inbox_executions WHERE workspace_id = ? ORDER BY updated_at DESC`,
    principal.workspaceId);
  const byObject = new Map<string, any>();
  for (const row of rows) if (!byObject.has(row.object_id)) byObject.set(row.object_id, row);
  return byObject;
}

/**
 * Create the one execution record for an item+outcome.
 *
 * INSERT OR IGNORE against the unique identity index is the idempotency guarantee:
 * two simultaneous clicks, a retry after a dropped response, or a bridge restart
 * cannot produce a second record. `created` tells the caller whether it owns the
 * new row or is looking at an existing attempt.
 */
export async function createInboxExecution(db: Db, principal: Principal, input: {
  objectId: string; outcome: InboxOutcome; status: string; actorId?: string; actorKind?: string;
  idempotencyKey?: string; boundedAction?: any; actionHash?: string | null; policy?: any;
  result?: any; error?: string | null; maxAttempts?: number;
}) {
  const at = nowIso();
  const id = `inx_${uuid()}`;
  const key = input.idempotencyKey || `inbox:${input.objectId}:${input.outcome}`;
  const res = await run(db,
    `INSERT INTO obj_inbox_executions
      (id, workspace_id, object_id, outcome, status, idempotency_key, actor, actor_kind,
       attempt, max_attempts, bounded_action_json, action_hash, policy_json, result_json,
       error, created_at, updated_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, object_id, outcome) DO NOTHING`,
    id, principal.workspaceId, input.objectId, input.outcome, input.status, key,
    input.actorId || principal.id, input.actorKind || (principal.kind === 'agent' ? 'agent' : 'human'),
    input.maxAttempts || 5,
    input.boundedAction ? JSON.stringify(input.boundedAction) : null, input.actionHash || null,
    input.policy ? JSON.stringify(input.policy) : null,
    input.result ? JSON.stringify(input.result) : null, input.error || null, at, at,
    input.status === 'succeeded' || input.status === 'denied' || input.status === 'declined' ? at : null);
  const changes = res?.meta?.changes ?? res?.changes ?? 0;
  const row = await getInboxExecution(db, principal, input.objectId, input.outcome);
  return { row, created: Number(changes) > 0, id };
}

export async function updateInboxExecution(db: Db, principal: Principal, id: string, patch: {
  status?: string; actionId?: string | null; attempt?: number; startedAt?: string | null;
  completedAt?: string | null; error?: string | null; result?: any; policy?: any;
}) {
  const at = nowIso();
  await run(db,
    `UPDATE obj_inbox_executions SET
       status = COALESCE(?, status),
       action_id = COALESCE(?, action_id),
       attempt = COALESCE(?, attempt),
       started_at = COALESCE(?, started_at),
       completed_at = ?,
       error = ?,
       result_json = COALESCE(?, result_json),
       policy_json = COALESCE(?, policy_json),
       updated_at = ?
     WHERE id = ? AND workspace_id = ?`,
    patch.status ?? null, patch.actionId === undefined ? null : patch.actionId,
    patch.attempt === undefined ? null : patch.attempt,
    patch.startedAt === undefined ? null : patch.startedAt,
    patch.completedAt === undefined ? null : patch.completedAt,
    patch.error === undefined ? null : patch.error,
    patch.result === undefined ? null : JSON.stringify(patch.result),
    patch.policy === undefined ? null : JSON.stringify(patch.policy),
    at, id, principal.workspaceId);
  return first(db, 'SELECT * FROM obj_inbox_executions WHERE id = ?', id);
}

async function findInboxByExternal(db: Db, principal: Principal, externalId: string) {
  const row = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND deleted_at IS NULL
      AND kind IN (?, ?) AND external_id = ? LIMIT 1`,
    principal.workspaceId, KINDS.inbox, KINDS.decision, externalId);
  return row ? hydrate(row) : null;
}

async function inboxViewResolved(db: Db, principal: Principal, object: any, execution: any = null) {
  const stored = object && object.data && Array.isArray(object.data.refs) ? object.data.refs : [];
  const refs = await resolveInboxRefs(db, principal, object.id, stored);
  return inboxView(object, execution, refs);
}

export async function createInboxItem(db: Db, principal: Principal, input: {
  type: 'message' | 'decision'; title: string; body?: string; summary?: string; choices?: any[];
  instruction?: string | null; externalId?: string | null; source?: string;
  details?: any; label?: string;
  /** Declared outcome (read | work | execute). Unknown values are stored and degrade to read-only. */
  outcome?: string | null;
  /** The bounded action a direct execution would perform, when one is proposed. */
  execution?: any;
  /** Structured internal references (ARCHITECTURE.md §3): [{kind,id,label?}]. Validated in-workspace. */
  refs?: unknown;
}) {
  const choices = choiceRows(input.choices);
  if (input.type === 'decision' && !choices.length && !String(input.instruction || '').trim()) {
    return { error: 'decision_requires_choices_or_instruction' as const };
  }
  // References are validated before anything is written: unknown and foreign
  // ids both answer invalid_ref, never a leak about the other workspace.
  let refs: any[] = [];
  if (input.refs !== undefined) {
    const prepared = await prepareInboxRefs(db, principal, input.refs);
    if (!prepared.ok) return prepared;
    refs = prepared.refs;
  }
  // F2: retry-safe creation. A repeated externalId returns the existing card.
  if (input.externalId) {
    const existing = await findInboxByExternal(db, principal, input.externalId);
    if (existing) return { item: await inboxViewResolved(db, principal, existing, await getInboxExecution(db, principal, existing.id, 'execute')), already_exists: true };
  }
  let object: any;
  const title = clampText(input.title, 500) || '(untitled)';
  const data = {
    body: clampText(input.body, 20000), summary: clampText(input.summary, 2000), actions: choices,
    instruction: input.instruction == null ? null : clampText(input.instruction, 4000),
    selections: [], selected_instruction: '', source: input.source || 'api', outbox: false,
    details: input.details && typeof input.details === 'object' ? input.details : null,
    label: clampText(input.label || '', 80),
    refs,
    // Stored verbatim, even when this release does not know it: the item must stay
    // readable. `inboxView` degrades an unknown declaration to read-only.
    outcome: input.outcome == null ? null : clampText(input.outcome, 40).toLowerCase() || null,
    execution: input.execution && typeof input.execution === 'object' ? input.execution : null,
  };
  // The projection's content identity, so a first rating can attach to what is shown.
  const created = { ...data, source_hash: await inboxSourceHash(title, data) };
  try {
    object = await createObject(db, principal, {
      kind: input.type === 'decision' ? KINDS.decision : KINDS.inbox,
      title, externalId: input.externalId || null,
      status: 'pending', data: created,
    });
  } catch (e) {
    if (input.externalId) {
      const existing = await findInboxByExternal(db, principal, input.externalId);
      if (existing) return { item: await inboxViewResolved(db, principal, existing), already_exists: true };
    }
    throw e;
  }
  await recordEvent(db, principal, { objectId: object!.id, type: 'inbox.created', payload: { type: input.type } });
  return { item: await inboxViewResolved(db, principal, object!) };
}

export async function updateInboxItem(db: Db, principal: Principal, id: string, patch: {
  title?: string; summary?: string; body?: string; details?: any; label?: string;
  /** Full replacement of the stored refs array; `[]` clears (ARCHITECTURE.md §3.2). */
  refs?: unknown;
}) {
  const object = await getInboxObject(db, principal, id);
  if (!object) return { error: 'not_found' as const };
  const d = object.data || {};
  if (d.submitted_at) return { error: 'already_submitted' as const };
  let refsPatch: any[] | undefined;
  if (patch.refs !== undefined) {
    const prepared = await prepareInboxRefs(db, principal, patch.refs);
    if (!prepared.ok) return prepared;
    refsPatch = prepared.refs;
  }
  const data = {
    ...d,
    ...(patch.summary === undefined ? {} : { summary: clampText(patch.summary, 4000) }),
    ...(patch.body === undefined ? {} : { body: clampText(patch.body, 20000) }),
    ...(patch.details === undefined ? {} : { details: patch.details && typeof patch.details === 'object' ? patch.details : null }),
    ...(patch.label === undefined ? {} : { label: clampText(patch.label, 80) }),
    ...(refsPatch === undefined ? {} : { refs: refsPatch }),
  };
  const title = patch.title === undefined ? object.title : clampText(patch.title, 500);
  // Editing the projection changes its identity: existing feedback stays bound to the
  // content it was given for, and new feedback attaches to the current revision.
  data.source_hash = await inboxSourceHash(title, data);
  await run(db, 'UPDATE obj_objects SET title = ?, data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
    title,
    JSON.stringify(data), nowIso(), object.id, principal.workspaceId);
  await recordEvent(db, principal, { objectId: object.id, type: 'inbox.updated', payload: { fields: Object.keys(patch) } });
  return { item: await inboxViewResolved(db, principal, { ...object, title, data }) };
}

export async function listInbox(db: Db, principal: Principal, scope = 'all') {
  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND deleted_at IS NULL AND kind IN (?, ?)
      ORDER BY created_at DESC, id ASC LIMIT 500`, principal.workspaceId, KINDS.inbox, KINDS.decision);
  const executions = await latestInboxExecutions(db, principal);
  const items = await Promise.all(rows.map(async (r: any) =>
    inboxViewResolved(db, principal, hydrate(r), executions.get(r.id) || null)));
  const active = items.filter((x) => !x.outbox && !['dismissed', 'closed'].includes(x.status));
  const outbox = items.filter((x) => x.outbox || ['dismissed', 'closed'].includes(x.status));
  if (scope === 'active') return { items: active, count: active.length };
  if (scope === 'outboxed' || scope === 'outbox') return { items: outbox, count: outbox.length };
  return { active, outbox, counts: { active: active.length, outbox: outbox.length } };
}

export async function getInboxItem(db: Db, principal: Principal, id: string) {
  const object = await getInboxObject(db, principal, id);
  if (!object) return null;
  const execution = await first(db,
    `SELECT * FROM obj_inbox_executions WHERE workspace_id = ? AND object_id = ?
      ORDER BY updated_at DESC LIMIT 1`, principal.workspaceId, object.id);
  return inboxViewResolved(db, principal, object, execution);
}

export async function patchInboxSelections(db: Db, principal: Principal, id: string, input: {
  choices?: string[]; instruction?: string;
}) {
  const object = await getInboxObject(db, principal, id);
  if (!object) return { error: 'not_found' as const };
  if (object.kind !== KINDS.decision) return { error: 'not_a_decision' as const };
  if (object.status !== 'pending') return { error: 'not_actionable' as const };
  const allowed = new Set(choiceRows(object.data.actions || object.data.choices).map((x) => x.label));
  const choices = Array.isArray(input.choices)
    ? [...new Set(input.choices.filter((x) => typeof x === 'string' && allowed.has(x)))].slice(0, 50)
    : (object.data.selections || []);
  const instruction = input.instruction === undefined
    ? (object.data.selected_instruction || '') : clampText(input.instruction, 4000);
  const updated = await updateObject(db, principal, object.id, {
    data: { selections: choices, selected_instruction: instruction },
  });
  await recordEvent(db, principal, { objectId: object.id, type: 'inbox.selections.updated', payload: { choices } });
  return { item: await inboxViewResolved(db, principal, updated) };
}

export async function submitInboxDecision(db: Db, principal: Principal, id: string, input: {
  choices?: string[]; instruction?: string; idempotencyKey?: string;
}) {
  const object = await getInboxObject(db, principal, id);
  if (!object) return { error: 'not_found' as const };
  if (object.kind !== KINDS.decision) return { error: 'not_a_decision' as const };
  const stableKey = `inbox:${object.id}:decision`;
  const existing: any = await first(db,
    'SELECT id, status, created_at FROM obj_agent_actions WHERE workspace_id = ? AND idempotency_key = ?',
    principal.workspaceId, stableKey);
  // A failed attempt never blocks a genuine resubmission; a live or completed one does.
  if (existing && existing.status !== 'failed') {
    return { ok: true, actionId: existing.id, submittedAt: existing.created_at, status: existing.status, duplicate: true };
  }
  const attempt = existing && existing.status === 'failed'
    ? `inbox:${object.id}:decision:${Date.now()}` : stableKey;
  if (!['pending', 'blocked'].includes(String(object.status))) return { error: 'not_actionable' as const };
  const allowed = new Set(choiceRows(object.data.actions || object.data.choices).map((x) => x.label));
  const choices = Array.isArray(input.choices)
    ? [...new Set(input.choices.filter((x) => typeof x === 'string' && allowed.has(x)))].slice(0, 50)
    : (object.data.selections || []);
  const instruction = input.instruction === undefined
    ? (object.data.selected_instruction || '') : clampText(input.instruction, 4000);
  // F6: a free-text option is not a decision until the text exists.
  const FREE_TEXT = /something else|comments|feedback|other/i;
  if (choices.some((c: string) => FREE_TEXT.test(c)) && !instruction.trim()) {
    return { error: 'instruction_required' as const };
  }
  if (!choices.length && !instruction.trim()) return { error: 'empty_decision' as const };
  const actionId = existing && existing.status === 'failed'
    ? `action_inbox_${object.id}_${Date.now()}` : `action_inbox_${object.id}`;
  const at = nowIso();
  const data = { ...object.data, selections: choices, selected_instruction: instruction, submitted_at: at };
  await batch(db, [
    stmt(db, `INSERT INTO obj_agent_actions
      (id, workspace_id, object_id, agent, action, status, idempotency_key, input_json,
       created_at, request_kind)
      VALUES (?, ?, ?, 'openclaw', 'inbox.decision', 'pending', ?, ?, ?, 'inbox.decision')
      ON CONFLICT(workspace_id, idempotency_key) DO NOTHING`,
      actionId, principal.workspaceId, object.id, attempt,
      JSON.stringify({ choices, instruction, object_id: object.id }), at),
    stmt(db, `UPDATE obj_objects SET status = 'submitted', data_json = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'blocked')`,
      JSON.stringify(data), at, object.id, principal.workspaceId),
    stmt(db, `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
      VALUES (?, ?, ?, 'inbox.submitted', ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      `event_submit_${object.id}`, principal.workspaceId, object.id, principal.id,
      JSON.stringify({ action_id: actionId }), at),
  ]);
  const created = await first(db,
    'SELECT id, status, created_at FROM obj_agent_actions WHERE workspace_id = ? AND idempotency_key = ?',
    principal.workspaceId, stableKey);
  return {
    ok: true, actionId: created?.id || actionId, submittedAt: created?.created_at || at,
    status: created?.status || 'pending', duplicate: created?.id !== actionId,
  };
}

export async function closeInboxItem(db: Db, principal: Principal, id: string, disposition: 'closed' | 'dismissed') {
  const object = await getInboxObject(db, principal, id);
  if (!object) return null;
  const at = nowIso();
  const updated = await updateObject(db, principal, object.id, {
    status: disposition, data: { outbox: true, completed_at: at, disposition },
  });
  await recordEvent(db, principal, { objectId: object.id, type: `inbox.${disposition}` });
  return { ok: true, item: await inboxViewResolved(db, principal, updated) };
}

// --------------------------------------------------------- artifact views ---

// --------------------------------------------------------------- messages ---

/** Append one conversation message to an artifact. Used by feedback, replies and results. */
export async function appendMessage(db: Db, principal: Principal, artifactObjectId: string, input: {
  role: 'user' | 'agent' | 'system'; text: string; requestId?: string | null; id?: string; createdAt?: string;
  kind?: string; baseRevisionId?: string | null; revisionId?: string | null;
  authorId?: string | null; authorKind?: 'human' | 'agent' | 'system' | null;
  workflow?: string | null; attachments?: string[]; execution?: Record<string, unknown> | null;
  sourceMessageId?: string | null; sourceSessionId?: string | null;
  textSource?: 'authored' | 'generated' | 'agent';
}) {
  const id = input.id || uuid();
  await messageStatement(db, principal.workspaceId, {
    ...input,
    id,
    artifactId: artifactObjectId,
    authorId: input.authorId ?? principal.id,
    authorKind: input.authorKind ?? (principal.kind === 'agent' ? 'agent' : 'human'),
    createdBy: principal.id,
  }).run();
  return id;
}

/**
 * Rebuild the user message for a queued action whose message row is missing.
 *
 * The pre-0023 write path committed the action first and appended the message in
 * a second statement. A crash between them left a claimable action with no
 * message, and every retry short-circuited on the idempotency key. The action's
 * persisted input is still the verbatim request, so the message can be restored
 * exactly — this is recovery from stored data, never reconstruction.
 */
async function recoverRequestMessage(
  db: Db, principal: Principal, artifactObjectId: string, action: any,
): Promise<boolean> {
  const key = String(action?.idempotency_key || '').replace(/:retry:.*$/, '');
  const payload = json(action?.input_json);
  const fromPayload = typeof payload?.message_id === 'string' && payload.message_id ? payload.message_id : null;
  const derived = key ? await messageIdFor(principal.workspaceId, artifactObjectId, key) : null;
  const carried = await findRequestMessage(db, principal.workspaceId, [String(action.id || ''), fromPayload || '']);
  const byId = derived
    ? await first(db, 'SELECT id FROM obj_objects WHERE id = ? AND workspace_id = ?', derived, principal.workspaceId)
    : null;
  if (carried || byId) return false;
  const text = String(payload?.text ?? '');
  const kind = payload?.kind === 'workflow' ? MESSAGE_KINDS.workflowRequest : MESSAGE_KINDS.feedback;
  const authored = text.trim().length > 0;
  if (!authored && kind === MESSAGE_KINDS.feedback) return false;
  await messageStatement(db, principal.workspaceId, {
    id: derived || undefined,
    role: 'user',
    kind,
    text: authored ? text : `Run workflow: ${String(payload?.workflow || '')}`,
    textSource: authored ? 'authored' : 'generated',
    artifactId: artifactObjectId,
    requestId: String(action.id),
    baseRevisionId: payload?.base_revision_id || null,
    authorId: principal.id,
    authorKind: 'human',
    workflow: payload?.workflow || null,
    attachments: Array.isArray(payload?.image_ids) ? payload.image_ids : [],
    execution: { status: String(action.status || 'pending'), action_id: String(action.id), recovered: true },
    createdAt: action.created_at,
    createdBy: principal.id,
  }).run();
  return true;
}

// ---------------------------------------------------------------- reviews ---

async function loadReviewPayload(db: Db, object: any) {
  if (!object?.currentRevisionId) return { summary: '', findings: [] as any[] };
  const rev: any = await first(db, 'SELECT content FROM obj_revisions WHERE id = ? AND object_id = ?',
    object.currentRevisionId, object.id);
  const parsed = json(rev?.content, {});
  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    findings: Array.isArray(parsed.findings) ? parsed.findings : [],
  };
}

function reviewView(object: any, payload: { summary: string; findings: any[] }) {
  const d = object.data || {};
  return {
    id: object.id,
    externalId: object.externalId,
    workflow: d.workflow_id || null,
    resultKind: 'review',
    targetObjectId: d.target_object_id || null,
    targetRevisionId: d.target_revision_id || null,
    actionId: d.action_id || null,
    agent: d.agent || null,
    summary: d.summary || payload.summary || '',
    findingCount: payload.findings.length,
    findings: payload.findings,
    notes: d.notes && typeof d.notes === 'object' ? d.notes : {},
    overallNote: d.overall_note || '',
    createdAt: object.createdAt,
    completedAt: d.completed_at || object.createdAt,
  };
}

/**
 * Persist a structured review against one immutable revision. Creates a review
 * object plus one immutable revision holding the findings; never creates a
 * document revision. Idempotent per originating action.
 */
export async function publishReview(db: Db, principal: Principal, articleId: string, input: {
  revisionId: string; workflow: string; actionId?: string | null; agent?: string;
  summary?: string; findings?: unknown; id?: string; createdAt?: string; provenance?: any;
}) {
  const artifact = await resolveArtifact(db, principal, articleId);
  if (!artifact) return { error: 'unknown_article' as const };
  const revision: any = await first(db,
    'SELECT id, number, content FROM obj_revisions WHERE id = ? AND object_id = ?',
    input.revisionId, artifact.id);
  if (!revision) return { error: 'unknown_revision' as const };

  const externalId = input.actionId ? `review:${input.actionId}` : `review:${input.id || uuid()}`;
  const existing = await getObjectByExternal(db, principal, KINDS.review, externalId);
  if (existing) {
    return { review: reviewView(existing, await loadReviewPayload(db, existing)), duplicate: true };
  }

  const findings = anchorFindings(revision.content, input.findings);
  const summary = clampText(input.summary, 4000);
  const at = input.createdAt || nowIso();
  const object = await createObject(db, principal, {
    kind: KINDS.review, title: `Critique · ${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}`,
    externalId, data: {
      workflow_id: input.workflow || null,
      target_object_id: artifact.id,
      target_revision_id: revision.id,
      target_revision_number: revision.number,
      action_id: input.actionId || null,
      agent: input.agent || principal.id,
      summary,
      finding_count: findings.length,
      notes: {},
      overall_note: '',
      completed_at: at,
    },
  });
  const content = JSON.stringify({ summary, findings }, null, 0);
  const rev = await createRevision(db, principal, object!.id, {
    content, source: 'review', actor: input.agent || principal.id, provenance: input.provenance,
  });
  if ('error' in rev) return { error: rev.error } as any;
  await addRelation(db, principal, object!.id, { toObjectId: artifact.id, relation: 'reviews' });
  await recordEvent(db, principal, {
    objectId: object!.id, type: 'review.published',
    payload: {
      target_object_id: artifact.id, target_revision_id: revision.id,
      finding_count: findings.length, workflow: input.workflow || null,
    },
  });
  const fresh = await getObject(db, principal, object!.id);
  return { review: reviewView(fresh, { summary, findings }), duplicate: false };
}

/**
 * Finish an agent action with whatever result the workflow declared: a structured
 * review, a new revision, or prose only. Branching is on the persisted result and
 * the declared result kind — never on the wording of the reply.
 */
export async function completeActionWithResult(db: Db, principal: Principal, id: string, input: {
  reply?: string; markdown?: string; review?: { summary?: string; findings?: unknown } | null;
  token?: string; dispositions?: unknown; provenance?: any; requireProvenance?: boolean;
  // The hosted bridge publishes the revision itself (deterministic id) and then
  // reports it here; without this the action completed with no revision link and
  // the chat could not say which revision came from the request.
  revisionId?: string | null;
  /** Runner evidence for a direct execute (see inbox-verification.ts). */
  proof?: unknown;
}) {
  const action: any = await first(db,
    'SELECT * FROM obj_agent_actions WHERE id = ? AND workspace_id = ?', id, principal.workspaceId);
  if (!action) return { error: 'not_found' as const };
  if (action.status === 'completed') return { ok: true, duplicate: true } as any;
  // Fencing: only the current claim holder may publish a result.
  if (action.claim_token && action.claim_token !== input.token) return { error: 'claim_lost' as const } as any;
  if (!['claimed', 'working', 'needs_input'].includes(String(action.status))) {
    return { error: 'invalid_transition' as const } as any;
  }
  // Workflow actions (workflow.install/update/pause/…/run) are addressed to an
  // installation row, not to an object. Their durable result is the observation
  // the bridge already posted to /workflow-installations/:id/verify, so
  // completing one is an acknowledgement of the agent's reply — requiring an
  // obj_objects row here made every workflow operation fail with unknown_object.
  if (String(action.action || '').startsWith('workflow.')) {
    await completeAction(db, principal, id, { reply: input.reply, token: input.token });
    return { ok: true, review: null, revision: null } as any;
  }
  const inputJson = json(action.input_json);
  if (!action.object_id) return { error: 'unknown_object' as const };
  const object = await getObject(db, principal, action.object_id);
  if (!object) return { error: 'unknown_object' as const };

  const declared = action.workflow ? workflowResultKind(action.workflow) : 'revision';
  let review: any = null;
  let revision: any = null;

  if (input.review && Array.isArray(input.review.findings)) {
    const res = await publishReview(db, principal, object.externalId || object.id, {
      revisionId: String(inputJson.base_revision_id || object.currentRevisionId),
      workflow: action.workflow || 'blog-critic',
      actionId: id, agent: action.agent || 'openclaw',
      summary: input.review.summary, findings: input.review.findings,
      provenance: input.provenance,
    });
    if ('error' in res) return { error: (res as any).error } as any;
    review = res.review;
  } else if (String(input.markdown || '').trim()) {
    const res = await createRevision(db, principal, object.id, {
      content: String(input.markdown), source: action.request_kind || 'feedback',
      expectedRevisionId: inputJson.base_revision_id || null,
      provenance: input.provenance, requireProvenance: input.requireProvenance,
    });
    if ('error' in res) return { error: (res as any).error, currentRevisionId: (res as any).currentRevisionId } as any;
    revision = res.revision;
    await recordEvent(db, principal, { objectId: object.id, type: 'revision.published', payload: revision });
  } else if (declared === 'revision' && action.request_kind === 'workflow') {
    // A revision workflow can legitimately decide nothing needs to change. That is
    // not a failure: complete it and record that no revision was published, so the
    // UI shows the agent's reply instead of a stuck action.
    await recordEvent(db, principal, {
      objectId: object.id, type: 'revision.skipped', payload: { action_id: id, workflow: action.workflow },
    });
  }
  if (!revision && input.revisionId) {
    // The bridge already published the revision; accept the association only if
    // the revision really belongs to this artifact.
    const row: any = await first(db,
      'SELECT id, number, created_at FROM obj_revisions WHERE id = ? AND object_id = ?',
      String(input.revisionId), object.id);
    if (row) revision = { id: row.id, number: row.number, created_at: row.created_at };
  }

  const done: any = await completeAction(db, principal, id, {
    reply: input.reply, revisionId: revision?.id, token: input.token, dispositions: input.dispositions,
    proof: input.proof,
  });
  return {
    ok: true, review, revision,
    // A direct execute reports whether the bounded action was proven applied.
    ...(done?.execution ? { applied: done.applied, execution: done.execution } : {}),
  } as any;
}

async function getReviewObject(db: Db, principal: Principal, idOrExternal: string) {
  const byId = await getObject(db, principal, idOrExternal);
  if (byId && byId.kind === KINDS.review) return byId;
  return getObjectByExternal(db, principal, KINDS.review, idOrExternal);
}

export async function getReview(db: Db, principal: Principal, idOrExternal: string) {
  const object = await getReviewObject(db, principal, idOrExternal);
  if (!object) return null;
  return reviewView(object, await loadReviewPayload(db, object));
}

export async function listReviews(db: Db, principal: Principal, articleId: string, opts: {
  revisionId?: string | null; limit?: number;
} = {}) {
  const artifact = await resolveArtifact(db, principal, articleId);
  if (!artifact) return null;
  const limit = Math.min(Math.max(Number(opts.limit || 50), 1), 100);
  const args: any[] = [principal.workspaceId, KINDS.review, artifact.id];
  let where = `workspace_id = ? AND kind = ? AND deleted_at IS NULL
    AND json_extract(data_json, '$.target_object_id') = ?`;
  if (opts.revisionId) {
    where += ` AND json_extract(data_json, '$.target_revision_id') = ?`;
    args.push(opts.revisionId);
  }
  const rows = await all(db,
    `SELECT * FROM obj_objects WHERE ${where} ORDER BY created_at DESC, id ASC LIMIT ?`, ...args, limit);
  const reviews = [];
  for (const row of rows) {
    const object = hydrate(row);
    const payload = await loadReviewPayload(db, object);
    const view = reviewView(object, payload);
    reviews.push({
      id: view.id, workflow: view.workflow, targetRevisionId: view.targetRevisionId,
      findingCount: view.findingCount, summary: view.summary, createdAt: view.createdAt,
      noteCount: Object.keys(view.notes).length, overallNote: view.overallNote,
    });
  }
  return { reviews };
}

/** Latest applicable review for one revision (optionally a specific artifact). */
export async function latestReviewFor(db: Db, principal: Principal, artifactObjectId: string, revisionId: string) {
  const row = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.target_object_id') = ?
       AND json_extract(data_json, '$.target_revision_id') = ?
     ORDER BY created_at DESC LIMIT 1`,
    principal.workspaceId, KINDS.review, artifactObjectId, revisionId);
  if (!row) return null;
  const object = hydrate(row);
  return reviewView(object, await loadReviewPayload(db, object));
}

export async function setFindingNote(db: Db, principal: Principal, reviewId: string, findingId: string, note: string | null) {
  const object = await getReviewObject(db, principal, reviewId);
  if (!object) return { error: 'not_found' as const };
  const payload = await loadReviewPayload(db, object);
  if (!payload.findings.some((f: any) => f && f.id === findingId)) return { error: 'unknown_finding' as const };
  const notes = { ...(object.data.notes || {}) };
  const text = note == null ? '' : clampText(note, 4000).trim();
  if (text) notes[findingId] = text;
  else delete notes[findingId];
  await updateObject(db, principal, object.id, { data: { notes } });
  await recordEvent(db, principal, {
    objectId: object.id, type: text ? 'review.note.saved' : 'review.note.removed',
    payload: { finding_id: findingId },
  });
  const fresh = await getObject(db, principal, object.id);
  return { review: reviewView(fresh!, payload) };
}

export async function setReviewNote(db: Db, principal: Principal, reviewId: string, note: string | null) {
  const object = await getReviewObject(db, principal, reviewId);
  if (!object) return { error: 'not_found' as const };
  const overall_note = note == null ? '' : clampText(note, 8000).trim();
  await updateObject(db, principal, object.id, { data: { overall_note } });
  await recordEvent(db, principal, { objectId: object.id, type: 'review.note.saved', payload: { overall: true } });
  const fresh = await getObject(db, principal, object.id);
  return { review: reviewView(fresh!, await loadReviewPayload(db, fresh!)) };
}

/** Everything an authoring workflow needs, fetched from the API — never from chat. */
export async function critiqueContext(db: Db, principal: Principal, articleId: string, opts: {
  revisionId?: string | null;
} = {}) {
  const artifact = await resolveArtifact(db, principal, articleId);
  if (!artifact) return null;
  const revisionId = opts.revisionId || artifact.currentRevisionId;
  const revision: any = revisionId
    ? await first(db, 'SELECT id, number, content, created_at FROM obj_revisions WHERE id = ? AND object_id = ?', revisionId, artifact.id)
    : null;
  const review = revision ? await latestReviewFor(db, principal, artifact.id, revision.id) : null;
  const messages = await artifactMessages(db, principal.workspaceId, artifact.id);
  return {
    artifact: { id: articleId, title: artifact.title, objectId: artifact.id },
    revision: revision ? { id: revision.id, number: revision.number, markdown: revision.content } : null,
    review: review || null,
    notes: review?.notes || {},
    overallNote: review?.overallNote || '',
    conversation: messages.map((m) => {
      const view = messageView(m);
      return {
        id: view.id, role: view.role, kind: view.kind, text: view.text,
        request_id: view.request_id, base_revision_id: view.base_revision_id,
        revision_id: view.revision_id, created_at: view.created_at,
      };
    }),
  };
}

export async function artifactState(db: Db, principal: Principal, articleId: string) {
  // Accept either the external id (canonical URL) or the object id, so both
  // /artifacts/<slug> and /artifacts/<object-id> resolve.
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return null;
  const revisions = await all(db,
    `SELECT id, number, content_hash, source, actor, created_at, status, base_revision_id,
            request_id, message_id, request_association
       FROM obj_revisions WHERE object_id = ? ORDER BY number ASC`, object.id);
  const messages = await artifactMessages(db, principal.workspaceId, object.id);
  const actions = await all(db,
    `SELECT * FROM obj_agent_actions WHERE workspace_id = ? AND object_id = ?
      ORDER BY created_at DESC`, principal.workspaceId, object.id);
  const active = actions.find((a) => ['pending', 'claimed', 'working'].includes(a.status)) || null;
  const last = actions.find((a) => ['completed', 'failed', 'stale', 'cancelled'].includes(a.status)) || null;
  // One projection for attachments: legacy obj_assets rows (back-filled or not),
  // file-backed attachments, covers. `images` is the unchanged legacy shape
  // derived from it; `files` is the unified list (covers excluded, like images).
  const attachments = await artifactAttachments(db, principal, object.id);
  const images = attachments.images;
  const publicationRow: any = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.artifact_id') = ? ORDER BY created_at DESC LIMIT 1`,
    principal.workspaceId, KINDS.publication, object.id).catch(() => null);
  return {
    article: {
      id: articleId, title: object.title,
      canonical_path: object.data.canonical_path || '', created_at: object.createdAt,
      closed_at: object.data.closed_at || null,
    },
    currentRevisionId: object.currentRevisionId || null,
    currentNumber: revisions.length ? revisions[revisions.length - 1].number : 0,
    revisions: revisions.map((r) => ({
      id: r.id, number: r.number, sha256: r.content_hash, source: r.source,
      workflow: null, created_at: r.created_at,
      base_revision_id: r.base_revision_id || null,
      request_id: r.request_id || null, message_id: r.message_id || null,
      request_association: r.request_association || null,
    })),
    events: messages.map(messageView),
    conversation: {
      id: conversationIdFor(object.id),
      message_count: messages.length,
      // A historical row has no message_kind; role is what it always had.
      user_message_count: messages.map(messageView)
        .filter((m) => m.kind === 'user_feedback' || m.kind === 'workflow_request'
          || m.kind === 'genesis' || (m.kind === 'system' && m.role === 'user')).length,
    },
    activeRequest: active ? viewAction(active) : null,
    lastRequest: last ? viewAction(last) : null,
    reviews: await (async () => {
      const rows = await all(db,
        `SELECT id, data_json, current_revision_id, created_at FROM obj_objects
          WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
            AND json_extract(data_json, '$.target_object_id') = ?
          ORDER BY created_at DESC LIMIT 50`, principal.workspaceId, KINDS.review, object.id);
      const out = [];
      for (const r of rows) {
        const d = json(r.data_json);
        out.push({
          id: r.id, workflow: d.workflow_id || null,
          targetRevisionId: d.target_revision_id || null,
          targetRevisionNumber: d.target_revision_number || null,
          findingCount: Number(d.finding_count || 0),
          summary: d.summary || '',
          notes: d.notes && typeof d.notes === 'object' ? d.notes : {},
          overallNote: d.overall_note || '',
          createdAt: r.created_at,
        });
      }
      return out;
    })(),
    workflowResultKinds: await workflowKindsFor(db, principal),
    files_folder_id: attachments.files_folder_id,
    files: attachments.files,
    masthead: attachments.masthead,
    mastheadCandidates: attachments.mastheadCandidates,
    publication: publicationRow ? publicationView(publicationRow) : null,
    images: images.map((i: any) => ({ ...i, request_id: i.request_id || null })),
  };
}

export function publicationView(row: any) {
  const d = json(row?.data_json);
  return {
    id: row?.id || null, artifact_id: d.artifact_id || null, revision_id: d.revision_id || null,
    url: d.url || null, status: d.status || 'unknown', destination: d.destination || null,
    published_at: d.published_at || null, updated_at: row?.updated_at || null,
  };
}

/** One publication record per artifact. Re-publishing updates it rather than duplicating. */
export async function recordPublication(db: Db, principal: Principal, articleId: string, input: {
  revisionId?: string | null; url?: string | null; status: string; destination?: string | null;
  at?: string; detail?: any;
}) {
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return { error: 'unknown_article' as const };
  const at = input.at || nowIso();
  const data = {
    artifact_id: object.id, revision_id: input.revisionId || object.currentRevisionId,
    url: input.url || null, status: input.status,
    destination: input.destination || 'notes-from-the-loop',
    published_at: input.status === 'published' ? at : null,
    detail: input.detail || null,
  };
  const existing: any = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.artifact_id') = ? ORDER BY created_at DESC LIMIT 1`,
    principal.workspaceId, KINDS.publication, object.id);
  const id = existing?.id || uuid();
  if (existing) {
    await run(db,
      `UPDATE obj_objects SET data_json = ?, title = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`,
      JSON.stringify(data), `Published · ${articleId}`, at, id, principal.workspaceId);
  } else {
    await run(db,
      `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      id, principal.workspaceId, KINDS.publication, `publication_${object.id}`, `Published · ${articleId}`,
      JSON.stringify(data), at, at, principal.id);
  }
  await run(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 'publishes', '{}', ?) ON CONFLICT(from_object_id, to_object_id, relation) DO NOTHING`,
    uuid(), principal.workspaceId, id, object.id, at);
  await recordEvent(db, principal, { objectId: object.id, type: `publication.${input.status}`, payload: { url: data.url } });
  return { ok: true, publication: { id, ...data } };
}

export async function artifactList(db: Db, principal: Principal) {
  const rows = await all(db,
    `SELECT o.id, o.title, o.created_at, o.data_json, o.updated_at,
            (SELECT number FROM obj_revisions r WHERE r.object_id = o.id ORDER BY number DESC LIMIT 1) AS current_number,
            (SELECT created_at FROM obj_revisions r WHERE r.object_id = o.id ORDER BY number DESC LIMIT 1) AS rev_updated
       FROM obj_objects o
      WHERE o.workspace_id = ? AND o.kind = ? AND o.deleted_at IS NULL
      ORDER BY o.created_at DESC`, principal.workspaceId, KINDS.artifact);
  return rows.map((r) => ({
    id: r.id, title: r.title, created_at: r.created_at,
    closed_at: json(r.data_json).closed_at || null,
    current_number: r.current_number || 1, updated_at: r.rev_updated || r.updated_at,
  }));
}

export async function artifactRevisionMarkdown(db: Db, principal: Principal, revisionId: string) {
  return first(db,
    `SELECT r.* FROM obj_revisions r JOIN obj_objects o ON o.id = r.object_id
      WHERE r.id = ? AND o.workspace_id = ?`, revisionId, principal.workspaceId);
}

export async function submitFeedback(db: Db, principal: Principal, articleId: string, input: {
  baseRevisionId?: string; kind?: string; workflow?: string; text?: string;
  idempotencyKey: string; imageIds?: string[]; fileIds?: string[]; reviewId?: string;
  confirm?: boolean;
  options?: Record<string, unknown>;
}) {
  // Artifact list URLs use the internal object id, while older/canonical URLs use
  // the external article id. Keep writes aligned with artifactState(), which
  // already accepts both forms.
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return { error: 'unknown_article' as const };
  if (!input.idempotencyKey) return { error: 'missing_idempotency_key' as const };
  const kind = input.kind === 'workflow' ? 'workflow' : 'feedback';
  const text = clampText(input.text, 20000);
  const workflow = kind === 'workflow' ? String(input.workflow || '') : null;
  if (kind === 'workflow' && !WORKFLOWS.includes(workflow!)) {
    // The installed-skill catalog is workspace scoped and may contain workflows
    // that are not part of Orbit's legacy built-in set. The selector is sourced
    // from this same catalog, so accept an active Artifact workflow selected there.
    const catalogWorkflow = await first(db, `SELECT skill FROM obj_workflows
      WHERE workspace_id = ? AND skill = ? AND workflow = 'artifact' AND active = 1`,
    principal.workspaceId, workflow);
    if (!catalogWorkflow) return { error: 'unknown_workflow' as const };
  }
  if (kind === 'feedback' && !text.trim()) return { error: 'empty_feedback' as const };
  if (input.baseRevisionId && input.baseRevisionId !== object.currentRevisionId) {
    return { error: 'stale_base' as const, currentRevisionId: object.currentRevisionId };
  }
  const existing = await first(db,
    'SELECT id, status, idempotency_key, input_json, created_at, object_id FROM obj_agent_actions WHERE workspace_id = ? AND idempotency_key = ?',
    principal.workspaceId, input.idempotencyKey);
  // The key is unique per workspace, not per artifact. A key reused on a different
  // artifact is a different request: never answer it with (or repair it into) the
  // other artifact's conversation.
  if (existing && String((existing as any).object_id) !== object.id) {
    return { error: 'idempotency_key_conflict' as const };
  }
  // A terminal failure does not consume the key: a manual retry must be able to run.
  const retryingFailed = Boolean(existing && ['failed'].includes(String((existing as any).status)));
  if (existing && !retryingFailed) {
    // The action is the durable record of the request. If an earlier crash landed
    // the action without its message (the pre-0023 two-step write), restore the
    // message from that persisted payload rather than reporting success over a
    // conversation that has a hole in it.
    const recovered = await recoverRequestMessage(db, principal, object.id, existing);
    return { ok: true, requestId: existing.id, duplicate: true, status: existing.status, recovered };
  }
  const idemKey = retryingFailed ? `${input.idempotencyKey}:retry:${uuid()}` : input.idempotencyKey;

  const actionId = uuid();
  // Deterministic per (workspace, artifact, base idempotency key): a retry of the
  // same request can never append a second copy of the person's text. A retry
  // attempt carries `<key>:retry:<uuid>` so each attempt is its own action row,
  // but the message belongs to the person, not the attempt — derive it from the
  // base key or a second manual retry would insert a duplicate row.
  const messageId = await messageIdFor(
    principal.workspaceId, object.id, input.idempotencyKey.replace(/:retry:.*$/, ''),
  );
  const at = nowIso();
  const baseId = input.baseRevisionId || object.currentRevisionId;
  const baseRow: any = baseId
    ? await first(db, 'SELECT number FROM obj_revisions WHERE id = ? AND object_id = ?', baseId, object.id)
    : null;
  // The original text is the person's. A bare workflow run has no original text,
  // so the stored label is marked generated instead of being passed off as authored.
  const authored = text.trim().length > 0;
  const messageText = authored ? text : `Run workflow: ${workflow || ''}`;
  const messageKind = kind === 'workflow' ? MESSAGE_KINDS.workflowRequest : MESSAGE_KINDS.feedback;
  const imageIds = (input.imageIds || []).slice(0, 8);
  // Files attached to this request: accept attachment ids, file ids or legacy
  // asset ids; an existing unattached Orbit file is attached here (idempotent).
  const fileRefs = (Array.isArray(input.fileIds) ? input.fileIds : [])
    .filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 128).slice(0, 8);
  const fileResolution = fileRefs.length
    ? await resolveFeedbackFiles(db, principal, object.id, fileRefs)
    : { attachmentIds: [] as string[] };
  const attachmentIds = fileResolution.attachmentIds;
  let attachmentFiles: Record<string, any>[] = [];
  if (attachmentIds.length) {
    const projection = await artifactAttachments(db, principal, object.id);
    const byId = new Map(projection.attachments.map((a) => [a.id, a]));
    attachmentFiles = attachmentIds.map((id) => byId.get(id)).filter(Boolean).map((a: any) => ({
      attachment_id: a.id, file_id: a.file_id || null, filename: a.filename, mime: a.mime,
      file_kind: a.file_kind, size: a.size, role: a.role, url: a.url,
      legacy_asset_id: a.legacy_asset_id || null,
    }));
  }
  const payload = {
    text, workflow, kind, base_revision_id: baseId,
    image_ids: imageIds,
    // New: attachment relationships carried by this request. Agents get the
    // file ids so they can retrieve the bytes through the Files API / CLI.
    file_ids: attachmentIds,
    files: attachmentFiles,
    review_id: input.reviewId || null,
    // Authorization for a side-effecting workflow travels with the action payload:
    // the bridge refuses `artifact.publish` unless options.confirm === true. A
    // top-level confirm from the caller is folded in here so an explicit
    // authorization cannot be accepted and then silently dropped (D4).
    options: {
      ...(input.options && typeof input.options === 'object' ? input.options : {}),
      ...(input.confirm === true ? { confirm: true } : {}),
    },
    // The message row this action answers. The action -> message edge does not
    // depend on the message column surviving a later request.
    message_id: messageId,
    ...(retryingFailed ? { retry_of: String((existing as any).id) } : {}),
  };
  const messageInput = {
    id: messageId,
    role: 'user' as const,
    kind: messageKind,
    text: messageText,
    textSource: authored ? 'authored' as const : 'generated' as const,
    artifactId: object.id,
    conversationId: conversationIdFor(object.id),
    requestId: actionId,
    baseRevisionId: baseId || null,
    baseRevisionNumber: baseRow ? Number(baseRow.number) : null,
    authorId: principal.id,
    authorKind: 'human' as const,
    workflow: workflow || null,
    attachments: [...imageIds, ...attachmentIds],
    execution: { status: 'pending', action_id: actionId, updated_at: at },
    createdAt: at,
    createdBy: principal.id,
  };
  // One D1 batch: the action that will be claimed and the message that explains
  // it commit together. There is no instant at which an agent can start work on
  // a request whose text is not yet durable, and a failed batch leaves neither.
  const stmts = [
    stmt(db, `INSERT INTO obj_agent_actions
        (id, workspace_id, object_id, agent, action, status, idempotency_key, input_json, created_at, request_kind, workflow)
       VALUES (?, ?, ?, 'openclaw', ?, 'pending', ?, ?, ?, ?, ?)`,
      actionId, principal.workspaceId, object.id, kind, idemKey,
      JSON.stringify(payload), at, kind, workflow),
    stmt(db, `INSERT INTO obj_objects
        (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      actionId, principal.workspaceId, KINDS.feedback, actionId,
      kind === 'workflow' ? `Run workflow: ${workflow}` : text.slice(0, 120),
      JSON.stringify({ text, workflow, kind, action_id: actionId }), at, at, principal.id),
    stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'targets', '{}', ?)`, uuid(), principal.workspaceId, actionId, object.id, at),
    messageStatement(db, principal.workspaceId, messageInput),
  ];
  if (baseId) {
    stmts.push(stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'references', '{}', ?)`,
      uuid(), principal.workspaceId, actionId, baseId, at));
  }
  if (input.reviewId) {
    stmts.push(stmt(db, `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'informed_by', '{}', ?)`,
      uuid(), principal.workspaceId, actionId, String(input.reviewId), at));
  }
  await batch(db, stmts);
  for (const imgId of imageIds) {
    // An attached image belongs to the request that carried it, so the chat can
    // show it under the exact message and a later submission does not re-send it.
    await run(db,
      'UPDATE obj_assets SET include_flag = 1, request_id = COALESCE(request_id, ?) WHERE id = ? AND object_id = ?',
      actionId, imgId, object.id);
  }
  // Attribute every attachment carried by this request to the action, so the
  // unified `files` list and re-loaded chats show it under the same message.
  const legacyLinked: string[] = [];
  if (imageIds.length) {
    const marks = imageIds.map(() => '?').join(',');
    const rows = await all(db,
      `SELECT id FROM obj_artifact_files
        WHERE workspace_id = ? AND artifact_id = ? AND legacy_asset_id IN (${marks})`,
      principal.workspaceId, object.id, ...imageIds);
    for (const r of rows) legacyLinked.push(r.id);
  }
  await markAttachmentsInRequest(db, principal, actionId, [...new Set([...attachmentIds, ...legacyLinked])]);
  // A retry reuses the same message row (ON CONFLICT DO NOTHING above); keep its
  // execution mirror pointed at the attempt that is actually queued now.
  if (retryingFailed) {
    await setMessageExecution(db, principal.workspaceId, actionId, {
      status: 'pending', action_id: actionId, updated_at: at, retried_at: at,
    }, messageId);
  }
  return { ok: true, requestId: actionId, duplicate: false, status: 'pending', messageId };
}

export async function closeArtifact(db: Db, principal: Principal, articleId: string, closed: boolean) {
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return null;
  const at = closed ? nowIso() : null;
  await updateObject(db, principal, object.id, { data: { closed_at: at } });
  await recordEvent(db, principal, {
    objectId: object.id, type: closed ? 'artifact.closed' : 'artifact.reopened',
  });
  return { ok: true, id: articleId, closed };
}

export function assetView(a: any) {
  return {
    id: a.id, filename: a.filename, mime: a.mime, size: a.size,
    role: a.role || 'auto', resolved_role: a.resolved_role || null,
    state: a.asset_state || 'inline', provider: a.provider || null,
    reference_asset_id: a.reference_asset_id || null, revision_id: a.revision_id || null,
    include_flag: a.include_flag, instruction: a.instruction || null,
    created_at: a.created_at,
  };
}

/** Replace the active masthead atomically: one active row per artifact, enforced by index. */
export async function setActiveMasthead(db: Db, principal: Principal, articleId: string, assetId: string) {
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return { error: 'unknown_article' as const };
  const asset: any = await first(db,
    'SELECT * FROM obj_assets WHERE id = ? AND object_id = ? AND workspace_id = ?',
    assetId, object.id, principal.workspaceId);
  if (!asset) return { error: 'unknown_asset' as const };
  if (asset.role !== 'masthead') return { error: 'not_a_masthead' as const };
  const at = nowIso();
  const link: any = await first(db,
    `SELECT id FROM obj_artifact_files WHERE workspace_id = ? AND artifact_id = ? AND legacy_asset_id = ? AND role = 'cover'`,
    principal.workspaceId, object.id, assetId);
  const stmts = [
    stmt(db, `UPDATE obj_assets SET asset_state = 'historical'
              WHERE object_id = ? AND workspace_id = ? AND asset_state = 'active'`, object.id, principal.workspaceId),
    stmt(db, `UPDATE obj_assets SET asset_state = 'active'
              WHERE id = ? AND object_id = ? AND workspace_id = ?`, assetId, object.id, principal.workspaceId),
  ];
  if (link) {
    // Keep the relationship row (what the unified list reads) in step with the
    // legacy flag: at most one active cover per artifact.
    stmts.push(
      stmt(db, `UPDATE obj_artifact_files SET state = 'historical'
                WHERE workspace_id = ? AND artifact_id = ? AND role = 'cover' AND state = 'active' AND id != ?`,
        principal.workspaceId, object.id, link.id),
      stmt(db, `UPDATE obj_artifact_files SET state = 'active' WHERE id = ? AND workspace_id = ?`,
        link.id, principal.workspaceId),
    );
  }
  await batch(db, stmts);
  const rows = await all(db, 'SELECT * FROM obj_assets WHERE object_id = ? ORDER BY created_at ASC', object.id);
  await recordEvent(db, principal, { objectId: object.id, type: 'masthead.selected', payload: { asset_id: assetId } });
  return {
    ok: true, at,
    masthead: assetView(rows.find((r: any) => r.id === assetId)),
    images: rows.map(assetView).filter((a: any) => a.role !== 'masthead' || a.state !== 'historical'),
  };
}

export async function addAsset(db: Db, principal: Principal, articleId: string, input: {
  filename: string; mime: string; bytes: Uint8Array; instruction?: string; id?: string; createdAt?: string;
  role?: string; provider?: string; referenceAssetId?: string; assetState?: string; revisionId?: string;
  meta?: Record<string, unknown>;
}) {
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return { error: 'unknown_article' as const };
  const id = input.id || uuid();
  const role = input.role === 'masthead' ? 'masthead' : 'auto';
  const state = role === 'masthead'
    ? (input.assetState === 'candidate' ? 'candidate' : 'active')
    : 'inline';
  const at = input.createdAt || nowIso();
  const inserts = [];
  // A new active masthead supersedes the old one; the previous image stays as history.
  if (role === 'masthead' && state === 'active') {
    inserts.push(stmt(db, `UPDATE obj_assets SET asset_state = 'historical'
      WHERE object_id = ? AND workspace_id = ? AND asset_state = 'active'`, object.id, principal.workspaceId));
  }
  inserts.push(stmt(db,
    `INSERT INTO obj_assets (id, workspace_id, object_id, filename, mime, size, data, include_flag,
                             instruction, created_at, role, provider, reference_asset_id, asset_state, revision_id, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, principal.workspaceId, object.id, input.filename, input.mime, input.bytes.length,
    input.bytes, input.instruction || null, at, role, input.provider || null,
    input.referenceAssetId || null, state, input.revisionId || null,
    input.meta ? JSON.stringify(input.meta) : null));
  await batch(db, inserts);
  if (role === 'masthead') {
    await recordEvent(db, principal, {
      objectId: object.id, type: state === 'active' ? 'masthead.generated' : 'masthead.candidate',
      payload: { asset_id: id, provider: input.provider || null },
    });
  }
  return { ok: true, id, filename: input.filename, mime: input.mime, size: input.bytes.length, role, state };
}


/** Toggle inline-image inclusion for an artifact (v1 parity with the legacy UI). */
export async function setAssetsIncluded(db: Db, principal: Principal, articleId: string, ids: string[], include: boolean) {
  const object = await resolveArtifact(db, principal, articleId);
  if (!object) return { error: 'unknown_article' as const };
  const clean = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x.length <= 128).slice(0, 100);
  for (const id of clean) {
    // A back-filled asset's relationship row is the source of truth for role;
    // the legacy obj_assets flag mirrors it so old projections agree.
    const link: any = await first(db,
      'SELECT id, role FROM obj_artifact_files WHERE workspace_id = ? AND artifact_id = ? AND legacy_asset_id = ?',
      principal.workspaceId, object.id, id);
    if (link) {
      const nextRole = include ? 'include' : (link.role === 'cover' ? 'cover' : 'reference');
      await run(db,
        'UPDATE obj_artifact_files SET include_flag = ?, role = ? WHERE id = ? AND workspace_id = ?',
        include ? 1 : 0, nextRole, link.id, principal.workspaceId);
    }
    await run(db, 'UPDATE obj_assets SET include_flag = ? WHERE id = ? AND object_id = ? AND workspace_id = ?',
      include ? 1 : 0, id, object.id, principal.workspaceId);
  }
  return { ok: true, updated: clean.length };
}

export async function deleteAsset(db: Db, principal: Principal, id: string) {
  const row: any = await first(db,
    'SELECT id, object_id FROM obj_assets WHERE id = ? AND workspace_id = ?', id, principal.workspaceId);
  if (!row) return { error: 'not_found' as const };
  // Back-filled: removing the image from an artifact removes the relationship,
  // never the legacy asset row (published content keeps resolving) and never
  // the shared file (other artifacts may link it).
  const link: any = await first(db,
    'SELECT id, artifact_id, file_id FROM obj_artifact_files WHERE workspace_id = ? AND legacy_asset_id = ? LIMIT 1',
    principal.workspaceId, id);
  if (link) {
    const res = await detachFileAttachment(db, principal, link.artifact_id, link.file_id);
    if (!('error' in res)) return { ok: true, id, detached: true, file_id: link.file_id };
    return { error: (res as any).error };
  }
  await run(db, 'DELETE FROM obj_assets WHERE id = ? AND workspace_id = ?', id, principal.workspaceId);
  return { ok: true, id };
}

export async function getAsset(db: Db, principal: Principal, id: string) {
  return first(db,
    'SELECT mime, filename, data FROM obj_assets WHERE id = ? AND workspace_id = ?', id, principal.workspaceId);
}

// D1 hands BLOBs back in more than one shape depending on binding and runtime.
// Normalise before it reaches a Response, or the body silently ends up empty.
export function assetBytes(data: any): Uint8Array | null {
  if (data == null) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data as any)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  if (Array.isArray(data)) return Uint8Array.from(data as number[]);
  if (typeof data === 'string') {
    try { return Uint8Array.from(atob(data), (c) => c.charCodeAt(0)); }
    catch { return new TextEncoder().encode(data); }
  }
  if (typeof data === 'object') {
    if (Array.isArray((data as any).data)) return Uint8Array.from((data as any).data);
    if ((data as any).buffer instanceof ArrayBuffer) return new Uint8Array((data as any).buffer);
  }
  return null;
}

export function viewAction(a: any) {
  const input = json(a.input_json);
  const output = json(a.output_json);
  return {
    id: a.id, article_id: a.object_id, kind: a.request_kind || a.action, workflow: a.workflow,
    // The client needs this to re-open a failed request after a reload: Retry
    // resubmits with the *same* key so the server returns the same request
    // instead of appending a second copy of the person's message.
    idempotency_key: a.idempotency_key || null,
    result_kind: a.workflow ? workflowResultKind(a.workflow) : 'revision',
    text: input.text || '', status: a.status, reply: a.reply || '', error: a.error,
    worker: a.agent, created_at: a.created_at, claimed_at: a.started_at, completed_at: a.completed_at,
    attempts: Number(a.attempts || 0), max_attempts: Number(a.max_attempts || 3),
    next_attempt_at: a.next_attempt_at || null, lease_expires_at: a.lease_expires_at || null,
    base_revision_id: input.base_revision_id || null, revision_id: output.revisionId || null,
    asset_id: output.assetId || null,
    dispositions: Array.isArray(output.dispositions) ? output.dispositions : [],
  };
}
