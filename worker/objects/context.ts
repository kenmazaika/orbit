// Context continuity between a Work session and the artifact/revision engine.
//
// The problem: a Work session produces a valuable deliberative record — and the
// original request that stated the deliverable's constraints — but the artifact
// and every later revision only see the current markdown plus the latest
// feedback. This module turns that record into a durable, addressable handoff
// and assembles a budgeted context pack for the executing workflow.
//
// Design:
// - One `orbit.context_handoff` object per (artifact, Work session), holding
//   stable references to the messages (ids + hash), the final brief, and a
//   distilled view of the decisions. Conversation text is not duplicated.
// - Relationships: handoff -> derived_from -> session, handoff -> context_for -> artifact.
// - Event: context.handoff (audit).
// - `buildContextPack` returns session context (including the original request),
//   revision history, feedback and dispositions, trimmed to a character budget.
//   It is injected into the bridge action payload so the actual model prompt
//   receives it.

import { all, first, run, type Db } from './repo.ts';
import { uuid, nowIso, sha256, clampText } from './types.ts';
import { artifactMessages, messageView } from './conversation.ts';
import type { Principal } from './service.ts';

export const CONTEXT_KIND = 'orbit.context_handoff';

const WORK = {
  session: 'orbit.work',
  message: 'orbit.work_message',
  brief: 'orbit.work_brief',
};

function parse(value: any, fallback: any = {}) {
  try { return typeof value === 'string' ? JSON.parse(value) : (value || fallback); } catch { return fallback; }
}

function textOf(row: any) {
  return String(parse(row?.data_json, {}).text || '');
}

async function sessionMessages(db: Db, principal: Principal, sessionId: string) {
  return all(db,
    `SELECT m.* FROM obj_objects m
       JOIN obj_relationships r ON r.from_object_id = m.id AND r.relation = 'belongs_to'
      WHERE m.workspace_id = ? AND m.kind = ? AND m.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY m.created_at ASC`,
    principal.workspaceId, WORK.message, sessionId);
}

async function latestBrief(db: Db, principal: Principal, sessionId: string) {
  const rows = await all(db,
    `SELECT b.* FROM obj_objects b
       JOIN obj_relationships r ON r.from_object_id = b.id AND r.relation = 'belongs_to'
      WHERE b.workspace_id = ? AND b.kind = ? AND b.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY b.created_at DESC LIMIT 1`,
    principal.workspaceId, WORK.brief, sessionId);
  return rows[0] || null;
}

function decisionsOf(briefContent: any) {
  const list = Array.isArray(briefContent?.decisions) ? briefContent.decisions : [];
  const out = { established: [] as string[], tentative: [] as string[], rejected: [] as string[] };
  for (const d of list) {
    const text = typeof d === 'string' ? d : d?.text;
    if (!text) continue;
    const status = typeof d === 'string' ? 'established' : String(d.status || 'established');
    if (status === 'rejected') out.rejected.push(String(text));
    else if (status === 'hypothesis' || status === 'tentative') out.tentative.push(String(text));
    else out.established.push(String(text));
  }
  return out;
}

export async function createContextHandoff(
  db: Db,
  principal: Principal,
  input: { artifactId: string; sessionId: string },
) {
  const artifact = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL',
    principal.workspaceId, input.artifactId);
  if (!artifact) return { error: 'artifact_not_found' as const };
  const session = await first(db,
    'SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL AND (id = ? OR external_id = ? OR slug = ?)',
    principal.workspaceId, WORK.session, input.sessionId, input.sessionId, input.sessionId);
  if (!session) return { error: 'session_not_found' as const };

  // Idempotent per (artifact, session).
  const existing = await first(db,
    `SELECT * FROM obj_objects
      WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
        AND json_extract(data_json, '$.artifact_id') = ?
        AND json_extract(data_json, '$.explore_session_id') = ? LIMIT 1`,
    principal.workspaceId, CONTEXT_KIND, artifact.id, session.id);
  if (existing) return { handoff: parse(existing.data_json, {}), id: existing.id, duplicate: true };

  const messages = await sessionMessages(db, principal, session.id);
  const briefRow = await latestBrief(db, principal, session.id);
  const briefData = briefRow ? parse(briefRow.data_json, {}) : null;
  const briefContent = briefData?.content || null;
  const decisions = decisionsOf(briefContent);
  const sdata = parse(session.data_json, {});
  const lastUser = [...messages].reverse().find((m) => parse(m.data_json, {}).role === 'user');
  const snapshot = messages.map((m) => `${m.id}:${textOf(m)}`).join('\n');
  const snapshotHash = await sha256(snapshot);

  const distilled = {
    original_intent: sdata.goal || sdata.genesis?.summary || '',
    session_mode: sdata.mode || 'guided',
    agreed_direction: briefContent,
    latest_user_direction: lastUser ? textOf(lastUser) : '',
    established_decisions: decisions.established,
    tentative_recommendations: decisions.tentative,
    rejected_approaches: decisions.rejected,
    open_questions: briefContent?.unresolved || briefContent?.open_questions || [],
  };

  const id = uuid();
  const at = nowIso();
  const data = {
    artifact_id: artifact.id,
    explore_session_id: session.id,
    explore_session_external_id: session.external_id || session.id,
    handoff_at: at,
    message_ids: messages.map((m) => m.id),
    message_count: messages.length,
    snapshot_hash: snapshotHash,
    brief_id: briefRow?.id || null,
    brief_revision: briefData?.revision || null,
    distilled,
  };

  await run(db,
    `INSERT INTO obj_objects (id, workspace_id, kind, external_id, title, status, data_json, created_at, updated_at, created_by)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    id, principal.workspaceId, CONTEXT_KIND, id,
    clampText(`Explore context: ${artifact.title || artifact.id}`, 160),
    JSON.stringify(data), at, at, principal.id);
  await run(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 'derived_from', '{}', ?)`,
    uuid(), principal.workspaceId, id, session.id, at);
  await run(db,
    `INSERT INTO obj_relationships (id, workspace_id, from_object_id, to_object_id, relation, metadata_json, created_at)
     VALUES (?, ?, ?, ?, 'context_for', '{}', ?)`,
    uuid(), principal.workspaceId, id, artifact.id, at);
  await run(db,
    `INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
     VALUES (?, ?, ?, 'context.handoff', ?, ?, ?)`,
    uuid(), principal.workspaceId, artifact.id, principal.id,
    JSON.stringify({ handoff_id: id, session_id: session.id, messages: messages.length, snapshot_hash: snapshotHash }), at);

  return { handoff: data, id, duplicate: false };
}

function excerpt(markdown: string) {
  const body = String(markdown || '').replace(/^---[\s\S]*?---/, '').trim();
  const headings = body.split('\n').filter((l) => /^#{1,3}\s/.test(l)).slice(0, 4).join(' | ');
  const firstPara = body.split(/\n\s*\n/).find((p) => p.trim() && !p.startsWith('#')) || '';
  return {
    headings,
    excerpt: clampText(firstPara.replace(/\s+/g, ' ').trim(), 320),
  };
}

export async function buildContextPack(
  db: Db,
  principal: Principal,
  artifactId: string,
  opts: { budget?: number } = {},
) {
  const budget = Math.max(4000, Math.min(opts.budget || 24000, 60000));
  const handoffs = await all(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND json_extract(data_json, '$.artifact_id') = ? ORDER BY created_at ASC`,
    principal.workspaceId, CONTEXT_KIND, artifactId);

  const explore = [];
  for (const h of handoffs) {
    const data = parse(h.data_json, {});
    const ids: string[] = Array.isArray(data.message_ids) ? data.message_ids : [];
    const rows = ids.length
      ? await all(db, `SELECT * FROM obj_objects WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at ASC`, principal.workspaceId, ...ids)
      : await sessionMessages(db, principal, String(data.explore_session_id || ''));
    const transcript = rows.map((m) => {
      const d = parse(m.data_json, {});
      return { id: m.id, role: d.role || 'system', kind: d.kind || 'message', text: clampText(d.text || '', 4000), createdAt: m.created_at };
    });
    const chars = transcript.reduce((n, m) => n + m.text.length, 0);
    // Large sessions: keep the distilled context plus the beginning, the latest
    // turns, and any turn that reads like a decision or a rejection.
    let included = transcript;
    let abridged = false;
    if (chars > 12000) {
      abridged = true;
      const keep = new Set<number>();
      transcript.slice(0, 2).forEach((_, i) => keep.add(i));
      transcript.slice(-8).forEach((_, i) => keep.add(transcript.length - 8 + i));
      transcript.forEach((m, i) => {
        if (/\b(reject|instead|don't|do not|decided|agreed|must|constraint|prefer)\b/i.test(m.text)) keep.add(i);
      });
      included = [...keep].sort((a, b) => a - b).map((i) => transcript[i]);
    }
    explore.push({
      sessionId: data.explore_session_id,
      sessionExternalId: data.explore_session_external_id || null,
      mode: data.distilled?.session_mode || 'explore',
      handoffAt: data.handoff_at,
      messageCount: transcript.length,
      transcriptChars: chars,
      abridged,
      distilled: data.distilled || {},
      transcript: included,
    });
  }

  const revisions = await all(db,
    `SELECT id, number, content, content_hash, source, actor, created_at, base_revision_id, status
       FROM obj_revisions WHERE object_id = ? ORDER BY number ASC`, artifactId);
  const revisionHistory = revisions.map((r) => {
    const ex = excerpt(r.content);
    return {
      number: r.number, id: r.id, createdAt: r.created_at, source: r.source,
      bytes: String(r.content || '').length, sha256: r.content_hash,
      baseRevisionId: r.base_revision_id, status: r.status,
      headings: ex.headings, excerpt: ex.excerpt,
    };
  });

  const feedbackRows = await all(db,
    `SELECT f.* FROM obj_objects f
       JOIN obj_relationships r ON r.from_object_id = f.id AND r.relation = 'targets'
      WHERE f.workspace_id = ? AND f.kind = 'orbit.feedback' AND f.deleted_at IS NULL AND r.to_object_id = ?
      ORDER BY f.created_at ASC`, principal.workspaceId, artifactId);
  const feedback = feedbackRows.map((f) => {
    const d = parse(f.data_json, {});
    return { id: f.id, createdAt: f.created_at, text: clampText(d.text || '', 600) };
  });

  // The artifact's own conversation: the originating request, every reply the
  // agent gave, and any execution outcome. This is what makes "what was already
  // rejected / what did they ask for last" retrievable without the agent's local
  // chat history. User turns are also in `feedback`; they are interleaved here so
  // the replies keep their context.
  const convoRows = await artifactMessages(db, principal.workspaceId, artifactId);
  const conversation = convoRows.map((m) => {
    const view = messageView(m);
    return {
      id: view.id, role: view.role, kind: view.kind, text: clampText(view.text, 600),
      requestId: view.request_id, baseRevisionId: view.base_revision_id,
      revisionId: view.revision_id, execution: view.execution,
      createdAt: view.created_at,
    };
  });
  const lastUserTurn = [...convoRows].reverse()
    .map((m) => messageView(m))
    .find((m) => m.kind === 'user_feedback' || m.kind === 'workflow_request');

  const dispositionRows = await all(db,
    `SELECT id, created_at, output_json FROM obj_agent_actions
      WHERE workspace_id = ? AND object_id = ? AND output_json IS NOT NULL
      ORDER BY created_at ASC`, principal.workspaceId, artifactId);
  const dispositions = dispositionRows
    .map((a) => ({ actionId: a.id, createdAt: a.created_at, items: parse(a.output_json, {}).dispositions || [] }))
    .filter((a) => Array.isArray(a.items) && a.items.length);

  const pack: any = {
    explore,
    revisionHistory,
    feedback,
    conversation,
    dispositions,
    latestDirection: lastUserTurn?.text || (feedback.length ? feedback[feedback.length - 1].text : ''),
    budget: { limit: budget, used: 0, truncated: false },
  };

  // Budget: drop transcripts first, then trim revision excerpts, then conversation
  // and feedback.
  const size = () => JSON.stringify(pack).length;
  if (size() > budget) {
    pack.budget.truncated = true;
    for (const e of pack.explore) {
      e.transcript = e.transcript.slice(-6);
      e.abridged = true;
      if (size() <= budget) break;
    }
  }
  if (size() > budget) {
    for (const r of pack.revisionHistory) r.excerpt = clampText(r.excerpt, 120);
  }
  if (size() > budget) {
    pack.conversation = pack.conversation.slice(-12).map((m: any) => ({ ...m, text: clampText(m.text, 240) }));
  }
  if (size() > budget) {
    pack.feedback = pack.feedback.slice(-6);
    pack.explore = pack.explore.map((e: any) => ({ ...e, transcript: e.transcript.slice(-4) }));
  }
  pack.budget.used = size();
  return pack;
}

/**
 * Auto-link an artifact to a work session when the session actually carries
 * exploration history. Used by artifact create/revise endpoints and by work
 * actions that declare a target artifact. Never links on a bare access.
 */
export async function ensureHandoffForWork(
  db: Db,
  principal: Principal,
  artifactId: string,
  sessionRef: string,
) {
  if (!artifactId || !sessionRef) return null;
  const session = await first(db,
    `SELECT * FROM obj_objects WHERE workspace_id = ? AND kind = ? AND deleted_at IS NULL
       AND (id = ? OR external_id = ? OR slug = ?) LIMIT 1`,
    principal.workspaceId, 'orbit.work', sessionRef, sessionRef, sessionRef);
  if (!session) return null;
  const data = parse(session.data_json, {});
  const messages = await sessionMessages(db, principal, session.id);
  const hasExplore = data.mode === 'explore'
    || data.pending_mode === 'explore'
    || messages.some((m) => parse(m.data_json, {}).kind === 'explore');
  // The original request is context too, not only the exploration record. A
  // Guided session that asked for a deliverable carries the deliverable's
  // constraints in its opening user turn; without this link those constraints
  // vanish the moment the artifact is revised with feedback that does not
  // restate them. A bare session (no request) still links nothing.
  const hasUserRequest = messages.some((m) => parse(m.data_json, {}).role === 'user');
  if (!hasExplore && !hasUserRequest) return null;
  return createContextHandoff(db, principal, { artifactId, sessionId: session.id });
}
