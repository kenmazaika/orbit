#!/usr/bin/env node
// Local full-stack Orbit for integration acceptance.
//
// Serves the built product (react/dist) and the REAL /api/v1 object handler over a
// file-backed SQLite D1 shim, so a browser and a real connected agent (bridge in a
// VM) exercise the same routes a deployment mounts. It is a development stack, not
// a deployment: no Cloudflare, no email, and the human side is a single seeded
// workspace (there is no sign-in).
//
// Usage:
//   node scripts/journey-stack.mjs --port 4400 --db /tmp/orbit-journey.sqlite \
//     --runner hermes --runner-name Hermes --token <bridge-token>
//
// Browser requests (no Authorization) are the workspace user; bearer requests are
// the agent. That is the same split worker/objects/api.ts makes in production.

import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { wrapDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal, ensureWorkspace } from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const PORT = Number(arg('port', '4400'));
const DB_PATH = arg('db', join('/tmp', `orbit-journey-${process.pid}.sqlite`));
const RUNNER_ID = arg('runner', 'hermes');
const RUNNER_NAME = arg('runner-name', 'Hermes');
const TOKEN = arg('token', 'journey-bridge-token');
const WS = 'ws_ken';

const MIGRATIONS = [
  '0001_objects_core.sql', '0002_artifacts.sql', '0003_inbox.sql', '0004_dispatches.sql',
  '0005_image_roles.sql', '0006_action_lifecycle.sql', '0007_masthead_publication.sql',
  '0018_workflows.sql', '0019_early_access.sql', '0020_workflow_result_kind.sql',
  '0021_runner_activity.sql', '0022_workflow_provenance.sql',
  '0023_artifact_conversation.sql', '0024_inbox_outcomes.sql',
];

mkdirSync(dirname(DB_PATH), { recursive: true });
const raw = new DatabaseSync(DB_PATH);
raw.exec('PRAGMA foreign_keys = OFF');
const already = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='obj_meta'").get();
const version = already ? raw.prepare("SELECT v FROM obj_meta WHERE k='schema_version'").get() : null;
if (!version) {
  raw.exec(readFileSync(join(ROOT, 'schema.sql'), 'utf8'));
  raw.exec(readFileSync(join(ROOT, 'poc/artifact-review/schema.sql'), 'utf8'));
  for (const file of MIGRATIONS) raw.exec(readFileSync(join(ROOT, 'migrations/objects', file), 'utf8'));
}
const db = wrapDb(raw);

const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
raw.prepare(`INSERT INTO obj_api_tokens (id, workspace_id, name, token_hash, scopes, created_at)
             VALUES (?, ?, ?, ?, 'agent,artifacts', ?)
             ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, name = excluded.name, revoked_at = NULL`)
  .run(RUNNER_ID, WS, RUNNER_NAME, tokenHash, new Date().toISOString());
await ensureWorkspace(db);

if (!existsSync(join(DIST, 'index.html'))) {
  console.error(`no build at ${DIST}; run: npm --prefix react run build`);
  process.exit(2);
}

const env = {
  ORBIT_OBJECTS_DB: db,
  ORBIT_STORAGE_ARTIFACTS: 'objects',
  ORBIT_ARTIFACT_ROOT: join(dirname(DB_PATH), 'artifacts'),
  ORBIT_JOURNEY_STACK: '1',
};
mkdirSync(env.ORBIT_ARTIFACT_ROOT, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.webp': 'image/webp',
};

function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  let file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) { res.writeHead(403).end('forbidden'); return; }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(readFileSync(file));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `127.0.0.1:${PORT}`}`);
    if (url.pathname === '/__journey/status') {
      const rows = raw.prepare(`SELECT id, workflow_definition_id, runner_id, status, desired_json, observed_json, updated_at
                                FROM obj_workflow_installations WHERE workspace_id = ? ORDER BY created_at`).all(WS);
      const body = {
        db: DB_PATH, runner: RUNNER_ID,
        installations: rows.map((r) => ({
          id: r.id, definition: r.workflow_definition_id, runner: r.runner_id, status: r.status,
          desired: JSON.parse(r.desired_json || '{}'), observed: JSON.parse(r.observed_json || '{}'),
          updatedAt: r.updated_at,
        })),
        counts: {
          inbox: raw.prepare("SELECT COUNT(*) n FROM obj_objects WHERE workspace_id=? AND kind='orbit.decision' AND deleted_at IS NULL").get(WS).n,
          dispatch: raw.prepare("SELECT COUNT(*) n FROM obj_objects WHERE workspace_id=? AND kind='orbit.dispatch' AND deleted_at IS NULL").get(WS).n,
          work: raw.prepare("SELECT COUNT(*) n FROM obj_objects WHERE workspace_id=? AND kind='work' AND deleted_at IS NULL").get(WS).n,
          artifacts: raw.prepare("SELECT COUNT(*) n FROM obj_objects WHERE workspace_id=? AND kind='orbit.artifact' AND deleted_at IS NULL").get(WS).n,
          actions: raw.prepare("SELECT status, COUNT(*) n FROM obj_agent_actions WHERE workspace_id=? GROUP BY status").all(WS),
        },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method, headers: req.headers,
        ...(body ? { body, duplex: 'half' } : {}),
      });
      // Bearer requests authenticate as the agent; everything else is the workspace user.
      const hasBearer = Boolean(req.headers.authorization);
      const ctx = hasBearer ? { authed: false } : { authed: true, principal: userPrincipal(WS) };
      const response = await handleObjectsApi(request, env, url, ctx);
      if (!response) { res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_found' })); return; }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`journey stack error: ${e.stack || e.message}`);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write(JSON.stringify({ ok: true, base: `http://0.0.0.0:${PORT}`, db: DB_PATH, runner: RUNNER_ID }) + '\n');
});
