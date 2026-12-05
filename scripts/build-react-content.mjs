// The React bundle must not carry publication content: the workspace API is the only
// source of Feed rows (defect D6 — a build-time bake put one workspace's private notes
// and analytics reports inside the JS shipped to every user).
//
// This script used to parse src/content/{notes,reports}/*.md and write
// react/src/generated/content.json at build time. Nothing imports that file any more,
// so the only correct behaviour is to remove a leftover copy and stop.
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const outDir = join(root, 'react/src/generated');
const stale = join(outDir, 'content.json');

mkdirSync(outDir, { recursive: true });
if (existsSync(stale)) {
  rmSync(stale, { force: true });
  console.log('removed stale react/src/generated/content.json');
} else {
  console.log('build-react-content: nothing to do');
}
