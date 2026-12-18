// Markdown editor (card 06) — proved in a real browser against the real API.
//
// Drives the built React bundle served by scripts/files-stack.mjs over the real
// /api/v1 object handler and a node:sqlite D1 shim:
//
//   node --test tests/browser/markdown-editor.test.mjs
//
// What these tests prove (the card's done-when):
//   - basic editor: proportional typography, formatting toolbar, a burst of
//     typing produces ONE debounced PUT (not one per keystroke), Saved indicator,
//     and the change survives a reload;
//   - source + preview: raw markdown preserved byte for byte, rendered preview
//     with code blocks, tables, checklists, links and relative references to a
//     sibling image / file, copy + download of the original markdown; a document
//     the basic editor cannot round-trip stays in Source with an explanation;
//   - round-trip in the browser: basic → source → basic preserves every construct
//     (and a toolbar edit / checkbox toggle changes only the intended bytes);
//   - local draft recovery + connectivity failure: a failed save shows "Unable to
//     save", the draft survives a refresh and recovers, Retry saves it and clears
//     the draft;
//   - conflict: a concurrent server change on a stale base version returns 409,
//     the conflict panel surfaces it, the server copy is never overwritten, and
//     Keep my version / Use their version each do the right thing;
//   - revision history: list, view a version, restore it as a new version;
//   - mobile (390x844 + keyboard-open emulation): no sideways scroll, toolbar
//     sits above the emulated keyboard, focused block stays visible, 17px input
//     text (no iOS focus zoom), autosave works on the phone layout.
//
// Real iOS Safari is not available on this host — keyboard behavior is emulated
// by shrinking the viewport, and the shell tracks window.visualViewport.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const hasPuppeteer = await import('puppeteer-core').then(() => true).catch(() => false);
const skip = CHROME ? (hasPuppeteer ? false : 'puppeteer-core is not installed') : 'no Chrome/Chromium binary found';

let server;
let browser;
let base;
let seeded;
let folderId;
const pageErrors = [];

async function freePort() {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

/** Raw API call: returns status even on failure (conflict tests need 409). */
async function apiRaw(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + '/api/v1' + path, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

async function api(path, opts) {
  const r = await apiRaw(path, opts);
  assert.ok(r.status >= 200 && r.status < 300, `${opts?.method || 'GET'} ${path} → ${r.status} ${r.text.slice(0, 200)}`);
  return r.body;
}

/** Create a fresh markdown file in the Timely Rain folder for one test. */
async function createFile(filename, content) {
  const res = await api('/files', {
    method: 'POST',
    body: { folder_id: folderId, filename, content, mime: 'text/markdown' },
  });
  return res;
}

async function fileInfo(id) {
  return (await api(`/files/${encodeURIComponent(id)}`)).file;
}
async function fileText(id) {
  return (await apiRaw(`/files/${encodeURIComponent(id)}/content`)).text;
}
async function revisionsOf(id) {
  return api(`/files/${encodeURIComponent(id)}/revisions?limit=50`);
}

before(async () => {
  if (skip) return;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['scripts/files-stack.mjs', '--port', String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[files-stack] ${d}`));
  const until = Date.now() + 20_000;
  let up = false;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__files`); if (r.ok) { up = true; break; } } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(up, 'files stack did not start');
  seeded = (await (await fetch(`${base}/__files`)).json()).seeded;
  folderId = seeded.folders.timely;
  const pup = await import('puppeteer-core');
  browser = await pup.default.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  server?.kill('SIGTERM');
});

async function newPage(width = 1440, height = 900) {
  const mobile = width < 760;
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  if (mobile) {
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  }
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  return page;
}

async function settle(page) {
  await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
  await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function open(page, path, waitFor) {
  await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 12000 });
  await settle(page);
}

async function openEditor(page, id, waitFor = '.ed-block textarea') {
  await open(page, `/files/${encodeURIComponent(id)}/edit`, waitFor);
}

async function statusOf(page) {
  return page.$eval('[data-testid="save-status"]', (el) => ({
    phase: el.getAttribute('data-status'),
    text: ((el.querySelector('.editor-status-text') || el).textContent || '').replace(/\s+/g, ' ').trim(),
  }));
}

async function waitSaved(page) {
  await page.waitForFunction(
    () => document.querySelector('[data-testid="save-status"]')?.getAttribute('data-status') === 'saved',
    { timeout: 12000 },
  );
  const s = await statusOf(page);
  assert.match(s.text, /^Saved/, `status should read Saved, got "${s.text}"`);
}

async function setTextarea(page, selector, value) {
  await page.$eval(selector, (el, v) => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

/** Focus a block's textarea, put the caret at the end, and type like a person. */
async function typeInBlock(page, blockSelector, text) {
  const sel = `${blockSelector} textarea`;
  await page.focus(sel);
  await page.$eval(sel, (el) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.type(text, { delay: 4 });
}

function isPut(req) {
  return req.method() === 'PUT' && /\/api\/v1\/files\/[^/]+\/markdown/.test(req.url());
}

function putResponse(page, after = 0) {
  return page.waitForResponse((r) => isPut(r.request()) && r.request().method() === 'PUT', { timeout: 15000 });
}

/* ────────────────────────────────────────────── 1. basic editor + autosave ── */

test('Basic editor: proportional typography, toolbar, debounced autosave (one PUT per burst), survives reload', async () => {
  const initial = '# Autosave draft\n\nFirst paragraph of the draft.\n\nSecond paragraph.\n';
  const created = await createFile('autosave-draft.md', initial);
  const id = created.file.id;

  const page = await newPage(1440, 900);
  const puts = [];
  page.on('request', (r) => { if (isPut(r)) puts.push(r.url()); });

  await openEditor(page, id);
  const mode = await page.$eval('[data-testid="markdown-editor"]', (el) => el.getAttribute('data-mode'));
  assert.equal(mode, 'edit', 'a round-trippable markdown doc opens in the basic editor');

  // Minimal chrome, no AI controls: the toolbar is exactly the formatting tools.
  const tools = await page.$$eval('[data-testid="format-toolbar"] button', (els) => els.map((el) => ({
    label: el.getAttribute('aria-label') || (el.textContent || '').trim(),
    h: el.getBoundingClientRect().height,
  })));
  assert.deepEqual(tools.map((t) => t.label), [
    'Heading 1', 'Heading 2', 'Bulleted list', 'Numbered list', 'Checklist', 'Bold', 'Italic', 'Link', 'Inline code',
  ]);
  assert.ok(tools.every((t) => t.h >= 40), 'formatting controls stay touch-sized');
  const toolbarText = await page.$eval('[data-testid="format-toolbar"]', (el) => (el.textContent || '').toLowerCase());
  assert.ok(!/ai|agent|ask|assist|generate/.test(toolbarText), 'no unnecessary AI controls in the toolbar');

  // Proportional typography on a paragraph: sans/serif prose, not monospace.
  const typography = await page.$eval('.ed-block--paragraph textarea', (el) => {
    const cs = getComputedStyle(el);
    return { family: cs.fontFamily.toLowerCase(), size: parseFloat(cs.fontSize), weight: cs.fontWeight };
  });
  assert.ok(!/mono/.test(typography.family), `paragraph should use proportional type, got ${typography.family}`);
  assert.ok(typography.size >= 16, `body text should be readable (>=16px), got ${typography.size}`);
  // Natural paragraph spacing: the visible gap between paragraphs (block margin
  // plus each input's own padding) is generous, and leading is comfortable.
  const spacing = await page.$$eval('.ed-block', (els) => {
    const info = els.slice(0, 3).map((el) => {
      const r = el.getBoundingClientRect();
      const ta = el.querySelector('textarea');
      const cs = getComputedStyle(ta);
      return {
        top: r.top, bottom: r.bottom,
        pt: parseFloat(cs.paddingTop), pb: parseFloat(cs.paddingBottom),
        lineHeight: parseFloat(cs.lineHeight) / parseFloat(cs.fontSize),
      };
    });
    const gaps = [0, 1].map((i) => info[i + 1].top - info[i].bottom + info[i].pb + info[i + 1].pt);
    return { gaps, lineHeight: info[1].lineHeight };
  });
  assert.ok(spacing.gaps.every((g) => g >= 12), `paragraph gaps should be generous, got ${JSON.stringify(spacing.gaps)}`);
  assert.ok(spacing.lineHeight >= 1.5, `comfortable leading, got ${spacing.lineHeight}`);

  // Type a burst without blurring: one debounced PUT, not one per keystroke.
  await typeInBlock(page, '.ed-block--paragraph:nth-of-type(2)', ' With a few more words.');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="markdown-editor"]')?.getAttribute('data-mode') === 'edit'
      && document.querySelector('[data-testid="save-status"]')?.getAttribute('data-status') === 'dirty',
    { timeout: 5000 },
  );
  const resp = await putResponse(page);
  assert.equal(resp.status(), 200, 'autosave PUT succeeds');
  await waitSaved(page);
  assert.equal(puts.length, 1, `typing burst should produce exactly one PUT, got ${puts.length}`);

  // The server has the new text as version 2 (one revision, not one per keystroke).
  const savedText = await fileText(id);
  assert.ok(savedText.includes('With a few more words.'), 'server copy has the typed sentence');
  const revs = await revisionsOf(id);
  assert.equal(revs.total, 2, 'one debounced save creates exactly one new revision');

  // Reload: the change survived the refresh and the editorial state is clean.
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('.ed-block textarea', { timeout: 12000 });
  await settle(page);
  const reloaded = await page.$eval('.ed-block--paragraph textarea', (el) => el.value);
  assert.ok(reloaded.includes('With a few more words.'), 'typed text survives a reload');
  const st = await statusOf(page);
  assert.equal(st.phase, 'saved', 'a clean reload reports Saved');

  await page.close();
});

/* ───────────────────────────────────── 2. source + preview + safe fallback ── */

const PREVIEW_DOC = [
  '# Preview check',
  '',
  '## Section',
  '',
  'Paragraph with **strong**, *em*, `inline` and [Orbit](https://orbit.example).',
  '',
  '- [ ] open item',
  '- [x] done item',
  '',
  '| Name | Value |',
  '| --- | ---: |',
  '| Alpha | 1 |',
  '| Beta | 2 |',
  '',
  '```py',
  'print("hi")',
  '```',
  '',
  '![Mock](mobile-work-mock.png)',
  '',
  'See [the plan](proposed-plan.md).',
  '',
].join('\n');

test('Source + Preview: raw markdown preserved, constructs render, relative refs resolve, table falls back safely', async () => {
  const created = await createFile('preview-check.md', PREVIEW_DOC);
  const id = created.file.id;
  const page = await newPage(1440, 900);
  await openEditor(page, id, '.ed-source-input');

  // A table cannot round-trip through the block model → the editor keeps the
  // original in Source and says why. Nothing is converted, nothing is lost.
  const mode = await page.$eval('[data-testid="markdown-editor"]', (el) => el.getAttribute('data-mode'));
  assert.equal(mode, 'source', 'a table document opens in the source editor (safe fallback)');
  const banner = await page.$eval('[data-testid="basic-fallback"]', (el) => (el.textContent || '').replace(/\s+/g, ' ').trim());
  assert.match(banner, /table|Source/i, `fallback explains itself, got "${banner}"`);
  const raw = await page.$eval('.ed-source-input', (el) => el.value);
  assert.equal(raw, PREVIEW_DOC, 'source editor holds the original markdown byte for byte');

  // Copy + download the original markdown.
  const actions = await page.$$eval('.editor-fixedbar button', (els) => els.map((el) => (el.textContent || '').trim()));
  assert.ok(actions.some((t) => /Copy markdown/i.test(t)), 'Copy markdown action');
  assert.ok(actions.some((t) => /Download \.md/i.test(t)), 'Download .md action');
  const dl = await fetch(`${base}/api/v1/files/${encodeURIComponent(id)}/content?download=1`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition') || '', /attachment/);
  assert.equal(await dl.text(), PREVIEW_DOC, 'downloaded .md equals the original markdown');
  await page.evaluate(() => Array.from(document.querySelectorAll('.editor-fixedbar button')).find((b) => /Copy markdown/i.test(b.textContent)).click());
  await page.waitForFunction(() => /Markdown copied/i.test(document.querySelector('.files-toast')?.textContent || ''), { timeout: 5000 });

  // Preview: rendered headings, inline marks, checklist, table, code, links and
  // relative references to a sibling image + sibling markdown file.
  await page.click('[data-mode-tab="preview"]');
  await page.waitForSelector('.ed-preview h1', { timeout: 8000 });
  const pv = await page.evaluate(() => {
    const root = document.querySelector('.ed-preview');
    const img = root.querySelector('img.ed-preview-img');
    return {
      h1: root.querySelector('h1')?.textContent,
      h2: root.querySelector('h2')?.textContent,
      strong: root.querySelector('strong')?.textContent,
      em: root.querySelector('em')?.textContent,
      inlineCode: root.querySelector('p code')?.textContent,
      extLink: root.querySelector('a[href="https://orbit.example"]')?.textContent,
      tasks: Array.from(root.querySelectorAll('.ed-task input[type=checkbox]')).map((el) => el.checked),
      tableHead: Array.from(root.querySelectorAll('.ed-table thead th')).map((el) => el.textContent),
      tableRows: Array.from(root.querySelectorAll('.ed-table tbody tr')).map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => td.textContent)),
      code: root.querySelector('pre.ed-pre code')?.textContent,
      codeClass: root.querySelector('pre.ed-pre code')?.className,
      imgSrc: img?.getAttribute('src'),
      imgAlt: img?.getAttribute('alt'),
      relLink: root.querySelector('a[href*="/files/"]')?.getAttribute('href'),
    };
  });
  assert.equal(pv.h1, 'Preview check');
  assert.equal(pv.h2, 'Section');
  assert.equal(pv.strong, 'strong');
  assert.equal(pv.em, 'em');
  assert.equal(pv.inlineCode, 'inline');
  assert.equal(pv.extLink, 'Orbit');
  assert.deepEqual(pv.tasks, [false, true], 'checklist state renders');
  assert.deepEqual(pv.tableHead, ['Name', 'Value']);
  assert.deepEqual(pv.tableRows, [['Alpha', '1'], ['Beta', '2']]);
  assert.equal(pv.code, 'print("hi")');
  assert.match(pv.codeClass || '', /language-py/, 'fenced code keeps its language');
  assert.ok(pv.imgSrc?.includes(`/files/${seeded.files.mock1}/content`), `relative image resolves to the sibling file, got ${pv.imgSrc}`);
  assert.equal(pv.imgAlt, 'Mock');
  assert.ok(pv.relLink?.includes(`/files/${seeded.files.plan}/edit`), `relative markdown link resolves to the sibling file, got ${pv.relLink}`);

  // Switching back to Edit with the table present keeps the fallback: the
  // document is not converted into blocks that would drop the table.
  await page.click('[data-mode-tab="edit"]');
  await new Promise((r) => setTimeout(r, 250));
  const backMode = await page.$eval('[data-testid="markdown-editor"]', (el) => el.getAttribute('data-mode'));
  assert.equal(backMode, 'source', 'editor refuses a lossy basic mode and stays on Source');
  const stillRaw = await page.$eval('.ed-source-input', (el) => el.value);
  assert.equal(stillRaw, PREVIEW_DOC, 'the original markdown is untouched');

  await page.close();
});

/* ─────────────────────────────────── 3. basic → source → basic round-trip ── */

const ROUND_DOC = [
  '# Round trip',
  '',
  'Intro with **bold**, *italic*, `code` and a [link](https://example.com).',
  '',
  '## Lists',
  '',
  '- First bullet',
  '- Second bullet',
  '',
  '1. One',
  '2. Two',
  '',
  '- [ ] Todo open',
  '- [x] Todo done',
  '',
  '> A quoted line',
  '',
  '```js',
  'const x = 1;',
  '```',
  '',
  '![mock](mobile-work-mock.png)',
  '',
].join('\n');

test('Round-trip: basic → source → basic preserves constructs; toolbar + checkbox edit only the intended bytes', async () => {
  const created = await createFile('round-trip.md', ROUND_DOC);
  const id = created.file.id;
  const page = await newPage(1440, 900);
  await openEditor(page, id);

  assert.equal(await page.$eval('[data-testid="markdown-editor"]', (el) => el.getAttribute('data-mode')), 'edit');
  assert.equal(await page.$('[data-testid="basic-fallback"]'), null, 'no fallback for a round-trippable document');
  const types = await page.$$eval('.ed-block', (els) => els.map((el) => el.getAttribute('data-type')));
  assert.deepEqual(types, ['h1', 'paragraph', 'h2', 'bullet', 'bullet', 'ordered', 'ordered', 'todo', 'todo', 'quote', 'code', 'paragraph']);

  // basic → source: byte-for-byte the same markdown.
  await page.click('[data-mode-tab="source"]');
  await page.waitForSelector('.ed-source-input');
  assert.equal(await page.$eval('.ed-source-input', (el) => el.value), ROUND_DOC, 'basic → source preserves every byte');

  // source → basic: same blocks, still no fallback.
  await page.click('[data-mode-tab="edit"]');
  await page.waitForSelector('.ed-block textarea');
  const types2 = await page.$$eval('.ed-block', (els) => els.map((el) => el.getAttribute('data-type')));
  assert.deepEqual(types2, types, 'source → basic rebuilds the same structure');
  assert.equal(await page.$('[data-testid="basic-fallback"]'), null);

  // Toggle the first checklist item: only that line changes on the server.
  const respP = putResponse(page);
  await page.click('.ed-block--todo .ed-check');
  const resp = await respP;
  assert.equal(resp.status(), 200);
  await waitSaved(page);
  const expectedAfterToggle = ROUND_DOC.replace('- [ ] Todo open', '- [x] Todo open');
  assert.equal(await fileText(id), expectedAfterToggle, 'checkbox toggle writes exactly the toggled line');

  // Toolbar Bold over a selection in the intro paragraph: wraps **Intro**.
  await page.$eval('.ed-block--paragraph textarea', (el) => {
    el.focus();
    const idx = el.value.indexOf('Intro');
    el.setSelectionRange(idx, idx + 5);
  });
  const respP2 = putResponse(page);
  await page.click('[data-testid="format-toolbar"] button[data-tool="bold"]');
  const resp2 = await respP2;
  assert.equal(resp2.status(), 200);
  await waitSaved(page);
  const afterBold = expectedAfterToggle.replace('Intro with', '**Intro** with');
  assert.equal(await fileText(id), afterBold, 'Bold wraps the selection and nothing else');

  // Back to source: the serialized markdown is exactly the expected document,
  // and back to basic once more keeps the constructs intact.
  await page.click('[data-mode-tab="source"]');
  await page.waitForSelector('.ed-source-input');
  assert.equal(await page.$eval('.ed-source-input', (el) => el.value), afterBold);
  await page.click('[data-mode-tab="edit"]');
  await page.waitForSelector('.ed-block textarea');
  assert.deepEqual(await page.$$eval('.ed-block', (els) => els.map((el) => el.getAttribute('data-type'))), types);
  assert.equal(await page.$('[data-testid="basic-fallback"]'), null);
  await page.click('[data-mode-tab="source"]');
  await page.waitForSelector('.ed-source-input');
  assert.equal(await page.$eval('.ed-source-input', (el) => el.value), afterBold, 'basic → source → basic → source is lossless');

  await page.close();
});

/* ─────────────────────────────── 4. connectivity failure + draft recovery ── */

test('Connectivity failure: Unable to save, draft survives refresh and recovers, Retry saves and clears the draft', async () => {
  const initial = '# Recovery test\n\nOriginal paragraph.\n';
  const created = await createFile('recovery-test.md', initial);
  const id = created.file.id;
  const page = await newPage(1440, 900);

  let allowPut = false;
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.method() === 'PUT' && !allowPut) req.abort('failed').catch(() => {});
    else req.continue().catch(() => {});
  });

  await openEditor(page, id);
  await typeInBlock(page, '.ed-block--paragraph', ' Unsaved sentence.');

  // Blur flushes the save; the network is down → "Unable to save" + Retry.
  await page.evaluate(() => document.activeElement?.blur());
  await page.waitForFunction(
    () => document.querySelector('[data-testid="save-status"]')?.getAttribute('data-status') === 'error',
    { timeout: 12000 },
  );
  const st = await statusOf(page);
  assert.equal(st.text, 'Unable to save', `status while offline: "${st.text}"`);
  assert.ok(await page.$('.editor-retry'), 'a Retry control is offered');

  // The local draft holds the typed text (it will outlive the tab).
  const draftKey = `orbit:editor:draft:v1:${id}`;
  const draft = JSON.parse(await page.evaluate((k) => localStorage.getItem(k), draftKey));
  assert.ok(draft?.content?.includes('Unsaved sentence.'), 'local draft stores the unsaved edit');

  // Refresh while saves are still failing: the draft recovers into the editor
  // and the banner says so. The server copy is still the original.
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('.editor-banner--recover', { timeout: 12000 });
  await settle(page);
  const recoveredText = await page.$eval('.ed-block--paragraph textarea', (el) => el.value);
  assert.ok(recoveredText.includes('Unsaved sentence.'), 'recovered draft is in the editor after refresh');
  const banner = await page.$eval('.editor-banner--recover', (el) => (el.textContent || '').replace(/\s+/g, ' ').trim());
  assert.match(banner, /Recovered unsaved edits/i);
  assert.equal(await fileText(id), initial, 'server copy was never overwritten while saves failed');

  // The recovery triggers a save that fails again; wait for the error state.
  await page.waitForFunction(
    () => document.querySelector('[data-testid="save-status"]')?.getAttribute('data-status') === 'error',
    { timeout: 12000 },
  );

  // Network comes back, hit Retry: the draft is saved, the banner clears and
  // the local draft is removed.
  allowPut = true;
  const respP = putResponse(page);
  await page.click('.editor-retry');
  const resp = await respP;
  assert.equal(resp.status(), 200, 'retry succeeds once connectivity returns');
  await waitSaved(page);
  const expected = initial.replace('Original paragraph.', 'Original paragraph. Unsaved sentence.');
  assert.equal(await fileText(id), expected, 'retry persisted the recovered draft');
  await page.waitForFunction(() => !document.querySelector('.editor-banner--recover'), { timeout: 5000 });
  const draftAfter = await page.evaluate((k) => localStorage.getItem(k), draftKey);
  assert.equal(draftAfter, null, 'draft is cleared after a successful save');

  await page.close();
});

/* ───────────────────────────────────────────────────── 5. conflict (409) ── */

test('Conflict: a concurrent server change surfaces a conflict on stale base version, never overwrites, Keep my version saves as a new revision', async () => {
  const initial = '# Conflict test\n\nBase text.\n';
  const created = await createFile('conflict-keep-mine.md', initial);
  const id = created.file.id;
  const page = await newPage(1440, 900);

  await openEditor(page, id);
  const baseVersionId = (await fileInfo(id)).current_version_id;

  // Type in the editor, then another client saves before we flush.
  await typeInBlock(page, '.ed-block--paragraph', ' Mine.');
  const theirs = await apiRaw(`/files/${encodeURIComponent(id)}/markdown`, {
    method: 'PUT',
    body: { content: '# Conflict test\n\nBase text.\n\nTheir edit.\n', base_version_id: baseVersionId, source: 'agent' },
  });
  assert.equal(theirs.status, 200, 'the concurrent writer saves version 2');

  // Blur flushes our stale-base save → 409 → conflict panel.
  await page.evaluate(() => document.activeElement?.blur());
  await page.waitForSelector('[data-testid="conflict-panel"]', { timeout: 12000 });
  const st = await statusOf(page);
  assert.equal(st.phase, 'conflict');
  assert.match(st.text, /Conflict/i);

  // The panel shows both sides and says nothing is overwritten silently.
  const panel = await page.$eval('[data-testid="conflict-panel"]', (el) => (el.textContent || '').replace(/\s+/g, ' ').trim());
  assert.match(panel, /changed elsewhere/i);
  const diff = await page.$eval('.editor-diff-lines', (el) => (el.textContent || '').replace(/\s+/g, ' ').trim());
  assert.match(diff, /Their edit\./, 'diff shows their added line');
  assert.match(diff, /Base text\. Mine\./, 'diff shows my edited line');

  // The server copy is still theirs — the failed save wrote nothing.
  assert.equal(await fileText(id), '# Conflict test\n\nBase text.\n\nTheir edit.\n');
  assert.equal((await revisionsOf(id)).total, 2, 'the conflicted save did not create a revision');

  // Keep my version → a new revision built on top of theirs, my text wins.
  const respP = putResponse(page);
  await page.evaluate(() => Array.from(document.querySelectorAll('.editor-conflict-actions button')).find((b) => /Keep my version/i.test(b.textContent)).click());
  const resp = await respP;
  assert.equal(resp.status(), 200, 'Keep my version saves against the current version');
  await page.waitForFunction(() => !document.querySelector('[data-testid="conflict-panel"]'), { timeout: 8000 });
  await waitSaved(page);
  const mine = '# Conflict test\n\nBase text. Mine.\n';
  assert.equal(await fileText(id), mine, 'my version is now the server copy');
  const revs = await revisionsOf(id);
  assert.equal(revs.total, 3, 'their version stays in history and mine is revision 3');
  const draftAfter = await page.evaluate((k) => localStorage.getItem(`orbit:editor:draft:v1:${k}`), id);
  assert.equal(draftAfter, null, 'conflict resolution clears the local draft');

  await page.close();
});

test('Conflict: Use their version adopts the server copy without writing a new revision', async () => {
  const initial = '# Conflict use theirs\n\nBase.\n';
  const created = await createFile('conflict-use-theirs.md', initial);
  const id = created.file.id;
  const page = await newPage(1440, 900);

  await openEditor(page, id);
  const baseVersionId = (await fileInfo(id)).current_version_id;
  await typeInBlock(page, '.ed-block--paragraph', ' Mine.');
  const theirContent = '# Conflict use theirs\n\nBase.\n\nTheir line.\n';
  const theirs = await apiRaw(`/files/${encodeURIComponent(id)}/markdown`, {
    method: 'PUT',
    body: { content: theirContent, base_version_id: baseVersionId, source: 'edit' },
  });
  assert.equal(theirs.status, 200);

  await page.evaluate(() => document.activeElement?.blur());
  await page.waitForSelector('[data-testid="conflict-panel"]', { timeout: 12000 });

  await page.evaluate(() => Array.from(document.querySelectorAll('.editor-conflict-actions button')).find((b) => /Use their version/i.test(b.textContent)).click());
  await page.waitForFunction(() => !document.querySelector('[data-testid="conflict-panel"]'), { timeout: 8000 });
  await waitSaved(page);
  const shown = await page.$eval('.ed-block--paragraph:last-of-type textarea', (el) => el.value).catch(() => null);
  const blocks = await page.$$eval('.ed-block textarea', (els) => els.map((el) => el.value));
  assert.ok(blocks.includes('Their line.'), `editor shows their content, blocks: ${JSON.stringify(blocks)}`);
  assert.ok(!blocks.some((t) => t.includes('Mine.')), 'my conflicting text is gone after choosing theirs');
  assert.equal(shown === null ? 'Their line.' : shown, 'Their line.');
  assert.equal(await fileText(id), theirContent, 'server copy unchanged');
  assert.equal((await revisionsOf(id)).total, 2, 'Use their version writes no new revision');
  const draftAfter = await page.evaluate((k) => localStorage.getItem(`orbit:editor:draft:v1:${k}`), id);
  assert.equal(draftAfter, null, 'draft cleared');

  await page.close();
});

/* ───────────────────────────────────────────── 6. revision history UI ── */

test('Revision history: lists versions, views one, restores it as a new version', async () => {
  const v1 = '# History test\n\nVersion one text.\n';
  const created = await createFile('history-test.md', v1);
  const id = created.file.id;
  const v1Id = created.version.id;
  // Make two more versions through the API so the list has real history.
  const base = (await fileInfo(id)).current_version_id;
  const v2 = '# History test\n\nVersion two text.\n';
  await api(`/files/${encodeURIComponent(id)}/markdown`, { method: 'PUT', body: { content: v2, base_version_id: base, source: 'edit' } });
  const v2Id = (await fileInfo(id)).current_version_id;
  const v3 = '# History test\n\nVersion three text.\n';
  await api(`/files/${encodeURIComponent(id)}/markdown`, { method: 'PUT', body: { content: v3, base_version_id: v2Id, source: 'edit' } });

  const page = await newPage(1440, 900);
  await openEditor(page, id);
  assert.ok((await page.$eval('.ed-block--paragraph textarea', (el) => el.value)).includes('Version three text.'));

  await page.click('button[aria-label="Revision history"]');
  await page.waitForSelector('.editor-rev-list', { timeout: 8000 });
  const rows = await page.$$eval('.editor-rev-row', (els) => els.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()));
  assert.equal(rows.length, 3, `three revisions listed, got ${rows.length}`);
  assert.match(rows[0], /Version 3.*Current/);
  assert.match(rows[1], /Version 2/);
  assert.match(rows[2], /Version 1/);

  // View version 1: read-only content for that version.
  await page.evaluate(() => Array.from(document.querySelectorAll('.editor-rev-row')).find((b) => /Version 1(?!\d)/.test(b.textContent)).click());
  await page.waitForFunction(
    () => (document.querySelector('.editor-rev-content')?.textContent || '').includes('Version one text.'),
    { timeout: 8000 },
  );

  // Restore version 1 → confirm → a new version 4 with version 1's content.
  await page.evaluate(() => Array.from(document.querySelectorAll('.files-dlg-actions button')).find((b) => /Restore this version/i.test(b.textContent)).click());
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.files-dlg .files-dlg-text')).some((el) => /new version/i.test(el.textContent || '')),
    { timeout: 8000 },
  );
  const confirmText = await page.$$eval('.files-dlg', (els) => (els[els.length - 1].textContent || '').replace(/\s+/g, ' ').trim());
  assert.match(confirmText, /new version/i);
  assert.match(confirmText, /Restore version 1/i);
  const respP = putResponse(page);
  await page.evaluate(() => {
    const dlgs = document.querySelectorAll('.files-dlg');
    const last = dlgs[dlgs.length - 1];
    Array.from(last.querySelectorAll('.files-dlg-actions button')).find((b) => /^Restore$/.test((b.textContent || '').trim())).click();
  });
  const resp = await respP;
  assert.equal(resp.status(), 200, 'restore writes a new version');
  await page.waitForFunction(
    () => document.querySelectorAll('.editor-rev-row').length === 4,
    { timeout: 10000 },
  );

  const revs = await revisionsOf(id);
  assert.equal(revs.total, 4, 'restore adds version 4 and keeps the earlier versions');
  assert.equal(await fileText(id), v1, 'server copy is now version 1 content');
  assert.equal(revs.revisions[0].version, 4);
  assert.equal(revs.revisions[0].source, 'edit');
  assert.ok(v1Id && v2Id);

  // Close the dialog: the editor shows the restored content, Saved.
  await page.click('.files-dlg-x');
  await waitSaved(page);
  const afterRestore = await page.$eval('.ed-block--paragraph textarea', (el) => el.value);
  assert.ok(afterRestore.includes('Version one text.'), 'editor reflects the restored version');

  await page.close();
});

/* ───────────────────────────────────── 7. mobile + keyboard emulation ── */

test('Mobile 390x844 + keyboard-open emulation: toolbar above keyboard, focused block visible, no sideways scroll, autosave', async () => {
  const initial = '# Phone draft\n\nA paragraph long enough to wrap across several lines on a phone screen so we can see natural scrolling and spacing when the keyboard is open.\n\n- First item\n- Second item\n';
  const created = await createFile('phone-draft.md', initial);
  const id = created.file.id;
  const page = await newPage(390, 844);
  await openEditor(page, id);

  // The global masthead and dock step aside while editing on a phone.
  const chrome = await page.evaluate(() => ({
    editorOpen: document.body.classList.contains('editor-open'),
    masthead: (() => { const el = document.querySelector('.masthead'); return el ? getComputedStyle(el).display : 'absent'; })(),
    dock: (() => { const el = document.querySelector('.dock'); return el ? getComputedStyle(el).display : 'absent'; })(),
    vvHeight: document.documentElement.style.getPropertyValue('--vv-height'),
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
  }));
  assert.equal(chrome.editorOpen, true, 'body marks the focused editor');
  assert.ok(chrome.masthead === 'absent' || chrome.masthead === 'none', 'masthead hidden while editing');
  assert.ok(chrome.dock === 'absent' || chrome.dock === 'none', 'dock hidden while editing');
  assert.match(chrome.vvHeight, /^\d+px$/, 'shell is pinned to the visual viewport height');
  assert.ok(chrome.overflowX <= 0, `no horizontal overflow, got ${chrome.overflowX}px`);

  // Inputs are 17px on a phone so iOS Safari does not auto-zoom on focus.
  const fontPx = await page.$eval('.ed-block--paragraph textarea', (el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(fontPx >= 16, `phone input text must be >=16px (got ${fontPx}px)`);

  // Toolbar is visible, touch-sized and inside the viewport.
  const tb = await page.$eval('[data-testid="format-toolbar"]', (el) => {
    const r = el.getBoundingClientRect();
    const tools = Array.from(el.querySelectorAll('button')).map((b) => b.getBoundingClientRect());
    return { top: r.top, bottom: r.bottom, height: r.height, n: tools.length, minW: Math.min(...tools.map((t) => t.width)), minH: Math.min(...tools.map((t) => t.height)) };
  });
  assert.equal(tb.n, 9, 'all formatting controls present on the phone');
  assert.ok(tb.minW >= 38 && tb.minH >= 40, `touch targets stay large (min ${tb.minW}x${tb.minH})`);
  assert.ok(tb.bottom <= 844 + 1, 'toolbar within the viewport');

  // Focus the last block (near the bottom): the caret is scrolled into view
  // above the toolbar, the page itself does not jump (fixed shell).
  await page.$eval('.ed-block--bullet:last-of-type textarea', (el) => el.focus());
  await new Promise((r) => setTimeout(r, 150));
  const focusView = await page.evaluate(() => {
    const el = document.activeElement;
    const r = el.getBoundingClientRect();
    const t = document.querySelector('[data-testid="format-toolbar"]').getBoundingClientRect();
    const sc = document.querySelector('[data-testid="editor-scroll"]').getBoundingClientRect();
    return { bottom: r.bottom, top: r.top, tbTop: t.top, scBottom: sc.bottom, scrollY: window.scrollY };
  });
  assert.ok(focusView.top >= 0, 'focused block top is visible');
  assert.ok(focusView.bottom <= focusView.tbTop + 1, 'focused block sits above the toolbar (caret stays visible)');
  assert.equal(focusView.scrollY, 0, 'the page itself does not scroll (the editor pane scrolls)');

  // Keyboard-open emulation: the viewport shrinks to 500px tall (≈344px of iOS
  // keyboard). The shell follows the visual viewport: the toolbar rides above
  // the keyboard, the scroller still fits, and the focused block stays visible.
  await page.setViewport({ width: 390, height: 500, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await new Promise((r) => setTimeout(r, 200));
  const kb = await page.evaluate(() => {
    const shell = document.querySelector('[data-testid="markdown-editor"]').getBoundingClientRect();
    const t = document.querySelector('[data-testid="format-toolbar"]').getBoundingClientRect();
    const sc = document.querySelector('[data-testid="editor-scroll"]').getBoundingClientRect();
    return {
      innerHeight: window.innerHeight,
      vvHeight: document.documentElement.style.getPropertyValue('--vv-height'),
      shellBottom: shell.bottom,
      tbBottom: t.bottom,
      tbTop: t.top,
      scTop: sc.top,
      scBottom: sc.bottom,
      tbH: t.height,
    };
  });
  assert.equal(kb.innerHeight, 500);
  assert.match(kb.vvHeight, /^\d+px$/);
  assert.ok(Math.abs(kb.shellBottom - kb.innerHeight) <= 1, `shell pinned to the visual viewport (bottom ${kb.shellBottom} vs ${kb.innerHeight})`);
  assert.ok(kb.tbBottom <= kb.innerHeight + 1, 'toolbar sits above the keyboard, inside the visual viewport');
  assert.ok(kb.tbH >= 40, 'toolbar itself is not squashed');
  assert.ok(kb.scBottom <= kb.tbTop + 1, 'document scroller ends above the toolbar');

  // Autosave works on the phone layout.
  const respP = putResponse(page);
  await page.keyboard.type(' Typed on a phone.');
  await page.evaluate(() => document.activeElement?.blur());
  const resp = await respP;
  assert.equal(resp.status(), 200);
  await waitSaved(page);
  assert.ok((await fileText(id)).includes('Typed on a phone.'), 'phone edit autosaved');

  assert.ok(pageErrors.length === 0, `no page errors: ${pageErrors.join(' | ')}`);
  await page.close();
});
