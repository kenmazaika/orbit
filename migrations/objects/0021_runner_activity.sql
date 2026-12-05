-- 0021: runner liveness for editions without hosted key metadata.
--
-- The hosted edition learns liveness from obj_api_tokens.last_used_at, a column its
-- own migrations add (0009). A self-hosted bridge authenticates with a configured
-- token (ORBIT_ARTIFACT_BRIDGE_TOKEN) that has no obj_api_tokens row and therefore
-- no last_used_at. The welcome surface needs the same liveness signal so it can say
-- "connected", "offline" or "awaiting" truthfully.
--
-- Only liveness lives here. Readiness reports stay in obj_meta under
-- readiness:<runner id>, exactly as the hosted handler stores them, so no storage
-- format diverges between editions.
--
-- Rollback: DROP TABLE IF EXISTS obj_runner_activity;
--           UPDATE obj_meta SET v = '0020' WHERE k = 'schema_version';
-- Additive only; no legacy table is touched.

CREATE TABLE IF NOT EXISTS obj_runner_activity (
  runner_id    TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name         TEXT,
  last_used_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_obj_runner_activity_ws
  ON obj_runner_activity(workspace_id, last_used_at);

UPDATE obj_meta SET v = '0021' WHERE k = 'schema_version';
