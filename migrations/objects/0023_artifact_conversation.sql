-- 0023: durable Artifact conversation identity.
--
-- Contract (DC-1 orbit.conversation/v1): when a person writes to an Artifact,
-- the original user-authored text is stored as its own `orbit.message` row in
-- the same transaction that queues the agent action, carrying the Artifact it
-- belongs to, the conversation identity, the revision it was written against,
-- the author, and the request it drives. The agent's reply, the resulting
-- revision and the execution status are associated back to that same row.
--
-- Additive only, and safe to apply over live data:
--   * every new column is nullable, so historical rows keep NULL;
--   * every index is CREATE INDEX IF NOT EXISTS and partial where it could
--     otherwise grow to cover rows that never carry the column;
--   * no row is rewritten and no value is invented by this file;
--   * nothing outside obj_* is touched.
--
-- Backward compatibility: older code inserts rows without these columns and
-- reads them back as NULL. The service layer treats NULL conversation_id as
-- "not part of a tracked conversation" and never derives one retroactively.
--
-- Rollback:
--   DROP INDEX IF EXISTS idx_obj_objects_conversation;
--   DROP INDEX IF EXISTS idx_obj_objects_request;
--   DROP INDEX IF EXISTS idx_obj_message_request_kind;
--   DROP INDEX IF EXISTS idx_obj_revisions_request;
--   UPDATE obj_meta SET v = '0022' WHERE k = 'schema_version';
-- SQLite cannot drop a column without rewriting the table; the six nullable
-- columns on obj_objects and two on obj_revisions are inert for older code, so
-- a safe rollback leaves them in place. The full object-model rollback
-- (scripts/objects-rollback.sh) drops all obj_* tables, which removes them too.

-- Conversation membership and ordering. conversation_id is the Artifact's own
-- collaboration thread; conversation_seq is a per-conversation monotonic
-- tiebreaker for messages written in the same millisecond.
ALTER TABLE obj_objects ADD COLUMN conversation_id TEXT;
ALTER TABLE obj_objects ADD COLUMN conversation_seq INTEGER;

-- What a message *is*: user_feedback, workflow_request, agent_reply, genesis,
-- system. Kept separate from `role` so a synthetic run instruction can never be
-- read back as something the person typed.
ALTER TABLE obj_objects ADD COLUMN message_kind TEXT;

-- The agent action this row drives (user messages) or answers (agent replies),
-- and the revision the person was looking at when they wrote it.
ALTER TABLE obj_objects ADD COLUMN request_id TEXT;
ALTER TABLE obj_objects ADD COLUMN base_revision_id TEXT;

-- Attribution, independent of created_by: 'human' | 'agent' | 'system' lives in
-- data_json.author_kind; author_id is the concrete human/agent identity.
ALTER TABLE obj_objects ADD COLUMN author_id TEXT;

-- The interaction that produced a revision. Explicit when the writer declares
-- it; recorded as inferred (source=agent/workflow only) when a revision lands
-- while exactly one action is in flight for that artifact.
ALTER TABLE obj_revisions ADD COLUMN request_id TEXT;
ALTER TABLE obj_revisions ADD COLUMN message_id TEXT;
ALTER TABLE obj_revisions ADD COLUMN request_association TEXT;

CREATE INDEX IF NOT EXISTS idx_obj_objects_conversation
  ON obj_objects(workspace_id, conversation_id, conversation_seq)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_obj_objects_request
  ON obj_objects(workspace_id, request_id)
  WHERE request_id IS NOT NULL;

-- One user-authored message per request. The request row is the idempotency
-- boundary: a retried submission can never append a second copy of the same text.
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_message_request_kind
  ON obj_objects(workspace_id, request_id, message_kind)
  WHERE request_id IS NOT NULL AND kind = 'orbit.message';

CREATE INDEX IF NOT EXISTS idx_obj_revisions_request
  ON obj_revisions(request_id)
  WHERE request_id IS NOT NULL;

UPDATE obj_meta SET v = '0023' WHERE k = 'schema_version';
