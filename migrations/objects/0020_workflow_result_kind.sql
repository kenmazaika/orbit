-- 0020: workflow result kind — the artifact picker needs the output contract per
-- workspace workflow, and that contract belongs to the installed skill metadata,
-- not to a global constant. Existing rows keep the neutral default.
ALTER TABLE obj_workflows ADD COLUMN result_kind TEXT NOT NULL DEFAULT 'other';
UPDATE obj_meta SET v = '0020' WHERE k = 'schema_version';
