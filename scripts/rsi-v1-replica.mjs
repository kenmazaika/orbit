#!/usr/bin/env node
// Serve the real Orbit object API over a D1-shaped SQLite file, for a faithful
// local rendering of an imported workspace.
//
// This is the "replica" used to verify the RSI v1 import: the database is a
// `wrangler d1 export --remote` copy of production with migration 0022 applied, so
// the workspace, its organic objects and its identities are the production ones.
// The only thing this process changes in that copy is the evaluation feature gate,
// and only when --enable-evaluation is passed explicitly (it stands in for the owner
// turning the switch on in Settings).
//
// Usage:
//   node scripts/rsi-v1-replica.mjs --db <replica.db> --workspace ws_ken_cloud --port 4192 --enable-evaluation

import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeDbAt } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal } from '../worker/objects/service.ts';
import { evaluationEnabled, setEvaluationEnabled, evaluationSummary } from '../worker/objects/evaluation.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const port = Number(arg('port', '4192'));
const dbPath = arg('db');
const workspace = arg('workspace', 'ws_ken_cloud');
if (!dbPath) throw new Error('--db is required');

const db = makeDbAt(dbPath);
const row = await db.prepare('SELECT id, slug, name FROM obj_workspaces WHERE id = ?').bind(workspace).first();
if (!row) throw new Error(`workspace ${workspace} not in ${dbPath}`);
const owner = await db.prepare(`
  SELECT u.email, u.name, m.role FROM obj_workspace_members m JOIN obj_users u ON u.id = m.user_id
   WHERE m.workspace_id = ? AND m.role = 'owner'`).bind(workspace).first();

if (flag('enable-evaluation')) await setEvaluationEnabled(db, workspace, true);
const gate = await evaluationEnabled(db, workspace);
const principal = userPrincipal(workspace);
const summary = gate ? await evaluationSummary(db, principal) : null;

const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };
const origin = `http://127.0.0.1:${port}`;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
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
      const response = await handleObjectsApi(request, env, url, { authed: true, principal });
      if (!response) { res.writeHead(404).end(); return; }
      const headers = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (url.pathname === '/__replica') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        workspace: row, owner: owner?.email || null, evaluation_enabled: gate,
        evaluation: summary ? summary.counts : null, batches: summary ? summary.batches : [],
      }));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`replica error: ${error.stack || error.message}`);
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`rsi-v1 replica ${origin} workspace=${row.id} owner=${owner?.email || 'unknown'} evaluation=${gate}\n`);
});
