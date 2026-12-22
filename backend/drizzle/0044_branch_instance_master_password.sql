-- Sealed Odoo master password of a branch instance (secret: reference, never
-- the value), so the owner can open /web/database/manager to restore.
ALTER TABLE "project_branch_instances" ADD COLUMN IF NOT EXISTS "master_password_ref" text;
