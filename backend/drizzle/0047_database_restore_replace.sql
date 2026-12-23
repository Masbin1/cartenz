-- "Restore database" can now replace the instance's main database instead of
-- adding a "<instance>_<label>" one. Existing rows were all additions.
ALTER TABLE "project_database_restores"
  ADD COLUMN IF NOT EXISTS "mode" text NOT NULL DEFAULT 'new';
