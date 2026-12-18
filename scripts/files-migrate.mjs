#!/usr/bin/env node
// Files migration runner (card 07; ARCHITECTURE.md §3.2–§3.4).
//
// Maps legacy `obj_assets` rows (artifact images) into Orbit Files — the
// artifact's canonical folder + an orbit.file + an obj_file_versions row that
// points at the legacy bytes (no copy) + an obj_artifact_files link. Idempotent
// and additive: nothing legacy is ever deleted.
//
// Two transports:
//   HTTP  (staging / production — the same routes the worker exposes):
//     node scripts/files-migrate.mjs --url https://orbit.example --token "$ORBIT_TOKEN" [--dry-run]
//     node scripts/files-migrate.mjs --url … --token … --reconcile
//   LOCAL (a sqlite file, e.g. a `wrangler d1 export` copy, or the test shim):
//     node scripts/files-migrate.mjs --db ./orbit.sqlite [--dry-run] [--reconcile]
//
// Exit code 1 when reconcile reports drift (ok:false) so a pipeline can gate.
import { makeDbAt } from '../tests/objects/d1-shim.mjs';
import { userPrincipal } from '../worker/objects/service.ts';
import { backfillFiles, reconcileFiles, purgeFiles } from '../worker/objects/files-migrate.ts';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const url = opt('url');
const token = opt('token') || process.env.ORBIT_TOKEN || '';
const dbPath = opt('db');
const workspaceId = opt('workspace', process.env.ORBIT_WORKSPACE || 'ws_ken');
const dryRun = flag('dry-run') || flag('dryRun');
const reconcile = flag('reconcile');
const purge = flag('purge');

function out(label, body) {
  process.stdout.write(`${label}\n${JSON.stringify(body, null, 2)}\n`);
}

async function http(method, path, body) {
  if (!url) throw new Error('--url is required for the HTTP transport');
  if (!token) throw new Error('--token (or ORBIT_TOKEN) is required for the HTTP transport');
  const res = await fetch(`${url.replace(/\/$/, '')}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON error body */ }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return parsed;
}

async function main() {
  if (url) {
    if (reconcile) return out('reconcile', await http('GET', '/migrate/files/reconcile'));
    if (purge) {
      // Retention is destructive and human-gated; the route refuses agent tokens.
      return out('purge', await http('POST', `/migrate/files/purge${dryRun ? '?dryRun=1' : ''}`, {}));
    }
    return out('backfill', await http('POST', `/migrate/files${dryRun ? '?dryRun=1' : ''}`, {}));
  }
  if (!dbPath) {
    process.stderr.write('usage: files-migrate.mjs (--url URL --token TOKEN | --db FILE) [--dry-run] [--reconcile] [--purge]\n');
    process.exit(2);
  }
  const db = makeDbAt(dbPath);
  const principal = userPrincipal(workspaceId);
  if (reconcile) {
    const result = await reconcileFiles(db, principal);
    out('reconcile', result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (purge) return out('purge', await purgeFiles(db, principal, {}, { dryRun }));
  out('backfill', await backfillFiles(db, principal, { dryRun }));
}

main().catch((e) => {
  process.stderr.write(`files-migrate: ${e.message}\n`);
  process.exit(1);
});
