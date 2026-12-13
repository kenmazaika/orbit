// The failure report is fenced by the claim token.
//
// A bridge that posts a failure without the token it claimed with must not be able to
// settle the row: the pre-check cannot see the missing token, but the UPDATE's
// `(claim_token IS NULL OR claim_token = ?)` binds NULL and matches nothing, so the
// row keeps its claim and its error stays empty. These tests pin both halves of that
// contract in the worker itself: the token-bearing report records the agent's real
// message, the token-less one is refused, and the lease sweep is still what resolves a
// claim nobody can report on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import {
  ensureWorkspace, createObject, submitFeedback, claimAction, failAction,
} from '../../worker/objects/service.ts';
import { queueForBridge } from '../../worker/objects/migrate.ts';
import { KINDS } from '../../worker/objects/types.ts';

const principal = { kind: 'agent', id: 'openclaw', workspaceId: 'ws_ken', scopes: ['agent', 'artifacts'] };

async function claimedAction() {
  const db = makeDb();
  await ensureWorkspace(db);
  await createObject(db, principal, {
    kind: KINDS.artifact, externalId: 'art-fence', title: 'Art', data: { canonical_path: 'a.md' },
  });
  const req = await submitFeedback(db, principal, 'art-fence', {
    idempotencyKey: `idem-fence-${Math.random()}`, text: 'tighten it', baseRevisionId: null,
  });
  assert.equal(req.ok, true);
  const claim = await claimAction(db, principal, req.requestId, 'bridge-a');
  assert.equal(claim.ok, true);
  assert.ok(claim.token, 'a claim must carry a fencing token');
  const row = () => db.prepare(
    'SELECT status, error, claim_token, next_attempt_at, lease_expires_at, attempts FROM obj_agent_actions WHERE id = ?',
  ).bind(req.requestId).first();
  return { db, id: req.requestId, token: claim.token, row };
}

test('a report carrying the claim token records the real error', async () => {
  const { db, id, token, row } = await claimedAction();
  const result = await failAction(db, principal, id, 'publish_not_enabled: set ORBIT_PUBLISH_ENABLED=1 to allow publishing', false, token);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'failed');
  assert.equal(result.nextAttemptAt, null, 'a definitive refusal is not re-queued');
  const after = await row();
  assert.equal(after.status, 'failed');
  assert.equal(after.error, 'publish_not_enabled: set ORBIT_PUBLISH_ENABLED=1 to allow publishing',
    'the row must keep the error the agent reported, not a lease-sweep placeholder');
  assert.equal(after.claim_token, null, 'a settled row releases its claim');
  assert.equal(after.lease_expires_at, null);
});

test('a retryable failure with the token records the error and re-queues the step', async () => {
  const { db, id, token, row } = await claimedAction();
  const result = await failAction(db, principal, id, 'agent crashed on the first turn', true, token);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'stale');
  const after = await row();
  assert.equal(after.status, 'stale');
  assert.equal(after.error, 'agent crashed on the first turn');
  assert.ok(after.next_attempt_at, 'a retryable failure schedules the next attempt');
});

test('a report without a claim token is refused and leaves the row claimed', async () => {
  const { db, id, token, row } = await claimedAction();
  const result = await failAction(db, principal, id, 'publish_not_enabled', false);
  assert.deepEqual(result, { ok: false, reason: 'claim_lost' });
  const after = await row();
  assert.equal(after.status, 'claimed', 'an unknown claim must not settle a live row');
  assert.equal(after.error, null, 'a refused report must not write the error');
  assert.equal(after.claim_token, token, 'the live claim is untouched');
});

test('a report from a different claim is refused', async () => {
  const { db, id, token, row } = await claimedAction();
  const result = await failAction(db, principal, id, 'publish_not_enabled', false, 'ct_someone_else');
  assert.deepEqual(result, { ok: false, reason: 'claim_lost' });
  const after = await row();
  assert.equal(after.status, 'claimed');
  assert.equal(after.error, null);
  assert.equal(after.claim_token, token);
});

test('an abandoned claim is resolved by the lease sweep', async () => {
  const { db, id, token, row } = await claimedAction();
  // The process died holding the claim: the lease runs out. Nothing reported, so the
  // sweep is the only thing that can move the row.
  await db.prepare('UPDATE obj_agent_actions SET lease_expires_at = ? WHERE id = ?')
    .bind('2000-01-01T00:00:00.000Z', id).run();
  await queueForBridge(db, principal, 5);
  const swept = await row();
  assert.equal(swept.status, 'stale', 'a step that never started is safe to re-queue');
  assert.match(swept.error, /interrupted before this step started/);
  assert.equal(swept.claim_token, null, 'the sweep releases the dead claim');
  assert.equal(swept.lease_expires_at, null);
});

