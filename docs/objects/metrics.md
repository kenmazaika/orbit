# Metrics — Baijie metric platform (sprint 11)

Additive metric-platform storage introduced by card I01. Tracked groups, metrics,
setup requests and daily reports are ordinary `obj_objects` rows
(`orbit.metric_group`, `orbit.metric`, `orbit.metric_request`,
`orbit.daily_report`); measurements are one new table, `obj_measurements`
(migration `0029_measurements.sql`). Contract: `design/B01-information-architecture.md`
§1.1/§4/§6 and `design/B01-metric-report-requirements.md` §1–§6 in the
`baijie-sprint` project.

## Schema (`0029_measurements.sql`)

| Column | Notes |
|---|---|
| `id` | `ms_<16 hex>` |
| `metric_id`, `group_id` | `obj_objects.id` of the `orbit.metric` / `orbit.metric_group` |
| `workspace_id` | denormalised so every read filters by workspace without trusting `metric_id` |
| `window_kind` | `snapshot` \| `day` \| `trailing_days` \| `month_to_date` |
| `window_days` | required (>= 1) for `trailing_days`, NULL otherwise |
| `period_start`, `period_end` | `YYYY-MM-DD`, `period_end >= period_start` |
| `value` | NULL only when `status <> 'ok'`; a genuine `0` is stored as `0` (CHECK-enforced) |
| `unit` | closed list: `count`, `currency`, `percent`, `rating`, `duration`, `position`, `number` |
| `currency` | ISO 4217; required when `unit = 'currency'` |
| `status` | `ok` \| `unknown` \| `unavailable` \| `failed` (stale is derived at read time, never stored) |
| `source`, `collected_at` | collector-reported origin and time |
| `flags_json`, `provenance_json` | JSON text; provenance carries derived-reading method / error / source comparison |
| `migration_run_id` | set only by a migration run, so `rollback <run_id>` deletes exactly its rows |
| `superseded_at` | set when a correction replaces a row; history is kept |
| `created_at`, `updated_at` | server timestamps |

Indexes:

- `idx_obj_measurements_period` — UNIQUE on
  `(metric_id, window_kind, COALESCE(window_days, 0), period_start, period_end)`
  `WHERE superseded_at IS NULL`: idempotent re-collection, corrections keep history.
- `idx_obj_measurements_ws_metric_collected` — `(workspace_id, metric_id, collected_at DESC)`.
- `idx_obj_measurements_run` — `(migration_run_id)`.
- `idx_obj_measurements_group` — `(workspace_id, group_id, collected_at DESC)`.

## Shared vocabulary and cadence budgets

`worker/objects/metrics-vocab.ts` is the single definition of:

- stored measurement statuses, window kinds, units, cadences, lifecycle intents,
  observation statuses, derived metric states and group display statuses,
  narrative section kinds;
- `cadenceIntervalHours`, `observationTtlHours` (`max(24h, interval + 6h)`:
  30 h daily / 174 h weekly), `effectiveFreshnessHours` (`max(freshness_hours,
  interval + 12h)`: 36 h daily / 180 h weekly), `isObservationFresh`,
  `isMetricStale`, and `groupStatusLabel` (Decision 1 copy: `Tracking M of N
  metrics`, never the bare word `Active`).

It lives in `worker/objects/` next to `types.ts` and `workflow-installations.ts`
because that is where the API and tests already share single-source product
vocabularies. React components do not import worker TS today; a later card that
needs the vocabulary in the renderer should re-export it through the existing
build path rather than copying it.

## API surface (card I02, `worker/objects/metrics.ts`)

Mounted from `worker/objects/api.ts` under `/api/v1/metrics`. Paths, scopes and
bodies follow `design/B01-information-architecture.md` §6.1.

| Route | Notes |
|---|---|
| `GET /metrics/groups` | `{groups:[…group, display_status, status_label, attention, latest, metrics]}` — each row also carries its derived per-metric views (additive, I05: the Tracking list shows `Tracking M of N metrics` with the blocked metrics' own status words in one read) |
| `POST /metrics/groups` | `{title, purpose?, slug?, request_id?}`; title/slug normalized; normalized title-or-slug match returns `200 {group, existing:true}` (never a second group); `lifecycle_intent` defaults to `setup` |
| `GET /metrics/groups/:id` | id or slug; `{group, metrics (with derived status), observations:[latest], measurements:{latest, series}}` |
| `PATCH /metrics/groups/:id` | `title`, `lifecycle_intent`, `collection_cadence`, `collection_time`, `include_in_report`, `glance_metric_ids`; `active` requires an existing `ok` measurement |
| `POST /metrics/groups/:id/metrics` | `{key, label, unit, window_kind}` + optional metric fields; `key` upsert per group (`200 {metric, existing:true}`); unlisted unit stores as `number`; `window_days` required iff `trailing_days` |
| `PATCH /metrics/:metricId` | any metric field (`key` and `group_id` are not editable); full definition re-validated |
| `DELETE /metrics/:metricId` | soft retire (`lifecycle_intent: retired`), readings kept |
| `POST /metrics/groups/:id/observe` | observation record; `status: needs_access` requires non-empty `needs`; `lifecycle_intent: active` accepted only with `status ok|partial` and a first `ok` measurement; secrets/local paths rejected |
| `POST /metrics/measurements` | array of rows; per-row validation with `{written, unchanged, superseded, rejected:[{index, reason}]}`; idempotent on the unique period key; a changed value supersedes the current row and keeps history; `migration_run_id` is never set by this route |
| `GET /metrics/measurements` | `?metric_id&from&to&current=1`; workspace filter first |
| `GET /metrics/desired` | reconciler view of every group (state + cadence fields + `collection_marker: orbit-metrics:<group_id>`) |
| `POST /metrics/requests` | human-only; `{prompt}` 1–500 chars; open/working dedupe by normalized prompt across the workspace; `existing_groups` snapshot; enqueues exactly one `metrics.setup` action only when the runner is ready (readiness report + live window); `transport: action|paste` |
| `GET /metrics/requests` | human-only (I05); the in-flight setup requests for `/tracking`, newest first, same `requestView` shape as the single read |
| `GET /metrics/requests/:id` | human-only; effective status derived from the linked action (`open|working|needs_input|done|failed|cancelled`) |
| `POST /metrics/requests/:id/retry` | human-only; same request id, refreshed `existing_groups` + instruction, one new `metrics.setup` action per attempt when the runner is ready, else the paste instruction |

Derived status is computed at read time in `deriveMetricState` / `deriveGroupDisplay`
(IA §4.3 first-match precedence) and never stored. An expired observation can never
produce `active` or `partial`; when readings exist the group reads `stale` until the
agent confirms again. Attention copy follows IA §4.3.3 (`{B} of {N} metrics need your
X sign-in`, or `{B} of {N} metrics need attention · {k} need your X sign-in`).

The hosted overlay maps `/metrics/*` to `objects:read` (GET) / `objects:write`
(mutations) and `/metrics/requests*` to `human-only` in `cloud/cloud.js`
`requiredScope()` (pinned by `orbit-cloud/tests/metrics-scope.test.mjs`).

### Additive fields for the Tracking UI (card I05)

- `metricViews[].ask_short` — the short phrase the server already puts in the
  attention line (`X sign-in`, `TikTok sign-in`, …), so a blocked metric row can
  read `Needs your X sign-in` without re-deriving it in the browser. `null` when
  the metric has no ask.
- Readiness capability handshake (M-11): `POST /connections/readiness` accepts
  optional `metrics_support` (boolean, or `checks.metrics.ok`) and `cli_version`
  (sanitized `^[0-9A-Za-z.+_-]{1,24}$`), stored on the report and repeated in
  `GET /onboarding` as `readiness.metricsSupport` / `readiness.cliVersion`. A
  bridge that predates the metrics commands sends neither, so both read `null`
  ("unknown", never assumed supported). `/tracking/new` hides the form under
  "Your agent needs an update — re-pair to add tracking" only when the handshake
  says `false` (`worker/objects/readiness.ts`).

## Rollback

The reverse step is `migrations/rollback/0029_measurements.sql`:

```sql
DROP INDEX IF EXISTS idx_obj_measurements_period;
DROP INDEX IF EXISTS idx_obj_measurements_ws_metric_collected;
DROP INDEX IF EXISTS idx_obj_measurements_run;
DROP INDEX IF EXISTS idx_obj_measurements_group;
DROP TABLE IF EXISTS obj_measurements;
UPDATE obj_meta SET v = '0028' WHERE k = 'schema_version';
```

It is safe once the metric-platform feature stops writing measurements; the
Markdown report path is authoritative again (AC-I5 R5). Do not run it when later
migrations have advanced the pointer. The full object-model rollback
(`scripts/objects-rollback.sh`) also drops `obj_measurements`.

## Tests

```sh
node --test tests/objects/metrics-schema.test.mjs tests/objects/metrics-contract.test.mjs tests/objects/metrics-api.test.mjs
npm run test:objects
```

`tests/objects/fixtures/metrics/` holds the B04 contract fixture and status test
copied verbatim from `design/contract/`; `metrics-contract.test.mjs` runs them and
checks the shared vocabulary agrees. `metrics-api.test.mjs` drives the metric routes
through `handleObjectsApi` (derivation precedence, weekly budgets, measurement
validation/idempotency/supersede, cross-workspace 404 isolation, group/request dedupe,
instruction content and the human-only gate).

## Daily Report API (card I03, `worker/objects/reports.ts`)

Additive `/api/v1/reports` contract from `design/B01-information-architecture.md`
§6.1 and `design/B01-metric-report-requirements.md` §2–§8. One `obj_objects` row
per workspace per local date: `kind = 'orbit.daily_report'`,
`external_id = 'rpt_<YYYY-MM-DD>'`, `slug = 'YYYY-MM-DD'`, `status =
'generated' | 'finalized'`; `data_json` is the `orbit.daily_report/v1` object.

| Route | Notes |
|---|---|
| `GET /reports?limit` | `{reports:[{report_date, headline, generated_at}]}`, newest first; `limit` clamped 1–100 (default 20) |
| `GET /reports/:date` | the stored report (`finalized` is returned frozen). A `generated` row is re-assembled from current metric state keeping the publisher narrative. With no report object, the workspace's current local date is assembled read-only from metric state (no persist); any other date is `404 not_found` (honest "No report for this day") |
| `POST /reports` | `{report_date, summary, headline?, sections?, attention_notes?}` → `200 {report, warnings}`. Creates and finalizes the day's report, or finalizes an existing `generated` one. Reposting the identical narrative to a finalized report is an idempotent `200`; a different narrative is `409 report_finalized` (MR §8) |

Scope: `objects:read` / `objects:write` (pinned in the hosted overlay's
`requiredScope` and `tests/reports-scope.test.mjs`). Every read/write filters on
`principal.workspaceId`; a report date from another workspace is a `404`.

Assembly (pure `buildReportObject`, exported for tests):

- **Sections** (MR §5.1): header (date/headline/summary), attention state,
  **At a glance** (`glance_metric_ids`, 0–2 per group, fallback to `glance`
  metrics; only `ok` readings; max 4 cards; omitted when empty). When a
  migrated workspace has neither an explicit selection nor any `glance` flag,
  assembly picks one real working headline metric per group (capped at four,
  ranked toward the group's main number), and the renderer applies the same
  fallback for stored reports with `glance: []`. **More detail**
  (`groups[]`: every group with a working/failing/stale row, including partial
  groups with `Tracking M of N metrics` + `needs_attention` and blocked rows with
  their own status word and next step), **Not in this report yet**
  (`pending_groups[]`: only `needs_access` 0-of-N and `awaiting_setup` groups),
  `pending_requests[]` (in-flight setup requests with no group yet), narrative
  `sections[]` (known kinds only; empty ones omitted; `collapsed` iff > 1 item;
  workspace `daily_report.sections: {kind: false}` toggles), `attention[]`
  (omitted/empty when clear), footer `{tracked_groups}`.
- **Comparisons** (MR §2): computed at read time only from stored `ok`
  measurements of the same metric and the same `window_kind`/`window_days`;
  labels `vs yesterday` / `vs prior N days` / `vs prior month` /
  `vs previous snapshot` (`short_label` `vs prior Nd`); no baseline →
  `{available:false}`. A trailing 28-day value is never "vs yesterday".
- **Attention** (MR §4): computed from evidence only — failed, stale,
  needs-access (per metric in a partial group, per group when 0-of-N) and the
  metric's optional `attention_rules` (`value_at_most`, `value_below`,
  `delta_pct_below`, `status_is`). The publisher narrative cannot invent or
  suppress a machine item; `attention_notes` only appends `kind: 'note'` items
  (`source: 'agent'`).
- **Missing values** (MR §3): a genuine `0` renders `0`; `unknown` →
  `Not collected yet` / `Waiting for first reading`; `unavailable` →
  `Not available from <source>`; `failed` → `Couldn't collect` + reason +
  secondary `last_good`; stale → the last value marked `Stale · as of <date>`
  with `next_reading`. Null is never rendered as a number.
- **Summaries**: POST returns `warnings` (does not reject) including
  `summary_restates_values` when the summary repeats 3+ glance values (MR §5.1,
  AC-D7). The read-only fallback (`deriveSummary`) leads with a meaningful
  glance comparison and otherwise omits the summary rather than printing a
  healthy tracking count ("N of M metrics have a current reading."); the
  renderer suppresses that machine health-count sentence if stored.
- **Remediation presentation**: healthy (`active`) groups do not render their
  `Tracking N of N metrics` pill; partial/failing/stale/needs-access states keep
  their status word and attention line. Unchanged deltas (`delta === 0`) are
  omitted rather than shown as "vs previous snapshot: 0 (0%)". Group previews
  never duplicate a period word ("… today yesterday"). The report footer links
  **Manage metrics** to `/tracking` (the existing management UI).
- **Routing**: Feed/Archive/Saved route a `Daily report` dispatch with a date
  slug to `/report/:date`; other dispatches stay `/notes/:slug`. `/notes/:date`
  delegates to the structured report when a report object exists and otherwise
  keeps the Markdown article (legacy dates unchanged).
- **Markdown mirror** (MR §6.3): `renderReportMarkdown(report)` is a pure
  function of the report JSON; on finalization it is published/updated as the
  `dispatch` with `slug = report_date`, tag `Daily report`, title = headline,
  summary = report summary. `/dispatches/:slug` and `/report/:slug` keep working;
  a workspace with only Markdown dispatches has no report object, so
  `/reports/:date` is a `404` and the old path is authoritative.

Tests: `tests/objects/reports-api.test.mjs` (16 tests: full, partial,
needs-access, setting-up, failed/stale M-4 rule, window labels/comparisons,
attention rules vs narrative, section toggles, historical snapshot, isolation,
finalize idempotency, history, Markdown mirror, validation). Run
`node --test tests/objects/reports-api.test.mjs`; the full object suite is
`npm run test:objects`.

## Local end-to-end integration stack (I11)

The integrated fixture stack for the Daily Report + tracking + agent flow lives in
`scripts/integration-stack.mjs`: it serves the built React app over the real
`/api/v1` handler backed by the in-memory node:sqlite D1 shim, seeds one workspace
through the real `/api/v1/metrics/*` and `/api/v1/reports` API, and adds a second
workspace (with its own API token) for isolation checks. Modes: `full` (full 3/3,
partial X audience 1/5, 0/3 needs-access, setting-up, stale, failed, zero value,
unknown reading, 28-day historical comparison, weekly cadence, paused, retired,
narrative report + history, legacy Markdown dispatches), `journey` (empty workspace
for the real bridge), `paste` (paired agent offline → paste fallback),
`empty-connected`, `empty-disconnected`, `outdated`.

```bash
npm --prefix react run build
# 1. end-to-end journey: paste fallback, real orbit-bridge + real orbit CLI action
#    path, partial -> Check again -> completed, lifecycle, idempotency, isolation
node scripts/i11-journey.mjs \
  --cli /path/to/orbit-cli/src/orbit.mjs \
  --bridge /path/to/orbit-bridge/bridge.mjs \
  --out ../evidence/i11-journey --shots ../evidence/implementation-screenshots
# 2. screenshots + UI checks (390x844, 1280x900) for the fixture workspace and states
node scripts/i11-screens.mjs --out ../evidence/implementation-screenshots
# 3. serve it for manual review
node scripts/integration-stack.mjs --port 4432 --mode=full
```

`i11-journey.mjs` runs the bridge in a clean-room temp root (it never reads the
operator's Orbit config, credentials or state), uses a local fixture bridge token,
and stops every server it starts. `i11-screens.mjs` checks horizontal overflow,
console errors, external requests, 44px targets and small muted text on the `.rpt`
surfaces, plus the Daily report / Tracking menu entries and the four-tab dock.
