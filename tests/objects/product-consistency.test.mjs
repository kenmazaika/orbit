// Prevention: retired default workflows must never come back through new-install
// provisioning, onboarding copy, starter Inbox content or the workspace page.
//
// I08 retired Personal Strategist, Curiosity, Quick Wins and Papercuts from what a
// fresh installation receives. The generic workflow-installation machinery is
// preserved (see the other object suites, which inject fixture definitions).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { ensureWorkspace } from '../../worker/objects/service.ts';
import { DEFAULT_WORKSPACE } from '../../worker/objects/types.ts';
import { seedStarterInbox, STARTER_INBOX } from '../../worker/objects/inbox-starter.ts';
import { WORKFLOW_CATALOG, findDefinition } from '../../worker/objects/workflow-installations.ts';
import { seedWorkflowCatalog, resetWorkflowCatalog } from './fixtures/workflow-catalog-fixture.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// The retired ids and the product names a person would read. Case-insensitive,
// whitespace-tolerant because "Personal Strategist" / "personal-strategist" and
// "Quick Wins" / "quick-wins" are the same workflow.
const RETIRED_ID = /personal[-_ ]strategist|curiosity[-_ ]loop|quick[-_ ]wins|papercut[-_ ]finder/i;
const RETIRED_NAME = /personal strategist|\bcuriosity\b|quick wins|\bpapercuts?\b/i;
const RETIRED = new RegExp(`${RETIRED_ID.source}|${RETIRED_NAME.source}`, 'i');

test('the shipped workflow catalog is empty and names no retired workflow', () => {
  assert.equal(WORKFLOW_CATALOG.length, 0, 'new installs must not ship default workflows');
  const serialized = JSON.stringify(WORKFLOW_CATALOG);
  assert.doesNotMatch(serialized, RETIRED);
  assert.equal(findDefinition('wfdef_personal-strategist'), null);
  assert.equal(findDefinition('quick-wins'), null);
});

test('the shipped catalog is not populated from any constant in the module', () => {
  const src = read('worker/objects/workflow-installations.ts');
  assert.doesNotMatch(src, RETIRED, 'retired workflow names/ids must not remain in provisioning code');
  assert.match(src, /export const WORKFLOW_CATALOG: WorkflowDefinition\[\] = \[\];/);
});

test('the generic workflow machinery is preserved for user-created workflows', () => {
  // The catalog is only the curated shipped set. Pushing a definition (what a
  // future curated workflow or a test fixture does) still resolves and can be
  // served; the state machine/API routes were not deleted.
  try {
    seedWorkflowCatalog();
    assert.equal(findDefinition('wfdef_quick-wins')?.skill, 'quick-wins');
    assert.equal(typeof WORKFLOW_CATALOG.map, 'function');
  } finally {
    resetWorkflowCatalog();
  }
  assert.equal(WORKFLOW_CATALOG.length, 0);
});

test('starter Inbox items introduce the Daily Report and never execute a workflow', () => {
  const serialized = JSON.stringify(STARTER_INBOX);
  assert.doesNotMatch(serialized, RETIRED, 'starter Inbox copy must not name a retired workflow');
  assert.ok(STARTER_INBOX.length >= 1 && STARTER_INBOX.length <= 3, 'keep onboarding concise');
  for (const spec of STARTER_INBOX) {
    assert.equal(spec.execution, undefined, `${spec.externalId} must not carry a bounded workflow execution`);
    assert.ok(!/enable_workflow_schedule/.test(JSON.stringify(spec)), `${spec.externalId} must not enable a schedule`);
  }
  assert.ok(STARTER_INBOX.some((s) => /Daily Report/.test(`${s.title} ${s.summary} ${s.body}`)),
    'a starter item introduces the Daily Report');
  assert.ok(STARTER_INBOX.some((s) => /Add something to track/i.test(`${s.title} ${s.summary} ${s.body}`)),
    'a starter item teaches the one-sentence tracking flow');
});

test('fresh workspace provisioning writes no workflow installation or workflow action', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  await seedStarterInbox(db, DEFAULT_WORKSPACE.id);
  const installs = db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations WHERE workspace_id = ?').get(DEFAULT_WORKSPACE.id);
  assert.equal(Number(installs.n), 0, 'a fresh workspace has no workflow installations');
  const actions = db.raw.prepare("SELECT COUNT(*) AS n FROM obj_agent_actions WHERE action LIKE 'workflow.%'").get();
  assert.equal(Number(actions.n), 0, 'provisioning queues no workflow action');
  const items = db.raw.prepare('SELECT * FROM obj_objects WHERE workspace_id = ?').all(DEFAULT_WORKSPACE.id);
  assert.ok(items.length >= 1, 'the starter items exist');
  for (const row of items) {
    const text = JSON.stringify(row);
    assert.doesNotMatch(text, RETIRED, 'provisioned starter content must not name a retired workflow');
  }
});

test('a fresh workspace discovery exposes no default workflow', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const url = new URL('https://orbit.test/api/v1/workflow-installations');
  const env = {
    ORBIT_OBJECTS_DB: db,
    ORBIT_ARTIFACT_BRIDGE_TOKEN: 'selfhosted-bridge-token',
    ORBIT_INBOX_TOKEN: 'inbox-agent-token',
    ORBIT_STORAGE_ARTIFACTS: 'objects',
  };
  const res = await handleObjectsApi(
    new Request(url, { headers: { authorization: 'Bearer selfhosted-bridge-token' } }),
    env, url, { authed: true },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.discover, [], 'no default workflow is offered to a fresh workspace');
  assert.equal((body.workflows || []).length, 0);
  assert.doesNotMatch(JSON.stringify(body), RETIRED);
});

test('workspace surfaces introduce the Daily Report and name no retired workflow', () => {
  const welcome = read('react/src/pages/Welcome.tsx');
  assert.match(welcome, /Your Daily Report/);
  assert.match(welcome, /Set up your report/);
  assert.match(welcome, /\/tracking\/new/);
  assert.match(welcome, /one sentence/i);
  assert.doesNotMatch(welcome, RETIRED, 'the welcome page must not list a retired workflow');
  assert.ok(!/STARTER_SKILLS/.test(welcome), 'the retired starter-skill list is gone');

  const feed = read('react/src/pages/Content.tsx');
  assert.match(feed, /Daily Report/);
  assert.match(feed, /\/tracking\/new/);
  assert.doesNotMatch(feed, RETIRED);

  const workflows = read('react/src/pages/Workflows.tsx');
  assert.match(workflows, /Daily report/);
  assert.ok(!/Four optional ways|All four are optional/.test(workflows), 'no promise of four shipped workflows');
  assert.doesNotMatch(workflows, RETIRED);

  for (const rel of ['worker/objects/inbox-starter.ts', 'worker/objects/workflows.ts', 'worker/objects/inbox-verification.ts']) {
    assert.doesNotMatch(read(rel), RETIRED, `${rel} must not carry retired workflow names/ids`);
  }
});
