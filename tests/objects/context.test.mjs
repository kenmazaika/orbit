// Context handoffs are not only for Explore. A Guided Work session carries the
// original request that stated the deliverable's constraints; it must be linked
// to the artifact before the first revision, or feedback that does not repeat
// those constraints silently drops them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision,
} from '../../worker/objects/service.ts';
import { createWork } from '../../worker/objects/work.ts';
import { ensureHandoffForWork, buildContextPack } from '../../worker/objects/context.ts';

const principal = userPrincipal();

async function artifact(db, title = 'Constraint brief') {
  const object = await createObject(db, principal, { kind: 'orbit.artifact', title, externalId: 'constraint-brief' });
  await createRevision(db, principal, object.id, { content: '# Brief\n\nOne page.\n', source: 'cli' });
  return object;
}

test('a Guided request with a user turn links to the artifact and keeps the original intent', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const object = await artifact(db);
  const request = 'Draft a one-page decision brief for the COO. One page only; no appendix.';
  const made = await createWork(db, principal, { title: 'Brief', message: request, mode: 'guided' });

  const linked = await ensureHandoffForWork(db, principal, object.id, made.work.id);
  assert.ok(linked && !linked.duplicate, 'the Guided request is linked');
  const again = await ensureHandoffForWork(db, principal, object.id, made.work.id);
  assert.equal(again.duplicate, true, 'linking is idempotent per session and artifact');

  const pack = await buildContextPack(db, principal, object.id);
  assert.equal(pack.explore.length, 1);
  assert.equal(pack.explore[0].mode, 'guided');
  assert.equal(pack.explore[0].distilled.original_intent, request);
  assert.ok(pack.explore[0].distilled.latest_user_direction.includes('one-page'));
});

test('a session with no user turn does not invent an original request', async () => {
  const db = makeDb();
  await ensureWorkspace(db);
  const object = await artifact(db, 'Plain');
  // Only the system genesis message exists: there is no request to preserve.
  const made = await createWork(db, principal, {
    title: 'Bare', mode: 'guided',
    genesis: { type: 'note', ref: 'bare', title: 'Bare note', snapshot: 'Nothing asked here.' },
  });
  const linked = await ensureHandoffForWork(db, principal, object.id, made.work.id);
  assert.equal(linked, null);
  const pack = await buildContextPack(db, principal, object.id);
  assert.equal(pack.explore.length, 0);
});
