// K09B — multi-item PlanCard scope UI rendered (§18 B; DESIGN D3 §3.5, §3.10 C1).
//
// Drives the built bundle + the real /api/v1 object handler over the synthetic
// matrix workspace in headless Chromium. The Batch 1 shape: nine items, the
// person skips B1-08, holds B1-02 -> counts reflect the real scope, Approve
// posts only the changed dispositions, the stored accepted_scope travels to the
// dispatched action, and the approved view is read-only. A single-action plan
// gets no checklist at all.
//
//   node --test tests/browser/work-scope-plan.test.mjs
//
// Screenshots go to K09_SHOTS_DIR (default screenshots/work-scope-plan).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.K09_SHOTS_DIR || join(ROOT, 'screenshots', 'work-scope-plan');
const TOKEN = 'matrix-bridge-token';
const BATCH1 = JSON.parse(readFileSync(join(ROOT, 'tests/objects/fixtures/k09-batch1-items.json'), 'utf8')).items;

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

const STEPS = [
  { title: 'Confirm current state', detail: 'Read the relevant surfaces first.' },
  { title: 'Apply the approved changes', detail: 'Only the included items.' },
  { title: 'Verify and report', detail: 'Record per-item outcomes.' },
];

async function guidedWithPlan(plan) {
  const made = await api('/work', {
    method: 'POST',
    body: { message: 'Review the grouped internal fixes.', title: plan.goal || 'Grouped fixes' },
  });
  const id = made?.work?.id;
  assert.ok(id, JSON.stringify(made));
  const before = await api(`/work/${id}`);
  const actionId = before?.activeAction?.id;
  assert.ok(actionId, 'a plan action is queued');
  const claim = await api(`/agent/actions/${actionId}/claim`, { method: 'POST', agent: true, body: { worker: 'browser-test' } });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  const res = await api(`/work/${id}/agent-result`, {
    method: 'POST', agent: true,
    body: { actionId, token: claim.token, reply: 'Here is the plan.', plan, state: 'awaiting_direction' },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return id;
}

function batch1Plan() {
  return {
    goal: 'Apply the approved internal fixes from the nine-item batch.',
    rationale: 'Nine low-risk internal fixes; the screenshot refresh is optional and the unsubscribe fix waits on a deliverability test.',
    steps: STEPS,
    items: BATCH1.map((i) => ({ id: i.id, label: i.title, detail: i.detail, ...(i.condition ? { condition: i.condition } : {}) })),
  };
}

async function readScope(page) {
  return page.evaluate(() => {
    const scope = document.querySelector('.plan-scope');
    if (!scope) return null;
    const steps = document.querySelector('.plan-steps');
    const rows = [...scope.querySelectorAll('.plan-item')].map((li) => ({
      id: li.getAttribute('data-item-id'),
      disposition: li.getAttribute('data-disposition'),
      label: li.querySelector('.plan-item-label')?.textContent.trim(),
      group: li.querySelector('.plan-item-group')?.textContent.trim() || null,
      gate: li.querySelector('.plan-item-gate')?.textContent.trim() || null,
      status: li.querySelector('.plan-item-status')?.textContent.trim() || null,
      stateText: li.querySelector('.plan-item-state')?.textContent.trim() || null,
      buttons: [...li.querySelectorAll('.plan-item-control button')].map((b) => ({
        text: b.textContent.trim(), disabled: b.disabled, on: b.classList.contains('on'), title: b.getAttribute('title') || '',
      })),
    }));
    return {
      plan: scope.getAttribute('data-plan'),
      readonly: scope.classList.contains('is-readonly'),
      label: scope.querySelector('.plan-scope-label')?.textContent.trim(),
      counts: scope.querySelector('[data-plan="scope-counts"]')?.textContent.replace(/\s+/g, ' ').trim(),
      hint: scope.querySelector('[data-plan="scope-hint"]')?.textContent.trim() || null,
      rows,
      beforeSteps: Boolean(steps && scope.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING),
      subhead: document.querySelector('.plan-subhead')?.textContent.trim() || null,
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    };
  });
}

test('Batch 1 plan: counts reflect the scope, controls work, approval posts only changed dispositions', { skip }, async () => {
  const id = await guidedWithPlan(batch1Plan());

  // Proposed card at both widths.
  for (const [width, height, name] of [[390, 844, 'after-390-plan-items'], [1280, 800, 'after-1280-plan-items']]) {
    const page = await pageAt(width, height);
    try {
      await open(page, `/work/${id}`);
      await page.waitForSelector('.plan-scope', { timeout: 10000 });
      const scope = await readScope(page);
      assert.equal(scope.plan, 'scope');
      assert.equal(scope.readonly, false);
      assert.equal(scope.label, "What you're approving");
      assert.equal(scope.counts, '9 items · 9 included · 0 skipped · 0 conditional');
      assert.equal(scope.rows.length, 9);
      assert.equal(scope.rows[0].id, 'B1-01');
      assert.equal(scope.rows[0].label, BATCH1[0].title);
      assert.equal(scope.beforeSteps, true, 'the approval list renders before the implementation steps');
      assert.equal(scope.subhead, 'How it runs');
      // Hold is offered only for an item with a condition or prerequisites.
      const ungated = scope.rows.find((r) => r.id === 'B1-03');
      const gated = scope.rows.find((r) => r.id === 'B1-02');
      assert.equal(ungated.buttons.find((b) => b.text === 'Hold').disabled, true);
      assert.match(ungated.buttons.find((b) => b.text === 'Hold').title, /condition/);
      assert.equal(gated.buttons.find((b) => b.text === 'Hold').disabled, false);
      assert.match(gated.gate, /Only if fresh deliverability test passes/);
      assert.ok(scope.scrollW <= scope.clientW, `no horizontal overflow at ${width}px (${scope.scrollW} > ${scope.clientW})`);
      await page.evaluate(() => document.querySelector('.plan-scope')?.scrollIntoView({ block: 'start' }));
      await new Promise((r) => setTimeout(r, 200));
      await page.screenshot({ path: join(OUT, `${name}.png`) });
    } finally {
      await page.close();
    }
  }

  // Human toggles B1-08 -> Skip and B1-02 -> Hold, then approves.
  const page = await pageAt(390);
  const acceptBodies = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/plan/accept')) {
      try { acceptBodies.push(JSON.parse(req.postData() || '{}')); } catch { /* ignore */ }
    }
  });
  try {
    await open(page, `/work/${id}`);
    await page.waitForSelector('.plan-scope', { timeout: 10000 });
    await page.evaluate(() => {
      const click = (itemId, label) => {
        const row = document.querySelector(`.plan-item[data-item-id="${itemId}"]`);
        const btn = [...row.querySelectorAll('.plan-item-control button')].find((b) => b.textContent.trim() === label);
        btn.click();
      };
      click('B1-08', 'Skip');
      click('B1-02', 'Hold');
    });
    await new Promise((r) => setTimeout(r, 200));
    const edited = await readScope(page);
    assert.equal(edited.counts, '9 items · 7 included · 1 skipped · 1 conditional');
    assert.equal(edited.rows.find((r) => r.id === 'B1-08').disposition, 'excluded');
    assert.equal(edited.rows.find((r) => r.id === 'B1-02').disposition, 'conditional');
    assert.equal(edited.rows.find((r) => r.id === 'B1-01').disposition, 'included');
    await page.evaluate(() => document.querySelector('.plan-approve')?.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 150));
    await page.screenshot({ path: join(OUT, 'after-390-plan-items-edited.png') });

    await page.evaluate(() => document.querySelector('.plan-approve-actions .primary')?.click());
    await settle(page);
    assert.equal(acceptBodies.length, 1, 'one accept request was posted');
    const body = acceptBodies[0];
    assert.equal(typeof body.planId, 'string');
    assert.equal(typeof body.idempotencyKey, 'string');
    assert.deepEqual(body.dispositions, { 'B1-08': 'excluded', 'B1-02': 'conditional' }, 'only the changed ids are posted');
    assert.equal('skill' in body, false);
    assert.equal('deliver_to' in body, false);

    // Server truth: accepted scope, action input scope.
    const after = await api(`/work/${id}`);
    assert.equal(after.currentPlan.status, 'accepted');
    assert.deepEqual(after.currentPlan.counts, { total: 9, included: 7, excluded: 1, conditional: 1, blocked: 0 });
    assert.deepEqual(after.currentPlan.acceptedScope.counts, { total: 9, included: 7, excluded: 1, conditional: 1, blocked: 0 });
    assert.match(after.currentPlan.acceptedScope.hash, /^[0-9a-f]{64}$/);
    const { requests } = await api('/agent/actions?limit=20', { agent: true });
    const req = requests.find((r) => r.kind === 'work' && r.work_id === id && r.mode === 'execute');
    assert.ok(req, `an execute action is dispatched for ${id}`);
    assert.equal(req.input.scope.counts.included, 7);
    assert.equal(req.input.scope.counts.excluded, 1);
    assert.equal(req.input.scope.counts.conditional, 1);
    assert.equal(req.input.scope.hash, after.currentPlan.acceptedScope.hash);
  } finally {
    await page.close();
  }

  // Reload: read-only approved scope, no controls, statuses and gate visible.
  for (const [width, height, name] of [[390, 844, 'after-390-plan-approved'], [1280, 800, 'after-1280-plan-approved']]) {
    const page = await pageAt(width, height);
    try {
      await open(page, `/work/${id}`);
      await page.waitForSelector('.plan-scope', { timeout: 10000 });
      const scope = await readScope(page);
      assert.equal(scope.plan, 'approved-scope');
      assert.equal(scope.readonly, true);
      assert.equal(scope.label, 'Approved scope');
      assert.equal(scope.counts, '9 items · 7 included · 1 skipped · 1 conditional');
      assert.equal(scope.rows.length, 9);
      assert.equal(scope.rows.every((r) => r.buttons.length === 0), true, 'no item controls after approval');
      const skipped = scope.rows.find((r) => r.id === 'B1-08');
      assert.equal(skipped.disposition, 'excluded');
      assert.equal(skipped.stateText, 'Skipped');
      // K17-D2: one status label per item — the disposition already says "Skipped".
      assert.equal(skipped.status, null, 'the status word does not repeat the disposition');
      const held = scope.rows.find((r) => r.id === 'B1-02');
      assert.equal(held.disposition, 'conditional');
      assert.equal(held.stateText, 'Conditional');
      assert.match(held.gate, /Only if fresh deliverability test passes/);
      assert.equal(await page.$('.plan-approve'), null, 'an accepted plan has no approval block');
      assert.ok(scope.scrollW <= scope.clientW, `no horizontal overflow at ${width}px (${scope.scrollW} > ${scope.clientW})`);
      await page.evaluate(() => document.querySelector('.plan-scope')?.scrollIntoView({ block: 'start' }));
      await new Promise((r) => setTimeout(r, 200));
      await page.screenshot({ path: join(OUT, `${name}.png`) });
    } finally {
      await page.close();
    }
  }
});

test('a single-action plan shows no checklist and posts no dispositions', { skip }, async () => {
  const id = await guidedWithPlan({
    goal: 'Submit the existing Hermes article to a specific venue.',
    rationale: 'Ordinary operational task; nothing needs a skill or an artifact.',
    steps: [
      { title: 'Confirm the submission requirements', detail: 'Check the venue guidelines.' },
      { title: 'Send the existing article', detail: 'No rewrite.' },
      { title: 'Verify the submission was accepted', detail: 'Record the confirmation.' },
    ],
  });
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
    const card = await page.evaluate(() => ({
      scope: document.querySelectorAll('.plan-scope').length,
      items: document.querySelectorAll('.plan-item').length,
      subhead: document.querySelectorAll('.plan-subhead').length,
      approveText: document.querySelector('.plan-approve-actions .primary')?.textContent.trim(),
    }));
    assert.equal(card.scope, 0, 'no scope block for a single-action plan');
    assert.equal(card.items, 0);
    assert.equal(card.subhead, 0);
    assert.equal(card.approveText, 'Approve & start');
    await page.screenshot({ path: join(OUT, 'after-390-single-action-plan.png') });

    await page.evaluate(() => document.querySelector('.plan-approve-actions .primary')?.click());
    await settle(page);
    assert.equal(acceptBodies.length, 1);
    assert.equal('dispositions' in acceptBodies[0], false, 'no dispositions sent for a plan without items');
  } finally {
    await page.close();
  }
});

/* ───────────────────────── K17/K18 regressions: batch groups, dup status ──── */

test('a Batch 2 plan moved from Inbox reads by group name and keeps a restated gate (K17-D1, K17-O1)', { skip }, async () => {
  const BATCH2 = JSON.parse(readFileSync(join(ROOT, 'tests/objects/fixtures/k09-batch2-items.json'), 'utf8'));
  const made = await api('/inbox', {
    method: 'POST',
    body: {
      type: 'decision',
      title: 'Batch 2 — external distribution: approve 12 items?',
      summary: 'Twelve proposed external distribution actions in five groups.',
      label: 'Decision',
      body: 'Twelve proposed actions across five groups. Nothing is sent until you answer.',
      choices: ['Approve all 12', 'Approve some — name groups/numbers', 'Skip Batch 2'],
      instruction: "Reply 'approve all', or name the groups or item numbers to skip",
      details: {
        kind: 'approval-batch',
        batch: 'Batch 2 — External Distribution',
        groups: BATCH2.groups,
        items: BATCH2.items.map((i) => ({
          id: i.id, label: i.title, detail: i.detail, group: i.group,
          ...(i.id === 'B2-10' ? { condition: 'eligibility confirms a dataset' } : {}),
        })),
      },
    },
  });
  assert.ok(made.item?.object_id, JSON.stringify(made));
  const moved = await api(`/inbox/${encodeURIComponent(made.item.object_id)}/outcome`, {
    method: 'POST', body: { outcome: 'work', mode: 'guided' },
  });
  const id = moved.workId;
  assert.ok(id, `moved to Work: ${JSON.stringify(moved)}`);

  const before = await api(`/work/${id}`);
  const actionId = before?.activeAction?.id;
  assert.ok(actionId, 'a plan action is queued');
  const claim = await api(`/agent/actions/${actionId}/claim`, { method: 'POST', agent: true, body: { worker: 'browser-test' } });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  // The agent restates every item with only id + label (no group, no gate, no detail)
  // and excludes B2-12, exactly the restatement K17 found lost the gate.
  const res = await api(`/work/${id}/agent-result`, {
    method: 'POST', agent: true,
    body: {
      actionId, token: claim.token, reply: 'Here is the plan.', state: 'awaiting_direction',
      plan: {
        goal: 'Submit the approved external distribution items.',
        rationale: 'Twelve items in five groups; direct outreach is grouped together.',
        steps: STEPS,
        items: BATCH2.items.map((i) => (i.id === 'B2-12'
          ? { id: i.id, label: i.title, disposition: 'excluded' }
          : { id: i.id, label: i.title })),
      },
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const page = await pageAt(390, 844);
  try {
    await open(page, `/work/${id}`);
    await page.waitForSelector('.plan-scope', { timeout: 10000 });
    const scope = await readScope(page);
    assert.equal(scope.rows.length, 12);
    // K17-D1: group names, not group letters — from the originating Inbox item's details.groups.
    assert.equal(scope.rows[0].id, 'B2-01');
    assert.equal(scope.rows[0].group, 'Newsletter submissions');
    assert.equal(scope.rows.find((r) => r.id === 'B2-06').group, 'Community shares');
    assert.equal(scope.rows.find((r) => r.id === 'B2-11').group, 'Direct outreach');
    assert.ok(scope.rows.every((r) => !/^[A-E]$/.test(r.group || '')), 'no bare group letters in the plan card');
    // K17-O1: the restated B2-10 kept the gate it did not repeat, so Hold is available.
    const held = scope.rows.find((r) => r.id === 'B2-10');
    assert.match(held.gate || '', /Only if eligibility confirms a dataset/);
    assert.equal(held.buttons.find((b) => b.text === 'Hold').disabled, false);
    assert.ok(scope.scrollW <= scope.clientW, 'no horizontal overflow at 390px');
    await page.evaluate(() => document.querySelector('.plan-scope')?.scrollIntoView({ block: 'start' }));
    await new Promise((r) => setTimeout(r, 150));
    await page.screenshot({ path: join(OUT, 'after-390-390-batch2-groups.png') });
  } finally {
    await page.close();
  }
});
