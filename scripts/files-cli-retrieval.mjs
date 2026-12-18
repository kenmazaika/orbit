#!/usr/bin/env node
// Card 07 + ADDENDUM "Agent integration": prove an agent can ACTUALLY retrieve
// attached mixed file types through the Files API and the card-04 `orbit` CLI.
//
// Boots scripts/files-stack.mjs, uploads a PDF + markdown into an artifact
// through /api/v1, attaches them, then runs the real `orbit files ...` CLI as a
// subprocess against that same live HTTP API:
//   orbit files ls <folder-id>            list the artifact folder
//   orbit files get <folder-id>           recursive manifest
//   orbit files read <md-file-id>         inline text content
//   orbit files download <pdf-file-id>    binary bytes (sha256 verified)
// Marker lines starting with `$` are the commands; everything else is the CLI's
// own output.
//
//   node scripts/files-cli-retrieval.mjs [--out <file>]
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(process.env.HOME || '/home/matthew', 'orbit-cli/src/orbit.mjs');
const args = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const OUT = arg('out', join(tmpdir(), 'files-cli-retrieval.txt'));
const TMP = mkdtempSync(join(tmpdir(), 'orbit-cli-retrieval-'));

const lines = [];
const log = (s) => { lines.push(s); process.stdout.write(`${s}\n`); };

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const stack = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
let stackUp = false;
const until = Date.now() + 20_000;
while (Date.now() < until) {
  try { const r = await fetch(`${base}/__files`); if (r.ok) { stackUp = true; break; } } catch { /* not up */ }
  await new Promise((r) => setTimeout(r, 120));
}
if (!stackUp) { stack.kill('SIGTERM'); throw new Error('files stack did not start'); }
const seeded = (await (await fetch(`${base}/__files`)).json()).seeded;

const api = async (path, { method = 'GET', body } = {}) => {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};

try {
  const artifactId = seeded.artifacts.demo.id;
  const folder = (await api(`/artifacts/${artifactId}/folder`, { method: 'POST', body: {} })).folder;

  // Upload a PDF + markdown into the artifact folder, attach both as reference material.
  const pdfBytes = Buffer.from('%PDF-1.4\n% engineering report fixture\n%%EOF\n', 'latin1');
  const mdText = '# Research notes\n\n- Point one from the attached notes\n- Point two\n';
  const attach = async (filename, mime, bytes) => {
    const form = new FormData();
    form.set('folder_id', folder.id);
    form.set('file', new Blob([bytes], { type: mime }), filename);
    const res = await fetch(`${base}/api/v1/files`, { method: 'POST', body: form });
    const json = await res.json();
    if (!res.ok) throw new Error(`upload ${filename} → ${res.status} ${JSON.stringify(json)}`);
    return json.file;
  };
  const pdf = await attach('engineering-report.pdf', 'application/pdf', pdfBytes);
  const md = await attach('research-notes.md', 'text/markdown', Buffer.from(mdText));
  await api(`/artifacts/${artifactId}/files`, { method: 'POST', body: { file_ids: [pdf.id, md.id] } });

  log(`# Artifact ${artifactId}`);
  log(`# Folder ${folder.id} ${folder.name}`);
  log(`# PDF ${pdf.id}  MD ${md.id}`);

  const env = { ...process.env, ORBIT_URL: base, ORBIT_TOKEN: 'local-files-stack', HOME: TMP };
  const cli = (label, argv) => {
    log(`\n$ orbit ${argv.join(' ')}`);
    const out = execFileSync(process.execPath, [CLI, ...argv], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    log(out.trimEnd());
    return out;
  };

  const ls = cli('ls', ['files', 'ls', folder.id]);
  if (!ls.includes('engineering-report.pdf') || !ls.includes('research-notes.md')) throw new Error('ls missed the attachments');
  cli('get', ['files', 'get', folder.id, '--json']);
  const read = cli('read', ['files', 'read', md.id]);
  if (!read.includes('Point one from the attached notes')) throw new Error('read did not return the markdown content');
  const dest = join(TMP, 'engineering-report.pdf');
  cli('download', ['files', 'download', pdf.id, dest]);
  const got = readFileSync(dest);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  if (sha(got) !== sha(pdfBytes)) throw new Error('downloaded PDF bytes do not match the uploaded bytes');
  log(`\n# sha256(pdf) ${sha(got)} == uploaded ${sha(pdfBytes)} : match`);

  const pulled = join(TMP, 'pulled');
  cli('pull', ['files', 'pull', folder.id, pulled, '--json']);
  const pulledPdf = readFileSync(join(pulled, 'engineering-report.pdf'));
  const pulledMd = readFileSync(join(pulled, 'research-notes.md'), 'utf8');
  if (sha(pulledPdf) !== sha(pdfBytes) || !pulledMd.includes('Point one')) throw new Error('pull did not preserve file contents');
  log('\n# pull preserved both files byte-for-byte');
  log('\nRESULT: OK — the orbit CLI retrieved mixed attachment types (markdown text + PDF bytes) from the live Files API.');

  writeFileSync(OUT, `${lines.join('\n')}\n`);
  console.log(`\nwrote ${OUT}`);
} finally {
  stack.kill('SIGTERM');
}
