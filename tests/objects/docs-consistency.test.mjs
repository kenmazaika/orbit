// Prevention: the public README and docs must describe the product that actually
// ships. Earlier versions of the README stopped at object migrations 0001–0007
// (the schema has since grown through the cloud-only gap to 0029), omitted Orbit
// Cloud, the CLI, the Bridge, the agent integrations, the walkthrough and the
// Daily Report, and left a retired repo link in the CLI README. These checks keep
// those gaps from coming back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const readme = read('README.md');
const migrations = readdirSync(join(ROOT, 'migrations/objects'))
  .filter((f) => f.endsWith('.sql'))
  .sort();
const latest = migrations[migrations.length - 1].slice(0, 4);

test('every relative markdown link in the README and docs resolves', () => {
  const docs = ['README.md', 'docs/agent-routing.md', 'docs/admin-api.md', 'docs/objects/README.md'];
  for (const doc of docs) {
    const text = read(doc);
    const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
    for (const link of links) {
      if (/^(https?:|mailto:|#)/.test(link)) continue;
      if (link.includes('…') || link.startsWith('<')) continue;
      const target = join(ROOT, dirname(doc), link.split('#')[0]);
      assert.ok(existsSync(target), `${doc} links to missing path: ${link}`);
    }
  }
});

test('the README does not point at the retired orbit-blog repository', () => {
  assert.doesNotMatch(readme, /orbit-blog/);
  assert.doesNotMatch(readme, /github\.com\/kenmazaika\/orbit-blog/);
});

test('the public identity is an Orbit workspace, not only a self-hosted edition', () => {
  assert.match(readme, /Orbit Cloud/);
  assert.match(readme, /https:\/\/orbit\.notesfromtheloop\.com/);
  assert.match(readme, /private beta/i);
  assert.match(readme, /kenmazaika\/orbit-cli/);
  assert.match(readme, /kenmazaika\/orbit-bridge/);
});

test('the README covers the shipped agent integration model without overstating it', () => {
  assert.match(readme, /OpenClaw/);
  assert.match(readme, /Hermes/);
  assert.match(readme, /ORBIT_AGENT_CMD/);
  assert.match(readme, /stdin/);
  assert.match(readme, /stdout/);
  // The runner is a process contract, not a promise of native support for every runtime.
  assert.match(readme, /native adapters are not promised|not promised/i);
  assert.match(readme, /outbound/i);
});

test('the README links the walkthrough, routing guide and delivery examples', () => {
  assert.match(readme, /https:\/\/www\.youtube\.com\/watch\?v=Q5zsygIY1rw/);
  assert.match(readme, /docs\/agent-routing\.md/);
  assert.match(readme, /scenarios\.md/);
  assert.match(readme, /orbit inbox send/);
  assert.match(readme, /orbit dispatch publish/);
  assert.match(readme, /orbit metrics measure/);
});

test('the README covers the Daily Report and tracked metrics as built-in capability', () => {
  assert.match(readme, /Daily Report/);
  assert.match(readme, /docs\/objects\/metrics\.md/);
  assert.match(readme, /docs\/admin-api\.md/);
  assert.match(readme, /built-in product capability, not a workflow package/);
});

test('self-hosted deploy applies every shipped migration, not just 0001–0007', () => {
  // The old instruction enumerated 0001..0007 and silently skipped 0018..0029.
  assert.doesNotMatch(readme, /0007\*\.sql/);
  assert.match(readme, /migrations\/objects\/\*\.sql/);
  assert.match(readme, /ORBIT_ARTIFACT_BRIDGE_TOKEN/);
  assert.match(readme, /ORBIT_FILES_BUCKET/);
  assert.ok(migrations.length > 7, 'the repo ships migrations beyond 0007');
  assert.ok(readme.includes(latest), `README must name the latest migration (${latest})`);
  assert.match(readme, new RegExp(`schema_version = ${latest}`));
});

test('applying every shipped migration in name order reaches the README schema version', () => {
  const db = new DatabaseSync(':memory:');
  for (const file of migrations) {
    db.exec(readFileSync(join(ROOT, 'migrations/objects', file), 'utf8'));
  }
  const row = db.prepare("SELECT v FROM obj_meta WHERE k = 'schema_version'").get();
  assert.equal(row.v, latest, `shipped migrations must end at schema_version ${latest}`);
});

test('docs/agent-routing.md still mirrors the routing block contract', () => {
  const routing = read('docs/agent-routing.md');
  assert.match(routing, /<!-- orbit-routing:start -->/);
  assert.match(routing, /<!-- orbit-routing:end -->/);
  assert.match(routing, /## Where output goes/);
  for (const surface of ['**Files**', '**Inbox**', '**Work**', '**Artifacts**', '**Feed**']) {
    assert.ok(routing.includes(surface), `routing table is missing ${surface}`);
  }
  // A pinned skill version goes stale on every guidance release; the skill is the source.
  assert.doesNotMatch(routing, /version \d+\.\d+\.\d+/);
});

test('the phase-1 object-model log is marked as historical', () => {
  const log = read('docs/objects/README.md');
  assert.match(log, /Historical record/);
});
