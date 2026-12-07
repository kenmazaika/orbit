// Artifact conversation — the durable record of what a person asked an Artifact
// to become, written before the agent is allowed to start.
//
// This is a projection/helper layer over the existing object model, not a
// parallel chat store: a message is an `orbit.message` row in obj_objects, the
// same rows `artifactState()` already reads back as `events`. What changes is
// that identity, attribution, revision context and the driving request are now
// columns on the row (migration 0023) instead of incidental JSON.
//
// Invariants this module exists to hold:
//   * the user-authored text is stored verbatim (never a reconstructed prompt);
//   * the message row and the agent action it drives commit together, so the
//     action can never be claimed before its message exists;
//   * a message id is derived from the client's idempotency key, so a retry
//     cannot append a second copy;
//   * the agent reply, the produced revision and the execution status are all
//     addressable from the same request id.

import { all, first, run, stmt, type Db } from './repo.ts';
import { KINDS, clampText, json, nowIso, sha256, uuid } from './types.ts';

export const CONVERSATION_SCHEMA = 'orbit.conversation/v1';

/** What a message row *is*, independent of which side of the thread rendered it. */
export const MESSAGE_KINDS = Object.freeze({
  feedback: 'user_feedback',
  workflowRequest: 'workflow_request',
  agentReply: 'agent_reply',
  genesis: 'genesis',
  system: 'system',
});

export const USER_AUTHORED_KINDS = Object.freeze([MESSAGE_KINDS.feedback, MESSAGE_KINDS.workflowRequest]);

/** One conversation per Artifact. Deterministic, so it survives restarts and re-creation. */
export function conversationIdFor(artifactObjectId: string) {
  return `conv_${artifactObjectId}`;
}

/**
 * Message id derived from (workspace, artifact, idempotency key). Two submissions
 * of the same logical request land on the same row, so ON CONFLICT DO NOTHING is
 * a real dedupe rather than a lost message.
 */
export async function messageIdFor(workspaceId: string, artifactObjectId: string, key: string) {
  const digest = await sha256(`${workspaceId}\u0000${artifactObjectId}\u0000${key}`);
  return `msg_${digest.slice(0, 32)}`;
}

export type MessageInput = {
  id?: string;
  role: 'user' | 'agent' | 'system';
  kind?: string;
  text: string;
  artifactId: string;
  conversationId?: string;
  requestId?: string | null;
  baseRevisionId?: string | null;
  baseRevisionNumber?: number | null;
  authorId?: string | null;
  authorKind?: 'human' | 'agent' | 'system' | null;
  workflow?: string | null;
  attachments?: string[];
  revisionId?: string | null;
  execution?: Record<string, unknown> | null;
  sourceMessageId?: string | null;
  sourceSessionId?: string | null;
  sourceSessionExternalId?: string | null;
  textSource?: 'authored' | 'generated' | 'agent';
  createdAt?: string;
  createdBy?: string | null;
};

function messageData(input: MessageInput) {
  const kind = input.kind || (input.role === 'user' ? MESSAGE_KINDS.feedback : MESSAGE_KINDS.system);
  return {
    schema: CONVERSATION_SCHEMA,
    // Legacy keys kept byte-for-byte: existing readers select
    // json_extract(data_json,'$.artifact_id') and map role/text/request_id.
    artifact_id: input.artifactId,
    role: input.role,
    text: input.text,
    request_id: input.requestId || null,
    conversation_id: input.conversationId || conversationIdFor(input.artifactId),
    message_kind: kind,
    base_revision_id: input.baseRevisionId || null,
    base_revision_number: input.baseRevisionNumber ?? null,
    author_id: input.authorId || null,
    author_kind: input.authorKind || (input.role === 'user' ? 'human' : input.role === 'agent' ? 'agent' : 'system'),
    workflow: input.workflow || null,
    attachments: Array.isArray(input.attachments) ? input.attachments.slice(0, 32) : [],
    revision_id: input.revisionId || null,
    execution: input.execution || null,
    source_message_id: input.sourceMessageId || null,
    source_session_id: input.sourceSessionId || null,
    source_session_external_id: input.sourceSessionExternalId || null,
    text_source: input.textSource || (input.role === 'user' ? 'authored' : 'agent'),
  };
}

/**
 * A single INSERT statement so callers can commit the message inside the same
 * D1 batch as the action row it belongs to. conversation_seq is computed inside
 * the statement (a subquery), so concurrent writers cannot collide on the
 * ordering tiebreaker and no read-modify-write window exists.
 */
export function messageStatement(db: Db, workspaceId: string, input: MessageInput) {
  const id = input.id || uuid();
  const at = input.createdAt || nowIso();
  const conversationId = input.conversationId || conversationIdFor(input.artifactId);
  const data = messageData({ ...input, conversationId });
  return stmt(db,
    `INSERT INTO obj_objects
       (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at,
        created_by, conversation_id, conversation_seq, message_kind, request_id, base_revision_id, author_id)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?,
        ?, (SELECT COALESCE(MAX(conversation_seq), 0) + 1 FROM obj_objects WHERE workspace_id = ? AND conversation_id = ?),
        ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    id, workspaceId, KINDS.message, id,
    String(input.text || '').slice(0, 120) || '(message)',
    JSON.stringify(data), at, at, input.createdBy || input.authorId || null,
    conversationId, workspaceId, conversationId,
    data.message_kind, input.requestId || null, input.baseRevisionId || null, input.authorId || null);
}

/** Append one message immediately. Used by agent replies and genesis records. */
export async function appendConversationMessage(db: Db, workspaceId: string, input: MessageInput) {
  const id = input.id || uuid();
  await messageStatement(db, workspaceId, { ...input, id }).run();
  return id;
}

/** Every message in an Artifact's conversation, oldest first. */
export async function artifactMessages(db: Db, workspaceId: string, artifactObjectId: string) {
  return all(db,
    `SELECT id, data_json, created_at, conversation_id, conversation_seq, message_kind,
            request_id, base_revision_id, author_id
       FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND CASE WHEN json_valid(data_json) THEN json_extract(data_json, '$.artifact_id') END = ?
      ORDER BY created_at ASC, COALESCE(conversation_seq, 0) ASC, id ASC`,
    workspaceId, KINDS.message, artifactObjectId);
}

export function messageView(row: any) {
  const d = json(row.data_json);
  return {
    id: row.id,
    role: d.role || 'system',
    kind: row.message_kind || d.message_kind || 'system',
    text: d.text || '',
    text_source: d.text_source || null,
    request_id: row.request_id ?? d.request_id ?? null,
    conversation_id: row.conversation_id ?? d.conversation_id ?? null,
    seq: row.conversation_seq ?? null,
    base_revision_id: row.base_revision_id ?? d.base_revision_id ?? null,
    base_revision_number: d.base_revision_number ?? null,
    revision_id: d.revision_id || null,
    author_id: row.author_id ?? d.author_id ?? null,
    author_kind: d.author_kind || null,
    workflow: d.workflow || null,
    attachments: Array.isArray(d.attachments) ? d.attachments : [],
    execution: d.execution || null,
    source_message_id: d.source_message_id || null,
    source_session_id: d.source_session_id || null,
    source_session_external_id: d.source_session_external_id || null,
    created_at: row.created_at,
  };
}

/**
 * Mirror an action's execution status onto the message that requested it.
 * The action row stays the source of truth; this copy is what keeps the
 * conversation readable after the action is swept or superseded by a later
 * request. No-op when the request has no message (e.g. non-artifact actions).
 */
export async function setMessageExecution(
  db: Db, workspaceId: string, requestId: string,
  patch: Record<string, unknown>, messageId?: string | null,
) {
  const row: any = messageId
    ? await first(db, 'SELECT id, data_json FROM obj_objects WHERE id = ? AND workspace_id = ? AND kind = ?',
      messageId, workspaceId, KINDS.message)
    : null;
  const target = row || await first(db,
    `SELECT id, data_json FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND request_id = ?
      ORDER BY created_at ASC LIMIT 1`, workspaceId, KINDS.message, requestId);
  if (!target) return null;
  const data = json(target.data_json);
  const previous = data.execution && typeof data.execution === 'object' ? data.execution : {};
  const attempts = Array.isArray(previous.attempts) ? previous.attempts.slice(-9) : [];
  if (patch.status) {
    attempts.push({ action_id: requestId, status: String(patch.status), at: String(patch.updated_at || nowIso()) });
  }
  data.execution = { ...previous, ...patch, action_id: requestId, attempts };
  await run(db, 'UPDATE obj_objects SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
    JSON.stringify(data), nowIso(), target.id, workspaceId);
  return target.id;
}

/** True when a message row already exists for this request (either identity). */
export async function findRequestMessage(db: Db, workspaceId: string, requestIds: string[]) {
  const ids = requestIds.filter(Boolean);
  if (!ids.length) return null;
  return first(db,
    `SELECT id, data_json FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND request_id IN (${ids.map(() => '?').join(',')})
      ORDER BY created_at ASC LIMIT 1`,
    workspaceId, KINDS.message, ...ids);
}

/**
 * Record the Artifact's originating user request. `source` is either an explicit
 * caller-supplied original message or a message that already exists in a Work
 * session; in both cases the text is copied verbatim with a pointer back to the
 * row it came from. Nothing is synthesised when no original exists.
 */
export async function recordArtifactGenesis(
  db: Db, workspaceId: string, artifactObjectId: string,
  origin: { text: string; authorId?: string | null; authorKind?: 'human' | 'agent' | 'system';
    sourceMessageId?: string | null; sourceSessionId?: string | null;
    sourceSessionExternalId?: string | null; createdAt?: string },
) {
  const text = String(origin.text ?? '');
  if (!text.trim()) return null;
  const kind = origin.authorKind === 'agent' ? MESSAGE_KINDS.system : MESSAGE_KINDS.genesis;
  const row = await first(db, 'SELECT id FROM obj_objects WHERE id = ? AND workspace_id = ?',
    `msg_genesis_${artifactObjectId}`, workspaceId);
  if (row) return null;
  return appendConversationMessage(db, workspaceId, {
    id: `msg_genesis_${artifactObjectId}`,
    role: origin.authorKind === 'agent' ? 'agent' : 'user',
    kind,
    text,
    artifactId: artifactObjectId,
    authorId: origin.authorId || null,
    authorKind: origin.authorKind || 'human',
    sourceMessageId: origin.sourceMessageId || null,
    sourceSessionId: origin.sourceSessionId || null,
    sourceSessionExternalId: origin.sourceSessionExternalId || null,
    createdAt: origin.createdAt,
    textSource: origin.authorKind === 'agent' ? 'agent' : 'authored',
  });
}

/**
 * Work → Artifact: the deliverable's originating request already exists as the
 * Work session's first user turn. Copy it into the Artifact conversation by
 * value, keeping source_message_id, so the Artifact keeps its own durable
 * record even after the session is archived. A session with no user turn
 * records nothing.
 */
export async function recordArtifactGenesisFromWork(
  db: Db, workspaceId: string, artifactObjectId: string, sessionRef: string,
) {
  const session: any = await first(db,
    `SELECT id, external_id, created_at FROM obj_objects
      WHERE workspace_id = ? AND kind = 'orbit.work' AND deleted_at IS NULL
        AND (id = ? OR external_id = ? OR slug = ?) LIMIT 1`,
    workspaceId, sessionRef, sessionRef, sessionRef);
  if (!session) return null;
  const row: any = await first(db,
    `SELECT m.id, m.data_json, m.created_at FROM obj_objects m
       JOIN obj_relationships r ON r.from_object_id = m.id AND r.relation = 'belongs_to'
      WHERE m.workspace_id = ? AND m.kind = 'orbit.work_message' AND m.deleted_at IS NULL
        AND r.to_object_id = ?
        AND CASE WHEN json_valid(m.data_json) THEN json_extract(m.data_json, '$.role') END = 'user'
      ORDER BY m.created_at ASC, m.id ASC LIMIT 1`,
    workspaceId, session.id);
  if (!row) return null;
  const data = json(row.data_json);
  return recordArtifactGenesis(db, workspaceId, artifactObjectId, {
    text: String(data.text || ''),
    authorId: String(data.author_id || data.authorId || '') || null,
    authorKind: 'human',
    sourceMessageId: row.id,
    sourceSessionId: session.id,
    sourceSessionExternalId: session.external_id || null,
    createdAt: row.created_at,
  });
}

/** API projection: one Artifact conversation, with the revisions it produced. */
export async function artifactConversation(
  db: Db, workspaceId: string, artifact: { id: string; externalId?: string | null; title?: string },
) {
  const rows = await artifactMessages(db, workspaceId, artifact.id);
  const revisions = await all(db,
    `SELECT id, number, source, actor, created_at, base_revision_id, status, request_id, message_id
       FROM obj_revisions WHERE object_id = ? ORDER BY number ASC`, artifact.id);
  const messages = rows.map(messageView);
  const userIds = messages.filter((m) => m.author_kind === 'human' || m.role === 'user').map((m) => m.id);
  return {
    schema: CONVERSATION_SCHEMA,
    artifact: {
      object_id: artifact.id,
      artifact_id: artifact.externalId || artifact.id,
      title: artifact.title || '',
    },
    conversation: {
      id: conversationIdFor(artifact.id),
      message_count: messages.length,
      user_message_count: userIds.length,
      started_at: messages.length ? messages[0].created_at : null,
      last_at: messages.length ? messages[messages.length - 1].created_at : null,
    },
    messages,
    revisions: revisions.map((r: any) => ({
      id: r.id, number: r.number, source: r.source, actor: r.actor, status: r.status,
      base_revision_id: r.base_revision_id || null,
      request_id: r.request_id || null, message_id: r.message_id || null,
      created_at: r.created_at,
    })),
    // Honest statement of what this projection can and cannot claim.
    recoverable: messages.length > 0,
    note: messages.length
      ? 'Messages are rows in obj_objects (kind orbit.message). Agent replies and execution status are copies mirrored from the action; the action row remains authoritative.'
      : 'No user-authored message was ever persisted for this Artifact. Nothing is reconstructed here.',
  };
}

/**
 * Live (claimed/working) actions for an artifact — used to attribute a revision
 * to the interaction that was executing when it landed. Returns at most two so
 * the caller can refuse to guess when the answer is ambiguous.
 */
export async function liveActionsFor(db: Db, workspaceId: string, artifactObjectId: string) {
  return all(db,
    `SELECT id, status, input_json, created_at FROM obj_agent_actions
      WHERE workspace_id = ? AND object_id = ? AND status IN ('pending', 'claimed', 'working')
      ORDER BY created_at DESC LIMIT 2`, workspaceId, artifactObjectId);
}

export function messageIdOfAction(action: any): string | null {
  const input = json(action?.input_json);
  return typeof input.message_id === 'string' && input.message_id ? input.message_id : null;
}

export function baseRevisionOfAction(action: any): string | null {
  const input = json(action?.input_json);
  return typeof input.base_revision_id === 'string' && input.base_revision_id ? input.base_revision_id : null;
}

export function previewText(text: string, max = 200) {
  return clampText(String(text || '').replace(/\s+/g, ' ').trim(), max);
}
