-- Branch-level Odoo instances (Tier 2 — per-project per-branch instances).
--
-- One row per (project, branch) pair that has had an instance provisioned.
-- The provisioned Odoo runs as odoo-{instance_name}.service, where
-- instance_name = <project_technical_name>-<branch_name>.
CREATE TABLE IF NOT EXISTS "project_branch_instances" (
  "id"             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "project_id"     uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "branch"         text NOT NULL,
  "instance_name"  text NOT NULL,
  "port"           integer,
  "url"            text,
  "status"         text NOT NULL DEFAULT 'provisioning',
  -- provisioning | running | stopped | failed | torn_down
  "odoo_edition"   text NOT NULL DEFAULT 'community',
  "odoo_version"   text,
  "error"          text,
  "provisioned_at" timestamptz,
  "created_at"     timestamptz NOT NULL DEFAULT now(),
  "updated_at"     timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("project_id", "branch")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pbi_project_idx" ON "project_branch_instances" ("project_id");
