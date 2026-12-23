// Explore Work — dictation, proposed-plan controls, mobile mode menu, close-out.
//
// Driven in headless Chromium against the built bundle and the real /api/v1
// object handler over the synthetic workspace from scripts/matrix-stack.mjs.
// The matrix seeds an Explore session started from a long dictation and taken to
// a proposed plan, so the whole Explore lifecycle can be exercised without a
// live agent:
//
//   * the Guided/Explore menu stays inside a 390px viewport (the old absolute
//     menu ran off the left edge on phones) and its options are tappable;
//   * a genuinely long workflow name truncates in the header instead of widening
//     the page at 320 or 390;
//   * the proposed plan card shows the approach, supporting details, and the
//     compact Skill / Deliver-to selectors — and those controls exist nowhere
//     else in Explore;
//   * changing Skill / Deliver-to persists on the plan, travels on the dispatch
//     request the bridge claims, and the chosen destination is honoured on
//     close-out (artifact linked to the session, or delivered in the session);
//   * the other Explore popover (the header navigation menu) is also on-screen.
//
//   node --test tests/browser/explore-work.test.mjs
//
// Screenshots go to EXPLORE_SHOTS_DIR (default screenshots/explore-work).
// No physical device is used; this is a desktop browser with mobile emulation.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.EXPLORE_SHOTS_DIR || join(ROOT, 'screenshots', 'explore-work');
const TOKEN = 'matrix-bridge-token';
const DICTATION = "Okay, I'm writing a blog post on long-horizon agent projects, or maybe just long-horizon projects in general. I think one of the key takeaways from this is just the fact that, I guess, I've been running a few of these now and it's really fun, actually. I mean, the point is that attention is the bottleneck, not token cost. Wait, no wait, let me rephrase that: attention is the bottleneck, not token cost. So can you help me shape this into something useful — something with the weekend sprint as the anchor?";
const LONG_WORKFLOW = 'deep-editorial-research-essay';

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

async function mobilePage(width = 390, height = 844) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: width < 760, hasTouch: width < 760 });
  await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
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

/** A fresh Explore session (no shared mutable state with the matrix seed). */
async function newExploreSession() {
  const made = await api('/work', { method: 'POST', body: { message: DICTATION, mode: 'explore' } });
  assert.ok(made?.work?.id, JSON.stringify(made));
  return made.work.id;
}

/** Drive a fresh Explore session to the proposed-plan state, as the bridge would. */
async function proposePlan(id) {
  const state = await api(`/work/${id}`);
  const actionId = state?.activeAction?.id;
  assert.ok(actionId, 'an explore action is queued');
  const claim = await api(`/agent/actions/${actionId}/claim`, { method: 'POST', agent: true, body: { worker: 'browser-test' } });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  const res = await api(`/work/${id}/agent-result`, {
    method: 'POST', agent: true,
    body: {
      actionId, token: claim.token,
      reply: 'We have a strong direction. The takeaway is that attention, not token cost, is the bottleneck.',
      brief: {
        intended_outcome: 'A field guide to long-horizon agent projects, anchored in one weekend sprint.',
        working_thesis: 'Attention, not token cost, is the bottleneck for long-horizon agents.',
        angle: 'One weekend sprint, reported honestly.',
      },
      plan: {
        goal: 'Write a field guide to long-horizon agent projects, anchored by one weekend sprint.',
        rationale: 'The sprint shows the shape of the workflow without inventing results.',
        steps: [
          { title: 'Gather the source material', detail: 'Review the sprint report, the dictation, and the screenshots.' },
          { title: 'Establish the narrative', detail: 'Lead with the bottleneck: attention, not token cost.' },
          { title: 'Draft the article', detail: 'Preserve the first-hand voice.' },
        ],
      },
      state: 'exploring',
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const next = await api(`/work/${id}`);
  assert.equal(next.currentPlan?.status, 'proposed');
  assert.equal(next.work.state, 'awaiting_direction');
  return next;
}

async function claimNextWorkAction(id) {
  const { requests } = await api('/agent/actions?limit=20', { agent: true });
  const req = requests.find((r) => r.kind === 'work' && r.work_id === id && r.mode === 'execute');
  assert.ok(req, `an execute action is dispatched for ${id}`);
  return req;
}

function rectInside(rect, width, height) {
  return rect.left >= -0.5 && rect.top >= -0.5 && rect.right <= width + 0.5 && rect.bottom <= height + 0.5;
}

test('the Guided/Explore menu stays inside the viewport at phone widths, with tappable options', { skip }, async () => {
  for (const width of [390, 320]) {
    const page = await mobilePage(width);
    try {
      await open(page, `/work/${seeded.seeded.exploreWorkId}`);
      const before = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
      }));
      assert.ok(before.scrollW <= before.clientW, `no horizontal page overflow at ${width}px (${before.scrollW} > ${before.clientW})`);

      await page.click('.work-mode-btn');
      await new Promise((r) => setTimeout(r, 200));
      const menu = await page.evaluate(() => {
        const m = document.querySelector('.work-mode-menu');
        if (!m) return null;
        const r = m.getBoundingClientRect();
        return {
          rect: r.toJSON(),
          vw: window.innerWidth, vh: window.innerHeight,
          buttons: [...m.querySelectorAll('button')].map((b) => {
            const br = b.getBoundingClientRect();
            const cs = getComputedStyle(b);
            return { text: b.textContent.trim(), rect: br.toJSON(), display: cs.display, visibility: cs.visibility };
          }),
        };
      });
      assert.ok(menu, 'the mode menu opened');
      assert.ok(rectInside(menu.rect, menu.vw, menu.vh),
        `menu must stay inside the ${width}px viewport: ${JSON.stringify(menu.rect)}`);
      assert.ok(menu.buttons.length >= 2, 'both options are rendered');
      for (const b of menu.buttons) {
        assert.ok(rectInside(b.rect, menu.vw, menu.vh), `option "${b.text}" is fully visible: ${JSON.stringify(b.rect)}`);
        assert.ok(b.rect.height >= 40, `option "${b.text}" is a comfortable tap target (${b.rect.height}px)`);
        assert.equal(b.display !== 'none' && b.visibility !== 'hidden', true);
      }
      if (width === 390) {
        await page.screenshot({ path: join(OUT, 'after-390-mode-menu.png') });
      }
      // The option is actually tappable: Cancel closes the menu.
      const cancel = menu.buttons.find((b) => /cancel/i.test(b.text));
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('.work-mode-menu button')].find((x) => /cancel/i.test(x.textContent));
        b.click();
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await page.$('.work-mode-menu'), null, 'Cancel closes the menu');
      assert.ok(cancel, 'Cancel is present');
    } finally {
      await page.close();
    }
  }
});

test('a long workflow name truncates instead of widening the phone page or pushing the menu off-screen', { skip }, async () => {
  for (const width of [390, 320]) {
    const page = await mobilePage(width);
    try {
      await open(page, `/work/${seeded.seeded.exploreWorkId}`);
      // K07: the phone header is one row (title + mode + state + Stop + ⋯), so
      // the Explore workflow picker lives in the ⋯ sheet.
      await page.click('.work-overflow-btn');
      await new Promise((r) => setTimeout(r, 200));
      const options = await page.$$eval('.work-overflow-menu .work-wf-select option', (els) => els.map((o) => o.value));
      assert.ok(options.includes(LONG_WORKFLOW), 'the long workflow is in the seeded catalog');
      await page.select('.work-overflow-menu .work-wf-select', LONG_WORKFLOW);
      await settle(page);
      const m = await page.evaluate(() => {
        const de = document.documentElement;
        const sel = document.querySelector('.work-overflow-menu .work-wf-select').getBoundingClientRect();
        const btn = document.querySelector('.work-mode-btn').getBoundingClientRect();
        const menuBtn = document.querySelector('.work-overflow-btn').getBoundingClientRect();
        return {
          scrollW: de.scrollWidth, clientW: de.clientWidth,
          sel: sel.toJSON(), btn: btn.toJSON(), menuBtn: menuBtn.toJSON(),
          vw: window.innerWidth, vh: window.innerHeight,
        };
      });
      assert.ok(m.scrollW <= m.clientW, `no horizontal overflow at ${width}px with a long workflow name (${m.scrollW} > ${m.clientW})`);
      assert.ok(rectInside(m.sel, m.vw, m.vh), `workflow select stays in the viewport: ${JSON.stringify(m.sel)}`);
      assert.ok(rectInside(m.btn, m.vw, m.vh), `mode button stays in the viewport: ${JSON.stringify(m.btn)}`);
      assert.ok(rectInside(m.menuBtn, m.vw, m.vh), `menu button stays in the viewport: ${JSON.stringify(m.menuBtn)}`);
      if (width === 390) {
        await page.screenshot({ path: join(OUT, 'after-390-long-workflow.png') });
      }
      await page.keyboard.press('Escape');
      await new Promise((r) => setTimeout(r, 150));
      // The mode menu still opens inside the viewport after the header reflowed.
      await page.click('.work-mode-btn');
      await new Promise((r) => setTimeout(r, 200));
      const menu = await page.evaluate(() => document.querySelector('.work-mode-menu')?.getBoundingClientRect().toJSON() || null);
      assert.ok(menu, 'menu opened');
      assert.ok(rectInside(menu, width, 844), `menu inside viewport with long workflow selected: ${JSON.stringify(menu)}`);
    } finally {
      await page.close();
    }
  }
});

test('the session menu sheet also stays inside the phone viewport', { skip }, async () => {
  const page = await mobilePage(390);
  try {
    await open(page, `/work/${seeded.seeded.exploreWorkId}`);
    await page.click('.work-overflow-btn');
    await new Promise((r) => setTimeout(r, 200));
    const panel = await page.evaluate(() => {
      const p = document.querySelector('.work-overflow-menu');
      if (!p) return null;
      return {
        rect: p.getBoundingClientRect().toJSON(),
        vw: window.innerWidth, vh: window.innerHeight,
        scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth,
        items: [...p.querySelectorAll('[role="menuitem"]')].map((e) => e.innerText.trim()),
      };
    });
    assert.ok(panel, 'session menu opened');
    assert.ok(rectInside(panel.rect, panel.vw, panel.vh), `session menu inside viewport: ${JSON.stringify(panel.rect)}`);
    assert.ok(panel.scrollW <= panel.clientW, 'session menu does not widen the page');
    // One overflow menu holds the session actions and the old nav destinations.
    for (const label of ['Copy ID', 'Close session', 'Workflows', 'Saved', 'Settings', 'Lock Orbit']) {
      assert.ok(panel.items.includes(label), `session menu is missing "${label}" (got ${JSON.stringify(panel.items)})`);
    }
  } finally {
    await page.close();
  }
});

test('proposed plan shows the approach, supporting details, and compact Skill / Deliver-to selects only there', { skip }, async () => {
  const id = await newExploreSession();
  const state = await proposePlan(id);
  assert.equal(state.currentPlan.skill, 'working-draft');
  assert.deepEqual(state.currentPlan.deliverTo, { kind: 'artifact', mode: 'new' });

  const page = await mobilePage(390);
  try {
    await open(page, `/work/${id}`);
    const card = await page.evaluate(() => {
      const plan = document.querySelector('section.plan');
      if (!plan) return null;
      plan.scrollIntoView({ block: 'start' });
      const goal = plan.querySelector('[data-plan="goal"]');
      const steps = [...plan.querySelectorAll('.plan-step-title')].map((e) => e.textContent.trim());
      const details = [...plan.querySelectorAll('.plan-detail')].filter((e) => e.offsetParent !== null).map((e) => e.textContent.trim());
      const skills = plan.querySelector('select[data-plan="skill"]');
      const dest = plan.querySelector('select[data-plan="deliver-to"]');
      const allSelects = [...document.querySelectorAll('.plan-select')];
      const outside = allSelects.filter((s) => !s.closest('.plan-approve')).length;
      const buttons = [...plan.querySelectorAll('.plan-approve-actions button')].map((b) => b.textContent.trim());
      return {
        goalText: goal?.textContent.trim(),
        goalWeight: goal ? getComputedStyle(goal).fontWeight : null,
        steps, details, buttons, outside,
        skills: skills ? {
          value: skills.value,
          options: [...skills.options].map((o) => o.textContent.trim()),
          rect: skills.getBoundingClientRect().toJSON(),
        } : null,
        dest: dest ? {
          value: dest.value,
          options: [...dest.options].map((o) => o.textContent.trim()),
          rect: dest.getBoundingClientRect().toJSON(),
        } : null,
        vw: window.innerWidth, vh: window.innerHeight,
        scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth,
      };
    });
    assert.ok(card, 'the plan card rendered');
    assert.match(card.goalText, /field guide to long-horizon agent projects/i);
    assert.ok(Number(card.goalWeight) >= 600, `the approach reads as the bold lead (weight ${card.goalWeight})`);
    assert.ok(card.steps.length >= 3, 'supporting steps are listed');
    assert.ok(card.details.length >= 1 && card.details.length <= 2,
      `one or two supporting details show while proposed (got ${card.details.length})`);
    assert.deepEqual(card.buttons.slice(0, 2), ['Approve & start', 'Change approach']);

    // Compact controls: names only, no descriptions under each option.
    assert.ok(card.skills, 'Skill select present');
    assert.equal(card.outside, 0, 'no plan controls exist outside the proposed-plan approval block');
    assert.ok(card.skills.options.length >= 2, 'skills come from the installed catalog');
    assert.ok(card.skills.options.some((o) => o === 'Write a blog post'), 'installed skill name shown');
    assert.equal(card.skills.options.some((o) => o.length > 60), false, 'option labels are skill names, not descriptions');
    assert.ok(card.dest, 'Deliver-to select present');
    assert.ok(card.dest.options.includes('This Work session'));
    assert.ok(card.dest.options.includes('Orbit Artifact (new)'));
    assert.ok(card.dest.options.some((o) => /obsidian value/i.test(o)), 'existing Orbit artifacts are offered');
    assert.ok(card.skills.rect.width <= card.vw && card.dest.rect.width <= card.vw);
    assert.ok(card.scrollW <= card.clientW, 'plan card does not overflow horizontally at 390');
    await page.evaluate(() => document.querySelector('.plan-approve')?.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 200));
    await page.screenshot({ path: join(OUT, 'after-390-plan.png') });
  } finally {
    await page.close();
  }

  // Outside the proposed-plan state there are no skill/delivery controls in Explore.
  const plainId = await newExploreSession();
  const plain = await mobilePage(390);
  try {
    await open(plain, `/work/${plainId}`);
    const controls = await plain.evaluate(() => document.querySelectorAll('.plan-select').length);
    assert.equal(controls, 0, 'an ordinary Explore turn has no workflow/destination configuration chrome');
  } finally {
    await plain.close();
  }
});

test('chosen skill and Deliver-to are saved, dispatched to the bridge, and honoured when the artifact is delivered', { skip }, async () => {
  const id = await newExploreSession();
  await proposePlan(id);

  const page = await mobilePage(390);
  try {
    await open(page, `/work/${id}`);
    await page.evaluate(() => document.querySelector('.plan-approve')?.scrollIntoView({ block: 'center' }));
    await page.select('select[data-plan="skill"]', 'blog-author');
    await settle(page);
    await page.select('select[data-plan="deliver-to"]', 'artifact:obsidian-value');
    await settle(page);

    const saved = await api(`/work/${id}`);
    assert.equal(saved.currentPlan.skill, 'blog-author');
    assert.deepEqual(saved.currentPlan.deliverTo, { kind: 'artifact', mode: 'existing', artifact_id: 'obsidian-value' });

    await page.evaluate(() => document.querySelector('.plan-approve-actions .primary').click());
    await settle(page);

    // What the bridge actually claims carries the person's choices.
    const req = await claimNextWorkAction(id);
    assert.equal(req.workflow, 'blog-author', 'the selected skill travels on the dispatch request');
    assert.equal(req.input.skill, 'blog-author');
    assert.deepEqual(req.input.deliver_to, { kind: 'artifact', mode: 'existing', artifact_id: 'obsidian-value' });

    const accepted = await api(`/work/${id}`);
    const actionId = accepted.activeAction?.id || req.id;
    const claim = await api(`/agent/actions/${actionId}/claim`, { method: 'POST', agent: true, body: { worker: 'browser-test' } });
    const rev = await api('/artifacts/obsidian-value/revisions', {
      method: 'POST',
      body: {
        markdown: '# What the obsidian vault is actually for\n\nAttention, not token cost, is the bottleneck — revised from the Work session.\n',
        source: 'workflow',
        work_session_id: id,
      },
    });
    assert.ok(rev?.revision?.id, JSON.stringify(rev));
    const delivered = await api(`/work/${id}/agent-result`, {
      method: 'POST', agent: true,
      body: {
        actionId, token: claim.token,
        reply: 'Draft complete. The existing artifact was revised with the new article.',
        result: {
          summary: 'Revised the existing artifact.',
          delivery: { confirmed: true, artifactId: 'obsidian-value', revisionId: rev.revision.id, number: rev.revision.number },
        },
        state: 'completed',
      },
    });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));

    const done = await api(`/work/${id}`);
    assert.equal(done.work.state, 'completed');
    assert.equal(done.work.draft.delivered_to, 'artifact');
    assert.equal(done.work.draft.label, 'Write a blog post', 'the delivered draft records the skill used');

    await open(page, `/work/${id}`);
    const closeout = await page.evaluate(() => {
      const card = document.querySelector('.wdraft-done');
      const transcript = document.querySelector('.wdict-text')?.textContent || document.body.innerText;
      return {
        cardText: card?.innerText || '',
        link: card?.querySelector('a[href^="/artifacts/"]')?.getAttribute('href') || null,
        hasOriginal: transcript.includes('Okay, I’m writing a blog post') || transcript.includes("Okay, I'm writing a blog post"),
        stateText: document.querySelector('.work-state')?.textContent?.trim() || '',
      };
    });
    assert.match(closeout.cardText, /Delivered/i);
    assert.match(closeout.cardText, /Orbit artifact/i);
    assert.equal(closeout.link, '/artifacts/obsidian-value', 'the delivered artifact is one tap away');
    assert.equal(closeout.hasOriginal, true, 'the original dictation is still in the session');
    assert.match(closeout.stateText, /Completed/i);
    await page.evaluate(() => document.querySelector('.wdraft-done')?.scrollIntoView({ block: 'center' }));
    await new Promise((r) => setTimeout(r, 200));
    await page.screenshot({ path: join(OUT, 'after-390-closeout.png') });
  } finally {
    await page.close();
  }
});

test('desktop header stays a single row and the mode menu still opens inside the viewport', { skip }, async () => {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
    await open(page, `/work/${seeded.seeded.exploreWorkId}`);
    const before = await page.evaluate(() => {
      const de = document.documentElement;
      const row = document.querySelector('.work-top-in');
      const rowRect = row.getBoundingClientRect();
      const kids = [...row.children].filter((el) => el.getBoundingClientRect().width > 0);
      const maxChildH = Math.max(...kids.map((el) => el.getBoundingClientRect().height));
      const btn = document.querySelector('.work-mode-btn').getBoundingClientRect();
      return {
        rowH: rowRect.height, maxChildH, btn: btn.toJSON(),
        scrollW: de.scrollWidth, clientW: de.clientWidth,
      };
    });
    assert.ok(before.scrollW <= before.clientW, 'no horizontal overflow at desktop width');
    assert.ok(before.rowH <= before.maxChildH + 24,
      `header controls stay on one row on desktop (row ${before.rowH}, tallest child ${before.maxChildH})`);
    await page.click('.work-mode-btn');
    await new Promise((r) => setTimeout(r, 200));
    const menu = await page.evaluate(() => {
      const m = document.querySelector('.work-mode-menu');
      return m ? { rect: m.getBoundingClientRect().toJSON(), vw: window.innerWidth, vh: window.innerHeight } : null;
    });
    assert.ok(menu, 'menu opened on desktop');
    assert.ok(rectInside(menu.rect, menu.vw, menu.vh), `desktop menu inside viewport: ${JSON.stringify(menu.rect)}`);
    assert.ok(Math.abs(menu.rect.left - before.btn.left) < 80, 'menu anchors near its trigger on desktop');
  } finally {
    await page.close();
  }
});

test('choosing This Work session delivers into the conversation and closes without an artifact', { skip }, async () => {
  const id = await newExploreSession();
  await proposePlan(id);
  const page = await mobilePage(390);
  try {
    await open(page, `/work/${id}`);
    await page.select('select[data-plan="skill"]', 'blog-author');
    await settle(page);
    await page.select('select[data-plan="deliver-to"]', 'session');
    await settle(page);
    await page.evaluate(() => document.querySelector('.plan-approve-actions .primary').click());
    await settle(page);
    const req = await claimNextWorkAction(id);
    assert.deepEqual(req.input.deliver_to, { kind: 'session' });
    const actionId = req.id;
    const claim = await api(`/agent/actions/${actionId}/claim`, { method: 'POST', agent: true, body: { worker: 'browser-test' } });
    const res = await api(`/work/${id}/agent-result`, {
      method: 'POST', agent: true,
      body: {
        actionId, token: claim.token,
        reply: '# The draft\n\nAttention is the bottleneck. The document lives in this conversation.',
        result: { summary: 'Delivered in this Work session.' },
        state: 'completed',
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const done = await api(`/work/${id}`);
    assert.equal(done.work.state, 'completed');
    assert.equal(done.work.draft.delivered_to, 'session');
    assert.equal(done.work.draft.artifact_id, undefined);

    await open(page, `/work/${id}`);
    const card = await page.evaluate(() => ({
      text: document.querySelector('.wdraft-done')?.innerText || '',
      link: document.querySelector('.wdraft-done a[href^="/artifacts/"]')?.getAttribute('href') || null,
    }));
    assert.match(card.text, /Delivered/i);
    assert.match(card.text, /session/i);
    assert.equal(card.link, null, 'no artifact link when the deliverable stayed in the session');
  } finally {
    await page.close();
  }
});
