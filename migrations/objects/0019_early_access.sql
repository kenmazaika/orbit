-- 0019: founder-led early access. Additive only.
CREATE TABLE IF NOT EXISTS obj_early_access (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL,
  email_hash     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | invited | paused | failed
  source         TEXT,
  utm_source     TEXT,
  utm_medium     TEXT,
  utm_campaign   TEXT,
  referrer       TEXT,
  invitation_id  TEXT,
  workspace_id   TEXT,
  dispatch_id    TEXT,
  error          TEXT,
  invited_at     TEXT,
  accepted_at    TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_obj_ea_open_email
  ON obj_early_access(email_hash) WHERE status IN ('pending','invited','paused','failed');
CREATE INDEX IF NOT EXISTS idx_obj_ea_created ON obj_early_access(created_at DESC);
UPDATE obj_meta SET v = '0019' WHERE k = 'schema_version';
