-- Reverse step for 0029_measurements.sql.
--
-- Drops only what 0029 created and restores the schema pointer. Safe to run
-- after the metric-platform feature has stopped writing measurements; the
-- Markdown report path is authoritative again (AC-I5 R5). Never run on a
-- database where later migrations have already advanced the pointer.

DROP INDEX IF EXISTS idx_obj_measurements_period;
DROP INDEX IF EXISTS idx_obj_measurements_ws_metric_collected;
DROP INDEX IF EXISTS idx_obj_measurements_run;
DROP INDEX IF EXISTS idx_obj_measurements_group;
DROP TABLE IF EXISTS obj_measurements;
UPDATE obj_meta SET v = '0028' WHERE k = 'schema_version';
