// 0029_measurements.sql — the Baijie metric-platform table, constraints, indexes
// and its documented reverse step.
//
// The schema is additive: a database at 0028 gains one table and four indexes,
// no existing row or table changes shape. The reverse file in migrations/rollback
// drops exactly what 0029 created and restores the pointer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, makeDb } from './d1-shim.mjs';

const SQL = readFileSync(new URL('../../migrations/objects/0029_measurements.sql', import.meta.url), 'utf8');
const ROLLBACK = readFileSync(new URL('../../migrations/rollback/0029_measurements.sql', import.meta.url), 'utf8');
const STRUCTURE = SQL.replace(/--.*$/gm, '');

function dbAt(version) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF');
  for (const file of ['schema.sql', 'poc/artifact-review/schema.sql']) {
    raw.exec(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
  }
  for (const file of MIGRATIONS.filter((f) => f.slice(0, 4) <= version)) {
    raw.exec(readFileSync(new URL(`../../migrations/objects/${file}`, import.meta.url), 'utf8'));
  }
  return raw;
}

const now = '2026-12-28T14:02:11.000Z';

function measurement(overrides = {}) {
  return {
    id: 'ms_0000000000000001',
    metric_id: 'met_followers',
    workspace_id: 'ws_ken',
    group_id: 'grp_x',
    window_kind: 'snapshot',
    window_days: null,
    period_start: '2026-12-27',
    period_end: '2026-12-27',
    value: 1284,
    unit: 'count',
    currency: null,
    status: 'ok',
    source: 'X API',
    flags_json: '[]',
    provenance_json: '{}',
    collected_at: now,
    migration_run_id: null,
    superseded_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function insert(raw, row) {
  const cols = Object.keys(row);
  return raw.prepare(
    `INSERT INTO obj_measurements (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
  ).run(...cols.map((c) => row[c]));
}

test('0029 is additive, creates only obj_measurements and its indexes, and ends with the pointer', () => {
  assert.match(SQL, /^-- 0029:/);
  assert.doesNotMatch(STRUCTURE, /DROP\s+TABLE/i);
  assert.doesNotMatch(STRUCTURE, /DELETE\s+FROM/i);
  assert.doesNotMatch(STRUCTURE, /ALTER\s+TABLE/i);
  assert.match(STRUCTURE, /INSERT OR REPLACE INTO obj_meta \(k, v\) VALUES \('schema_version', '0029'\);/);

  const raw = dbAt('0028');
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0028');
  const before = raw.prepare('SELECT COUNT(*) c FROM obj_objects').get().c;
  raw.exec(SQL);
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0029');
  assert.equal(raw.prepare('SELECT COUNT(*) c FROM obj_objects').get().c, before, 'no object row touched');
  // Re-applying is a safe no-op (all statements are IF NOT EXISTS / OR REPLACE).
  raw.exec(SQL);
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0029');
});

test('obj_measurements has every column the metric contract requires and they are indexed', () => {
  const db = makeDb();
  const raw = db.raw;
  const columns = raw.prepare('PRAGMA table_info(obj_measurements)').all();
  const names = columns.map((c) => c.name);
  for (const name of [
    'id', 'metric_id', 'workspace_id', 'group_id', 'window_kind', 'window_days',
    'period_start', 'period_end', 'value', 'unit', 'status', 'source',
    'flags_json', 'provenance_json', 'collected_at', 'migration_run_id',
    'superseded_at', 'created_at', 'updated_at',
  ]) {
    assert.ok(names.includes(name), `missing column ${name}`);
  }
  for (const nullable of ['window_days', 'value', 'migration_run_id', 'superseded_at']) {
    assert.equal(columns.find((c) => c.name === nullable).notnull, 0, `${nullable} is nullable`);
  }
  const indexes = raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_obj_measurements_%' ORDER BY name",
  ).all().map((r) => r.name);
  assert.deepEqual(indexes, [
    'idx_obj_measurements_group',
    'idx_obj_measurements_period',
    'idx_obj_measurements_run',
    'idx_obj_measurements_ws_metric_collected',
  ]);
});

test('value is NULL only for non-ok status; a genuine zero is stored as 0', () => {
  const db = makeDb();
  const raw = db.raw;
  // ok with a number, including a genuine 0, is accepted.
  insert(raw, measurement());
  insert(raw, measurement({
    id: 'ms_0000000000000002', metric_id: 'met_new_subscribers', value: 0,
  }));
  assert.equal(raw.prepare('SELECT value FROM obj_measurements WHERE id = ?').get('ms_0000000000000002').value, 0);
  // null value with ok is refused (the API's 422 null_value_requires_status rule).
  assert.throws(() => insert(raw, measurement({ id: 'ms_bad_1', value: null })), /constraint/i);
  // non-ok statuses require NULL (never null-as-zero, never a value on unknown/failed/unavailable).
  for (const status of ['unknown', 'unavailable', 'failed']) {
    assert.throws(
      () => insert(raw, measurement({ id: `ms_bad_${status}`, metric_id: `met_${status}`, status, value: 12 })),
      /constraint/i, `${status} with a value is refused`,
    );
    insert(raw, measurement({
      id: `ms_good_${status}`, metric_id: `met_${status}`, status, value: null, collected_at: now,
    }));
  }
  assert.equal(
    raw.prepare("SELECT COUNT(*) c FROM obj_measurements WHERE status <> 'ok' AND value IS NOT NULL").get().c, 0,
  );
});

test('window, period and unit constraints follow the contract', () => {
  const db = makeDb();
  const raw = db.raw;
  // trailing_days requires window_days; other kinds must not carry one.
  insert(raw, measurement({
    id: 'ms_trail', metric_id: 'met_reposts_7d', window_kind: 'trailing_days', window_days: 7,
    period_start: '2026-12-21', period_end: '2026-12-27',
  }));
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_no_days', window_kind: 'trailing_days', window_days: null })),
    /constraint/i,
  );
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_snapshot_days', window_kind: 'snapshot', window_days: 7 })),
    /constraint/i,
  );
  assert.throws(
    () => insert(raw, measurement({
      id: 'ms_neg_days', window_kind: 'trailing_days', window_days: 0,
      period_start: '2026-12-21', period_end: '2026-12-27',
    })),
    /constraint/i,
  );
  // period_end >= period_start.
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_period', period_start: '2026-12-28', period_end: '2026-12-27' })),
    /constraint/i,
  );
  // Unknown window kind / unit / status refused; currency requires a currency code.
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_kind', metric_id: 'm2', window_kind: 'week' })),
    /constraint/i,
  );
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_unit', metric_id: 'm3', unit: 'widgets' })),
    /constraint/i,
  );
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_status', metric_id: 'm4', status: 'stale', value: 1 })),
    /constraint/i,
  );
  assert.throws(
    () => insert(raw, measurement({ id: 'ms_currency', metric_id: 'm5', unit: 'currency', currency: null })),
    /constraint/i,
  );
  insert(raw, measurement({ id: 'ms_currency_ok', metric_id: 'm5', unit: 'currency', currency: 'USD', value: 1.66 }));
});

test('measurement writes are idempotent per period while superseded rows keep history', () => {
  const db = makeDb();
  const raw = db.raw;
  insert(raw, measurement());
  // Same (metric, window_kind, coalesce(window_days,0), period_start, period_end) is unique while current.
  assert.throws(() => insert(raw, measurement({ id: 'ms_dup' })), /UNIQUE|constraint/i);
  // The same period with a different value is a different (superseded) row, not an overwrite.
  raw.prepare('UPDATE obj_measurements SET superseded_at = ? WHERE id = ?').run('2026-12-28T15:00:00.000Z', 'ms_0000000000000001');
  insert(raw, measurement({ id: 'ms_0000000000000003', value: 1290 }));
  assert.equal(
    raw.prepare("SELECT COUNT(*) c FROM obj_measurements WHERE metric_id = 'met_followers'").get().c, 2,
  );
  assert.equal(
    raw.prepare("SELECT COUNT(*) c FROM obj_measurements WHERE metric_id = 'met_followers' AND superseded_at IS NULL").get().c,
    1,
  );
  // Another workspace/metric is its own row, and migration_run_id rolls back by exact tag.
  insert(raw, measurement({
    id: 'ms_mig_1', metric_id: 'met_blog_users_28d', workspace_id: 'ws_other', migration_run_id: 'run_1',
  }));
  insert(raw, measurement({
    id: 'ms_mig_2', metric_id: 'met_pages_read', workspace_id: 'ws_other', window_kind: 'trailing_days',
    window_days: 7, period_start: '2026-12-21', period_end: '2026-12-27', migration_run_id: 'run_1',
  }));
  raw.prepare("DELETE FROM obj_measurements WHERE migration_run_id = 'run_1'").run();
  assert.equal(raw.prepare("SELECT COUNT(*) c FROM obj_measurements WHERE workspace_id = 'ws_other'").get().c, 0);
  assert.equal(raw.prepare("SELECT COUNT(*) c FROM obj_measurements WHERE workspace_id = 'ws_ken'").get().c, 2);
});

test('the documented reverse step restores a 0028 database and the migration re-applies cleanly', () => {
  const raw = dbAt('0028');
  raw.exec(SQL);
  insert(raw, measurement());
  raw.exec(ROLLBACK);
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0028');
  assert.equal(
    raw.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name = 'obj_measurements' OR name LIKE 'idx_obj_measurements_%'").get().c,
    0,
    'table and indexes are gone',
  );
  // A clean re-apply after rollback succeeds (no residue blocks it).
  raw.exec(SQL);
  assert.equal(raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get().v, '0029');
  assert.equal(raw.prepare('SELECT COUNT(*) c FROM obj_measurements').get().c, 0);
});
