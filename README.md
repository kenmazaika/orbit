# Orbit

Orbit is a self-hosted workspace for agent-assisted work: artifacts, inbox decisions, work threads, and a
React frontend backed by a Cloudflare Worker and D1.

This repository is the **authoritative source** for the shared product and the self-hosted edition. The hosted
edition (Orbit Cloud) lives in a separate private repository and consumes this repository as a Git submodule.

## Requirements

- Node.js 22.12+
- npm
- A Cloudflare account (for deployment; not required to build)

## Install and build

```bash
npm install
npm --prefix react install
npm run build:selfhosted     # content + React bundle + worker asset module
npm run test:objects         # shared object API test suite
```

Build output: `react/dist` and `worker/react-prod-assets.generated.js`.

## Product consistency checklist

Sprints that change user-facing functionality or product positioning must review the
user-facing surfaces and record **updated** or **not required** in their completion/acceptance
notes. The hosted edition (Orbit Cloud) owns the landing page and the automatic onboarding
messages; this repo owns the workspace and workflow surfaces.

- Workspace / welcome page: `react/src/pages/Welcome.tsx`; Feed empty state `react/src/pages/Content.tsx`
- Workflows library: `react/src/pages/Workflows.tsx`, `WorkflowDetail.tsx`, `WorkflowGuide.tsx`
- Default workflow catalog: `worker/objects/workflow-installations.ts` (`WORKFLOW_CATALOG`)
- Starter Inbox copy: `worker/objects/inbox-starter.ts`
- Landing page, setup/onboarding instruction and automatic onboarding messages live in the
  hosted repo (`orbit-cloud/cloud/early-access.ts`, `orbit-cloud/cloud/cloud.js`
  `pairingInstruction()`), which carries the full surface table.
- Agent guidance and install docs: `orbit-bridge/skills/orbit/SKILL.md`, `orbit-bridge/README.md`
- Product docs and screenshots: `docs/screenshots.md` (the index and capture scripts),
  `react/public/screens/` (landing captures + manifest); Daily Report and Tracking evidence
  scripts live in `scripts/{report-landing-shot,report-screens,tracking-screens,welcome-screens}.mjs`
- CLI install docs and harness guidance live in the sibling repos (`orbit-cli/README.md`,
  `orbit-bridge/README.md`, `orbit-bridge/skills/orbit/SKILL.md`).

Record the outcome for every surface above as **updated** (where) or **not required** (one line
why) in the sprint completion handoff / acceptance notes / `00-START-HERE.md` before calling a
sprint done.

New installations provision no default proactive workflows and create no workflow cron; the
Daily Report and tracked metrics are built-in product capability, not a workflow package.
Prevention tests: `tests/objects/product-consistency.test.mjs`.

## Deploy (self-hosted)

Self-hosted Orbit is a Cloudflare Worker plus one D1 database. Every `wrangler` command below
carries `--config wrangler.react-prod.json`, because that is the file holding your database id
(the default `wrangler.json` still has the all-zero placeholder).

### 1. Clone, build and configure

```bash
git clone https://github.com/kenmazaika/orbit.git
cd orbit
npm install
npm --prefix react install
```

Edit `wrangler.react-prod.json` (worker `orbit`, bindings `ORBIT_OBJECTS_DB` / `ORBIT_INBOX_DB`)
and replace the placeholder `database_id` in **both** D1 entries with the id from:

```bash
npx wrangler d1 create orbit --config wrangler.react-prod.json
```

### 2. Create the schema and apply every migration

```bash
node scripts/d1-migrate.mjs --remote --yes-remote --config wrangler.react-prod.json --db orbit
```

That one command is both the fresh install and the upgrade path:

- It creates the base tables from `schema.sql` and the artifact-review POC tables from
  `poc/artifact-review/schema.sql`, then applies every file in `migrations/objects/*.sql` in
  filename order. New migrations are picked up automatically; there is no list to edit in this
  README or anywhere else.
- Applied filenames are recorded in `obj_schema_migrations`, so re-running is a no-op.
- On an existing installation that predates the tracking table, it reads
  `obj_meta.schema_version` and marks those migrations as already applied before applying only
  the newer ones. Migrations are not idempotent (`ALTER TABLE … ADD COLUMN`), so running them
  by hand against an existing database fails; always use the runner.
- `--local --persist-to .wrangler/state` runs the same steps against a local D1, and
  `--remote` without `--yes-remote` is refused. `--help` lists the flags.

`poc/artifact-review/schema.sql` is applied by the runner because the self-hosted Worker mounts
the artifact-review routes; the `poc_*` tables stay empty while `ORBIT_ARTIFACT_POC_ENABLED` is
`false` in `wrangler.react-prod.json`. Do not edit migration SQL files: they are shared with the
hosted edition.

### 3. Set secrets, build and deploy

```bash
npx wrangler secret put ORBIT_PASSWORD --config wrangler.react-prod.json
npx wrangler secret put ORBIT_ARTIFACT_BRIDGE_TOKEN --config wrangler.react-prod.json
npm run build:selfhosted
npx wrangler deploy --config wrangler.react-prod.json
```

- `ORBIT_PASSWORD` is the password for the web UI.
- `ORBIT_ARTIFACT_BRIDGE_TOKEN` is the credential for your connected agent: generate a long
  random string (for example `openssl rand -hex 32`) and use the same value for the bridge's
  `ORBIT_ARTIFACT_BRIDGE_TOKEN` and for `orbit login --token`. Self-hosted Orbit has **no**
  in-app pairing or API-key UI (those routes exist only in Orbit Cloud), so the Worker secret
  is the only place the token is issued. Rotating means re-running `wrangler secret put` and
  updating the bridge and `orbit login`.

### 4. Connect your agent

Install the CLI (Node 22.12+):

```bash
git clone https://github.com/kenmazaika/orbit-cli.git
cd orbit-cli
./install.sh                 # symlinks `orbit` into ~/.local/bin
orbit --version              # 0.2.0 or newer (Daily Report support)
orbit login --url https://orbit.example.com --token "$ORBIT_ARTIFACT_BRIDGE_TOKEN"
orbit status
```

Install the bridge and point it at your Orbit Worker with the same token:

```bash
git clone https://github.com/kenmazaika/orbit-bridge.git
cd orbit-bridge
export ORBIT_BASE=https://orbit.example.com
export ORBIT_ARTIFACT_BRIDGE_TOKEN="$ORBIT_ARTIFACT_BRIDGE_TOKEN"
export ORBIT_AGENT_CMD='node agent-hermes.mjs'   # or 'node agent-openclaw.mjs', or your own adapter
export ORBIT_BRIDGE_WORKER='my-agent'
node bridge.mjs --check      # readiness: install, config, API and agent round trip
./install-service.sh --user  # then run as a service (add --no-wait to skip the round-trip wait)
```

`bridge.mjs --check` reports `cli_version` and `metrics_support`; `metrics_support: true`
requires the `orbit` CLI 0.2.0+ on `PATH`. With both in place, create a tracked metric group on
the **Tracking** page and Orbit asks the bridge to set it up (`metrics.setup`); once a real
reading is recorded, the **Daily Report** shows it. Agent delivery rules live in
`docs/agent-routing.md`, and the bridge ships the `orbit` skill (2.2.0) that teaches the agent
the tracking and report contract. To update later: `git pull && ./install.sh` for the CLI,
`./upgrade.sh` for the bridge.

## Layout

- `react/src` — shared React frontend
- `worker/objects` — shared object API, work, inbox, artifacts
- `docs/agent-routing.md` — delivery-routing guide for connected agents (Dispatches, Inbox, Artifacts, Work, Files)
- `worker/react-prod.js` — self-hosted Worker shell (password gate)
- `worker/index.js` — legacy Astro Worker shell
- `migrations/objects/*.sql` — shared schema, applied in filename order (gaps in the numbering are cloud-only migrations)
- `scripts/d1-migrate.mjs` — migration runner used by this README and `npm run migrate:objects`
- `tests/objects` — shared API tests

Cloud-only code, hosted auth, multi-tenancy, and cloud migrations are **not** in this repository.

## Related

- [Orbit CLI](https://github.com/kenmazaika/orbit-cli) — terminal client for objects, dispatches, inbox and actions
- [Orbit Bridge](https://github.com/kenmazaika/orbit-bridge) — connect OpenClaw, Hermes or any agent CLI
- [Orbit: A Workspace for You and Your Agent](https://notesfromtheloop.com/blog/orbit-a-workspace-for-you-and-your-agent/) — the post that explains why it exists

## License

MIT — see `LICENSE`.
