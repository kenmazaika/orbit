// Self-hosted readiness regression.
//
// The shared core worker is what a self-hosted install runs (worker/react-prod.js
// and the legacy shells all delegate to handleObjectsApi). Before this change that
// worker had no /connections/readiness route, so a real bridge's POST returned 404,
// the report was never stored, and the welcome page could never say "verified" on
// the self-hosted edition. These assertions are the guard that closes that gap.
//
// Run: node --test tests/objects/readiness.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './d1-shim.mjs';
import { handleObjectsApi } from '../../worker/objects/api.ts';
import { readReadiness, onboardingPayload } from '../../worker/objects/readiness.ts';

const BRIDGE_TOKEN = 'selfhosted-bridge-token';
const WS = 'ws_ken';
const BASE = 'https://selfhost.test';

const envFor = (db) => ({
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: BRIDGE_TOKEN,
  ORBIT_STORAGE_ARTIFACTS: 'objects',
});

function request(db, path, { method = 'GET', body, token, authed = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const url = new URL(BASE + '/api/v1' + path);
  return handleObjectsApi(
    new Request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    envFor(db), url, { authed },
  );
}

function report(overrides = {}) {
  return {
    at: new Date().toISOString(),
    install: 'service',
    install_detail: { supervisor: 'systemd-user', linger: true, reboot_verified: true },
    workflows: 4,
    checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
    ...overrides,
  };
}

test('a self-hosted bridge POST is stored, not 404d', async () => {
  const db = makeDb();
  const res = await request(db, '/connections/readiness', {
    method: 'POST', token: BRIDGE_TOKEN, body: report(),
  });
  assert.equal(res.status, 200, 'the shared worker must answer the readiness POST');
  const saved = await res.json();
  assert.equal(saved.ok, true);
  assert.equal(saved.state, 'ready');

  // The state is readable back from storage, not just echoed.
  const stored = await readReadiness(db, 'openclaw');
  assert.equal(stored.checks.orbit_api, true);
  assert.equal(stored.checks.agent_reply, true);
  assert.equal(stored.workflows, 4);
  assert.equal(stored.installDetail.supervisor, 'systemd-user');
});

test('GET /onboarding shows the self-hosted bridge as verified', async () => {
  const db = makeDb();
  await request(db, '/connections/readiness', { method: 'POST', token: BRIDGE_TOKEN, body: report() });

  // A human page load carries the password cookie (ctx.authed); there is no bearer.
  const res = await request(db, '/onboarding', { authed: true });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.connected, true);
  assert.equal(payload.hasRunnerKey, true);
  assert.equal(payload.readiness.state, 'ready', 'Orbit must show verified, not unverified');
  assert.deepEqual(payload.readiness.claims, { connected: true, communication: true, capabilities: true });
  assert.equal(payload.readiness.runner.name, 'Orbit bridge');
});

test('a fresh install is awaiting, not claimed as connected', async () => {
  const db = makeDb();
  const payload = await onboardingPayload(db, WS);
  assert.equal(payload.connected, false);
  assert.equal(payload.readiness.state, 'none');
});

test('an agent that authenticated but never reported is unverified, not ready', async () => {
  const db = makeDb();
  // Any authenticated call records liveness; GET /agent/actions is not part of this
  // test's route set, so post a readiness-shaped request with a missing report body.
  const res = await request(db, '/connections/readiness', {
    method: 'POST', token: BRIDGE_TOKEN, body: { checks: { orbit_api: { ok: true } } },
  });
  assert.equal(res.status, 400, 'a malformed report is refused');
  assert.equal(await readReadiness(db, 'openclaw'), null);

  const payload = await onboardingPayload(db, WS);
  assert.equal(payload.connected, true, 'the bridge authenticated');
  assert.equal(payload.readiness.state, 'unverified', 'liveness is not a round trip');
});

test('a malformed report is refused and never becomes a claim', async () => {
  const db = makeDb();
  const res = await request(db, '/connections/readiness', {
    method: 'POST', token: BRIDGE_TOKEN,
    body: { checks: { orbit_api: { ok: true } } },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_report');
});

test('a human session cannot write readiness', async () => {
  const db = makeDb();
  const res = await request(db, '/connections/readiness', { method: 'POST', authed: true, body: report() });
  assert.equal(res.status, 403);
});

test('readiness reports the metrics capability handshake (M-11) and defaults it to unknown', async () => {
  const db = makeDb();
  // An older bridge sends neither field: unknown, never assumed supported.
  await request(db, '/connections/readiness', { method: 'POST', token: BRIDGE_TOKEN, body: report() });
  let payload = await onboardingPayload(db, WS);
  assert.equal(payload.readiness.metricsSupport, null);
  assert.equal(payload.readiness.cliVersion, null);

  // A bridge that checked its CLI reports both; the welcome payload repeats them.
  await request(db, '/connections/readiness', {
    method: 'POST', token: BRIDGE_TOKEN,
    body: report({ metrics_support: true, cli_version: '0.4.2' }),
  });
  payload = await onboardingPayload(db, WS);
  assert.equal(payload.readiness.metricsSupport, true);
  assert.equal(payload.readiness.cliVersion, '0.4.2');

  // A CLI that predates the metrics commands says so, so /tracking/new can hide the form.
  await request(db, '/connections/readiness', {
    method: 'POST', token: BRIDGE_TOKEN,
    body: report({ checks: { orbit_api: { ok: true }, agent_reply: { ok: true }, metrics: { ok: false, cli_version: '0.3.9' } } }),
  });
  payload = await onboardingPayload(db, WS);
  assert.equal(payload.readiness.metricsSupport, false);
  assert.equal(payload.readiness.cliVersion, '0.3.9');

  // A version string is sanitized to a short token (never free text).
  await request(db, '/connections/readiness', {
    method: 'POST', token: BRIDGE_TOKEN,
    body: report({ metrics_support: true, cli_version: '<script>alert(1)</script>' }),
  });
  payload = await onboardingPayload(db, WS);
  assert.equal(payload.readiness.cliVersion, null);
});

test('readiness is not readable without authentication', async () => {
  const db = makeDb();
  const res = await request(db, '/onboarding', { authed: false });
  assert.equal(res.status, 401);
});
