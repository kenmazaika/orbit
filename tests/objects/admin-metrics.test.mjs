// Admin analytics: GET /api/v1/admin/kpis and /api/v1/admin/insights
// (ARCHITECTURE §2.2–§2.5, card G04).
//
// Fixtures are a small hosted-shaped install seeded directly into the D1 shim:
// identities (Better Auth `user` + `obj_users`), memberships, workspaces, events,
// inbox executions, objects, revisions, agent actions and agent credentials.
// Expected counts are derived by hand in the comments so a regression in the SQL
// or the classification rules shows up as a concrete number changing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { ensureWorkspace } from '../../worker/objects/service.ts';
import { createAdminKey, sha256Hex } from '../../worker/objects/admin-keys.ts';
import { buildKpis, buildInsights } from '../../worker/objects/admin-metrics.ts';
import {
  emailClass, workspaceClass, loadClassification, isTestEmail, isTestIdentifier, parseCsv,
} from '../../worker/objects/admin-classify.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

/** Hosted-only tables the shared core shim does not create. */
function createHostedTables(db) {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS obj_users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS obj_workspace_members (
      workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS obj_workspace_invitations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', token_hash TEXT NOT NULL UNIQUE,
      invited_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, accepted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS obj_invitations (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, workspace_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', token_hash TEXT NOT NULL UNIQUE, created_by TEXT,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS user (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
  `);
  db.raw.exec(`ALTER TABLE obj_api_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'integration'`);
  db.raw.exec(`ALTER TABLE obj_api_tokens ADD COLUMN last_used_at TEXT`);
  db.raw.exec(`ALTER TABLE obj_api_tokens ADD COLUMN created_by TEXT`);
}

async function seedFixture(nowMs) {
  const db = makeDb();
  createHostedTables(db);
  const at = (msAgo) => iso(nowMs - msAgo);

  // Workspaces: 2 external, 1 owner (single owner member), 1 synthetic (slug match).
  await ensureWorkspace(db, { id: 'ws_ext1', slug: 'extone', name: 'Ext One' });
  await ensureWorkspace(db, { id: 'ws_ext2', slug: 'exttwo', name: 'Ext Two' });
  await ensureWorkspace(db, { id: 'ws_owner', slug: 'ken', name: 'Ken' });
  await ensureWorkspace(db, { id: 'ws_test', slug: 'test-ws', name: 'Test' });

  const users = [
    ['u_ken', 'ken@lumenthreadlabs.com', 40 * DAY],
    ['u_ann', 'ann@ext.com', 20 * DAY],
    ['u_bob', 'bob@ext.org', 5 * DAY],
    ['u_cy', 'cy@ext.net', 2 * DAY],
    ['u_tst', 'test.user@example.com', 10 * DAY],
  ];
  for (const [id, email, ago] of users) {
    db.raw.prepare(`INSERT INTO obj_users (id, email, name, password_hash, status, created_at, updated_at)
      VALUES (?, ?, '', 'x', 'active', ?, ?)`).run(id, email, at(ago), at(ago));
  }
  // Better Auth duplicate of ann (earlier timestamp) must dedupe into one identity.
  db.raw.prepare(`INSERT INTO user (id, name, email, createdAt, updatedAt)
    VALUES ('ba_ann', 'Ann', 'ann@ext.com', ?, ?)`).run(at(25 * DAY), at(25 * DAY));
  // A disabled obj_users row must not count.
  db.raw.prepare(`INSERT INTO obj_users (id, email, name, password_hash, status, created_at, updated_at)
    VALUES ('u_disabled', 'ghost@ext.com', '', 'x', 'disabled', ?, ?)`).run(at(8 * DAY), at(8 * DAY));

  const memberships = [
    ['ws_owner', 'u_ken', 'owner'],
    ['ws_ext1', 'u_ann', 'owner'],
    ['ws_ext1', 'u_bob', 'member'],
    ['ws_ext2', 'u_cy', 'owner'],
    ['ws_test', 'u_tst', 'owner'],
  ];
  for (const [ws, uid, role] of memberships) {
    db.raw.prepare(`INSERT INTO obj_workspace_members (workspace_id, user_id, role, created_at)
      VALUES (?, ?, ?, ?)`).run(ws, uid, role, at(30 * DAY));
  }

  // Invitations / early access for the onboarding funnel (30d window).
  db.raw.prepare(`INSERT INTO obj_invitations (id, email, workspace_id, token_hash, created_at, expires_at)
    VALUES ('inv_ann', 'ann@ext.com', 'ws_ext1', 'th1', ?, ?)`).run(at(25 * DAY), at(1 * DAY));
  db.raw.prepare(`INSERT INTO obj_invitations (id, email, workspace_id, token_hash, created_at, expires_at)
    VALUES ('inv_cy', 'cy@ext.net', 'ws_ext2', 'th2', ?, ?)`).run(at(3 * DAY), at(1 * DAY));
  db.raw.prepare(`INSERT INTO obj_invitations (id, email, workspace_id, token_hash, created_at, expires_at)
    VALUES ('inv_old', 'old@ext.io', 'ws_ext1', 'th3', ?, ?)`).run(at(45 * DAY), at(1 * DAY));
  db.raw.prepare(`INSERT INTO obj_early_access (id, email, email_hash, status, created_at, updated_at)
    VALUES ('ea_bob', 'bob@ext.org', 'h_bob', 'pending', ?, ?)`).run(at(6 * DAY), at(6 * DAY));
  db.raw.prepare(`INSERT INTO obj_early_access (id, email, email_hash, status, created_at, updated_at)
    VALUES ('ea_test', 'test.person@example.com', 'h_test', 'pending', ?, ?)`).run(at(5 * DAY), at(5 * DAY));
  db.raw.prepare(`INSERT INTO obj_workspace_invitations
      (id, workspace_id, email, token_hash, invited_by, created_at, expires_at)
    VALUES ('wsi_new', 'ws_ext1', 'newperson@ext.io', 'th4', 'u_ann', ?, ?)`).run(at(4 * DAY), at(1 * DAY));

  // Events: human activity, plus excluded synthetic/test/maintenance rows.
  const ev = (id, ws, actor, type, payload, ago) =>
    db.raw.prepare(`INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?)`).run(id, ws, type, actor, JSON.stringify(payload || {}), at(ago));
  ev('e1', 'ws_ext1', 'u_ann', 'artifact.created', {}, 2 * DAY);   // ann: 2 days ago
  ev('e2', 'ws_ext1', 'u_ann', 'inbox.read', {}, 2 * HOUR);        // ann: today
  ev('e3', 'ws_ext1', 'u_bob', 'artifact.created', {}, 1 * HOUR);  // bob: today
  ev('e4', 'ws_owner', 'u_ken', 'artifact.created', {}, 1 * HOUR); // owner: today
  ev('e5', 'ws_test', 'u_tst', 'artifact.created', {}, 1 * HOUR);  // test -> excluded
  ev('e6', 'ws_ext1', 'system', 'artifact.created', {}, 1 * HOUR); // non-human actor -> excluded
  ev('e7', 'ws_ext1', 'u_ann', 'agent.run', {}, 1 * HOUR);         // agent.% type -> excluded
  ev('e8', 'ws_ext1', 'u_ann', 'artifact.created', { maintenance: true }, 1 * HOUR); // maintenance -> excluded

  // Inbox executions.
  const inx = (id, ws, obj, outcome, status, actor, ago) =>
    db.raw.prepare(`INSERT INTO obj_inbox_executions
        (id, workspace_id, object_id, outcome, status, idempotency_key, actor, actor_kind,
         created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'human', ?, ?)`)
      .run(id, ws, obj, outcome, status, 'idem_' + id, actor, at(ago), at(ago));
  inx('x1', 'ws_ext1', 'inb_1', 'read', 'succeeded', 'u_ann', 1 * HOUR);
  inx('x2', 'ws_ext1', 'inb_2', 'execute', 'succeeded', 'u_ann', 1 * HOUR);
  inx('x3', 'ws_ext1', 'inb_3', 'read', 'succeeded', 'u_bob', 30 * HOUR);
  inx('x4', 'ws_ext1', 'inb_4', 'work', 'failed', 'u_bob', 5 * DAY);

  // Objects: artifacts, Work sessions, a file, dispatches.
  const obj = (row) => db.raw.prepare(`INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by)
    VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.ws, row.kind, row.title || 'T', row.status || 'active',
      JSON.stringify(row.data || {}), at(row.ago), at(row.updatedAgo ?? row.ago), row.by);
  obj({ id: 'art_ext', ws: 'ws_ext1', kind: 'orbit.artifact', title: 'Secret artifact title', by: 'u_ann', ago: 3 * HOUR });
  obj({ id: 'art_owner', ws: 'ws_owner', kind: 'orbit.artifact', title: 'Owner artifact', by: 'u_ken', ago: 3 * HOUR });
  obj({ id: 'art_test', ws: 'ws_test', kind: 'orbit.artifact', title: 'Test artifact', by: 'u_tst', ago: 3 * HOUR });
  obj({ id: 'work_bob', ws: 'ws_ext1', kind: 'orbit.work', data: { state: 'completed', completed_at: at(3 * HOUR) }, by: 'u_bob', ago: 4 * HOUR });
  obj({ id: 'work_ann', ws: 'ws_ext1', kind: 'orbit.work', data: { state: 'draft' }, by: 'u_ann', ago: 1 * DAY });
  obj({ id: 'work_owner', ws: 'ws_owner', kind: 'orbit.work', data: { state: 'completed', completed_at: at(2 * HOUR) }, by: 'u_ken', ago: 4 * HOUR });
  obj({ id: 'file_ann', ws: 'ws_ext1', kind: 'orbit.file', title: 'SECRET FILE TITLE', by: 'u_ann', ago: 5 * HOUR });
  obj({ id: 'disp_ext_old', ws: 'ws_ext1', kind: 'orbit.dispatch', status: 'published', data: { published_at: at(20 * DAY) }, by: 'u_ann', ago: 21 * DAY });
  obj({ id: 'disp_ext_new', ws: 'ws_ext1', kind: 'orbit.dispatch', status: 'published', data: { published_at: at(5 * HOUR) }, by: 'u_ann', ago: 6 * HOUR });
  obj({ id: 'disp_owner', ws: 'ws_owner', kind: 'orbit.dispatch', status: 'published', data: { published_at: at(10 * DAY) }, by: 'u_ken', ago: 11 * DAY });

  // Revisions on the artifacts (content must never be exposed).
  const rev = (id, objectId, n, actor, ago, source = 'api') =>
    db.raw.prepare(`INSERT INTO obj_revisions (id, object_id, number, content, content_hash, source, actor, created_at, status)
      VALUES (?, ?, ?, 'SECRET REVISION BODY', ?, ?, ?, ?, 'published')`)
      .run(id, objectId, n, 'hash_' + id, source, actor, at(ago));
  rev('r1', 'art_ext', 1, 'u_ann', 3 * HOUR);
  rev('r2', 'art_ext', 2, 'u_ann', 2 * HOUR);
  rev('r3', 'art_owner', 1, 'u_ken', 3 * HOUR);
  rev('r4', 'art_test', 1, 'u_tst', 3 * HOUR);

  // Agent actions.
  const act = (id, ws, action, status, ago) =>
    db.raw.prepare(`INSERT INTO obj_agent_actions (id, workspace_id, agent, action, status, created_at, completed_at)
      VALUES (?, ?, 'runner', ?, ?, ?, ?)`).run(id, ws, action, status, at(ago), at(ago));
  act('aa1', 'ws_ext1', 'work.execute', 'failed', 1 * DAY);
  act('aa2', 'ws_ext1', 'work.execute', 'done', 2 * DAY);
  act('aa3', 'ws_owner', 'inbox.execute', 'failed', 1 * DAY);

  // Agent credentials: one used + one never-used runner key in ws_ext1, one used in ws_owner.
  const tok = (id, ws, kind, lastUsedAgo, createdAgo) =>
    db.raw.prepare(`INSERT INTO obj_api_tokens
        (id, workspace_id, name, token_hash, scopes, created_at, revoked_at, kind, last_used_at)
      VALUES (?, ?, 'runner', ?, 'agent:run', ?, NULL, ?, ?)`)
      .run(id, ws, 'hash_' + id, at(createdAgo), kind, lastUsedAgo == null ? null : at(lastUsedAgo));
  tok('tok_ext_used', 'ws_ext1', 'runner', 1 * HOUR, 30 * DAY);
  tok('tok_ext_never', 'ws_ext1', 'runner', null, 2 * DAY);
  tok('tok_owner_used', 'ws_owner', 'runner', 1 * HOUR, 30 * DAY);

  const env = {
    ORBIT_OBJECTS_DB: db,
    ORBIT_ADMIN_OWNER_EMAILS: 'ken@lumenthreadlabs.com',
  };
  return { db, env };
}

function makeCall(db, env) {
  return async function call(path, opts = {}) {
    const { method = 'GET', headers = {}, principal = null, authed = Boolean(principal) } = opts;
    const url = new URL('http://orbit.test/api/v1' + path);
    const req = new Request(url, { method, headers });
    const res = await handleObjectsApi(req, env, url, { authed, principal: principal || undefined });
    const type = res.headers.get('content-type') || '';
    const body = type.includes('application/json') ? await res.json().catch(() => null) : null;
    return { status: res.status, json: body, headers: res.headers };
  };
}

// ---------------------------------------------------------------------------
// Classification unit tests
// ---------------------------------------------------------------------------

test('email and identifier classification follows the documented rules', () => {
  assert.equal(isTestEmail('test.user@example.com'), true);
  assert.equal(isTestEmail('probe@example.test'), true);
  assert.equal(isTestEmail('cy@ext.net'), false);
  assert.equal(isTestEmail('ann+test@ext.com'), true);
  assert.equal(isTestEmail('dummy@ext.com'), true);
  assert.equal(isTestEmail('cleanroom-2@ext.com'), true);
  assert.equal(isTestEmail('qa@ext.com'), true);
  assert.equal(isTestEmail('kent@ext.com'), false, 'substring inside a word is not the token');
  assert.equal(isTestEmail('ken+onb-smoke-0baa1a33@lumenthreadlabs.com'), true, 'owner plus-alias is a test identity');
  assert.equal(isTestEmail('ken+acta1331@lumenthreadlabs.com'), true);
  assert.equal(isTestEmail('ken@lumenthreadlabs.com'), false, 'the owner mailbox itself is not a plus-alias');
  assert.equal(isTestEmail('other@lumenthreadlabs.com'), false, 'domain alone is never a test signal');
  assert.equal(isTestEmail('ken+real@otherdomain.com'), false, 'alias rule is scoped to the owner domain');
  assert.equal(isTestIdentifier('test-ws'), true);
  assert.equal(isTestIdentifier('ws_ext1'), false);
  assert.deepEqual(parseCsv(' A@x.com, b@y.com ,'), ['a@x.com', 'b@y.com']);
});

test('explicit external and cleanroom rows are authoritative; test-only-member workspaces are synthetic', async () => {
  const { db } = await seedFixture(Date.now());
  const now = iso(Date.now());
  db.raw.prepare(`INSERT INTO obj_account_classes (subject_type, subject_key, class, reason, updated_by, updated_at) VALUES
    ('email', 'cy@ext.net', 'external', 'manual', 't', ?),
    ('email', 'test.user@example.com', 'cleanroom', 'manual', 't', ?),
    ('workspace', 'ws_ext1', 'external', 'manual', 't', ?)`).run(now, now, now);
  const ctx = await loadClassification(db, {});
  // Explicit external overrides the local-part heuristic; explicit cleanroom is a test class.
  assert.equal(emailClass(ctx, 'cy@ext.net'), 'external');
  assert.equal(emailClass(ctx, 'test.user@example.com'), 'test');
  // Explicit external workspace stays external even with no owner member.
  assert.equal(workspaceClass(ctx, { id: 'ws_ext1', slug: 'extone' }, []), 'external');
  // A workspace whose members are all test-class identities is synthetic, not external.
  assert.equal(workspaceClass(ctx, { id: 'ws_synth2', slug: 'personal-1' }, [
    { user_id: 'u_x', email: 'ken+onb-deadbeef@lumenthreadlabs.com' },
  ]), 'synthetic');
  // A mixed workspace (owner + test member) is not classified synthetic by inference.
  assert.equal(workspaceClass(ctx, { id: 'ws_mixed', slug: 'team' }, [
    { user_id: 'u_a', email: 'ann@ext.com' },
    { user_id: 'u_t', email: 'ken+act1234@lumenthreadlabs.com' },
  ]), 'external');
});

test('explicit obj_account_classes rows override heuristics; owner env wins over external', async () => {
  const { db } = await seedFixture(Date.now());
  const ctx = await loadClassification(db, {
    ORBIT_ADMIN_OWNER_EMAILS: 'boss@ext.com',
    ORBIT_ADMIN_OWNER_WORKSPACES: 'ws_ext2',
  });
  assert.equal(emailClass(ctx, 'boss@ext.com'), 'owner');
  assert.equal(emailClass(ctx, 'ann@ext.com'), 'external');
  assert.equal(emailClass(ctx, 'test.user@example.com'), 'test');
  assert.equal(emailClass(ctx, 'weird@example.org'), 'test');

  // Explicit workspace owner overrides the single-owner-member heuristic.
  assert.equal(workspaceClass(ctx, { id: 'ws_ext2', slug: 'exttwo' }, []), 'owner');
  assert.equal(workspaceClass(ctx, { id: 'ws_ext1', slug: 'extone' }, [{ user_id: 'u_ann' }]), 'external');
  assert.equal(workspaceClass(ctx, { id: 'ws_owner', slug: 'ken' }, [{ user_id: 'u_ken', email: 'ken@lumenthreadlabs.com' }]), 'external', 'explicit owner email is absent from this ctx');
  assert.equal(workspaceClass(ctx, { id: 'ws_synth', slug: 'x', settings_json: '{"synthetic":true}' }, []), 'synthetic');

  db.raw.prepare(`INSERT INTO obj_account_classes (subject_type, subject_key, class, reason, updated_by, updated_at)
    VALUES ('email', 'cy@ext.net', 'test', 'manual', 't', ?)`).run(iso(Date.now()));
  db.raw.prepare(`INSERT INTO obj_account_classes (subject_type, subject_key, class, reason, updated_by, updated_at)
    VALUES ('workspace', 'ws_ext1', 'owner', 'manual', 't', ?)`).run(iso(Date.now()));
  const ctx2 = await loadClassification(db, { ORBIT_ADMIN_OWNER_EMAILS: 'ken@lumenthreadlabs.com' });
  assert.equal(emailClass(ctx2, 'cy@ext.net'), 'test');
  assert.equal(workspaceClass(ctx2, { id: 'ws_ext1', slug: 'extone' }, []), 'owner');
  assert.equal(workspaceClass(ctx2, { id: 'ws_owner', slug: 'ken' }, [{ user_id: 'u_ken', email: 'ken@lumenthreadlabs.com' }]), 'owner');
});

// ---------------------------------------------------------------------------
// KPI endpoint
// ---------------------------------------------------------------------------

test('GET /admin/kpis returns the documented shape with hand-checked counts and owner/external separation', async () => {
  const nowMs = Date.now();
  const { db, env } = await seedFixture(nowMs);
  const { token } = await createAdminKey(db, { label: 'Hermes metrics (test)' });
  const call = makeCall(db, env);

  const res = await call('/admin/kpis', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-type') || '', /application\/json/);

  const body = res.json;
  assert.equal(body.schema_version, 1);
  assert.ok(body.generated_at);
  assert.equal(body.as_of, body.generated_at);
  assert.equal(body.scope, 'external');
  assert.deepEqual(body.windows, { day: '24h', week: '7d', month: '30d', engaged: '28d' });

  // Population: 3 external (ann, bob, cy), 1 owner (ken), 1 test; disabled user ignored.
  assert.deepEqual(body.population.registered_users, { external: 3, owner: 1, test_excluded: 1 });
  assert.deepEqual(body.population.workspaces, { external: 2, owner: 1, test_excluded: 1 });
  assert.deepEqual(body.excluded, {
    test_users: 1, test_workspaces: 1, owner_users: 1, owner_workspaces: 1,
    synthetic_events_excluded_in_window: 4,
  });

  const m = body.metrics;
  const expectedMetrics = [
    'new_users_7d', 'new_users_30d', 'dau', 'wau', 'mau', 'engaged_users_28d',
    'agent_connected_users', 'first_action_users', 'returning_users_30d',
    'dispatches_delivered_30d', 'inbox_items_acted_30d', 'inbox_items_read_30d',
    'artifacts_created_30d', 'artifact_revisions_30d',
    'work_sessions_started_30d', 'work_sessions_completed_30d', 'failed_agent_actions_30d',
    // Additive product / beta metrics (R6, docs/product-metrics.md).
    'users_with_connected_agent', 'users_with_genuine_agent_deliverable', 'activated_users',
    'signup_to_activation_conversion', 'active_3_days_7d', 'returned_7d', 'new_activations_7d',
    'engaged_beta_users_7d', 'invitations_outstanding', 'invitations_accepted',
    'invitations_expired', 'early_access_invited_without_live_invitation',
    'dispatches_read_7d',
  ];
  assert.deepEqual(Object.keys(m).sort(), expectedMetrics.slice().sort());
  for (const key of expectedMetrics) {
    const metric = m[key];
    assert.equal(typeof metric.external, 'number', `${key}.external is a number`);
    assert.equal(typeof metric.owner, 'number', `${key}.owner is a number`);
    assert.equal(typeof metric.unit, 'string');
    assert.ok(['ok', 'partial_history', 'insufficient_history'].includes(metric.status));
  }

  // New users: ann 20d, bob 5d, cy 2d (deduped with Better Auth 25d row; earliest wins → still 30d).
  assert.equal(m.new_users_7d.external, 2);
  assert.equal(m.new_users_7d.owner, 0);
  assert.equal(m.new_users_30d.external, 3);

  // Activity: ann (2d ago + today), bob (today + 30h + 5d ago); cy never active.
  assert.equal(m.dau.external, 2);
  assert.equal(m.dau.owner, 1);
  assert.equal(m.wau.external, 2);
  assert.equal(m.mau.external, 2);
  assert.equal(m.mau.owner, 1);

  // Returning: both active external users have >=2 UTC days; owner has 1 day.
  assert.equal(m.returning_users_30d.external, 2);
  assert.equal(m.returning_users_30d.owner, 0);
  assert.deepEqual(m.returning_users_30d.denominator, { name: 'active_users_30d', value: 2 });

  // Engaged 28d: ann + bob (>=2 days AND meaningful action); owner ken has 1 day.
  assert.equal(m.engaged_users_28d.external, 2);
  assert.equal(m.engaged_users_28d.owner, 0);
  assert.deepEqual(m.engaged_users_28d.denominator, { name: 'mau', value: 2 });

  // Meaningful first action: ann (artifact/file/inbox-execute) + bob (work session); ken (artifact/work).
  assert.equal(m.first_action_users.external, 2);
  assert.equal(m.first_action_users.owner, 1);
  assert.deepEqual(m.first_action_users.denominator, { name: 'registered_users', value: 3 });

  // Agent connection: ws_ext1 has used runner key -> ann + bob; ws_owner -> ken.
  assert.equal(m.agent_connected_users.external, 2);
  assert.equal(m.agent_connected_users.owner, 1);
  assert.equal(m.agent_connected_users.workspaces_with_agent, 1);
  assert.equal(m.agent_connected_users.owner_workspaces_with_agent, 1);
  assert.deepEqual(m.agent_connected_users.denominator, { name: 'registered_users', value: 3 });

  // Feature counts 30d.
  assert.equal(m.dispatches_delivered_30d.external, 2);
  assert.equal(m.dispatches_delivered_30d.owner, 1);
  assert.equal(m.inbox_items_acted_30d.external, 1);
  assert.equal(m.inbox_items_acted_30d.owner, 0);
  assert.equal(m.inbox_items_read_30d.external, 2);
  assert.equal(m.artifacts_created_30d.external, 1);
  assert.equal(m.artifacts_created_30d.owner, 1);
  assert.equal(m.artifact_revisions_30d.external, 2);
  assert.equal(m.artifact_revisions_30d.owner, 1);
  assert.equal(m.work_sessions_started_30d.external, 2);
  assert.equal(m.work_sessions_completed_30d.external, 1);
  assert.equal(m.work_sessions_started_30d.owner, 1);
  assert.equal(m.work_sessions_completed_30d.owner, 1);
  assert.equal(m.failed_agent_actions_30d.external, 1);
  assert.equal(m.failed_agent_actions_30d.owner, 1);

  // Test workspace objects/events never leak into either branch.
  assert.equal(m.artifacts_created_30d.external + m.artifacts_created_30d.owner, 2);
  assert.equal(m.artifact_revisions_30d.external + m.artifact_revisions_30d.owner, 3);

  // Data completeness: sources populated; a window starting before a source's
  // earliest row is partial_history with complete_since.
  const sources = body.data_completeness.sources;
  assert.ok(sources.events_since);
  assert.ok(sources.inbox_executions_since);
  assert.ok(sources.users_since);
  assert.equal(m.new_users_7d.status, 'ok');
  assert.equal(m.dau.status, 'ok');
  assert.equal(m.dispatches_delivered_30d.status, 'partial_history');
  assert.ok(m.dispatches_delivered_30d.complete_since);
  assert.equal(m.inbox_items_read_30d.status, 'partial_history');
  assert.equal(m.failed_agent_actions_30d.status, 'partial_history');
});

test('KPI response never leaks emails, workspace ids or content', async () => {
  const { db, env } = await seedFixture(Date.now());
  const { token } = await createAdminKey(db, { label: 'Hermes metrics (test)' });
  const call = makeCall(db, env);

  for (const path of ['/admin/kpis', '/admin/insights']) {
    const res = await call(path, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200, path);
    const text = JSON.stringify(res.json);
    for (const forbidden of [
      '@ext.com', 'ken@lumenthreadlabs.com', 'test.user@example.com', 'ws_ext1', 'ws_owner', 'ws_test',
      'SECRET REVISION BODY', 'SECRET FILE TITLE', 'Secret artifact title', 'u_ann', 'u_bob',
    ]) {
      assert.ok(!text.includes(forbidden), `${path} must not contain ${forbidden}`);
    }
  }
});

test('a source with no history reports insufficient_history and a null value', async () => {
  const db = makeDb();
  await ensureWorkspace(db, { id: 'ws_test', slug: 'test', name: 'Test' });
  const env = { ORBIT_OBJECTS_DB: db };
  const now = iso(Date.now());
  const kpis = await buildKpis(db, env, { now });
  assert.equal(kpis.population.registered_users.external, 0);
  assert.equal(kpis.metrics.dau.external, null);
  assert.equal(kpis.metrics.dau.owner, null);
  assert.equal(kpis.metrics.dau.status, 'insufficient_history');
  assert.equal(kpis.metrics.new_users_7d.external, null);
  assert.equal(kpis.metrics.new_users_7d.status, 'insufficient_history');
  assert.equal(kpis.metrics.dispatches_delivered_30d.status, 'insufficient_history');
  assert.equal(kpis.data_completeness.sources.users_since, null);

  const insights = await buildInsights(db, env, { now });
  assert.equal(insights.sample.external_users, 0);
  assert.equal(insights.observations.length, 7);
  for (const obs of insights.observations) {
    assert.ok('denominator' in obs && 'denominator_name' in obs, `${obs.id} has a denominator`);
    assert.equal(obs.caveat, 'small_sample');
    for (const v of Object.values(obs.rates || {})) assert.equal(v, null, `${obs.id} rates are null at denom 0`);
  }
});

// ---------------------------------------------------------------------------
// Insights endpoint
// ---------------------------------------------------------------------------

test('GET /admin/insights answers the seven questions with counts and denominators', async () => {
  const nowMs = Date.now();
  const { db, env } = await seedFixture(nowMs);
  const { token } = await createAdminKey(db, { label: 'Hermes metrics (test)' });
  const call = makeCall(db, env);

  const res = await call('/admin/insights', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = res.json;
  assert.equal(body.schema_version, 1);
  assert.deepEqual(body.sample, { external_users: 3, external_workspaces: 2, window: '30d' });
  assert.deepEqual(body.observations.map((o) => o.id), [
    'onboarding.dropoff', 'agent.connection', 'retention.returning', 'features.usage',
    'dispatches.not_acted', 'artifacts.work.initiation', 'workflows.failures',
  ]);

  const byId = Object.fromEntries(body.observations.map((o) => [o.id, o]));

  // Onboarding: invited external (30d) = ann, bob, cy, newperson (4); old + test invite excluded.
  const onboard = byId['onboarding.dropoff'];
  assert.equal(onboard.denominator, 4);
  assert.equal(onboard.denominator_name, 'invited_external (30d)');
  assert.deepEqual(onboard.counts, {
    invited: 4, registered: 3, workspace_member: 3,
    agent_connected: 2, first_meaningful_action: 2, returning: 2,
  });
  assert.deepEqual(onboard.rates, {
    registered: 0.75, agent_connected: 0.5, first_meaningful_action: 0.5, returning: 0.5,
  });
  assert.equal(onboard.caveat, 'small_sample');

  // Agent connection: 3 registered external; ws_ext1 has one used + one never-used runner key.
  const agent = byId['agent.connection'];
  assert.equal(agent.denominator, 3);
  assert.deepEqual(agent.counts, {
    connected_workspace: 2, connected_and_used: 2, runner_keys_used: 1, runner_keys_never_used: 1,
  });
  assert.equal(agent.rates.connected, 0.67);
  assert.equal(agent.rates.used, 0.67);
  assert.equal(agent.caveat, 'small_sample');

  // Returning: active external 30d = ann, bob; both have >=2 days; none active in prior 30d.
  const retention = byId['retention.returning'];
  assert.equal(retention.denominator, 2);
  assert.deepEqual(retention.counts, { active: 2, two_or_more_active_days: 2, active_in_prior_30d: 0 });
  assert.equal(retention.rates.returning, 1);

  // Features: files=ann, inbox=ann+bob, artifact=ann, work=ann+bob, dispatch=ann.
  const features = byId['features.usage'];
  assert.equal(features.denominator, 3);
  assert.deepEqual(features.counts, {
    files_users: 1, inbox_users: 2, artifact_users: 1, work_users: 2, dispatch_users: 1,
  });
  assert.equal(features.rates.files_users, 0.33);

  // Dispatches: 2 delivered in ws_ext1; the 5h-old one has follow-up, the 20d-old one does not.
  const disp = byId['dispatches.not_acted'];
  assert.equal(disp.denominator, 2);
  assert.equal(disp.denominator_name, 'external dispatches delivered (30d)');
  assert.deepEqual(disp.counts, {
    dispatches_delivered: 2, workspaces_with_followup_action_7d: 1,
    dispatches_with_followup_action_7d: 1, dispatches_without_followup_action_7d: 1,
  });
  assert.equal(disp.rates.followup_action, 0.5);
  assert.match(disp.method, /workspace-level heuristic/);

  // Artifact / Work initiation: ann created artifact, ann+bob started Work.
  const aw = byId['artifacts.work.initiation'];
  assert.equal(aw.denominator, 3);
  assert.deepEqual(aw.counts, {
    created_artifact: 1, started_work: 2, either: 2, created_artifact_30d: 1, started_work_30d: 2,
  });
  assert.equal(aw.rates.either, 0.67);

  // Workflow failures: 2 external agent actions (1 failed); inbox outcomes by group.
  const wf = byId['workflows.failures'];
  assert.equal(wf.denominator, 2);
  assert.deepEqual(wf.counts, { actions_total: 2, actions_failed: 1 });
  assert.deepEqual(wf.by_action, [{ action: 'work.execute', total: 2, failed: 1 }]);
  assert.deepEqual(wf.by_inbox_execution, [
    { outcome: 'execute', total: 1, failed: 0 },
    { outcome: 'read', total: 2, failed: 0 },
    { outcome: 'work', total: 1, failed: 1 },
  ]);
  assert.equal(wf.caveat, 'small_sample');

  // Sample-size caveat appears exactly when denominator < 10.
  for (const obs of body.observations) {
    if (obs.denominator < 10) assert.equal(obs.caveat, 'small_sample', obs.id);
    else assert.equal(obs.caveat, undefined, obs.id);
  }
});

// ---------------------------------------------------------------------------
// Admin API boundary for the new routes
// ---------------------------------------------------------------------------

test('admin analytics requires an admin key: ordinary workspace keys and sessions are refused', async () => {
  const { db, env } = await seedFixture(Date.now());
  const { token: adminToken } = await createAdminKey(db, { label: 'Hermes metrics (test)' });
  const call = makeCall(db, env);

  const wsToken = 'orb_live_' + 'w'.repeat(43);
  db.raw.prepare(`INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
    VALUES ('key_ws', 'ws_ext1', 'Runner', ?, 'agent:run,objects:read,files:read', ?)`)
    .run(await sha256Hex(wsToken), iso(Date.now()));

  for (const path of ['/admin/kpis', '/admin/insights']) {
    const ordinary = await call(path, { headers: { Authorization: `Bearer ${wsToken}` } });
    assert.equal(ordinary.status, 403, `${path} blocks ordinary workspace key`);
    assert.equal(ordinary.json.error, 'admin_required');

    const human = await call(path, { principal: { kind: 'user', id: 'u_ann', workspaceId: 'ws_ext1', scopes: ['*'] } });
    assert.equal(human.status, 403);
    assert.equal(human.json.error, 'admin_required');

    const anon = await call(path, { authed: false });
    assert.equal(anon.status, 401);

    const post = await call(path, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(post.status, 405);
    assert.equal(post.json.error, 'method_not_allowed');

    const ok = await call(path, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.schema_version, 1);
  }

  // Every authenticated call is audited with the route template.
  const audit = db.raw.prepare("SELECT route, status, key_id FROM obj_admin_audit WHERE action = 'api.call' ORDER BY created_at, id").all();
  const routes = new Set(audit.filter((r) => r.status === 200).map((r) => r.route));
  assert.deepEqual([...routes].sort(), ['/admin/insights', '/admin/kpis']);
  assert.ok(audit.filter((r) => r.status === 403).every((r) => r.key_id === null));
});

test('explicit test and owner classifications flow through the KPI endpoint', async () => {
  const nowMs = Date.now();
  const { db, env } = await seedFixture(nowMs);
  const { token } = await createAdminKey(db, { label: 'Hermes metrics (test)' });
  const call = makeCall(db, env);
  const now = iso(nowMs);

  // Mark cy as test and ann as owner explicitly.
  db.raw.prepare(`INSERT INTO obj_account_classes (subject_type, subject_key, class, updated_at)
    VALUES ('email', 'cy@ext.net', 'test', ?), ('email', 'ann@ext.com', 'owner', ?)`).run(now, now);

  const res = await call('/admin/kpis', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.json.population.registered_users.test_excluded, 2, 'tst + cy');
  assert.equal(res.json.population.registered_users.owner, 2, 'ken + ann');
  assert.equal(res.json.population.registered_users.external, 1, 'bob only');
  assert.equal(res.json.metrics.dau.external, 1, 'bob only in external DAU');
  // ann is now owner-classified but her events sit in the external workspace ws_ext1:
  // the user/workspace classes must match, so they count in neither branch.
  assert.equal(res.json.metrics.dau.owner, 1, 'ken only in owner DAU');
});
