// Self-hosted install contract: the migration runner discovers every migration,
// fresh and upgraded databases end at the same schema, re-running is a no-op, and
// the README / scripts keep pointing at the runner with --config and the bridge token.
//
// Dependency-free: node:test + node:sqlite, no Wrangler, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  discoverMigrations,
  migrationVersion,
  runMigrations,
  wranglerBaseArgs,
  databaseNameFromConfig,
  main,
  BOOTSTRAP_SCHEMAS,
  MIGRATIONS_DIR,
} from '../../scripts/d1-migrate.mjs';
import { MIGRATIONS } from './d1-shim.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const ALL = discoverMigrations();
const MAX_VERSION = ALL[ALL.length - 1].slice(0, 4);
const LATEST_MIGRATION = (v) => ALL.find((f) => f.startsWith(`${v}_`));

function sqliteAdapter(raw) {
  return {
    async applyFile(relPath) {
      raw.exec(read(relPath));
    },
    async execute(sql) {
      raw.exec(sql);
    },
    async query(sql) {
      return raw.prepare(sql).all();
    },
  };
}

function freshRaw() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = OFF');
  return raw;
}

function objTables(raw) {
  return raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'obj_%' ORDER BY name")
    .all().map((r) => r.name);
}

function schemaVersion(raw) {
  return raw.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get()?.v ?? null;
}

function tracked(raw) {
  return raw.prepare('SELECT filename FROM obj_schema_migrations ORDER BY filename').all().map((r) => r.filename);
}

function oldDatabase(upTo) {
  const raw = freshRaw();
  for (const schema of BOOTSTRAP_SCHEMAS) raw.exec(read(schema));
  for (const file of ALL.filter((f) => migrationVersion(f) <= upTo)) raw.exec(read(`${MIGRATIONS_DIR}/${file}`));
  return raw;
}

test('runner discovers every migration on disk, sorted', () => {
  const onDisk = readdirSync(join(ROOT, MIGRATIONS_DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  assert.deepEqual(ALL, onDisk);
  assert.deepEqual(MIGRATIONS, onDisk, 'd1-shim must discover the same set as the runner');
  assert.ok(ALL.length >= 19, `expected at least 19 migrations, found ${ALL.length}`);
  assert.equal(MAX_VERSION, '0029', 'highest migration on disk is the advertised schema version');
  assert.ok(ALL.includes('0018_workflows.sql') && ALL.includes('0029_measurements.sql'));
  // zero-padded numeric order == filename order
  const numeric = ALL.map((f) => Number(f.slice(0, 4)));
  assert.deepEqual(numeric, [...numeric].sort((a, b) => a - b));
});

test('fresh database: schema + every migration, tracked, schema_version at the latest', async () => {
  const raw = freshRaw();
  const result = await runMigrations(sqliteAdapter(raw));

  assert.equal(result.bootstrappedFrom, null);
  assert.deepEqual(result.applied, ALL);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.schemaVersion, MAX_VERSION);
  assert.equal(schemaVersion(raw), MAX_VERSION);
  assert.deepEqual(tracked(raw), ALL);
  for (const schema of BOOTSTRAP_SCHEMAS) raw.exec(read(schema)); // idempotent re-apply
  const tables = objTables(raw);
  for (const table of ['obj_meta', 'obj_artifact_files', 'obj_measurements', 'obj_file_blobs', 'obj_workflow_installations']) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }
  assert.ok(tables.includes('obj_schema_migrations'));
  assert.ok(tables.length >= 25);
  const pocTables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'poc_%'")
    .all().map((r) => r.name);
  assert.ok(pocTables.includes('poc_articles'), 'poc schema must be applied');
});

test('idempotent re-run applies nothing and changes no rows', async () => {
  const raw = freshRaw();
  await runMigrations(sqliteAdapter(raw));
  const before = objTables(raw);
  const version = schemaVersion(raw);
  const appliedBefore = tracked(raw);

  const second = await runMigrations(sqliteAdapter(raw));
  assert.deepEqual(second.applied, []);
  assert.deepEqual(second.skipped, ALL);
  assert.equal(second.schemaVersion, MAX_VERSION);
  assert.deepEqual(objTables(raw), before);
  assert.equal(schemaVersion(raw), version);
  assert.deepEqual(tracked(raw), appliedBefore);

  // And again — still a no-op, not an error.
  const third = await runMigrations(sqliteAdapter(raw));
  assert.deepEqual(third.applied, []);
});

test('upgrade from the old 0001–0007 install: bootstraps and applies only newer migrations', async () => {
  const raw = oldDatabase('0007');
  assert.equal(schemaVersion(raw), '0007');
  const before = objTables(raw);
  assert.ok(!before.includes('obj_measurements'), 'old database must not have 0029 tables yet');
  assert.ok(!before.includes('obj_schema_migrations'));

  const result = await runMigrations(sqliteAdapter(raw));

  assert.equal(result.bootstrappedFrom, '0007');
  assert.deepEqual(result.bootstrapped, ALL.filter((f) => migrationVersion(f) <= '0007'));
  const expectedNew = ALL.filter((f) => migrationVersion(f) > '0007');
  assert.deepEqual(result.applied, expectedNew);
  assert.equal(result.schemaVersion, MAX_VERSION);
  assert.equal(schemaVersion(raw), MAX_VERSION);
  assert.deepEqual(tracked(raw), ALL);
  const reference = freshRaw();
  for (const schema of BOOTSTRAP_SCHEMAS) reference.exec(read(schema));
  for (const file of ALL) reference.exec(read(`${MIGRATIONS_DIR}/${file}`));
  assert.deepEqual(
    objTables(raw).filter((t) => t !== 'obj_schema_migrations'),
    objTables(reference),
    'upgraded database has the same object tables as a fresh install',
  );

  const rerun = await runMigrations(sqliteAdapter(raw));
  assert.deepEqual(rerun.applied, []);
  assert.equal(rerun.bootstrappedFrom, null);
});

test('upgrade survives an old database whose schema_version pointer lags (0006 never bumps it)', async () => {
  const raw = oldDatabase('0006');
  assert.equal(schemaVersion(raw), '0005', '0006 leaves the pointer at 0005');

  const result = await runMigrations(sqliteAdapter(raw));

  assert.equal(result.bootstrappedFrom, '0005');
  // 0006 re-hits a duplicate COLUMN; it is recorded as applied, then 0007 and 0018+ apply.
  assert.ok(result.bootstrapped.includes('0006_action_lifecycle.sql'));
  assert.ok(result.applied.includes('0007_masthead_publication.sql'));
  assert.equal(schemaVersion(raw), MAX_VERSION);
  assert.deepEqual(tracked(raw), ALL);
});

test('dry run reports pending migrations without touching the database', async () => {
  const raw = oldDatabase('0007');
  const before = objTables(raw);
  const result = await runMigrations(sqliteAdapter(raw), { dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.bootstrappedFrom, '0007');
  assert.equal(result.applied.length, ALL.length - 7);
  assert.deepEqual(objTables(raw), before);
  assert.ok(!objTables(raw).includes('obj_schema_migrations'), 'dry run must not create the tracking table');

  const fresh = freshRaw();
  const freshResult = await runMigrations(sqliteAdapter(fresh), { dryRun: true });
  assert.equal(freshResult.applied.length, ALL.length);
  assert.deepEqual(objTables(fresh), []);
});

test('remote requires --yes-remote, and every wrangler call carries --config', async () => {
  assert.equal(await main(['--remote', '--config', 'wrangler.staging.json']), 3);
  assert.equal(await main(['--unknown-flag']), 2);

  const args = wranglerBaseArgs({ db: 'orbit', config: '/repo/wrangler.react-prod.json', target: 'remote' });
  assert.deepEqual(args,
    ['d1', 'execute', 'orbit', '--config', '/repo/wrangler.react-prod.json', '--remote']);
  const local = wranglerBaseArgs({ db: 'orbit', config: '/repo/wrangler.react-prod.json', persistTo: '/tmp/state' });
  assert.ok(local.includes('--config') && local.includes('--local') && local.includes('--persist-to'));
  assert.equal(databaseNameFromConfig(join(ROOT, 'wrangler.react-prod.json')), 'orbit');
  assert.equal(databaseNameFromConfig(join(ROOT, 'wrangler.staging.json')), 'orbit-staging');

  // No config literal without --config: inspect the runner's own source of truth.
  const source = read('scripts/d1-migrate.mjs');
  assert.match(source, /'d1', 'execute', db, '--config', config/);
});

test('README self-hosted install uses the runner, --config on D1 commands, and documents the agent token', () => {
  const readme = read('README.md');
  const deploy = readme.slice(readme.indexOf('## Deploy (self-hosted)'));

  assert.match(deploy, /node scripts\/d1-migrate\.mjs --remote --yes-remote --config wrangler\.react-prod\.json --db orbit/);
  assert.ok(!/migrations\/objects\/0001/.test(readme), 'README must not list migration files by number');
  assert.ok(!/for f in migrations\/objects/.test(readme), 'README must not carry the glob-only loop');
  assert.ok(!/0001–0007|0001-0007/.test(readme), 'README must not carry the stale 0001–0007 range');

  // Every wrangler command in the deploy section must --config the prod config.
  const wranglerLines = deploy.split('\n')
    .map((l) => l.trim())
    .filter((l) => /(^|\s)(npx )?wrangler\b/.test(l) && !l.startsWith('-'));
  assert.ok(wranglerLines.length >= 5, `expected several wrangler commands, saw ${wranglerLines.length}`);
  for (const line of wranglerLines) {
    assert.match(line, /--config wrangler\.react-prod\.json/, `wrangler command missing --config: ${line}`);
  }

  for (const needle of [
    'ORBIT_PASSWORD',
    'ORBIT_ARTIFACT_BRIDGE_TOKEN',
    'poc/artifact-review/schema.sql',
    'obj_schema_migrations',
    'obj_meta.schema_version',
    'orbit-cli',
    'orbit login',
    'orbit-bridge',
    'node bridge.mjs --check',
    'install-service.sh',
    'in-app pairing or API-key UI',
  ]) {
    assert.ok(deploy.includes(needle), `README deploy section does not document: ${needle}`);
  }
});

test('install/deploy scripts delegate to the runner with no hardcoded migration range', () => {
  const staging = read('scripts/migrate-staging.sh');
  assert.match(staging, /node scripts\/d1-migrate\.mjs --remote --yes-remote --config "\$CONFIG" --db "\$DB"/);
  assert.match(staging, /CONFIG="wrangler\.staging\.json"/);
  assert.match(staging, /DB="orbit-staging"/);
  assert.ok(!/\b0001\b|\b0007\b/.test(staging), 'migrate-staging.sh must not name migration files');

  const objects = read('scripts/objects-migrate.sh');
  assert.match(objects, /exec node scripts\/d1-migrate\.mjs/);
  assert.ok(!/migrations\/objects\/0001/.test(objects));

  const journey = read('scripts/journey-stack.mjs');
  assert.ok(!/0001_objects_core\.sql/.test(journey), 'journey-stack must not hardcode migrations');
  assert.match(journey, /import \{ wrapDb, MIGRATIONS \} from '\.\.\/tests\/objects\/d1-shim\.mjs'/);

  const shim = read('tests/objects/d1-shim.mjs');
  assert.match(shim, /readdirSync\(new URL\('\.\.\/\.\.\/migrations\/objects'/);
  assert.ok(!/0001_objects_core\.sql/.test(shim), 'd1-shim must discover migrations from disk');

  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['migrate:objects'], 'node scripts/d1-migrate.mjs');
  assert.equal(pkg.scripts['migrate:staging'], 'bash scripts/migrate-staging.sh');

  // docs/agent-routing.md points at the orbit skill as the source of the shipped version
  // (the front matter carries it), so a guidance release does not leave a stale pin here.
  const routing = read('docs/agent-routing.md');
  assert.match(routing, /skills\/orbit\/SKILL\.md/);
  assert.match(routing, /front matter carries the current version/);
  assert.ok(!/version 2\.\d+\.\d+/.test(routing));
});

test('every migration file is reachable from the old 0007 install', () => {
  assert.equal(LATEST_MIGRATION('0029'), '0029_measurements.sql');
  const newer = ALL.filter((f) => migrationVersion(f) > '0007');
  assert.equal(newer.length, ALL.length - 7);
  assert.ok(newer.every((f) => /^00(1[89]|2\d)_/.test(f)));
});
