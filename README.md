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

1. Copy the Wrangler config and replace the placeholder D1 id:
   - `wrangler.react-prod.json` (worker `orbit`, binding `ORBIT_OBJECTS_DB` / `ORBIT_INBOX_DB`)
2. Create the D1 database and apply the schema:
   ```bash
   npx wrangler d1 create orbit
   npx wrangler d1 execute orbit --remote --file=schema.sql
   for f in migrations/objects/0001*.sql migrations/objects/0002*.sql \
            migrations/objects/0003*.sql migrations/objects/0004*.sql \
            migrations/objects/0005*.sql migrations/objects/0006*.sql \
            migrations/objects/0007*.sql; do
     npx wrangler d1 execute orbit --remote --file="$f"
   done
   ```
3. Set the password secret and build/deploy:
   ```bash
   npx wrangler secret put ORBIT_PASSWORD --config wrangler.react-prod.json
   npm run build:selfhosted
   npx wrangler deploy --config wrangler.react-prod.json
   ```

## Layout

- `react/src` — shared React frontend
- `worker/objects` — shared object API, work, inbox, artifacts
- `docs/agent-routing.md` — delivery-routing guide for connected agents (Dispatches, Inbox, Artifacts, Work, Files)
- `worker/react-prod.js` — self-hosted Worker shell (password gate)
- `worker/index.js` — legacy Astro Worker shell
- `migrations/objects/0001–0007` — shared schema
- `tests/objects` — shared API tests

Cloud-only code, hosted auth, multi-tenancy, and cloud migrations are **not** in this repository.

## License

MIT — see `LICENSE`.
