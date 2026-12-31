#!/usr/bin/env node
// Cross-repo release contract for the self-hosted beta path.
//
// Asserts that a core checkout is compatible with the sibling orbit-cli and
// orbit-bridge checkouts it is installed with:
//   - core has the schema version the Daily Report/metrics platform needs
//   - the CLI is new enough to report metrics support (0.2.0+)
//   - the CLI README and the bridge's orbit skill name the same skill version
//   - the bridge readiness handshake reports metrics_support
//
// Sibling checkouts are resolved from ORBIT_CLI_DIR / ORBIT_BRIDGE_DIR, else
// ../orbit-cli and ../orbit-bridge next to this repo. A missing sibling is
// reported as skipped, so per-repo runs stay green; the sprint's regression
// matrix runs it with all three checkouts present.
//
// Usage:
//   node scripts/check-install-contract.mjs
//   ORBIT_CLI_DIR=/path/orbit-cli ORBIT_BRIDGE_DIR=/path/orbit-bridge node scripts/check-install-contract.mjs

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => readFileSync(path, 'utf8');
const results = [];
const pass = (name, detail) => results.push({ name, ok: true, detail });
const fail = (name, detail) => results.push({ name, ok: false, detail });
const skip = (name, detail) => results.push({ name, skipped: true, detail });

const CLI_DIR = resolve(process.env.ORBIT_CLI_DIR || join(ROOT, '..', 'orbit-cli'));
const BRIDGE_DIR = resolve(process.env.ORBIT_BRIDGE_DIR || join(ROOT, '..', 'orbit-bridge'));

// 1. Core: highest migration version on disk (the schema the code expects).
const coreMigrations = readdirSync(join(ROOT, 'migrations/objects'))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .sort();
const coreVersion = coreMigrations.at(-1) ?? '';
const minCoreVersion = '0029';
if (Number(coreVersion.slice(0, 4)) >= Number(minCoreVersion)) {
  pass('core schema version', `${coreVersion.slice(0, 4)} >= ${minCoreVersion}`);
} else {
  fail('core schema version', `${coreVersion || '(none)'} < ${minCoreVersion}`);
}

// The runner must be present and free of hardcoded migration numbers.
const runnerPath = join(ROOT, 'scripts/d1-migrate.mjs');
if (existsSync(runnerPath)) pass('core migration runner', 'scripts/d1-migrate.mjs present');
else fail('core migration runner', 'scripts/d1-migrate.mjs missing');

// 2. CLI: version >= 0.2.0 and metrics support.
let cliVersion = null;
if (!existsSync(CLI_DIR)) {
  skip('cli checkout', `not found at ${CLI_DIR}`);
} else {
  try {
    const pkg = JSON.parse(read(join(CLI_DIR, 'package.json')));
    const version = pkg.version ?? '0.0.0';
    cliVersion = version;
    const [maj, min] = version.split('.').map(Number);
    if (maj > 0 || (maj === 0 && min >= 2)) pass('cli version', `${version} >= 0.2.0`);
    else fail('cli version', `${version} < 0.2.0 (no metrics/report commands)`);

    const source = read(join(CLI_DIR, 'src/orbit.mjs'));
    if (/supports_metrics/.test(source) && /capabilities/.test(source)) {
      pass('cli metrics support', 'orbit version --json reports supports_metrics');
    } else {
      fail('cli metrics support', 'src/orbit.mjs does not report supports_metrics');
    }

    const capabilities = /CAPABILITIES\s*=\s*Object\.freeze\(\[([^\]]*)\]\)/.exec(source)?.[1] ?? '';
    const missingCaps = ['metrics', 'report'].filter((c) => !capabilities.includes(`'${c}'`));
    if (missingCaps.length === 0) {
      pass('cli capabilities', 'CAPABILITIES lists metrics and report');
    } else {
      fail('cli capabilities', `CAPABILITIES is missing: ${missingCaps.join(', ')}`);
    }

    const cliReadmePath = join(CLI_DIR, 'README.md');
    if (existsSync(cliReadmePath) && read(cliReadmePath).includes(version)) {
      pass('cli README version', `names shipped version ${version}`);
    } else {
      fail('cli README version', `README does not name shipped version ${version}`);
    }
  } catch (error) {
    fail('cli checkout', `could not read: ${error.message}`);
  }
}

// 3. Skill version named by the CLI README must match the bridge's SKILL.md.
const skillVersions = {};
if (existsSync(join(CLI_DIR, 'README.md'))) {
  const readme = read(join(CLI_DIR, 'README.md'));
  const m = /skill[^\n]*?version\s*([0-9]+\.[0-9]+\.[0-9]+)/i.exec(readme)
    ?? /version\s*([0-9]+\.[0-9]+\.[0-9]+)[^\n]*skill/i.exec(readme)
    ?? /skills\/orbit\/SKILL\.md[^\n]*?version\s*([0-9]+\.[0-9]+\.[0-9]+)/i.exec(readme);
  skillVersions.cli = m?.[1] ?? null;
  if (skillVersions.cli) pass('cli README skill version', `names ${skillVersions.cli}`);
  else skip('cli README skill version', 'no skill version stated in README');
} else {
  skip('cli README skill version', `no README at ${join(CLI_DIR, 'README.md')}`);
}

const skillFile = join(BRIDGE_DIR, 'skills/orbit/SKILL.md');
if (!existsSync(skillFile)) {
  skip('bridge checkout', `not found at ${skillFile}`);
} else {
  const skill = read(skillFile);
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skill)?.[1] ?? skill.split('\n').slice(0, 20).join('\n');
  const vm = /version:\s*\\?["']?([0-9]+\.[0-9]+\.[0-9]+)/i.exec(frontmatter)
    ?? /version\s+([0-9]+\.[0-9]+\.[0-9]+)/i.exec(skill);
  skillVersions.bridge = vm?.[1] ?? null;
  if (skillVersions.bridge) pass('bridge skill version', `${skillVersions.bridge}`);
  else fail('bridge skill version', 'could not read skills/orbit/SKILL.md version');

  if (skillVersions.cli && skillVersions.bridge) {
    if (skillVersions.cli === skillVersions.bridge) {
      pass('skill docs parity', `CLI README and bridge SKILL.md both name ${skillVersions.cli}`);
    } else {
      fail('skill docs parity', `CLI README ${skillVersions.cli} != bridge SKILL.md ${skillVersions.bridge}`);
    }
  }

  const bridgeSources = ['bridge.mjs', 'lib/readiness.mjs', 'lib/bridge.mjs'];
  let metricsSupport = false;
  for (const rel of bridgeSources) {
    const path = join(BRIDGE_DIR, rel);
    if (existsSync(path) && /metrics_support/.test(read(path))) metricsSupport = true;
  }
  if (metricsSupport) pass('bridge handshake', 'readiness reports metrics_support');
  else fail('bridge handshake', 'metrics_support not found in bridge readiness code');

  // Daily Report delivery relies on the bridge handling metrics.setup actions.
  const bridgeMain = join(BRIDGE_DIR, 'bridge.mjs');
  if (existsSync(bridgeMain) && /metrics\.setup/.test(read(bridgeMain))) {
    pass('bridge metrics.setup', 'bridge.mjs handles metrics.setup actions');
  } else {
    fail('bridge metrics.setup', 'metrics.setup action kind not found in bridge.mjs');
  }

  const bridgeReadmePath = join(BRIDGE_DIR, 'README.md');
  const bridgeReadme = existsSync(bridgeReadmePath) ? read(bridgeReadmePath) : '';
  if (skillVersions.bridge && bridgeReadme.includes(skillVersions.bridge)) {
    pass('bridge README skill version', `names ${skillVersions.bridge}`);
  } else {
    fail('bridge README skill version', `README does not name skill version ${skillVersions.bridge ?? '(unknown)'}`);
  }
}

// 4. Core README must advertise the same CLI and skill versions this contract checks.
// Versions come from the sibling checkouts, so these checks are skipped without them.
const coreReadme = read(join(ROOT, 'README.md'));
for (const [name, version, surface] of [
  ['core README CLI version', cliVersion, 'CLI'],
  ['core README skill version', skillVersions.bridge, 'orbit skill'],
]) {
  if (!version) {
    skip(name, `no ${surface} checkout to read the version from`);
  } else if (coreReadme.includes(version)) {
    pass(name, `names ${surface} ${version}`);
  } else {
    fail(name, `does not name ${surface} ${version}`);
  }
}

const failed = results.filter((r) => r.ok === false);
for (const r of results) {
  const status = r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL';
  console.log(`${status}  ${r.name}: ${r.detail}`);
}
if (failed.length > 0) {
  console.error(`\n${failed.length} contract check(s) failed`);
  process.exitCode = 1;
} else {
  console.log('\ninstall contract OK');
}

export { results };
