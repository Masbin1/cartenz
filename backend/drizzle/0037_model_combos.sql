-- ADR-056: combo provider groups with routing strategies.
--
-- A combo sits in the chain at its own priority, groups member rows by
-- combo_id, and routes calls to them using the configured strategy.

CREATE TABLE IF NOT EXISTS "model_combos" (
  "id"         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "priority"   integer NOT NULL,
  "name"       text NOT NULL,
  "strategy"   text NOT NULL DEFAULT 'failover',
  "enabled"    boolean NOT NULL DEFAULT true,
  "revision"   integer NOT NULL DEFAULT 1,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "model_combos_priority_unique"
  ON "model_combos" ("priority");
--> statement-breakpoint
ALTER TABLE "model_settings"
  ADD COLUMN IF NOT EXISTS "combo_id" uuid
  REFERENCES "model_combos"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_settings_combo_idx"
  ON "model_settings" ("combo_id");
