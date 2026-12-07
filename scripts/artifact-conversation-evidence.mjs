// API-level evidence for the durable Artifact conversation (card D).
//
// Runs the real object API (`handleObjectsApi`) over a real `node:sqlite`
// database file with every migration applied, then prints the stored rows and
// re-reads them through a *new* connection — the same read a second process
// would do after an agent restart. No browser, no screenshots.
//
//   node scripts/artifact-conversation-evidence.mjs [--out FILE] [--db FILE]
//
// The database is written under TMPDIR unless --db is given, and removed at the
// end unless --keep is passed.
import { readFileSync, readdirSync, existsSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { wrapDb } from '../tests/objects/d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, claimAction, completeAction,
} from '../worker/objects/service.ts';
import { createWork } from '../worker/objects/work.ts';
import { handleObjectsApi } from '../worker/objects/api.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const DB_PATH = argOf('--db', join(tmpdir(), `orbit-conversation-evidence-${process.pid}.db`));
const OUT = argOf('--out', join(ROOT, 'docs/objects/artifact-conversation-evidence.json'));
const KEEP = args.includes('--keep');

const MIGRATIONS = readdirSync(join(ROOT, 'migrations/objects'))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

function openDatabase() {
  const raw = new DatabaseSync(DB_PATH);
  raw.exec('PRAGMA foreign_keys = OFF');
  return raw;
}

function migrate(raw) {
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(join(ROOT, file), 'utf8'));
  }
  for (const file of MIGRATIONS) raw.exec(readFileSync(join(ROOT, 'migrations/objects', file), 'utf8'));
}

const user = userPrincipal();
const TOKEN = 'evidence-bridge-token';
const env = (db) => ({ ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: TOKEN });

async function call(db, method, path, body, { agent = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (agent) headers.authorization = `Bearer ${TOKEN}`;
  const request = new Request(`https://orbit.test/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleObjectsApi(request, env(db), new URL(request.url), { authed: true, principal: user });
  if (!response) throw new Error(`${method} ${path} was not handled`);
  return { status: response.status, body: await response.json() };
}

const first = (raw, sql, ...params) => raw.prepare(sql).get(...params) ?? null;
const rows = (raw, sql, ...params) => raw.prepare(sql).all(...params);

// The exact text a person types: quotes, an em dash, a newline, trailing spaces.
const ORIGINAL = `Keep the opening line — but "land" the ending.
Do not touch the anecdote.  `;

async function phaseWrite() {
  if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const raw = openDatabase();
  migrate(raw);
  const db = wrapDb(raw);
  await ensureWorkspace(db);

  const artifact = await createObject(db, user, {
    kind: 'orbit.artifact', title: 'Evidence artifact', externalId: 'evidence-artifact',
  });
  const seed = await createRevision(db, user, artifact.id, { content: '# V1\n\nOriginal body.', source: 'seed' });

  const submitted = await call(db, 'POST', '/artifacts/evidence-artifact/feedback', {
    baseRevisionId: seed.revision.id,
    text: ORIGINAL,
    kind: 'feedback',
    idempotencyKey: 'evidence-key-1',
  });
  const duplicate = await call(db, 'POST', '/artifacts/evidence-artifact/feedback', {
    baseRevisionId: seed.revision.id,
    text: ORIGINAL,
    kind: 'feedback',
    idempotencyKey: 'evidence-key-1',
  });

  // The agent picks it up, publishes a revision, replies.
  const claim = await claimAction(db, user, submitted.body.requestId);
  const revision = await call(db, 'POST', `/objects/${artifact.id}/revisions`, {
    content: '# V2\n\nRevised body.', source: 'agent', expectedRevisionId: seed.revision.id,
  }, { agent: true });
  const done = await completeAction(db, user, submitted.body.requestId, {
    reply: 'Tightened the ending and kept the anecdote.', revisionId: revision.body.revision.id,
    token: claim.token,
  });

  // A second turn, so ordering and history are shown.
  const second = await call(db, 'POST', '/artifacts/evidence-artifact/feedback', {
    baseRevisionId: revision.body.revision.id,
    text: 'One more pass on the first paragraph.',
    kind: 'feedback',
    idempotencyKey: 'evidence-key-2',
  });

  // Work-originated artifact: its origin is the session's first user turn.
  const work = await createWork(db, user, {
    message: 'Draft a short launch note for the small-bets tool.',
    title: 'Launch note', idempotencyKey: 'evidence-work-1',
  });
  const workArtifact = await call(db, 'POST', '/objects', {
    kind: 'orbit.artifact', title: 'Launch note', externalId: 'launch-note', data: {},
    work_session_id: work.work.id,
  }, { agent: true });

  const snapshot = {
    schemaVersion: first(raw, "SELECT v FROM obj_meta WHERE k = 'schema_version'").v,
    seedRevisionId: seed.revision.id,
    submitted,
    duplicate: duplicate.body,
    completed: done,
    revision: revision.body.revision,
    second,
    workArtifactStatus: workArtifact.status,
  };
  raw.close();
  return snapshot;
}

function phaseRead() {
  // A brand-new connection to the same file: nothing in memory is reused.
  const raw = openDatabase();
  const db = wrapDb(raw);
  const messageRows = rows(raw, `SELECT id, kind, conversation_id, conversation_seq, message_kind,
      request_id, base_revision_id, author_id, data_json, created_at
    FROM obj_objects WHERE kind = 'orbit.message' ORDER BY conversation_id, conversation_seq, created_at`);
  const actionRows = rows(raw, `SELECT id, object_id, action, status, idempotency_key, workflow,
      input_json, output_json, completed_at
    FROM obj_agent_actions ORDER BY created_at`);
  const revisionRows = rows(raw, `SELECT id, object_id, number, source, base_revision_id, request_id,
      message_id, request_association, status FROM obj_revisions ORDER BY object_id, number`);
  return { raw, db, messageRows, actionRows, revisionRows };
}

const write = await phaseWrite();
const read = phaseRead();

const artifactConversation = await call(read.db, 'GET', '/artifacts/evidence-artifact/conversation');
const state = await call(read.db, 'GET', '/artifacts/evidence-artifact');
const workConversation = await call(read.db, 'GET', '/artifacts/launch-note/conversation');

const storedUser = read.messageRows.find((m) => m.message_kind === 'user_feedback');
const parsedOriginal = storedUser ? JSON.parse(storedUser.data_json).text : null;

const checks = {
  message_row_exists: Boolean(storedUser),
  exact_text_preserved: parsedOriginal === ORIGINAL,
  conversation_identity_set: Boolean(storedUser?.conversation_id),
  conversation_id_matches_artifact: storedUser?.conversation_id === 'conv_evidence-artifact',
  request_id_matches_action: storedUser?.request_id === write.submitted.body.requestId,
  base_revision_recorded: storedUser?.base_revision_id === write.seedRevisionId,
  author_attribution_recorded: storedUser?.author_id === 'ken',
  message_kind_is_user_feedback: storedUser?.message_kind === 'user_feedback',
  agent_reply_in_same_conversation:
    read.messageRows.some((m) => m.message_kind === 'agent_reply' && m.conversation_id === storedUser?.conversation_id),
  execution_status_mirrored: JSON.parse(storedUser?.data_json || '{}').execution?.status === 'completed',
  revision_linked_to_request: read.revisionRows.some((r) => r.request_id === write.submitted.body.requestId),
  duplicate_submission_created_no_second_message:
    write.duplicate.duplicate === true
    && read.messageRows.filter((m) => m.conversation_id === 'conv_evidence-artifact').length === 3,
  survives_new_connection: read.messageRows.length > 0,
  work_origin_genesis_recorded:
    read.messageRows.some((m) => m.conversation_id === 'conv_launch-note' && m.message_kind === 'genesis'),
  history_preserved_in_order: artifactConversation.body.messages.map((m) => m.kind).join(',')
    === 'user_feedback,agent_reply,user_feedback',
};

const evidence = {
  generated_at: new Date().toISOString(),
  schema_version: write.schemaVersion,
  note: 'Stored rows and API projections from a real node:sqlite database, read back over a second connection.',
  requests: {
    submit: write.submitted,
    duplicate_submit: write.duplicate.body,
    complete: write.completed,
  },
  stored_rows: {
    messages: read.messageRows.map((m) => ({ ...m, data: JSON.parse(m.data_json), data_json: undefined })),
    actions: read.actionRows.map((a) => ({
      ...a, input: JSON.parse(a.input_json || '{}'), output: JSON.parse(a.output_json || '{}'),
      input_json: undefined, output_json: undefined,
    })),
    revisions: read.revisionRows,
  },
  api_projections: {
    conversation: artifactConversation.body,
    artifact_state_conversation: state.body?.conversation,
    artifact_state_events: state.body?.events,
    work_artifact_conversation: workConversation.body,
  },
  checks,
  all_checks_pass: Object.values(checks).every(Boolean),
};

read.raw.close();
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(evidence, null, 2)}\n`);
if (!KEEP && DB_PATH.startsWith(tmpdir())) unlinkSync(DB_PATH);

console.log(`schema_version: ${evidence.schema_version}`);
console.log(`stored messages: ${read.messageRows.length}  actions: ${read.actionRows.length}  revisions: ${read.revisionRows.length}`);
console.log(`conversation for evidence-artifact: ${artifactConversation.body.conversation.id} (${artifactConversation.body.conversation.message_count} messages)`);
console.log(`work-origin conversation: ${workConversation.body.conversation.id} (${workConversation.body.conversation.message_count} messages)`);
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log(`evidence written to ${OUT}`);
if (!evidence.all_checks_pass) process.exitCode = 1;
