// Product / beta metrics (Requirement 6): exact definitions, human-vs-agent
// attribution, owner/test/clean-room/synthetic/agent-only exclusions and PII-free
// responses. Expected counts are hand-derived in the comments so a regression in
// the SQL or the classification rules changes a concrete number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { ensureWorkspace } from '../../worker/objects/service.ts';
import { createAdminKey } from '../../worker/objects/admin-keys.ts';
import { buildKpis } from '../../worker/objects/admin-metrics.ts';
import { isAgentAuthor } from '../../worker/objects/admin-product-metrics.ts';

const DAY = 86_400_000;
const NOW = '2026-12-30T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const iso = (ms) => new Date(ms).toISOString();
/** UTC timestamp at a fixed hour, N days before NOW (NOW is 30 Dec 2026 12:00 UTC). */
const at = (daysAgo, hour = 10, minute = 0) => iso(Date.UTC(2026, 11, 30 - daysAgo, hour, minute));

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
    CREATE TABLE IF NOT EXISTS obj_workflow_installations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workflow_definition_id TEXT NOT NULL,
      runner_id TEXT NOT NULL, install_key TEXT NOT NULL DEFAULT 'default',
      skill_version TEXT, skill_content_hash TEXT,
      desired_json TEXT NOT NULL DEFAULT '{}', observed_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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

async function seedProductFixture() {
  const db = makeDb();
  createHostedTables(db);

  // Workspaces: ws_a..ws_g external, ws_owner owner, ws_test + ws_cr test (synthetic by inference).
  for (const [id, slug] of [
    ['ws_a', 'alpha'], ['ws_b', 'bravo'], ['ws_c', 'charlie'], ['ws_d', 'delta'],
    ['ws_f', 'foxtrot'], ['ws_g', 'golf'], ['ws_owner', 'ken'], ['ws_test', 'test-ws'], ['ws_cr', 'guest-space'],
  ]) {
    await ensureWorkspace(db, { id, slug, name: id });
  }

  // Identities: 7 external, 1 owner, 3 test (tina, owner alias, explicit cleanroom).
  const users = [
    ['u_alice', 'alice@ext.com', 20],
    ['u_bruno', 'bruno@ext.com', 18],
    ['u_cara', 'cara@ext.com', 16],
    ['u_dave', 'dave@ext.com', 14],
    ['u_erin', 'erin@ext.com', 12],
    ['u_frank', 'frank@ext.com', 10],
    ['u_gina', 'gina@ext.com', 9],
    ['u_ken', 'ken@lumenthreadlabs.com', 40],
    ['u_tina', 'test.user@example.com', 15],
    ['u_alias', 'ken+onb-prodmetrics@lumenthreadlabs.com', 15],
    ['u_clean', 'guest.person@ext.com', 15],
  ];
  for (const [id, email, ago] of users) {
    db.raw.prepare(`INSERT INTO obj_users (id, email, name, password_hash, status, created_at, updated_at)
      VALUES (?, ?, '', 'x', 'active', ?, ?)`).run(id, email, at(ago), at(ago));
  }
  // Explicit cleanroom class makes the cleanroom account excluded despite an external-looking email.
  db.raw.prepare(`INSERT INTO obj_account_classes (subject_type, subject_key, class, reason, updated_by, updated_at)
    VALUES ('email', 'guest.person@ext.com', 'cleanroom', 'test', 't', ?)`).run(NOW);
  // Better Auth duplicate of alice must dedupe into one external identity.
  db.raw.prepare(`INSERT INTO user (id, name, email, createdAt, updatedAt)
    VALUES ('ba_alice', 'Alice', 'alice@ext.com', ?, ?)`).run(at(25), at(25));

  const members = [
    ['ws_a', 'u_alice'], ['ws_b', 'u_bruno'], ['ws_b', 'u_cara'], ['ws_c', 'u_dave'],
    ['ws_d', 'u_erin'], ['ws_f', 'u_frank'], ['ws_g', 'u_gina'],
    ['ws_owner', 'u_ken'], ['ws_test', 'u_tina'], ['ws_cr', 'u_clean'], ['ws_cr', 'u_alias'],
  ];
  for (const [ws, uid] of members) {
    db.raw.prepare(`INSERT INTO obj_workspace_members (workspace_id, user_id, role, created_at)
      VALUES (?, ?, 'owner', ?)`).run(ws, uid, at(30));
  }

  // Invitations: external live/unused = outstanding; expired unused = expired;
  // used/accepted = accepted. Owner/test aliases are never counted.
  const inv = (id, email, createdAgo, expiresAt, usedAt = null) =>
    db.raw.prepare(`INSERT INTO obj_invitations (id, email, workspace_id, token_hash, created_at, expires_at, used_at)
      VALUES (?, ?, 'ws_a', ?, ?, ?, ?)`).run(id, email, 'hash_' + id, at(createdAgo, 1), expiresAt, usedAt);
  inv('inv_live_1', 'new@ext.io', 2, at(-5, 1));
  inv('inv_live_2', 'new@ext.io', 1, at(-6, 1));            // duplicate email -> still 1 outstanding
  inv('inv_expired', 'old@ext.io', 20, at(5, 1));           // expired unused
  inv('inv_used', 'alice@ext.com', 15, at(-10, 1), at(8, 1)); // accepted
  inv('inv_owner', 'ken@lumenthreadlabs.com', 1, at(-5, 1));  // owner -> excluded
  inv('inv_alias', 'ken+onb-live@lumenthreadlabs.com', 1, at(-5, 1)); // test alias -> excluded
  inv('inv_test', 'test.user@example.com', 1, at(-5, 1));     // test email -> excluded
  const wsInv = (id, email, expiresAt, acceptedAt = null) =>
    db.raw.prepare(`INSERT INTO obj_workspace_invitations
        (id, workspace_id, email, token_hash, invited_by, created_at, expires_at, accepted_at)
      VALUES (?, 'ws_a', ?, ?, 'u_alice', ?, ?, ?)`).run(id, email, 'hash_' + id, at(3, 1), expiresAt, acceptedAt);
  wsInv('wsi_live', 'wsnew@ext.io', at(-5, 1));
  wsInv('wsi_acc', 'wsacc@ext.io', at(-5, 1), at(1, 1));
  wsInv('wsi_exp', 'wsexp@ext.io', at(4, 1));
  const ea = (id, email, status, acceptedAt = null) =>
    db.raw.prepare(`INSERT INTO obj_early_access (id, email, email_hash, status, created_at, updated_at, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, email, 'h_' + id, status, at(10, 1), at(10, 1), acceptedAt);
  ea('ea_acc', 'eaacc@ext.io', 'accepted', at(4, 1));
  ea('ea_stale', 'eastale@ext.io', 'invited');     // old 'invited' with no live invitation
  ea('ea_owner', 'ken@lumenthreadlabs.com', 'invited');

  // Events: qualifying human activity on distinct UTC days. Owner has backfill
  // 40d ago so every source's earliest row precedes the 30d window.
  const ev = (id, ws, actor, type, daysAgo, hour, payload = {}) =>
    db.raw.prepare(`INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?)`).run(id, ws, type, actor, JSON.stringify(payload), at(daysAgo, hour));
  ev('ev_owner_backfill', 'ws_owner', 'u_ken', 'artifact.created', 40, 10);
  for (const hour of [8, 9, 10]) ev('ev_ken_' + hour, 'ws_owner', 'u_ken', 'artifact.created', 0, hour);
  ev('ev_ken_d1', 'ws_owner', 'u_ken', 'artifact.created', 1, 10);
  ev('ev_ken_d2', 'ws_owner', 'u_ken', 'artifact.created', 2, 10);
  // alice: d0, d1, d2 (3 days in 7d) + d10 (returned). maintenance row is excluded.
  ev('ev_a0', 'ws_a', 'u_alice', 'artifact.created', 0, 10);
  ev('ev_a1', 'ws_a', 'u_alice', 'artifact.created', 1, 10);
  ev('ev_a2', 'ws_a', 'u_alice', 'artifact.created', 2, 10);
  ev('ev_a10', 'ws_a', 'u_alice', 'artifact.created', 10, 10);
  ev('ev_a_maint', 'ws_a', 'u_alice', 'artifact.created', 5, 10, { maintenance: true });
  ev('ev_agent_bg', 'ws_a', 'key_agent_bg', 'agent.write', 0, 10);
  // bruno: d1, d2 only (2 days -> not active 3 days) + d9 (returned).
  ev('ev_b_d1', 'ws_b', 'u_bruno', 'artifact.created', 1, 6);
  ev('ev_b_d2', 'ws_b', 'u_bruno', 'artifact.created', 2, 10);
  ev('ev_b_d9', 'ws_b', 'u_bruno', 'artifact.created', 9, 10);
  // cara: d0, d1, d2.
  ev('ev_c0', 'ws_b', 'u_cara', 'artifact.created', 0, 9);
  ev('ev_c1', 'ws_b', 'u_cara', 'artifact.created', 1, 9);
  ev('ev_c2', 'ws_b', 'u_cara', 'artifact.created', 2, 9);
  // dave: d0, d1, d2 + d9 (returned).
  ev('ev_d0', 'ws_c', 'u_dave', 'artifact.created', 0, 8);
  ev('ev_d1', 'ws_c', 'u_dave', 'artifact.created', 1, 8);
  ev('ev_d2', 'ws_c', 'u_dave', 'artifact.created', 2, 8);
  ev('ev_d9', 'ws_c', 'u_dave', 'artifact.created', 9, 8);
  // erin: d0, d1, d2 (no activity before 7d).
  ev('ev_e0', 'ws_d', 'u_erin', 'artifact.created', 0, 7);
  ev('ev_e1', 'ws_d', 'u_erin', 'artifact.created', 1, 7);
  ev('ev_e2', 'ws_d', 'u_erin', 'artifact.created', 2, 7);
  // gina: d10 only (active 8-30d bucket). frank: none.
  ev('ev_g10', 'ws_g', 'u_gina', 'artifact.created', 10, 7);
  // Test identities have "real activity" that must be excluded.
  for (const [id, uid, ws] of [['tina', 'u_tina', 'ws_test'], ['clean', 'u_clean', 'ws_cr'], ['alias', 'u_alias', 'ws_cr']]) {
    for (const d of [0, 1, 2]) ev(`ev_test_${id}_${d}`, ws, uid, 'artifact.created', d, 9);
  }
  // Owner acting inside an external workspace counts in neither branch.
  ev('ev_owner_in_ext', 'ws_a', 'u_ken', 'artifact.created', 0, 11);

  // Inbox executions.
  const inx = (id, ws, obj, outcome, status, actor, actorKind, daysAgo, hour, minute = 0) =>
    db.raw.prepare(`INSERT INTO obj_inbox_executions
        (id, workspace_id, object_id, outcome, status, idempotency_key, actor, actor_kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ws, obj, outcome, status, 'idem_' + id, actor, actorKind, at(daysAgo, hour, minute), at(daysAgo, hour, minute));
  inx('x_owner_backfill', 'ws_owner', 'inb_owner_old', 'read', 'succeeded', 'u_ken', 'human', 40, 10);
  inx('x_a_exec', 'ws_a', 'inb_a_1', 'execute', 'succeeded', 'u_alice', 'human', 0, 10);
  inx('x_a_read', 'ws_a', 'inb_a_2', 'read', 'succeeded', 'u_alice', 'human', 0, 10);
  inx('x_b_exec', 'ws_b', 'inb_b_1', 'execute', 'succeeded', 'u_cara', 'human', 1, 9);
  inx('x_b_read', 'ws_b', 'inb_b_2', 'read', 'succeeded', 'u_bruno', 'human', 1, 6);
  inx('x_b_prior_read', 'ws_b', 'inb_b_old', 'read', 'succeeded', 'u_bruno', 'human', 12, 6);
  inx('x_c_failed', 'ws_c', 'inb_c_1', 'work', 'failed', 'u_dave', 'human', 1, 9);
  inx('x_d_agent', 'ws_d', 'inb_d_1', 'work', 'succeeded', 'key_agent_d', 'agent', 2, 10);
  inx('x_test', 'ws_test', 'inb_t_1', 'execute', 'succeeded', 'u_tina', 'human', 0, 9);
  inx('x_test_alias', 'ws_cr', 'inb_al_1', 'execute', 'succeeded', 'u_alias', 'human', 0, 9);

  // Objects.
  const obj = (row) => db.raw.prepare(`INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by)
    VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.ws, row.kind, row.title || 'T', row.status || 'active',
      JSON.stringify(row.data || {}), row.createdAt || at(row.daysAgo || 0, row.hour ?? 10),
      row.updatedAt || at(row.daysAgo || 0, row.hour ?? 10), row.by);

  // Owner backfill 40d ago (makes objects/revisions sources older than 30d).
  obj({ id: 'art_owner_old', ws: 'ws_owner', kind: 'orbit.artifact', by: 'u_ken', daysAgo: 40 });
  obj({ id: 'work_owner_old', ws: 'ws_owner', kind: 'orbit.work', by: 'u_ken', daysAgo: 40,
    data: { state: 'completed', completed_at: at(40, 10) } });
  // Owner agent deliverable (agent principal -> owner workspace) for the owner branch.
  obj({ id: 'inb_owner_agent', ws: 'ws_owner', kind: 'orbit.inbox', by: 'key_owner_agent', daysAgo: 1 });

  // Agent-authored deliverables in external workspaces.
  obj({ id: 'inb_a_agent', ws: 'ws_a', kind: 'orbit.inbox', by: 'tok_agent_a', daysAgo: 4 }); // alice deliverable
  obj({ id: 'disp_b_agent', ws: 'ws_b', kind: 'orbit.dispatch', status: 'published', by: 'tok_agent_b',
    daysAgo: 2, data: { published_at: at(2, 10) } }); // bruno + cara deliverable
  obj({ id: 'art_a_agent', ws: 'ws_a', kind: 'orbit.artifact', by: 'tok_agent_a', daysAgo: 1 });
  obj({ id: 'art_b_agent', ws: 'ws_b', kind: 'orbit.artifact', by: 'tok_agent_b', daysAgo: 2 });
  // Legacy bridge principal 'openclaw' in ws_d is a genuine agent deliverable (erin).
  obj({ id: 'inb_d_legacy', ws: 'ws_d', kind: 'orbit.inbox', by: 'openclaw', daysAgo: 3 });
  // System/automation-authored rows are NOT agent deliverables (ws_c must stay deliverable-free).
  obj({ id: 'art_c_early', ws: 'ws_c', kind: 'orbit.artifact', by: 'early-access', daysAgo: 1 });
  obj({ id: 'disp_c_early', ws: 'ws_c', kind: 'orbit.dispatch', status: 'published', by: 'early-access',
    daysAgo: 1, data: { published_at: at(1, 10) } });
  obj({ id: 'inb_c_system', ws: 'ws_c', kind: 'orbit.inbox', by: 'system', daysAgo: 1 });
  // Human-authored objects.
  obj({ id: 'disp_a_human', ws: 'ws_a', kind: 'orbit.dispatch', status: 'published', by: 'u_alice',
    daysAgo: 0, hour: 10, data: { published_at: at(0, 10) } });
  obj({ id: 'disp_c_human', ws: 'ws_c', kind: 'orbit.dispatch', status: 'published', by: 'u_dave',
    daysAgo: 1, data: { published_at: at(1, 10) } });
  obj({ id: 'disp_owner', ws: 'ws_owner', kind: 'orbit.dispatch', status: 'published', by: 'u_ken',
    daysAgo: 1, data: { published_at: at(1, 10) } });
  obj({ id: 'disp_test', ws: 'ws_test', kind: 'orbit.dispatch', status: 'published', by: 'u_tina',
    daysAgo: 0, data: { published_at: at(0, 10) } });
  obj({ id: 'art_a_human', ws: 'ws_a', kind: 'orbit.artifact', by: 'u_alice', daysAgo: 2 });
  obj({ id: 'art_test', ws: 'ws_test', kind: 'orbit.artifact', by: 'u_tina', daysAgo: 1 });
  obj({ id: 'inb_b_human', ws: 'ws_b', kind: 'orbit.inbox', by: 'u_bruno', daysAgo: 1 });
  obj({ id: 'inb_test', ws: 'ws_test', kind: 'orbit.inbox', by: 'u_tina', daysAgo: 1 });
  // Dispatch feedback (reader reactions).
  const fb = (id, ws, slug, type, by, daysAgo, hour = 10) =>
    obj({ id, ws, kind: 'orbit.dispatch_feedback', by, daysAgo, hour, data: { slug, type } });
  fb('fb_a_useful', 'ws_a', 'a', 'useful', 'u_alice', 0, 11);
  fb('fb_a_acted', 'ws_a', 'a', 'acted_on', 'u_alice', 1);
  fb('fb_test', 'ws_test', 't', 'useful', 'u_tina', 0);
  fb('fb_owner', 'ws_owner', 'o', 'useful', 'u_ken', 0);
  // Work sessions.
  obj({ id: 'work_a_human', ws: 'ws_a', kind: 'orbit.work', by: 'u_alice', daysAgo: 2,
    data: { state: 'completed', completed_at: at(1, 10) } });
  obj({ id: 'work_b_human', ws: 'ws_b', kind: 'orbit.work', by: 'u_cara', daysAgo: 1, hour: 9,
    data: { state: 'completed', completed_at: at(1, 12, 30) } });
  obj({ id: 'work_d_agent', ws: 'ws_d', kind: 'orbit.work', by: 'openclaw', daysAgo: 2,
    data: { state: 'completed', completed_at: at(2, 10) } });
  obj({ id: 'work_c_agent', ws: 'ws_c', kind: 'orbit.work', by: 'tok_agent_c', daysAgo: 1, data: { state: 'draft' } });
  obj({ id: 'work_test', ws: 'ws_test', kind: 'orbit.work', by: 'u_tina', daysAgo: 1, data: { state: 'draft' } });

  // Artifact revisions.
  const rev = (id, objectId, n, actor, daysAgo, hour = 10) =>
    db.raw.prepare(`INSERT INTO obj_revisions (id, object_id, number, content, content_hash, source, actor, created_at, status)
      VALUES (?, ?, ?, 'SECRET REVISION BODY', ?, 'api', ?, ?, 'published')`)
      .run(id, objectId, n, 'hash_' + id, actor, at(daysAgo, hour));
  rev('rev_owner_old', 'art_owner_old', 1, 'u_ken', 40);
  rev('rev_a_human', 'art_a_human', 1, 'u_alice', 1);
  rev('rev_b_agent', 'art_b_agent', 1, 'tok_agent_b', 1);
  rev('rev_test', 'art_test', 1, 'u_tina', 1);

  // Agent credentials: used runner keys per workspace + first usage times.
  const tok = (id, ws, lastUsedAt, createdAgo = 30) =>
    db.raw.prepare(`INSERT INTO obj_api_tokens
        (id, workspace_id, name, token_hash, scopes, created_at, revoked_at, kind, last_used_at)
      VALUES (?, ?, 'runner', ?, 'agent:run', ?, NULL, 'runner', ?)`)
      .run(id, ws, 'hash_' + id, at(createdAgo, 1), lastUsedAt);
  tok('tok_owner', 'ws_owner', at(0, 8), 40);
  tok('tok_agent_a', 'ws_a', at(5, 10));
  tok('tok_agent_b', 'ws_b', at(3, 10));
  tok('tok_agent_c', 'ws_c', at(2, 10));
  tok('tok_test', 'ws_test', at(0, 9));
  tok('tok_test_cr', 'ws_cr', at(0, 9));

  // Agent actions (only used for source completeness in the owner backfill).
  db.raw.prepare(`INSERT INTO obj_agent_actions (id, workspace_id, agent, action, status, created_at, completed_at)
    VALUES ('aa_owner_old', 'ws_owner', 'runner', 'work.execute', 'done', ?, ?)`).run(at(40, 10), at(40, 10));

  // Orbit-managed workflow installations: ws_a 1, ws_b 2, ws_c 1 removed, ws_test 1 (excluded).
  const inst = (id, ws, def, status = 'active') =>
    db.raw.prepare(`INSERT INTO obj_workflow_installations
        (id, workspace_id, workflow_definition_id, runner_id, desired_json, observed_json, status, created_at, updated_at)
      VALUES (?, ?, ?, 'runner', '{}', '{}', ?, ?, ?)`).run(id, ws, def, status, at(2, 1), at(2, 1));
  inst('wi_a', 'ws_a', 'weekly-review');
  inst('wi_b1', 'ws_b', 'weekly-review');
  inst('wi_b2', 'ws_b', 'monthly-report');
  inst('wi_c_removed', 'ws_c', 'weekly-review', 'removed');
  inst('wi_test', 'ws_test', 'weekly-review');

  // Human-session Dispatch reads (S07): behavior.dispatch_read observations.
  // alice reads disp_a_human twice in two sessions (pair collapses to 1);
  // bruno reads disp_b_agent; dave reads disp_c_human. An agent actor, the owner
  // inside an external workspace, an owner read and test/cleanroom reads must
  // never become external human readers.
  const rd = (id, ws, actor, objId, daysAgo, hour = 10, minute = 0) =>
    db.raw.prepare(`INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
      VALUES (?, ?, ?, 'behavior.dispatch_read', ?, ?, ?)`)
      .run(id, ws, objId, actor, JSON.stringify({ signal: 'dispatch_read', source: 'orbit-feed' }), at(daysAgo, hour, minute));
  rd('rd_a_s1', 'ws_a', 'u_alice', 'disp_a_human', 0, 10, 30);
  rd('rd_a_s2', 'ws_a', 'u_alice', 'disp_a_human', 1, 10, 30); // repeat session, same (reader, dispatch) pair
  rd('rd_b_s1', 'ws_b', 'u_bruno', 'disp_b_agent', 2, 10, 0);
  rd('rd_d_s1', 'ws_c', 'u_dave', 'disp_c_human', 1, 11, 0);
  rd('rd_agent', 'ws_a', 'key_agent_bg', 'disp_a_human', 0, 11, 0); // agent actor -> agent split only
  rd('rd_owner', 'ws_owner', 'u_ken', 'disp_owner', 0, 8, 0); // owner branch only
  rd('rd_owner_in_ext', 'ws_a', 'u_ken', 'disp_a_human', 0, 11, 30); // cross-branch -> neither
  rd('rd_test', 'ws_test', 'u_tina', 'disp_test', 0, 9, 0); // test -> excluded
  rd('rd_clean', 'ws_cr', 'u_clean', 'disp_test', 0, 9, 0); // cleanroom -> excluded

  const env = {
    ORBIT_OBJECTS_DB: db,
    ORBIT_ADMIN_OWNER_EMAILS: 'ken@lumenthreadlabs.com',
  };
  return { db, env };
}

// ---------------------------------------------------------------------------
// Unit tests: authorship classification
// ---------------------------------------------------------------------------

test('agent authorship recognises token ids and bridge principals, never system/automation records', () => {
  const ids = new Set(['tok_agent_a']);
  assert.equal(isAgentAuthor('tok_agent_a', ids), true);
  assert.equal(isAgentAuthor('key_e1c5f8', ids), true);
  assert.equal(isAgentAuthor('openclaw', ids), true);
  assert.equal(isAgentAuthor('inbox-sync', ids), true);
  assert.equal(isAgentAuthor('agent:key_abc', ids), true);
  assert.equal(isAgentAuthor('bridge:key_abc', ids), true);
  assert.equal(isAgentAuthor('early-access', ids), false);
  assert.equal(isAgentAuthor('system', ids), false);
  assert.equal(isAgentAuthor('maintenance', ids), false);
  assert.equal(isAgentAuthor('u_alice', ids), false);
  assert.equal(isAgentAuthor(null, ids), false);
  assert.equal(isAgentAuthor('', ids), false);
});

// ---------------------------------------------------------------------------
// Definitions on the controlled fixture
// ---------------------------------------------------------------------------

test('product metrics implement the exact definitions with owner/test/clean-room/synthetic exclusions', async () => {
  const { db, env } = await seedProductFixture();
  const body = await buildKpis(db, env, { now: NOW });
  const m = body.metrics;

  // Population: 7 external (alice, bruno, cara, dave, erin, frank, gina), 1 owner, 3 test
  // (tina, owner alias, explicit cleanroom).
  assert.deepEqual(body.population.registered_users, { external: 7, owner: 1, test_excluded: 3 });

  // Connected agent: ws_a alice; ws_b bruno+cara; ws_c dave; ws_owner ken. erin has none.
  assert.equal(m.users_with_connected_agent.external, 4);
  assert.equal(m.users_with_connected_agent.owner, 1);

  // Genuine agent deliverable: ws_a alice (agent inbox/artifact); ws_b bruno+cara (agent dispatch/artifact);
  // ws_d erin (legacy openclaw inbox). ws_c has only early-access/system rows -> dave NOT counted.
  assert.equal(m.users_with_genuine_agent_deliverable.external, 4);
  assert.equal(m.users_with_genuine_agent_deliverable.owner, 1);

  // Activated = connected AND genuine deliverable: alice, bruno, cara.
  assert.equal(m.activated_users.external, 3);
  assert.equal(m.activated_users.owner, 1);
  assert.deepEqual(m.activated_users.components.connected_agent, { external: 4, owner: 1 });
  assert.deepEqual(m.activated_users.components.genuine_agent_deliverable, { external: 4, owner: 1 });

  // Signup -> activation conversion 3/7.
  assert.equal(m.signup_to_activation_conversion.external, 0.43);
  assert.deepEqual(m.signup_to_activation_conversion.numerator, { external: 3, owner: 1 });
  assert.deepEqual(m.signup_to_activation_conversion.denominator, { name: 'registered_users', value: 7 });

  // >=3 distinct UTC days in trailing 7d: alice, cara, dave, erin (bruno only 2).
  assert.equal(m.active_3_days_7d.external, 4);

  // Returned 7d: active in 7d with earlier activity: alice (d10), bruno (d9), dave (d9).
  assert.equal(m.returned_7d.external, 3);

  // New activations 7d: alice (4d), bruno (2d), cara (2d).
  assert.equal(m.new_activations_7d.external, 3);

  // Engaged beta = connected + genuine deliverable + >=3 active days: alice and cara only.
  assert.equal(m.engaged_beta_users_7d.external, 2);
  assert.equal(m.engaged_beta_users_7d.owner, 1);
  assert.equal(m.engaged_beta_users_7d.goal, 5);
  assert.deepEqual(m.engaged_beta_users_7d.components, {
    connected_agent: { external: 4, owner: 1 },
    genuine_agent_deliverable: { external: 4, owner: 1 },
    active_3_days_7d: { external: 4, owner: 1 },
  });

  // Existing engaged_users_28d keeps its own definition and is not relabelled.
  assert.ok('engaged_users_28d' in m);
  assert.ok(!('engaged_users_28d' in body.product_metrics));

  // Invitations use live unused rows and exclude owner/test emails.
  assert.equal(m.invitations_outstanding.external, 2); // new@ext.io, wsnew@ext.io
  assert.equal(m.invitations_accepted.external, 3);    // alice, wsacc, eaacc
  assert.equal(m.invitations_expired.external, 2);     // old@ext.io, wsexp
  assert.equal(m.early_access_invited_without_live_invitation.external, 1); // eastale@ext.io

  // Everything is honest about history/sources.
  for (const key of [
    'activated_users', 'users_with_connected_agent', 'users_with_genuine_agent_deliverable',
    'signup_to_activation_conversion', 'active_3_days_7d', 'returned_7d', 'new_activations_7d',
    'engaged_beta_users_7d', 'invitations_outstanding', 'invitations_accepted', 'invitations_expired',
    'dispatches_read_7d',
  ]) {
    const metric = m[key];
    assert.ok(metric, key);
    assert.ok(['ok', 'partial_history', 'insufficient_history'].includes(metric.status), `${key}.status=${metric.status}`);
    assert.equal(typeof metric.external, 'number', `${key}.external`);
  }
  assert.equal(m.engaged_beta_users_7d.status, 'ok', 'owner backfill makes sources older than the window');
});

test('surface metrics split human vs agent authorship and exclude test/owner/system activity', async () => {
  const { db, env } = await seedProductFixture();
  const body = await buildKpis(db, env, { now: NOW });
  const s = body.product_metrics.surfaces;
  const m_read = (b) => b.metrics.dispatches_read_7d;

  // Dispatches delivered (published in window).
  // 7d external: alice (human), dave (human), tok_agent_b (agent), early-access (other) = 4.
  assert.deepEqual(s.dispatches.delivered['7d'].external, { total: 4, human: 2, agent: 1, other: 1 });
  // 24h external: only alice's dispatch 2h ago.
  assert.deepEqual(s.dispatches.delivered['24h'].external, { total: 1, human: 1, agent: 0, other: 0 });
  assert.equal(s.dispatches.delivered.users_7d.human_users_7d, 2);
  assert.equal(s.dispatches.delivered.users_7d.agent_recipient_users_7d, 2); // bruno + cara
  // Owner dispatch is counted in the owner branch, never external.
  assert.equal(s.dispatches.delivered['7d'].owner.human, 1);

  // Test workspace dispatch never appears.
  assert.equal(s.dispatches.delivered['7d'].external.total, 4);

  // Dispatch read (S07 human-session signal): 7d external = alice twice (two
  // sessions) + bruno + dave (human 4) + one agent-actor row (agent 1). Owner read
  // is owner branch; owner-in-external-workspace, test and cleanroom rows never
  // appear. 24h external = alice's read + the agent row.
  assert.deepEqual(s.dispatches.read['7d'].external, { total: 5, human: 4, agent: 1, other: 0 });
  assert.deepEqual(s.dispatches.read['24h'].external, { total: 2, human: 1, agent: 1, other: 0 });
  assert.equal(s.dispatches.read['7d'].owner.human, 1);
  assert.equal(s.dispatches.read.users_7d.human_users_7d, 3); // alice, bruno, dave
  // Alice's two sessions collapse to one (reader, dispatch) pair: 3 pairs total.
  assert.equal(s.dispatches.read.dispatches_read_7d, 3);
  assert.equal(s.dispatches.read.readers_7d, 3);
  // Reads exist only from the earliest recorded read (2 days ago), so the 7d
  // window is honestly partial, never presented as a complete week.
  assert.equal(s.dispatches.read.instrumented_since, at(2, 10));
  assert.equal(s.dispatches.read.status, 'partial_history');
  assert.equal(m_read(body).external, 3);
  assert.equal(m_read(body).readers.external, 3);
  assert.equal(m_read(body).status, 'partial_history');

  // Reader reactions by type: useful 1 + acted_on 1 (24h: useful 1); test/owner excluded.
  assert.equal(s.dispatches.feedback['7d'].useful, 1);
  assert.equal(s.dispatches.feedback['7d'].acted_on, 1);
  assert.equal(s.dispatches.feedback['7d'].total, 2);
  assert.equal(s.dispatches.feedback['7d'].external_users, 1);
  assert.equal(s.dispatches.feedback['24h'].useful, 1);
  assert.equal(s.dispatches.feedback['24h'].total, 1);

  // Inbox delivered: agent inbox ws_a + legacy openclaw ws_d = 2 agent; bruno human item = 1;
  // ws_c system-authored item = 1 other (never counted as human or agent).
  assert.deepEqual(s.inbox.delivered['7d'].external, { total: 4, human: 1, agent: 2, other: 1 });
  // Inbox acted: alice + cara human succeeded; ws_d agent succeeded; dave failed excluded.
  assert.deepEqual(s.inbox.acted['7d'].external, { total: 3, human: 2, agent: 1, other: 0 });
  assert.deepEqual(s.inbox.acted['24h'].external, { total: 1, human: 1, agent: 0, other: 0 });
  assert.equal(s.inbox.acted.users_7d.human_users_7d, 2);
  // Inbox read: alice + bruno, human only.
  assert.deepEqual(s.inbox.read['7d'].external, { total: 2, human: 2, agent: 0, other: 0 });

  // Artifacts: created ws_a human + agent, ws_b agent, ws_c early-access (other).
  assert.deepEqual(s.artifacts.created['7d'].external, { total: 4, human: 1, agent: 2, other: 1 });
  assert.deepEqual(s.artifacts.revised['7d'].external, { total: 2, human: 1, agent: 1, other: 0 });

  // Work: initiated human 2 (alice, cara) + agent 2 (ws_c key + ws_d openclaw); completed human 2 + agent 1.
  assert.deepEqual(s.work.initiated['7d'].external, { total: 4, human: 2, agent: 2, other: 0 });
  assert.deepEqual(s.work.completed['7d'].external, { total: 3, human: 2, agent: 1, other: 0 });
  assert.deepEqual(s.work.completed['24h'].external, { total: 1, human: 1, agent: 0, other: 0 });
});

test('adoption depth, movements and the engaged-beta goal track the definitions', async () => {
  const { db, env } = await seedProductFixture();
  const body = await buildKpis(db, env, { now: NOW });
  const p = body.product_metrics;

  // Goal tracking X of 5.
  assert.deepEqual({
    goal: p.engaged_beta.goal,
    current: p.engaged_beta.current_external,
    remaining: p.engaged_beta.remaining_to_goal,
    met: p.engaged_beta.met,
  }, { goal: 5, current: 2, remaining: 3, met: false });

  // Adoption: multi-surface = alice (dispatches/inbox/work/artifacts) + cara
  // (inbox/work) + bruno (inbox + his Dispatch read).
  assert.equal(p.adoption.users_multi_surface_7d, 3);
  // Initiated work via Orbit: human Work or human inbox work/execute -> alice + cara.
  assert.equal(p.adoption.users_initiated_work_7d, 2);
  // Full loop in ws_a and ws_b -> members alice, bruno, cara.
  assert.equal(p.adoption.workspaces_full_loop_7d, 2);
  assert.equal(p.adoption.users_full_loop_7d, 3);
  // Recurring workflows: ws_a (1) + ws_b (2); ws_c removed; ws_test excluded.
  assert.equal(p.adoption.workspaces_with_recurring_workflow, 2);
  assert.equal(p.adoption.workspaces_with_multiple_workflows, 1);
  assert.deepEqual(p.adoption.users_with_recurring_workflow, { external: 3, owner: 0 });
  assert.equal(p.adoption.recurring_workflow_status, 'ok');
  assert.match(p.adoption.recurring_workflow_limitation, /native openclaw cron|Orbit-managed/);

  // Last meaningful activity buckets over the 7 registered external users:
  // active_24h alice/cara/dave/erin; 2-7d bruno; 8-30d gina; inactive frank.
  assert.deepEqual(p.last_meaningful_activity.buckets, {
    active_24h: 4, active_2_to_7d: 1, active_8_to_30d: 1, inactive_over_30d_or_none: 1,
  });
  assert.deepEqual(p.last_meaningful_activity.activated_quiet_7d, { external: 0, owner: 0 });
  assert.equal(p.last_meaningful_activity.status, 'ok');

  // Movements 7d.
  assert.equal(p.movements['7d'].newly_activated, 3);
  assert.equal(p.movements['7d'].returned, 3);
  assert.equal(p.movements['7d'].first_work_completed, 4); // alice, bruno, cara, erin
  assert.equal(p.movements['7d'].new_surface, 4); // alice, cara, dave + bruno's new dispatches surface (read)
  assert.equal(p.movements['7d'].quiet_after_activation, 0);
  assert.equal(p.movements['7d'].status, 'ok');

  // Movements 24h.
  assert.equal(p.movements['24h'].newly_activated, 0);
  assert.equal(p.movements['24h'].returned, 4); // alice, cara, dave, erin active in last 24h
  assert.equal(p.movements['24h'].first_work_completed, 2); // bruno + cara (ws_b first completion 23.5h ago)
  assert.equal(p.movements['24h'].new_surface, 1); // alice
  assert.equal(p.movements['24h'].quiet_after_activation, 1); // bruno (last active 30h ago)

  // Limitations are stated explicitly.
  assert.ok(Array.isArray(p.limitations) && p.limitations.length >= 5);
  assert.ok(p.limitations.some((l) => /dispatch read is instrumented/i.test(l)));
});

test('contamination: explicit test classes, maintenance events and agent-only rows never leak into external metrics', async () => {
  const { db, env } = await seedProductFixture();
  const baseline = await buildKpis(db, env, { now: NOW });
  const before = {
    activated: baseline.metrics.activated_users.external,
    engaged: baseline.metrics.engaged_beta_users_7d.external,
    active3: baseline.metrics.active_3_days_7d.external,
    wau: baseline.metrics.wau.external,
    deliverable: baseline.metrics.users_with_genuine_agent_deliverable.external,
  };
  assert.deepEqual(before, { activated: 3, engaged: 2, active3: 4, wau: 5, deliverable: 4 });

  // 1. Rename the cleanroom account to an innocuous external-looking email and
  //    drop the explicit class row: now it is external and its activity counts.
  db.raw.prepare(`DELETE FROM obj_account_classes WHERE subject_key = 'guest.person@ext.com'`).run();
  const withoutClass = await buildKpis(db, env, { now: NOW });
  assert.equal(withoutClass.population.registered_users.external, 8);
  assert.equal(withoutClass.metrics.active_3_days_7d.external, 5, 'unclassified cleanroom activity becomes visible');

  // 2. Restore the explicit class (cleanroom excluded again).
  db.raw.prepare(`INSERT INTO obj_account_classes (subject_type, subject_key, class, reason, updated_by, updated_at)
    VALUES ('email', 'guest.person@ext.com', 'cleanroom', 'test', 't', ?)`).run(NOW);
  const restored = await buildKpis(db, env, { now: NOW });
  assert.equal(restored.metrics.active_3_days_7d.external, 4);

  // 3. Test-class workspace events and aliases remain excluded even with new activity.
  db.raw.prepare(`INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES ('ev_test_extra', 'ws_test', NULL, 'artifact.created', 'u_tina', '{}', ?)`).run(at(0, 11));
  const afterTest = await buildKpis(db, env, { now: NOW });
  assert.equal(afterTest.metrics.active_3_days_7d.external, 4);
  assert.equal(afterTest.metrics.dau.external, restored.metrics.dau.external);
  // And synthetic_events_excluded_in_window counts the excluded rows.
  assert.ok(afterTest.excluded.synthetic_events_excluded_in_window > restored.excluded.synthetic_events_excluded_in_window);
});

test('product metrics responses carry no PII or content', async () => {
  const { db, env } = await seedProductFixture();
  const body = await buildKpis(db, env, { now: NOW });
  const text = JSON.stringify(body);
  for (const forbidden of [
    'alice@ext.com', 'bruno@ext.com', 'ken@lumenthreadlabs.com', 'new@ext.io', 'wsnew@ext.io',
    'guest.person@ext.com', 'ws_a', 'ws_b', 'ws_owner', 'ws_test', 'ws_cr',
    'u_alice', 'tok_agent_a', 'tok_agent_b', 'SECRET REVISION BODY', 'inb_a_agent',
  ]) {
    assert.ok(!text.includes(forbidden), `response must not contain ${forbidden}`);
  }
});

test('the HTTP endpoint exposes the additive product metrics and stays GET-only', async () => {
  const { db, env } = await seedProductFixture();
  const { token } = await createAdminKey(db, { label: 'Hermes metrics (test)' });
  const url = new URL('http://orbit.test/api/v1/admin/kpis');
  const res = await handleObjectsApi(new Request(url, { headers: { Authorization: `Bearer ${token}` } }), env, url,
    { authed: true, principal: undefined });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.schema_version, 1);
  assert.ok(body.product_metrics);
  assert.equal(body.product_metrics.engaged_beta.goal, 5);
  assert.equal(body.metrics.engaged_beta_users_7d.goal, 5);
  assert.equal(body.product_metrics.surfaces.dispatches.read.status, 'partial_history');
  assert.equal(body.product_metrics.surfaces.dispatches.read.dispatches_read_7d, 3);
  assert.equal(body.metrics.dispatches_read_7d.external, 3);
  // Existing contract keys are untouched.
  for (const key of ['dau', 'wau', 'mau', 'engaged_users_28d', 'agent_connected_users', 'returning_users_30d']) {
    assert.ok(body.metrics[key], `existing metric ${key} still present`);
  }
});

test('empty install reports insufficient_history and never invents zero counts', async () => {
  const db = makeDb();
  createHostedTables(db);
  const env = { ORBIT_OBJECTS_DB: db };
  const body = await buildKpis(db, env, { now: NOW });
  const m = body.metrics;
  for (const key of [
    'activated_users', 'users_with_connected_agent', 'users_with_genuine_agent_deliverable',
    'active_3_days_7d', 'returned_7d', 'new_activations_7d', 'engaged_beta_users_7d',
    'invitations_outstanding', 'invitations_accepted', 'invitations_expired',
  ]) {
    assert.equal(m[key].status, 'insufficient_history', key);
    assert.equal(m[key].external, null, `${key}.external is null`);
  }
  assert.equal(body.product_metrics.engaged_beta.current_external, 0);
  assert.equal(body.product_metrics.surfaces.dispatches.read.status, 'insufficient_history');
  assert.equal(m.dispatches_read_7d.status, 'insufficient_history');
  assert.equal(m.dispatches_read_7d.external, null);
  assert.equal(body.product_metrics.last_meaningful_activity.status, 'insufficient_history');
  assert.equal(body.product_metrics.movements['7d'].status, 'insufficient_history');
});

// ---------------------------------------------------------------------------
// Regression fixtures for the C04 defects (C04-1..C04-6)
// ---------------------------------------------------------------------------

/** Small hosted-shaped install: one external workspace + one member. */
async function tinyInstall({ ws, uid, email, userAgo = 60, token, tokenUsedAt = null, tokenAgo = 50 }) {
  const db = makeDb();
  createHostedTables(db);
  await ensureWorkspace(db, { id: ws, slug: ws, name: ws });
  db.raw.prepare(`INSERT INTO obj_users (id, email, name, password_hash, status, created_at, updated_at)
    VALUES (?, ?, '', 'x', 'active', ?, ?)`).run(uid, email, at(userAgo), at(userAgo));
  db.raw.prepare(`INSERT INTO obj_workspace_members (workspace_id, user_id, role, created_at)
    VALUES (?, ?, 'owner', ?)`).run(ws, uid, at(30));
  if (token) {
    db.raw.prepare(`INSERT INTO obj_api_tokens
        (id, workspace_id, name, token_hash, scopes, created_at, revoked_at, kind, last_used_at)
      VALUES (?, ?, 'runner', ?, 'agent:run', ?, NULL, 'runner', ?)`)
      .run(token, ws, 'hash_' + token, at(tokenAgo, 1), tokenUsedAt);
  }
  return { db, env: { ORBIT_OBJECTS_DB: db, ORBIT_ADMIN_OWNER_EMAILS: 'ken@lumenthreadlabs.com' } };
}

const insertEvent = (db, id, ws, actor, type, daysAgo, hour = 10, payload = {}) =>
  db.raw.prepare(`INSERT INTO obj_events (id, workspace_id, object_id, type, actor, payload_json, created_at)
    VALUES (?, ?, NULL, ?, ?, ?, ?)`).run(id, ws, type, actor, JSON.stringify(payload), at(daysAgo, hour));

const insertObject = (db, row) =>
  db.raw.prepare(`INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by)
    VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.ws, row.kind, row.title || 'T', row.status || 'active', JSON.stringify(row.data || {}),
      row.createdAt || at(row.daysAgo ?? 0, row.hour ?? 10), row.updatedAt || at(row.daysAgo ?? 0, row.hour ?? 10), row.by);

// C04-1 (High): activation time must come from a durable first-use signal, never
// from the rolling obj_api_tokens.last_used_at column.
test('C04-1: a polling agent on an old activated workspace is never a new activation', async () => {
  const run = async (lastUsedAt, firstAuthDaysAgo = null) => {
    const { db, env } = await tinyInstall({
      ws: 'ws_old', uid: 'u_old', email: 'oldbeta@ext.io', userAgo: 60,
      token: 'tok_old', tokenUsedAt: lastUsedAt, tokenAgo: 50,
    });
    // Activation happened 40 days ago: first agent deliverable 40d ago.
    insertObject(db, { id: 'disp_old', ws: 'ws_old', kind: 'orbit.dispatch', status: 'published',
      by: 'tok_old', daysAgo: 40, data: { published_at: at(40, 10) } });
    // Qualifying human activity 40/35/34 days ago only.
    insertEvent(db, 'ev_old_1', 'ws_old', 'u_old', 'artifact.created', 40);
    insertEvent(db, 'ev_old_2', 'ws_old', 'u_old', 'artifact.created', 35);
    insertEvent(db, 'ev_old_3', 'ws_old', 'u_old', 'artifact.created', 34);
    if (firstAuthDaysAgo != null) {
      insertEvent(db, 'ev_first_auth', 'ws_old', 'key:tok_old', 'onboarding.runner_first_auth', firstAuthDaysAgo);
    }
    return buildKpis(db, env, { now: NOW });
  };

  // Old workspace, agent still polling today (last_used_at = NOW). The old
  // rolling timestamp would have reported a fresh activation today.
  const polledToday = await run(NOW);
  assert.equal(polledToday.metrics.activated_users.external, 1, 'the user is still activated');
  assert.equal(polledToday.metrics.new_activations_7d.external, 0, '40-day-old activation is not new');
  assert.equal(polledToday.product_metrics.movements['7d'].newly_activated, 0);
  assert.equal(polledToday.product_metrics.movements['24h'].newly_activated, 0);
  // Same when last_used_at is old: the rolling column never affects activation time.
  const polledLongAgo = await run(at(40));
  assert.equal(polledLongAgo.metrics.new_activations_7d.external, 0);
  assert.equal(polledLongAgo.product_metrics.movements['7d'].newly_activated, 0);
  // A durable one-time first-use signal 40d ago agrees with the deliverable date.
  const withFirstAuth = await run(NOW, 40);
  assert.equal(withFirstAuth.metrics.new_activations_7d.external, 0);

  // A genuinely recent first-use signal (2d ago) after an old legacy deliverable
  // is a real new activation, regardless of last_used_at.
  const recentFirstUse = await run(NOW, 2);
  assert.equal(recentFirstUse.metrics.activated_users.external, 1);
  assert.equal(recentFirstUse.metrics.new_activations_7d.external, 1);
  assert.equal(recentFirstUse.product_metrics.movements['7d'].newly_activated, 1);
  assert.equal(recentFirstUse.product_metrics.movements['24h'].newly_activated, 0, '2 days ago is outside 24h');
});

// C04-2 (Medium): an agent-authored artifact revision alone is a genuine deliverable.
test('C04-2: agent-authored artifact revision counts as a genuine agent deliverable', async () => {
  const { db, env } = await tinyInstall({
    ws: 'ws_rev', uid: 'u_rev', email: 'revonly@ext.io', userAgo: 30,
    token: 'tok_rev', tokenUsedAt: at(10), tokenAgo: 20,
  });
  // Human-created artifact, only agent output is a revision 2d ago.
  insertObject(db, { id: 'art_rev', ws: 'ws_rev', kind: 'orbit.artifact', by: 'u_rev', daysAgo: 3 });
  db.raw.prepare(`INSERT INTO obj_revisions (id, object_id, number, content, content_hash, source, actor, created_at, status)
    VALUES ('rev_r', 'art_rev', 1, 'SECRET BODY', 'h1', 'api', 'tok_rev', ?, 'published')`).run(at(2));
  for (const d of [2, 1, 0]) insertEvent(db, `ev_rev_${d}`, 'ws_rev', 'u_rev', 'artifact.created', d);

  const body = await buildKpis(db, env, { now: NOW });
  assert.equal(body.product_metrics.surfaces.artifacts.revised['7d'].external.agent, 1);
  assert.equal(body.metrics.users_with_genuine_agent_deliverable.external, 1);
  assert.equal(body.metrics.activated_users.external, 1);
  assert.equal(body.metrics.engaged_beta_users_7d.external, 1);

  // A human-authored revision is NOT an agent deliverable.
  db.raw.prepare(`UPDATE obj_revisions SET actor = 'u_rev' WHERE id = 'rev_r'`).run();
  const humanRev = await buildKpis(db, env, { now: NOW });
  assert.equal(humanRev.metrics.users_with_genuine_agent_deliverable.external, 0);
  assert.equal(humanRev.metrics.activated_users.external, 0);
  assert.equal(humanRev.metrics.engaged_beta_users_7d.external, 0);
});

// C04-4 (Medium): a multi-source metric reports partial_history when ANY required
// source starts inside the window (newest source decides).
test('C04-4: multi-source status is governed by the newest required source', async () => {
  const { db, env } = await tinyInstall({
    ws: 'ws_mixed', uid: 'u_mixed', email: 'mixed@ext.io', userAgo: 45,
    token: 'tok_m', tokenUsedAt: at(3), tokenAgo: 40,
  });
  // objects + revisions + credentials all start 40d ago.
  insertObject(db, { id: 'disp_m', ws: 'ws_mixed', kind: 'orbit.dispatch', status: 'published',
    by: 'tok_m', daysAgo: 40, data: { published_at: at(40, 10) } });
  insertObject(db, { id: 'art_m', ws: 'ws_mixed', kind: 'orbit.artifact', by: 'u_mixed', daysAgo: 40 });
  db.raw.prepare(`INSERT INTO obj_revisions (id, object_id, number, content, content_hash, source, actor, created_at, status)
    VALUES ('rev_m', 'art_m', 1, 'x', 'h1', 'api', 'u_mixed', ?, 'published')`).run(at(40));
  // Events only start 2 days ago (inside the 7d window).
  for (const d of [2, 1, 0]) insertEvent(db, `ev_m_${d}`, 'ws_mixed', 'u_mixed', 'artifact.created', d, 9);

  const body = await buildKpis(db, env, { now: NOW });
  const active3 = body.metrics.active_3_days_7d;
  const engaged = body.metrics.engaged_beta_users_7d;
  assert.equal(active3.status, 'partial_history');
  assert.equal(active3.complete_since, at(2, 9));
  assert.equal(engaged.external, 1);
  assert.equal(engaged.status, 'partial_history', 'engaged beta inherits the newer events source');
  assert.equal(engaged.complete_since, active3.complete_since);
});

// C04-5 (Low): no recorded reads yet must not read as a complete ok/0 week.
test('C04-5: read metric with no recorded reads is partial_history, not ok/0', async () => {
  const { db, env } = await tinyInstall({
    ws: 'ws_noread', uid: 'u_noread', email: 'noread@ext.io', userAgo: 45,
  });
  insertEvent(db, 'ev_noread', 'ws_noread', 'u_noread', 'artifact.created', 40);

  const body = await buildKpis(db, env, { now: NOW });
  const read = body.product_metrics.surfaces.dispatches.read;
  assert.equal(read.status, 'partial_history');
  assert.equal(read.instrumented_since, null);
  assert.equal(read.dispatches_read_7d, 0);
  assert.equal(body.metrics.dispatches_read_7d.status, 'partial_history');
  assert.equal(body.metrics.dispatches_read_7d.external, 0);
  assert.equal(body.metrics.dispatches_read_7d.instrumented_since, null);
});

// C04-6 (Low): inbox.acted counts distinct items, not execution rows.
test('C04-6: an inbox item acted twice counts once in the acted surface', async () => {
  const { db, env } = await tinyInstall({
    ws: 'ws_inbox', uid: 'u_inbox', email: 'inboxact@ext.io', userAgo: 20,
  });
  insertObject(db, { id: 'inb_i', ws: 'ws_inbox', kind: 'orbit.inbox', by: 'tok_agent_i', daysAgo: 3 });
  const inx = (id, outcome, daysAgo) =>
    db.raw.prepare(`INSERT INTO obj_inbox_executions
        (id, workspace_id, object_id, outcome, status, idempotency_key, actor, actor_kind, created_at, updated_at)
      VALUES (?, 'ws_inbox', 'inb_i', ?, 'succeeded', ?, 'u_inbox', 'human', ?, ?)`)
      .run(id, outcome, 'idem_' + id, at(daysAgo, 10), at(daysAgo, 10));
  inx('x_work', 'work', 2);
  inx('x_exec', 'execute', 1);

  const body = await buildKpis(db, env, { now: NOW });
  assert.deepEqual(body.product_metrics.surfaces.inbox.acted['7d'].external,
    { total: 1, human: 1, agent: 0, other: 0 });
  assert.equal(body.product_metrics.surfaces.inbox.acted.users_7d.human_users_7d, 1);
  // Same unit as the pre-existing KPI (COUNT(DISTINCT object_id)).
  assert.equal(body.metrics.inbox_items_acted_30d.external, 1);
});
