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
node --test tests/objects/metrics-schema.test.mjs tests/objects/metrics-contract.test.mjs
npm run test:objects
```

`tests/objects/fixtures/metrics/` holds the B04 contract fixture and status test
copied verbatim from `design/contract/`; `metrics-contract.test.mjs` runs them and
checks the shared vocabulary agrees.
