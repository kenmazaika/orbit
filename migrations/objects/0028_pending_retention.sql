-- 0028_pending_retention.sql — corrective card C05B (pending-transfer max retention)
--
-- ADDITIVE ONLY. No new columns or tables are needed:
--
--   * pending_deadline = max(created_at, policy_started_at) + ORBIT_FILES_PENDING_MAX_DAYS
--     is derivable from the existing obj_objects.created_at plus the configured policy
--     start timestamp (default constant FILES_PENDING_POLICY_STARTED_AT; override with
--     ORBIT_FILES_PENDING_POLICY_STARTED_AT). Storing a per-row deadline would drift
--     when the configured max retention changes; deriving it keeps one source of truth.
--   * Pending warnings are deduplicated per (file, stage) by the existing Inbox
--     external_id mechanism (external_id = 'pending-retention:<file_id>:<stage>'), so
--     no warning-state column is needed.
--   * A pending-expired row is marked with the existing
--     data_json.retention_state = 'expired' plus data_json.expiry_reason =
--     'pending_retention' (and pending_expired_at) — the same marker the attested
--     eviction path uses, with an explicit reason so blob collection can tell a final
--     pending expiry (bytes are gone everywhere) from a durable eviction (bytes live on
--     the agent).
--
-- Existing rows are untouched: legacy rows (retention_class IS NULL) are never subject
-- to the pending rule, and pre-existing unattested temp rows inherit a deadline of
-- max(created_at, policy_started_at) + max_retention so none is immediately due.

-- Supports the sweep's pending-candidate scan: live temp + unattested ordered by age.
CREATE INDEX IF NOT EXISTS idx_obj_objects_pending_retention
  ON obj_objects(kind, retention_class, durable_at, created_at);

INSERT OR REPLACE INTO obj_meta (k, v) VALUES ('schema_version', '0028');
