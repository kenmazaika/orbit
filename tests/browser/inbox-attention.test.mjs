// K10 — Inbox as a human attention queue (PROMPT §6, §18 D, F, H; DESIGN D4).
//
// Drives the built bundle + the real /api/v1 object handler over the files-stack
// workspace in headless Chromium. The sanitized K10 fixtures (short update,
// Bureau-of-Noodles-style sprint completion, derived-summary research package,
// single decision, Batch 2, Batch 1 legacy, plus legacy variants) are seeded
// through the real HTTP API, so what is asserted is what Orbit actually renders:
//
//   * the default view carries what happened, why it matters, whether action is
//     needed and the next action — title at full width, one body source, no
//     duplicated lead, progressive disclosure for substantial notes;
//   * a completion message leads with its primary sprint index; supporting files
//     collapse behind one disclosure and a large link set never becomes a wall of
//     buttons; unavailable refs stay quiet and unclickable;
//   * a batch answers "what am I being asked to review" with a one-line summary
//     and a read-only item list, without opening any packet;
//   * reading or dismissing is never approval: `Mark as read` posts {outcome:'read'}
//     and nothing else, creates no Work session and no execution;
//   * responsive placement at 375/390/430/1280: no horizontal overflow, title
//     owns ≥ 80 % of the row, actions sit right of meta on desktop and below it on
//     a phone, targets stay ≥ 44px;
//   * legacy variants (empty old message, long title, six-ref link set, dead ref)
//     render without an empty lead or broken layout.
//
//   node --test tests/browser/inbox-attention.test.mjs
//
// Screenshots go to K10_SHOTS_DIR (default screenshots/inbox-attention).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = process.env.K10_SHOTS_DIR || join(ROOT, 'screenshots', 'inbox-attention');
const FIX = JSON.parse(readFileSync(join(ROOT, 'tests/objects/fixtures/k10-inbox-fixtures.json'), 'utf8'));

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

let browser;
let server;
let base;
let seeded;
const items = {};
const slots = {};

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  assert.ok(res.ok, `${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return json;
}

before(async () => {
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[files-stack] ${d}`));
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    try {
      const r = await fetch(`${base}/__files`);
      if (r.ok) { seeded = (await r.json()).seeded; break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(seeded, 'files stack did not start');

  const mk = async (folderId, filename, content, mime = 'text/markdown') => {
    const made = await api('/files', { method: 'POST', body: { folder_id: folderId, filename, content, mime } });
    return made.file;
  };
  const timely = seeded.folders.timely;
  const startHere = await mk(timely, '00-START-HERE.md', '# Field research sprint\n\nIndex.\n');
  const brief = await mk(timely, '01-editorial-evidence-brief.md', '# Brief\n');
  const packet = await mk(timely, 'batch-2-packet.md', '# Batch 2 packet\n');
  const itemList = await mk(timely, 'batch-2-items.json', '{"items":[]}\n', 'application/json');
  const hnNotes = await mk(timely, 'hacker-news-notes.md', '# Hacker News notes\n');
  const checks = await mk(timely, 'evidence-and-checks.md', '# Evidence and checks\n');
  const decision = await mk(timely, 'decision-brief.md', '# Decision brief\n');
  const doomed = await mk(timely, 'removed-attachment.md', '# Removed\n');
  await api(`/files/${doomed.id}`, { method: 'DELETE' });

  Object.assign(slots, {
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
  });

  const bind = (def) => {
    const out = { ...def };
    if (Array.isArray(def.refs)) {
      out.refs = def.refs.map(({ slot, ...rest }) => {
        const target = slots[slot];
        assert.ok(target, `unknown ref slot ${slot}`);
        return { kind: target.kind, id: target.id, ...rest };
      });
    }
    return out;
  };
  // Oldest first: the Inbox lists newest first, so the four main cases are on top.
  for (const [group, name] of [
    ['legacy', 'long_note_no_refs'], ['legacy', 'dead_ref_only'], ['legacy', 'large_link_set'],
    ['legacy', 'empty_message'], ['legacy', 'long_title'], ['cases', 'fyi_links'],
    ['cases', 'batch_legacy'], ['cases', 'batch_single_item'], ['cases', 'batch_decision'],
    ['cases', 'single_decision'], ['cases', 'sprint_completion_derived'], ['cases', 'short_update'],
    ['cases', 'sprint_completion'],
  ]) {
    const made = await api('/inbox', { method: 'POST', body: bind(FIX[group][name]) });
    items[name] = made.item;
  }

  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function pageAt(width, height = 844) {
  const page = await browser.newPage();
  const mobile = width < 760;
  await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
  if (mobile) {
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  }
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
}

async function openInbox(page) {
  await page.goto(base + '/inbox', { waitUntil: 'networkidle2', timeout: 25000 });
  await page.waitForSelector('.ib-item', { timeout: 12000 });
  await settle(page);
}

const objectIdOf = (name) => items[name].object_id;

/** Read the rendered state of one item without touching anything. */
async function readItem(page, name) {
  return page.evaluate((id) => {
    const article = document.getElementById(`ib-${id}`);
    if (!article) return null;
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const title = article.querySelector('.ib-title');
    const meta = article.querySelector('.ib-metarow');
    const actions = article.querySelector('.ib-fyi-actions');
    const primary = article.querySelector('.ib-ref-primary');
    const compact = [...article.querySelectorAll('.ib-ref-compact')];
    const more = article.querySelector('.ib-ref-more');
    const toggle = article.querySelector('.ib-note-toggle');
    return {
      text: article.innerText.replace(/\s+/g, ' '),
      html: article.innerHTML,
      article: rect(article),
      title: rect(title),
      titleText: (title?.textContent || '').trim(),
      meta: rect(meta),
      actions: rect(actions),
      summary: article.querySelector('.ib-fyi-summary')?.textContent.trim() || null,
      body: article.querySelector('.ib-fyi-body')?.textContent.trim() || null,
      batch: article.querySelector('[data-inbox="batch-summary"]')?.textContent.replace(/\s+/g, ' ').trim() || null,
      decide: [...article.querySelectorAll('.ib-decide')].map((p) => p.textContent.replace(/\s+/g, ' ').trim()),
      primary: primary ? { text: primary.textContent.replace(/\s+/g, ' ').trim(), rect: rect(primary) } : null,
      compacts: compact.map((a) => ({ text: a.textContent.replace(/\s+/g, ' ').trim(), rect: rect(a) })),
      moreSummary: more?.querySelector('summary')?.textContent.trim() || null,
      moreOpen: Boolean(more?.open),
      // K17-D4: a message's details.links stay reachable behind one disclosure.
      fyiLinks: (() => {
        const det = article.querySelector('.ib-fyi-links');
        if (!det) return null;
        return {
          summary: det.querySelector('summary')?.textContent.trim() || null,
          count: det.querySelectorAll('a').length,
          hrefs: [...det.querySelectorAll('a')].map((a) => a.getAttribute('href')),
        };
      })(),
      noteToggle: toggle ? { text: toggle.textContent.trim(), expanded: toggle.getAttribute('aria-expanded') } : null,
      noteBodyOpen: Boolean(article.querySelector('.ib-fullnote .ib-fyi-body')),
      refs: [...article.querySelectorAll('.ib-ref')].map((li) => ({
        text: li.textContent.replace(/\s+/g, ' ').trim(),
        dead: Boolean(li.querySelector('.ib-ref-dead')),
        state: li.querySelector('.ib-ref-state')?.textContent.trim() || null,
        href: li.querySelector('a')?.getAttribute('href') || null,
      })),
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    };
  }, objectIdOf(name));
}

const occurrences = (haystack, needle) => haystack.split(needle).length - 1;

/* ─────────────────────────── the four cases in the default view ─────────── */

test('default view answers what happened / whether action is needed / next action for all four cases', { skip }, async () => {
  const page = await pageAt(390, 844);
  try {
    await openInbox(page);

    // 1. Short informational update: the note is the lead, shown once, inline.
    const short = await readItem(page, 'short_update');
    assert.ok(short, 'short update rendered');
    assert.equal(occurrences(short.text, 'All nine checkout scenarios passed on staging this morning.'), 1, 'short update lead appears once');
    assert.ok(short.text.includes('The retry path is the only one that changed.'), 'the rest of the short note is visible in the default view');
    assert.equal(short.noteToggle, null, 'a short note needs no disclosure');
    assert.ok(short.actions && short.meta, 'actions row exists');
    assert.ok(short.actions.top >= short.meta.bottom - 1, 'on a phone the actions sit below the meta line');
    assert.ok(short.title.width >= short.article.width * 0.8, `short update title owns the row (${short.title.width} of ${short.article.width})`);
    assert.equal(short.text.includes('Read full note'), false);

    // 2. Completed sprint package (Bureau-of-Noodles style): lead once, primary index
    //    link visible, full note and supporting files collapsed behind disclosures.
    const sprint = await readItem(page, 'sprint_completion');
    const lead = 'Sprint complete: 30 days of agent history audited, six kinds of work documented, seven publication-ready visuals produced.';
    assert.equal(short.scrollW <= short.clientW, true, 'no horizontal overflow');
    assert.equal(occurrences(sprint.text, lead), 1, 'sprint lead appears exactly once in the default view');
    assert.ok(sprint.text.includes('Start here — sprint index'), 'primary sprint index link is visible without opening anything');
    assert.equal(sprint.moreSummary, 'Supporting files (3)', 'secondary evidence collapses behind one disclosure');
    assert.equal(sprint.moreOpen, false, 'supporting files start collapsed');
    assert.equal(sprint.text.includes('Most interesting findings'), false, 'the long note is not dumped into the queue');
    assert.ok(sprint.noteToggle && sprint.noteToggle.text === 'Read full note', 'progressive disclosure for the substantial note');
    assert.ok(sprint.primary, 'primary link rendered prominently');
    assert.ok(sprint.primary.rect.width <= sprint.article.width, 'primary link fits the row');
    assert.ok(sprint.title.width >= sprint.article.width * 0.8, `completion title owns the row (${sprint.title.width} of ${sprint.article.width})`);
    // Primary link comes before the supporting disclosure in the DOM.
    const order = await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      const p = article.querySelector('.ib-ref-primary');
      const more = article.querySelector('.ib-ref-more');
      return Boolean(p && more && (p.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING));
    }, objectIdOf('sprint_completion'));
    assert.equal(order, true, 'primary link renders before the supporting disclosure');

    // Opening the full note: the lead is not repeated inside it.
    await page.evaluate((id) => {
      document.getElementById(`ib-${id}`).querySelector('.ib-note-toggle').click();
    }, objectIdOf('sprint_completion'));
    await new Promise((r) => setTimeout(r, 150));
    const opened = await readItem(page, 'sprint_completion');
    assert.equal(opened.noteToggle.expanded, 'true');
    assert.ok(opened.noteBodyOpen, 'the full note body is revealed');
    assert.equal(occurrences(opened.text, lead), 1, 'expanding the note does not duplicate the lead');
    assert.equal(opened.body.includes('Most interesting findings'), true, 'the note continues where the lead stopped');

    // Derived-summary research package (no authored summary): one body source too.
    const derived = await readItem(page, 'sprint_completion_derived');
    const derivedLead = 'The distribution research sprint is complete and its deliverables are in Orbit Files.';
    assert.equal(occurrences(derived.text, derivedLead), 1, 'derived lead appears once');
    assert.ok(derived.primary && derived.primary.text.includes('Read the executive briefing'), 'derived package leads with its primary doc');
    assert.ok(derived.noteToggle, 'derived long note is collapsed by default');

    // 3. Single actionable decision: the ask is on the card; approval is an explicit button.
    const decision = await readItem(page, 'single_decision');
    assert.ok(decision.decide.some((t) => /You'll decide/i.test(t) && /Renew as-is/.test(t)), `decision states what the person decides: ${JSON.stringify(decision.decide)}`);
    assert.equal(decision.batch, null, 'a single decision has no batch line');
    assert.equal(decision.text.includes('Self-hosting notes'), false, 'the links stay in Details');
    const actionButtons = await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      return [...article.querySelectorAll('button')].map((b) => ({
        text: b.textContent.replace(/\s+/g, ' ').trim(),
        primary: b.classList.contains('primary'),
        cls: b.className,
      }));
    }, objectIdOf('single_decision'));
    assert.ok(actionButtons.some((b) => /Move to Work/.test(b.text) && b.primary), 'the explicit action is the prominent control');
    assert.ok(actionButtons.some((b) => b.cls.includes('ib-split-caret')), 'mode selection is still one tap away');
    assert.equal(actionButtons.some((b) => /^Approve/i.test(b.text)), false, 'reading surface never labels a message Approve');

    // 4. Batch of related decisions (Batch 2): summary line + primary packet + collapsed items.
    const batch = await readItem(page, 'batch_decision');
    assert.equal(batch.batch, '12 items · 5 groups', 'batch summary line computed from the structured items');
    assert.ok(batch.primary && batch.primary.text.includes('Read the Batch 2 packet'), 'the primary packet link is prominent');
    assert.equal(batch.moreSummary, 'Supporting files (4)', 'the four other refs collapse');
    assert.ok(batch.title.width >= batch.article.width * 0.8, 'batch title owns the row');
    // Open Details -> the read-only item list answers the batch without a packet.
    await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      [...article.querySelectorAll('button')].find((b) => /^Details$/.test(b.textContent.trim()))?.click();
    }, objectIdOf('batch_decision'));
    await new Promise((r) => setTimeout(r, 150));
    await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      const det = article.querySelector('.ib-items');
      if (det) det.open = true;
      det?.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -84);
    }, objectIdOf('batch_decision'));
    await new Promise((r) => setTimeout(r, 150));
    const batchOpen = await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      const rows = [...article.querySelectorAll('.ib-batch-item')];
      return {
        summary: article.querySelector('.ib-items summary')?.textContent.trim(),
        rows: rows.map((li) => ({
          id: li.getAttribute('data-item-id'),
          label: li.querySelector('.ib-batch-label')?.textContent.trim(),
          group: li.querySelector('.ib-batch-group')?.textContent.trim() || null,
          detail: li.querySelector('.ib-batch-detail')?.textContent.trim() || null,
        })),
        controls: article.querySelectorAll('.ib-item-list button, .ib-item-list input').length,
      };
    }, objectIdOf('batch_decision'));
    assert.equal(batchOpen.summary, 'Review the 12 items');
    assert.equal(batchOpen.rows.length, 12, 'all twelve decisions are listed read-only');
    assert.equal(batchOpen.rows[0].id, 'B2-01');
    // K17-D1: the group reads by name from details.groups, not the raw letter.
    assert.equal(batchOpen.rows[0].group, 'Newsletter submissions');
    assert.ok(batchOpen.rows.every((r) => !/^[A-E]$/.test(r.group || '')), 'no bare group letters are rendered');
    assert.ok(batchOpen.rows[0].detail.length > 10, 'each row carries its one-line detail');
    assert.equal(batchOpen.controls, 0, 'the Inbox list is read-only; scope is chosen in Work');
    await page.screenshot({ path: join(OUT, 'after-390-batch-items.png') });

    // K17-D3: a one-item batch is grammatical everywhere ("1 item", not "1 items").
    const singleItemBatch = await readItem(page, 'batch_single_item');
    assert.equal(singleItemBatch.batch, '1 item', 'a one-item batch says "1 item"');
    assert.equal(/\b1 items\b/.test(singleItemBatch.text), false, 'no "1 items" anywhere on the card');

    // K17-D4: a message's details.links are reachable behind one quiet disclosure.
    const linksMsg = await readItem(page, 'fyi_links');
    assert.ok(linksMsg.fyiLinks, 'a message with details.links renders the Links disclosure');
    assert.equal(linksMsg.fyiLinks.summary, 'Links (12)', 'the disclosure names the count');
    assert.equal(linksMsg.fyiLinks.count, 12, 'all twelve links are present');
    assert.equal(linksMsg.fyiLinks.hrefs[0], 'https://example.com/reading/1', 'links keep their target URL');
    assert.equal(linksMsg.moreOpen, false, 'the collection is collapsed, not dominating the card');

    // Legacy numeric batch (Batch 1): count + optional, no item array.
    const legacyBatch = await readItem(page, 'batch_legacy');
    assert.equal(legacyBatch.batch, '9 items · 1 optional', 'legacy numeric batch falls back to the count');
    assert.ok(legacyBatch.primary && legacyBatch.primary.text.includes('Read the approval packet'));

    // No duplicate preview/body anywhere on the page: each item's lead appears once.
    const pageText = await page.evaluate(() => document.querySelector('.ib-list').innerText.replace(/\s+/g, ' '));
    assert.equal(occurrences(pageText, lead), 1, 'page-wide: the completion lead is rendered once');
    assert.ok(Math.abs(short.scrollW - short.clientW) <= 1, 'no horizontal overflow at 390');
  } finally {
    await page.close();
  }
});

/* ─────────────────────────── responsive placement ───────────────────────── */

test('responsive placement at 375 / 390 / 430 / 1280: title width, actions, targets, no overflow', { skip }, async () => {
  for (const [width, height] of [[375, 812], [390, 844], [430, 932], [1280, 800]]) {
    const page = await pageAt(width, height);
    try {
      await openInbox(page);
      const sprint = await readItem(page, 'sprint_completion');
      assert.ok(sprint.scrollW <= sprint.clientW + 1, `${width}px: horizontal overflow (${sprint.scrollW} > ${sprint.clientW})`);
      assert.ok(sprint.title.width >= sprint.article.width * 0.78, `${width}px: title is squeezed to ${Math.round(sprint.title.width)} of ${Math.round(sprint.article.width)}`);
      assert.ok(sprint.title.top < sprint.meta.top, `${width}px: meta stays below the title`);
      assert.ok(sprint.actions.top >= sprint.title.bottom - 2, `${width}px: actions never sit beside the title`);
      if (width >= 760) {
        // Desktop: quiet actions share the meta baseline, right-aligned.
        assert.ok(Math.abs(sprint.actions.top - sprint.meta.top) < 24, `${width}px: actions align with the meta line (${sprint.actions.top} vs ${sprint.meta.top})`);
        assert.ok(sprint.actions.right >= sprint.article.right - 2, `${width}px: actions are right-aligned`);
        assert.ok(sprint.title.width >= sprint.article.width * 0.9, `${width}px: desktop title owns the full column`);
      } else {
        // Phone: actions on their own row under meta, left-aligned, full-size targets.
        assert.ok(sprint.actions.top >= sprint.meta.bottom - 2, `${width}px: actions are below meta`);
        assert.ok(sprint.actions.left <= sprint.article.left + 2, `${width}px: actions are left-aligned`);
        const targets = await page.evaluate((id) => {
          const article = document.getElementById(`ib-${id}`);
          const h = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);
          return {
            read: h([...article.querySelectorAll('.ib-read')].find((b) => /mark as read/i.test(b.textContent))),
            work: h(article.querySelector('.ib-wf-trigger')),
            primary: h(article.querySelector('.ib-ref-primary')),
            more: h(article.querySelector('.ib-ref-more summary')),
            note: h(article.querySelector('.ib-note-toggle')),
          };
        }, objectIdOf('sprint_completion'));
        assert.ok(targets.read >= 44, `${width}px: Mark as read target ${targets.read}px`);
        assert.ok(targets.work >= 44, `${width}px: Move to Work target ${targets.work}px`);
        assert.ok(targets.primary >= 44, `${width}px: primary link target ${targets.primary}px`);
        assert.ok(targets.more >= 44, `${width}px: Supporting files target ${targets.more}px`);
        assert.ok(targets.note >= 44, `${width}px: Read full note target ${targets.note}px`);
      }
      await page.evaluate((id) => {
        const el = document.getElementById(`ib-${id}`);
        el.scrollIntoView({ block: 'start' });
        window.scrollBy(0, -84);
      }, objectIdOf('sprint_completion'));
      await new Promise((r) => setTimeout(r, 120));
      await page.screenshot({ path: join(OUT, `after-${width}-sprint-completion.png`) });
    } finally {
      await page.close();
    }
  }
});

/* ─────────────────────────── legacy compatibility (§18 F) ───────────────── */

test('legacy variants render cleanly: empty message, long title, six-ref link set, dead ref', { skip }, async () => {
  const page = await pageAt(390, 844);
  try {
    await openInbox(page);

    // Old message with no summary and no body: no empty lead, no broken layout.
    const empty = await readItem(page, 'empty_message');
    assert.ok(empty, 'legacy empty message rendered');
    assert.equal(empty.text.includes('undefined'), false, 'no undefined rendered');
    assert.equal(empty.summary, null, 'no empty lead paragraph');
    assert.equal(empty.body, null, 'no empty body paragraph');
    assert.ok(empty.titleText.length > 0, 'title intact');
    assert.equal(empty.scrollW <= empty.clientW + 1, true, 'no overflow');

    // Very long title: wraps at full width, controls never share its line.
    const long = await readItem(page, 'long_title');
    assert.ok(long.title.height > 60, `long title wraps across multiple lines (${Math.round(long.title.height)}px)`);
    assert.ok(long.title.width >= long.article.width * 0.8, 'long title keeps the row width');
    assert.ok(long.actions.top >= long.title.bottom, 'controls stay below the long title');
    assert.ok(long.scrollW <= long.clientW + 1, 'long title does not overflow');

    // Large link collection: two compact links, the other four behind one disclosure.
    const links = await readItem(page, 'large_link_set');
    assert.equal(links.primary, null, 'no ref is promoted when none is marked primary');
    assert.equal(links.compacts.length, 2, 'the first two available refs stay visible and compact');
    assert.equal(links.moreSummary, 'Supporting files (4)', 'the remaining four collapse');
    assert.equal(links.moreOpen, false);
    assert.equal(links.refs.length, 6, 'every ref is still in the DOM');
    const expanded = await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      const det = article.querySelector('.ib-ref-more');
      det.open = true;
      return [...det.querySelectorAll('.ib-ref')].map((li) => li.querySelector('a')?.getAttribute('href') || null);
    }, objectIdOf('large_link_set'));
    assert.equal(expanded.length, 4, 'supporting disclosure reveals the other four');
    assert.equal(expanded.every((h) => typeof h === 'string' && h.startsWith('/files/')), true, 'supporting rows are real internal links');

    // Missing linked file: quiet unavailable state, not clickable, not promoted.
    const dead = await readItem(page, 'dead_ref_only');
    const deadRef = dead.refs.find((r) => r.text.includes('Removed attachment'));
    assert.ok(deadRef, 'the unavailable ref still renders');
    assert.equal(deadRef.dead, true, 'dead ref is not a link');
    assert.equal(deadRef.href, null, 'no href on an unavailable file');
    assert.ok(['Deleted', 'Expired', 'No longer available'].includes(deadRef.state), `state tag reads "${deadRef.state}"`);
    assert.equal(dead.primary, null, 'a dead ref is never promoted to primary');
    assert.equal(dead.moreSummary, null, 'when nothing else is available the dead ref is shown, not hidden');

    // Long note without refs: still disclosed, not dumped into the queue.
    const note = await readItem(page, 'long_note_no_refs');
    assert.ok(note.noteToggle && note.noteToggle.text === 'Read full note', 'a long FYI with no refs still gets progressive disclosure');
    assert.equal(note.text.includes('Nothing in these notes needs a reply'), false, 'the collapsed long note is not in the default view');

    await page.screenshot({ path: join(OUT, 'after-390-legacy-variants.png') });
  } finally {
    await page.close();
  }
});

/* ───────────────────── reading ≠ approval, modes preserved (D4, §6) ─────── */

test('Mark as read sends only {outcome:"read"}, creates no work or execution, and leaves modes intact', { skip }, async () => {
  const page = await pageAt(390, 844);
  const bodies = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/inbox\/[^/]+\/outcome$/.test(req.url())) {
      try { bodies.push({ url: req.url(), body: JSON.parse(req.postData() || '{}') }); } catch { /* ignore */ }
    }
  });
  try {
    const workBefore = await api('/work');
    const before = await api(`/inbox/${items.single_decision.object_id}`);

    await openInbox(page);
    // The decision offers Move to Work + the overflow menu; Mark as read is in there.
    const menu = await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      const summary = article.querySelector('.ib-menu-btn');
      if (summary) summary.click();
      return [...article.querySelectorAll('.ib-menu-item')].map((b) => b.textContent.trim());
    }, objectIdOf('single_decision'));
    assert.ok(menu.includes('Mark as read'), 'Mark as read stays reachable in the overflow menu');
    await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      [...article.querySelectorAll('.ib-menu-item')].find((b) => /^Mark as read$/.test(b.textContent.trim()))?.click();
    }, objectIdOf('single_decision'));
    await settle(page);

    assert.equal(bodies.length, 1, 'one outcome request was posted');
    assert.deepEqual(bodies[0].body, { outcome: 'read' }, 'Mark as read posts the outcome and nothing else');
    assert.ok((before.item.outcomes || []).some((o) => o.outcome === 'work'), 'the decision offered a Work move before the read');

    // Server truth: recorded as read, no approval, no action executed, no Work session.
    const after = await api(`/inbox/${items.single_decision.object_id}`);
    assert.equal(after.item.outcome, 'read');
    assert.equal(after.item.outbox, true, 'the read item moved to the outbox');
    assert.equal(after.item.execution?.outcome, 'read', 'the only record is the read itself');
    assert.equal(after.item.execution?.result?.disposition, 'read');
    assert.equal(after.item.execution?.outcome === 'execute', false, 'reading did not execute the decision');
    assert.equal(after.item.work_id || null, null, 'reading started no Work session');
    assert.equal((after.item.choices || []).some((c) => c.checked), false, 'reading selected no option');
    const workAfter = await api('/work');
    assert.equal((workAfter.work || []).length, (workBefore.work || []).length, 'no Work session was created');

    // The item left the active queue.
    const stillActive = await page.evaluate((title) => {
      return [...document.querySelectorAll('.ib-item .ib-title')].some((t) => (t.textContent || '').includes(title));
    }, 'Renew the observability contract');
    assert.equal(stillActive, false, 'a read item leaves the active queue');

    // Modes still work: an FYI's Move to Work opens the option menu with modes + workflows.
    await page.evaluate((id) => {
      const article = document.getElementById(`ib-${id}`);
      article.querySelector('.ib-wf-trigger')?.click();
    }, objectIdOf('sprint_completion'));
    await page.waitForSelector('.ib-wfmenu', { timeout: 6000 });
    const modes = await page.evaluate(() => ({
      open: Boolean(document.querySelector('.ib-wfmenu')),
      items: [...document.querySelectorAll('.ib-wfmenu-item')].map((b) => b.querySelector('.ib-wfmenu-label')?.textContent.trim()),
      fits: (() => {
        const r = document.querySelector('.ib-wfmenu').getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight;
      })(),
    }));
    assert.equal(modes.open, true, 'the split/menu control still opens the mode picker');
    assert.ok(modes.items.some((t) => /Execute task/.test(t || '')), 'Execute task is still offered from the menu');
    assert.ok(modes.items.some((t) => /Guided|Explore/.test(t || '')), 'Guided / Explore modes are still offered');
    assert.equal(modes.fits, true, 'the menu stays inside the phone viewport');
  } finally {
    await page.close();
  }
});
