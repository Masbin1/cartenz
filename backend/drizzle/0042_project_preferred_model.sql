-- Per-project model preference (Tier 2, item 5).
-- When set, tasks created for this project use this model entry by default
-- unless the task itself carries an explicit modelEntryId.
ALTER TABLE "projects"
  ADD COLUMN IF NOT EXISTS "preferred_model_entry_id"   text,
  ADD COLUMN IF NOT EXISTS "preferred_model_entry_kind" text,
  ADD COLUMN IF NOT EXISTS "preferred_model_override"   text;
