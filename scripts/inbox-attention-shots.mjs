#!/usr/bin/env node
// K10 Inbox attention-queue review instrument: seeds the sanitized K10 fixtures
// (short update, Bureau-of-Noodles-style sprint completion, single decision,
// Batch 2, plus legacy variants) into the files-stack workspace through the real
// API and captures screenshots at phone and desktop widths.
//
//   node scripts/inbox-attention-shots.mjs --prefix after   # -> screenshots/k10-inbox/after-*.png
//
// K10_SHOTS_DIR overrides the output directory. Review instrument only: no
// Cloudflare, no email, no bridge, no real records.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const PREFIX = arg('prefix', 'shot');
const OUT = process.env.K10_SHOTS_DIR || join(ROOT, 'screenshots', 'k10-inbox');
const FIX = JSON.parse(readFileSync(join(ROOT, 'tests/objects/fixtures/k10-inbox-fixtures.json'), 'utf8'));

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

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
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

  const mk = async (folderId, filename, content, mime = 'text/markdown') => {
    const made = await api('/files', { method: 'POST', body: { folder_id: folderId, filename, content, mime } });
    return made.file;
  };
  const timely = seeded.folders.timely;
  const startHere = await mk(timely, '00-START-HERE.md',
    '# Field research sprint — start here\n\nArticle map, section material and links to every file.\n');
  const brief = await mk(timely, '01-EDITORIAL-EVIDENCE-BRIEF.md',
    '# Editorial evidence brief\n\nWhat the 30-day audit actually measured.\n');
  const packet = await mk(timely, 'batch-2-packet.md',
    '# Batch 2 approval packet\n\nTwelve external actions with drafts and IDs.\n');
  const itemList = await mk(timely, 'batch-2-items.json', '{"items":[]}\n', 'application/json');
  const hnNotes = await mk(timely, 'hacker-news-notes.md', '# Hacker News notes\n\nOne reply, drafted.\n');
  const checks = await mk(timely, 'evidence-and-checks.md', '# Evidence and checks\n\nOne row per item.\n');
  const decision = await mk(timely, 'decision-brief.md', '# Decision brief\n\nRenewal vs open-source stack.\n');
  const doomed = await mk(timely, 'removed-attachment.md', '# Removed attachment\n');
  await api(`/files/${doomed.id}`, { method: 'DELETE' });

  const SLOTS = {
    sprint_index: { kind: 'file', id: startHere.id },
    evidence_brief: { kind: 'file', id: brief.id },
    overview_visual: { kind: 'file', id: seeded.files.report },
    sprint_folder: { kind: 'folder', id: timely },
    packet: { kind: 'file', id: packet.id },
    item_list: { kind: 'file', id: itemList.id },
    hn_notes: { kind: 'file', id: hnNotes.id },
    evidence_checks: { kind: 'file', id: checks.id },
    decision_brief: { kind: 'file', id: decision.id },
    missing_attachment: { kind: 'file', id: doomed.id },
  };

  const bind = (def) => {
    const out = { ...def };
    if (Array.isArray(def.refs)) {
      out.refs = def.refs.map(({ slot, ...rest }) => {
        const target = SLOTS[slot];
        if (!target) throw new Error(`unknown ref slot ${slot}`);
        return { kind: target.kind, id: target.id, ...rest };
      });
    }
    return out;
  };

  const seededItems = {};
  // Oldest first: the list renders newest-first, so the four main cases end up on
  // top and the legacy variants below them.
  const order = [
    ['legacy', 'long_note_no_refs'], ['legacy', 'dead_ref_only'], ['legacy', 'large_link_set'],
    ['legacy', 'empty_message'], ['legacy', 'long_title'],
    ['cases', 'batch_legacy'], ['cases', 'batch_decision'], ['cases', 'single_decision'],
    ['cases', 'sprint_completion_derived'], ['cases', 'short_update'], ['cases', 'sprint_completion'],
  ];
  for (const [group, name] of order) {
    const made = await api('/inbox', { method: 'POST', body: bind(FIX[group][name]) });
    seededItems[name] = made.item;
  }

  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const settle = async (page) => {
    await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
    await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
    await new Promise((r) => setTimeout(r, 160));
  };
  const pageAt = async (width, height) => {
    const page = await browser.newPage();
    const mobile = width < 760;
    await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
    if (mobile) {
      await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
    }
    return page;
  };
  const open = async (page, path = '/inbox') => {
    await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
    await settle(page);
  };
  const scrollTo = async (page, name) => {
    const objectId = seededItems[name]?.object_id;
    await page.evaluate((id) => {
      const el = document.getElementById(`ib-${id}`);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start' });
      // Clear the sticky header so the title is not clipped in the capture.
      window.scrollBy(0, -84);
    }, objectId);
    await new Promise((r) => setTimeout(r, 200));
  };

  const shots = [];
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    const page = await pageAt(width, height);
    try {
      await open(page);
      await page.screenshot({ path: join(OUT, `${PREFIX}-${width}-inbox-list.png`) });
      shots.push(`${PREFIX}-${width}-inbox-list.png`);
      for (const name of ['sprint_completion', 'sprint_completion_derived', 'short_update', 'single_decision', 'batch_decision', 'batch_legacy', 'long_title', 'large_link_set', 'dead_ref_only', 'empty_message', 'long_note_no_refs']) {
        await scrollTo(page, name);
        await page.screenshot({ path: join(OUT, `${PREFIX}-${width}-${name.replace(/_/g, '-')}.png`) });
        shots.push(`${PREFIX}-${width}-${name.replace(/_/g, '-')}.png`);
      }
    } finally {
      await page.close();
    }
  }

  // Expanded states at phone width: full note open, batch items open.
  {
    const page = await pageAt(390, 1000);
    try {
      await open(page);
      await scrollTo(page, 'sprint_completion');
      await page.evaluate((id) => {
        const item = document.getElementById(`ib-${id}`);
        item?.querySelector('.ib-note-toggle')?.click();
      }, seededItems.sprint_completion.object_id);
      await new Promise((r) => setTimeout(r, 180));
      await page.screenshot({ path: join(OUT, `${PREFIX}-390-sprint-completion-expanded.png`) });
      shots.push(`${PREFIX}-390-sprint-completion-expanded.png`);

      await scrollTo(page, 'batch_decision');
      await page.evaluate((id) => {
        const item = document.getElementById(`ib-${id}`);
        [...item.querySelectorAll('button')].find((b) => /details/i.test(b.textContent || ''))?.click();
      }, seededItems.batch_decision.object_id);
      await new Promise((r) => setTimeout(r, 180));
      await page.evaluate((id) => {
        const item = document.getElementById(`ib-${id}`);
        const det = item?.querySelector('.ib-items');
        if (det) det.open = true;
      }, seededItems.batch_decision.object_id);
      await new Promise((r) => setTimeout(r, 180));
      await page.screenshot({ path: join(OUT, `${PREFIX}-390-batch-items-open.png`) });
      shots.push(`${PREFIX}-390-batch-items-open.png`);
    } finally {
      await page.close();
    }
  }

  // Narrow-phone and large-phone checks for the sprint completion title width.
  for (const width of [375, 430]) {
    const page = await pageAt(width, 844);
    try {
      await open(page);
      await scrollTo(page, 'sprint_completion');
      await page.screenshot({ path: join(OUT, `${PREFIX}-${width}-sprint-completion.png`) });
      shots.push(`${PREFIX}-${width}-sprint-completion.png`);
    } finally {
      await page.close();
    }
  }

  process.stdout.write(JSON.stringify({ ok: true, out: OUT, shots, seeded: Object.fromEntries(Object.entries(seededItems).map(([k, v]) => [k, v.object_id])) }, null, 1) + '\n');
} finally {
  await browser?.close().catch(() => {});
  server.kill('SIGTERM');
}
