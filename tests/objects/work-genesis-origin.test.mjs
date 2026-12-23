// 18 — a product-emitted link names the environment that is serving the person.
//
// The staging smoke (evidence/staging/SMOKE.md §7) found a Work session created on
// staging whose genesis carried `https://orbit.notesfromtheloop.com/inbox/`, and the
// guided plan's authorization step then handed the person a production setup link
// from that staging session. The cause was a literal in the shared worker path.
//
// What is pinned here:
//   * the genesis origin comes from the request being served, or from the
//     deployment's configured base — never from a literal;
//   * staging writes the staging host, on both entry paths that start Work;
//   * production still writes the production host (behaviour unchanged);
//   * when no origin can be derived the product emits no link rather than
//     pointing at somebody else's environment.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { userPrincipal, ensureWorkspace, createInboxItem } from '../../worker/objects/service.ts';
import { getWork } from '../../worker/objects/work.ts';
import { recordInboxOutcome } from '../../worker/objects/inbox-outcomes.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { requestOrigin, absoluteLink } from '../../worker/objects/origin.ts';

const principal = userPrincipal();

const STAGING_ORIGIN = 'https://orbit-cloud-staging.kmazaika.workers.dev';
const PROD_ORIGIN = 'https://orbit.notesfromtheloop.com';

async function fresh() {
  const db = makeDb();
  await ensureWorkspace(db);
  return db;
}

async function makeWorkItem(db) {
  const made = await createInboxItem(db, principal, {
    type: 'decision',
    title: 'Plan the week',
    body: 'A guided item that needs a plan.',
    summary: 'Guided work.',
    choices: ['Start'],
    outcome: 'work',
  });
  assert.ok(made.item, JSON.stringify(made));
  return made.item;
}

// --------------------------------------------------------------- the helper ---

test('the environment base wins over the request, and is reduced to an origin', () => {
  assert.equal(requestOrigin({}, new URL(`${PROD_ORIGIN}/api/v1/inbox`)), PROD_ORIGIN);
  assert.equal(
    requestOrigin({ BETTER_AUTH_URL: `${STAGING_ORIGIN}/` }, new URL(`${PROD_ORIGIN}/api/v1`)),
    STAGING_ORIGIN,
    'a configured base is authoritative even if a request arrives on another host',
  );
  assert.equal(requestOrigin({ BETTER_AUTH_URL: `${STAGING_ORIGIN}/some/path` }), STAGING_ORIGIN);
  assert.equal(requestOrigin({ ORBIT_BASE_URL: 'https://self.example/' }), 'https://self.example');
  assert.equal(requestOrigin({}, null), '', 'no origin is not a licence to guess one');
  assert.equal(requestOrigin({ BETTER_AUTH_URL: 'not a url' }), '');
  assert.equal(absoluteLink('', '/inbox/'), '', 'an unknown origin emits no link');
  assert.equal(absoluteLink(STAGING_ORIGIN, 'inbox/'), `${STAGING_ORIGIN}/inbox/`);
});

// ----------------------------------------------------------- the domain seam ---

test('the Inbox→Work genesis link is built from the origin it was given', async () => {
  const db = await fresh();
  const item = await makeWorkItem(db);
  const moved = await recordInboxOutcome(db, principal, item.id, {
    outcome: 'work', baseUrl: STAGING_ORIGIN,
  });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const state = await getWork(db, principal, moved.workId);
  // Deep link to the originating item (K07: was the Inbox root `/inbox/`).
  assert.equal(state.work.genesis.url, `${STAGING_ORIGIN}/inbox?item=${encodeURIComponent(item.orbit_id)}`);
  assert.equal(state.work.genesis.origin.inbox_url, state.work.genesis.url);
  assert.equal(state.work.genesis.origin.inbox_ref, item.orbit_id);
});

test('with no origin available the genesis emits no link at all', async () => {
  const db = await fresh();
  const item = await makeWorkItem(db);
  const moved = await recordInboxOutcome(db, principal, item.id, { outcome: 'work' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const state = await getWork(db, principal, moved.workId);
  assert.equal(state.work.genesis.url, '', 'never a production literal as a fallback');
});

// --------------------------------------------------------------- the API edge ---

function apiCall(env, origin) {
  return async (method, path, body) => {
    const url = new URL(`${origin}/api/v1${path}`);
    const request = new Request(url, {
      method,
      headers: body ? { 'content-type': 'application/json', origin } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const response = await handleObjectsApi(request, env, url, { authed: true });
    return { status: response.status, body: await response.json() };
  };
}

const WORK_ITEM = {
  type: 'decision', title: 'Plan the week', body: 'A guided item.', summary: 'Guided work.',
  choices: ['Start'], outcome: 'work',
};

test('staging: the Work genesis names the host that is serving, on both entry paths', async () => {
  const db = await fresh();
  // The staging bindings, exactly as wrangler.cloud-staging.json sets them.
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_ENV: 'staging', BETTER_AUTH_URL: STAGING_ORIGIN };
  const call = apiCall(env, STAGING_ORIGIN);

  const viaOutcome = await call('POST', '/inbox', WORK_ITEM);
  assert.equal(viaOutcome.status, 201, JSON.stringify(viaOutcome.body));
  const outcomeMove = await call('POST', `/inbox/${viaOutcome.body.item.id}/outcome`, { outcome: 'work' });
  assert.equal(outcomeMove.status, 200, JSON.stringify(outcomeMove.body));
  const one = await call('GET', `/work/${outcomeMove.body.workId}`);
  assert.equal(one.body.work.genesis.url, `${STAGING_ORIGIN}/inbox?item=${encodeURIComponent(viaOutcome.body.item.orbit_id)}`);
  assert.equal(new URL(one.body.work.genesis.url).host, new URL(STAGING_ORIGIN).host);

  const viaMove = await call('POST', '/inbox', WORK_ITEM);
  const moveCall = await call('POST', `/inbox/${viaMove.body.item.id}/move-to-work`, {});
  assert.equal(moveCall.status, 200, JSON.stringify(moveCall.body));
  const two = await call('GET', `/work/${moveCall.body.workId}`);
  assert.equal(two.body.work.genesis.url, `${STAGING_ORIGIN}/inbox?item=${encodeURIComponent(viaMove.body.item.orbit_id)}`);
});

test('production: unchanged — the genesis still names the production host', async () => {
  const db = await fresh();
  // Production sets no BETTER_AUTH_URL (wrangler.cloud.json), so the request origin speaks.
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_ENV: 'cloud' };
  const call = apiCall(env, PROD_ORIGIN);
  const made = await call('POST', '/inbox', WORK_ITEM);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const moved = await call('POST', `/inbox/${made.body.item.id}/outcome`, { outcome: 'work' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const state = await call('GET', `/work/${moved.body.workId}`);
  assert.equal(state.body.work.genesis.url, `${PROD_ORIGIN}/inbox?item=${encodeURIComponent(made.body.item.orbit_id)}`);
});

test('a preview origin is written as itself, not as production', async () => {
  const db = await fresh();
  const preview = 'https://pr-42.orbit-preview.workers.dev';
  const call = apiCall({ ORBIT_OBJECTS_DB: db }, preview);
  const made = await call('POST', '/inbox', WORK_ITEM);
  const moved = await call('POST', `/inbox/${made.body.item.id}/outcome`, { outcome: 'work' });
  const state = await call('GET', `/work/${moved.body.workId}`);
  assert.equal(state.body.work.genesis.url, `${preview}/inbox?item=${encodeURIComponent(made.body.item.orbit_id)}`);
});
