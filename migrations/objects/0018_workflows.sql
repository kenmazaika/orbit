-- 0018: workflow catalog — synchronized presentation copy of Orbit-enabled skills.
-- Source of truth is the installed skill metadata on the connected agent; this
-- table only stores what the UI needs to render selectors. Rows are deactivated,
-- never deleted, so historical sessions can still resolve a removed skill.
CREATE TABLE IF NOT EXISTS obj_workflows (
  workspace_id TEXT NOT NULL,
  skill        TEXT NOT NULL,
  workflow     TEXT NOT NULL,
  label        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  path         TEXT NOT NULL DEFAULT '',
  active       INTEGER NOT NULL DEFAULT 1,
  synced_at    TEXT NOT NULL,
  PRIMARY KEY (workspace_id, skill, workflow)
);
CREATE INDEX IF NOT EXISTS idx_obj_workflows_ws ON obj_workflows(workspace_id, workflow, active);
UPDATE obj_meta SET v = '0018' WHERE k = 'schema_version';
