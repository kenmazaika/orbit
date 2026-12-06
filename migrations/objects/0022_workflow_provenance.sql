-- 0022: workflow provenance, dataset classification, catalog identity, and
-- immutable feedback ratings.
--
-- Contracts: PV-1 orbit.provenance/v1, DS-1 orbit.dataset/v1,
--            WF-1 orbit.workflow_identity/v1, FB-1 orbit.feedback/v1.
--
-- Additive only. Every new column is nullable; every table is CREATE IF NOT EXISTS.
-- Historical rows keep provenance_json = NULL and are read by the service layer as
-- "unknown". Nothing is backfilled and no provenance value is invented.
--
-- Workspace scoping: obj_workflow_installations carries workspace_id; every new
-- read path filters by it. No cross-workspace table or join is introduced.
--
-- Rollback (see docs/objects/provenance-evaluation.md):
--   DROP INDEX IF EXISTS idx_obj_objects_provenance;
--   DROP INDEX IF EXISTS idx_obj_objects_kind_created;
--   DROP INDEX IF EXISTS idx_obj_events_type;
--   DROP INDEX IF EXISTS idx_obj_workflow_installations_ws;
--   DROP INDEX IF EXISTS idx_obj_workflow_installations_runner;
--   DROP TABLE IF EXISTS obj_workflow_installations;
--   UPDATE obj_meta SET v = '0021' WHERE k = 'schema_version';
-- SQLite cannot drop a column without rewriting the table; the four nullable
-- columns are inert for older code, so a safe rollback leaves them in place.
-- The full object-model rollback (scripts/objects-rollback.sh) drops all obj_*
-- tables, which removes them as well.

ALTER TABLE obj_objects  ADD COLUMN provenance_json TEXT;
ALTER TABLE obj_revisions ADD COLUMN provenance_json TEXT;

-- Catalog identity (WF-1 §6.4). version is advisory; content_hash is authoritative.
ALTER TABLE obj_workflows ADD COLUMN version TEXT;
ALTER TABLE obj_workflows ADD COLUMN content_hash TEXT;

-- WF-1 installation record. The UNIQUE key plus the deterministic installation_id
-- make a repeated setup request resolve to the same row instead of a second schedule.
CREATE TABLE IF NOT EXISTS obj_workflow_installations (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL,
  workflow_definition_id TEXT NOT NULL,
  runner_id              TEXT NOT NULL,
  install_key            TEXT NOT NULL DEFAULT 'default',
  skill_version          TEXT,
  skill_content_hash     TEXT,
  desired_json           TEXT NOT NULL DEFAULT '{}',
  observed_json          TEXT NOT NULL DEFAULT '{}',
  status                 TEXT NOT NULL DEFAULT 'pending',
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  UNIQUE (workspace_id, workflow_definition_id, runner_id, install_key)
);

CREATE INDEX IF NOT EXISTS idx_obj_workflow_installations_ws
  ON obj_workflow_installations(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_obj_workflow_installations_runner
  ON obj_workflow_installations(workspace_id, runner_id);

-- Fast feed/list reads of provenance-bearing objects. Historical rows stay out of
-- the index (NULL), so this does not imply that every object has provenance.
CREATE INDEX IF NOT EXISTS idx_obj_objects_provenance
  ON obj_objects(workspace_id, kind, updated_at DESC)
  WHERE provenance_json IS NOT NULL;

-- Ratings and evaluation labels are obj_objects rows (EV-1/FB-1 reuse the object
-- model rather than creating a parallel evaluation database). This index keeps
-- per-kind history reads cheap.
CREATE INDEX IF NOT EXISTS idx_obj_objects_kind_created
  ON obj_objects(workspace_id, kind, created_at DESC);

-- Behavioral observations are obj_events rows typed behavior.* (FB-1 §10.4).
CREATE INDEX IF NOT EXISTS idx_obj_events_type
  ON obj_events(workspace_id, type, created_at DESC);

UPDATE obj_meta SET v = '0022' WHERE k = 'schema_version';
