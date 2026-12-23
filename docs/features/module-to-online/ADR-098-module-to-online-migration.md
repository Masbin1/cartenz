# ADR-098: Module-to-Online migration as a first-class task kind

- **Status:** Draft
- **Date:** December 2026
- **Amends:** ADR-028 (adds a third task kind to the odoo_online mode), ADR-087 (browser used in a structured sequence, not ad-hoc), ADR-094 (verification pass extended to bulk deployments)

---

## Context

Plastic Bank deployed a 14-field, 16-automation expense module to Odoo Online using a
bespoke Python script (`expense_copy.py`). The script was effective but had to be written
by hand: it encoded every record from a JSON snapshot of a staging instance and replayed
them onto production through JSON-RPC.

The reverse engineering of that script into a standard Odoo module (`pb_expense_golive`)
surfaced a general pattern:

**A large fraction of any custom Odoo module can be deployed to an Odoo Online instance
without a Python server**, using the same JSON-RPC surface Odoo Studio uses, plus the
browser automation tools Cartenz already has (ADR-087).

The remainder — method overrides, custom controllers, non-Studio models — requires a
Python server and cannot be deployed this way.

No existing Cartenz task kind handles this workflow:
- analysing a module for compatibility
- producing a report with an explicit approval gate
- deploying the compatible parts in dependency order

The existing `odoo_online` path is designed for incremental, single-record changes
driven by natural language. A module migration is a bulk, structured deployment of
tens of records where the agent must read source code first, make a compatibility
decision, get human approval, then execute a fixed deployment sequence. That is a
different shape of work and deserves its own task kind with its own plan schema and
system prompt.

---

## Decision

Add `'module_migrate'` as a task kind, valid **only** in `odoo_online` execution mode.

### Three phases enforced by the system prompt

**Phase 1 — Analyze (read-only)**  
The agent reads every `.py` and `.xml` file in the uploaded module using two new tools
(`module_list_files`, `module_read_file`) and classifies each component into:

- **Bucket A** — deploy via JSON-RPC (`odoo_create_field`, `odoo_add_field_to_view`)
- **Bucket B** — deploy via browser navigation to Settings > Technical
- **Bucket C** — not deployable without a Python server

The classification rules are documented exhaustively in `compatibility-matrix.md`.

**Phase 2 — Report and confirm**  
The agent produces a structured compatibility report and waits for explicit human
confirmation (`YES` or equivalent) before writing a single record to the instance.

This extends the approval-before-write principle in ADR-097 to bulk operations:
the whole deployment plan is the approval artefact.

**Phase 3 — Deploy**  
The agent deploys compatible records in a fixed dependency order:

```
fields (Bucket A)
  → view field placements simple (Bucket A)
  → security groups (Bucket B)
  → access rights + record rules (Bucket B)
  → email templates (Bucket B)
  → server actions (Bucket B)
  → view extensions complex XPath (Bucket B)
  → window actions + menus (Bucket B)
  → automated actions (Bucket B, last — avoids mid-deployment triggers)
  → scheduled crons (Bucket B, always INACTIVE)
  → filters (Bucket B or JSON-RPC)
```

Scheduled crons are always created inactive regardless of what the module specifies.
The consultant enables them after user-acceptance testing.

### New tools

Two new tools are required (details in `new-tools.md`):

| Tool | Permission | Purpose |
|---|---|---|
| `module_list_files` | `module_read` | List all file paths in the uploaded module ZIP |
| `module_read_file` | `module_read` | Return the text content of one file |

A new `module_read` permission is registered (default: false, must be explicitly
enabled per task).

### Verification pass

After deployment, the agent runs `odoo_search_records` on a sample of deployed
records (`ir.model.fields`, `base.automation`, `ir.ui.view`) to confirm each
exists and is active. This extends ADR-094's verification principle to bulk migrations.

### Plan schema

A new Zod schema `moduleMigratePlanSchema` is added to `plan-schema.ts`.
It includes `bucketA`, `bucketB`, `bucketC` arrays and a `requiresBrowser` boolean.
See `plan-schema.md` for the full definition.

---

## What stays the same

- The `odoo_online` adapter is unchanged; this task kind runs on top of it.
- The browser tools from ADR-087/ADR-090 are reused without modification.
- The `odoo_create_field` and `odoo_add_field_to_view` tools are reused without modification.
- The PII filter and AI data boundary (ADR-020) apply to module file content exactly
  as they do to repository content: it is DATA, fenced as untrusted.

---

## Consequences

- Consultants can migrate a standard Odoo module to Odoo Online through Cartenz without
  writing a bespoke deployment script.
- The classification rules (Bucket A/B/C) encode knowledge about the Odoo Online
  customization surface that is currently implicit. Making them explicit makes them
  auditable and updatable as the surface changes.
- Method overrides and custom controllers remain out of scope; this ADR does not change
  the Odoo Online customization boundary.
- The portal needs a new upload endpoint and a UI entry point. This is tracked separately;
  the backend can be exercised via API before the UI ships.

---

## Retirement condition

When Odoo Online exposes a first-party module installation API beyond Studio's RPC surface,
this task kind is superseded. Until then it is the product's answer to the migration problem
for the customization surface that actually exists.
