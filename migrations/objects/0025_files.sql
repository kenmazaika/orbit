-- 0025 — Files: folders, files, blobs, versions, artifact attachments.
--
-- Additive only. Folders and files are ordinary obj_objects rows (kinds
-- orbit.folder / orbit.file); this migration adds the three side tables they
-- need: content-addressed blob metadata, an immutable version chain per file,
-- and the artifact <-> file relationship (which replaces obj_assets for new
-- writes while obj_assets stays a legacy read-only store).
--
-- Nothing is moved or rewritten here: the legacy-asset back-fill is a separate
-- idempotent code path (POST /api/v1/migrate/files), never SQL data movement.

CREATE TABLE IF NOT EXISTS obj_file_blobs (
  id           TEXT PRIMARY KEY,               -- blob_<16 hex>
  workspace_id TEXT NOT NULL,
  sha256       TEXT NOT NULL,                  -- 64 lowercase hex of the bytes
  size         INTEGER NOT NULL,
  mime         TEXT NOT NULL,                  -- effective storage mime
  storage      TEXT NOT NULL,                  -- 'r2' in production
  storage_key  TEXT NOT NULL,                  -- ws/<ws>/blobs/<sha[0:2]>/<sha>
  created_at   TEXT NOT NULL,
  UNIQUE (workspace_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_obj_file_blobs_key ON obj_file_blobs(workspace_id, storage_key);

CREATE TABLE IF NOT EXISTS obj_file_versions (
  id              TEXT PRIMARY KEY,            -- fver_<16 hex>
  workspace_id    TEXT NOT NULL,
  file_id         TEXT NOT NULL,               -- obj_objects.id (kind orbit.file)
  version         INTEGER NOT NULL,            -- 1,2,3…
  content_hash    TEXT NOT NULL,               -- sha256 hex of the exact bytes/text
  size            INTEGER NOT NULL,
  mime            TEXT NOT NULL,
  text            INTEGER NOT NULL DEFAULT 0,  -- 1 when content is inline
  content         TEXT,                        -- text versions only
  blob_id         TEXT,                        -- binary versions only (obj_file_blobs.id)
  legacy_asset_id TEXT,                        -- binary versions back-filled from obj_assets
  source          TEXT NOT NULL DEFAULT 'upload', -- upload | edit | agent | import | workflow
  actor           TEXT,
  base_version_id TEXT,                        -- the version the writer had read
  created_at      TEXT NOT NULL,
  UNIQUE (file_id, version)
);
CREATE INDEX IF NOT EXISTS idx_obj_file_versions_file ON obj_file_versions(file_id, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_file_versions_legacy
  ON obj_file_versions(legacy_asset_id) WHERE legacy_asset_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS obj_artifact_files (
  id              TEXT PRIMARY KEY,            -- afl_<16 hex>
  workspace_id    TEXT NOT NULL,
  artifact_id     TEXT NOT NULL,               -- obj_objects.id (kind orbit.artifact)
  file_id         TEXT NOT NULL,               -- obj_objects.id (kind orbit.file)
  role            TEXT NOT NULL DEFAULT 'reference', -- include | reference | cover
  include_flag    INTEGER NOT NULL DEFAULT 0,  -- 1 for role=include
  position        INTEGER NOT NULL DEFAULT 0,
  revision_id     TEXT,                        -- artifact revision scope; NULL = all revisions
  state           TEXT,                        -- cover only: active | candidate | historical
  resolved_role   TEXT,
  placement_json  TEXT,
  instruction     TEXT,
  legacy_asset_id TEXT,                        -- set when back-filled from obj_assets
  created_by      TEXT,
  created_at      TEXT NOT NULL,
  UNIQUE (artifact_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_obj_artifact_files_artifact ON obj_artifact_files(artifact_id, position);
CREATE INDEX IF NOT EXISTS idx_obj_artifact_files_file ON obj_artifact_files(file_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_artifact_files_legacy
  ON obj_artifact_files(legacy_asset_id) WHERE legacy_asset_id IS NOT NULL;

INSERT OR REPLACE INTO obj_meta (k, v) VALUES ('schema_version', '0025');
