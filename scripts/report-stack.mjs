#!/usr/bin/env node
// Daily Report review/test stack: the built React app + the REAL /api/v1 object
// handler over the node:sqlite D1 shim, with report objects seeded from the
// structured fixtures and two legacy Markdown-only dispatches.
//
// This is a test/review instrument, not a deployment: no Cloudflare, no email,
// no bridge, no private data.
//
//   node scripts/report-stack.mjs --port 4430 [--mode=seeded|empty-connected|empty-disconnected] [--dist=react/dist]
//
// Modes:
//   seeded            reports + dispatch mirrors + tracked groups (default)
//   empty-connected   fresh workspace, agent connected, no reports/groups
//   empty-disconnected fresh workspace, no agent, no reports/groups
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb, seedLegacy } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal, ensureWorkspace } from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const port = Number(arg('port', '4430'));
const mode = arg('mode', 'seeded');
const origin = `http://127.0.0.1:${port}`;
const WS = 'ws_ken';
const DIST = arg('dist', join(ROOT, 'react', 'dist'));

const db = makeDb();
seedLegacy(db);
await ensureWorkspace(db);
const principal = userPrincipal(WS);
const env = { ORBIT_OBJECTS_DB: db, ORBIT_ARTIFACTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };
const nowIso = new Date().toISOString();

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  const url = new URL(origin + '/api/v1' + path);
  const request = new Request(url, {
    method, headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handleObjectsApi(request, env, url, { authed: true, principal });
  const parsed = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

function insertReport(report, status = 'finalized') {
  const date = report.report_date;
  const createdAt = report.generated_at || nowIso;
  db.raw.prepare(`INSERT INTO obj_objects
      (id, workspace_id, kind, external_id, slug, title, status, data_json, created_at, updated_at, created_by, legacy_table)
      VALUES (?, ?, 'orbit.daily_report', ?, ?, ?, ?, ?, ?, ?, 'report-stack', NULL)`)
    .run(`rpt_${date}`, WS, `rpt_${date}`, date, report.headline || 'Morning report', status,
      JSON.stringify(report), createdAt, createdAt);
}

const seeded = { reports: [], dispatches: [], groups: [] };

if (mode === 'seeded') {
  const fixtures = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/report-cases.json'), 'utf8'));
  const clone = (name, overrides = {}) => ({ ...JSON.parse(JSON.stringify(fixtures.cases[name])), ...overrides });

  insertReport(clone('full'));
  insertReport(clone('partial', { report_date: '2026-12-27', generated_at: '2026-12-27T15:00:04Z', finalized_at: '2026-12-27T15:00:04Z' }));
  insertReport(clone('failed_stale', { report_date: '2026-12-26', generated_at: '2026-12-26T15:00:04Z', finalized_at: '2026-12-26T15:00:04Z' }));
  insertReport(clone('needs_access', { report_date: '2026-12-25', generated_at: '2026-12-25T15:00:04Z', finalized_at: '2026-12-25T15:00:04Z' }));
  insertReport(clone('setting_up', { report_date: '2026-12-24', generated_at: '2026-12-24T15:00:04Z', finalized_at: '2026-12-24T15:00:04Z' }));
  insertReport(clone('states', { report_date: '2026-12-23', generated_at: '2026-12-23T15:00:04Z', finalized_at: '2026-12-23T15:00:04Z' }));
  // Migrated production shape: glance [] + all glance flags false + health-count summary.
  insertReport(clone('migrated'));
  insertReport(clone('historical'));
  seeded.reports = ['2026-12-28', '2026-12-27', '2026-12-26', '2026-12-25', '2026-12-24', '2026-12-23', '2026-12-20', '2026-12-10'];

  // A Daily report dispatch (the Feed row) whose date has a structured report.
  const fullMirror = {
    slug: '2026-12-28', title: 'Morning report',
    summary: fixtures.cases.full.summary,
    content: '# Morning report\n\n## More detail\n\n- **Blog users**: 318 (as of Dec 28) · vs prior 28 days: 324\n',
    tags: ['Daily report'], minutes: 2,
  };
  await api('/dispatches', { method: 'POST', body: fullMirror });
  await api('/dispatches/2026-12-28/publish', { method: 'POST', body: { published_at: '2026-12-28T15:00:04Z' } });
  seeded.dispatches.push('2026-12-28');

  // A non-report dispatch that must keep the Markdown article renderer.
  const curiosity = {
    slug: 'curiosity-2026-12-28', title: 'What changed in newsletter tools this week',
    summary: 'A short research note.',
    content: '## What we found\n\n- A plain Markdown dispatch.\n',
    tags: ['Curiosity'], minutes: 1,
  };
  await api('/dispatches', { method: 'POST', body: curiosity });
  await api('/dispatches/curiosity-2026-12-28/publish', { method: 'POST', body: { published_at: '2026-12-28T16:00:00Z' } });
  seeded.dispatches.push('curiosity-2026-12-28');

  // Legacy Markdown-only dispatches (no daily_report object exists for them).
  const legacy = [
    {
      slug: '2026-12-15', title: 'Morning report',
      summary: 'Legacy Markdown dispatch for a day before the structured report.',
      content: '## At a glance\n\nLegacy Markdown body renders byte-for-byte as before.\n\n- Blog users: 290\n- New subscribers: 1\n',
      tags: ['Daily report'],
    },
    {
      slug: 'legacy-morning', title: 'Legacy morning dispatch',
      summary: 'An old slug that is not a date.',
      content: 'Old Markdown report content.\n\n| Metric | Value |\n|---|---|\n| Followers | 1,200 |\n',
      tags: ['Daily report'],
    },
  ];
  for (const d of legacy) {
    await api('/dispatches', { method: 'POST', body: d });
    await api(`/dispatches/${d.slug}/publish`, { method: 'POST', body: { published_at: '2026-12-15T15:00:00Z' } });
    seeded.dispatches.push(d.slug);
  }

  // Two tracked groups for the Tracking nav entry.
  for (const [title, purpose] of [['Blog traffic', 'How the blog is doing'], ['Newsletter', 'Subscribers and open rate']]) {
    const made = await api('/metrics/groups', { method: 'POST', body: { title, purpose } });
    seeded.groups.push(made.group.id);
  }

  // Agent connected: a live runner activity row.
  db.raw.prepare(`INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(runner_id) DO UPDATE SET last_used_at = excluded.last_used_at`)
    .run('run_report_stack', WS, 'Report stack', nowIso);
} else if (mode === 'empty-connected') {
  db.raw.prepare(`INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(runner_id) DO UPDATE SET last_used_at = excluded.last_used_at`)
    .run('run_report_stack', WS, 'Report stack', nowIso);
}

// Test-only extra report shapes: --extra long-preview adds the live Book group's
// long group preview (wraps on whole words, never cut mid-word).
if (arg('extra', '') === 'long-preview') {
  const fixtures = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/report-cases.json'), 'utf8'));
  const longPreview = JSON.parse(JSON.stringify(fixtures.cases.migrated));
  longPreview.report_date = '2025-01-05';
  longPreview.generated_at = '2025-01-05T15:00:04Z';
  longPreview.finalized_at = '2025-01-05T15:00:04Z';
  longPreview.groups[0].preview = '$3.03 reported last payment · as of Dec 29';
  insertReport(longPreview);
}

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
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end('forbidden'); return; }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(readFileSync(file));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname === '/__report') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode, seeded }));
      return;
    }
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method, headers: req.headers, ...(body ? { body, duplex: 'half' } : {}),
      });
      const response = await handleObjectsApi(request, env, url, { authed: true, principal });
      if (!response) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`report stack error: ${e.stack || e.message}`);
  }
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ ok: true, mode, origin, seeded }) + '\n');
});
