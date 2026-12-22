-- "Restore database" on a branch instance: an admin uploads an Odoo backup zip
-- through the portal and it is loaded as an extra "<instance>_<label>"
-- database. One row per request; the zip itself never touches this database.
CREATE TABLE IF NOT EXISTS "project_database_restores" (
  "id"                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "project_id"          uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "branch_instance_id"  uuid NOT NULL REFERENCES "project_branch_instances"("id") ON DELETE CASCADE,
  "instance_name"       text NOT NULL,
  "label"               text NOT NULL,
  "database_name"       text NOT NULL,
  "file_name"           text NOT NULL,
  "size_bytes"          bigint NOT NULL,
  "received_bytes"      bigint NOT NULL DEFAULT 0,
  -- uploading | queued | restoring | done | failed
  "status"              text NOT NULL DEFAULT 'uploading',
  "error"               text,
  "requested_by"        uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "finished_at"         timestamptz,
  "created_at"          timestamptz NOT NULL DEFAULT now(),
  "updated_at"          timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pdr_instance_idx" ON "project_database_restores" ("branch_instance_id", "created_at");
