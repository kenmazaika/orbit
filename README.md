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

The self-hosted edition deploys the shared Worker + React build against one D1 database.

1. Use `wrangler.react-prod.json` (worker `orbit`, bindings `ORBIT_OBJECTS_DB` and
   `ORBIT_INBOX_DB`). The committed config carries a placeholder D1 id; create the database first
   and put its real `database_id` into both bindings:
   ```bash
   npx wrangler d1 create orbit
   ```
2. Apply the schema. All shipped object migrations are in `migrations/objects/` (`0001`–`0007`
   and `0018`–`0029`; `0008`–`0017` are cloud-only and are not in this repository). Applying every
   file in name order ends at `obj_meta.schema_version = 0029`:
   ```bash
   npx wrangler d1 execute ORBIT_OBJECTS_DB --config wrangler.react-prod.json \
     --remote --file=schema.sql   # legacy events/cards/actions tables
   for f in migrations/objects/*.sql; do
     npx wrangler d1 execute ORBIT_OBJECTS_DB --config wrangler.react-prod.json \
       --remote --file="$f"
   done
   ```
   `scripts/objects-migrate.sh --config wrangler.react-prod.json --remote --yes-remote` does the
   same loop, and `scripts/objects-rollback.sh` (dry run by default) drops only the `obj_*` tables.
3. Set the secrets and build/deploy:
   ```bash
   npx wrangler secret put ORBIT_PASSWORD --config wrangler.react-prod.json
   npx wrangler secret put ORBIT_ARTIFACT_BRIDGE_TOKEN --config wrangler.react-prod.json
   npm run build:selfhosted
   npx wrangler deploy --config wrangler.react-prod.json
   ```
   `ORBIT_PASSWORD` is the browser gate. `ORBIT_ARTIFACT_BRIDGE_TOKEN` is the bearer token a local
   Bridge/agent presents to `/api/v1`; set `ORBIT_BASE` to the Worker URL and that token as
   `ORBIT_ARTIFACT_BRIDGE_TOKEN` on the machine running `orbit-bridge`.
4. Files with binary content store blobs in R2 through an `ORBIT_FILES_BUCKET` binding
   (`"r2_buckets": [{ "binding": "ORBIT_FILES_BUCKET", "bucket_name": "<bucket>" }]` in your Wrangler
   config). There is no D1 fallback for binary blobs: without the binding, blob storage fails with
   `storage_unavailable`. Text versions and the rest of the workspace work without it.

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
- `migrations/objects` — object-model schema (`0001`–`0007`, `0018`–`0029`), applied in name order
- `docs` — routing guide, admin API, per-surface object docs and screenshots index
- `tests/objects` — shared API tests
- `scripts` — build, screenshot, staging and migration helpers

Cloud-only code, hosted auth, multi-tenancy, and cloud migrations (`0008`–`0017`) are **not** in
this repository.

## License

MIT — see `LICENSE`.
