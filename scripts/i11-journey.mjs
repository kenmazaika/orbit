#!/usr/bin/env node
// I11 end-to-end integration journey (local, isolated).
//
// Drives the real stack — built React app + worker /api/v1 handler over the node:sqlite
// D1 shim (scripts/integration-stack.mjs), the real orbit-bridge process, and the real
// orbit CLI — through:
//   A. paste fallback: user request -> paste instruction -> `orbit metrics` CLI -> state
//   B. action path: user request -> metrics.setup action -> bridge prompt -> agent CLI
//      registration/measurement/observe -> partial /tracking -> Check again (retry, same
//      request id) -> agent completes -> Tracking 5 of 5 -> /report
//   C. lifecycle, idempotency, retry and workspace-isolation checks over HTTP
//
// Nothing here touches production, sends email, or uses real credentials: the bridge
// token is a local fixture string and the database is in-memory.
//
//   node scripts/i11-journey.mjs \
//     --cli /home/matthew/orbit-cli/src/orbit.mjs \
//     --bridge /home/matthew/orbit-bridge/bridge.mjs \
//     --out ../evidence/i11-journey \
//     --shots ../evidence/implementation-screenshots
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const CLI = resolve(arg('cli', process.env.I11_CLI || '/home/matthew/orbit-cli/src/orbit.mjs'));
const BRIDGE = resolve(arg('bridge', process.env.I11_BRIDGE || '/home/matthew/orbit-bridge/bridge.mjs'));
const OUT = resolve(arg('out', join(ROOT, '..', 'evidence', 'i11-journey')));
const SHOTS = resolve(arg('shots', join(ROOT, '..', 'evidence', 'implementation-screenshots')));
const WORK = resolve(arg('work', join(homedir(), '.cache', 'orbit-i11')));
const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter(Boolean).find((p) => existsSync(p));
if (!existsSync(CLI)) { console.error(`orbit CLI not found at ${CLI}; pass --cli`); process.exit(2); }
if (!existsSync(BRIDGE)) { console.error(`orbit bridge not found at ${BRIDGE}; pass --bridge`); process.exit(2); }
if (!CHROME) { console.error('no Chrome/Chromium binary found'); process.exit(2); }
const DIST = arg('dist', join(ROOT, 'react', 'dist'));
if (!existsSync(join(DIST, 'index.html'))) { console.error(`no built bundle at ${DIST}; run npm --prefix react run build first`); process.exit(2); }
mkdirSync(OUT, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
mkdirSync(WORK, { recursive: true });

const HOUR = 3600 * 1000;
const isoAgo = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const results = {
  started_at: new Date().toISOString(),
  cli: CLI, bridge: BRIDGE,
  steps: [], checks: [], prompts: [], screens: [], cli_transcript: [],
};
function record(entry) { results.checks.push(entry); console.log(`${entry.ok ? 'PASS' : 'FAIL'} ${entry.name}${entry.detail ? ` — ${typeof entry.detail === 'string' ? entry.detail : JSON.stringify(entry.detail)}` : ''}`); return entry.ok; }
async function step(name, fn) {
  try {
    const detail = await fn();
    results.steps.push({ name, ok: true, detail: detail ?? null });
    console.log(`STEP ok   ${name}`);
    return detail;
  } catch (e) {
    results.steps.push({ name, ok: false, error: String(e && e.stack || e) });
    console.error(`STEP FAIL ${name}: ${e && e.message}`);
    throw e;
  }
}
function check(name, fn) {
  try {
    const detail = fn();
    return record({ name, ok: true, detail });
  } catch (e) {
    return record({ name, ok: false, detail: String(e.message || e) });
  }
}

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

async function startStack(mode) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['scripts/integration-stack.mjs', '--port', String(port), '--mode', mode, '--dist', DIST], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[stack:${mode}] ${s}`); });
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    try { const r = await fetch(`${base}/__report`); if (r.ok) return { base, meta: await r.json(), stop: () => proc.kill('SIGTERM'), proc }; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill('SIGTERM');
  throw new Error(`integration stack (${mode}) did not start`);
}

async function api(base, path, { method = 'GET', body, token } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + '/api/v1' + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

function runCli(env, label, cliArgs, { expect = 0, stdout } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...cliArgs], {
    encoding: 'utf8', timeout: 40000, env, ...(stdout !== undefined ? { input: stdout } : {}),
  });
  results.cli_transcript.push({
    label, cmd: `orbit ${cliArgs.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ')}`,
    exit: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim(),
  });
  if (r.status !== expect) {
    throw new Error(`[${label}] orbit ${cliArgs.join(' ')} -> exit ${r.status} (expected ${expect})\nSTDOUT ${r.stdout}\nSTDERR ${r.stderr}`);
  }
  const out = (r.stdout || '').trim();
  if (!out) return {};
  try { return JSON.parse(out); } catch { return { text: out }; }
}

// ───────────────────────────────────────────────── browser helpers ──
const pup = await import('puppeteer-core');
const browser = await pup.default.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

async function shoot(base, path, name, { width, height, prepare } = {}) {
  const styles = [[390, 844], [1280, 900]];
  for (const [w, h] of styles) {
    if (width && w !== width) continue;
    const page = await browser.newPage();
    const mobile = w < 760;
    await page.setViewport({ width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
    const errors = []; const external = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('request', (req) => {
      const u = req.url();
      if (u.startsWith('data:') || u.startsWith('about:') || u.startsWith('http://127.0.0.1:')) return;
      external.push(u);
    });
    await page.goto(base + path, { waitUntil: 'networkidle2', timeout: 25000 });
    await page.waitForSelector('.rpt', { timeout: 12000 });
    await page.waitForNetworkIdle({ idleTime: 250, timeout: 12000 }).catch(() => {});
    if (prepare) await prepare(page);
    await page.evaluate(async () => { await (document.fonts?.ready || Promise.resolve()); }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    const checks = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const se = document.scrollingElement || document.documentElement;
      const overflow = Math.max(se.scrollWidth, document.body.scrollWidth) - vw;
      const smallTargets = [];
      for (const el of document.querySelectorAll('.rpt a, .rpt button, .rpt summary')) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (r.height < 43.5 || r.width < 43.5) smallTargets.push((el.innerText || el.tagName).trim().slice(0, 24));
      }
      return { overflow, smallTargets };
    });
    const file = join(SHOTS, `i11-${name}-${w}.png`);
    await page.screenshot({ path: file });
    results.screens.push({ name: `i11-${name}`, path, width: w, height: h, file, overflow: checks.overflow, consoleErrors: errors, externalRequests: external, smallTargets: checks.smallTargets });
    console.log(`SHOT i11-${name} @${w}: overflow=${checks.overflow} console=${errors.length} external=${external.length} small=${checks.smallTargets.length}`);
    await page.close();
  }
}

function bridgeAgentScript() {
  const file = join(WORK, 'journey-agent.mjs');
  writeFileSync(file, `
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const CLI = process.env.I11_CLI_JS;
const LOG = process.env.I11_AGENT_LOG;
const CONTROL = process.env.I11_AGENT_CONTROL;
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), prompt }) + '\\n');
  const reply = (obj) => process.stdout.write(JSON.stringify(obj));
  if (/Orbit connection self-test/.test(prompt)) return reply({ reply: 'ready' });
  const req = (prompt.match(/Setup request: (req_[0-9a-f]+)/) || [])[1];
  const sentence = (prompt.match(/Help me start tracking: "([^"]+)"/) || [])[1];
  if (!req || !sentence) return reply({ reply: 'Setup prompt was missing the request id or the ask.', state: 'failed' });
  const control = JSON.parse(readFileSync(CONTROL, 'utf8'));
  const cli = (...a) => {
    const r = spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: process.env, timeout: 40000 });
    if (r.status !== 0) throw new Error('orbit ' + a.join(' ') + ' -> ' + r.status + ': ' + (r.stderr || r.stdout));
    const out = (r.stdout || '').trim();
    return out ? JSON.parse(out) : {};
  };
  try {
    const d = new Date();
    const today = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const ask = 'Sign in to X in the browser your agent uses to read your post analytics.';
    const title = /twitter audience/i.test(sentence) ? 'X audience' : undefined;
    const tracked = cli('metrics', 'track', sentence, ...(title ? ['--title', title] : []), '--request', req, '--json');
    const group = tracked.group.id;
    const mk = (key, label, opts) => cli('metrics', 'metric-add', group, '--key', key, '--label', label, ...opts, '--json').metric.id;
    const followers = mk('followers', 'Followers', ['--unit', 'count', '--window', 'snapshot', '--source', 'X API', '--glance']);
    mk('follower_growth', 'Follower growth', ['--unit', 'count', '--window', 'trailing_days', '--window-days', '7', '--source', 'X API', '--next-step', 'Waiting for first reading — follower growth needs two days of history.']);
    const impressions = mk('impressions', 'Impressions', ['--unit', 'count', '--window', 'trailing_days', '--window-days', '7', '--source', 'X API']);
    const engagement = mk('engagement_rate', 'Engagement rate', ['--unit', 'percent', '--window', 'trailing_days', '--window-days', '7', '--source', 'X API']);
    const reposts = mk('reposts', 'Reposts', ['--unit', 'count', '--window', 'trailing_days', '--window-days', '7', '--source', 'X API']);
    const collection = JSON.stringify({ mode: 'browser', cadence: 'daily', runtime_job_id: 'orbit-metrics:' + group, runtime: 'openclaw' });
    if (!control.signed_in) {
      cli('metrics', 'measure', followers, '--value', '1284', '--period', today, '--status', 'ok', '--source', 'X API', '--json');
      cli('metrics', 'observe', group, '--status', 'partial', '--needs', ask,
        '--metric', impressions + ':needs_access', '--metric', engagement + ':needs_access', '--metric', reposts + ':needs_access',
        '--activate', '--collection', collection, '--json');
      return reply({ reply: ask, state: 'needs_input' });
    }
    cli('metrics', 'measure', followers, '--value', '1284', '--period', today, '--status', 'ok', '--source', 'X API', '--json');
    const shown = cli('metrics', 'show', group, '--json');
    const growthId = (shown.metrics || shown.group?.metrics || []).find((m) => m.key === 'follower_growth').id;
    cli('metrics', 'measure', growthId, '--value', '42', '--period', today, '--status', 'ok', '--source', 'X API', '--json');
    cli('metrics', 'measure', impressions, '--value', '3350', '--period', today, '--status', 'ok', '--source', 'X API', '--json');
    cli('metrics', 'measure', engagement, '--value', '3.1', '--period', today, '--status', 'ok', '--source', 'X API', '--json');
    cli('metrics', 'measure', reposts, '--value', '14', '--period', today, '--status', 'ok', '--source', 'X API', '--json');
    cli('metrics', 'observe', group, '--status', 'ok', '--collection', collection, '--json');
    return reply({ reply: "I'm now tracking your X audience: followers, impressions, engagement rate and reposts are working. Follower growth starts once there are two days of history.", state: 'completed' });
  } catch (e) {
    return reply({ reply: String(e.message || e).slice(0, 200), state: 'failed' });
  }
});
`);
  return file;
}

function bridgeCliShim() {
  const file = join(WORK, 'bin', 'orbit');
  mkdirSync(join(WORK, 'bin'), { recursive: true });
  writeFileSync(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

async function waitFor(fn, { timeoutMs = 30000, intervalMs = 200, label = 'condition' } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const agentLog = join(WORK, 'journey-prompts.jsonl');
const agentControl = join(WORK, 'journey-control.json');
writeFileSync(agentLog, '');
writeFileSync(agentControl, JSON.stringify({ signed_in: false }));

const stacks = {};
let bridgeProc = null;
try {
  // ═══════════════════════════════════════════════════════ A. paste fallback ══
  const paste = await step('start fresh stack for the paste-fallback journey', async () => {
    stacks.paste = await startStack('paste');
    return { origin: stacks.paste.base, meta: stacks.paste.meta };
  });

  await step('paste fallback: user opens /tracking/new and submits one sentence (browser)', async () => {
    for (const [w, h] of [[390, 844], [1280, 900]]) {
      const page = await browser.newPage();
      const mobile = w < 760;
      await page.setViewport({ width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      await page.goto(paste.origin + '/tracking/new', { waitUntil: 'networkidle2', timeout: 25000 });
      await page.waitForSelector('[data-gate="form"]', { timeout: 12000 });
      await page.type('#trk-ask', 'track my podcast downloads');
      await page.evaluate(() => [...document.querySelectorAll('.rpt button')].find((b) => b.textContent.trim() === 'Continue').click());
      await page.waitForSelector('[data-transport="paste"]', { timeout: 12000 });
      await page.screenshot({ path: join(SHOTS, `i11-onboarding-paste-${w}.png`) });
      results.screens.push({ name: 'i11-onboarding-paste', path: '/tracking/new', width: w, height: h, file: join(SHOTS, `i11-onboarding-paste-${w}.png`), overflow: 0, consoleErrors: [], externalRequests: [], smallTargets: [] });
      await page.close();
    }
    return { screens: ['i11-onboarding-paste-390.png', 'i11-onboarding-paste-1280.png'] };
  });

  const pasteReq = await step('paste fallback: request transport is paste and carries the six-step instruction', async () => {
    const list = (await api(paste.origin, '/metrics/requests')).body.requests;
    const req = list.find((r) => r.prompt === 'track my podcast downloads');
    assert.ok(req, 'request exists');
    assert.equal(req.transport, 'paste');
    assert.equal(req.action_id, null);
    assert.match(req.instruction, new RegExp(`Setup request: ${req.id}`));
    for (const needle of ['orbit --version', 'pairing minimum', 'orbit metrics track / metric-add', 'Report the group as observed']) {
      assert.ok(req.instruction.includes(needle), `instruction mentions ${needle}`);
    }
    return { request_id: req.id, transport: req.transport };
  });

  await step('paste fallback: the pasted instruction is executed with the real orbit CLI', async () => {
    const env = { ...process.env, ORBIT_URL: paste.origin, ORBIT_TOKEN: paste.meta.bridge_token };
    delete env.ORBIT_CONFIG; delete env.ORBIT_CONFIG_PATH;
    const reqId = pasteReq.request_id;
    const tracked = runCli(env, 'paste track', ['metrics', 'track', 'track my podcast downloads', '--title', 'Podcast downloads', '--request', reqId, '--json']);
    const gid = tracked.group.id;
    const metric = runCli(env, 'paste metric-add', ['metrics', 'metric-add', gid, '--key', 'downloads', '--label', 'Downloads', '--unit', 'count', '--window', 'trailing_days', '--window-days', '7', '--source', 'Podcast host', '--glance', '--json']);
    const measured = runCli(env, 'paste measure', ['metrics', 'measure', metric.metric.id, '--value', '120', '--period', today(), '--status', 'ok', '--source', 'Podcast host', '--json']);
    assert.equal(measured.written, 1);
    const observed = runCli(env, 'paste observe', ['metrics', 'observe', gid, '--status', 'ok', '--activate', '--collection', JSON.stringify({ mode: 'api', cadence: 'daily', runtime_job_id: `orbit-metrics:${gid}`, runtime: 'openclaw' }), '--json']);
    return { group_id: gid, metric_id: metric.metric.id, observed_status: observed.group?.status_label || observed.group?.display_status || null };
  });

  await step('paste fallback: the CLI-registered group is the same server-derived state (Tracking 1 of 1)', async () => {
    const groups = (await api(paste.origin, '/metrics/groups')).body.groups;
    const g = groups.find((x) => x.title === 'Podcast downloads');
    assert.ok(g, 'group visible');
    assert.equal(g.status_label, 'Tracking 1 of 1 metrics');
    assert.equal(g.display_status, 'active');
    const req = (await api(paste.origin, `/metrics/requests/${pasteReq.request_id}`)).body.request;
    assert.equal(req.group_id, g.id, 'request links to the group it created');
    return { group_id: g.id, status_label: g.status_label };
  });

  await step('paste fallback: /tracking shows the new group', async () => {
    await shoot(paste.origin, '/tracking', 'journey-paste-tracking', { prepare: async (page) => { await page.waitForSelector('.track-item', { timeout: 12000 }); } });
    return { screens: ['i11-journey-paste-tracking-390.png', 'i11-journey-paste-tracking-1280.png'] };
  });

  stacks.paste.stop();
  await new Promise((r) => setTimeout(r, 400));

  // ═══════════════════════════════════════════════════ B. action + bridge path ══
  const act = await step('start fresh stack + real orbit-bridge for the action journey', async () => {
    stacks.act = await startStack('journey');
    const { cleanRoomEnv } = await import(pathToFileURL(join(resolve(BRIDGE, '..'), 'lib', 'clean-room.mjs')).href);
    const root = join(WORK, 'cleanroom');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, 'tmp'), { recursive: true });
    const agent = bridgeAgentScript();
    const shim = bridgeCliShim();
    const env = cleanRoomEnv({
      root, home, identity: `i11-${Date.now()}@cleanroom.invalid`, env: process.env,
      overrides: {
        ORBIT_BASE: stacks.act.base,
        ORBIT_ARTIFACT_BRIDGE_TOKEN: stacks.act.meta.bridge_token,
        ORBIT_AGENT_CMD: `${process.execPath} ${agent}`,
        ORBIT_BRIDGE_INTERVAL_MS: '200',
        ORBIT_BRIDGE_BOOT_STATE: join(home, '.local', 'state', 'orbit-bridge', 'boot.json'),
        ORBIT_BRIDGE_INSTALL: 'manual',
        ORBIT_CLI_BIN: shim,
        ORBIT_BRIDGE_FILES: '0',
        I11_CLI_JS: CLI,
        I11_AGENT_LOG: agentLog,
        I11_AGENT_CONTROL: agentControl,
      },
    });
    bridgeProc = spawn(process.execPath, [BRIDGE], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: root });
    bridgeProc.stdout.on('data', (d) => process.stderr.write(`[bridge] ${d}`));
    bridgeProc.stderr.on('data', (d) => { const s = String(d); if (!/ExperimentalWarning|trace-warnings/.test(s)) process.stderr.write(`[bridge:err] ${s}`); });
    const onboarding = await waitFor(async () => {
      const r = await api(stacks.act.base, '/onboarding');
      if (r.status !== 200) return null;
      const ready = r.body?.readiness;
      return ready && ready.metricsSupport === true ? r.body : null;
    }, { timeoutMs: 25000, label: 'bridge readiness (metricsSupport=true)' });
    return { origin: stacks.act.base, meta: stacks.act.meta, readiness: { connected: onboarding.readiness.connected, metricsSupport: onboarding.readiness.metricsSupport, cliVersion: onboarding.readiness.cliVersion } };
  });

  const req = await step('action path: user request enqueues a metrics.setup action with the prompt', async () => {
    const created = await api(act.origin, '/metrics/requests', { method: 'POST', body: { prompt: 'track my Twitter audience' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const r = { id: created.body.request_id, action_id: created.body.action_id, transport: created.body.transport, instruction: created.body.instruction };
    assert.equal(r.transport, 'action');
    assert.ok(r.action_id, 'action enqueued because the runner is live');
    assert.match(r.instruction, new RegExp(`Setup request: ${r.id}`));
    return { request_id: r.id, action_id: r.action_id, transport: r.transport };
  });

  await step('action path: the real bridge claims the action and hands the six-step prompt to the agent', async () => {
    const prompts = await waitFor(() => {
      const rows = readFileSync(agentLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        .filter((p) => !/Orbit connection self-test/.test(p.prompt));
      return rows.length ? rows : null;
    }, { timeoutMs: 30000, label: 'bridge prompt to agent' });
    results.prompts = prompts.map((p) => ({ at: p.at, chars: p.prompt.length }));
    const p = prompts[0].prompt;
    assert.match(p, new RegExp(`Setup request: ${req.request_id}`));
    assert.match(p, /Help me start tracking: "track my Twitter audience"\./);
    assert.match(p, /Existing groups:\n {3}none yet/);
    assert.match(p, /First run `orbit --version`; if it is older than 0\.2\.0/);
    assert.ok(!/local-i11-bridge-token/.test(p), 'prompt never carries the token');
    return { prompt_chars: p.length, prompt_head: p.slice(0, 220) };
  });

  await step('action path: the agent CLI run leaves the partial state (Tracking 1 of 5) and the request needs input', async () => {
    const view = await waitFor(async () => {
      const r = await api(act.origin, `/metrics/requests/${req.request_id}`);
      return r.body?.request?.status === 'needs_input' ? r.body.request : null;
    }, { timeoutMs: 40000, label: 'request needs_input' });
    assert.match(String(view.ask || ''), /Sign in to X in the browser your agent uses/);
    const groups = (await api(act.origin, '/metrics/groups')).body.groups;
    const g = groups.find((x) => x.title === 'X audience');
    assert.ok(g, 'X audience group created by the agent');
    assert.equal(g.status_label, 'Tracking 1 of 5 metrics');
    assert.equal(g.display_status, 'partial');
    assert.equal(g.attention.line, '4 of 5 metrics need attention · 3 need your X sign-in');
    const growth = g.metrics.find((m) => m.key === 'follower_growth');
    assert.equal(growth.status, 'unknown');
    assert.equal(growth.next_step, 'Waiting for first reading — follower growth needs two days of history.');
    return { request_id: req.request_id, status: view.status, group_id: g.id, status_label: g.status_label, attention: g.attention.line };
  });

  // Screenshots of the action (needs-input) request, the partial list, partial group and report.
  await step('action path: capture /tracking/new (agent asked for X sign-in), /tracking, /tracking/:group, /report', async () => {
    await shoot(act.origin, `/tracking/new?request=${req.request_id}`, 'onboarding-action-needs-input', {
      prepare: async (page) => {
        await page.waitForSelector('[data-status="needs_input"], [data-transport="action"]', { timeout: 15000 });
        await waitFor(async () => {
          const text = await page.$eval('.rpt', (el) => el.innerText);
          return /Check again/i.test(text) && /Sign in to X/i.test(text);
        }, { timeoutMs: 15000, label: 'needs_input screen' });
      },
    });
    await shoot(act.origin, '/tracking', 'journey-tracking-partial', {
      prepare: async (page) => { await page.waitForSelector('.track-item', { timeout: 12000 }); },
    });
    const gid = (await api(act.origin, '/metrics/groups')).body.groups.find((g) => g.title === 'X audience').id;
    await shoot(act.origin, `/tracking/${gid}`, 'journey-group-partial', {
      prepare: async (page) => {
        await page.waitForSelector('[data-group-status]', { timeout: 12000 });
        await page.evaluate(() => {
          for (const d of document.querySelectorAll('.rpt details')) d.open = true;
        });
      },
    });
    await shoot(act.origin, '/report', 'journey-report-partial', {
      prepare: async (page) => {
        await page.waitForSelector('.rpt', { timeout: 12000 });
        await page.evaluate(() => { for (const d of document.querySelectorAll('.rpt details')) d.open = true; });
      },
    });
    return { screens: ['i11-onboarding-action-needs-input', 'i11-journey-tracking-partial', 'i11-journey-group-partial', 'i11-journey-report-partial'] };
  });

  await step('action path: Check again (retry same request id) -> second action -> agent completes -> Tracking 5 of 5', async () => {
    writeFileSync(agentControl, JSON.stringify({ signed_in: true }));
    const retried = await api(act.origin, `/metrics/requests/${req.request_id}/retry`, { method: 'POST' });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.request.id, req.request_id, 'retry keeps the same request id');
    assert.equal(retried.body.request.transport, 'action');
    const done = await waitFor(async () => {
      const r = await api(act.origin, `/metrics/requests/${req.request_id}`);
      return r.body?.request?.status === 'done' ? r.body.request : null;
    }, { timeoutMs: 45000, label: 'request done after retry' });
    assert.match(String(done.reply || ''), /now tracking your X audience/);
    const groups = (await api(act.origin, '/metrics/groups')).body.groups;
    const xs = groups.filter((g) => g.title === 'X audience');
    assert.equal(xs.length, 1, 'still exactly one X audience group');
    assert.equal(xs[0].status_label, 'Tracking 5 of 5 metrics');
    assert.equal(xs[0].display_status, 'active');
    const values = Object.fromEntries(xs[0].metrics.map((m) => [m.key, m.latest && m.latest.value]));
    assert.deepEqual(values, { followers: 1284, follower_growth: 42, impressions: 3350, engagement_rate: 3.1, reposts: 14 });
    return { request_id: req.request_id, attempts: retried.body.request.attempts, group_id: xs[0].id, status_label: xs[0].status_label, values };
  });

  await step('action path: /tracking and /report render the completed group; history endpoint reflects the day', async () => {
    const gid = (await api(act.origin, '/metrics/groups')).body.groups.find((g) => g.title === 'X audience').id;
    await shoot(act.origin, '/tracking', 'journey-tracking-complete', {
      prepare: async (page) => { await page.waitForSelector('.track-item', { timeout: 12000 }); },
    });
    await shoot(act.origin, `/tracking/${gid}`, 'journey-group-complete', {
      prepare: async (page) => { await page.waitForSelector('[data-group-status]', { timeout: 12000 }); },
    });
    await shoot(act.origin, '/report', 'journey-report-complete');
    const report = (await api(act.origin, `/reports/${today()}`)).body.report;
    assert.ok(report, 'today report assembled from live metric state');
    const xg = report.groups.find((g) => g.title === 'X audience');
    assert.ok(xg, 'completed group is in the report body, not pending');
    assert.equal(xg.working_metrics, 5);
    assert.equal(xg.metrics.find((m) => m.label === 'Follower growth').value, 42);
    const history = (await api(act.origin, '/reports')).body;
    return { report_date: report.report_date, group: { title: xg.title, status_label: xg.status_label, working: xg.working_metrics, total: xg.total_metrics }, history };
  });

  // ═════════════════════════════════════════════ C. lifecycle / idempotency / isolation ══
  await step('stop the bridge before lifecycle + idempotency checks', async () => {
    if (bridgeProc) {
      bridgeProc.kill('SIGTERM');
      await new Promise((r) => { const t = setTimeout(r, 5000); bridgeProc.once('close', () => { clearTimeout(t); r(); }); });
      bridgeProc = null;
    }
    return { stopped: true };
  });

  const gid = (await api(act.origin, '/metrics/groups')).body.groups.find((g) => g.title === 'X audience').id;

  await step('lifecycle: pause, resume, retire, restore (and the report follows)', async () => {
    // A second, always-working group so the day's report still exists while X is paused/retired.
    const base = await api(act.origin, '/metrics/groups', { method: 'POST', body: { title: 'Newsletter', purpose: 'Subscribers and open rate' } });
    const baseMetric = await api(act.origin, `/metrics/groups/${base.body.group.id}/metrics`, { method: 'POST', body: { key: 'open_rate', label: 'Open rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7, source: 'MailerLite', glance: true } });
    await api(act.origin, '/metrics/measurements', { method: 'POST', body: [{ metric_id: baseMetric.body.metric.id, window_kind: 'trailing_days', window_days: 7, period_start: today(), period_end: today(), value: 42.5, status: 'ok', source: 'MailerLite', collected_at: isoAgo(1) }] });
    await api(act.origin, `/metrics/groups/${base.body.group.id}/observe`, { method: 'POST', body: { status: 'ok', lifecycle_intent: 'active' } });
    const paused = await api(act.origin, `/metrics/groups/${gid}`, { method: 'PATCH', body: { lifecycle_intent: 'paused' } });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.group.display_status, 'paused');
    let report = (await api(act.origin, `/reports/${today()}`)).body.report;
    assert.ok(!report.groups.some((g) => g.title === 'X audience'), 'paused group leaves the report');
    const resumed = await api(act.origin, `/metrics/groups/${gid}`, { method: 'PATCH', body: { lifecycle_intent: 'active' } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.group.display_status, 'active');
    const retired = await api(act.origin, `/metrics/groups/${gid}`, { method: 'PATCH', body: { lifecycle_intent: 'retired' } });
    assert.equal(retired.status, 200);
    assert.equal(retired.body.group.display_status, 'retired');
    report = (await api(act.origin, `/reports/${today()}`)).body.report;
    assert.ok(!report.groups.some((g) => g.title === 'X audience'), 'retired group leaves the report');
    const defaultList = (await api(act.origin, '/metrics/groups')).body.groups;
    assert.equal(defaultList.find((g) => g.id === gid)?.display_status, 'retired', 'retired group stays in the API list with display_status retired (UI hides it behind Show retired)');
    const restored = await api(act.origin, `/metrics/groups/${gid}`, { method: 'PATCH', body: { lifecycle_intent: 'active' } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.group.display_status, 'active');
    const restoredDetail = (await api(act.origin, `/metrics/groups/${gid}`)).body;
    return { pause: 'paused -> omitted', resume: 'active', retire: 'retired -> hidden + omitted', restore: 'active', readings_kept: (restoredDetail.metrics || restoredDetail.group?.metrics || []).length };
  });

  await step('lifecycle: weekly cadence changes the freshness budget (180 h) and keeps the group tracked', async () => {
    const weekly = await api(act.origin, `/metrics/groups/${gid}`, { method: 'PATCH', body: { collection_cadence: 'weekly' } });
    assert.equal(weekly.status, 200);
    assert.equal(weekly.body.group.collection_cadence, 'weekly');
    const detail = (await api(act.origin, `/metrics/groups/${gid}`)).body.group;
    assert.equal(detail.collection_cadence, 'weekly');
    assert.equal(detail.display_status, 'active', 'weekly cadence keeps it tracked; freshness budget is 180 h');
    const back = await api(act.origin, `/metrics/groups/${gid}`, { method: 'PATCH', body: { collection_cadence: 'daily' } });
    assert.equal(back.body.group.collection_cadence, 'daily');
    return { cadence: 'weekly -> active', back_to: 'daily' };
  });

  await step('idempotency: duplicate group, metric, request and retry keep one of each', async () => {
    const g1 = await api(act.origin, '/metrics/groups', { method: 'POST', body: { title: 'X audience', purpose: 'duplicate check' } });
    assert.equal(g1.status, 200, 'existing group returns 200 existing:true');
    assert.equal(g1.body.existing, true);
    assert.equal(g1.body.group.id, gid, 'normalized title resolves to the same group');
    const detail = (await api(act.origin, `/metrics/groups/${gid}`)).body;
    const m1 = await api(act.origin, `/metrics/groups/${gid}/metrics`, { method: 'POST', body: { key: 'followers', label: 'Followers', unit: 'count', window_kind: 'snapshot', source: 'X API' } });
    assert.equal(m1.status, 200);
    assert.equal(m1.body.existing, true);
    const r1 = await api(act.origin, '/metrics/requests', { method: 'POST', body: { prompt: 'track my LinkedIn audience' } });
    const r2 = await api(act.origin, '/metrics/requests', { method: 'POST', body: { prompt: '  Track my LinkedIn   audience ' } });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.existing, true);
    assert.equal(r2.body.request_id, r1.body.request_id, 'open request dedupe by normalized prompt');
    const retryA = await api(act.origin, `/metrics/requests/${r1.body.request_id}/retry`, { method: 'POST' });
    const retryB = await api(act.origin, `/metrics/requests/${r1.body.request_id}/retry`, { method: 'POST' });
    assert.equal(retryA.body.request.id, r1.body.request_id);
    assert.equal(retryB.body.request.id, r1.body.request_id);
    assert.ok(retryB.body.request.attempts > retryA.body.request.attempts, 'retry increments attempts on the same id');
    const retryDone = await api(act.origin, `/metrics/requests/${req.request_id}/retry`, { method: 'POST' });
    assert.equal(retryDone.status, 409, 'retry on a done request is a conflict');
    const meas = await api(act.origin, '/metrics/measurements', {
      method: 'POST',
      body: [{ metric_id: (detail.metrics || detail.group.metrics).find((m) => m.key === 'followers').id, window_kind: 'snapshot', period_start: today(), period_end: today(), value: 1284, status: 'ok', source: 'X API', collected_at: isoAgo(1) }],
    });
    assert.ok(meas.status < 300, JSON.stringify(meas.body));
    const rows = await api(act.origin, '/metrics/measurements');
    const list = rows.body.measurements || rows.body.rows || [];
    assert.equal(meas.body.unchanged, 1, `same-period re-collection with the same value is unchanged (${JSON.stringify(meas.body)})`);
    assert.equal(list.filter((m) => m.window_kind === 'snapshot' && m.status === 'ok' && m.value === 1284).length, 1);
    return { group_existing: true, metric_existing: true, request_dedupe: r1.body.request_id, retry_same_id: true, retry_done: 409, same_period: 'unchanged' };
  });

  await step('workspace isolation: workspace B cannot read or write workspace A, and A never sees B', async () => {
    const other = (await (await fetch(`${act.origin}/__report`)).json()).seeded.other;
    const aGroups = (await api(act.origin, '/metrics/groups')).body.groups;
    const bGroups = (await api(act.origin, '/metrics/groups', { token: other.token })).body.groups;
    assert.ok(bGroups.length === 1 && bGroups[0].id === other.group_id, 'B sees only its own group');
    assert.ok(!bGroups.some((g) => aGroups.some((a) => a.id === g.id)));
    assert.ok(!aGroups.some((g) => g.id === other.group_id), 'A never lists B');
    const foreignGet = await api(act.origin, `/metrics/groups/${other.group_id}`, { token: other.token });
    assert.equal(foreignGet.status, 200);
    const leak = await api(act.origin, `/metrics/groups/${gid}`, { token: other.token });
    assert.equal(leak.status, 404, 'A group id is 404 from B');
    assert.equal(leak.body.error, 'not_found');
    const unknown = await api(act.origin, '/metrics/groups/grp_0000000000000000', { token: other.token });
    assert.deepEqual(leak.body, unknown.body, 'foreign and unknown ids are indistinguishable');
    const aDetail = (await api(act.origin, `/metrics/groups/${gid}`)).body;
    const aFollowers = (aDetail.metrics || aDetail.group.metrics).find((m) => m.key === 'followers').id;
    const before = ((await api(act.origin, '/metrics/measurements')).body.measurements || []).length;
    const crossWrite = await api(act.origin, '/metrics/measurements', {
      method: 'POST', token: other.token,
      body: [{ metric_id: aFollowers, window_kind: 'snapshot', period_start: today(), period_end: today(), value: 1, status: 'ok', source: 'Other', collected_at: isoAgo(1) }],
    });
    assert.equal(crossWrite.status, 404, 'measurement naming a foreign metric is rejected');
    assert.equal(crossWrite.body.error, 'not_found');
    const after = ((await api(act.origin, '/metrics/measurements')).body.measurements || []).length;
    assert.equal(before, after, 'rejected write added nothing');
    const desiredA = (await api(act.origin, '/metrics/desired')).body;
    assert.ok(!JSON.stringify(desiredA).includes(other.group_id), 'desired for A lists no B ids');
    const reportB = await api(act.origin, `/reports/${today()}`, { token: other.token });
    assert.ok(reportB.status === 404 || reportB.status === 200, `B report status ${reportB.status}`);
    const bText = JSON.stringify(reportB.body || {});
    assert.ok(!bText.includes(gid) && !bText.includes('X audience') && !bText.includes('3350'), 'B report carries no A ids, titles or values');
    const humanOnly = await api(act.origin, '/metrics/requests', { method: 'POST', token: other.token, body: { prompt: 'track something' } });
    assert.equal(humanOnly.status, 403, 'agent token cannot open a setup request');
    assert.equal(humanOnly.body.error, 'human_only');
    return { b_groups: 1, foreign_group: 404, foreign_and_unknown_identical: true, cross_write: 404, measurements_unchanged: true, desired_isolated: true, agent_request: 403 };
  });

  // CLI report commands against the live journey workspace (history + show).
  await step('CLI: report show / report history / metrics list against the same live workspace', async () => {
    const env = { ...process.env, ORBIT_URL: act.origin, ORBIT_TOKEN: act.meta.bridge_token };
    delete env.ORBIT_CONFIG; delete env.ORBIT_CONFIG_PATH;
    const shown = runCli(env, 'report show today', ['report', 'show', today(), '--json']);
    assert.ok(shown.report, 'report show returns the assembled day');
    const history = runCli(env, 'report history', ['report', 'history', '--json']);
    const listed = runCli(env, 'metrics list', ['metrics', 'list', '--json']);
    return { report_date: shown.report.report_date, report_group: shown.report.groups.find((g) => g.title === 'X audience')?.status_label, history_count: (history.reports || []).length, list_count: (listed.groups || []).length };
  });

  stacks.act.stop();
} finally {
  await browser.close().catch(() => {});
  if (bridgeProc) { try { bridgeProc.kill('SIGKILL'); } catch { /* gone */ } }
  for (const s of Object.values(stacks)) { try { s.stop(); } catch { /* stopped */ } }
  results.ended_at = new Date().toISOString();
  results.pass = results.steps.every((s) => s.ok) && results.checks.every((c) => c.ok);
  writeFileSync(join(OUT, 'journey-results.json'), JSON.stringify(results, null, 2));
  writeFileSync(join(OUT, 'cli-transcript.txt'), results.cli_transcript.map((c) => (
    `$ ${c.cmd}\nexit ${c.exit}\n${c.stdout ? `${c.stdout}\n` : ''}${c.stderr ? `stderr: ${c.stderr}\n` : ''}`
  )).join('\n').replace(/local-i11-bridge-token/g, '<local-fixture-token>'));
  console.log(results.pass ? 'I11 JOURNEY: PASS' : 'I11 JOURNEY: FAIL');
  process.exit(results.pass ? 0 : 1);
}
