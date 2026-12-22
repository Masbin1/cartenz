-- Branch-scoped workspace: every conversation belongs to one environment
-- (branch), and an environment may carry the URL it is served at (an Odoo
-- Online project's Production and Development links).
ALTER TABLE "agent_sessions" ADD COLUMN IF NOT EXISTS "environment_id" uuid REFERENCES "project_environments"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_sessions_environment_idx" ON "agent_sessions" ("environment_id");
--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN IF NOT EXISTS "url" text;
--> statement-breakpoint
-- Existing conversations: the environment their first request targeted...
UPDATE "agent_sessions" s SET "environment_id" = t."environment_id"
FROM (
  SELECT DISTINCT ON ("session_id") "session_id", "environment_id"
  FROM "agent_tasks"
  WHERE "session_id" IS NOT NULL AND "environment_id" IS NOT NULL
  ORDER BY "session_id", "created_at"
) t
WHERE s."id" = t."session_id" AND s."environment_id" IS NULL
  AND EXISTS (SELECT 1 FROM "project_environments" e WHERE e."id" = t."environment_id");
--> statement-breakpoint
-- ...otherwise the project's default target.
UPDATE "agent_sessions" s SET "environment_id" = e."id"
FROM "project_environments" e
WHERE s."environment_id" IS NULL AND e."project_id" = s."project_id" AND e."is_default_target" = true;
