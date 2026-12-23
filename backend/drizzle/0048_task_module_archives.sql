-- ADR-098: an uploaded Odoo module (a .zip) attached to a task.
--
-- Held in Postgres, as project_documents are, rather than on a worker's disk:
-- the API process receives the upload and the worker process reads it, and two
-- processes sharing a directory is the thing that goes wrong. ON DELETE CASCADE
-- means the archive disappears with its task, so there is no cleanup job to
-- forget. At most one module per task.
CREATE TABLE IF NOT EXISTS "task_module_archives" (
  "task_id"    uuid PRIMARY KEY REFERENCES "agent_tasks"("id") ON DELETE CASCADE,
  "filename"   text NOT NULL,
  "byte_size"  integer NOT NULL,
  "content"    bytea NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
