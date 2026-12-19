-- ADR-056 addendum: replace comboId FK on model_settings with a proper
-- junction table so one connection can serve multiple models in a combo,
-- and one combo can include models from multiple connections.

CREATE TABLE IF NOT EXISTS "model_combo_members" (
  "id"       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "combo_id" uuid NOT NULL REFERENCES "model_combos"("id") ON DELETE CASCADE,
  "row_id"   uuid NOT NULL REFERENCES "model_settings"("id") ON DELETE CASCADE,
  "model_id" text NOT NULL,
  "position" integer NOT NULL DEFAULT 0,
  UNIQUE ("combo_id", "row_id", "model_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_combo_members_combo_idx"
  ON "model_combo_members" ("combo_id");
--> statement-breakpoint
-- Remove the old FK — connections are no longer "owned" by a combo
ALTER TABLE "model_settings" DROP COLUMN IF EXISTS "combo_id";
--> statement-breakpoint
DROP INDEX IF EXISTS "model_settings_combo_idx";
