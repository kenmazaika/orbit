-- 0027 — durable-copy attestation + on-demand retrieval queue (corrective C03/C04).
-- Additive only; written complete once (later cards never edit this file).

-- 1. Durable-copy attestation: one row per (file_id, version_id) whose exact bytes
--    were hash-verified and stored by a bridge. Written only by the attest endpoint.
CREATE TABLE IF NOT EXISTS obj_file_durable (
  id                  TEXT PRIMARY KEY,        -- fdr_<16 hex>
  workspace_id        TEXT NOT NULL,
  file_id             TEXT NOT NULL,           -- obj_objects.id (orbit.file)
  version_id          TEXT NOT NULL,           -- obj_file_versions.id
  sha256              TEXT NOT NULL,           -- 64 lowercase hex == version.content_hash
  bytes               INTEGER NOT NULL,        -- == version.size
  bridge_id           TEXT NOT NULL,           -- principal.id (obj_api_tokens id) that attested
  bridge_label        TEXT,                    -- reported label, e.g. "production:felix-local:the-rig"
  client_verified_at  TEXT,                    -- bridge-supplied time after local hash check
  verified_at         TEXT NOT NULL,           -- server time of verification
  created_at          TEXT NOT NULL,
  UNIQUE (workspace_id, file_id, version_id)
);
CREATE INDEX IF NOT EXISTS idx_obj_file_durable_ws   ON obj_file_durable(workspace_id, file_id);
CREATE INDEX IF NOT EXISTS idx_obj_file_durable_sha  ON obj_file_durable(workspace_id, sha256);

-- 2. Denormalized eligibility mirrors (one-column predicates everywhere).
ALTER TABLE obj_objects       ADD COLUMN durable_at TEXT;  -- current version attested (NULL otherwise)
ALTER TABLE obj_file_versions ADD COLUMN durable_at TEXT;  -- this version attested (NULL otherwise)
CREATE INDEX IF NOT EXISTS idx_obj_objects_durable
  ON obj_objects(kind, retention_class, durable_at, expires_at);

-- 3. Durable job queue (persist | rehydrate | purge).
CREATE TABLE IF NOT EXISTS obj_file_jobs (
  id               TEXT PRIMARY KEY,           -- fjob_<16 hex>
  workspace_id     TEXT NOT NULL,
  kind             TEXT NOT NULL,              -- persist | rehydrate | purge
  file_id          TEXT NOT NULL,
  version_id       TEXT NOT NULL,
  sha256           TEXT NOT NULL,
  bytes            INTEGER NOT NULL,
  mime             TEXT,
  reason           TEXT,                       -- rehydrate only: content|download|view|zip|inbox_ref|artifact
  state            TEXT NOT NULL DEFAULT 'pending', -- pending | claimed | done | failed
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 5,
  next_attempt_at  TEXT,                       -- backoff for pending
  lease_owner      TEXT,                       -- bridge worker label
  lease_expires_at TEXT,
  claim_token_hash TEXT,                       -- sha256 of the claim token (never stored raw)
  last_error       TEXT,
  requested_by     TEXT,                       -- principal.id / 'user' / 'agent' / 'system'
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  completed_at     TEXT
);
-- One live job per (workspace, kind, version): dedupes double rehydration and
-- re-creates after done/failed. A re-eviction of a new version is a new row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_file_jobs_active
  ON obj_file_jobs(workspace_id, kind, version_id) WHERE state IN ('pending','claimed');
CREATE INDEX IF NOT EXISTS idx_obj_file_jobs_due
  ON obj_file_jobs(workspace_id, state, kind, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_obj_file_jobs_file
  ON obj_file_jobs(workspace_id, file_id, state);

-- 4. Seed persist jobs for every live binary file version that has a blob and no
--    attestation yet (covers the 4 prod files: 3 inline text -> skipped; the PDF -> 1 job).
INSERT OR IGNORE INTO obj_file_jobs
  (id, workspace_id, kind, file_id, version_id, sha256, bytes, mime, state, requested_by, created_at, updated_at)
SELECT 'fjob_' || lower(hex(randomblob(8))), v.workspace_id, 'persist', v.file_id, v.id,
       v.content_hash, v.size, v.mime, 'pending', 'system',
       strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM obj_file_versions v
  JOIN obj_objects o ON o.id = v.file_id AND o.workspace_id = v.workspace_id
 WHERE o.kind = 'orbit.file' AND o.deleted_at IS NULL
   AND v.text = 0 AND v.blob_id IS NOT NULL AND v.blob_missing_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM obj_file_durable d
                    WHERE d.workspace_id = v.workspace_id AND d.file_id = v.file_id AND d.version_id = v.id);

INSERT OR REPLACE INTO obj_meta (k, v) VALUES ('schema_version', '0027');
