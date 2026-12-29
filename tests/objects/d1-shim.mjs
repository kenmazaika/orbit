// Minimal D1-compatible shim over node:sqlite, for service tests only.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export const MIGRATIONS = [
  '0001_objects_core.sql', '0002_artifacts.sql', '0003_inbox.sql', '0004_dispatches.sql',
  '0005_image_roles.sql', '0006_action_lifecycle.sql', '0007_masthead_publication.sql',
  '0018_workflows.sql', '0019_early_access.sql', '0020_workflow_result_kind.sql',
  '0021_runner_activity.sql', '0022_workflow_provenance.sql',
  '0023_artifact_conversation.sql', '0024_inbox_outcomes.sql', '0025_files.sql',
  '0026_ops_storage.sql', '0027_durable_retrieval.sql', '0028_pending_retention.sql',
  '0029_measurements.sql',
];

/**
 * In-memory blob store test double for env.ORBIT_FILES_BLOB_STORE.
 * Same shape as the subset of the R2 binding the worker uses.
 */
export function makeBlobStore() {
  const blobs = new Map();
  return {
    blobs,
    async put(key, bytes, mime) {
      blobs.set(key, { bytes: new Uint8Array(bytes), mime });
    },
    async get(key, type) {
      const hit = blobs.get(key);
      if (!hit) return null;
      if (type === 'arrayBuffer') return hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength);
      if (type === 'text') return new TextDecoder().decode(hit.bytes);
      return hit.bytes;
    },
    async delete(key) { blobs.delete(key); },
  };
}

export function makeDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF');
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  }
  for (const file of MIGRATIONS) {
    raw.exec(readFileSync(new URL(`../../migrations/objects/${file}`, import.meta.url), 'utf8'));
  }
  return wrapDb(raw);
}

/**
 * Open an existing D1-shaped SQLite file (for example a `wrangler d1 export` copy of
 * production) behind the same D1 interface the worker expects. No schema is created:
 * the file is authoritative, so a replica test exercises the real database.
 */
export function makeDbAt(path) {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = OFF');
  return wrapDb(raw);
}

export function wrapDb(raw) {
  const runSync = (sql, args) => {
    const info = raw.prepare(sql).run(...normalize(args));
    return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  };
  const wrap = (sql, args = []) => ({
    async first() { return raw.prepare(sql).get(...normalize(args)) ?? null; },
    async all() { return { results: raw.prepare(sql).all(...normalize(args)) }; },
    async run() { return runSync(sql, args); },
    bind(...more) { return wrap(sql, more); },
    // Synchronous variant used by batch(): D1 runs a batch as one transaction
    // with no other request's statements interleaved, so the shim must not yield
    // between the statements of a batch either.
    _runSync() { return runSync(sql, args); },
  });
  return {
    prepare(sql) { return wrap(sql); },
    // D1 batches are transactional: one failing statement rolls the whole batch
    // back. Mirror that here, or a test cannot prove that two rows commit together.
    // The loop is synchronous (no `await` between statements) so concurrent
    // requests cannot interleave inside a batch, matching D1's serialisation.
    async batch(statements) {
      const out = [];
      raw.exec('BEGIN');
      try {
        for (const s of statements) {
          // Statements prepared by this shim run synchronously (no yield inside
          // the transaction); a foreign statement object still works via run().
          if (typeof s?._runSync === 'function') out.push(s._runSync());
          else out.push(await s.run());
        }
        raw.exec('COMMIT');
        return out;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
    raw,
  };
}

function normalize(args) {
  return args.map((a) => (a === undefined ? null : a instanceof Uint8Array ? a : a));
}

export function seedLegacy(db) {
  const raw = db.raw;
  raw.exec(`INSERT INTO poc_articles (id, title, canonical_path, created_at)
            VALUES ('obsidian-value', 'Obsidian value', 'drafts/v2.md', '2026-11-13T16:00:00.000Z')`);
  raw.exec(`INSERT INTO poc_revisions (id, article_id, number, markdown, sha256, source, created_at)
            VALUES ('rev_1', 'obsidian-value', 1, '# V1', 'hash_v1', 'seed', '2026-11-13T16:01:00.000Z')`);
  raw.exec(`INSERT INTO poc_revisions (id, article_id, number, markdown, sha256, source, created_at)
            VALUES ('rev_2', 'obsidian-value', 2, '# V2', 'hash_v2', 'feedback', '2026-11-13T17:00:00.000Z')`);
  raw.exec(`INSERT INTO poc_events (id, article_id, request_id, role, text, created_at)
            VALUES ('ev_1', 'obsidian-value', NULL, 'user', 'First feedback', '2026-11-13T16:30:00.000Z')`);
  raw.exec(`INSERT INTO poc_requests (id, article_id, base_revision_id, kind, workflow, text, idempotency_key, status, reply, worker, created_at)
            VALUES ('req_1', 'obsidian-value', 'rev_1', 'feedback', NULL, 'Tighten the intro', 'idem_1', 'completed', 'Done', 'felix-local', '2026-11-13T16:31:00.000Z')`);
}
