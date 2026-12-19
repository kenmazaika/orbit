-- 0026 — admin credentials/audit, account classification, storage accounting,
-- file retention metadata. Additive only.
-- Created complete by G03; later cards never edit this file (ARCHITECTURE §7.1).

CREATE TABLE IF NOT EXISTS obj_admin_keys (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT 'admin:analytics:read',
  key_env TEXT NOT NULL DEFAULT 'live', created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  expires_at TEXT, revoked_at TEXT, revoked_by TEXT, revoked_reason TEXT,
  last_used_at TEXT, rotated_from TEXT
);
CREATE INDEX IF NOT EXISTS idx_obj_admin_keys_active ON obj_admin_keys(revoked_at, key_env);

CREATE TABLE IF NOT EXISTS obj_admin_audit (
  id TEXT PRIMARY KEY, key_id TEXT, action TEXT NOT NULL, method TEXT, route TEXT,
  status INTEGER, detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obj_admin_audit_time ON obj_admin_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_obj_admin_audit_key  ON obj_admin_audit(key_id, created_at DESC);

CREATE TABLE IF NOT EXISTS obj_account_classes (
  subject_type TEXT NOT NULL, subject_key TEXT NOT NULL, class TEXT NOT NULL,
  reason TEXT, updated_by TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (subject_type, subject_key)
);

CREATE TABLE IF NOT EXISTS obj_storage_usage (
  scope_type TEXT NOT NULL, scope_id TEXT NOT NULL,
  bytes_used INTEGER NOT NULL DEFAULT 0, bytes_reserved INTEGER NOT NULL DEFAULT 0,
  inflight_uploads INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS obj_upload_reservations (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, principal_id TEXT,
  bytes INTEGER NOT NULL, sha256 TEXT, storage_key TEXT,
  state TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obj_upload_resv_state ON obj_upload_reservations(state, expires_at);

ALTER TABLE obj_objects ADD COLUMN retention_class TEXT;   -- temp|authored|artifact|pinned|legacy (NULL=legacy)
ALTER TABLE obj_objects ADD COLUMN expires_at TEXT;
ALTER TABLE obj_objects ADD COLUMN last_accessed_at TEXT;
ALTER TABLE obj_file_versions ADD COLUMN blob_missing_at TEXT;

CREATE INDEX IF NOT EXISTS idx_obj_objects_retention ON obj_objects(kind, retention_class, expires_at);
CREATE INDEX IF NOT EXISTS idx_obj_objects_expires ON obj_objects(expires_at) WHERE expires_at IS NOT NULL;

INSERT OR IGNORE INTO obj_storage_usage (scope_type, scope_id, bytes_used, bytes_reserved, inflight_uploads, updated_at)
  SELECT 'workspace', workspace_id, COALESCE(SUM(size),0), 0, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM obj_file_blobs GROUP BY workspace_id;
INSERT OR IGNORE INTO obj_storage_usage (scope_type, scope_id, bytes_used, bytes_reserved, inflight_uploads, updated_at)
  SELECT 'install', 'install', COALESCE(SUM(size),0), 0, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM obj_file_blobs;

INSERT OR REPLACE INTO obj_meta (k, v) VALUES ('schema_version', '0026');
