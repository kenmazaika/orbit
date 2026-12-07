#!/usr/bin/env node
// Local preview for the Workflows surfaces.
//
// Serves react/dist plus the real /api/v1 object handler over the node:sqlite
// D1 shim, so screenshots show the implemented product reading persisted state
// through the same routes a deployment uses. No network, no Cloudflare, no live
// agent.
//
// Usage:
//   node scripts/workflows-preview.mjs --scenario full  --port 4187
//   node scripts/workflows-preview.mjs --scenario empty --port 4188
//
// The `full` scenario seeds:
//   Personal Strategist · active (verified skill + enabled native schedule)
//   Quick Wins          · diverged (native cron differs from the request)
//   Papercut Finder     · paused (native schedule confirmed disabled)
//   Curiosity Loop      · left uninstalled, so discovery has a Set up action
//
// The agent token is a fixed local value. The preview never contacts a real
// bridge; evidence is posted through the same verify endpoint a bridge uses.

import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal } from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const TOKEN = 'preview-bridge-token';
const WS = 'ws_ken';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const scenario = arg('scenario', 'full');
const port = Number(arg('port', '4187'));
const origin = `http://127.0.0.1:${port}`;

const db = makeDb();
const env = {
  ORBIT_OBJECTS_DB: db,
  ORBIT_ARTIFACT_BRIDGE_TOKEN: TOKEN,
  ORBIT_STORAGE_ARTIFACTS: 'objects',
};

async function api(path, { method = 'GET', body, token, authed = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const url = new URL(origin + '/api/v1' + path);
  const request = new Request(url, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handleObjectsApi(request, env, url, { authed, principal: userPrincipal(WS) });
  let parsed = null;
  try { parsed = await res.clone().json(); } catch { /* empty */ }
  return { status: res.status, body: parsed };
}

function ensureStatus(res, what) {
  if (res.status >= 300) throw new Error(`${what} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

function iso(offsetMs) { return new Date(Date.now() + offsetMs).toISOString(); }

async function seed() {
  // The agent authenticates once; that request is the liveness evidence the
  // human setup flow checks. It also creates the workspace row.
  ensureStatus(await api('/workflow-installations', { token: TOKEN }), 'agent connect');

  // A readiness report so the welcome page renders its connected state (and
  // therefore the recurring-work entry point) in the preview.
  ensureStatus(await api('/connections/readiness', {
    method: 'POST', token: TOKEN,
    body: {
      at: new Date().toISOString(),
      install: 'service',
      install_detail: { supervisor: 'systemd-user', linger: true, reboot_verified: true },
      workflows: 4,
      checks: { orbit_api: { ok: true }, agent_reply: { ok: true } },
    },
  }), 'readiness');

  for (const [skill, workflow, label, result] of [
    ['personal-strategist', 'explore', 'Personal Strategist', 'other'],
    ['curiosity-loop', 'explore', 'Curiosity Loop', 'other'],
    ['quick-wins', 'explore', 'Quick Wins', 'other'],
    ['papercut-finder', 'explore', 'Papercut Finder', 'other'],
  ]) {
    db.raw.prepare(`INSERT INTO obj_workflows
      (workspace_id, skill, workflow, label, description, path, result_kind, active, synced_at, version, content_hash)
      VALUES (?, ?, ?, ?, '', '', ?, 1, ?, '1.0.0', ?)`)
      .run(WS, skill, workflow, label, result, new Date().toISOString(), `sha256:preview-${skill}`);
  }
}

const nextMorning = new Date();
nextMorning.setDate(nextMorning.getDate() + 1);
nextMorning.setHours(7, 30, 0, 0);

const evidenceBase = {
  runtimeKind: 'openclaw',
  skillPresent: true,
  skillVersion: '1.0.0',
  skillContentHash: 'sha256:8f1c0d6a2b7e',
  schedulePresent: true,
  scheduleEnabled: true,
  runtimeJobId: 'cron_job_7f21',
  lastStatus: 'ok',
  lastResult: 'published',
  lastDelivery: 'delivered',
};

async function createDefinition(def, overrides = {}) {
  const created = ensureStatus(await api('/workflow-installations', {
    method: 'POST', authed: true,
    body: {
      definitionId: def, runnerId: 'openclaw', authorized: true,
      timezone: 'America/Los_Angeles', ...overrides,
    },
  }), `create ${def}`);
  return created.installation;
}

async function verify(inst, evidence) {
  return ensureStatus(await api(`/workflow-installations/${inst.id}/verify`, {
    method: 'POST', token: TOKEN, body: { ...evidenceBase, ...evidence },
  }), `verify ${inst.id}`).installation;
}

async function seedFull() {
  const strategist = await createDefinition('wfdef_personal-strategist', {
    frequency: 'daily', time: '07:30', focus: 'the launch plan and the two open hires',
  });
  await verify(strategist, {
    scheduleCron: '30 7 * * *',
    scheduleTimezone: 'America/Los_Angeles',
    nextRunAt: nextMorning.toISOString(),
    lastRunAt: iso(-24 * 3600_000),
    lastStatus: 'ok',
    lastResult: 'published',
  });

  const quickWins = await createDefinition('wfdef_quick-wins', {
    frequency: 'daily', time: '09:00',
  });
  await verify(quickWins, {
    // The native job drifted to 07:30; Orbit still wants 09:00.
    scheduleCron: '30 7 * * *',
    scheduleTimezone: 'America/Los_Angeles',
    nextRunAt: iso(12 * 3600_000),
    lastRunAt: iso(-6 * 3600_000),
    lastStatus: 'error',
    lastError: 'model provider returned 429 after 3 attempts',
    lastResult: null,
  });

  const papercut = await createDefinition('wfdef_papercut-finder', {
    frequency: 'weekly', weekday: 1, time: '09:00',
  });
  ensureStatus(await api(`/workflow-installations/${papercut.id}`, {
    method: 'PATCH', authed: true, body: { paused: true },
  }), 'pause papercut');
  await verify(papercut, {
    scheduleCron: '0 9 * * 1',
    scheduleTimezone: 'America/Los_Angeles',
    scheduleEnabled: false,
    nextRunAt: null,
    lastRunAt: iso(-3 * 24 * 3600_000),
    lastStatus: 'ok',
    lastResult: 'abstained',
    runtimeJobId: 'cron_job_91ab',
  });
}

async function seedAdopted() {
  const adoptedEvidence = {
    runtimeKind: 'openclaw', adopted: true, adoptionSchema: 'orbit.workflow_adoption/v1',
    adoptionDrift: null, skillPresent: false, skillVersion: null, skillContentHash: null,
    schedulePresent: true, scheduleEnabled: true,
    scheduleTimezone: 'America/Los_Angeles',
    lastStatus: 'ok', lastResult: 'published', lastDelivery: 'delivered',
  };
  const rows = [
    ['wfdef_personal-strategist', '7c1fb122-8dd1-491c-9993-95b1d31ff64a', 'Orbit Personal Strategist — daily', '0 3 * * *', false],
    ['wfdef_quick-wins', 'f40f7779-d706-4a6f-80b4-cde69d91c726', 'Quick Wins — daily', '0 4 * * *', false],
    ['wfdef_papercut-finder', '54431313-dac5-425e-bcb3-fd5bf7cb2df6', 'Papercut tracker — daily scan 7:40am', '40 7 * * *', false],
  ];
  for (const [definitionId, nativeJobId, jobName, cron, drift] of rows) {
    const created = ensureStatus(await api('/workflow-installations/adopt', {
      method: 'POST', authed: true,
      body: {
        definitionId, runnerId: 'openclaw', nativeJobId, jobName,
        fingerprint: `sha256:${nativeJobId.replaceAll('-', '').slice(0, 64).padEnd(64, '0')}`,
        scheduleCron: cron, timezone: 'America/Los_Angeles', authorized: true,
      },
    }), `adopt ${definitionId}`);
    await verify(created.installation, {
      ...adoptedEvidence,
      nativeJobId,
      scheduleCron: drift ? '30 6 * * *' : cron,
      adoptionDrift: drift ? 'job_changed' : null,
      nextRunAt: drift ? null : nextMorning.toISOString(),
      runtimeJobId: nativeJobId,
      lastRunAt: iso(-9 * 3600_000),
      lastStatus: drift ? 'error' : 'ok',
    });
  }
}

// `offline` is a real runtime state: no agent has ever authenticated, so no
// agent is checking in. The workspace is still readable, which is exactly what
// the library and detail pages must render honestly.
if (scenario !== 'offline') await seed();
if (scenario === 'full') await seedFull();
if (scenario === 'adopted') await seedAdopted();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) { res.writeHead(403).end('forbidden'); return; }
  let target = file;
  if (!existsSync(target) || statSync(target).isDirectory()) target = join(DIST, 'index.html');
  const ext = extname(target).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(readFileSync(target));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        ...(body ? { body, duplex: 'half' } : {}),
      });
      const response = await handleObjectsApi(request, env, url, { authed: true, principal: userPrincipal(WS) });
      if (!response) { res.writeHead(404).end(); return; }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (url.pathname === '/__preview' ) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ scenario, port, workflows: db.raw.prepare('SELECT COUNT(*) AS n FROM obj_workflow_installations').get() }));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`preview error: ${e.stack || e.message}`);
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`workflows preview [${scenario}] ${origin}\n`);
});
