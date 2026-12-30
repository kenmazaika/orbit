// Orbit API v1 — the stable HTTP surface for the browser, OpenClaw, and future clients.
// Auth at the boundary; workspace comes from the principal, never from the client.

import { resolveStorageMode } from './flags.js';
import { handleArtifactPoc } from '../artifact-poc.js';
import {
  userPrincipal, ensureWorkspace, getObject, getObjectAny, getObjectByExternal, resolveArtifact, listObjects, createObject,
  updateObject, createRevision, listRevisions, getRevision, addRelation, listRelations,
  attributeRevisionRequest,
  recordEvent, claimAction, heartbeatAction, progressAction, completeAction, failAction,
  updateInboxItem, artifactState, artifactList, artifactRevisionMarkdown, submitFeedback, closeArtifact,
  addAsset, getAsset, viewAction, setActiveMasthead, recordPublication, setAssetsIncluded, deleteAsset, type Principal,
  publishReview, listReviews, getReview, setFindingNote, setReviewNote, critiqueContext,
  completeActionWithResult,
  createInboxItem, listInbox, getInboxItem, patchInboxSelections,
  submitInboxDecision, closeInboxItem,
  createDispatchDraft, listDispatches, getDispatch, publishDispatch, reviseDispatch,
  patchDispatch, archiveDispatch,
  assetBytes,
} from './service.ts';
import { recordInboxOutcome } from './inbox-outcomes.ts';
import { inboxWorkOptions, withInboxWorkOptions } from './inbox-routing.ts';
import { requestOrigin } from './origin.ts';
import {
  backfillArtifacts, reconcileArtifacts, exportLegacy, queueForBridge,
  backfillInbox, reconcileInbox,
  backfillDispatches, reconcileDispatches, exportDispatches,
} from './migrate.ts';
import { handleFilesApi } from './files-api.ts';
import { handleBridgeFilesApi } from './files-bridge-api.ts';
import { addArtifactImageFile } from './files-artifacts.ts';
import { KINDS, IMAGE_MIMES, MAX_IMAGE_BYTES, LEASE_MS, clampText, PROTECTED_OBJECT_KINDS, FILES_ONLY_KINDS } from './types.ts';
import { createContextHandoff, buildContextPack, ensureHandoffForWork } from './context.ts';
import { handleWorkApi, moveInboxToWork, resolveWorkGenesisArtifact, workArtifactIdentityConflict, settleWorkSession } from './work.ts';
import { handleWorkflowApi } from './workflows.ts';
import { handleWorkflowInstallationApi } from './workflow-installations.ts';
import { handleMetricsApi } from './metrics.ts';
import { handleReportsApi } from './reports.ts';
import { handleEvaluationApi } from './evaluation-api.ts';
import { saveReadiness, onboardingPayload, setWorkspaceSettings, touchRunnerActivity } from './readiness.ts';
import { createFeedbackRating, listFeedbackRatings, feedbackTagCatalog } from './feedback.ts';
import { recordBehavioralEvent, listBehavioralEvents, BEHAVIOR_SIGNALS, BEHAVIOR_ASSERTIONS } from './behavior.ts';
import { provenanceUnknowns } from './provenance.ts';
import {
  artifactConversation, recordArtifactGenesis, recordArtifactGenesisFromWork,
} from './conversation.ts';
import { verifyAdminKey } from './admin-keys.ts';
import { isAdminRoute, handleAdminApi, auditAdminAuthFailure } from './admin-api.ts';

const API = '/api/v1';

function json(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
const err = (code: string, status = 400, extra: any = {}) => json({ error: code, ...extra }, status);

/**
 * The request that produced an independently-created artifact.
 *
 * Authorship is never assumed to be human: a bare string is an instruction the
 * calling agent reported, so it is recorded as an agent turn. A caller that
 * knows a person typed it says so with author_kind:'human'. Text that is not
 * supplied is not invented.
 */
function parseOriginMessage(raw: any) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const text = raw;
    return text.trim() ? { text, authorKind: 'agent' as const, authorId: null, sourceMessageId: null } : null;
  }
  if (typeof raw !== 'object') return null;
  const text = String(raw.text ?? '');
  if (!text.trim()) return null;
  const authorKind = ['human', 'agent', 'system'].includes(String(raw.author_kind))
    ? String(raw.author_kind) as 'human' | 'agent' | 'system'
    : 'agent' as const;
  return {
    text,
    authorKind,
    authorId: raw.author_id ? String(raw.author_id) : null,
    sourceMessageId: raw.source_message_id ? String(raw.source_message_id) : null,
  };
}

function same(a: string, b: string) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

// Judgments and evaluation records are human-only reads. Their dedicated routes
// enforce the finer rules (a person's own labels, blind projections, export
// scopes); the generic object surface must not become a side door for an agent
// credential that happens to share the workspace.
const PROTECTED_READ_KINDS: readonly string[] = [
  KINDS.feedbackRating, KINDS.evaluationBatch, KINDS.evaluationItem,
  KINDS.evaluationPair, KINDS.evaluationLabel,
];
const protectedReadDenied = (principal: Principal, kind: string) =>
  principal.kind !== 'user' && PROTECTED_READ_KINDS.includes(kind);

async function hashToken(token: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function agentPrincipal(request: Request, env: any): Promise<Principal | null> {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  if (env.ORBIT_ARTIFACT_BRIDGE_TOKEN && same(token, env.ORBIT_ARTIFACT_BRIDGE_TOKEN)) {
    return { kind: 'agent', id: 'openclaw', workspaceId: 'ws_ken', scopes: ['agent', 'artifacts'], name: 'Orbit bridge' } as Principal & { name: string };
  }
  if (env.ORBIT_INBOX_TOKEN && same(token, env.ORBIT_INBOX_TOKEN)) {
    return { kind: 'agent', id: 'inbox-sync', workspaceId: 'ws_ken', scopes: ['agent', 'inbox'], name: 'Inbox sync' } as Principal & { name: string };
  }
  if (env.ORBIT_OBJECTS_DB) {
    const hash = await hashToken(token);
    const row = await env.ORBIT_OBJECTS_DB.prepare(
      'SELECT id, workspace_id, scopes, name FROM obj_api_tokens WHERE token_hash = ? AND revoked_at IS NULL',
    ).bind(hash).first();
    if (row) return { kind: 'agent', id: row.id, workspaceId: row.workspace_id, scopes: String(row.scopes).split(','), name: row.name } as Principal & { name: string };
  }
  return null;
}

function b64ToBytes(b64: string) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function legacyUrl(url: URL, path: string) {
  const target = new URL(url.origin + '/api/lab/artifact' + path);
  return target;
}

export async function handleObjectsApi(request: Request, env: any, url: URL, ctx: { authed: boolean; principal?: any }) {
  if (!url.pathname.startsWith(API)) return null;

  const db = env.ORBIT_OBJECTS_DB;
  const route = url.pathname.slice(API.length).replace(/\/+$/, '') || '/';
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const looksAdmin = bearer.startsWith('orb_admin_');

  const agent = await agentPrincipal(request, env);

  // Admin surface (ARCHITECTURE D2, §1.3): /api/v1/admin/* accepts only a valid
  // admin key. Ordinary workspace credentials and human sessions are rejected; an
  // admin key used on any other route is rejected here and in the hosted overlay.
  if (isAdminRoute(route)) {
    if (!db) return err('db_not_configured', 503);
    const admin = looksAdmin ? await verifyAdminKey(db, bearer) : null;
    if (admin) return handleAdminApi(request, env, url, route, admin, db);
    const workspaceCred = Boolean(agent) || Boolean(ctx.authed);
    const status = workspaceCred ? 403 : 401;
    await auditAdminAuthFailure(db, url, request.method, route, status);
    return status === 403 ? err('admin_required', 403) : err('unauthorized', 401);
  }
  if (looksAdmin && db) {
    const admin = await verifyAdminKey(db, bearer);
    if (admin) return err('admin_route_only', 403);
    return err('unauthorized', 401);
  }

  const authed = ctx.authed || Boolean(agent);
  if (!authed) return err('unauthorized', 401);

  // Hosted installs supply the authenticated workspace principal; self-hosted falls back.
  const principal = agent || ctx.principal || userPrincipal('ws_ken');

  // An agent that just authenticated is live evidence. Record it for the welcome
  // surface on editions where the credential has no obj_api_tokens row to stamp
  // (a self-hosted bridge uses ORBIT_ARTIFACT_BRIDGE_TOKEN). The hosted worker keeps
  // liveness in obj_api_tokens.last_used_at and does not migrate this table, so skip
  // there rather than attempting a write against a table it does not have.
  const hostedEdition = env.ORBIT_ENV === 'cloud' || env.ORBIT_ENV === 'staging';
  if (agent && db && !hostedEdition) await touchRunnerActivity(db, agent, (agent as any).name);

  // CSRF: cookie-authenticated writes must come from the same origin.
  if (!agent && request.method !== 'GET') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return err('bad_origin', 403);
  }

  // Workflow catalog: synchronized discovery of Orbit-enabled skills.
  const workflows = await handleWorkflowApi(request, { db, principal, agent, url, route, env });
  if (workflows) return workflows;

  // Evaluation (EV-1) is its own additive, feature-gated surface. It never falls
  // through to the generic object routes.
  const evaluation = await handleEvaluationApi(request, { db, principal, agent, url, route, env });
  if (evaluation) return evaluation;

  // Work has its own additive domain; all other routes fall through unchanged.
  const work = await handleWorkApi(request, { db, principal, agent, url, route, env });
  if (work) return work;

  // Bridge-facing durable job protocol (ARCHITECTURE §5.2, §7.2; C04). Mounted
  // before the user-facing `/files` surface; agent-only, own rate bucket.
  const bridgeFiles = await handleBridgeFilesApi(request, env, url, route, principal, agent);
  if (bridgeFiles) return bridgeFiles;

  // Files: /files and /folders. Mounted before the artifacts section; every
  // write goes through the files service (scopes, workspace isolation).
  const files = await handleFilesApi(request, env, url, route, principal, agent);
  if (files) return files;

  // Migration tooling is agent-only and idempotent.
  if (route === '/migrate/artifacts' && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    if (!db) return err('db_not_configured', 503);
    await ensureWorkspace(db);
    return json(await backfillArtifacts(db, principal, { dryRun: url.searchParams.get('dryRun') === '1' }));
  }
  if (route === '/migrate/reconcile' && request.method === 'GET') {
    if (!agent) return err('forbidden', 403);
    return json(await reconcileArtifacts(db, principal));
  }
  if (route === '/migrate/export-legacy' && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    return json(await exportLegacy(db, principal));
  }
  if (route === '/migrate/inbox' && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    if (!db) return err('db_not_configured', 503);
    return json(await backfillInbox(db, principal, { dryRun: url.searchParams.get('dryRun') === '1' }));
  }
  if (route === '/migrate/inbox/reconcile' && request.method === 'GET') {
    if (!agent) return err('forbidden', 403);
    if (!db) return err('db_not_configured', 503);
    return json(await reconcileInbox(db, principal));
  }
  if (route === '/migrate/dispatches' && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    if (!db) return err('db_not_configured', 503);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const entries = Array.isArray(body?.dispatches) ? body.dispatches : [];
    return json(await backfillDispatches(db, principal, entries, { dryRun: url.searchParams.get('dryRun') === '1' }));
  }
  if (route === '/migrate/dispatches/reconcile' && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    if (!db) return err('db_not_configured', 503);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    return json(await reconcileDispatches(db, principal, Array.isArray(body?.dispatches) ? body.dispatches : []));
  }
  if (route === '/migrate/dispatches/export' && request.method === 'GET') {
    if (!agent) return err('forbidden', 403);
    if (!db) return err('db_not_configured', 503);
    const result = await exportDispatches(db, principal);
    const slug = url.searchParams.get('slug');
    return json(slug ? { ...result, dispatches: result.dispatches.filter((x: any) => x.slug === slug), count: result.dispatches.filter((x: any) => x.slug === slug).length } : result);
  }

  if (!db) return err('db_not_configured', 503);
  await ensureWorkspace(db);

  // Workflow installations (WF-1): desired configuration, agent verification and
  // reconciliation. Mounted here so both editions share one surface.
  const installations = await handleWorkflowInstallationApi(request, { db, principal, agent, url, route, env });
  if (installations) return installations;

  // Metrics platform (Baijie): groups, metrics, observations, measurements,
  // setup requests. Additive; every query filters on principal.workspaceId.
  const metrics = await handleMetricsApi(request, { db, principal, agent, url, route, env });
  if (metrics) return metrics;

  // Daily Report (Baijie): structured report objects, attention/comparison and
  // the Markdown mirror. Additive; workspaces with only Markdown dispatches are
  // untouched (no report object -> GET /reports/:date is 404).
  const reports = await handleReportsApi(request, { db, principal, agent, url, route, env });
  if (reports) return reports;

  // ---- connection readiness (shared by both editions) --------------------
  // The bridge reports what its startup self-check actually proved. Only an agent
  // credential may report, and only for itself: the principal id is the storage
  // key, so one connection's report can never be written over another's. The hosted
  // overlay keeps its runner-kind check and calls the same saveReadiness.
  if (route === '/connections/readiness' && request.method === 'POST') {
    if (!agent) return err('runner_required', 403);
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const saved = await saveReadiness(db, principal.workspaceId, principal.id, body);
    if ('error' in saved) return err(saved.error, 400);
    return json({ ok: true, at: saved.at, state: saved.state });
  }

  // The single answer the welcome surface needs. Read-only and human-scoped:
  // readiness is evidence about the person's own connection, not a shared object.
  if (route === '/onboarding' && request.method === 'GET') {
    if (principal.kind !== 'user') return err('human_only', 403);
    return json(await onboardingPayload(db, principal.workspaceId));
  }
  if (route === '/onboarding/skip' && request.method === 'POST') {
    if (principal.kind !== 'user') return err('human_only', 403);
    await setWorkspaceSettings(db, principal.workspaceId, { onboarding: 'skipped' });
    return json({ ok: true, state: 'skipped' });
  }

  // ---- approvals (human-only) -------------------------------------------
  // An agent may prepare external communication but can never approve its own.
  if (route === '/approvals' && request.method === 'POST') {
    if (principal.kind !== 'user') return err('human_approval_required', 403);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const action = String(body?.action || '').trim();
    const target = String(body?.target || '').trim();
    if (!action) return err('approval_action_required');
    const approval = await createObject(db, principal, {
      kind: 'orbit.approval',
      title: `Approval — ${action}${target ? ` — ${target}` : ''}`,
      data: {
        status: 'approved', action, target,
        what: clampText(body?.what || '', 4000), where: clampText(body?.where || '', 2000),
        why: clampText(body?.why || '', 2000), content: clampText(body?.content || '', 20000),
        content_hash: clampText(body?.contentHash || body?.content_hash || '', 200),
        approved_by: principal.id, approved_at: new Date().toISOString(),
      },
    });
    return json({ approval }, 201);
  }
  const approvalOne = route.match(/^\/approvals\/([^/]+)$/);
  if (approvalOne && request.method === 'GET') {
    const approval = await getObject(db, principal, decodeURIComponent(approvalOne[1]));
    if (!approval || approval.kind !== 'orbit.approval') return err('not_found', 404);
    return json({ approval });
  }

  // ---- feedback ratings and behavioral observations (FB-1) ---------------
  // Ratings are human judgments bound to one exact revision. Behavioral events are
  // raw observations and are returned with their explicit "does not mean" rules.
  if (route === '/feedback/tags' && request.method === 'GET') {
    return json(feedbackTagCatalog());
  }
  if (route === '/feedback/ratings' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await createFeedbackRating(db, principal, {
      targetObjectId: body.targetObjectId ? String(body.targetObjectId) : null,
      targetRevisionId: body.targetRevisionId ? String(body.targetRevisionId) : null,
      contentHash: body.contentHash ? String(body.contentHash) : null,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      comment: body.comment, feedbackKind: body.feedbackKind,
      corrects: body.corrects ? String(body.corrects) : null,
      withdrawn: body.withdrawn === true,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : null,
      labeledBy: body.labeledBy ? String(body.labeledBy) : undefined,
    });
    if (result.error) {
      const status = result.error === 'human_only' ? 403
        : ['unknown_revision', 'unknown_object', 'unknown_corrected_rating'].includes(result.error) ? 404
        : result.error === 'already_superseded' || result.error === 'idempotency_conflict' ? 409 : 400;
      return err(result.error, status, result);
    }
    return json(result, result.duplicate ? 200 : 201);
  }
  if (route === '/feedback/ratings' && request.method === 'GET') {
    if (principal.kind !== 'user') return err('human_only', 403);
    return json(await listFeedbackRatings(db, principal, {
      targetObjectId: url.searchParams.get('targetObjectId') || url.searchParams.get('target_object_id'),
      targetRevisionId: url.searchParams.get('targetRevisionId') || url.searchParams.get('target_revision_id'),
      includeSuperseded: url.searchParams.get('includeSuperseded') !== '0',
      order: url.searchParams.get('order') === 'desc' ? 'desc' : 'asc',
      limit: Number(url.searchParams.get('limit') || 200),
    }));
  }
  if (route === '/behavior' && request.method === 'GET') {
    return json({
      signals: BEHAVIOR_SIGNALS,
      assertions: BEHAVIOR_ASSERTIONS,
    });
  }

  // ---- dispatches --------------------------------------------------------
  if (route === '/dispatches' && request.method === 'GET') {
    const status = String(url.searchParams.get('status') || 'published');
    if (!['draft', 'published', 'archived', 'all'].includes(status)) return err('bad_status');
    return json(await listDispatches(db, principal, {
      status: status as any,
      limit: Number(url.searchParams.get('limit') || 20),
      offset: Number(url.searchParams.get('offset') || 0),
    }));
  }
  if (route === '/dispatches' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await createDispatchDraft(db, principal, {
      slug: body.slug, title: body.title, content: String(body.content || body.markdown || ''),
      summary: body.summary, tags: body.tags, sourceUrls: body.source_urls || body.sourceUrls,
      author: body.author, publishedAt: body.published_at || body.publishedAt,
      legacyPath: body.legacy_path || body.legacyPath,
      idempotencyKey: String(body.idempotencyKey || request.headers.get('Idempotency-Key') || '') || null,
      source: body.source || 'api',
    });
    if (result.error) return err(result.error, result.error === 'slug_collision' ? 409 : 400, result);
    return json(result, result.duplicate ? 200 : 201);
  }
  const dispatchOne = route.match(/^\/dispatches\/([^/]+)$/);
  if (dispatchOne && request.method === 'GET') {
    const dispatch = await getDispatch(db, principal, decodeURIComponent(dispatchOne[1]));
    return dispatch ? json({ dispatch }) : err('not_found', 404);
  }
  if (dispatchOne && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await patchDispatch(db, principal, decodeURIComponent(dispatchOne[1]), body);
    return result.error ? err(result.error, 404) : json(result);
  }
  const dispatchPublish = route.match(/^\/dispatches\/([^/]+)\/publish$/);
  if (dispatchPublish && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const target = decodeURIComponent(dispatchPublish[1]);
    // Dispatches are private to this Orbit workspace and have no public surface,
    // so publishing one is an internal write: the workspace agent token may
    // publish directly. The human-approval boundary still governs external
    // publication (artifact publish -> /publication), not this route. A caller
    // that does supply an approvalId still has it validated.
    const approvalId = String(body?.approvalId || body?.approval_id || '');
    if (principal.kind !== 'user' && approvalId) {
      const approval = await getObject(db, principal, approvalId);
      const d: any = approval?.data || {};
      const scoped = d.status === 'approved' && d.action === 'dispatch.publish'
        && (!d.target || d.target === target || d.target === '*');
      if (!approval || approval.kind !== 'orbit.approval' || !scoped) return err('human_approval_required', 403);
    }
    const result: any = await publishDispatch(db, principal, target, {
      publishedAt: body.published_at || body.publishedAt, publishedFromId: body.published_from || body.publishedFromId,
    });
    if (result.error) return err(result.error, result.error === 'not_found' ? 404 : 409);
    return json(result);
  }
  const dispatchRevisions = route.match(/^\/dispatches\/([^/]+)\/revisions$/);
  if (dispatchRevisions && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await reviseDispatch(db, principal, decodeURIComponent(dispatchRevisions[1]), {
      content: String(body.content || body.markdown || ''),
      expectedRevisionId: body.expectedRevisionId, source: body.source || 'api',
    });
    if (result.error) {
      const status = result.error === 'not_found' ? 404 : result.error === 'expected_revision_required' ? 400 : 409;
      return err(result.error, status, result.currentRevisionId ? { currentRevisionId: result.currentRevisionId } : {});
    }
    return json(result, 201);
  }
  // ---- dispatch feedback (reader reactions on a published note) -----------
  const dispatchFeedback = route.match(/^\/dispatches\/([^/]+)\/feedback$/);
  if (dispatchFeedback) {
    const dispatch = await getDispatch(db, principal, decodeURIComponent(dispatchFeedback[1]));
    if (!dispatch) return err('not_found', 404);
    const slug = (dispatch as any).slug || decodeURIComponent(dispatchFeedback[1]);

    if (request.method === 'GET') {
      const listed: any = await listObjects(db, principal, { kind: KINDS.dispatchFeedback, limit: 200, offset: 0 });
      const rows = (listed.objects || listed || []).filter((o: any) => (o.data || {}).slug === slug);
      return json({ feedback: rows, count: rows.length });
    }

    if (request.method === 'POST') {
      let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
      const TYPES = ['useful', 'already_knew', 'not_relevant', 'acted_on'];
      const type = String(body.type || '');
      if (!TYPES.includes(type)) return err('bad_type');
      const eventId = String(body.event_id || '').trim();
      if (!eventId) return err('event_id_required');
      const externalId = `feedback:${slug}:${eventId}`;
      const existing = await getObjectByExternal(db, principal, KINDS.dispatchFeedback, externalId);
      if (existing) return json({ object: existing, duplicate: true }, 200);
      const object = await createObject(db, principal, {
        kind: KINDS.dispatchFeedback,
        externalId,
        slug: externalId,
        title: `Feedback · ${type} · ${slug}`,
        status: 'active',
        data: {
          dispatch_id: (dispatch as any).id,
          slug,
          type,
          comment: body.comment ? String(body.comment).slice(0, 2000) : null,
          project: body.project ? String(body.project).slice(0, 120) : null,
          source: body.source ? String(body.source).slice(0, 40) : 'orbit-web',
          event_id: eventId,
          created_at: new Date().toISOString(),
        },
      });
      await addRelation(db, principal, object!.id, { toObjectId: (dispatch as any).id, relation: 'targets' });
      return json({ object }, 201);
    }
  }

  const dispatchArchive = route.match(/^\/dispatches\/([^/]+)\/archive$/);
  if (dispatchArchive && request.method === 'POST') {
    const result: any = await archiveDispatch(db, principal, decodeURIComponent(dispatchArchive[1]));
    if (result.error) return err(result.error, result.error === 'not_found' ? 404 : 409);
    return json(result);
  }

  // ---- inbox -------------------------------------------------------------
  // The options an Inbox item offers for starting Work — the Work modes and the
  // workspace's enabled workflows — are read from the installed-workflow registry
  // once per request and attached to each item (card 10). The same flag that
  // guards POST /work decides whether Explore is offered.
  const workOptionsFor = (reqEnv: any) => inboxWorkOptions(db, principal, {
    exploreEnabled: reqEnv?.ORBIT_WORK_EXPLORE !== 'false',
  });
  if (route === '/inbox' && request.method === 'GET') {
    const scope = url.searchParams.get('scope') || 'all';
    if (!['all', 'active', 'outbox', 'outboxed'].includes(scope)) return err('bad_scope');
    const list: any = await listInbox(db, principal, scope);
    const options = await workOptionsFor(env);
    const decorate = (items: any[]) => (items || []).map((i: any) => withInboxWorkOptions(i, options));
    if (Array.isArray(list.items)) list.items = decorate(list.items);
    if (Array.isArray(list.active)) list.active = decorate(list.active);
    if (Array.isArray(list.outbox)) list.outbox = decorate(list.outbox);
    return json(list);
  }
  if (route === '/inbox' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const type = body.type === 'decision' ? 'decision' : body.type === 'message' ? 'message' : null;
    if (!type) return err('bad_type');
    const title = String(body.title || '').trim();
    if (!title) return err('missing_title');
    const result = await createInboxItem(db, principal, {
      type, title, body: String(body.body || body.message || ''), summary: String(body.summary || ''),
      choices: Array.isArray(body.choices) ? body.choices : Array.isArray(body.actions) ? body.actions : [],
      instruction: body.instruction == null ? null : String(body.instruction),
      externalId: body.externalId == null ? null : String(body.externalId), source: body.source,
      details: body.details, label: body.label == null ? undefined : String(body.label),
      // New contract: an item may declare which of the three outcomes applies and,
      // for direct execute, present the exact bounded action. Unknown outcome
      // strings are accepted and degrade to read-only rather than failing the write.
      outcome: body.outcome == null ? null : String(body.outcome),
      execution: body.execution,
      refs: body.refs,
    });
    if ('error' in result) {
      const r: any = result;
      const code = String(r.error);
      if (code === 'invalid_ref' || code === 'too_many_refs' || code === 'bad_request') {
        return err(code, 422, {
          ...(r.index !== undefined ? { index: r.index } : {}),
          ...(r.max !== undefined ? { max: r.max } : {}),
          ...(r.detail ? { detail: r.detail } : {}),
        });
      }
      return err(code);
    }
    return json(result, 201);
  }
  const inboxOne = route.match(/^\/inbox\/([^/]+)$/);
  if (inboxOne && request.method === 'GET') {
    const item = await getInboxItem(db, principal, decodeURIComponent(inboxOne[1]));
    if (!item) return err('not_found', 404);
    return json({ item: withInboxWorkOptions(item, await workOptionsFor(env)) });
  }
  const inboxPatch = route.match(/^\/inbox\/([^/]+)$/);
  if (inboxPatch && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result = await updateInboxItem(db, principal, decodeURIComponent(inboxPatch[1]), {
      title: body.title === undefined ? undefined : String(body.title),
      summary: body.summary === undefined ? undefined : String(body.summary),
      body: body.body === undefined ? undefined : String(body.body),
      details: body.details,
      label: body.label === undefined ? undefined : String(body.label),
      refs: body.refs,
    });
    if ('error' in result) {
      const r: any = result;
      const code = String(r.error);
      if (code === 'invalid_ref' || code === 'too_many_refs' || code === 'bad_request') {
        return err(code, 422, {
          ...(r.index !== undefined ? { index: r.index } : {}),
          ...(r.max !== undefined ? { max: r.max } : {}),
          ...(r.detail ? { detail: r.detail } : {}),
        });
      }
      return err(code, code === 'not_found' ? 404 : 409);
    }
    return json(result);
  }
  const inboxSelections = route.match(/^\/inbox\/([^/]+)\/selections$/);
  if (inboxSelections && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result = await patchInboxSelections(db, principal, decodeURIComponent(inboxSelections[1]), {
      choices: Array.isArray(body.choices) ? body.choices : Array.isArray(body.actions) ? body.actions : undefined,
      instruction: body.instruction === undefined ? undefined : String(body.instruction),
    });
    if ('error' in result) return err(result.error, result.error === 'not_found' ? 404 : 409);
    return json(result);
  }

  // The three outcomes, as one explicit contract. Human-only, like every other
  // resolution: an agent may create the item, never decide it.
  const inboxOutcome = route.match(/^\/inbox\/([^/]+)\/outcome$/);
  if (inboxOutcome && request.method === 'POST') {
    if (agent) return err('human_only', 403);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    if (String(body.mode || '') === 'explore' && env?.ORBIT_WORK_EXPLORE === 'false') {
      return err('explore_disabled', 403);
    }
    const id = decodeURIComponent(inboxOutcome[1]);
    const result: any = await recordInboxOutcome(db, principal, id, {
      outcome: String(body.outcome || ''),
      mode: body.mode === undefined ? undefined : String(body.mode),
      workflow: body.workflow === undefined ? undefined : String(body.workflow),
      deliverTo: body.deliverTo && typeof body.deliverTo === 'object' ? body.deliverTo : undefined,
      choices: Array.isArray(body.choices) ? body.choices.map(String) : Array.isArray(body.actions) ? body.actions.map(String) : undefined,
      instruction: body.instruction === undefined ? undefined : String(body.instruction),
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : String(request.headers.get('Idempotency-Key') || ''),
      action: body.action,
      // Links the product emits on the person's behalf name the environment that
      // is serving them, never a literal production host (SMOKE.md §7).
      baseUrl: requestOrigin(env, url),
    });
    if (result.error) {
      const status = result.status
        || (result.error === 'not_found' ? 404
          : result.error === 'unknown_outcome' || result.error === 'bad_outcome'
            || result.error === 'invalid_mode' || result.error === 'invalid_workflow' ? 400
            : result.error === 'queue_failed' ? 500 : 409);
      return err(result.error, status, {
        ...(result.code ? { code: result.code } : {}),
        ...(result.reasons ? { reasons: result.reasons } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.suggested_outcome ? { suggested_outcome: result.suggested_outcome } : {}),
        ...(result.allowed ? { allowed: result.allowed } : {}),
        ...(result.workflow ? { workflow: result.workflow } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.declared_outcome ? { declared_outcome: result.declared_outcome } : {}),
        ...(result.execution ? { execution: result.execution } : {}),
      });
    }
    const { error, status, ...ok } = result;
    const fresh = await getInboxItem(db, principal, id);
    return json({ ...ok, item: fresh ? withInboxWorkOptions(fresh, await workOptionsFor(env)) : fresh });
  }

  const inboxMove = route.match(/^\/inbox\/([^/]+)\/move-to-work$/);
  if (inboxMove && request.method === 'POST') {
    // Inbox is triage; Work is where it is processed. The handoff is human-only,
    // like submit/close: an agent may create the card, never resolve it.
    if (agent) return err('human_only', 403);
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const mode = body.mode === undefined ? undefined : String(body.mode);
    if (mode === 'explore' && env?.ORBIT_WORK_EXPLORE === 'false') return err('explore_disabled', 403);
    const result: any = await recordInboxOutcome(db, principal, decodeURIComponent(inboxMove[1]), {
      // A legacy move-to-work with an explicit Execute task asks for the same
      // route the outcome contract names; everything else stays the work outcome.
      outcome: mode === 'execute' ? 'execute' : 'work',
      mode,
      workflow: body.workflow === undefined ? undefined : String(body.workflow),
      deliverTo: body.deliverTo && typeof body.deliverTo === 'object' ? body.deliverTo : undefined,
      choices: Array.isArray(body.choices) ? body.choices.map(String) : undefined,
      instruction: body.instruction === undefined ? '' : String(body.instruction),
      baseUrl: requestOrigin(env, url),
    });
    if (result.error) {
      const code = String(result.error);
      const status = result.status
        || (code === 'not_found' ? 404 : code === 'not_actionable' ? 409
          : code === 'invalid_workflow' || code === 'invalid_mode' ? 400 : 400);
      return err(code, status, {
        ...(result.message ? { message: result.message } : {}),
        ...(result.allowed ? { allowed: result.allowed } : {}),
        ...(result.workflow ? { workflow: result.workflow } : {}),
      });
    }
    const { error, status, ...ok } = result;
    return json(ok);
  }
  const inboxSubmit = route.match(/^\/inbox\/([^/]+)\/submit$/);
  if (inboxSubmit && request.method === 'POST') {
    // Human-only: approving a decision is never an agent operation, even though an
    // agent may have *created* the decision it is asking a human to resolve.
    if (agent) return err('human_only', 403);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result = await submitInboxDecision(db, principal, decodeURIComponent(inboxSubmit[1]), {
      choices: Array.isArray(body.choices) ? body.choices : Array.isArray(body.actions) ? body.actions : undefined,
      instruction: body.instruction === undefined ? undefined : String(body.instruction),
      idempotencyKey: String(body.idempotencyKey || request.headers.get('Idempotency-Key') || ''),
    });
    if ('error' in result) {
      const status = result.error === 'not_found' ? 404 : result.error === 'empty_decision' ? 400 : 409;
      return err(result.error, status);
    }
    return json(result);
  }
  const inboxTransition = route.match(/^\/inbox\/([^/]+)\/(dismiss|close)$/);
  if (inboxTransition && request.method === 'POST') {
    // Dismissing/closing resolves a decision without approving it — also human-only.
    if (agent) return err('human_only', 403);
    const id = decodeURIComponent(inboxTransition[1]);
    if (inboxTransition[2] === 'dismiss') {
      // "Mark as read" is the read outcome; it records the disposition instead of
      // only moving the row, so the outcome is observable after the fact.
      const result: any = await recordInboxOutcome(db, principal, id, { outcome: 'read' });
      if (result.error) return err(result.error, result.error === 'not_found' ? 404 : 409);
      return json({ ok: true, duplicate: Boolean(result.duplicate), item: await getInboxItem(db, principal, id) });
    }
    const result = await closeInboxItem(db, principal, id, 'closed');
    return result ? json(result) : err('not_found', 404);
  }

  // Artifact surface: legacy until the flag flips; objects afterwards. Same URLs either way.
  const artifactRoute = route.startsWith('/artifacts') || route.startsWith('/revisions')
    || route.startsWith('/images') || route === '/reviews' || route.startsWith('/reviews/')
    || route.startsWith('/critique-context');
  const mode = resolveStorageMode(env, 'artifacts');
  if (artifactRoute && mode !== 'objects') return legacy(request, env, url, route, ctx.authed);

  // ---- artifacts ---------------------------------------------------------
  if (route === '/artifacts' && request.method === 'GET') {
    return json({ artifacts: await artifactList(db, principal) });
  }
  const artState = route.match(/^\/artifacts\/([^/]+)$/);
  if (artState && request.method === 'GET') {
    const state = await artifactState(db, principal, decodeURIComponent(artState[1]));
    return state ? json(state) : err('unknown_article', 404);
  }
  // The conversation as its own resource: identity fields, ordering, request and
  // revision edges. This is a projection of the stored messages, not a second
  // store — artifactState() returns the same rows as `events`.
  const artConvo = route.match(/^\/artifacts\/([^/]+)\/conversation$/);
  if (artConvo && request.method === 'GET') {
    const object = await resolveArtifact(db, principal, decodeURIComponent(artConvo[1]));
    if (!object) return err('unknown_article', 404);
    return json(await artifactConversation(db, principal.workspaceId, object));
  }
  const artRevs = route.match(/^\/artifacts\/([^/]+)\/revisions$/);
  if (artRevs && request.method === 'GET') {
    const object = await resolveArtifact(db, principal, decodeURIComponent(artRevs[1]));
    if (!object) return err('unknown_article', 404);
    return json({ revisions: await listRevisions(db, principal, object.id) });
  }
  if (artRevs && request.method === 'POST') {
    const object = await resolveArtifact(db, principal, decodeURIComponent(artRevs[1]));
    if (!object) return err('unknown_article', 404);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    if (body.work_session_id) {
      const conflict = await workArtifactIdentityConflict(db, principal, String(body.work_session_id), object.id);
      if (conflict) return err('artifact_identity_conflict', 409, conflict);
    }
    // Which interaction produced this revision? Declared when the writer names it;
    // otherwise an agent/workflow revision that lands while exactly one action is
    // in flight for this artifact is attributed to that action and labelled as
    // inferred, so the edge is never presented as more than it is.
    const attribution = await attributeRevisionRequest(db, principal, object.id, {
      requestId: body.requestId ? String(body.requestId) : null,
      messageId: body.messageId ? String(body.messageId) : null,
      source: body.source || 'agent',
    });
    const result = await createRevision(db, principal, object.id, {
      content: String(body.markdown || body.content || ''),
      source: body.source || 'agent', actor: principal.id,
      expectedRevisionId: body.expectedRevisionId === undefined ? object.currentRevisionId : body.expectedRevisionId,
      id: agent && body.id ? String(body.id) : undefined,
      requestId: attribution?.requestId || null,
      messageId: attribution?.messageId || null,
      requestAssociation: attribution?.association || null,
    });
    if ('error' in result) return err(result.error, result.error === 'empty_content' ? 400 : 409, { currentRevisionId: (result as any).currentRevisionId });
    await recordEvent(db, principal, { objectId: object.id, type: 'revision.published', payload: result.revision });
    if (body.work_session_id) {
      await ensureHandoffForWork(db, principal, object.id, String(body.work_session_id));
    }
    return json({ ok: true, duplicate: result.duplicate === true, revision: result.revision }, 201);
  }
  // Explore -> artifact context handoff (generalized, not blog specific).
  const artContext = route.match(/^\/artifacts\/([^/]+)\/context$/);
  if (artContext && request.method === 'GET') {
    const object = await resolveArtifact(db, principal, decodeURIComponent(artContext[1]));
    if (!object) return err('unknown_article', 404);
    return json({ context: await buildContextPack(db, principal, object.id) });
  }
  if (artContext && request.method === 'POST') {
    if (!agent && !authed) return err('forbidden', 403);
    const object = await resolveArtifact(db, principal, decodeURIComponent(artContext[1]));
    if (!object) return err('unknown_article', 404);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const sessionId = String(body.session_id || '');
    if (!sessionId) return err('session_id_required');
    const result = await createContextHandoff(db, principal, { artifactId: object.id, sessionId });
    if ('error' in result) return err(result.error, 404);
    return json(result, result.duplicate ? 200 : 201);
  }
  const revOne = route.match(/^\/revisions\/([^/]+)$/);
  if (revOne && request.method === 'GET') {
    const row: any = await artifactRevisionMarkdown(db, principal, decodeURIComponent(revOne[1]));
    return row ? json(row) : err('not_found', 404);
  }
  const artFeedback = route.match(/^\/artifacts\/([^/]+)\/feedback$/);
  if (artFeedback && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const articleId = decodeURIComponent(artFeedback[1]);
    const result = await submitFeedback(db, principal, articleId, {
      baseRevisionId: body.baseRevisionId, kind: body.kind, workflow: body.workflow,
      text: body.text, idempotencyKey: String(body.idempotencyKey || ''),
      imageIds: Array.isArray(body.imageIds) ? body.imageIds : [],
      fileIds: Array.isArray(body.fileIds) ? body.fileIds : (Array.isArray(body.file_ids) ? body.file_ids : []),
      reviewId: body.reviewId ? String(body.reviewId) : undefined,
      // `confirm` is the human authorization for a side-effecting workflow (a
      // publish). It is accepted at the top level of the request as well as inside
      // options, and always stored where the bridge reads it.
      confirm: body.confirm === true,
      options: body.options && typeof body.options === 'object' ? body.options : undefined,
    });
    if ('error' in result) {
      const status = result.error === 'stale_base' || result.error === 'idempotency_key_conflict' ? 409
        : result.error === 'unknown_article' ? 404 : 400;
      return err(result.error, status, (result as any).currentRevisionId ? { currentRevisionId: (result as any).currentRevisionId } : {});
    }
    return json(result);
  }
  const artClose = route.match(/^\/artifacts\/([^/]+)\/close$/);
  if (artClose && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result = await closeArtifact(db, principal, decodeURIComponent(artClose[1]), body.closed !== false);
    return result ? json(result) : err('unknown_article', 404);
  }
  const artImages = route.match(/^\/artifacts\/([^/]+)\/images$/);
  if (artImages && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const mime = String(body.mime || '');
    if (!IMAGE_MIMES.includes(mime)) return err('unsupported_type', 415);
    let bytes: Uint8Array;
    try { bytes = b64ToBytes(String(body.dataBase64 || '')); } catch { return err('bad_base64'); }
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return err('bad_size', 413, { max: MAX_IMAGE_BYTES });
    const filename = String(body.filename || 'image').replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
    // Card 07: the legacy upload route is implemented over Files — the image is
    // created in the artifact's canonical folder and attached with the role the
    // caller asked for. No new obj_assets row is written.
    const result = await addArtifactImageFile(db, principal, env, decodeURIComponent(artImages[1]), {
      filename, mime, bytes, instruction: clampText(body.instruction, 500),
      role: body.role === 'masthead' ? 'masthead' : undefined,
      assetState: body.assetState === 'candidate' ? 'candidate' : undefined,
      revisionId: body.revisionId ? String(body.revisionId) : undefined,
    });
    if ('error' in result) {
      const status = (result as any).status || ((result as any).error === 'unknown_article' ? 404 : 400);
      return err((result as any).error, status);
    }
    return json(result);
  }
  if (artImages && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result = await setAssetsIncluded(db, principal, decodeURIComponent(artImages[1]),
      Array.isArray(body.ids) ? body.ids : [], body.include !== false);
    return result.error ? err(result.error, 404) : json(result);
  }
  const imageOne = route.match(/^\/images\/([^/]+)$/);
  if (imageOne && request.method === 'DELETE') {
    const result: any = await deleteAsset(db, principal, decodeURIComponent(imageOne[1]));
    return result.error ? err(result.error, 404) : json(result);
  }
  if (imageOne && request.method === 'GET') {
    const row: any = await getAsset(db, principal, decodeURIComponent(imageOne[1]));
    const bytes = row ? assetBytes(row.data) : null;
    if (!row || !bytes || !bytes.length) return new Response('Not found', { status: 404 });
    return new Response(bytes, {
      headers: {
        'content-type': row.mime,
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  // ---- reviews -----------------------------------------------------------
  const artMasthead = route.match(/^\/artifacts\/([^/]+)\/masthead$/);
  if (artMasthead && request.method === 'POST') {
    if (!agent && !authed) return err('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await setActiveMasthead(db, principal, decodeURIComponent(artMasthead[1]), String(body.assetId || ''));
    if (result.error) return err(result.error, result.error === 'unknown_article' ? 404 : 409);
    return json(result);
  }
  const artPublication = route.match(/^\/artifacts\/([^/]+)\/publication$/);
  if (artPublication && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await recordPublication(db, principal, decodeURIComponent(artPublication[1]), {
      revisionId: body.revisionId ? String(body.revisionId) : null,
      url: body.url ? String(body.url) : null,
      status: String(body.status || 'unknown'),
      destination: body.destination ? String(body.destination) : null,
      detail: body.detail || null,
    });
    if (result.error) return err(result.error, 404);
    return json(result);
  }
  const artReviews = route.match(/^\/artifacts\/([^/]+)\/reviews$/);
  if (artReviews && request.method === 'GET') {
    const list = await listReviews(db, principal, decodeURIComponent(artReviews[1]), {
      revisionId: url.searchParams.get('revisionId') || null,
      limit: Number(url.searchParams.get('limit') || 50),
    });
    return list ? json(list) : err('unknown_article', 404);
  }
  if (artReviews && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result: any = await publishReview(db, principal, decodeURIComponent(artReviews[1]), {
      revisionId: String(body.revisionId || ''),
      workflow: String(body.workflow || 'blog-critic'),
      actionId: body.actionId ? String(body.actionId) : null,
      agent: agent.id, summary: body.summary, findings: body.findings,
    });
    if (result.error) {
      const status = result.error === 'unknown_article' ? 404 : result.error === 'unknown_revision' ? 409 : 400;
      return err(result.error, status);
    }
    return json(result, result.duplicate ? 200 : 201);
  }
  const critiqueCtx = route.match(/^\/artifacts\/([^/]+)\/critique-context$/);
  if (critiqueCtx && request.method === 'GET') {
    const ctx = await critiqueContext(db, principal, decodeURIComponent(critiqueCtx[1]), {
      revisionId: url.searchParams.get('revisionId') || null,
    });
    return ctx ? json(ctx) : err('unknown_article', 404);
  }
  const reviewOne = route.match(/^\/reviews\/([^/]+)$/);
  if (reviewOne && request.method === 'GET') {
    const review = await getReview(db, principal, decodeURIComponent(reviewOne[1]));
    return review ? json({ review }) : err('not_found', 404);
  }
  const reviewFindingNote = route.match(/^\/reviews\/([^/]+)\/findings\/([^/]+)\/note$/);
  if (reviewFindingNote) {
    const reviewId = decodeURIComponent(reviewFindingNote[1]);
    const findingId = decodeURIComponent(reviewFindingNote[2]);
    if (request.method === 'PUT' || request.method === 'POST') {
      let body: any = {}; try { body = await request.json(); } catch { body = {}; }
      const result: any = await setFindingNote(db, principal, reviewId, findingId, body.note ?? '');
      if (result.error) return err(result.error, result.error === 'not_found' ? 404 : 400);
      return json(result);
    }
    if (request.method === 'DELETE') {
      const result: any = await setFindingNote(db, principal, reviewId, findingId, null);
      if (result.error) return err(result.error, result.error === 'not_found' ? 404 : 400);
      return json(result);
    }
  }
  const reviewNote = route.match(/^\/reviews\/([^/]+)\/note$/);
  if (reviewNote) {
    const reviewId = decodeURIComponent(reviewNote[1]);
    if (request.method === 'PUT' || request.method === 'POST') {
      let body: any = {}; try { body = await request.json(); } catch { body = {}; }
      const result: any = await setReviewNote(db, principal, reviewId, body.note ?? '');
      if (result.error) return err(result.error, 404);
      return json(result);
    }
    if (request.method === 'DELETE') {
      const result: any = await setReviewNote(db, principal, reviewId, null);
      if (result.error) return err(result.error, 404);
      return json(result);
    }
  }

  // ---- agent -------------------------------------------------------------
  if (route === '/agent/actions' && request.method === 'GET') {
    if (!agent) return err('forbidden', 403);
    const cursor = url.searchParams.get('after');
    const requests = await queueForBridge(db, principal, Number(url.searchParams.get('limit') || 5));
    return json({ requests, cursor: requests.at(-1)?.id || cursor || null });
  }
  // Lightweight status read — one action, no revisions/messages/reviews.
  const agentOne = route.match(/^\/agent\/actions\/([^/]+)$/);
  if (agentOne && request.method === 'GET') {
    const row: any = await db.prepare(
      'SELECT * FROM obj_agent_actions WHERE id = ? AND workspace_id = ?',
    ).bind(decodeURIComponent(agentOne[1]), principal.workspaceId).first();
    if (!row) return err('not_found', 404);
    return json({ action: viewAction(row) });
  }
  const agentAct = route.match(/^\/agent\/actions\/([^/]+)\/(claim|heartbeat|progress|complete|fail)$/);
  if (agentAct && request.method === 'POST') {
    if (!agent) return err('forbidden', 403);
    const id = decodeURIComponent(agentAct[1]);
    let body: any; try { body = await request.json(); } catch { body = {}; }
    const token = typeof body.token === 'string' ? body.token : undefined;
    if (agentAct[2] === 'claim') return json(await claimAction(db, principal, id, String(body.worker || 'openclaw')));
    if (agentAct[2] === 'heartbeat') {
      const beat: any = await heartbeatAction(db, principal, id, String(token || ''));
      return beat.ok ? json(beat) : err(beat.reason || 'claim_lost', 409, beat);
    }
    if (agentAct[2] === 'progress') {
      const result: any = await progressAction(db, principal, id, {
        status: body.status === 'needs_input' ? 'needs_input' : 'working',
        reply: body.reply, error: body.error, token,
      });
      return result.ok ? json(result) : err(result.reason || 'claim_lost', 409, result);
    }
    if (agentAct[2] === 'fail') {
      const result: any = await failAction(db, principal, id, String(body.error || 'failed'), body.retryable !== false, token);
      // Reconcile at the failure seam. The action just became terminal; without
      // this the owning Work session would keep reporting "Working" with nothing
      // running until somebody happened to read it.
      if (result.ok && String(result.action || '').startsWith('work.') && result.objectId) {
        await settleWorkSession(db, principal, String(result.objectId));
      }
      return result.ok ? json(result) : err(result.reason || 'fail_rejected', 409, result);
    }
    if (agentAct[2] === 'complete') {
      const result: any = await completeActionWithResult(db, principal, id, {
        reply: body.reply, markdown: body.markdown, review: body.review || null,
        revisionId: body.revisionId || null, token,
        // Runner evidence that a bounded action was applied. Only consulted for a
        // direct execute; ignored everywhere else.
        proof: body.proof,
      });
      if (result.error === 'claim_lost' || result.error === 'invalid_transition') return err(result.error, 409, result);
      if (result.error) return err(result.error, result.error === 'conflict' ? 409 : 400, result);
      return json(result);
    }
    const done: any = await completeAction(db, principal, id, { reply: body.reply, revisionId: body.revisionId, token });
    if (!done.ok) return err(done.reason || 'complete_rejected', done.reason === 'not_found' ? 404 : 409, done);
    return json(done);
  }

  // ---- behavioral observations and provenance reads ----------------------
  // Raw behavior is append-only. It is never converted into a rating or label here.
  const objBehavior = route.match(/^\/objects\/([^/]+)\/behavior$/);
  if (objBehavior && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    // S07 dispatch read: only a signed-in human session reading a PUBLISHED Dispatch
    // may record this signal. Agent tokens, the Bridge and background callers are
    // refused here, so a read count can never come from automated activity.
    if (String(body.signal || '') === 'dispatch_read') {
      if (principal.kind !== 'user') return err('human_only', 403);
      const target = await getObject(db, principal, decodeURIComponent(objBehavior[1]));
      if (!target || target.kind !== 'orbit.dispatch' || target.status !== 'published') {
        return err('unknown_object', 404);
      }
    }
    const result: any = await recordBehavioralEvent(db, principal, {
      signal: String(body.signal || ''),
      objectId: decodeURIComponent(objBehavior[1]),
      revisionId: body.revisionId ? String(body.revisionId) : null,
      source: body.source ? String(body.source) : 'ui',
      metadata: body.metadata,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : null,
    });
    if (result.error) return err(result.error, result.error === 'unknown_object' || result.error === 'unknown_revision' ? 404 : 400);
    return json(result, 201);
  }
  if (objBehavior && request.method === 'GET') {
    return json(await listBehavioralEvents(db, principal, {
      objectId: decodeURIComponent(objBehavior[1]),
      revisionId: url.searchParams.get('revisionId') || null,
      signal: url.searchParams.get('signal') || null,
      limit: Number(url.searchParams.get('limit') || 200),
    }));
  }
  const objProvenance = route.match(/^\/objects\/([^/]+)\/provenance$/);
  if (objProvenance && request.method === 'GET') {
    const object = await getObject(db, principal, decodeURIComponent(objProvenance[1]));
    if (!object) return err('not_found', 404);
    if (protectedReadDenied(principal, object.kind)) return err('human_only', 403);
    return json({
      object_id: object.id,
      provenance: object.provenance ?? null,
      provenanceState: object.provenanceState,
      unknowns: object.provenance ? provenanceUnknowns(object.provenance) : ['provenance'],
    });
  }

  // ---- generic objects ---------------------------------------------------
  if (route === '/objects' && request.method === 'GET') {
    const requestedKind = url.searchParams.get('kind') || undefined;
    if (requestedKind && protectedReadDenied(principal, requestedKind)) return err('human_only', 403);
    return json(await listObjects(db, principal, {
      kind: requestedKind,
      status: url.searchParams.get('status') || undefined,
      limit: Number(url.searchParams.get('limit') || 50),
      offset: Number(url.searchParams.get('offset') || 0),
      excludeKinds: principal.kind === 'user' ? undefined : [...PROTECTED_READ_KINDS],
    }));
  }
  if (route === '/objects' && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    if (!body.kind || !body.title) return err('invalid_input');
    // Judgments and evaluation records have dedicated model paths with their own
    // authorization and invariants. The generic create route must not forge them.
    if (PROTECTED_OBJECT_KINDS.includes(String(body.kind))) return err('use_dedicated_route', 403);
    // Folders and files have their own service (name rules, blobs, versions).
    if (FILES_ONLY_KINDS.includes(String(body.kind))) return err('use_files_api', 400);
    const workSessionId = String(body.work_session_id || '').trim();
    const intent = String(body.intent || body.artifact_intent || '').trim().toLowerCase();
    // Work-genesis artifact identity. A Work session that started from an
    // artifact writes into that artifact by default. A caller may create a
    // separate deliverable only by declaring the intent explicitly; otherwise
    // the create is answered with the source artifact, so the next revision
    // lands on it. This is the contract, not a prompt convention.
    const genesis = String(body.kind) === KINDS.artifact && workSessionId
      ? await resolveWorkGenesisArtifact(db, principal, workSessionId)
      : null;
    if (genesis && intent !== 'separate') {
      await recordEvent(db, principal, {
        objectId: genesis.artifact.id, type: 'artifact.genesis_revision',
        payload: { work_session_id: workSessionId, requested_title: String(body.title), intent: 'revise' },
      });
      // Preserve Explore-to-Artifact propagation on this path too: the source is
      // already the artifact being revised, but the session's exploration history
      // should still be available to the revision engine.
      await ensureHandoffForWork(db, principal, genesis.artifact.id, workSessionId);
      // Same origin rule as a fresh artifact: the session's first user turn is
      // copied into the artifact conversation if it is not there yet.
      await recordArtifactGenesisFromWork(db, principal.workspaceId, genesis.artifact.id, workSessionId);
      return json({
        object: genesis.artifact,
        revised: true,
        artifact_id: genesis.artifact.id,
        current_revision_id: genesis.artifact.currentRevisionId || null,
        work_session_id: workSessionId,
        contract: 'work-genesis-artifact',
      });
    }
    const object = await createObject(db, principal, {
      kind: String(body.kind), title: String(body.title), externalId: body.externalId ?? null,
      slug: body.slug ?? null, status: body.status, data: body.data,
    });
    await recordEvent(db, principal, { objectId: object!.id, type: 'object.created', payload: { kind: object!.kind } });
    if (object && String(body.kind) === KINDS.artifact) {
      // An artifact created independently of Work may carry the request that
      // produced it. Recorded before anything else can read the artifact.
      const origin = parseOriginMessage(body.origin_message ?? body.originMessage);
      if (origin) {
        await recordArtifactGenesis(db, principal.workspaceId, object.id, origin);
      }
    }
    if (object && String(body.kind) === KINDS.artifact && workSessionId) {
      if (genesis) {
        // Case 3: an explicitly separate deliverable. Keep the link to the
        // source so lineage is visible without turning it into a revision.
        await updateObject(db, principal, object.id, {
          data: { work_session_id: workSessionId, genesis_artifact_id: genesis.artifact.id, separate: true },
        });
        await addRelation(db, principal, object.id, { toObjectId: genesis.artifact.id, relation: 'derived_from' });
      }
      await ensureHandoffForWork(db, principal, object.id, workSessionId);
      // The deliverable's originating request belongs to the artifact's own
      // durable record, not only to the Work session that produced it. No-op
      // when an explicit origin_message was already recorded, or when the
      // session has no user turn to copy.
      await recordArtifactGenesisFromWork(db, principal.workspaceId, object.id, workSessionId);
    }
    return json({
      object, revised: false,
      ...(genesis ? { artifact_id: genesis.artifact.id, separate: true } : {}),
    }, 201);
  }
  const objOne = route.match(/^\/objects\/([^/]+)$/);
  if (objOne && request.method === 'GET') {
    const object = await getObjectAny(db, principal, decodeURIComponent(objOne[1]));
    if (object && protectedReadDenied(principal, object.kind)) return err('human_only', 403);
    return object ? json({ object }) : err('not_found', 404);
  }
  if (objOne && request.method === 'PATCH') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const existing = await getObjectAny(db, principal, decodeURIComponent(objOne[1]));
    if (existing && FILES_ONLY_KINDS.includes(existing.kind)) return err('use_files_api', 400);
    const object: any = await updateObject(db, principal, decodeURIComponent(objOne[1]), body);
    if (object && object.error) return err(object.error, 409);
    if (!object) return err('not_found', 404);
    await recordEvent(db, principal, { objectId: object.id, type: 'object.updated', payload: body });
    return json({ object });
  }
  const objRevs = route.match(/^\/objects\/([^/]+)\/revisions$/);
  if (objRevs && request.method === 'GET') {
    const target = await getObjectAny(db, principal, decodeURIComponent(objRevs[1]));
    if (!target) return err('not_found', 404);
    if (protectedReadDenied(principal, target.kind)) return err('human_only', 403);
    const revs = await listRevisions(db, principal, target.id);
    return revs ? json({ revisions: revs }) : err('not_found', 404);
  }
  if (objRevs && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    if (body.work_session_id) {
      const conflict = await workArtifactIdentityConflict(db, principal, String(body.work_session_id), decodeURIComponent(objRevs[1]));
      if (conflict) return err('artifact_identity_conflict', 409, conflict);
    }
    // Same attribution rule as the /artifacts/:id/revisions alias: declared when
    // the writer names the request, inferred only for an unambiguous in-flight
    // agent/workflow revision.
    const attribution = await attributeRevisionRequest(db, principal, decodeURIComponent(objRevs[1]), {
      requestId: body.requestId ? String(body.requestId) : null,
      messageId: body.messageId ? String(body.messageId) : null,
      source: body.source || 'agent',
    });
    const result = await createRevision(db, principal, decodeURIComponent(objRevs[1]), {
      content: String(body.content || ''), source: body.source, actor: principal.id,
      expectedRevisionId: body.expectedRevisionId,
      // A caller-supplied id is an idempotency key: a retried completion (same
      // action, same revision) resolves to the revision it already wrote instead of
      // appending a second version to the history.
      id: body.id ? String(body.id) : undefined,
      // Provenance is written by the producing path. A revision declared as
      // workflow-generated must carry it (the service validates the shape; no
      // provenance is invented here).
      provenance: body.provenance,
      requireProvenance: body.source === 'workflow' || body.requireProvenance === true,
      requestId: attribution?.requestId || null,
      messageId: attribution?.messageId || null,
      requestAssociation: attribution?.association || null,
    });
    if ('error' in result) {
      const status = result.error === 'empty_content' ? 400
        : result.error === 'provenance_required' || result.error === 'invalid_provenance' ? 400 : 409;
      return err(result.error, status, { currentRevisionId: (result as any).currentRevisionId, detail: (result as any).detail });
    }
    if (body.work_session_id) {
      await ensureHandoffForWork(db, principal, decodeURIComponent(objRevs[1]), String(body.work_session_id));
    }
    return json({ duplicate: result.duplicate === true, revision: result.revision }, 201);
  }
  const objRels = route.match(/^\/objects\/([^/]+)\/relations$/);
  if (objRels && request.method === 'GET') {
    const target = await getObject(db, principal, decodeURIComponent(objRels[1]));
    if (target && protectedReadDenied(principal, target.kind)) return err('human_only', 403);
    const rels = await listRelations(db, principal, decodeURIComponent(objRels[1]));
    return rels ? json({ relations: rels }) : err('not_found', 404);
  }
  if (objRels && request.method === 'POST') {
    let body: any; try { body = await request.json(); } catch { return err('bad_json'); }
    const result = await addRelation(db, principal, decodeURIComponent(objRels[1]), {
      toObjectId: String(body.toObjectId || ''), relation: String(body.relation || ''), metadata: body.metadata,
    });
    return 'error' in result ? err(result.error, 404) : json(result, 201);
  }

  return err('not_found', 404);
}

function legacy(request: Request, env: any, url: URL, route: string, authed: boolean) {
  const map: [RegExp, (m: RegExpMatchArray) => string][] = [
    [/^\/artifacts$/, () => '/list'],
    [/^\/artifacts\/([^/]+)\/revisions$/, (m) => '/revision?id=' + encodeURIComponent(m[1])],
    [/^\/artifacts\/([^/]+)\/feedback$/, () => '/feedback'],
    [/^\/artifacts\/([^/]+)\/close$/, () => '/close'],
    [/^\/artifacts\/([^/]+)\/images$/, () => '/upload'],
    [/^\/artifacts\/([^/]+)$/, (m) => '/state?article=' + encodeURIComponent(m[1])],
    [/^\/revisions\/([^/]+)$/, (m) => '/revision?id=' + encodeURIComponent(m[1])],
    [/^\/images\/([^/]+)$/, (m) => '/image?id=' + encodeURIComponent(m[1])],
    [/^\/agent\/actions$/, () => '/queue'],
    [/^\/agent\/actions\/([^/]+)\/claim$/, () => '/claim'],
    [/^\/agent\/actions\/([^/]+)\/progress$/, () => '/progress'],
    [/^\/agent\/actions\/([^/]+)\/complete$/, () => '/result'],
    [/^\/agent\/actions\/([^/]+)\/fail$/, () => '/progress'],
  ];
  for (const [re, to] of map) {
    const m = route.match(re);
    if (m) {
      const target = legacyUrl(url, to(m));
      return handleArtifactPoc(new Request(target.toString(), request), env, target, authed);
    }
  }
  return json({ error: 'not_found' }, 404);
}
