// Connection readiness: what the bridge actually verified, in terms the welcome
// surface is allowed to repeat.
//
// This module is the single implementation for both editions. The hosted worker
// delegates here (cloud/connection-readiness.ts is a re-export), and the shared
// core worker answers the same routes for a self-hosted install. Keeping one copy
// is what stops the two editions from drifting apart again.
//
// The welcome page used to say "Your agent is connected." as soon as a runner key
// had authenticated once. That is a liveness fact, not a communication fact: the
// bridge could reach Orbit and still be unable to spawn the configured agent (the
// systemd PATH defect), which is exactly what the bridge's own self-check exists to
// catch. This module stores that self-check when the bridge reports it and turns it
// into a small set of claims that each name the check they came from.
//
// Nothing here stores free-form error text. The UI only needs to know which check
// failed to say what happened and what to do next; keeping raw agent output out of
// the database keeps credentials and provider errors out of the welcome page too.

import { all, first, run, type Db } from './repo.ts';

/** A bridge that has not authenticated in this window may simply have stopped. */
export const LIVE_WINDOW_MS = 5 * 60 * 1000;

export type InstallMode = 'service' | 'manual' | 'unknown';

export type InstallSupervisor = 'systemd-user' | 'systemd-system' | 'systemd' | 'launchd' | 'none';

/**
 * What the installer actually verified on the machine, as opposed to what it hoped.
 * `linger` is logind's decision to keep a per-user manager after logout; a user unit
 * without it is not a boot guarantee. `reboot_verified` is true only after a real boot
 * start has been observed — the installer writes 0, never a promise.
 */
export type InstallDetail = {
  supervisor: InstallSupervisor | null;
  linger: boolean | null;
  reboot_verified: boolean | null;
};

export type ReadinessReport = {
  at: string;
  ok: boolean;
  checks: { orbit_api: boolean; agent_reply: boolean };
  install: InstallMode;
  installDetail: InstallDetail | null;
  workflows: number | null;
  /**
   * M-11 capability handshake: whether the paired agent's CLI has the
   * `orbit metrics` commands. `null` means the bridge never reported it, which
   * is "unknown", never "supported".
   */
  metricsSupport: boolean | null;
  /** The CLI version the bridge reported (`orbit --version`), if it reported one. */
  cliVersion: string | null;
};

export type DurabilityReason =
  | 'manual'
  | 'no_linger'
  | 'not_verified'
  | 'verified'
  | null;

export type RunnerRef = {
  id: string;
  name?: string | null;
  last_used_at?: string | null;
  created_at?: string | null;
  revoked_at?: string | null;
};

export type ConnectionState =
  | 'none'         // no runner key at all
  | 'awaiting'     // a key exists but no bridge has ever used it
  | 'offline'      // used before, not within the live window
  | 'unverified'   // live bridge, but it never reported a round-trip check
  | 'attention'    // the round trip ran and something failed
  | 'partial'      // communication verified, capabilities not published yet
  | 'ready';       // every claim below is backed by a check that ran

export type ConnectionReadiness = {
  state: ConnectionState;
  runner: { id: string; name: string } | null;
  /** When the selected runner last authenticated; the only liveness evidence. */
  lastUsedAt: string | null;
  checkedAt: string | null;
  install: InstallMode | null;
  installDetail: InstallDetail | null;
  /** True only when the bridge is running under a supervisor it can come back from. */
  durable: boolean | null;
  /** Why `durable` has that value. `not_verified` is the honest "service installed, reboot not observed". */
  durability: DurabilityReason;
  workflows: number | null;
  /** M-11: whether the agent's CLI has the metrics commands (null = not reported). */
  metricsSupport: boolean | null;
  /** CLI version the bridge reported, if any. */
  cliVersion: string | null;
  /** Which checks actually ran. A claim is never shown if its check did not run. */
  ran: { connected: boolean; communication: boolean; capabilities: boolean };
  claims: { connected: boolean; communication: boolean; capabilities: boolean };
  /** What the person should do next, when the state is not 'ready'. */
  next: 'wait' | 'start_bridge' | 'check_agent' | 'publish_skills' | null;
};

export const readinessMetaKey = (keyId: string) => `readiness:${keyId}`;

function asBool(v: any): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function asCount(v: any): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < 0) return null;
  return Math.min(Math.floor(v), 1_000_000);
}

const VERSION_RE = /^[0-9A-Za-z.+_-]{1,24}$/;

function asVersion(v: any): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return VERSION_RE.test(s) ? s : null;
}

const SUPERVISORS = new Set<InstallSupervisor>(['systemd-user', 'systemd-system', 'systemd', 'launchd', 'none']);

function asInstallDetail(v: any): InstallDetail | null {
  if (!v || typeof v !== 'object') return null;
  return {
    supervisor: SUPERVISORS.has(v.supervisor) ? v.supervisor : null,
    linger: asBool(v.linger),
    reboot_verified: asBool(v.reboot_verified),
  };
}

/**
 * Accept only the fields the bridge is documented to send, and normalise them.
 * A report with no round-trip outcome is not a report — rejecting it keeps a
 * malformed call from turning into a claim on the welcome page.
 */
export function normalizeReport(body: any, now = Date.now()):
  | { report: ReadinessReport }
  | { error: 'invalid_report' } {
  if (!body || typeof body !== 'object') return { error: 'invalid_report' };
  const checks = body.checks;
  if (!checks || typeof checks !== 'object') return { error: 'invalid_report' };

  const orbit_api = asBool(checks.orbit_api?.ok);
  const agent_reply = asBool(checks.agent_reply?.ok);
  if (orbit_api === null || agent_reply === null) return { error: 'invalid_report' };

  const rawMode = body.install;
  const install: InstallMode = rawMode === 'service' || rawMode === 'manual' ? rawMode : 'unknown';

  // A timestamp from the future (or garbage) would make the page claim evidence it
  // cannot date; replace it with the time the report actually arrived.
  let at = new Date(String(body.at || '')).getTime();
  if (!Number.isFinite(at) || at > now + 5 * 60 * 1000) at = now;

  // M-11: optional capability handshake. A bridge that predates the metrics
  // commands sends neither field, so both stay null ("unknown").
  const rawMetrics = body.metrics_support !== undefined ? body.metrics_support : body.checks?.metrics?.ok;
  const metricsSupport = asBool(rawMetrics);
  const cliVersion = asVersion(body.cli_version !== undefined ? body.cli_version : body.checks?.metrics?.cli_version);

  return {
    report: {
      at: new Date(at).toISOString(),
      ok: orbit_api && agent_reply,
      checks: { orbit_api, agent_reply },
      install,
      installDetail: asInstallDetail(body.install_detail),
      workflows: asCount(body.workflows),
      metricsSupport,
      cliVersion,
    },
  };
}

export async function saveReadiness(
  db: Db, workspaceId: string, keyId: string, body: any, now = Date.now(),
) {
  const parsed = normalizeReport(body, now);
  if ('error' in parsed) return parsed;
  await run(db, 'INSERT OR REPLACE INTO obj_meta (k, v) VALUES (?, ?)',
    readinessMetaKey(keyId), JSON.stringify({ v: 1, ...parsed.report }));
  const { report } = parsed;
  return { ok: true, at: report.at, state: readinessStateFor(report) };
}

/** Read a stored report defensively: a bad row must read as "no evidence". */
export async function readReadiness(db: Db, keyId: string): Promise<ReadinessReport | null> {
  const row = await first<any>(db, 'SELECT v FROM obj_meta WHERE k = ?', readinessMetaKey(keyId));
  if (!row?.v) return null;
  let data: any;
  try { data = JSON.parse(row.v); } catch { return null; }
  if (!data || typeof data !== 'object' || data.v !== 1) return null;
  const orbit_api = asBool(data.checks?.orbit_api);
  const agent_reply = asBool(data.checks?.agent_reply);
  if (orbit_api === null || agent_reply === null) return null;
  return {
    at: String(data.at || ''),
    ok: orbit_api && agent_reply,
    checks: { orbit_api, agent_reply },
    install: data.install === 'service' || data.install === 'manual' ? data.install : 'unknown',
    installDetail: asInstallDetail(data.installDetail ?? data.install_detail),
    workflows: asCount(data.workflows),
    metricsSupport: asBool(data.metricsSupport ?? data.metrics_support),
    cliVersion: asVersion(data.cliVersion ?? data.cli_version),
  };
}

function readinessStateFor(report: ReadinessReport): ConnectionState {
  if (!report.checks.orbit_api || !report.checks.agent_reply) return 'attention';
  if (report.workflows !== null && report.workflows === 0) return 'partial';
  return 'ready';
}

const timeOf = (iso?: string | null) => {
  const t = iso ? new Date(iso).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
};

/**
 * What the installation evidence supports. A service unit is not automatically durable:
 * a per-user unit needs lingering to survive logout, and no machine is called
 * reboot-verified until a boot start has actually been observed. A one-time "service"
 * claim from an older bridge (no detail) is therefore not upgraded to `true`.
 */
function durabilityFor(report: ReadinessReport): { durable: boolean | null; durability: DurabilityReason } {
  if (report.install === 'manual') return { durable: false, durability: 'manual' };
  if (report.install !== 'service') return { durable: null, durability: null };
  const detail = report.installDetail;
  if (detail?.reboot_verified === true) return { durable: true, durability: 'verified' };
  if (detail?.linger === false) return { durable: false, durability: 'no_linger' };
  return { durable: null, durability: 'not_verified' };
}

function pickRunner(runners: RunnerRef[]) {
  return [...runners].sort((a, b) => {
    const used = timeOf(b.last_used_at) - timeOf(a.last_used_at);
    if (used) return used;
    return timeOf(b.created_at) - timeOf(a.created_at);
  })[0] || null;
}

/**
 * Compose the single answer the welcome surface needs. `reports` is keyed by
 * runner key id; a missing entry is meaningful (the bridge checked in but has not
 * reported a round trip), not an error.
 */
export function connectionReadiness(
  { runners, reports, now = Date.now() }: {
    runners: RunnerRef[];
    reports: Record<string, ReadinessReport | null | undefined>;
    now?: number;
  },
): ConnectionReadiness {
  const empty: ConnectionReadiness = {
    state: 'none', runner: null, lastUsedAt: null, checkedAt: null, install: null,
    installDetail: null, durable: null, durability: null,
    workflows: null,
    metricsSupport: null,
    cliVersion: null,
    ran: { connected: false, communication: false, capabilities: false },
    claims: { connected: false, communication: false, capabilities: false },
    next: null,
  };

  const active = runners.filter((r) => !r.revoked_at);
  const runner = pickRunner(active);
  if (!runner) return empty;

  const base = {
    ...empty,
    runner: { id: runner.id, name: String(runner.name || 'Your agent') },
    lastUsedAt: runner.last_used_at || null,
  };
  const last = timeOf(runner.last_used_at);
  if (!last) return { ...base, state: 'awaiting', next: 'wait' };

  if (now - last > LIVE_WINDOW_MS) {
    return { ...base, state: 'offline', next: 'start_bridge' };
  }

  const report = reports[runner.id] || null;
  if (!report) {
    // The bridge authenticated, which is real evidence that it reached Orbit.
    // It is not evidence that the agent answered, and this bridge never said so.
    return {
      ...base,
      state: 'unverified',
      ran: { connected: true, communication: false, capabilities: false },
      claims: { connected: true, communication: false, capabilities: false },
      next: null,
    };
  }

  const apiOk = report.checks.orbit_api;
  const replyOk = report.checks.agent_reply;
  const hasCount = report.workflows !== null;
  const workflows = report.workflows;

  const state: ConnectionState = !apiOk || !replyOk
    ? 'attention'
    : hasCount && workflows === 0 ? 'partial' : 'ready';
  const { durable, durability } = durabilityFor(report);

  return {
    ...base,
    state,
    checkedAt: report.at || null,
    install: report.install,
    installDetail: report.installDetail,
    durable,
    durability,
    workflows,
    metricsSupport: report.metricsSupport ?? null,
    cliVersion: report.cliVersion ?? null,
    ran: { connected: apiOk, communication: true, capabilities: hasCount },
    claims: {
      connected: apiOk,
      communication: replyOk,
      capabilities: hasCount ? (workflows as number) > 0 : false,
    },
    next: state === 'attention'
      ? (!apiOk ? 'start_bridge' : 'check_agent')
      : state === 'partial' ? 'publish_skills' : null,
  };
}

/** Load the reports for a workspace's runner keys, newest evidence first. */
export async function readReadinessFor(db: Db, runners: RunnerRef[]) {
  const out: Record<string, ReadinessReport | null> = {};
  for (const r of runners) out[r.id] = await readReadiness(db, r.id);
  return out;
}

/**
 * The exact body GET /onboarding returns. Kept separate from the handler so the
 * payload the welcome surface renders can be exercised without a session, and so
 * the liveness boolean and the evidence stay one decision.
 */
export function onboardingSnapshot(
  { settings, runners, reports, now = Date.now() }: {
    settings: any;
    runners: RunnerRef[];
    reports: Record<string, ReadinessReport | null | undefined>;
    now?: number;
  },
) {
  const connected = runners.some((k) => k.last_used_at);
  return {
    connected,
    state: settings?.onboarding || (connected ? 'connected' : 'pending'),
    hasRunnerKey: runners.length > 0,
    readiness: connectionReadiness({ runners, reports, now }),
  };
}

// ------------------------------------------------------- workspace settings ---
// obj_workspaces is part of the shared schema (0001_objects_core.sql). The hosted
// overlay reads the same column with its own helpers; these keep the core route
// byte-compatible with what the hosted GET /onboarding already returns.

export async function readWorkspaceSettings(db: Db, workspaceId: string) {
  const row = await first<any>(db, 'SELECT settings_json FROM obj_workspaces WHERE id = ?', workspaceId);
  try { return JSON.parse(row?.settings_json || '{}'); } catch { return {}; }
}

export async function setWorkspaceSettings(db: Db, workspaceId: string, patch: any) {
  const cur = await readWorkspaceSettings(db, workspaceId);
  await run(db, 'UPDATE obj_workspaces SET settings_json = ? WHERE id = ?',
    JSON.stringify({ ...cur, ...patch }), workspaceId);
}

// ----------------------------------------------------- runner liveness (core) ---
// The hosted edition learns liveness from obj_api_tokens.last_used_at, a column its
// own migrations add. A self-hosted bridge authenticates with a configured token
// (ORBIT_ARTIFACT_BRIDGE_TOKEN) that has no token row, so the shared core records
// the same fact in obj_runner_activity (migration 0021). Only liveness lives here;
// the readiness reports themselves stay in obj_meta exactly as the hosted handler
// stores them.

/**
 * Record that an agent credential authenticated. Best-effort by design: a liveness
 * stamp must never be the reason a real request fails, including during the rollout
 * window before migration 0021 is applied.
 */
export async function touchRunnerActivity(db: Db, principal: { kind?: string; id: string; workspaceId: string }, name?: string | null) {
  if (!principal || principal.kind !== 'agent') return;
  try {
    await run(db, `INSERT INTO obj_runner_activity (runner_id, workspace_id, name, last_used_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(runner_id) DO UPDATE SET
                     workspace_id = excluded.workspace_id,
                     name = COALESCE(excluded.name, obj_runner_activity.name),
                     last_used_at = excluded.last_used_at`,
      principal.id, principal.workspaceId, name || null, new Date().toISOString());
  } catch { /* instrumentation only */ }
}

/** The runners the welcome surface may describe, newest activity first. */
export async function listRunnerActivity(db: Db, workspaceId: string): Promise<RunnerRef[]> {
  try {
    const rows = await all<any>(db,
      `SELECT runner_id AS id, name, last_used_at FROM obj_runner_activity
        WHERE workspace_id = ? ORDER BY last_used_at DESC`, workspaceId);
    return rows.map((r: any) => ({
      id: String(r.id), name: r.name || null,
      last_used_at: r.last_used_at || null, created_at: r.last_used_at || null,
    }));
  } catch { return []; }
}

/**
 * The complete GET /onboarding payload for the shared worker: the same fields the
 * hosted overlay returns, composed from core-owned storage.
 */
export async function onboardingPayload(db: Db, workspaceId: string) {
  const settings = await readWorkspaceSettings(db, workspaceId);
  const runners = await listRunnerActivity(db, workspaceId);
  const reports = await readReadinessFor(db, runners);
  return onboardingSnapshot({ settings, runners, reports });
}
