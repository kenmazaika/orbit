# Orbit

Orbit is a workspace for agent-assisted work: a **Feed** of dispatches and observations, an
**Inbox** for messages and decisions, **Work** sessions with plans, approvals and results,
**Artifacts** with revision history, **Files** with folders and versions, and a **Daily Report**
assembled from tracked metrics. The workspace is a React frontend backed by a Cloudflare Worker,
D1 and R2.

This repository (`kenmazaika/orbit`) is the **authoritative source** for the shared product core
and the self-hosted edition. The hosted edition, Orbit Cloud, lives in a separate private
repository and consumes this repository as a Git submodule.

## Editions

| Edition | Where | What it is |
| --- | --- | --- |
| **Orbit Cloud** (hosted) | <https://orbit.notesfromtheloop.com> | Private beta, invitation only. Adds hosted sign-in, invitations, multi-tenancy, the landing page and its own cloud migrations. |
| **Self-hosted** | this repository | The same workspace UI and `/api/v1` object API, running on your own Cloudflare account behind one shared password and a single default workspace (`ws_ken`). |

The shared product code in this repository runs in both editions; the hosted overlay supplies
hosted auth, invitations and tenancy. Self-hosted additionally provides a password-gated Worker
shell (`worker/react-prod.js`), a default workspace and static
`ORBIT_ARTIFACT_BRIDGE_TOKEN` / `ORBIT_INBOX_TOKEN` credentials for local agents. Hosted auth,
invitations, tenant isolation and cloud-only migrations (`0008`–`0017`) are not in this
repository.

## How the pieces fit

| Repository | Role |
| --- | --- |
| `kenmazaika/orbit` (this repo) | Shared core: object API, Worker, React UI, object migrations, docs, tests |
| [`kenmazaika/orbit-cli`](https://github.com/kenmazaika/orbit-cli) | The `orbit` CLI (0.2.0): files, objects, artifacts, dispatches, inbox, work, metrics and Daily Report commands |
| [`kenmazaika/orbit-bridge`](https://github.com/kenmazaika/orbit-bridge) | Local Bridge/runner: polls `/api/v1/agent/actions`, runs an agent turn in the agent's own workspace, posts the result; ships the agent adapters, the `orbit` guidance skill, clean-room isolation and native scheduling |

An agent reaches Orbit through the API (the `orbit` CLI and the Bridge both use `/api/v1`) or
through the Bridge, which owns the transport (claim / heartbeat / complete) so the agent only has
to answer a prompt with one JSON object.

## Product walkthrough

A 6-minute, unscripted walkthrough of a real workspace running with personal AI agents:
<https://www.youtube.com/watch?v=Q5zsygIY1rw>. It is also embedded on the hosted landing page.

## Agents and integrations

Orbit's supported integration model:

- **OpenClaw and Hermes** are first-class. `orbit-bridge` ships `agent-openclaw.mjs` (invokes
  `openclaw agent exec --json`) and `agent-hermes.mjs` (invokes `hermes --in <workspace> -z <prompt>
  --cli`). Both run the turn in the agent's own workspace, so it can use the files, skills and
  memory it already has on that machine.
- **Other shell-capable agents** are used through the Bridge's process contract:
  `ORBIT_AGENT_CMD` is any command that reads the task prompt on **stdin** and prints one **JSON
  object** on **stdout**. A runtime that can answer a prompt in one shot can be wired up directly;
  a runtime without a one-shot prompt command needs a small wrapper script that reads stdin and
  writes stdout. This is the supported path for other runtimes — native adapters are not promised
  for them.
- **Existing agent setup is preserved.** Onboarding installs the `orbit` guidance skill into the
  agent's skill root only when a skill of that name is absent; it does not overwrite an existing
  skill or alter agent config or memory. The person's own delivery preferences and existing
  schedules are left in place.
- **Access is outbound only.** The Bridge makes outbound HTTPS calls to Orbit and opens no inbound
  ports. Its credential is a workspace-scoped runner key. Artifact publishing stays off unless the
  operator opts in (`ORBIT_PUBLISH_ENABLED=1` plus `options.confirm = true` on the action).

The guidance skill (`orbit-bridge/skills/orbit/SKILL.md`) is the canonical source for how an agent
routes its output.

## Delivering work with an agent

Routing guide: [`docs/agent-routing.md`](docs/agent-routing.md) — the same block the `orbit` skill
ships, mirrored verbatim so the copies cannot drift. Worked delivery examples live in
`orbit-bridge/skills/orbit/references/scenarios.md`.

The short version: use the lightest-weight surface that fits; one result becomes one Orbit object,
never the same result in two places.

```bash
# A finished sprint package in Files, announced by one short Inbox item
orbit files push ./sprint-report.pdf fld_0123456789abcdef --json
orbit inbox send --title "Sprint complete" --text "The report is ready." \
  --ref file:file_0123456789abcdef="View sprint report"

# A morning Dispatch published to the Feed (Daily Report style)
orbit dispatch publish 2026-12-30.md --slug 2026-12-30 \
  --title "Morning report — Wednesday 30 December 2026" --summary "..." --tag "Daily report"

# A tracked reading, and the assembled report
orbit metrics measure <metric-id> --value 1284 --period 2026-12-27 --status ok --source "X API"
orbit report show 2026-12-30 --json
```

## Daily Report and tracked metrics

The Daily Report is built-in product capability, not a workflow package. A workspace tracks metric
groups (`orbit.metric_group`) and their metrics (`orbit.metric`); agents record readings in
`obj_measurements` and observations against a group, and Orbit assembles the Daily Report
(`orbit.daily_report`) from the stored measurements for Feed and the report page. A fresh install
ships no default proactive workflows and creates no workflow cron.

- Storage, API and vocabulary: [`docs/objects/metrics.md`](docs/objects/metrics.md)
- CLI: `orbit metrics list|show|track|metric-add|measure|observe|pause|resume|retire|request` and
  `orbit report show|history|publish`
- Read-only product analytics for the operator: [`docs/admin-api.md`](docs/admin-api.md)
  (`GET /api/v1/admin/kpis`, `/insights`, `/storage`, `/keys`)

## Requirements

- Node.js 22.12+
- npm
- A Cloudflare account (for deployment; not required to build or run the tests)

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
- A fresh install applying the shipped migrations in name order ends at
  `obj_meta.schema_version = 0029`. `0008`–`0017` are cloud-only migrations and are not in this
  repository.

`poc/artifact-review/schema.sql` is applied by the runner because the self-hosted Worker mounts
the artifact-review routes; the `poc_*` tables stay empty while `ORBIT_ARTIFACT_POC_ENABLED` is
`false` in `wrangler.react-prod.json`. Do not edit migration SQL files: they are shared with the
hosted edition. `scripts/objects-migrate.sh --config wrangler.react-prod.json --remote --yes-remote`
delegates to the same runner, and `scripts/objects-rollback.sh` (dry run by default) drops only the
`obj_*` tables.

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
- Files with binary content store blobs in R2 through an `ORBIT_FILES_BUCKET` binding
  (`"r2_buckets": [{ "binding": "ORBIT_FILES_BUCKET", "bucket_name": "<bucket>" }]` in your Wrangler
  config). There is no D1 fallback for binary blobs: without the binding, blob storage fails with
  `storage_unavailable`. Text versions and the rest of the workspace work without it.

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
`docs/agent-routing.md`, and the bridge ships the `orbit` skill (2.3.0) that teaches the agent
the tracking and report contract. To update later: `git pull && ./install.sh` for the CLI,
`./upgrade.sh` for the bridge.

## Documentation

- [`docs/agent-routing.md`](docs/agent-routing.md) — where agent output goes (Feed, Inbox, Work, Artifacts, Files, agent storage)
- [`docs/admin-api.md`](docs/admin-api.md) — read-only product analytics API and account classification
- [`docs/objects/README.md`](docs/objects/README.md) — object model design history and migration log
- [`docs/objects/metrics.md`](docs/objects/metrics.md) — tracked metrics, measurements, observations and Daily Report API
- [`docs/objects/files.md`](docs/objects/files.md) — folders, files, versions, blobs and retention
- [`docs/objects/inbox-refs.md`](docs/objects/inbox-refs.md), [`docs/objects/inbox-items.md`](docs/objects/inbox-items.md) — Inbox references and structured action items
- [`docs/objects/work-scope.md`](docs/objects/work-scope.md), [`docs/objects/work-inputs.md`](docs/objects/work-inputs.md) — Work scope and input snapshots
- [`docs/objects/local-first.md`](docs/objects/local-first.md), [`docs/objects/retention.md`](docs/objects/retention.md), [`docs/objects/storage-limits.md`](docs/objects/storage-limits.md) — availability, expiry, GC and limits
- [`docs/screenshots.md`](docs/screenshots.md) — how product screenshots are captured and where they live
- Sibling repos: [`orbit-cli`](https://github.com/kenmazaika/orbit-cli) (`README.md`), [`orbit-bridge`](https://github.com/kenmazaika/orbit-bridge) (`README.md`, `docs/`, `skills/orbit/`)

## Layout

- `react/src` — shared React frontend
- `worker/objects` — shared object API, work, inbox, artifacts, files, metrics, admin analytics
- `worker/react-prod.js` — self-hosted Worker shell (password gate)
- `worker/index.js` — legacy Astro Worker shell
- `migrations/objects/*.sql` — shared schema, applied in filename order (gaps in the numbering are cloud-only migrations)
- `scripts/d1-migrate.mjs` — migration runner used by this README and `npm run migrate:objects`
- `docs` — routing guide, admin API, product metrics, per-surface object docs and screenshots index
- `tests/objects` — shared API tests
- `scripts` — build, screenshot, staging and migration helpers

Cloud-only code, hosted auth, multi-tenancy, and cloud migrations (`0008`–`0017`) are **not** in
this repository.

## License

MIT — see `LICENSE`.
