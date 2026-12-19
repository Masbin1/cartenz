-- ADR-057 addendum: per-model user picks.
-- Stores which specific model the user chose from the workspace dropdown,
-- so the resolver calls exactly that model on the selected connection.
ALTER TABLE "agent_tasks"
  ADD COLUMN IF NOT EXISTS "model_override" text;
