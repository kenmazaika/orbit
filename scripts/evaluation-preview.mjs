#!/usr/bin/env node
// Local preview for the blind evaluation grading view.
//
// Serves the real React build (react/dist) plus the real /api/v1 object handler over
// the node:sqlite D1 shim. Nothing is mocked: the page reads /evaluation/status,
// /evaluation/pending and /evaluation/tags through the same router a deployment uses,
// and a grade written from the browser is persisted in the shim and read back on
// reload.
//
// Usage:
//   node scripts/evaluation-preview.mjs --port 4191
//
// The seed enables the workspace gate explicitly (the gate is off by default), imports
// one batch with three individual examples and one pair, and deliberately gives the
// variants recognisable-but-secret identities so a screenshot can prove the grading
// surface never renders them.

import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal, ensureWorkspace, createObject, createRevision } from '../worker/objects/service.ts';
import { setEvaluationEnabled, createEvaluationBatch, submitEvaluationItem, submitEvaluationPair } from '../worker/objects/evaluation.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const WS = 'ws_ken';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const port = Number(arg('port', '4191'));
const origin = `http://127.0.0.1:${port}`;

const db = makeDb();
const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: 'preview-token' };
const principal = userPrincipal(WS);

const HASH = `sha256:${'a'.repeat(64)}`;
const provenance = (variant) => ({
  schema: 'orbit.provenance/v1',
  workflow_definition_id: 'wfdef_preview-strategist',
  installation_id: `wfinst_${'b'.repeat(32)}`,
  execution_id: variant === 'candidate' ? 'wfexec_ca11ed0001' : 'wfexec_ba5e0001',
  skill_version: '1.0.0',
  skill_content_hash: HASH,
  runtime: { kind: 'openclaw', adapter_version: null, model: 'preview/model-SECRET', provider: 'preview' },
  generated_at: '2026-12-05T18:22:04.118Z',
  source_refs: [],
  dataset_classification: { origin: 'experimental', label_kind: 'unknown' },
});

const INDIVIDUAL = [
  `## Next move

The pricing page is the bottleneck: three of the four churned accounts we read
mentioned it before anything else. Ship the comparison table first and leave the
onboarding rewrite for the next pass.`,
  `## Next move

Nothing in this week's scan clears the bar for a meeting. Warehouse pricing moved less
than a rounding error and the buying-cycle change is one loud account, not a trend.`,
  `## Next move

The support export shows the same request eleven times: a bulk re-tag that keeps the
revision history. It is a small feature with a clear owner and no dependency on the
platform migration.`,
];

const PAIR_LEFT = `## Draft reply

Thanks for the detail. I can commit to the bulk re-tag this month if we keep it to
existing fields; new fields would need the migration first.`;
const PAIR_RIGHT = `## Draft reply

This is a good idea and we should do it soon. I'll follow up after the migration.`;

async function revision(name, text, variant) {
  const object = await createObject(db, principal, { kind: 'orbit.artifact', title: name, externalId: name });
  const created = await createRevision(db, principal, object.id, {
    content: text, source: 'workflow', provenance: provenance(variant), requireProvenance: true,
  });
  if (!created.revision) throw new Error(`revision failed: ${JSON.stringify(created)}`);
  return created.revision;
}

async function seed() {
  await ensureWorkspace(db, { id: WS, slug: 'ken', name: 'Personal' });
  await setEvaluationEnabled(db, WS, true);

  const batch = await createEvaluationBatch(db, principal, {
    clientBatchId: 'preview-rsi-v1',
    experimentId: 'exp_preview_strategist',
    name: 'Strategist next-move replay',
    origin: 'experimental',
    splitStrategy: 'explicit',
    holdoutLocked: true,
    blind: true,
  });
  if (batch.error) throw new Error(`batch: ${batch.error}`);
  const batchId = batch.batch.id || batch.batch.batch_id;

  const items = [];
  for (const [index, text] of INDIVIDUAL.entries()) {
    const rev = await revision(`preview/individual-${index + 1}`, text, index === 0 ? 'candidate' : 'baseline');
    const made = await submitEvaluationItem(db, principal, batchId, {
      clientItemId: `individual-${index + 1}`,
      outputRevisionId: rev.id,
      groupId: `g_ind_${index + 1}`,
      variantId: index === 0 ? 'candidate' : 'baseline',
    });
    if (made.error) throw new Error(`item: ${made.error}`);
    items.push(made.item.id);
  }

  const left = await revision('preview/pair-candidate', PAIR_LEFT, 'candidate');
  const right = await revision('preview/pair-baseline', PAIR_RIGHT, 'baseline');
  const a = await submitEvaluationItem(db, principal, batchId, {
    clientItemId: 'pair-a', outputRevisionId: left.id, groupId: 'g_pair', variantId: 'candidate',
  });
  const b = await submitEvaluationItem(db, principal, batchId, {
    clientItemId: 'pair-b', outputRevisionId: right.id, groupId: 'g_pair', variantId: 'baseline',
  });
  const pair = await submitEvaluationPair(db, principal, batchId, {
    clientPairId: 'pair-1', itemAId: a.item.id, itemBId: b.item.id, groupId: 'g_pair',
    orderSeed: 'preview-stable-order',
  });
  if (pair.error) throw new Error(`pair: ${pair.error}`);

  return { workspace: WS, batchId, items, pairId: pair.pair.id };
}

const seeded = await seed();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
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
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (url.pathname === '/__preview') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ port, seeded }));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`preview error: ${e.stack || e.message}`);
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`evaluation preview ${origin}\n`);
});
