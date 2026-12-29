// I09 — workspace positioning: the /welcome page and Feed empty state present
// the Daily Report as the workspace's built-in capability, from the server's own
// metrics API, with links to the real tracking and report routes. No retired
// workflow, no new top-level tab, no unbuilt feature claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const RETIRED = /personal[-_ ]strategist|curiosity[-_ ]loop|quick[-_ ]wins|papercut[-_ ]finder|personal strategist|\bcuriosity\b|quick wins|\bpapercuts?\b/i;

test('the welcome page lists what is tracked using the server status words', () => {
  const src = read('react/src/pages/Welcome.tsx');
  assert.doesNotMatch(src, RETIRED);
  assert.match(src, /'\/metrics\/groups'/, 'reads the real metrics API');
  assert.match(src, /display_status !== 'retired'/);
  assert.match(src, /status_label/, 'shows the server-derived status label, not a browser guess');
  // Configured vs not configured is explicit.
  assert.match(src, /Not set up yet — nothing is tracked\./);
  assert.match(src, /tracking \$\{reportState\.groups\.length\} groups/);
  assert.match(src, /What you track/);
});

test('the welcome page offers adding, managing and viewing reports through real routes', () => {
  const src = read('react/src/pages/Welcome.tsx');
  assert.match(src, /to="\/tracking\/new"/);
  assert.match(src, /to="\/report"/);
  assert.match(src, /Set up your report/);
  assert.match(src, /Add something to track/);
  assert.match(src, /Open Daily report/);
  assert.match(src, /Pause, resume or retire anything under Tracking in the menu\./);
  assert.match(src, /arrives in Feed and under Daily report in the menu/);
  assert.match(src, /one sentence/i);
  assert.ok(!/\bDiscovery\b/.test(src), 'no unbuilt Discovery feature');
});

test('the Feed empty state names the Daily Report and links to tracking setup', () => {
  const src = read('react/src/pages/Content.tsx');
  assert.doesNotMatch(src, RETIRED);
  assert.match(src, /Your Daily Report arrives here each morning/);
  assert.match(src, /<Link to="\/tracking\/new">add something to track<\/Link>/);
  assert.ok(!/\bDiscovery\b/.test(src));
});

test('the Daily Report lives in the menu; the four primary destinations are unchanged', () => {
  const nav = read('react/src/components/PrimaryNav.tsx');
  const labels = [...nav.matchAll(/label: '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['Feed', 'Inbox', 'Artifacts', 'Work'], 'no new top-level tab');
  const menu = read('react/src/components/NavMenu.tsx');
  assert.match(menu, /to: '\/report', label: 'Daily report'/);
  assert.match(menu, /to: '\/tracking', label: 'Tracking'/);
  // Feed stays the active primary tab on the report routes.
  assert.match(nav, /pathname\.startsWith\('\/report'\)/);
});

test('the workspace styles keep the welcome report card usable at 44px targets', () => {
  const css = read('react/src/workflows.css');
  assert.match(css, /\.wel-start \.wel-btn \{[^}]*min-height: 44px/);
  assert.match(css, /\.wel-start-status\b/);
  assert.match(css, /\.wel-start-list\b/);
});
