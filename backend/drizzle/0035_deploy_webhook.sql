-- GitHub deploy webhook per project (ADR-096 §9).
--
-- The secret GitHub signs each delivery with is sealed through the secrets
-- provider (ADR-014); only its reference is stored here. A project without a
-- reference has no webhook, and the public endpoint answers 404 for it without
-- reading anything. The last delivery's outcome is kept for the portal.
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deploy_webhook_secret_ref" text;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deploy_webhook_last_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deploy_webhook_last_result" text;
