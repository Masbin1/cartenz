-- ADR-057 addendum: per-connection model allowlist.
-- When non-empty, only these model ids are offered to users in the workspace
-- dropdown. Empty / null means all models from the provider catalogue are shown.
ALTER TABLE "model_settings"
  ADD COLUMN IF NOT EXISTS "allowed_models" text[] NOT NULL DEFAULT '{}';
