-- 0029: measurements — Baijie metric-platform schema (sprint 11, card I01).
--
-- ADDITIVE ONLY. Creates one new table (`obj_measurements`) plus its indexes and
-- advances the schema pointer. No existing table, row or column is touched.
-- Tracked groups, metrics, setup requests and daily reports stay `obj_objects`
-- rows (kinds `orbit.metric_group`, `orbit.metric`, `orbit.metric_request`,
-- `orbit.daily_report`); only the time series gets its own table (B01 IA §1.1).
--
-- Shape follows B01 IA §1.1/§4 and B01 MR §1–§6:
--   * `value` is NULL only when `status` is not `ok` (unknown / unavailable /
--     failed); an `ok` row always carries a finite number. A genuine 0 is stored
--     as 0 and never conflated with NULL. Enforced by CHECK, not convention.
--   * `window_days` is required for `trailing_days` and NULL for every other
--     window kind. `period_end >= period_start`.
--   * Measurement writes are idempotent on
--     (metric_id, window_kind, coalesce(window_days, 0), period_start,
--     period_end) while the row is current (`superseded_at IS NULL`). A
--     superseded row keeps its history, so a corrected collection inserts a new
--     current row for the same period without deleting the old one.
--   * `workspace_id` is denormalised on every row so every read can filter by
--     workspace without trusting `metric_id` alone (IA §6.3).
--
-- Reverse step (documented in docs/objects/metrics.md and kept in
-- migrations/rollback/0029_measurements.sql):
--   DROP INDEX IF EXISTS idx_obj_measurements_period;
--   DROP INDEX IF EXISTS idx_obj_measurements_ws_metric_collected;
--   DROP INDEX IF EXISTS idx_obj_measurements_run;
--   DROP INDEX IF EXISTS idx_obj_measurements_group;
--   DROP TABLE IF EXISTS obj_measurements;
--   UPDATE obj_meta SET v = '0028' WHERE k = 'schema_version';
-- The full object-model rollback (scripts/objects-rollback.sh) drops this table too.

CREATE TABLE IF NOT EXISTS obj_measurements (
  id                TEXT PRIMARY KEY,           -- ms_<16 hex>
  metric_id         TEXT NOT NULL,              -- obj_objects.id (orbit.metric)
  workspace_id      TEXT NOT NULL,              -- denormalised for workspace isolation
  group_id          TEXT NOT NULL,              -- obj_objects.id (orbit.metric_group)
  window_kind       TEXT NOT NULL
                    CHECK (window_kind IN ('snapshot', 'day', 'trailing_days', 'month_to_date')),
  window_days       INTEGER
                    CHECK (window_days IS NULL OR window_days >= 1),
  period_start      TEXT NOT NULL,              -- YYYY-MM-DD, group-local date
  period_end        TEXT NOT NULL,              -- YYYY-MM-DD, >= period_start
  value             NUMERIC,                    -- NULL only when status <> 'ok'; 0 is a value
  unit              TEXT NOT NULL
                    CHECK (unit IN ('count', 'currency', 'percent', 'rating', 'duration', 'position', 'number')),
  currency          TEXT,                       -- ISO 4217; required when unit = 'currency'
  status            TEXT NOT NULL
                    CHECK (status IN ('ok', 'unknown', 'unavailable', 'failed')),
  source            TEXT NOT NULL,              -- e.g. "X API", "Google Analytics", "manual"
  flags_json        TEXT NOT NULL DEFAULT '[]',
  provenance_json   TEXT NOT NULL DEFAULT '{}', -- method/derived_from/comparison/error details
  collected_at      TEXT NOT NULL,              -- ISO timestamp from the collector
  migration_run_id  TEXT,                       -- set only for rows written by a migration run
  superseded_at     TEXT,                       -- set when a later correction replaces this row
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  CHECK ((status = 'ok' AND value IS NOT NULL) OR (status <> 'ok' AND value IS NULL)),
  CHECK (period_end >= period_start),
  CHECK ((window_kind = 'trailing_days' AND window_days IS NOT NULL)
      OR (window_kind <> 'trailing_days' AND window_days IS NULL)),
  CHECK ((unit <> 'currency') OR (currency IS NOT NULL))
);

-- One current row per metric + window + period: idempotent writes, history kept
-- on superseded rows. coalesce(window_days, 0) is safe because window_days is
-- NULL for every non-trailing kind and >= 1 for trailing_days.
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_measurements_period
  ON obj_measurements(metric_id, window_kind, COALESCE(window_days, 0), period_start, period_end)
  WHERE superseded_at IS NULL;

-- Series and comparison reads: newest first, scoped to the workspace and metric.
CREATE INDEX IF NOT EXISTS idx_obj_measurements_ws_metric_collected
  ON obj_measurements(workspace_id, metric_id, collected_at DESC);

-- Migration-run audit and rollback (`migrate --rollback <run_id>`).
CREATE INDEX IF NOT EXISTS idx_obj_measurements_run
  ON obj_measurements(migration_run_id);

-- Group detail reads (all metrics of one group in a workspace).
CREATE INDEX IF NOT EXISTS idx_obj_measurements_group
  ON obj_measurements(workspace_id, group_id, collected_at DESC);

INSERT OR REPLACE INTO obj_meta (k, v) VALUES ('schema_version', '0029');
