-- User-selectable model entries (ADR-057).
--
-- Admin marks which model_settings rows and model_combos are offered to users
-- as explicit choices in the workspace. The task row records which entry was
-- chosen so the resolver can build the right provider.

ALTER TABLE "model_settings"
  ADD COLUMN IF NOT EXISTS "user_selectable" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "display_label" text;
--> statement-breakpoint
ALTER TABLE "model_combos"
  ADD COLUMN IF NOT EXISTS "user_selectable" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "display_label" text;
--> statement-breakpoint
-- Which entry the task was run with (null = auto / chain default).
-- entry_kind distinguishes a row from a combo.
ALTER TABLE "agent_tasks"
  ADD COLUMN IF NOT EXISTS "model_entry_id" text,
  ADD COLUMN IF NOT EXISTS "model_entry_kind" text;
