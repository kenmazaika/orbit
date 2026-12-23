#!/usr/bin/env node
// Files review + test stack: the built React app + the REAL /api/v1 object
// handler over the node:sqlite D1 shim, with a synthetic workspace seeded with
// folders and files (markdown, PNG screenshots, PDF) so the Files frontend can be
// driven and screenshotted without an account, an invite, or any private data.
//
// This is a review/test instrument, not a deployment: no Cloudflare, no email,
// no bridge. Browser requests are the workspace user (the same split
// worker/objects/api.ts makes for an authenticated session).
//
//   node scripts/files-stack.mjs --port 4425
//
// Seeded: Sprints (with Timely Rain: 3 markdown, 2 PNG, 1 PDF, plus an Archive
// subfolder), Artifacts, Projects, Reference, and a root-level welcome.md.
import http from 'node:http';
import zlib from 'node:zlib';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb, seedLegacy, makeBlobStore } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal, ensureWorkspace, createObject, createRevision, addAsset, claimAction } from '../worker/objects/service.ts';
import { createFolder, createTextFile, createBinaryFile } from '../worker/objects/files.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const port = Number(arg('port', '4425'));
const origin = `http://127.0.0.1:${port}`;
const WS = 'ws_files';
const principal = userPrincipal(WS);

/* ───────────────────────────────────────────────────────── tiny PNG + PDF ── */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
/** A screenshot-ish PNG: off-white board with a purple header band and a couple
 *  of grey rows — enough for a real thumbnail, no image dependency. */
function makePng(w, h, { hue = [109, 53, 197], accent = [114, 215, 184] } = {}) {
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * stride + 1 + x * 3;
      let r = 252, g = 249, b = 247;
      if (y < h * 0.16) { r = hue[0]; g = hue[1]; b = hue[2]; }
      else if (x > w * 0.12 && x < w * 0.88 && y > h * 0.28 && y < h * 0.36) { r = 232; g = 224; b = 244; }
      else if (x > w * 0.12 && x < w * 0.64 && y > h * 0.46 && y < h * 0.52) { r = 226; g = 222; b = 228; }
      else if (x > w * 0.12 && x < w * 0.74 && y > h * 0.6 && y < h * 0.66) { r = 236; g = 232; b = 237; }
      else if (x > w * 0.12 && x < w * 0.5 && y > h * 0.74 && y < h * 0.8) { r = accent[0]; g = accent[1]; b = accent[2]; }
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makePdf(title) {
  const text = String(title || 'Orbit').replace(/[()\\]/g, '');
  const body = [
    '%PDF-1.4',
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length 74>>stream\nBT /F1 18 Tf 72 700 Td (${text}) Tj ET\nendstream endobj`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
    'trailer<</Root 1 0 R/Size 6>>',
    '%%EOF',
  ].join('\n');
  return Buffer.from(body, 'latin1');
}

/* ────────────────────────────────────────────────────────────────── seeding ── */

const db = makeDb();
seedLegacy(db);
await ensureWorkspace(db);
const env = {
  ORBIT_OBJECTS_DB: db,
  ORBIT_FILES_BLOB_STORE: makeBlobStore(),
  ORBIT_STORAGE_ARTIFACTS: 'objects',
};

function must(result, what) {
  if (!result || result.error) throw new Error(`seed ${what} failed: ${JSON.stringify(result)}`);
  return result;
}
const ALL_IDS = [];
async function folder(name, parentId = null) {
  const f = must(await createFolder(db, principal, { name, parentId }), `folder ${name}`).folder;
  ALL_IDS.push(f.id);
  return f;
}
async function md(folderId, filename, content) {
  const f = must(await createTextFile(db, principal, { folderId, filename, content }), `text ${filename}`).file;
  ALL_IDS.push(f.id);
  return f;
}
async function bin(folderId, filename, bytes, mime) {
  const f = must(await createBinaryFile(db, principal, env, { folderId, filename, bytes, mime }), `binary ${filename}`).file;
  ALL_IDS.push(f.id);
  return f;
}
function setUpdated(id, iso) {
  db.raw.prepare('UPDATE obj_objects SET updated_at = ? WHERE id = ?').run(iso, id);
}
const now = Date.now();
const ago = (ms) => new Date(now - ms).toISOString();
const HOUR = 3_600_000, DAY = 86_400_000;

const sprints = await folder('Sprints');
const timely = await folder('Timely Rain', sprints.id);
const archive = await folder('Archive', sprints.id);
const projects = await folder('Projects');
const reference = await folder('Reference');
const artifactsRoot = await folder('Artifacts');

const instructions = await md(timely.id, 'sprint-instructions.md', `# Timely Rain

The goal of this sprint is to improve the experience of working with an agent in Orbit.

## Proposed changes

- Simplify the proposed plan screen.
- Allow workflow selection before drafting.
- Improve the artifact close-out experience.

## Testing

Run an end-to-end clean-room test before deploying.
`);
const plan = await md(timely.id, 'proposed-plan.md', `# Proposed plan

1. Files — durable context for the workspace.
2. Explore — dictation, titles, proposed plan.
3. Inbox — direct execute, full workflow choice.

## Notes

Keep the folder as the unit of context. Copy ID is the handoff.
`);
const mock1 = await bin(timely.id, 'mobile-work-mock.png', makePng(360, 240), 'image/png');
const mock2 = await bin(timely.id, 'close-out-mock.png', makePng(360, 240, { hue: [47, 143, 116], accent: [109, 53, 197] }), 'image/png');
const report = await bin(timely.id, 'previous-test-report.pdf', makePdf('Previous test report'), 'application/pdf');

await md(archive.id, 'retrospective.md', '# Retrospective\n\nWhat worked, what did not.\n');
await md(archive.id, 'scope-notes.txt', 'Scope notes for the previous sprint.\n');

await md(artifactsRoot.id, 'onboarding-article.md', '# Onboarding article\n\nDraft body.\n');
const artImg = await bin(artifactsRoot.id, 'cover-candidate.png', makePng(320, 200, { hue: [90, 60, 160] }), 'image/png');

const projA = await folder('Notes from the Loop', projects.id);
const projB = await folder('Orbit', projects.id);
const projC = await folder('QBall', projects.id);
await md(projA.id, 'publishing-cadence.md', '# Publishing cadence\n\nTwo notes a week, one long read a month.\n');
await md(projB.id, 'roadmap.md', '# Orbit roadmap\n\nFiles, Explore, Inbox.\n');
await md(projC.id, 'conventions.md', '# QBall conventions\n\nOne bundle per piece of work.\n');

await md(reference.id, 'house-style.md', '# House style\n\nNo em dashes in headlines. Short paragraphs.\n');
await md(reference.id, 'sources.csv', 'name,url\nOrbit,https://orbit.example\nHermes,https://nous.example\n');
await md(reference.id, 'reading-list.txt', 'The Pragmatic Engineer\nEvery\nStratechery\n');
await bin(reference.id, 'brand-mark.png', makePng(200, 200, { hue: [23, 22, 25], accent: [109, 53, 197] }), 'image/png');

const welcome = await md(null, 'welcome.md', '# Welcome to Orbit Files\n\nPut the material for a piece of work in one folder, then copy the folder ID.\n');

// Timestamps: Timely Rain is "just now"; the rest age out so the Recent list and
// the "Updated today / yesterday / Dec 12" lines are real, not hard-coded.
const closeOut = await md(timely.id, 'close-out-notes.md', `# Close-out notes

- Shipping the Files frontend behind the normal release chain.
- Staging smoke + clean-room before production.
`);
const FRESH = new Set([instructions.id, plan.id, closeOut.id, mock1.id, mock2.id, report.id, timely.id]);
for (const id of ALL_IDS) if (!FRESH.has(id)) setUpdated(id, ago(3 * DAY));
setUpdated(instructions.id, ago(10_000));
setUpdated(report.id, ago(20_000));
setUpdated(closeOut.id, ago(DAY - 2 * HOUR));
setUpdated(plan.id, ago(HOUR));
setUpdated(mock1.id, ago(2 * HOUR));
setUpdated(mock2.id, ago(3 * HOUR));
setUpdated(timely.id, ago(20_000));
setUpdated(sprints.id, ago(60_000));
setUpdated(artifactsRoot.id, ago(DAY - 3 * HOUR));
setUpdated(artImg.id, ago(DAY - 4 * HOUR));
setUpdated(projects.id, ago(4 * DAY));
setUpdated(reference.id, ago(7 * DAY));
setUpdated(welcome.id, ago(9 * DAY));
setUpdated(archive.id, ago(12 * DAY));
db.raw.prepare('UPDATE obj_objects SET updated_at = ? WHERE id IN (?, ?, ?)').run(ago(DAY - 5 * HOUR), projA.id, projB.id, projC.id);

/* ─────────────────────────────────────────────────────── artifact fixtures ── */
// Card 07: two artifacts with no attachments yet (the artifact folder is created
// lazily by the first picker attach, so the Files listing is unchanged). The
// browser suite drives the picker on these.
const artDemo = await createObject(db, principal, {
  kind: 'orbit.artifact', title: 'The Backup Way Into My Agent Machine', externalId: 'art_stack_demo',
});
await createRevision(db, principal, artDemo.id, {
  content: '# The Backup Way Into My Agent Machine\n\nHow I keep a working path into the machine that runs my agents.\n\n## The setup\n\nOne box in the office, reachable from anywhere.\n',
  source: 'seed',
});
const artSecond = await createObject(db, principal, {
  kind: 'orbit.artifact', title: 'A Second Article Reusing Assets', externalId: 'art_stack_second',
});
await createRevision(db, principal, artSecond.id, {
  content: '# A Second Article Reusing Assets\n\nDraft body for the second artifact.\n',
  source: 'seed',
});
// One pre-migration legacy asset on the demo artifact (no folder, no file) so the
// tray's legacy compatibility path is exercised too.
const legacyAsset = await addAsset(db, principal, artDemo.id, {
  filename: 'legacy-upload.png', mime: 'image/png', bytes: makePng(320, 200, { hue: [60, 60, 160] }),
  instruction: 'Uploaded before the Files migration',
});

/* ───────────────────────────────────────────────── workflow registry ────── */
// Installed-workflow catalog rows (the synchronized skill catalog the Work
// composer's selector reads). One artifact workflow + one explore workflow so
// "start work with this folder" can pick from the existing registry.
const wfAt = new Date().toISOString();
const insertWorkflow = db.raw.prepare(
  `INSERT OR REPLACE INTO obj_workflows
     (workspace_id, skill, workflow, label, description, path, result_kind, active, synced_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
);
insertWorkflow.run(WS, 'review-sprint', 'artifact', 'Review sprint',
  'Reads the folder and proposes the next step', '/skills/review-sprint', 'other', wfAt);
insertWorkflow.run(WS, 'working-draft', 'artifact', 'Working draft',
  'Drafts a document from the inputs', '/skills/working-draft', 'revision', wfAt);
insertWorkflow.run(WS, 'socratic-explore', 'explore', 'Socratic explore',
  'Thinks an idea through before committing to it', '/skills/socratic-explore', 'other', wfAt);

const seeded = {
  folders: {
    root: null, sprints: sprints.id, timely: timely.id, archive: archive.id,
    projects: projects.id, reference: reference.id, artifacts: artifactsRoot.id,
    projA: projA.id, projB: projB.id, projC: projC.id,
  },
  files: {
    instructions: instructions.id, plan: plan.id,
    mock1: mock1.id, mock2: mock2.id, report: report.id, welcome: welcome.id,
  },
  artifacts: {
    demo: { id: artDemo.id, externalId: 'art_stack_demo' },
    second: { id: artSecond.id, externalId: 'art_stack_second' },
    legacyAssetId: legacyAsset.id,
  },
};

/* ────────────────────────────────────────────────────────────────── serving ── */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.webp': 'image/webp',
};
function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  let file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end('forbidden'); return; }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(readFileSync(file));
}

const staged = new Map();   // C06: fileId → staged retrieval state for UI tests

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname === '/__files') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, seeded }));
      return;
    }
    // C06 test hooks: stage an on-demand retrieval without waiting for a real
    // bridge. `rehydrate` answers 202 + "rehydrating" status until `ms` elapses,
    // then "active" (bytes are already present, so the viewer renders them).
    // `unavailable` forces the 503 / failed-restore state. Test instrument only.
    if ((url.pathname === '/__stage-rehydrate' || url.pathname === '/__stage-unavailable' || url.pathname === '/__stage-clear') && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const fileId = String(body.fileId || '');
      if (!fileId) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"fileId_required"}'); return; }
      if (url.pathname === '/__stage-clear') staged.delete(fileId);
      else if (url.pathname === '/__stage-unavailable') {
        const reason = String(body.reason || 'durable_copy_missing');
        if (body.via === 'status') staged.set(fileId, { mode: 'failing', reason, until: Date.now() + Math.max(0, Number(body.ms ?? 1200)) });
        else staged.set(fileId, { mode: 'unavailable', reason });
      } else staged.set(fileId, { mode: 'rehydrating', until: Date.now() + Math.max(0, Number(body.ms ?? 2000)) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fileId, staged: staged.get(fileId) || null }));
      return;
    }
    // C06 test hook: really evict a file's cloud bytes (durable attestation +
    // missing blob + expired marker) so list/get render the `evicted` state
    // without running the GC sweep. Test instrument only.
    if (url.pathname === '/__evict' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const fileId = String(body.fileId || '');
      const row = db.raw.prepare("SELECT id, data_json FROM obj_objects WHERE id = ? AND kind = 'orbit.file'").get(fileId);
      if (!row) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
      const data = JSON.parse(row.data_json || '{}');
      const versionId = String(data.current_version_id || '');
      const now = new Date().toISOString();
      db.raw.prepare('UPDATE obj_file_versions SET durable_at = ?, blob_missing_at = ? WHERE id = ? AND file_id = ?').run(now, now, versionId, fileId);
      db.raw.prepare('UPDATE obj_objects SET durable_at = ?, data_json = json_set(data_json, \'$.retention_state\', \'expired\') WHERE id = ?').run(now, fileId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fileId, versionId }));
      return;
    }
    // Test hook (K12 messaging review): stage a file's retention fields without
    // running the GC sweep — retention_class, expires_at, durable_at and the
    // data_json retention_state. Test instrument only.
    if (url.pathname === '/__retention' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const fileId = String(body.fileId || '');
      const row = db.raw.prepare("SELECT id, data_json FROM obj_objects WHERE id = ? AND kind = 'orbit.file'").get(fileId);
      if (!row) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
      const data = JSON.parse(row.data_json || '{}');
      if (body.retention_state === null) delete data.retention_state;
      else if (body.retention_state) data.retention_state = String(body.retention_state);
      db.raw.prepare(
        'UPDATE obj_objects SET retention_class = ?, expires_at = ?, durable_at = ?, data_json = ? WHERE id = ?',
      ).run(
        body.retention_class === undefined ? 'temp' : body.retention_class,
        body.expires_at === undefined ? null : body.expires_at,
        body.durable_at === undefined ? null : body.durable_at,
        JSON.stringify(data), fileId,
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fileId }));
      return;
    }
    if (url.pathname.startsWith('/api/v1')) {
      // Staged retrieval interception (C06 browser tests).
      const contentMatch = url.pathname.match(/^\/api\/v1\/files\/([^/]+)\/content$/);
      const statusMatch = url.pathname.match(/^\/api\/v1\/files\/([^/]+)\/content-status$/);
      if (contentMatch) {
        const s = staged.get(decodeURIComponent(contentMatch[1]));
        if (s && (s.mode === 'rehydrating' || s.mode === 'failing') && Date.now() < s.until) {
          res.writeHead(202, { 'content-type': 'application/json', 'retry-after': '2', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: 'rehydrating', state: 'rehydrating', file_id: decodeURIComponent(contentMatch[1]), version_id: null, job_id: 'fjob_stage', retry_after_ms: 1500 }));
          return;
        }
        if (s && s.mode === 'unavailable') {
          res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '30', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: 'rehydration_unavailable', state: 'evicted', file_id: decodeURIComponent(contentMatch[1]), unavailable_reason: s.reason, retry_after_ms: 30 }));
          return;
        }
      }
      if (statusMatch) {
        const fid = decodeURIComponent(statusMatch[1]);
        const s = staged.get(fid);
        if (s) {
          const nowIso = new Date().toISOString();
          const staleIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
          if (s.mode === 'unavailable') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              file_id: fid, version_id: null, state: 'evicted', content_available: false,
              retention_state: 'expired', expires_at: null,
              durable: { attested: true, attested_at: nowIso, bytes: null, sha256: null },
              job: { id: 'fjob_stage', state: 'failed', attempts: 1, max_attempts: 5, reason: 'content', last_error: s.reason, next_attempt_at: null, completed_at: nowIso },
              retry_after_ms: 1500, bridge_last_seen_at: staleIso, unavailable_reason: s.reason, retrieval: 'on_demand',
            }));
            return;
          }
          if (s.mode === 'failing') {
            const failed = Date.now() >= s.until;
            if (failed) staged.delete(fid);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(failed ? {
              file_id: fid, version_id: null, state: 'evicted', content_available: false,
              retention_state: 'expired', expires_at: null,
              durable: { attested: true, attested_at: nowIso, bytes: null, sha256: null },
              job: { id: 'fjob_stage', state: 'failed', attempts: 1, max_attempts: 5, reason: 'content', last_error: s.reason, next_attempt_at: null, completed_at: nowIso },
              retry_after_ms: 1500, bridge_last_seen_at: staleIso, unavailable_reason: s.reason, retrieval: 'on_demand',
            } : {
              file_id: fid, version_id: null, state: 'rehydrating', content_available: false,
              retention_state: 'expired', expires_at: null,
              durable: { attested: true, attested_at: nowIso, bytes: null, sha256: null },
              job: { id: 'fjob_stage', state: 'claimed', attempts: 1, max_attempts: 5, reason: 'content', last_error: null, next_attempt_at: null, completed_at: null },
              retry_after_ms: 1500, bridge_last_seen_at: nowIso, unavailable_reason: null, retrieval: 'on_demand',
            }));
            return;
          }
          if (s.mode === 'rehydrating') {
            const active = Date.now() >= s.until;
            if (active) staged.delete(fid);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              file_id: fid, version_id: null,
              state: active ? 'active' : 'rehydrating',
              content_available: active,
              retention_state: active ? 'active' : 'expired', expires_at: null,
              durable: { attested: true, attested_at: nowIso, bytes: null, sha256: null },
              job: { id: 'fjob_stage', state: active ? 'done' : 'claimed', attempts: 1, max_attempts: 5, reason: 'content', last_error: null, next_attempt_at: null, completed_at: active ? nowIso : null },
              retry_after_ms: active ? null : 1500,
              bridge_last_seen_at: nowIso,
              unavailable_reason: null,
              retrieval: active ? null : 'on_demand',
            }));
            return;
          }
        }
      }
    }
    // Test hook: expire a file (accelerated TTL) so a browser run can render the
    // viewer's expired state without waiting days. Test instrument only.
    if (url.pathname === '/__expire' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const fileId = String(body.fileId || '');
      // A genuinely expired unattested file (C05B: a past expires_at is inert for
      // pending transfers, so mark the row expired as the GC sweep would).
      const info = db.raw.prepare(
        "UPDATE obj_objects SET retention_class = 'temp', expires_at = ?, data_json = json_set(data_json, '$.retention_state', 'expired') WHERE id = ? AND kind = 'orbit.file'",
      ).run(String(body.expiresAt || '2020-01-01T00:00:00.000Z'), fileId);
      res.writeHead(info.changes ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: Boolean(info.changes), fileId }));
      return;
    }
    // Test hook: claim the session's pending work.* action the way the bridge
    // does, so a browser run can freeze the input snapshot at execution start
    // without a live agent.
    if (url.pathname === '/__claim' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const ref = String(body.workId || '');
      const workRow = db.raw.prepare(
        "SELECT id FROM obj_objects WHERE kind = 'orbit.work' AND deleted_at IS NULL AND (external_id = ? OR id = ?)",
      ).get(ref, ref);
      const action = workRow && db.raw.prepare(
        "SELECT id FROM obj_agent_actions WHERE object_id = ? AND action LIKE 'work.%' AND status = 'pending' ORDER BY created_at ASC LIMIT 1",
      ).get(workRow.id);
      if (!action) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'no_pending_action' }));
        return;
      }
      const claimed = await claimAction(db, principal, action.id, 'test-bridge');
      res.writeHead(claimed.ok ? 200 : 409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...claimed, action_id: action.id }));
      return;
    }
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method, headers: req.headers, ...(body ? { body, duplex: 'half' } : {}),
      });
      const response = await handleObjectsApi(request, env, url, { authed: true, principal });
      if (!response) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`files stack error: ${e.stack || e.message}`);
  }
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ ok: true, origin, seeded }) + '\n');
});
