// Rendered (real Chrome, real Vite build, real /api/v1 handler over the D1 shim)
// coverage for the Artifact chat pane (card E).
//
// The defect this pins: after submitting feedback the person's own words were
// not shown until the agent finished, Retry re-sent with a fresh idempotency key
// (which appended a second copy), and attachments were not attributable to the
// message that carried them. These tests exercise the surface a reader actually
// uses, at desktop and mobile widths.
//
//   node --test tests/browser/artifact-chat.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeDb } from '../objects/d1-shim.mjs';
import {
  userPrincipal, ensureWorkspace, createObject, createRevision, addAsset,
  artifactState, submitFeedback, claimAction, completeAction, failAction,
} from '../../worker/objects/service.ts';
import { handleObjectsApi } from '../../worker/objects/api.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const reactDir = path.resolve(here, '../../react');
const chrome = '/usr/bin/google-chrome';
const canRender = existsSync(chrome) && existsSync(path.join(reactDir, 'node_modules/vite'));
const skipReason = canRender ? false : 'rendered tests need google-chrome + orbit/react/node_modules';

const outName = `dist-test-artifact-chat-${process.pid}`;
const dist = path.join(reactDir, outName);
let built = false;
function ensureBuild() {
  if (built) return;
  execFileSync('npm', ['--prefix', reactDir, 'run', 'build', '--', '--outDir', outName], { stdio: 'pipe' });
  if (!existsSync(path.join(dist, 'index.html'))) throw new Error('react build produced no index.html');
  built = true;
  process.once('exit', () => { try { rmSync(dist, { recursive: true, force: true }); } catch {} });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json',
};

async function stack() {
  const db = makeDb();
  await ensureWorkspace(db);
  const principal = userPrincipal();
  const env = { ORBIT_OBJECTS_DB: db, ORBIT_STORAGE_ARTIFACTS: 'objects' };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/v1')) {
        const chunks = []; for await (const c of req) chunks.push(c);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const request = new Request(url, { method: req.method, headers: req.headers, ...(body ? { body, duplex: 'half' } : {}) });
        const response = await handleObjectsApi(request, env, url, { authed: true, principal });
        if (!response) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
        const headers = {}; response.headers.forEach((v, k) => { headers[k] = v; });
        res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      let file = path.join(dist, decodeURIComponent(url.pathname));
      if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(dist, 'index.html');
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      res.end(readFileSync(file));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' }); res.end(String(error.stack || error.message));
    }
  });
  const base = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
  return { db, principal, base, close: () => new Promise((r) => server.close(r)) };
}

async function seed(db, principal, { id = 'chat-fixture', title = 'Chat fixture' } = {}) {
  const object = await createObject(db, principal, {
    kind: 'orbit.artifact', title, externalId: id, data: { canonical_path: `drafts/${id}.md` },
  });
  const rev = await createRevision(db, principal, object.id, {
    content: '# Chat fixture\n\nOne paragraph that will be revised.', source: 'seed',
  });
  return { object, revision: rev.revision };
}

async function launch() {
  const puppeteer = (await import('puppeteer-core')).default;
  return puppeteer.launch({
    executablePath: chrome, headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars'],
  });
}

async function openChat(page, base, id) {
  await page.goto(`${base}/artifacts/${id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#title', { timeout: 15000 });
  await page.click('.convo-fab');
  await page.waitForSelector('.convo', { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 150));
}

const textOf = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));

test('the submitted message appears immediately, exactly as written', { skip: skipReason }, async () => {
  ensureBuild();
  const { db, principal, base, close } = await stack();
  const browser = await launch();
  try {
    const { object, revision } = await seed(db, principal);
    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 900 });
    await openChat(page, base, object.externalId);

    const text = 'Keep the opening line — it earns the next one.';
    await page.type('.convo-input textarea', text);
    await page.click('.convo-input .send');
    await page.waitForSelector('.bubble.me', { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 300));

    assert.deepEqual(await textOf(page, '.bubble.me'), [text], 'the person sees their own words without a reload');
    const stored = await artifactState(db, principal, object.externalId);
    assert.equal(stored.events[0].text, text, 'the same words are durable');
    const status = await textOf(page, '.convo-foot');
    assert.match(status.join(' '), /Queued|Agent starting|Working/i, 'pending state is understandable');
  } finally { await browser.close(); await close(); }
});

test('message, response and the resulting revision survive a reload', { skip: skipReason }, async () => {
  ensureBuild();
  const { db, principal, base, close } = await stack();
  const browser = await launch();
  try {
    const { object, revision } = await seed(db, principal);
    const res = await submitFeedback(db, principal, object.externalId, {
      text: 'Add a closing line.', kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'browser-reload-1',
    });
    const claim = await claimAction(db, principal, res.requestId, 'test-bridge');
    const v2 = await createRevision(db, principal, object.id, {
      content: '# Chat fixture\n\nOne paragraph that will be revised.\n\nA closing line.', source: 'agent',
      expectedRevisionId: revision.id,
    });
    await completeAction(db, principal, res.requestId, {
      reply: 'Added the closing line as V2.', revisionId: v2.revision.id, token: claim.token,
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 900 });
    await openChat(page, base, object.externalId);
    assert.deepEqual(await textOf(page, '.bubble.me'), ['Add a closing line.']);
    assert.match((await textOf(page, '.bubble.them')).join(' '), /Added the closing line as V2\./);
    assert.match((await textOf(page, '.rev-event')).join(' '), /V2/);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#title', { timeout: 15000 });
    await page.click('.convo-fab');
    await page.waitForSelector('.convo', { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(await textOf(page, '.bubble.me'), ['Add a closing line.'], 'still there after reload');
    assert.match((await textOf(page, '.bubble.them')).join(' '), /Added the closing line as V2\./);
    assert.match((await textOf(page, '.rev-event')).join(' '), /V2/);
  } finally { await browser.close(); await close(); }
});

test('failure keeps the message visible and Retry does not duplicate it', { skip: skipReason }, async () => {
  ensureBuild();
  const { db, principal, base, close } = await stack();
  const browser = await launch();
  try {
    const { object, revision } = await seed(db, principal);
    const text = 'This must survive an agent failure.';
    const res = await submitFeedback(db, principal, object.externalId, {
      text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'browser-retry-1',
    });
    const claim = await claimAction(db, principal, res.requestId, 'test-bridge');
    await failAction(db, principal, res.requestId, 'agent quota exhausted', false, claim.token);

    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 900 });
    await openChat(page, base, object.externalId);
    assert.deepEqual(await textOf(page, '.bubble.me'), [text], 'the message survives the failure');
    assert.match((await textOf(page, '.bubble.failed')).join(' '), /agent quota exhausted/);
    await page.waitForSelector('.actionbar-btn', { timeout: 10000 });
    await page.click('.actionbar-btn'); // Retry
    await new Promise((r) => setTimeout(r, 600));

    assert.deepEqual(await textOf(page, '.bubble.me'), [text], 'Retry did not append a second copy');
    let after = await artifactState(db, principal, object.externalId);
    assert.equal(after.events.filter((e) => e.role === 'user').length, 1);
    const live = after.activeRequest || after.lastRequest;
    assert.ok(live, 'the retried request is visible');
    // Merged contract (cards D + E): a manual retry queues its own attempt that
    // records the failed request it retries, while the person's message stays one
    // row. The failure stays on record instead of being rewritten in place.
    assert.notEqual(live.id, res.requestId, 'the retry is a new attempt id');
    assert.equal(['pending', 'claimed', 'working'].includes(live.status), true, 'the retry re-opened the request');
    const attempt = await db.prepare('SELECT input_json FROM obj_agent_actions WHERE id = ?').bind(live.id).first();
    assert.equal(JSON.parse(attempt.input_json).retry_of, res.requestId, 'the attempt names the request it retries');

    // A second failure and retry must still leave exactly one message: the attempt
    // key is chained (`<key>:retry:<uuid>`), the message key is not.
    const second = await claimAction(db, principal, live.id, 'test-bridge');
    await failAction(db, principal, live.id, 'agent quota exhausted again', false, second.token);
    const chained = await db.prepare('SELECT idempotency_key FROM obj_agent_actions WHERE id = ?').bind(live.id).first();
    const again = await submitFeedback(db, principal, object.externalId, {
      text, kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: chained.idempotency_key,
    });
    assert.equal(again.status, 'pending');
    after = await artifactState(db, principal, object.externalId);
    assert.equal(after.events.filter((e) => e.role === 'user').length, 1, 'a retried retry still leaves one message');
  } finally { await browser.close(); await close(); }
});

test('ordering and attachment attribution are preserved across turns', { skip: skipReason }, async () => {
  ensureBuild();
  const { db, principal, base, close } = await stack();
  const browser = await launch();
  try {
    const { object, revision } = await seed(db, principal);
    const asset = await addAsset(db, principal, object.externalId, {
      filename: 'reference.png', mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    });
    const first = await submitFeedback(db, principal, object.externalId, {
      text: 'First, use the attached reference.', kind: 'feedback',
      baseRevisionId: revision.id, idempotencyKey: 'browser-att-1', imageIds: [asset.id],
    });
    await submitFeedback(db, principal, object.externalId, {
      text: 'Second, shorten the close.', kind: 'feedback',
      baseRevisionId: revision.id, idempotencyKey: 'browser-att-2',
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 900 });
    await openChat(page, base, object.externalId);
    assert.deepEqual(await textOf(page, '.bubble.me'), ['First, use the attached reference.', 'Second, shorten the close.']);
    const thumbs = await page.$$eval('.bubble.me', (bubbles) => bubbles.map((b) => b.querySelectorAll('.bubble-att img').length));
    assert.deepEqual(thumbs, [1, 0], 'the attachment renders under the message that carried it');
    const img = await page.$eval('.bubble-att img', (el) => ({ alt: el.getAttribute('alt'), src: el.getAttribute('src') }));
    assert.equal(img.alt, 'reference.png');
    assert.match(img.src, new RegExp(`/api/v1/images/${asset.id}`));
    const state = await artifactState(db, principal, object.externalId);
    assert.equal(state.images.find((i) => i.id === asset.id).request_id, first.requestId);
  } finally { await browser.close(); await close(); }
});

test('a new revision does not hide the conversation; another artifact stays separate', { skip: skipReason }, async () => {
  ensureBuild();
  const { db, principal, base, close } = await stack();
  const browser = await launch();
  try {
    const a = await seed(db, principal, { id: 'chat-a', title: 'Artifact A' });
    const b = await seed(db, principal, { id: 'chat-b', title: 'Artifact B' });
    await submitFeedback(db, principal, a.object.externalId, {
      text: 'A-only message.', kind: 'feedback', baseRevisionId: a.revision.id, idempotencyKey: 'iso-a',
    });
    await submitFeedback(db, principal, b.object.externalId, {
      text: 'B-only message.', kind: 'feedback', baseRevisionId: b.revision.id, idempotencyKey: 'iso-b',
    });
    await createRevision(db, principal, a.object.id, {
      content: '# Chat fixture\n\nA second revision.', source: 'agent', expectedRevisionId: a.revision.id,
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 900 });
    await openChat(page, base, 'chat-a');
    assert.deepEqual(await textOf(page, '.bubble.me'), ['A-only message.'], 'the right conversation, not B');
    // Viewing V1 while V2 is current keeps the thread on screen.
    await page.select('.toolrow select', a.revision.id);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await textOf(page, '.bubble.me'), ['A-only message.']);
    assert.match((await textOf(page, '.rev-event')).join(' '), /V2/);
  } finally { await browser.close(); await close(); }
});

test('mobile: the chat is discoverable, fits the viewport and is readable', { skip: skipReason }, async () => {
  ensureBuild();
  const { db, principal, base, close } = await stack();
  const browser = await launch();
  try {
    const { object, revision } = await seed(db, principal);
    await submitFeedback(db, principal, object.externalId, {
      text: 'On a phone this message must be readable without horizontal scrolling.',
      kind: 'feedback', baseRevisionId: revision.id, idempotencyKey: 'browser-mobile-1',
    });
    for (const width of [390, 320]) {
      const page = await browser.newPage();
      await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
      await page.goto(`${base}/artifacts/${object.externalId}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.convo-fab', { timeout: 15000 });
      const fab = await page.$eval('.convo-fab', (el) => ({ label: el.textContent.trim(), box: el.getBoundingClientRect().toJSON() }));
      assert.match(fab.label, /Chat/, 'the entry point is named, not an unlabeled icon');
      assert.ok(fab.box.width >= 44 && fab.box.height >= 44, 'the chat button is a usable touch target');

      await page.click('.convo-fab');
      await page.waitForSelector('.convo', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 250));
      const metrics = await page.evaluate(() => {
        const convo = document.querySelector('.convo').getBoundingClientRect();
        const list = document.querySelector('.convo-list');
        const text = document.querySelector('.convo-input textarea');
        const send = document.querySelector('.convo-input .send').getBoundingClientRect();
        const bubble = document.querySelector('.bubble.me');
        return {
          convo: { left: convo.left, right: convo.right, top: convo.top, bottom: convo.bottom },
          vw: window.innerWidth, vh: window.innerHeight,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          listScrollable: list.scrollHeight > list.clientHeight,
          inputFont: parseFloat(getComputedStyle(text).fontSize),
          send: { w: send.width, h: send.height },
          bubbleFont: parseFloat(getComputedStyle(bubble).fontSize),
          messageVisible: bubble.getBoundingClientRect().top < window.innerHeight,
        };
      });
      assert.ok(metrics.convo.left >= 0 && metrics.convo.right <= metrics.vw + 0.5, `chat fits ${width}px wide`);
      assert.ok(metrics.convo.bottom <= metrics.vh + 0.5, `chat fits ${width}px tall`);
      assert.equal(metrics.overflowX, 0, `no horizontal scroll at ${width}px`);
      assert.ok(metrics.inputFont >= 16, 'composer is 16px so mobile Safari does not zoom');
      assert.ok(metrics.send.w >= 38 && metrics.send.h >= 38, 'send target is usable');
      assert.ok(metrics.bubbleFont >= 15, 'message text is reading size');
      assert.equal(metrics.messageVisible, true, 'the message is on screen when the chat opens');
      await page.close();
    }
  } finally { await browser.close(); await close(); }
});
