#!/usr/bin/env node
// Scripted walkthrough for the editorial lifecycle: real stack, real bridge,
// scripted agent, real browser. Nothing here is a mock of the product — the only
// stand-in is the model behind ORBIT_AGENT_CMD.
//
//   node tools/editorial-walkthrough.mjs --evidence <dir> [--only main]
//
// Produces screenshots and a JSON/Markdown transcript into <dir>.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const EVIDENCE = arg('evidence', join(ROOT, 'evidence-editorial'));
const ONLY = arg('only', '');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const TOKEN = 'editorial-walkthrough-token';
const SHOTS = join(EVIDENCE, 'shots');
const RUN = join('/tmp', `orbit-editorial-${process.pid}`);
mkdirSync(SHOTS, { recursive: true });
mkdirSync(RUN, { recursive: true });

const log = (...a) => console.log('[walkthrough]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SYNTHETIC_SOURCE = [
  'Synthetic sources for a piece about duplicate digests.',
  '',
  'bridge.log excerpt:',
  '  09:14:02 [warn] digest: send failed for person_44, retrying in 30s',
  '  09:14:32 [info] digest: sending to person_44',
  '',
  'Support thread excerpt (synthetic):',
  '  "Got the digest twice this morning. Not a big deal, just flagging it."',
].join('\n');

/* ------------------------------------------------------------------ fixtures */
function skillFixture(name, { workflow, label, description, body }) {
  const dir = join(RUN, 'skills', name);
  mkdirSync(dir, { recursive: true });
  const front = ['---', `name: "${name}"`, `description: "${description}"`, 'version: 1.0.0',
    'metadata:', '  orbit:', `    workflow: ${workflow}`, `    label: ${label}`,
    ...(workflow === 'artifact' ? ['    result: revision'] : []), '---', '', body].join('\n');
  writeFileSync(join(dir, 'SKILL.md'), front);
  return { skill: name, workflow, label, description, path: join(dir, 'SKILL.md'), resultKind: workflow === 'artifact' ? 'revision' : 'other' };
}

const fixtures = [
  skillFixture('editorial-explore', {
    workflow: 'explore', label: 'Editorial Explore',
    description: 'Guide an editorial conversation to a brief.',
    body: '# Editorial Explore\n\nGuide, do not interrogate. Return the brief each turn.\n',
  }),
  skillFixture('working-draft', {
    workflow: 'artifact', label: 'Working Draft',
    description: 'Write a document from an approved brief.',
    body: '# Working Draft\n\nStart from the brief. Lead with the point. Never publish.\n',
  }),
  skillFixture('document-review', {
    workflow: 'artifact', label: 'Document Review',
    description: 'Review a document against its stated purpose.',
    body: '# Document Review\n\nFindings, not a rewrite.\n',
  }),
];

/* --------------------------------------------------------------- processes */
const children = [];
function track(child, name) {
  child.stdout.on('data', (d) => { if (process.env.VERBOSE) process.stdout.write(`[${name}] ${d}`); });
  child.stderr.on('data', (d) => { if (process.env.VERBOSE) process.stderr.write(`[${name}!] ${d}`); });
  children.push(child);
  return child;
}
function stopAll() {
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
}
process.on('exit', stopAll);

async function waitForUrl(url, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* not up */ }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function startStack({ port, db }) {
  const stack = track(spawn(process.execPath, [
    'scripts/journey-stack.mjs', '--port', String(port), '--db', db, '--token', TOKEN,
    '--runner', 'hermes', '--runner-name', 'Hermes',
  ], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }), 'stack');
  const base = `http://127.0.0.1:${port}`;
  await waitForUrl(`${base}/__journey/status`);
  return { stack, base };
}

let homeSeq = 0;
function cleanHome() {
  const home = join(RUN, `home-${homeSeq++}`);
  mkdirSync(join(home, '.openclaw', 'workspace'), { recursive: true });
  mkdirSync(join(home, '.hermes'), { recursive: true });
  return home;
}

function startBridge({ base, scenario, transcript, name, redact = false, extraEnv = {} }) {
  // The bridge runs with the operator's real HOME (its clean-room guard treats a
  // replaced HOME as unprovable isolation). The catalogue is controlled instead:
  // after boot each fixture scenario publishes exactly the fixture skills.
  const bridge = track(spawn(process.execPath, ['bridge.mjs'], {
    cwd: '/home/matthew/orbit-bridge',
    env: {
      ...process.env,
      ORBIT_BASE: base,
      ORBIT_ARTIFACT_BRIDGE_TOKEN: TOKEN,
      ORBIT_AGENT_CMD: `${process.execPath} ${join(ROOT, 'tools', 'scripted-agent.mjs')}`,
      ORBIT_BRIDGE_INTERVAL_MS: '350',
      ORBIT_SKILL_DIRS: join(RUN, 'skills'),
      AGENT_SCENARIO: scenario,
      AGENT_TRANSCRIPT: transcript,
      AGENT_REDACT_SKILL: redact ? '1' : '0',
      XDG_CACHE_HOME: join(RUN, `cache-${name}`),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }), 'bridge');
  return bridge;
}

const payload = (f) => ({ skill: f.skill, workflow: f.workflow, label: f.label, description: f.description, path: f.path, resultKind: f.resultKind, version: '1.0.0' });
async function syncCatalog(base, list) {
  const r = await api(base, '/workflows/sync', { method: 'POST', agent: true, body: { complete: true, workflows: list.map(payload) } });
  if (r.status !== 200) throw new Error(`catalog sync failed: ${r.status} ${JSON.stringify(r.data)}`);
  return r.status;
}

async function api(base, path, { method = 'GET', body, agent = false } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(agent ? { authorization: `Bearer ${TOKEN}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

/* ---------------------------------------------------------------- browser */
const puppeteer = (await import('puppeteer-core')).default;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
});

async function newPage(base) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.goto(`${base}/work`, { waitUntil: 'networkidle0' });
  return page;
}

async function shot(page, name) {
  const file = join(SHOTS, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  log('shot', name);
  return file;
}

async function textOf(page) {
  // textContent, not innerText: a card above the fold in the scroll pane is still
  // part of the page (innerText drops clipped content in this browser).
  return page.evaluate(() => document.body.textContent || '');
}

async function waitFor(fn, { timeout = 30000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await fn()) return true;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForText(page, needle, opts = {}) {
  return waitFor(async () => (await textOf(page)).includes(needle), { label: needle, ...opts });
}

async function startExplore(page, { source = SYNTHETIC_SOURCE } = {}) {
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('.work-mode-pick button')].find((x) => x.textContent.trim() === 'Explore');
    if (b) b.click();
  });
  await page.waitForSelector('.work-wf-pick');
  await page.select('.work-wf-pick', 'editorial-explore');
  await page.click('.work-new textarea');
  await page.type('.work-new textarea', source);
  await page.evaluate(() => document.querySelector('.work-new button.primary').click());
  await page.waitForSelector('.work-title');
  const workId = await page.evaluate(() => location.pathname.split('/').filter(Boolean).pop());
  return { workId };
}

async function send(page, text) {
  await page.click('.work-composer textarea');
  await page.type('.work-composer textarea', text);
  await page.click('.work-composer .chat-send');
}

async function waitDraftReady(base, workId, timeout = 30000) {
  await waitFor(async () => {
    const r = await api(base, `/work/${workId}/draft`);
    return r.status === 200 && r.data.canCreate === true;
  }, { label: 'draft ready', timeout });
}

async function clickCreateDraft(page) {
  await page.waitForSelector('.wdraft button.primary');
  await page.evaluate(() => {
    const b = document.querySelector('.wdraft button.primary');
    if (b) b.click();
  });
}

/* --------------------------------------------------------------- scenarios */
const transcriptPath = join(EVIDENCE, 'agent-prompts.log');
writeFileSync(transcriptPath, '');
const results = {};
let seq = 0;
const nextPort = () => 4410 + (seq++);

function scenarioFile(name, initial = { draft: 'ok', exploreTurns: 0 }) {
  const file = join(RUN, `scenario-${name}.json`);
  writeFileSync(file, JSON.stringify(initial));
  return file;
}

async function dispose(runDir) {
  try { rmSync(runDir, { recursive: true, force: true }); } catch { /* noop */ }
}

/* 1. The happy path: two exchanges, brief, explicit create-draft, picker,
      generation, artifact with a revision, Work closed. */
async function main() {
  const port = nextPort();
  const dir = join(RUN, 'main');
  mkdirSync(dir, { recursive: true });
  const { base } = await startStack({ port, db: join(dir, 'orbit.sqlite') });
  const scenario = scenarioFile('main');
  startBridge({ base, scenario, transcript: transcriptPath, name: 'main' });
  await waitFor(() => existsSync(join(RUN, 'cache-main', 'orbit-bridge', 'status.json')), { label: 'bridge boot' });
  await syncCatalog(base, fixtures);
  await sleep(800);

  const page = await newPage(base);
  await shot(page, '01-explore-compose');
  const { workId } = await startExplore(page);
  await waitForText(page, 'The strongest angle');
  await page.waitForSelector('.wbrief');
  await shot(page, '02-first-exchange-brief-rev1');

  // Open the brief so the direction is visible in the capture.
  await page.evaluate(() => document.querySelector('.wbrief summary')?.click());
  await shot(page, '03-brief-expanded');

  await send(page, 'Keep the log line. Who is this actually for, and what should stay out?');
  await waitForText(page, 'The brief is coherent now');
  await page.waitForSelector('.wdraft button.primary');
  await waitDraftReady(base, workId);
  await shot(page, '04-second-exchange-ready-to-draft');

  const before = await api(base, `/work/${workId}/draft`);
  results.ready = before;

  await clickCreateDraft(page);
  await waitFor(() => page.evaluate(() => Boolean(document.querySelector('.wdraft-done'))), { label: 'draft created', timeout: 40000 });
  await shot(page, '05-work-closed-after-draft');

  const after = await api(base, `/work/${workId}`);
  results.completed = { state: after.data.work.state, draft: after.data.work.draft };
  const artifactId = after.data.work.draft.artifact_id;
  const revisions = await api(base, `/objects/${artifactId}/revisions`);
  results.artifact = { id: artifactId, revisions: revisions.data.revisions?.length };

  await page.goto(`${base}/artifacts/${artifactId}`, { waitUntil: 'networkidle0' });
  await shot(page, '06-artifact-with-revision');

  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await page.goto(`${base}/work/${workId}`, { waitUntil: 'networkidle0' });
  await page.evaluate(() => document.querySelector('.wdraft')?.scrollIntoView());
  await shot(page, '07-closed-work-mobile');

  // The evidence transcript: what the bridge actually sent for the draft turn.
  const prompts = readFileSync(transcriptPath, 'utf8');
  results.transcript = { turns: (prompts.match(/===== TURN =====/g) || []).length, bytes: prompts.length };
  writeFileSync(join(EVIDENCE, 'main.json'), JSON.stringify({ workId, ...results }, null, 2));
  await page.close();
}

/* 2. Failure: the authoring skill disappears between the picker and the click. */
async function unavailableSkill() {
  const port = nextPort();
  const dir = join(RUN, 'unavailable');
  mkdirSync(dir, { recursive: true });
  const { base } = await startStack({ port, db: join(dir, 'orbit.sqlite') });
  startBridge({ base, scenario: scenarioFile('unavailable'), transcript: join(EVIDENCE, 'agent-prompts-unavailable.log'), name: 'unavailable' });
  await waitFor(() => existsSync(join(RUN, 'cache-unavailable', 'orbit-bridge', 'status.json')), { label: 'bridge boot' });
  await syncCatalog(base, fixtures);
  await sleep(800);
  const page = await newPage(base);
  const { workId } = await startExplore(page);
  await waitForText(page, 'The strongest angle');
  await page.waitForSelector('.wdraft button.primary');
  await waitDraftReady(base, workId);

  // The catalogue changes under the page: the skill is uninstalled before the click.
  const sync = await api(base, '/workflows/sync', {
    method: 'POST', agent: true,
    body: {
      complete: true,
      workflows: fixtures.filter((f) => f.skill !== 'working-draft').map(({ skill, workflow, label, description, path, resultKind }) => ({
        skill, workflow, label, description, path, resultKind, version: '1.0.0',
      })),
    },
  });
  await page.select('.wdraft select', 'working-draft').catch(() => {});
  await page.evaluate(() => {
    // The select is driven by React state; force the stale value the page still holds.
    const sel = document.querySelector('.wdraft select');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, 'working-draft');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await clickCreateDraft(page);
  await waitForText(page, 'no longer installed on this connection');
  await shot(page, '08-unavailable-skill-refused');

  const state = await api(base, `/work/${workId}`);
  const direct = await api(base, `/work/${workId}/draft`, { method: 'POST', body: { workflow: 'working-draft' } });
  results.unavailable = {
    sync: sync.status,
    ui: 'refused inline, page left open',
    workState: state.data.work.state,
    draft: state.data.work.draft,
    apiStatus: direct.status,
    apiError: direct.data.error,
    eligible: direct.data.eligible,
  };
  // Restore so the session can still be drafted if a human opens it.
  await api(base, '/workflows/sync', {
    method: 'POST', agent: true,
    body: { complete: true, workflows: fixtures.map(({ skill, workflow, label, description, path, resultKind }) => ({ skill, workflow, label, description, path, resultKind, version: '1.0.0' })) },
  });
  writeFileSync(join(EVIDENCE, 'unavailable.json'), JSON.stringify(results.unavailable, null, 2));
  await page.close();
}

/* 3. Failure: generation returns prose but no artifact. Work stays open;
      Try the draft again succeeds. */
async function generationFailure() {
  const port = nextPort();
  const dir = join(RUN, 'generation');
  mkdirSync(dir, { recursive: true });
  const { base } = await startStack({ port, db: join(dir, 'orbit.sqlite') });
  const scenario = scenarioFile('generation', { draft: 'fail', exploreTurns: 0 });
  startBridge({ base, scenario, transcript: join(EVIDENCE, 'agent-prompts-generation.log'), name: 'generation' });
  await waitFor(() => existsSync(join(RUN, 'cache-generation', 'orbit-bridge', 'status.json')), { label: 'bridge boot' });
  await syncCatalog(base, fixtures);
  await sleep(800);
  const page = await newPage(base);
  const { workId } = await startExplore(page);
  await waitForText(page, 'The strongest angle');
  await send(page, 'Keep the log line. Who is this for, and what stays out?');
  await waitForText(page, 'The brief is coherent now');
  await waitDraftReady(base, workId);

  await clickCreateDraft(page);
  await waitForText(page, 'Last attempt failed', { timeout: 30000 }).catch(async (e) => { await shot(page, 'debug-generation-failed');
    console.log('DRAFT PANEL:', await page.evaluate(() => document.querySelector('.wdraft')?.innerText || '(missing)'));
        console.log('STATE:', await page.evaluate(() => document.querySelector('.work-state')?.textContent));
    throw e; });
  await page.evaluate(() => document.querySelector('.wdraft')?.scrollIntoView({ block: 'center' }));
  await sleep(300);
  await shot(page, '09-generation-failed-work-open');
  const failed = await api(base, `/work/${workId}`);
  results.generationFailed = {
    state: failed.data.work.state,
    draft: failed.data.work.draft,
    draftError: failed.data.work.draftError,
  };

  // The retry: same brief, a new attempt, and this time the artifact lands.
  writeFileSync(scenario, JSON.stringify({ draft: 'ok', exploreTurns: 2 }));
  await page.evaluate(() => document.querySelector('.wdraft button.primary')?.click());
  await waitFor(() => page.evaluate(() => Boolean(document.querySelector('.wdraft-done'))), { label: 'retry delivered', timeout: 40000 });
  await shot(page, '10-retry-delivered');
  const retried = await api(base, `/work/${workId}`);
  results.generationRetried = { state: retried.data.work.state, draft: retried.data.work.draft };
  writeFileSync(join(EVIDENCE, 'generation-failure.json'), JSON.stringify(results.generationFailed, null, 2));
  writeFileSync(join(EVIDENCE, 'generation-retry.json'), JSON.stringify(results.generationRetried, null, 2));
  await page.close();
}

/* 4. Duplicate click: two synchronous clicks queue one draft and create one
      artifact, with one revision. */
async function duplicateClick() {
  const port = nextPort();
  const dir = join(RUN, 'duplicate');
  mkdirSync(dir, { recursive: true });
  const { base } = await startStack({ port, db: join(dir, 'orbit.sqlite') });
  startBridge({ base, scenario: scenarioFile('duplicate'), transcript: join(EVIDENCE, 'agent-prompts-duplicate.log'), name: 'duplicate' });
  await waitFor(() => existsSync(join(RUN, 'cache-duplicate', 'orbit-bridge', 'status.json')), { label: 'bridge boot' });
  await syncCatalog(base, fixtures);
  await sleep(800);
  const page = await newPage(base);
  const { workId } = await startExplore(page);
  await waitForText(page, 'The strongest angle');
  await send(page, 'Keep the log line. Who is this for, and what stays out?');
  await waitForText(page, 'The brief is coherent now');
  await page.waitForSelector('.wdraft button.primary');
  await waitDraftReady(base, workId);

  // Both clicks happen before React can re-render, which is how a real double
  // click arrives: two POSTs with no client idempotency key.
  await page.evaluate(() => {
    const b = document.querySelector('.wdraft button.primary');
    b.click(); b.click();
  });
  await waitFor(() => page.evaluate(() => Boolean(document.querySelector('.wdraft-done'))), { label: 'draft created', timeout: 40000 });
  await sleep(1500);

  const state = await api(base, `/work/${workId}`);
  const events = state.data.events.filter((e) => e.type === 'work.draft_authorized');
  const artifacts = await api(base, '/artifacts');
  const artifactId = state.data.work.draft.artifact_id;
  const revisions = await api(base, `/objects/${artifactId}/revisions`);
  await page.goto(`${base}/artifacts`, { waitUntil: 'networkidle0' });
  await shot(page, '11-one-artifact-after-double-click');
  results.duplicate = {
    authorizations: events.length,
    artifacts: (artifacts.data.artifacts || []).length,
    revisions: revisions.data.revisions?.length || 0,
    artifactId,
  };
  writeFileSync(join(EVIDENCE, 'duplicate-click.json'), JSON.stringify(results.duplicate, null, 2));
  await page.close();
}

/* 5. Private authoring skill, locally: blog-author is installed on this machine.
      The run uses it and closes the Work; the transcript redacts its instructions
      and no private source material enters the draft. */
async function privateBlogAuthor() {
  const port = nextPort();
  const dir = join(RUN, 'private');
  mkdirSync(dir, { recursive: true });
  const { base } = await startStack({ port, db: join(dir, 'orbit.sqlite') });
  // This run sees the real installed skills, including Ken's private blog-author.
  const transcript = join(EVIDENCE, 'agent-prompts-blog-author.redacted.log');
  writeFileSync(transcript, '');
  startBridge({
    base, scenario: scenarioFile('private'), transcript, name: 'private', redact: true,
  });
  await waitFor(() => existsSync(join(RUN, 'cache-private', 'orbit-bridge', 'status.json')), { label: 'bridge boot' });
  await sleep(1200);
  // The catalogue sync happens after boot; wait for blog-author to be published.
  await waitFor(async () => {
    const r = await api(base, '/workflows?type=artifact');
    return (r.data.workflows || []).some((w) => w.skill === 'blog-author');
  }, { label: 'blog-author in catalog', timeout: 20000 });

  const page = await newPage(base);
  const { workId } = await startExplore(page);
  await waitForText(page, 'The strongest angle');
  await send(page, 'Keep the log line. Who is this for, and what stays out?');
  await waitForText(page, 'The brief is coherent now');
  await page.waitForSelector('.wdraft button.primary');
  await waitDraftReady(base, workId);

  const options = await page.evaluate(() => [...document.querySelectorAll('.wdraft select option')].map((o) => ({ value: o.value, label: o.textContent })));
  await page.select('.wdraft select', 'blog-author');
  await shot(page, '12-blog-author-in-picker');

  await clickCreateDraft(page);
  await waitFor(() => page.evaluate(() => Boolean(document.querySelector('.wdraft-done'))), { label: 'blog-author draft', timeout: 60000 });
  await shot(page, '13-blog-author-work-closed');
  const state = await api(base, `/work/${workId}`);
  results.private = {
    options,
    draft: state.data.work.draft,
    published: false,
    workState: state.data.work.state,
  };
  // Redaction proof: no skill body, no private identifiers, no source paths.
  const prompts = readFileSync(transcript, 'utf8');
  results.private.redaction = {
    skill_blocks: (prompts.match(/\[private authoring skill instructions redacted/g) || []).length,
    private_paths: (prompts.match(/\/home\/matthew|\.openclaw|notesfromtheloop/gi) || []).length,
  };
  writeFileSync(join(EVIDENCE, 'private-blog-author.json'), JSON.stringify(results.private, null, 2));
  await page.close();
}

const scenarios = {
  main, 'unavailable-skill': unavailableSkill, 'generation-failure': generationFailure,
  'duplicate-click': duplicateClick, 'private-blog-author': privateBlogAuthor,
};

try {
  for (const [name, fn] of Object.entries(scenarios)) {
    if (ONLY && !ONLY.split(',').includes(name)) continue;
    log('scenario', name);
    await fn();
    log('scenario done', name);
  }
} finally {
  await browser.close();
  stopAll();
}
writeFileSync(join(EVIDENCE, 'results.json'), JSON.stringify(results, null, 2));
log('evidence at', EVIDENCE);
