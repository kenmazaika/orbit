#!/usr/bin/env node
// K12 retention-messaging review instrument (PROMPT §15, DESIGN D6).
//
// Seeds a folder of 12 temp files in the synthetic files-stack workspace in
// every retention state the UI distinguishes, then captures the Files root
// (collapsed + expanded mechanics), the folder (quiet rows + an actionable
// pending transfer), the viewer (durable temp, pending transfer, cloud state),
// and the upload tray sentence — at 390x844 and 1280x800 — with the
// measurements the K12 evidence records.
//
//   K12_SHOTS_DIR=evidence/K12/screenshots node scripts/retention-shots.mjs
//
// Review instrument only: no Cloudflare, no email, no bridge, no real records.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = process.env.K12_SHOTS_DIR || join(ROOT, 'screenshots', 'k12-retention');
const TMP = mkdtempSync(join(tmpdir(), 'k12-shots-'));
const VIEWPORTS = [[390, 844], [1280, 800]];
const HOUR = 3_600_000;
const DAY = 86_400_000;
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
mkdirSync(OUT, { recursive: true });
const server = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[files-stack] ${d}`));

const iso = (ms) => new Date(Date.now() + ms).toISOString();

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
}
const api = (p, o) => call('/api/v1' + p, o);
const hook = (p, body) => call(p, { method: 'POST', body });

async function uploadTemp(folderId, filename) {
  const fd = new FormData();
  fd.append('file', new Blob([PNG_1X1], { type: 'image/png' }), filename);
  fd.append('folder_id', folderId);
  const res = await fetch(base + '/api/v1/files', { method: 'POST', body: fd });
  const json = await res.json();
  if (!res.ok) throw new Error(`upload ${filename} -> ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  return json.file;
}

let browser;
try {
  let seeded;
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/__files`);
      if (r.ok) { seeded = (await r.json()).seeded; break; }
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!seeded) throw new Error('files stack did not start');

  const folder = (await api('/folders', { method: 'POST', body: { name: 'Retention review', parent_id: null } })).folder;
  const quiet = [];
  for (let i = 0; i < 8; i += 1) {
    const f = await uploadTemp(folder.id, `attested-${i + 1}.png`);
    await hook('/__retention', {
      fileId: f.id, retention_class: 'temp', durable_at: new Date().toISOString(), expires_at: iso((5 + i * 2) * DAY),
    });
    quiet.push(f);
  }
  const pending = [];
  for (let i = 0; i < 2; i += 1) {
    const f = await uploadTemp(folder.id, `pending-transfer-${i + 1}.png`);
    await hook('/__retention', { fileId: f.id, retention_class: 'temp', durable_at: null, expires_at: null, retention_state: null });
    pending.push(f);
  }
  const imminent = await uploadTemp(folder.id, 'imminent-expiry.png');
  await hook('/__retention', {
    fileId: imminent.id, retention_class: 'temp', durable_at: new Date().toISOString(), expires_at: iso(30 * HOUR),
  });
  const expired = await uploadTemp(folder.id, 'expired-copy.png');
  await hook('/__retention', {
    fileId: expired.id, retention_class: 'temp', durable_at: new Date().toISOString(),
    expires_at: iso(-DAY), retention_state: 'expired',
  });

  const cloudFile = quiet[1];
  await hook('/__evict', { fileId: cloudFile.id });
  await hook('/__stage-rehydrate', { fileId: cloudFile.id, ms: 500 });

  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const settle = async (page) => {
    await page.waitForNetworkIdle({ idleTime: 250, timeout: 10000 }).catch(() => {});
    await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
    await new Promise((r) => setTimeout(r, 160));
  };
  const pageAt = async (width, height) => {
    const page = await browser.newPage();
    const mobile = width < 760;
    await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
    if (mobile) {
      await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
    }
    return page;
  };
  const measurePage = (page) => page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    statementCount: document.querySelectorAll('[data-testid="retention-model-note"]').length,
    bannerCount: document.querySelectorAll('.files-policy-note').length,
    chipRows: Array.from(document.querySelectorAll('.files-row-item'))
      .filter((r) => r.querySelector('[data-file-chip]'))
      .map((r) => ({
        name: (r.querySelector('.files-name')?.textContent || '').trim(),
        chips: Array.from(r.querySelectorAll('[data-file-chip]')).map((c) => (c.textContent || '').trim()),
      })),
    viewerChips: Array.from(document.querySelectorAll('.fv-wrap [data-file-chip]')).map((c) => (c.textContent || '').trim()),
  }));

  const metrics = [];
  const shots = [];
  for (const [width, height] of VIEWPORTS) {
    const page = await pageAt(width, height);
    try {
      // Root — collapsed, then expanded mechanics.
      await page.goto(`${base}/files`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="retention-model-note"]');
      await settle(page);
      await page.screenshot({ path: join(OUT, `root-collapsed-${width}.png`) });
      shots.push(`root-collapsed-${width}.png`);
      metrics.push({ view: 'root-closed', width, ...(await measurePage(page)) });

      await page.evaluate(() => document.querySelector('[data-testid="retention-mechanics"] summary').click());
      await new Promise((r) => setTimeout(r, 180));
      await page.screenshot({ path: join(OUT, `root-expanded-${width}.png`) });
      shots.push(`root-expanded-${width}.png`);
      metrics.push({ view: 'root-expanded', width, ...(await measurePage(page)) });

      // Upload a real PNG → tray line + single policy sentence.
      const pngPath = join(TMP, `upload-probe-${width}.png`);
      writeFileSync(pngPath, PNG_1X1);
      const input = await page.$('input[type="file"]');
      await input.uploadFile(pngPath);
      await page.waitForSelector('.files-upload.done', { timeout: 12000 });
      await new Promise((r) => setTimeout(r, 120));
      await page.screenshot({ path: join(OUT, `tray-pending-${width}.png`) });
      shots.push(`tray-pending-${width}.png`);
      metrics.push({ view: 'upload-tray', width, ...(await measurePage(page)) });

      // Folder with 12 temp files: quiet rows, two actionable chips.
      await page.goto(`${base}/files/${folder.id}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.files-rows');
      await settle(page);
      await page.screenshot({ path: join(OUT, `folder-quiet-${width}.png`) });
      shots.push(`folder-quiet-${width}.png`);
      metrics.push({ view: 'folder-quiet', width, rows: 12, ...(await measurePage(page)) });

      // Viewer: durable temp (full wording).
      await page.goto(`${base}/files/${quiet[0].id}/view`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-viewer-state="ok"]');
      await settle(page);
      await page.screenshot({ path: join(OUT, `viewer-durable-temp-${width}.png`) });
      shots.push(`viewer-durable-temp-${width}.png`);
      metrics.push({ view: 'viewer-durable-temp', width, ...(await measurePage(page)) });

      // Viewer: pending transfer (no durable-copy claim).
      await page.goto(`${base}/files/${pending[0].id}/view`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-viewer-state="ok"]');
      await settle(page);
      await page.screenshot({ path: join(OUT, `viewer-pending-${width}.png`) });
      shots.push(`viewer-pending-${width}.png`);
      metrics.push({ view: 'viewer-pending', width, ...(await measurePage(page)) });

      // Viewer: cloud state for an evicted durable file.
      await hook('/__stage-rehydrate', { fileId: cloudFile.id, ms: 500 });
      await page.goto(`${base}/files/${cloudFile.id}/view`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.fv-img', { timeout: 20000 });
      await settle(page);
      await page.screenshot({ path: join(OUT, `viewer-cloud-${width}.png`) });
      shots.push(`viewer-cloud-${width}.png`);
      metrics.push({ view: 'viewer-cloud', width, ...(await measurePage(page)) });

      // Pending transfer inside its 7-day window (staged via response rewrite,
      // the value the real API reports from Jan 11).
      const target = pending[1];
      const soonIso = iso(5 * DAY);
      await page.evaluateOnNewDocument((fileId, pendingIso) => {
        const orig = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const res = await orig(...args);
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          if (!/\/api\/v1\/(files|folders)/.test(url)) return res;
          if (!(res.headers.get('content-type') || '').includes('application/json')) return res;
          const text = await res.clone().text();
          if (!text.includes(fileId)) return res;
          try {
            const data = JSON.parse(text);
            const patch = (obj) => { if (obj && obj.id === fileId && obj.pending_expires_at) obj.pending_expires_at = pendingIso; };
            if (Array.isArray(data.files)) data.files.forEach(patch);
            if (data.file) patch(data.file);
            return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers: res.headers });
          } catch { return res; }
        };
      }, target.id, soonIso);
      await page.goto(`${base}/files/${folder.id}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.files-rows');
      await settle(page);
      await page.screenshot({ path: join(OUT, `folder-pending-imminent-${width}.png`) });
      shots.push(`folder-pending-imminent-${width}.png`);
      metrics.push({ view: 'folder-pending-imminent', width, ...(await measurePage(page)) });
    } finally {
      await page.close();
    }
  }

  writeFileSync(join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2));
  console.log(JSON.stringify({
    out: OUT, shots: shots.length,
    summary: metrics.map((m) => ({
      view: m.view, width: m.width, overflow: m.overflow, statements: m.statementCount,
      banners: m.bannerCount, chipRows: m.chipRows?.map((r) => `${r.name}: ${r.chips.join(' | ')}`),
      viewerChips: m.viewerChips?.length ? m.viewerChips : undefined,
    })),
  }, null, 2));
} finally {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
}
