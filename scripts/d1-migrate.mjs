#!/usr/bin/env node
// Apply the Orbit object schema and the source-controlled migration history to a
// D1 database, discovering migration files from disk instead of a hardcoded list.
//
// Order of operations:
//   1. Create the tracking table (obj_schema_migrations) if it is missing.
//   2. For an existing database without tracking rows, bootstrap from
//      obj_meta.schema_version: every migration whose numeric prefix is <= the
//      recorded version is marked applied instead of re-executed. Migrations are
//      not idempotent (bare ALTER TABLE ADD COLUMN), so re-applying an old range
//      would fail; bootstrapping is what makes the old 0001–0007 installs upgrade
//      cleanly.
//   3. Apply the bootstrap schemas (schema.sql and the artifact-review POC
//      schema — both CREATE ... IF NOT EXISTS) and then every migration in
//      migrations/objects/*.sql in filename order, recording each filename.
//
// A second run on an up-to-date database applies nothing.
//
// Usage:
//   node scripts/d1-migrate.mjs                         # local, wrangler.objects.local.json
//   node scripts/d1-migrate.mjs --config wrangler.react-prod.json --db orbit
//   node scripts/d1-migrate.mjs --remote --yes-remote --config wrangler.staging.json --db orbit-staging
//   node scripts/d1-migrate.mjs --local --persist-to .wrangler/state
//
// Remote is opt-in twice: --remote AND --yes-remote. --config is passed on every
// wrangler d1 call, so the database id you edited in the config file is the one
// that gets migrated.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MIGRATIONS_DIR = 'migrations/objects';
export const BOOTSTRAP_SCHEMAS = ['schema.sql', 'poc/artifact-review/schema.sql'];
export const TRACKING_TABLE = 'obj_schema_migrations';
const MIGRATION_FILE = /^(\d{4})_.+\.sql$/;

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Migration filenames on disk, sorted by filename (zero-padded numeric order). */
export function discoverMigrations(root = ROOT) {
  return readdirSync(join(root, MIGRATIONS_DIR))
    .filter((f) => MIGRATION_FILE.test(f))
    .sort();
}

/** The four-digit version prefix of a migration filename. */
export function migrationVersion(file) {
  const m = MIGRATION_FILE.exec(file);
  return m ? m[1] : null;
}

export function createTrackingTableSql() {
  return `CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (
  filename TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`.replace(/\n\s*/g, ' ');
}

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

function recordSql(file, appliedAt) {
  return `INSERT OR REPLACE INTO ${TRACKING_TABLE} (filename, version, applied_at) `
    + `VALUES (${quote(file)}, ${quote(migrationVersion(file))}, ${quote(appliedAt)})`;
}

/**
 * Run the migration plan against an adapter.
 *
 * adapter.applyFile(relPath, kind)  execute one SQL file ('schema' | 'migration')
 * adapter.query(sql)                return an array of row objects
 * adapter.execute(sql)              execute a statement (no rows needed)
 */
export async function runMigrations(adapter, {
  root = ROOT,
  log = () => {},
  now = () => new Date().toISOString(),
  dryRun = false,
} = {}) {
  const migrations = discoverMigrations(root);
  if (migrations.length === 0) throw new Error(`no migrations found in ${MIGRATIONS_DIR}`);

  // 1. Tracking table + already-applied set. Reads happen in dry-run too; only
  //    the table creation is skipped.
  if (!dryRun) await adapter.execute(createTrackingTableSql());
  let applied;
  try {
    const rows = await adapter.query(`SELECT filename FROM ${TRACKING_TABLE}`);
    applied = new Set(rows.map((r) => r.filename));
  } catch {
    applied = new Set(); // no tracking table yet (dry run on a fresh database)
  }

  // 2. Bootstrap from obj_meta.schema_version when tracking is empty and the
  //    database already has obj_meta (an install from before this runner).
  let bootstrappedFrom = null;
  let bootstrapping = false;
  let existingVersion = null;
  const bootstrapped = [];
  const hasObjMeta = (await adapter.query(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='obj_meta'",
  )).length > 0;
  if (hasObjMeta) {
    const vrows = await adapter.query("SELECT v FROM obj_meta WHERE k = 'schema_version'");
    existingVersion = vrows[0]?.v ?? null;
  }
  if (applied.size === 0 && existingVersion) {
    bootstrappedFrom = existingVersion;
    bootstrapping = !dryRun;
    const current = Number(existingVersion);
    for (const file of migrations) {
      if (Number(migrationVersion(file)) <= current) {
        log(`  bootstrap: ${file} (<= ${existingVersion}) marked applied`);
        if (!dryRun) await adapter.execute(recordSql(file, now()));
        applied.add(file);
        bootstrapped.push(file);
      }
    }
  }

  // 3. Bootstrap schemas are idempotent (CREATE ... IF NOT EXISTS), so applying
  //    them on every run is safe on both fresh and existing databases.
  for (const schema of BOOTSTRAP_SCHEMAS) {
    if (!existsSync(join(root, schema))) throw new Error(`missing bootstrap schema: ${schema}`);
    log(`  schema: ${schema}`);
    if (!dryRun) await adapter.applyFile(schema, 'schema');
  }

  // 4. Apply pending migrations in filename order.
  const skipped = [];
  const appliedNow = [];
  for (const file of migrations) {
    if (applied.has(file)) {
      skipped.push(file);
      continue;
    }
    if (dryRun) {
      log(`  pending: ${file}`);
      appliedNow.push(file);
      continue;
    }
    log(`  apply: ${file}`);
    try {
      await adapter.applyFile(`${MIGRATIONS_DIR}/${file}`, 'migration');
    } catch (error) {
      // Only in bootstrap mode: a pre-tracking database whose schema_version
      // pointer lags (0006 never bumps it) re-hits an additive ALTER. The column
      // already exists, so the migration had been applied — record it and move on.
      if (bootstrapping && /duplicate column name/i.test(error.message ?? '')) {
        log(`  bootstrap: ${file} already present (duplicate column) — recorded as applied`);
        await adapter.execute(recordSql(file, now()));
        applied.add(file);
        bootstrapped.push(file);
        continue;
      }
      throw error;
    }
    await adapter.execute(recordSql(file, now()));
    applied.add(file);
    appliedNow.push(file);
  }

  let schemaVersion = existingVersion;
  if (!dryRun) {
    try {
      const vrows = await adapter.query("SELECT v FROM obj_meta WHERE k = 'schema_version'");
      schemaVersion = vrows[0]?.v ?? schemaVersion;
    } catch { /* obj_meta is created by 0001; nothing to report */ }
  }

  return {
    discovered: migrations,
    bootstrappedFrom,
    bootstrapped,
    applied: appliedNow,
    skipped,
    schemaVersion,
    dryRun,
  };
}

/**
 * The wrangler argument list every D1 command is built from. --config is always
 * present so Wrangler reads the database id from the config the user edited, not
 * from the default wrangler.json placeholder.
 */
export function wranglerBaseArgs({ db, config, target = 'local', persistTo = '' } = {}) {
  const args = ['d1', 'execute', db, '--config', config, target === 'remote' ? '--remote' : '--local'];
  if (persistTo) args.push('--persist-to', persistTo);
  return args;
}

/**
 * Adapter that shells out to Wrangler for one D1 database. Every call carries
 * --config, so the database id in that config file is what Wrangler targets.
 */
export function createWranglerAdapter({
  root = ROOT,
  config,
  db,
  target = 'local',
  persistTo = '',
  wranglerBin = process.env.ORBIT_WRANGLER_BIN || '',
} = {}) {
  const [command, ...prefix] = wranglerBin ? [wranglerBin] : ['npx', '--yes', 'wrangler'];
  const base = wranglerBaseArgs({ db, config, target, persistTo });

  const run = (args) => {
    const res = spawnSync(command, [...prefix, ...args], { cwd: root, encoding: 'utf8' });
    if (res.error) throw new Error(`failed to run wrangler: ${res.error.message}`);
    return res;
  };

  const fail = (what, res) => {
    const detail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
    const error = new Error(`${what} failed (exit ${res.status})\n${detail}`);
    error.status = res.status;
    return error;
  };

  return {
    applyFile(relPath, kind) {
      const res = run([...base, '--file', relPath]);
      if (res.status !== 0) throw fail(`${kind} ${relPath}`, res);
    },
    async execute(sql) {
      const res = run([...base, '--command', sql]);
      if (res.status !== 0) throw fail(`command ${sql.slice(0, 60)}`, res);
    },
    async query(sql) {
      const res = run([...base, '--json', '--command', sql]);
      if (res.status !== 0) throw fail(`query ${sql.slice(0, 60)}`, res);
      const out = res.stdout ?? '';
      const start = out.indexOf('[');
      if (start < 0) return [];
      const parsed = JSON.parse(out.slice(start));
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      return first?.results ?? [];
    },
  };
}

/** Database name from a Wrangler config's first D1 binding, for a sensible --db default. */
export function databaseNameFromConfig(configPath) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    const list = Array.isArray(parsed?.d1_databases) ? parsed.d1_databases : [];
    const objects = list.find((d) => d?.binding === 'ORBIT_OBJECTS_DB') ?? list[0];
    return objects?.database_name ?? null;
  } catch {
    return null;
  }
}

export function parseArgs(argv) {
  const opts = {
    target: 'local', remote: false, yesRemote: false,
    config: '', db: '', persistTo: '', dryRun: false, help: false,
  };
  const args = [...argv];
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--local') opts.target = 'local';
    else if (arg === '--remote') { opts.target = 'remote'; opts.remote = true; }
    else if (arg === '--yes-remote') opts.yesRemote = true;
    else if (arg === '--config') opts.config = args.shift() ?? '';
    else if (arg === '--db') opts.db = args.shift() ?? '';
    else if (arg === '--persist-to') opts.persistTo = args.shift() ?? '';
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

const HELP = `Usage: node scripts/d1-migrate.mjs [options]

Applies schema.sql, poc/artifact-review/schema.sql, then migrations/objects/*.sql in
filename order, tracking applied files in obj_schema_migrations. Safe to re-run.

  --local              target the local Wrangler D1 (default)
  --remote             target the remote D1 database
  --yes-remote         required together with --remote
  --config <file>      Wrangler config (default: wrangler.objects.local.json),
                       passed to every wrangler d1 execute call
  --db <name>          database name or binding (default: first D1 database in --config)
  --persist-to <dir>   local state directory (local only)
  --dry-run            print pending migrations without applying
  -h, --help           show this help`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    console.error(HELP);
    return 2;
  }
  if (opts.help) { console.log(HELP); return 0; }

  if (opts.remote && !opts.yesRemote) {
    console.error('refusing remote migration: pass --yes-remote to confirm the target database');
    return 3;
  }
  if (opts.persistTo && opts.target === 'remote') {
    console.error('--persist-to only applies to --local');
    return 2;
  }

  const configName = opts.config || 'wrangler.objects.local.json';
  const configPath = isAbsolute(configName) ? configName : resolve(process.cwd(), configName);
  if (!existsSync(configPath)) {
    console.error(`config not found: ${configName}`);
    return 2;
  }
  const db = opts.db || databaseNameFromConfig(configPath);
  if (!db) {
    console.error(`could not resolve a database name from ${configName}; pass --db`);
    return 2;
  }
  const persistTo = opts.persistTo
    ? (isAbsolute(opts.persistTo) ? opts.persistTo : resolve(process.cwd(), opts.persistTo))
    : '';

  console.log(`config: ${configName}`);
  console.log(`database: ${db}`);
  console.log(`target: ${opts.target}${opts.dryRun ? ' (dry run)' : ''}`);

  const adapter = createWranglerAdapter({
    root: ROOT, config: configPath, db, target: opts.target, persistTo,
  });

  try {
    const result = await runMigrations(adapter, { log: (line) => console.log(line), dryRun: opts.dryRun });
    if (result.bootstrappedFrom) {
      console.log(`bootstrapped from obj_meta.schema_version=${result.bootstrappedFrom}`);
    }
    if (result.dryRun) {
      console.log(`${result.applied.length} pending, ${result.skipped.length} already applied`);
      return 0;
    }
    if (result.applied.length === 0) {
      console.log(`already up to date — ${result.skipped.length} migrations applied, nothing to do`);
    } else {
      console.log(`applied ${result.applied.length} migrations (${result.skipped.length} already applied)`);
    }
    if (result.schemaVersion) console.log(`schema version: ${result.schemaVersion}`);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => process.exit(code));
}
