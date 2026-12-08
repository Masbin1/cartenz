-- Estate monitoring (ADR-096 §6).
--
-- instance_metrics: one row per provisioned Odoo unit per sample. The worker
-- samples every minute; rows older than 24 hours are folded into 5-minute rows
-- (resolution_s = 300), and those are kept for 7 days. Nothing here is a
-- secret: unit names, byte counts and CPU time.
--
-- estate_alerts: one row per open condition (unit + kind). A condition that
-- clears is closed (resolved_at set), never deleted, so the portal can show
-- what happened overnight. The partial unique index is what stops the monitor
-- from opening, and emailing, the same alert every minute.

CREATE TABLE IF NOT EXISTS "instance_metrics" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "unit" text NOT NULL,
  "sampled_at" timestamp with time zone NOT NULL,
  "resolution_s" integer DEFAULT 60 NOT NULL,
  "memory_current_bytes" bigint NOT NULL,
  "memory_max_bytes" bigint,
  "cpu_percent" real,
  "processes" integer NOT NULL,
  "oom_kills" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "instance_metrics_unit_time_idx" ON "instance_metrics" ("unit", "sampled_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "instance_metrics_time_idx" ON "instance_metrics" ("sampled_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "estate_alerts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "unit" text NOT NULL,
  "kind" text NOT NULL,
  "severity" text DEFAULT 'warn' NOT NULL,
  "message" text NOT NULL,
  "opened_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "resolved_at" timestamp with time zone,
  "notified_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "estate_alerts_open_unique" ON "estate_alerts" ("unit", "kind") WHERE "resolved_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "estate_alerts_opened_idx" ON "estate_alerts" ("opened_at");
