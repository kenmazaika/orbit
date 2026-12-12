-- 0024 — Inbox outcomes as a durable contract.
-- Additive only. An Inbox item's three outcomes (read / read-and-work /
-- read-and-execute) are now recorded per item+outcome, with the authorization
-- verdict, the exact bounded action that was approved, attempt count, status,
-- actor, and timestamps.
--
-- Nothing is moved or rewritten: obj_objects stays the projection, and legacy
-- items (no row here) keep reading exactly as before. An item whose declared
-- outcome this release does not know simply has no execution row and is treated
-- as read-only by the API — never an error.
--
-- Idempotency is enforced by the uniqueness of (workspace_id, object_id,
-- outcome): a repeated click, a retry after a network failure, or a bridge
-- restart reuses the one row instead of creating a second execution.

CREATE TABLE IF NOT EXISTS obj_inbox_executions (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL,
  object_id          TEXT NOT NULL,
  outcome            TEXT NOT NULL,            -- read | work | execute
  status             TEXT NOT NULL,            -- queued | running | succeeded | failed | denied | declined
  idempotency_key    TEXT NOT NULL,
  actor              TEXT NOT NULL,
  actor_kind         TEXT NOT NULL,            -- human | agent | system
  attempt            INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL DEFAULT 5,
  action_id          TEXT,                     -- obj_agent_actions.id when execution is queued
  bounded_action_json TEXT,                    -- the exact action the human approved
  action_hash        TEXT,                     -- identity of that action, so it cannot be widened
  policy_json        TEXT,                     -- server-side authorization verdict
  result_json        TEXT,
  error              TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  started_at         TEXT,
  completed_at       TEXT
);

-- One execution record per item and outcome. This is the idempotency guarantee.
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_inbox_exec_identity
  ON obj_inbox_executions(workspace_id, object_id, outcome);

CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_inbox_exec_key
  ON obj_inbox_executions(workspace_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_obj_inbox_exec_status
  ON obj_inbox_executions(workspace_id, status, updated_at DESC);

INSERT OR REPLACE INTO obj_meta (k, v) VALUES ('schema_version', '0024');
