-- Superuser: the operator of record (ADR-096 follow-up).
--
-- One flag beside is_admin rather than a role table, as is_admin itself is.
-- A superuser is always an administrator; the check keeps the two from
-- drifting (a demoted admin cannot remain a superuser by accident). Today the
-- flag decides one thing: who receives the estate monitor's alert emails.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_superuser" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "users" ADD CONSTRAINT "users_superuser_is_admin"
    CHECK (NOT "is_superuser" OR "is_admin");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
