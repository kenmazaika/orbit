// K08 — ordinary default execution rendered (DESIGN D2 §2.3, §2.8).
//
// Drives the built bundle + the real /api/v1 object handler over the synthetic
// matrix workspace in headless Chromium. A fresh guided session from an ordinary
// action (no skill, no destination declared) must:
//   * show NO Skill / Deliver-to selects and the "Default action" line;
//   * post only {planId, idempotencyKey} on Approve & start (captured body);
//   * dispatch a work.execute with no workflow, input.skill:null, input.deliver_to:null;
//   * stay free of selects after reload/resume.
// Explore's intentional workflow pickers are checked in the same file so the
// regression is proven in one run.
//
//   node --test tests/browser/work-default-execution.test.mjs
//
// Screenshots go to K08_SHOTS_DIR (default screenshots/work-default-execution).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.K08_SHOTS_DIR || join(ROOT, 'screenshots', 'work-default-execution');
const TOKEN = 'matrix-bridge-token';

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

let browser;
let server;
let base;
let seeded;

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/matrix-stack.mjs', '--port', String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[matrix] ${d}`));
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/__matrix`);
      if (res.ok) { seeded = await res.json(); break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(seeded?.ok, 'matrix fixture did not start');
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function pageAt(width, height = 844) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: width < 760, hasTouch: width < 760 });
  await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

async function open(page, path) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  await settle(page);
}

async function api(path, { method = 'GET', body, agent = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (agent) headers.authorization = `Bearer ${TOKEN}`;
  const res = await fetch(base + '/api/v1' + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = await res.json().catch(() => null);
  assert.equal(res.ok, true, `${method} ${path} -> ${res.status} ${JSON.stringify(parsed)}`);
  return parsed;
}

/** A fresh guided session from an ordinary action, with a plan proposed (no skill/destination). */
async function guidedWithProposedPlan() {
  const made = await api('/work', {
    method: 'POST',
    body: {
      message: 'Submit the existing Hermes article to The Pragmatic Engineer. Nothing has been sent yet.',
      title: 'Submit the existing article',
    },
  });
  const id = made?.work?.id;
  assert.ok(id, JSON.stringify(made));
  const before = await api(`/work/${id}`);
  assert.equal(before.work.mode, 'guided');
  const actionId = before?.activeAction?.id;
  assert.ok(actionId, 'a plan action is queued');
  const claim = await api(`/agent/actions/${actionId}/claim`, { method: 'POST', agent: true, body: { worker: 'browser-test' } });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  const res = await api(`/work/${id}/agent-result`, {
    method: 'POST', agent: true,
    body: {
      actionId, token: claim.token,
      reply: 'Here is the plan. Nothing has been sent.',
      plan: {
        goal: 'Submit the existing Hermes article to The Pragmatic Engineer.',
        rationale: 'The venue matches the piece; nothing has been sent yet.',
        steps: [
          { title: 'Confirm the submission requirements', detail: 'Check the venue guidelines.' },
          { title: 'Send the existing article', detail: 'No rewrite, no new artifact.' },
          { title: 'Verify the submission was accepted', detail: 'Record the confirmation.' },
        ],
      },
      state: 'awaiting_direction',
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return id;
}

test('an ordinary guided plan shows the Default action line, no pickers, and posts no skill or deliver_to', { skip }, async () => {
  const id = await guidedWithProposedPlan();
  const state = await api(`/work/${id}`);
  assert.equal(state.currentPlan.skill, null);
  assert.deepEqual(state.currentPlan.deliverTo, null);
  assert.equal(state.currentPlan.defaultAction, true);

  // Render the proposed plan at both widths before any approval mutates it.
  for (const [width, height, name] of [[390, 844, 'after-390-default-plan'], [1280, 800, 'after-1280-default-plan']]) {
    const page = await pageAt(width, height);
    try {
      await open(page, `/work/${id}`);
      await page.waitForSelector('.plan-approve-actions .primary', { timeout: 10000 });
      const card = await page.evaluate(() => {
        const plan = document.querySelector('section.plan');
        if (!plan) return null;
        plan.querySelector('.plan-approve')?.scrollIntoView({ block: 'center' });
        const selects = [...document.querySelectorAll('.plan-select')].map((s) => s.getAttribute('data-plan'));
        const def = plan.querySelector('[data-plan="default-action"]');
        const buttons = [...plan.querySelectorAll('.plan-approve-actions button')].map((b) => b.textContent.trim());
        return {
          selects,
          defaultText: def?.textContent.trim() || '',
          buttons,
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
        };
      });
      assert.ok(card, 'the plan card rendered');
      assert.deepEqual(card.selects, [], 'no Skill or Deliver-to select is rendered for an ordinary plan');
      assert.match(card.defaultText, /Runs with your agent's default capabilities/);
      assert.match(card.defaultText, /no specialized skill, no Artifact/);
      assert.deepEqual(card.buttons.slice(0, 2), ['Approve & start', 'Change approach']);
      assert.ok(card.scrollW <= card.clientW, `no horizontal overflow at ${width}px (${card.scrollW} > ${card.clientW})`);
      await new Promise((r) => setTimeout(r, 200));
      await page.screenshot({ path: join(OUT, `${name}.png`) });
    } finally {
      await page.close();
    }
  }

  // Approve & start without changing any irrelevant setting.
  const page = await pageAt(390);
  const acceptBodies = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/plan/accept')) {
      try { acceptBodies.push(JSON.parse(req.postData() || '{}')); } catch { /* ignore */ }
    }
  });
  try {
    await open(page, `/work/${id}`);
    await page.waitForSelector('.plan-approve-actions .primary', { timeout: 10000 });
    await page.evaluate(() => document.querySelector('.plan-approve-actions .primary')?.click());
    await settle(page);
    assert.equal(acceptBodies.length, 1, 'one accept request was posted');
    const body = acceptBodies[0];
    assert.equal(typeof body.planId, 'string');
    assert.equal(typeof body.idempotencyKey, 'string');
    assert.equal('skill' in body, false, 'no skill override is posted');
    assert.equal('deliver_to' in body, false, 'no deliver_to override is posted');
    assert.deepEqual(Object.keys(body).sort(), ['idempotencyKey', 'planId']);

    const after = await api(`/work/${id}`);
    assert.equal(after.currentPlan.status, 'accepted');
    assert.equal(after.currentPlan.skill, null);
    assert.equal(after.currentPlan.deliverTo, null);
    assert.equal(after.currentPlan.defaultAction, true);

    // What the bridge will claim: no workflow, null skill/deliver_to.
    const { requests } = await api('/agent/actions?limit=20', { agent: true });
    const req = requests.find((r) => r.kind === 'work' && r.work_id === id && r.mode === 'execute');
    assert.ok(req, `an execute action is dispatched for ${id}`);
    assert.equal(req.workflow ?? null, null, 'no workflow travels with the dispatch');
    assert.equal(req.input.skill ?? null, null);
    assert.equal(req.input.deliver_to ?? null, null);

    // Reload/resume: still no pickers and no re-introduced skill.
    await open(page, `/work/${id}`);
    await new Promise((r) => setTimeout(r, 400));
    const reloaded = await page.evaluate(() => ({
      selects: document.querySelectorAll('.plan-select').length,
      approveVisible: Boolean(document.querySelector('.plan-approve')),
    }));
    assert.equal(reloaded.selects, 0, 'reload shows no skill/destination pickers');
    assert.equal(reloaded.approveVisible, false, 'an accepted plan has no approval block');
    await page.screenshot({ path: join(OUT, 'after-390-reloaded-accepted.png') });
  } finally {
    await page.close();
  }
});

test('Explore still shows the intentional Skill / Deliver-to pickers', { skip }, async () => {
  const page = await pageAt(390);
  try {
    await open(page, `/work/${seeded.seeded.exploreWorkId}`);
    await page.waitForSelector('.plan-approve-actions .primary', { timeout: 10000 });
    const card = await page.evaluate(() => {
      const plan = document.querySelector('section.plan');
      if (!plan) return null;
      plan.querySelector('.plan-approve')?.scrollIntoView({ block: 'center' });
      const skill = document.querySelector('select[data-plan="skill"]');
      const dest = document.querySelector('select[data-plan="deliver-to"]');
      return {
        skill: skill ? skill.value : null,
        dest: dest ? dest.value : null,
        defaultLine: Boolean(document.querySelector('[data-plan="default-action"]')),
      };
    });
    assert.ok(card, 'the explore plan card rendered');
    assert.ok(card.skill, 'Skill select present in Explore');
    assert.ok(card.dest, 'Deliver-to select present in Explore');
    assert.equal(card.defaultLine, false, 'Explore does not show the ordinary default line');
    await new Promise((r) => setTimeout(r, 200));
    await page.screenshot({ path: join(OUT, 'after-390-explore-pickers.png') });
  } finally {
    await page.close();
  }
});
