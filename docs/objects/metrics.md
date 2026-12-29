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
| `GET /metrics/groups` | `{groups:[…group, display_status, status_label, attention, latest]}` |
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
