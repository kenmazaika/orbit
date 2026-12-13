// 18 — no environment literal may be printed into a link the product emits.
//
// The Inbox→Work genesis and the "work on this" hand-offs from an artifact or a note
// all write a URL that the agent, the bridge prompt and the person read back. A
// literal production host in shared code is a lie on staging, on a workers.dev
// preview and on a self-hosted install (evidence/staging/SMOKE.md §7).
//
// This gate keeps the next one from being added by accident. It reads source, not
// build output, so a generated bundle is out of scope.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const LITERAL = 'orbit.notesfromtheloop.com';

// The public troubleshooting guide is deliberately canonical and hosted: it ships
// with the site and is reachable without a login. It is a document, not a link into
// the running workspace, so self-hosted installs keep pointing at it.
const ALLOWED = new Set(['react/src/troubleshooting.ts']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'build') continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else if (/\.(ts|tsx|mjs|js|astro)$/.test(name) && !name.includes('.generated.')) out.push(path);
  }
  return out;
}

test('no source file emits a hardcoded production host, except the public guide', () => {
  const files = [...walk(join(ROOT, 'worker')), ...walk(join(ROOT, 'react/src'))];
  assert.ok(files.length > 50, `expected to scan the source tree, found ${files.length} files`);
  const offenders = [];
  for (const file of files) {
    const rel = relative(ROOT, file);
    if (ALLOWED.has(rel)) continue;
    const text = readFileSync(file, 'utf8');
    if (text.includes(LITERAL)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `these files hardcode ${LITERAL}: ${offenders.join(', ')}`);
});

test('the allowed exception is still the guide, and still says why', () => {
  const text = readFileSync(join(ROOT, 'react/src/troubleshooting.ts'), 'utf8');
  assert.match(text, /Canonical public guide/);
  assert.equal(text.split(LITERAL).length - 1, 1, 'one canonical guide URL, not a second literal');
});
