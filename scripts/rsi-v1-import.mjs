#!/usr/bin/env node
// Import the closed RSI v1 experiment into one Orbit workspace as blind grading
// batches.
//
// The importer is idempotent at every level:
//   * output objects are looked up by a content external id and reused;
//   * revisions carry a deterministic id, and createRevision returns the stored row
//     when that id already exists;
//   * evaluation batches/items/pairs are keyed by client ids, and the model layer
//     answers a repeat with `duplicate: true`.
// Running the same command twice therefore creates no new rows and reports
// `duplicate` for every entity.
//
// Two transports:
//   --db <sqlite>       real worker model functions over a D1-shaped SQLite file
//                       (a `wrangler d1 export` copy of production, or the test shim)
//   --base-url <url>    the deployed HTTP API, using a human session token
//
// The workspace is never taken from the archive: it is the authenticated principal's
// workspace, and `--workspace` is only a guard that refuses to write anywhere else.
//
// Nothing here writes a label, assigns a holdout split, or mutates an existing
// object. Judge verdicts are not imported at all: they stay in the archive, so the
// grading surface has nothing to leak.

import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

import { buildManifest, loadAnchor, loadCorpus } from './rsi-v1-archive.mjs';

const ARCHIVE_DEFAULT = join(process.env.HOME || '', '.hermes', 'kanban', 'boards', 'orbit-rsi-v1');
const OUTPUT_KIND = 'orbit.result';
const ORIGIN = 'historical-import';

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) { out._.push(token); continue; }
    const name = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out.flags[name] = true;
    else { out.flags[name] = next; i += 1; }
  }
  return out;
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Deterministic id for an output object / revision derived from the content. */
const outputExternalId = (contentSha) => `rsi_v1_output_${contentSha.slice(0, 32)}`;
const outputRevisionId = (contentSha) => `rev_rsi_v1_${contentSha.slice(0, 24)}`;

function provenanceFor(side, extra) {
  return {
    schema: 'orbit.provenance/v1',
    workflow_definition_id: null,
    installation_id: null,
    execution_id: null,
    skill_version: null,
    skill_content_hash: null,
    runtime: extra.model ? { kind: 'openclaw', adapter_version: null, model: String(extra.model).slice(0, 200), provider: null } : null,
    generated_at: extra.generated_at || null,
    origin_object_id: null,
    origin_revision_id: null,
    source_refs: [{
      kind: 'local',
      ref: extra.local_ref,
      hash: `sha256:${side.sha256}`,
    }],
    local_context: {
      ref: extra.local_ref,
      hash: `sha256:${side.sha256}`,
      bytes: side.bytes,
      redacted: true,
    },
    experiment_id: extra.experiment_id,
    variant_id: side.arm,
    dataset_classification: { origin: ORIGIN, label_kind: 'unknown' },
    // Explicitly partial: an RSI loop run is not an Orbit workflow installation, so
    // workflow_definition_id / installation_id / execution_id are truthfully unknown.
    provenance_completeness: 'partial',
  };
}

function localRef(text) {
  // local: refs must be opaque ids, not paths. Build one from the study coordinates.
  const slug = text.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').replace(/-+/g, '-').replace(/(^[-/]+|[-/]+$)/g, '');
  return `local:rsi-v1/${slug}`.slice(0, 199);
}

/** Pick an order seed whose hash places the intended side on the left. */
function chooseOrderSeed(aId, bId, wantLeft = 'a', prefix = 'rsi-v1') {
  for (let attempt = 0; attempt < 512; attempt += 1) {
    const seed = `${prefix}:${attempt}`;
    const digest = sha256(`orbit.order/v1|${seed}|${aId}|${bId}`);
    const left = parseInt(digest.slice(0, 2), 16) % 2 === 0 ? aId : bId;
    const want = wantLeft === 'a' ? aId : bId;
    if (left === want) return seed;
  }
  throw new Error('could not find an order seed');
}

// ------------------------------------------------------------ db transport ---

async function dbTarget({ dbPath, workspace, expectOwner }) {
  const { makeDbAt } = await import('../tests/objects/d1-shim.mjs');
  const { userPrincipal, getObjectByExternal, createObject, createRevision, listRevisions } = await import('../worker/objects/service.ts');
  const evaluation = await import('../worker/objects/evaluation.ts');

  const db = makeDbAt(resolve(dbPath));
  const row = await db.prepare('SELECT id, slug, name FROM obj_workspaces WHERE id = ?').bind(workspace).first();
  if (!row) throw new Error(`workspace ${workspace} does not exist in ${dbPath}`);
  const owner = await db.prepare(`
    SELECT u.email, u.name, m.role FROM obj_workspace_members m JOIN obj_users u ON u.id = m.user_id
     WHERE m.workspace_id = ? AND m.role = 'owner'`).bind(workspace).first();
  if (expectOwner && (!owner || owner.email !== expectOwner)) {
    throw new Error(`workspace owner is ${owner?.email || 'unknown'}, expected ${expectOwner}`);
  }
  const principal = userPrincipal(workspace);

  return {
    kind: 'db',
    identity: { workspaceId: row.id, slug: row.slug, name: row.name, owner: owner?.email || null },
    async ensureOutput(side, extra) {
      const externalId = outputExternalId(side.sha256);
      let object = await getObjectByExternal(db, principal, OUTPUT_KIND, externalId);
      if (!object) {
        const created = await createObject(db, principal, {
          kind: OUTPUT_KIND,
          title: extra.title,
          externalId,
          data: { rsi_v1: { study: 'rsi-v1', experiment: extra.experiment_id } },
          createdBy: `human:${principal.id}`,
        });
        object = await getObjectByExternal(db, principal, OUTPUT_KIND, externalId) || created;
      }
      const revs = await listRevisions(db, principal, object.id);
      const existing = (revs || []).find((rev) => rev.content_hash === side.sha256);
      if (existing) return { objectId: object.id, revisionId: existing.id, created: false };
      const made = await createRevision(db, principal, object.id, {
        id: outputRevisionId(side.sha256),
        content: side.text,
        source: 'import',
        actor: `human:${principal.id}`,
        status: 'published',
        provenance: side.provenance,
      });
      if (made.error) throw new Error(`revision ${extra.title}: ${JSON.stringify(made)}`);
      return { objectId: object.id, revisionId: made.revision.id, created: made.duplicate !== true };
    },
    async ensureBatch(batch) {
      const made = await evaluation.createEvaluationBatch(db, principal, {
        clientBatchId: batch.client_batch_id,
        experimentId: batch.experiment_id,
        name: batch.name,
        origin: ORIGIN,
        splitStrategy: 'explicit',
        holdoutLocked: false,
        blind: true,
      });
      if (made.error) throw new Error(`batch ${batch.client_batch_id}: ${made.error}`);
      return { batchId: made.batch.id, duplicate: made.duplicate === true };
    },
    async submitItem(batchId, input) {
      const made = await evaluation.submitEvaluationItem(db, principal, batchId, input);
      if (made.error) throw new Error(`item ${input.clientItemId}: ${made.error}`);
      return { itemId: made.item.id, duplicate: made.duplicate === true };
    },
    async submitPair(batchId, input) {
      const made = await evaluation.submitEvaluationPair(db, principal, batchId, input);
      if (made.error) throw new Error(`pair ${input.clientPairId}: ${made.error}`);
      return { pairId: made.pair.id, duplicate: made.duplicate === true, leftItemId: made.pair.left_item_id, orderToken: made.pair.order_token };
    },
    async batchCounts(batchId) {
      const made = await evaluation.getEvaluationBatch(db, principal, batchId);
      if (made.error) throw new Error(`batch ${batchId}: ${made.error}`);
      return made.counts;
    },
    async pending(batchId, limit = 100) {
      const made = await evaluation.listPendingEvaluation(db, principal, { batchId, limit });
      if (made.error) throw new Error(`pending ${batchId}: ${made.error}`);
      return made;
    },
    async countsByKind() {
      const rows = await db.prepare('SELECT kind, COUNT(*) AS n FROM obj_objects WHERE workspace_id = ? AND deleted_at IS NULL GROUP BY kind').bind(workspace).all();
      return Object.fromEntries(rows.results.map((r) => [r.kind, Number(r.n)]));
    },
    async close() { /* sqlite handle is process-scoped */ },
  };
}

// ---------------------------------------------------------- http transport ---

async function httpTarget({ baseUrl, token, workspace, expectOwner }) {
  const root = baseUrl.replace(/\/$/, '');
  const call = async (method, path, body) => {
    const res = await fetch(`${root}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok) {
      const error = new Error(`${method} ${path} -> ${res.status} ${data.error || ''}`.trim());
      error.status = res.status; error.data = data;
      throw error;
    }
    return data;
  };
  const me = await call('GET', '/workspaces/current').catch(() => null);
  const identity = me?.workspace ? {
    workspaceId: me.workspace.id, slug: me.workspace.slug, name: me.workspace.name, owner: me.workspace.owner_email || null,
  } : { workspaceId: null, slug: null, name: null, owner: null };
  if (identity.workspaceId && workspace && identity.workspaceId !== workspace) {
    throw new Error(`authenticated workspace is ${identity.workspaceId}, expected ${workspace}`);
  }
  if (expectOwner && identity.owner && identity.owner !== expectOwner) {
    throw new Error(`workspace owner is ${identity.owner}, expected ${expectOwner}`);
  }
  return {
    kind: 'http',
    identity,
    async ensureOutput(side, extra) {
      const externalId = outputExternalId(side.sha256);
      const found = await call('GET', `/objects?kind=${encodeURIComponent(OUTPUT_KIND)}&limit=1&externalId=${encodeURIComponent(externalId)}`).catch(() => null);
      let objectId = found?.objects?.[0]?.id || null;
      if (!objectId) {
        const made = await call('POST', '/objects', { kind: OUTPUT_KIND, title: extra.title, externalId, data: { rsi_v1: { study: 'rsi-v1', experiment: extra.experiment_id } } });
        objectId = made.object.id;
      }
      const revs = await call('GET', `/objects/${encodeURIComponent(objectId)}/revisions`);
      const existing = (revs.revisions || []).find((rev) => rev.content_hash === side.sha256);
      if (existing) return { objectId, revisionId: existing.id, created: false };
      const made = await call('POST', `/objects/${encodeURIComponent(objectId)}/revisions`, {
        id: outputRevisionId(side.sha256), content: side.text, source: 'import', provenance: side.provenance,
      });
      return { objectId, revisionId: made.revision.id, created: made.duplicate !== true };
    },
    async ensureBatch(batch) {
      const made = await call('POST', '/evaluation/batches', {
        clientBatchId: batch.client_batch_id, experimentId: batch.experiment_id, name: batch.name,
        origin: ORIGIN, splitStrategy: 'explicit', holdoutLocked: false, blind: true,
      });
      return { batchId: made.batch_id, duplicate: made.duplicate === true };
    },
    async submitItem(batchId, input) {
      const made = await call('POST', `/evaluation/batches/${encodeURIComponent(batchId)}/items`, input);
      return { itemId: made.item_id, duplicate: made.duplicate === true };
    },
    async submitPair(batchId, input) {
      const made = await call('POST', `/evaluation/batches/${encodeURIComponent(batchId)}/pairs`, input);
      return { pairId: made.pair_id, duplicate: made.duplicate === true, leftItemId: made.pair.left_item_id, orderToken: made.pair.order_token };
    },
    async batchCounts(batchId) {
      const made = await call('GET', `/evaluation/batches/${encodeURIComponent(batchId)}`);
      return made.counts;
    },
    async pending(batchId, limit = 100) {
      return call('GET', `/evaluation/pending?batch_id=${encodeURIComponent(batchId)}&limit=${limit}`);
    },
    async countsByKind() { return null; },
    async close() {},
  };
}

// ------------------------------------------------------------------- import ---

/** One pass over the manifest. Returns per-entity created/duplicate counts. */
async function importManifest(target, manifest, { dryRun = false } = {}) {
  const report = { batches: [], created: { objects: 0, revisions: 0, batches: 0, items: 0, pairs: 0 }, duplicates: { objects: 0, revisions: 0, batches: 0, items: 0, pairs: 0 }, order: [] };
  const objectCache = new Map();

  for (const batch of manifest.batches) {
    const entry = { client_batch_id: batch.client_batch_id, kind: batch.kind, pairs: batch.pairs.length, items: 0, batch_id: null, order: [] };
    if (dryRun) { report.batches.push(entry); continue; }
    const madeBatch = await target.ensureBatch(batch);
    entry.batch_id = madeBatch.batchId;
    if (madeBatch.duplicate) report.duplicates.batches += 1; else report.created.batches += 1;

    for (const pair of batch.pairs) {
      const sides = [['a', pair.a], ['b', pair.b]];
      const itemIds = {};
      for (const [position, side] of sides) {
        const extra = {
          title: `RSI v1 output · ${pair.loop || 'anchor'} · ${pair.case_id || pair.pair_id} · ${side.sha256.slice(0, 8)}`,
          experiment_id: batch.experiment_id,
          model: side.model || null,
          generated_at: side.created_at || null,
          local_ref: pair.kind === 'anchor'
            ? localRef(`anchor/${pair.pair_id}/${position}`)
            : localRef(`${pair.loop}/${pair.generation}/${pair.case_id}/${position}`),
        };
        side.provenance = provenanceFor(side, extra);
        const cacheKey = side.sha256;
        let output = objectCache.get(cacheKey);
        if (!output) {
          output = await target.ensureOutput(side, extra);
          objectCache.set(cacheKey, output);
          if (output.created) report.created.revisions += 1; else report.duplicates.revisions += 1;
          if (output.created) report.created.objects += 1; else report.duplicates.objects += 1;
        }
        const item = await target.submitItem(entry.batch_id, {
          clientItemId: `${pair.id}/${position}`.replace(/^[^:]+:/, ''),
          groupId: pair.group_id || `${batch.client_batch_id}:${pair.id}`,
          variantId: side.arm,
          outputRevisionId: output.revisionId,
          datasetClassification: {
            origin: ORIGIN,
            split: 'unassigned',
            group_id: pair.group_id || `${batch.client_batch_id}:${pair.id}`,
          },
        });
        if (item.duplicate) report.duplicates.items += 1; else report.created.items += 1;
        entry.items += 1;
        itemIds[position] = item.itemId;
      }

      const wantsLeft = pair.left === 'a' ? 'a' : pair.left === 'b' ? 'b' : null;
      const orderSeed = wantsLeft
        ? chooseOrderSeed(itemIds.a, itemIds.b, wantsLeft, `rsi-v1-${pair.pair_id || pair.case_id}`)
        : null;
      const madePair = await target.submitPair(entry.batch_id, {
        clientPairId: pair.pair_id || `${pair.loop}:${pair.generation}:${pair.case_id}`,
        itemAId: itemIds.a,
        itemBId: itemIds.b,
        groupId: pair.group_id || `${batch.client_batch_id}:${pair.id}`,
        orderSeed,
      });
      if (madePair.duplicate) report.duplicates.pairs += 1; else report.created.pairs += 1;
      entry.order.push({
        pair: pair.pair_id || `${pair.loop}:${pair.generation}:${pair.case_id}`,
        pair_id: madePair.pairId,
        order_seed: orderSeed,
        left_is_packet_side: wantsLeft,
      });
      report.order.push(entry.order[entry.order.length - 1]);
    }
    report.batches.push(entry);
  }
  return report;
}

/** Blind-projection audit: the pending payload must not name any arm. */
function auditBlind(pending) {
  const text = JSON.stringify(pending);
  const forbidden = ['"variant_id"', '"variantId"', '"baseline"', '"candidate"', '"accepted"', '"rejected"', '"model"', '"execution_id"', '"item_a_id"', '"item_b_id"', '"order_seed"'];
  const leaked = forbidden.filter((needle) => text.includes(needle));
  return { clean: leaked.length === 0, leaked, bytes: text.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const f = args.flags;
  const archive = resolve(f.archive || ARCHIVE_DEFAULT);
  const which = String(f.batch || 'all');
  const dbPath = f.db ? resolve(String(f.db)) : null;
  const baseUrl = f['base-url'] ? String(f['base-url']) : null;
  const token = f.token ? String(f.token) : process.env.ORBIT_TOKEN;
  const workspace = f.workspace ? String(f.workspace) : null;
  const expectOwner = f['expect-owner'] ? String(f['expect-owner']) : null;
  const dryRun = f['dry-run'] === true;
  const outPath = f.out ? resolve(String(f.out)) : null;

  if (!existsSync(archive)) throw new Error(`archive not found: ${archive}`);
  if (!dbPath && !baseUrl) throw new Error('one of --db or --base-url is required');
  if (dbPath && baseUrl) throw new Error('choose exactly one transport');

  const manifest = buildManifest(archive, which);
  if (f['manifest-only']) {
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }

  const target = dbPath
    ? await dbTarget({ dbPath, workspace, expectOwner })
    : await httpTarget({ baseUrl, token, workspace, expectOwner });

  const before = target.kind === 'db' ? await target.countsByKind() : null;
  const started = Date.now();
  const run1 = await importManifest(target, manifest, { dryRun });
  const run2 = dryRun ? null : await importManifest(target, manifest, { dryRun: false });
  const after = target.kind === 'db' ? await target.countsByKind() : null;
  const pendingByBatch = [];
  if (!dryRun) {
    for (const batch of run1.batches) {
      const counts = await target.batchCounts(batch.batch_id);
      const pending = await target.pending(batch.batch_id, 100);
      pendingByBatch.push({
        client_batch_id: batch.client_batch_id,
        batch_id: batch.batch_id,
        counts,
        pending_pairs: pending.pairs?.length || 0,
        pending_items: pending.items?.length || 0,
        blind_audit: auditBlind({ items: pending.items || [], pairs: pending.pairs || [] }),
      });
    }
  }

  const organicDelta = (() => {
    if (!before || !after) return null;
    const kinds = new Set([...Object.keys(before), ...Object.keys(after)]);
    const delta = {};
    for (const kind of kinds) {
      if (kind.startsWith('orbit.evaluation')) continue;
      if (kind === OUTPUT_KIND) continue;
      const change = (after[kind] || 0) - (before[kind] || 0);
      if (change !== 0) delta[kind] = change;
    }
    return delta;
  })();

  const result = {
    schema: 'orbit.rsi_v1_import_report/v1',
    generated_at: new Date().toISOString(),
    transport: target.kind,
    identity: target.identity,
    archive: { path: archive, anchor: manifest.anchor || null },
    counts: {
      inspected_pairs: manifest.counts.pairs,
      inspected_items: manifest.counts.items,
      anchor_pairs: manifest.counts.anchor_pairs,
      corpus_pairs: manifest.counts.corpus_pairs,
      excluded: manifest.counts.excluded,
      excluded_reasons: manifest.exclusions.reduce((acc, row) => {
        acc[row.reason] = (acc[row.reason] || 0) + 1; return acc;
      }, {}),
    },
    first_run: run1.created,
    second_run_duplicates: run2 ? run2.duplicates : null,
    idempotent: run2 ? Object.values(run2.created).every((n) => n === 0) : null,
    batches: pendingByBatch,
    organic_delta: organicDelta,
    order: run1.order,
    duration_ms: Date.now() - started,
  };
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  await target.close();

  if (run2 && !result.idempotent) process.exitCode = 2;
  if (organicDelta && Object.keys(organicDelta).length) process.exitCode = 3;
  if (pendingByBatch.some((batch) => !batch.blind_audit.clean)) process.exitCode = 4;
}

main().catch((error) => {
  process.stderr.write(`rsi-v1-import: ${error.stack || error.message}\n`);
  process.exit(1);
});
