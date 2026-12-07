// D — durable Artifact conversation.
//
// These tests are the acceptance evidence for the data model, not the UI:
//   * the user-authored message is a row with identity, attribution, revision
//     context and the request it drives;
//   * it commits in the same transaction as the action, so nothing can execute
//     before the text exists and a partial failure loses neither;
//   * a retry never appends a second copy, and a message lost by the old
//     two-step write is restored from the action's persisted payload;
//   * the agent reply, the produced revision and the execution status all point
//     back into that conversation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, submitFeedback, artifactState,
  claimAction, completeAction, failAction, attributeRevisionRequest,
} from '../../worker/objects/service.ts';
import { createWork } from '../../worker/objects/work.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { artifactConversation, conversationIdFor } from '../../worker/objects/conversation.ts';
import { buildContextPack } from '../../worker/objects/context.ts';

const user = userPrincipal();
const BRIDGE = 'bridge-token';

function env(db) {
  return { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE };
}

async function api(db, method, path, body, { agent = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (agent) headers.authorization = `Bearer ${BRIDGE}`;
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), { authed: true, principal: user });
  assert.ok(response, `${method} ${path} was not handled`);
  return { status: response.status, data: await response.json() };
}

async function seeded(title = 'Draft') {
  const db = makeDb();
  await ensureWorkspace(db);
  const object = await createObject(db, user, { kind: 'orbit.artifact', title, externalId: 'draft' });
  const revision = await createRevision(db, user, object.id, { content: '# One', source: 'seed' });
  return { db, id: object.id, revisionId: revision.revision.id };
}

const messageRows = (db) => db.raw.prepare("SELECT * FROM obj_objects WHERE kind = 'orbit.message' ORDER BY created_at, conversation_seq").all();
const actionRows = (db) => db.raw.prepare('SELECT * FROM obj_agent_actions ORDER BY created_at').all();
const dataOf = (row) => JSON.parse(row.data_json);

// A D1-shaped handle whose matching statement fails at run time, i.e. *inside*
// the batch, after the action statement has already been executed.
function failingDb(db, match) {
  return {
    prepare(sql) {
      if (!match(sql)) return db.prepare(sql);
      const explode = async () => { throw new Error('simulated storage failure'); };
      return { bind: () => ({ run: explode, first: explode, all: explode }), run: explode, first: explode, all: explode };
    },
    batch: (statements) => db.batch(statements),
    raw: db.raw,
  };
}

test('the user message is stored with identity, attribution, revision context and its request', async () => {
  const { db, id, revisionId } = await seeded();
  const res = await api(db, 'POST', `/artifacts/${id}/feedback`, {
    baseRevisionId: revisionId,
    text: 'Keep the opening line, cut the second section.',
    kind: 'feedback',
    imageIds: ['img_ref_1', 'img_ref_2'],
    idempotencyKey: 'k-persist',
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);

  const rows = messageRows(db);
  assert.equal(rows.length, 1, 'exactly one message row');
  const row = rows[0];
  const data = dataOf(row);

  // Exact original text — byte for byte, never a prompt or a summary.
  assert.equal(data.text, 'Keep the opening line, cut the second section.');
  assert.equal(data.text_source, 'authored');
  // Identity fields are columns, so they cannot drift out of the JSON.
  assert.equal(row.kind, 'orbit.message');
  assert.equal(row.conversation_id, conversationIdFor(id));
  assert.equal(row.message_kind, 'user_feedback');
  assert.equal(row.request_id, res.data.requestId);
  assert.equal(row.base_revision_id, revisionId);
  assert.equal(row.author_id, 'ken');
  assert.equal(data.author_kind, 'human');
  assert.equal(data.base_revision_number, 1);
  assert.equal(data.artifact_id, id);
  assert.equal(data.request_id, res.data.requestId);
  assert.ok(Number.isInteger(row.conversation_seq) && row.conversation_seq >= 1);
  // Attachment references are preserved as ids, alongside the action's own copy.
  assert.deepEqual(data.attachments, ['img_ref_1', 'img_ref_2']);

  // The action that will execute is queued and still empty.
  const actions = actionRows(db);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, res.data.requestId);
  assert.equal(actions[0].status, 'pending');
  assert.equal(actions[0].object_id, id);
  assert.equal(JSON.parse(actions[0].input_json).message_id, row.id);

  // The projection the chat pane reads returns the same identity fields.
  const state = await artifactState(db, user, id);
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].text, 'Keep the opening line, cut the second section.');
  assert.equal(state.events[0].kind, 'user_feedback');
  assert.equal(state.events[0].base_revision_id, revisionId);
  assert.equal(state.events[0].request_id, res.data.requestId);
  assert.equal(state.conversation.id, conversationIdFor(id));
});

test('message and action commit in one batch: a failure inside it leaves neither row', async () => {
  const { db, id, revisionId } = await seeded();
  const broken = failingDb(db, (sql) => /conversation_seq/.test(sql));
  await assert.rejects(
    () => submitFeedback(broken, user, id, {
      text: 'This must not half-exist', idempotencyKey: 'k-atomic', baseRevisionId: revisionId,
    }),
    /simulated storage failure/,
  );
  // The action was the first statement in the batch and ran before the failure.
  // A non-transactional write would have left it claimable with no message.
  assert.equal(actionRows(db).length, 0, 'no action survives a failed message write');
  assert.equal(messageRows(db).length, 0, 'no message was written');
  assert.equal(
    db.raw.prepare("SELECT COUNT(*) c FROM obj_objects WHERE kind = 'orbit.feedback'").get().c, 0,
    'no orphan feedback object',
  );

  // And the artifact is still usable afterwards.
  const retry = await submitFeedback(db, user, id, {
    text: 'This must not half-exist', idempotencyKey: 'k-atomic', baseRevisionId: revisionId,
  });
  assert.equal(retry.duplicate, false);
  assert.equal(messageRows(db).length, 1);
});

test('a repeated submission is idempotent: one message, one action, same text', async () => {
  const { db, id, revisionId } = await seeded();
  const first = await submitFeedback(db, user, id, {
    text: 'Tighten the ending.', idempotencyKey: 'k-once', baseRevisionId: revisionId,
  });
  const again = await submitFeedback(db, user, id, {
    text: 'Tighten the ending.', idempotencyKey: 'k-once', baseRevisionId: revisionId,
  });
  const third = await submitFeedback(db, user, id, {
    text: 'Tighten the ending.', idempotencyKey: 'k-once', baseRevisionId: revisionId,
  });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.requestId, first.requestId);
  assert.equal(again.recovered, false);
  assert.equal(third.recovered, false);
  assert.equal(actionRows(db).length, 1);
  assert.equal(messageRows(db).length, 1);
  assert.equal(dataOf(messageRows(db)[0]).text, 'Tighten the ending.');
});

test('a message lost by the old two-step write is recovered from the action payload', async () => {
  const { db, id, revisionId } = await seeded();
  // Reproduce the pre-0023 state exactly: action + feedback object committed,
  // message never written (the process died between the two statements).
  const at = new Date().toISOString();
  const actionId = 'action_lost_message';
  db.raw.prepare(`INSERT INTO obj_agent_actions
      (id, workspace_id, object_id, agent, action, status, idempotency_key, input_json, created_at, request_kind)
      VALUES (?, 'ws_ken', ?, 'openclaw', 'feedback', 'pending', 'k-lost', ?, ?, 'feedback')`)
    .run(actionId, id, JSON.stringify({
      text: 'Original words that must survive.', workflow: null, kind: 'feedback',
      base_revision_id: revisionId, image_ids: [], review_id: null, options: {},
    }), at);
  assert.equal(messageRows(db).length, 0);

  const res = await submitFeedback(db, user, id, {
    text: 'Original words that must survive.', idempotencyKey: 'k-lost', baseRevisionId: revisionId,
  });
  assert.equal(res.duplicate, true);
  assert.equal(res.recovered, true);
  const rows = messageRows(db);
  assert.equal(rows.length, 1);
  assert.equal(dataOf(rows[0]).text, 'Original words that must survive.');
  assert.equal(rows[0].request_id, actionId);
  assert.equal(dataOf(rows[0]).execution.recovered, true);
  assert.equal(actionRows(db).length, 1, 'recovery does not dispatch a second action');

  // Recovery is itself idempotent.
  const again = await submitFeedback(db, user, id, {
    text: 'Original words that must survive.', idempotencyKey: 'k-lost', baseRevisionId: revisionId,
  });
  assert.equal(again.recovered, false);
  assert.equal(messageRows(db).length, 1);
});

test('a manual retry after failure re-queues without duplicating the message', async () => {
  const { db, id, revisionId } = await seeded();
  const first = await submitFeedback(db, user, id, {
    text: 'Rewrite the middle paragraph.', idempotencyKey: 'k-retry', baseRevisionId: revisionId,
  });
  const claimed = await claimAction(db, user, first.requestId);
  assert.equal(claimed.ok, true);
  const failed = await failAction(db, user, first.requestId, 'agent disconnected', false, claimed.token);
  assert.equal(failed.status, 'failed');

  // The failure is visible in the conversation, not only on the action row.
  let row = messageRows(db)[0];
  assert.equal(dataOf(row).execution.status, 'failed');
  assert.equal(dataOf(row).execution.error, 'agent disconnected');

  const retry = await submitFeedback(db, user, id, {
    text: 'Rewrite the middle paragraph.', idempotencyKey: 'k-retry', baseRevisionId: revisionId,
  });
  assert.equal(retry.duplicate, false);
  assert.notEqual(retry.requestId, first.requestId, 'a retry is a new execution attempt');
  assert.equal(messageRows(db).length, 1, 'but it is the same user message');
  assert.equal(dataOf(messageRows(db)[0]).text, 'Rewrite the middle paragraph.');

  row = messageRows(db)[0];
  assert.equal(dataOf(row).execution.action_id, retry.requestId);
  assert.ok((dataOf(row).execution.attempts || []).length >= 2);
  assert.equal(actionRows(db).length, 2);
});

test('the agent reply lands in the same conversation and carries the revision it produced', async () => {
  const { db, id, revisionId } = await seeded();
  const request = await submitFeedback(db, user, id, {
    text: 'Add a closing line.', idempotencyKey: 'k-reply', baseRevisionId: revisionId,
  });
  const claimed = await claimAction(db, user, request.requestId);
  const revision = await createRevision(db, user, id, {
    content: '# One\n\nThe ending.',
    source: 'agent',
    expectedRevisionId: revisionId,
  });
  const done = await completeAction(db, user, request.requestId, {
    reply: 'Added a closing line and kept everything else.', revisionId: revision.revision.id,
    token: claimed.token,
  });
  assert.equal(done.ok, true);

  const rows = messageRows(db);
  assert.equal(rows.length, 2);
  const user_ = rows.find((r) => r.role !== 'agent');
  const reply = rows.find((r) => dataOf(r).role === 'agent');
  assert.ok(user_ && reply);

  // Same conversation identity, same request, linked revision.
  assert.equal(reply.conversation_id, user_.conversation_id);
  assert.equal(reply.conversation_id, conversationIdFor(id));
  assert.equal(reply.message_kind, 'agent_reply');
  assert.equal(reply.request_id, request.requestId);
  assert.equal(dataOf(reply).revision_id, revision.revision.id);
  assert.equal(dataOf(reply).base_revision_id, revisionId);
  assert.ok(reply.conversation_seq > user_.conversation_seq, 'the reply is ordered after the request');

  // Execution status is mirrored onto the request the person wrote.
  const execution = dataOf(user_).execution;
  assert.equal(execution.status, 'completed');
  assert.equal(execution.revision_id, revision.revision.id);
  assert.equal(execution.action_id, request.requestId);
});

test('the revision produced by an in-flight interaction is associated with it', async () => {
  const { db, id, revisionId } = await seeded();
  const request = await submitFeedback(db, user, id, {
    text: 'Rewrite for clarity.', idempotencyKey: 'k-assoc', baseRevisionId: revisionId,
  });
  await claimAction(db, user, request.requestId);

  // The writer did not declare the request; one action is in flight for this
  // artifact, so the edge is recorded — and labelled inferred.
  const created = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Two', source: 'agent', expectedRevisionId: revisionId,
  }, { agent: true });
  assert.equal(created.status, 201);
  assert.equal(created.data.revision.requestId, request.requestId);
  assert.equal(created.data.revision.requestAssociation, 'inferred');
  assert.ok(created.data.revision.messageId);

  const stored = db.raw.prepare('SELECT request_id, message_id, request_association FROM obj_revisions WHERE id = ?')
    .get(created.data.revision.id);
  assert.equal(stored.request_id, request.requestId);
  assert.equal(stored.message_id, created.data.revision.messageId);
  assert.equal(stored.request_association, 'inferred');

  // An explicit declaration wins, and is recorded as explicit.
  await completeAction(db, user, request.requestId, { reply: 'done' });
  const second = await submitFeedback(db, user, id, {
    text: 'One more pass.', idempotencyKey: 'k-assoc-2', baseRevisionId: created.data.revision.id,
  });
  await claimAction(db, user, second.requestId);
  const explicit = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Three', source: 'agent', requestId: second.requestId,
    expectedRevisionId: created.data.revision.id,
  }, { agent: true });
  assert.equal(explicit.data.revision.requestAssociation, 'explicit');
  assert.equal(explicit.data.revision.requestId, second.requestId);
});

test('a human-published revision is never attributed to an in-flight action', async () => {
  const { db, id, revisionId } = await seeded();
  const request = await submitFeedback(db, user, id, {
    text: 'Something is running.', idempotencyKey: 'k-human', baseRevisionId: revisionId,
  });
  await claimAction(db, user, request.requestId);
  const created = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Human edit', source: 'feedback', expectedRevisionId: revisionId,
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.revision.requestId, null);
  assert.equal(created.data.revision.requestAssociation, null);
});

test('the conversation and every revision survive further interactions', async () => {
  const { db, id, revisionId } = await seeded();
  const first = await submitFeedback(db, user, id, {
    text: 'First direction: keep it short.', idempotencyKey: 'k-h1', baseRevisionId: revisionId,
  });
  const claimed = await claimAction(db, user, first.requestId);
  const v2res = await api(db, 'POST', `/objects/${id}/revisions`, {
    content: '# Two\n\nShort.', source: 'agent', expectedRevisionId: revisionId,
  }, { agent: true });
  assert.equal(v2res.status, 201);
  const v2 = { revision: { id: v2res.data.revision.id } };
  await completeAction(db, user, first.requestId, { reply: 'Shortened.', revisionId: v2.revision.id, token: claimed.token });

  const second = await submitFeedback(db, user, id, {
    text: 'Second direction: add one example.', idempotencyKey: 'k-h2', baseRevisionId: v2.revision.id,
  });
  assert.equal(second.duplicate, false);

  const convo = await artifactConversation(db, user.workspaceId, { id, externalId: 'draft', title: 'Draft' });
  assert.equal(convo.schema, 'orbit.conversation/v1');
  assert.equal(convo.conversation.id, conversationIdFor(id));
  assert.equal(convo.conversation.message_count, 3);
  assert.deepEqual(convo.messages.map((m) => m.kind), ['user_feedback', 'agent_reply', 'user_feedback']);
  assert.deepEqual(convo.messages.map((m) => m.text), [
    'First direction: keep it short.',
    'Shortened.',
    'Second direction: add one example.',
  ]);
  // Each request remembers the revision it was written against.
  assert.equal(convo.messages[0].base_revision_id, revisionId);
  assert.equal(convo.messages[2].base_revision_id, v2.revision.id);
  // And the revisions remember the request that produced them.
  assert.equal(convo.revisions[0].request_id, null);
  assert.equal(convo.revisions[1].request_id, first.requestId);
  assert.equal(convo.revisions[1].message_id, convo.messages[0].id);
  assert.ok(convo.messages.every((m) => m.conversation_id === conversationIdFor(id)));
});

test('Work-originated artifacts carry the session request as their genesis message', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const work = await createWork(db, user, {
    message: 'Write me a one-page guide to shipping small bets.',
    title: 'Small bets guide',
    idempotencyKey: 'work-1',
  });
  const sessionRef = work.work.id;

  const created = await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Small bets guide', externalId: 'small-bets',
    data: {}, work_session_id: sessionRef,
  }, { agent: true });
  assert.equal(created.status, 201);

  const rows = messageRows(db);
  const genesis = rows.find((r) => r.message_kind === 'genesis');
  assert.ok(genesis, 'the artifact conversation starts with the request that produced it');
  assert.equal(dataOf(genesis).text, 'Write me a one-page guide to shipping small bets.');
  assert.equal(genesis.conversation_id, conversationIdFor('small-bets'));
  assert.equal(genesis.request_id, null, 'the origin predates any artifact request');
  assert.equal(dataOf(genesis).source_session_external_id, sessionRef);
  assert.ok(dataOf(genesis).source_session_id, 'links to the Work session object it came from');
  assert.ok(dataOf(genesis).source_message_id, 'points back at the Work message it was copied from');

  // A later feedback turn keeps the genesis first and does not duplicate it.
  await api(db, 'POST', '/artifacts/small-bets/feedback', {
    text: 'Add a worked example.', kind: 'feedback', idempotencyKey: 'k-work-1',
  });
  await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Small bets guide', data: {}, work_session_id: sessionRef,
  }, { agent: true });
  const convo = await artifactConversation(db, user.workspaceId, { id: 'small-bets', externalId: 'small-bets', title: 'Small bets guide' });
  assert.deepEqual(convo.messages.map((m) => m.kind), ['genesis', 'user_feedback']);
  assert.equal(convo.messages[0].text, 'Write me a one-page guide to shipping small bets.');
});

test('an independently created artifact records only a request that was actually supplied', async () => {
  const db = makeDb();
  await ensureWorkspace(db);

  const bare = await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Bare', externalId: 'bare', data: {},
  }, { agent: true });
  assert.equal(bare.status, 201);
  assert.equal(messageRows(db).length, 0, 'nothing is invented when no request was supplied');

  const withHuman = await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Human', externalId: 'human-made', data: {},
    origin_message: { text: 'Draft a launch note for the small-bets tool.', author_kind: 'human' },
  }, { agent: true });
  assert.equal(withHuman.status, 201);
  const humanRow = messageRows(db).find((r) => r.conversation_id === conversationIdFor('human-made'));
  assert.equal(dataOf(humanRow).text, 'Draft a launch note for the small-bets tool.');
  assert.equal(dataOf(humanRow).role, 'user');
  assert.equal(dataOf(humanRow).author_kind, 'human');

  // A bare string is an agent instruction, never a user-authored message.
  const withAgent = await api(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Agent', externalId: 'agent-made', data: {},
    origin_message: 'Produce a summary of the last release.',
  }, { agent: true });
  assert.equal(withAgent.status, 201);
  const agentRow = messageRows(db).find((r) => r.conversation_id === conversationIdFor('agent-made'));
  assert.equal(dataOf(agentRow).role, 'agent');
  assert.equal(dataOf(agentRow).author_kind, 'agent');
  assert.equal(agentRow.message_kind, 'system');
});

test('a workflow request keeps the original text and marks a generated label as generated', async () => {
  const { db, id, revisionId } = await seeded();
  const withText = await submitFeedback(db, user, id, {
    text: 'Run the SEO pass, but keep my voice.', kind: 'workflow', workflow: 'seo-retrofit',
    idempotencyKey: 'k-wf-1', baseRevisionId: revisionId,
  });
  assert.equal(withText.duplicate, false);
  let row = messageRows(db)[0];
  assert.equal(dataOf(row).text, 'Run the SEO pass, but keep my voice.');
  assert.equal(dataOf(row).text_source, 'authored');
  assert.equal(row.message_kind, 'workflow_request');
  assert.equal(dataOf(row).workflow, 'seo-retrofit');

  const withoutText = await submitFeedback(db, user, id, {
    kind: 'workflow', workflow: 'editorial-critic', idempotencyKey: 'k-wf-2', baseRevisionId: revisionId,
  });
  assert.equal(withoutText.duplicate, false);
  const generated = messageRows(db).find((r) => r.request_id === withoutText.requestId);
  assert.equal(dataOf(generated).text, 'Run workflow: editorial-critic');
  assert.equal(dataOf(generated).text_source, 'generated', 'the label is never passed off as authored');
  assert.ok(dataOf(generated).workflow);
});

test('the conversation endpoint exposes identity, associations and ordering', async () => {
  const { db, id, revisionId } = await seeded();
  const request = await submitFeedback(db, user, id, {
    text: 'Make the intro warmer.', idempotencyKey: 'k-endpoint', baseRevisionId: revisionId,
  });
  const res = await api(db, 'GET', `/artifacts/${id}/conversation`);
  assert.equal(res.status, 200);
  assert.equal(res.data.schema, 'orbit.conversation/v1');
  assert.equal(res.data.artifact.object_id, id);
  assert.equal(res.data.artifact.artifact_id, 'draft');
  assert.equal(res.data.conversation.id, conversationIdFor(id));
  assert.equal(res.data.conversation.message_count, 1);
  assert.equal(res.data.conversation.user_message_count, 1);
  const message = res.data.messages[0];
  assert.equal(message.text, 'Make the intro warmer.');
  assert.equal(message.request_id, request.requestId);
  assert.equal(message.base_revision_id, revisionId);
  assert.equal(message.author_id, 'ken');
  assert.equal(message.author_kind, 'human');
  assert.equal(res.data.recoverable, true);
  assert.equal(res.data.revisions.length, 1);
  assert.equal(res.data.revisions[0].request_id, null);

  const missing = await api(db, 'GET', '/artifacts/nope/conversation');
  assert.equal(missing.status, 404);
});

test('later agent turns can retrieve the conversation, prior feedback and latest direction', async () => {
  const { db, id, revisionId } = await seeded();
  const first = await submitFeedback(db, user, id, {
    text: 'Keep the personal anecdote.', idempotencyKey: 'k-ctx-1', baseRevisionId: revisionId,
  });
  const claimed = await claimAction(db, user, first.requestId);
  const v2 = await createRevision(db, user, id, { content: '# Two', source: 'agent', expectedRevisionId: revisionId });
  await completeAction(db, user, first.requestId, { reply: 'Kept it, trimmed the rest.', revisionId: v2.revision.id, token: claimed.token });
  const second = await submitFeedback(db, user, id, {
    text: 'Now shorten the ending.', idempotencyKey: 'k-ctx-2', baseRevisionId: v2.revision.id,
  });
  assert.equal(second.duplicate, false);

  const pack = await buildContextPack(db, user, id);
  assert.ok(Array.isArray(pack.conversation));
  assert.deepEqual(pack.conversation.map((m) => m.kind), ['user_feedback', 'agent_reply', 'user_feedback']);
  assert.equal(pack.latestDirection, 'Now shorten the ending.');
  assert.ok(pack.feedback.some((f) => f.text === 'Keep the personal anecdote.'));
  assert.equal(pack.revisionHistory.length, 2);
  // The reply is retrievable as history, so a later turn knows what was already said.
  assert.equal(pack.conversation[1].text, 'Kept it, trimmed the rest.');
  assert.equal(pack.conversation[1].revisionId, v2.revision.id);
});

test('execution status is durable across a later request that displaces lastRequest', async () => {
  const { db, id, revisionId } = await seeded();
  const failed = await submitFeedback(db, user, id, {
    text: 'Try the rewrite.', idempotencyKey: 'k-status-1', baseRevisionId: revisionId,
  });
  const claimed = await claimAction(db, user, failed.requestId);
  await failAction(db, user, failed.requestId, 'bridge went away', false, claimed.token);
  const next = await submitFeedback(db, user, id, {
    text: 'Different direction.', idempotencyKey: 'k-status-2', baseRevisionId: revisionId,
  });
  assert.equal(next.duplicate, false);

  const state = await artifactState(db, user, id);
  // lastRequest is now the second request; the failure would have vanished from
  // the timeline if it only lived on the action row.
  assert.equal(state.activeRequest.id, next.requestId);
  const firstMessage = state.events.find((e) => e.text === 'Try the rewrite.');
  assert.equal(firstMessage.execution.status, 'failed');
  assert.equal(firstMessage.execution.error, 'bridge went away');
});

test('attributeRevisionRequest refuses a foreign action id', async () => {
  const { db, id } = await seeded();
  const other = await createObject(db, user, { kind: 'orbit.artifact', title: 'Other', externalId: 'other' });
  const foreign = await submitFeedback(db, user, other.id, { text: 'elsewhere', idempotencyKey: 'k-foreign' });
  const attribution = await attributeRevisionRequest(db, user, id, { requestId: foreign.requestId, source: 'agent' });
  assert.equal(attribution, null);
});

test('an idempotency key reused on another artifact is refused, not misattributed', async () => {
  const { db, id, revisionId } = await seeded();
  const other = await createObject(db, user, { kind: 'orbit.artifact', title: 'Other', externalId: 'other-artifact' });
  await createRevision(db, user, other.id, { content: '# Other', source: 'seed' });
  await submitFeedback(db, user, id, {
    text: 'Belongs to the first artifact.', idempotencyKey: 'shared-key', baseRevisionId: revisionId,
  });
  const res = await api(db, 'POST', '/artifacts/other-artifact/feedback', {
    text: 'Belongs to the second artifact.', kind: 'feedback', idempotencyKey: 'shared-key',
  });
  assert.equal(res.status, 409);
  assert.equal(res.data.error, 'idempotency_key_conflict');
  assert.equal(messageRows(db).length, 1);
  assert.equal(messageRows(db)[0].conversation_id, conversationIdFor(id));
  assert.equal(dataOf(messageRows(db)[0]).text, 'Belongs to the first artifact.');
});
