#!/usr/bin/env node
// Local preview for the Feed and Inbox feedback controls.
//
// Serves the real React build (react/dist) plus the real /api/v1 object handler over
// the node:sqlite D1 shim. Screenshots therefore show the implemented product reading
// and writing persisted state through the same routes a deployment uses: no network,
// no Cloudflare, no mocked API.
//
// Usage:
//   node scripts/feedback-preview.mjs --port 4190
//
// The seed is deliberately ordinary: three dispatched notes and three inbox items, one
// of each already carrying feedback, so the first screenshot proves a rating survives a
// reload rather than only appearing after a click.

import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../tests/objects/d1-shim.mjs';
import { handleObjectsApi } from '../worker/objects/api.ts';
import { userPrincipal } from '../worker/objects/service.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'react', 'dist');
const WS = 'ws_ken';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const port = Number(arg('port', '4190'));
const origin = `http://127.0.0.1:${port}`;

const db = makeDb();
const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects', ORBIT_ARTIFACT_BRIDGE_TOKEN: 'preview-token' };
const principal = userPrincipal(WS);

async function api(path, { method = 'GET', body } = {}) {
  const url = new URL(origin + '/api/v1' + path);
  const request = new Request(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handleObjectsApi(request, env, url, { authed: true, principal });
  let parsed = null;
  try { parsed = await res.clone().json(); } catch { /* empty */ }
  return { status: res.status, body: parsed };
}

function ok(res, what) {
  if (res.status >= 300) throw new Error(`${what}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const days = (n) => new Date(Date.now() - n * 86400_000).toISOString();

const DISPATCHES = [
  {
    slug: 'weekly-market-scan-dec-05',
    title: 'Weekly market scan: the two signals worth a meeting',
    summary: 'Warehouse pricing is firming and the mid-market buying cycle shortened by nine days. Everything else in the scan was noise.',
    tags: ['Research'],
    publishedAt: days(1),
    content: [
      '## What changed this week',
      '',
      'Two signals survived the filter: warehouse pricing firmed across three of the four',
      'regions we track, and the mid-market buying cycle shortened by nine days.',
      '',
      '## Why they matter',
      '',
      'The pricing move is early but consistent. The shorter cycle is the one I would act',
      'on: two of the three deals that closed this month skipped the second demo entirely.',
      '',
      '## What I would do',
      '',
      'Ask the sales team whether the second demo is still earning its slot, and hold the',
      'pricing question until the next scan confirms the trend.',
    ].join('\n'),
  },
  {
    slug: 'hiring-loop-notes',
    title: 'Hiring loop notes: where the process actually stalls',
    summary: 'The loop is not slow at the top. It stalls between the take-home review and the panel, and the delay is ours.',
    tags: ['Update'],
    publishedAt: days(3),
    content: [
      '## The short version',
      '',
      'Median time from take-home to panel is eleven days. The work itself is not the',
      'bottleneck; scheduling is.',
      '',
      '## Evidence',
      '',
      '- Four of five candidates waited on us, not on themselves.',
      '- Two offers were lost to a faster loop elsewhere.',
      '- Reviewers report the rubric is fine; the handoff is not.',
      '',
      '## Recommendation',
      '',
      'Book the panel before the take-home goes out. It removes the gap entirely.',
    ].join('\n'),
  },
  {
    slug: 'pricing-experiment-readout',
    title: 'Pricing experiment readout: the annual toggle did the work',
    summary: 'The monthly price change moved nothing. The annual toggle moved conversion by 6 points, and that is the whole result.',
    tags: ['Review'],
    publishedAt: days(5),
    content: [
      '## Result',
      '',
      'Changing the monthly price did not move conversion (n=1,920, p=0.61). Adding the',
      'annual toggle did: conversion up 6 points, refunds flat.',
      '',
      '## Interpretation',
      '',
      'People were not price-sensitive; they were commitment-sensitive. The toggle let',
      'them choose a smaller commitment without a smaller price.',
      '',
      '## Next',
      '',
      'Keep the toggle. Drop the monthly price change from the roadmap.',
    ].join('\n'),
  },
];

const INBOX = [
  {
    type: 'decision',
    title: 'Approve the revised onboarding copy',
    summary: 'The rewrite removes the second setup step and shortens the first screen. Ready for your call.',
    label: 'Decision',
    body: 'The revised copy drops the workspace-name step and moves the integration hint to the first screen.',
    choices: ['Approve as written', 'Request changes', 'Something else'],
    instruction: 'Add what should change',
    details: {
      why: 'Onboarding completion is the largest drop-off in the funnel, and the second step is where most people leave.',
      goal: 'Ship the shorter first screen this week.',
      effort: 'Copy is written; engineering is a one-line change.',
      expected: 'Fewer abandonments at step two without hurting workspace naming.',
      next_steps: ['Review the exact copy', 'Approve or note changes', 'Hand to engineering'],
      links: [{ label: 'Current onboarding', url: 'https://orbit.notesfromtheloop.com/notes/hiring-loop-notes' }],
    },
  },
  {
    type: 'message',
    title: 'Staging passed the checkout smoke test',
    summary: 'All nine checkout scenarios passed on staging this morning. No action needed unless you want the details.',
    label: 'Update',
    body: 'Nine scenarios, nine passes. The retry path is the only one that changed.',
    details: {
      why: 'Checkout is the last manual gate before the release.',
      next_steps: ['Nothing — recorded for the release note'],
    },
  },
  {
    type: 'message',
    title: 'Two candidates need a scheduling decision by Friday',
    summary: 'Both panel slots are Thursday. One candidate can only do mornings, the other only afternoons.',
    label: 'Update',
    body: 'The panel can run split, or one candidate waits a week.',
    details: {
      why: 'A week of delay is the pattern the hiring notes flagged.',
      efforts: 'Two calendar moves.',
    },
  },
];

async function seed() {
  const published = [];
  for (const d of DISPATCHES) {
    ok(await api('/dispatches', {
      method: 'POST',
      body: { slug: d.slug, title: d.title, summary: d.summary, content: d.content, tags: d.tags },
    }), `dispatch ${d.slug}`);
    ok(await api(`/dispatches/${d.slug}/publish`, {
      method: 'POST', body: { published_at: d.publishedAt },
    }), `publish ${d.slug}`);
    published.push(ok(await api(`/dispatches/${d.slug}`), `read ${d.slug}`).dispatch);
  }

  // A structured Daily Report with its mirrored Dispatch (slug = report_date,
  // tag "Daily report") — the most common Feed open in a real workspace (C04-3).
  const REPORT_DATE = '2026-12-29';
  ok(await api('/reports', {
    method: 'POST',
    body: {
      report_date: REPORT_DATE,
      headline: 'Morning report',
      summary: 'A calm day across the tracked groups.',
      sections: [],
    },
  }), 'seed daily report');

  const items = [];
  for (const item of INBOX) {
    const made = ok(await api('/inbox', { method: 'POST', body: item }), `inbox ${item.title}`);
    items.push(made.item);
  }

  // Feedback that already exists: one note and one inbox item, so a screenshot taken
  // before any click shows persisted state rather than a pristine demo.
  const note = published[1];
  ok(await api('/feedback/ratings', {
    method: 'POST',
    body: {
      targetObjectId: note.id, targetRevisionId: note.currentRevisionId, contentHash: note.content_hash,
      tags: ['fb.usefulness.useful', 'fb.impact.saved_time', 'fb.actionability.actionable'],
      comment: 'The recommendation is the part I needed.', idempotencyKey: 'seed-note',
    },
  }), 'seed note rating');

  const message = items[1];
  ok(await api('/feedback/ratings', {
    method: 'POST',
    body: {
      targetObjectId: message.object_id, contentHash: message.content_hash,
      tags: ['fb.usefulness.not_useful', 'fb.scope.too_generic'],
      idempotencyKey: 'seed-inbox',
    },
  }), 'seed inbox rating');

  return { dispatches: published.map((d) => d.slug), inbox: items.map((i) => i.object_id), report: REPORT_DATE };
}

const seeded = await seed();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) { res.writeHead(403).end('forbidden'); return; }
  let target = file;
  if (!existsSync(target) || statSync(target).isDirectory()) target = join(DIST, 'index.html');
  const ext = extname(target).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(readFileSync(target));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname.startsWith('/api/v1')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        ...(body ? { body, duplex: 'half' } : {}),
      });
      const response = await handleObjectsApi(request, env, url, { authed: true, principal });
      if (!response) { res.writeHead(404).end(); return; }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (url.pathname === '/__preview') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ port, seeded }));
      return;
    }
    serveStatic(url.pathname, res);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`preview error: ${e.stack || e.message}`);
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`feedback preview ${origin}\n`);
});
