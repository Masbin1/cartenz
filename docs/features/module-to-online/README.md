# Feature: Module → Odoo Online Migration

**Status:** Specification complete, not yet implemented  
**ADR:** ADR-098 (see `adr/ADR-098-module-to-online-migration.md`)  
**Execution mode:** `odoo_online` only  

---

## What this feature does

A consultant uploads a standard Odoo custom module (ZIP or folder path).  
Cartenz analyses every file, classifies each component by what the Odoo Online
customization surface can accept, produces a compatibility report, and — after
the consultant confirms — deploys the compatible parts directly to the connected
Odoo Online instance.

This eliminates the need to write a bespoke deployment script (the pattern
Plastic Bank used with `expense_copy.py`).

---

## Proof of concept

The `pb_expense_golive` module in the Plastic Bank project was reverse-engineered
from that bespoke script.  It has 14 custom fields, 16 automated actions, 5 crons,
4 email templates, 2 menus, 2 security groups, 2 access rules, 2 record rules,
16 view extensions and 2 filters.

The compatibility analysis done by hand on that module is the basis for the
classification rules in this spec.  Every item was deployable to Odoo Online;
none fell into Bucket C (not deployable).

---

## Files in this folder — read order for the implementing agent

| File | What it contains |
|---|---|
| `README.md` | This file — start here |
| `ADR-098-module-to-online-migration.md` | Architecture decision: why, what, consequences |
| `system-prompt.md` | The full system prompt text for the `module_migrate` task kind |
| `compatibility-matrix.md` | Classification rules: what goes in Bucket A, B or C |
| `plan-schema.md` | New Zod schema (`moduleMigratePlanSchema`) + example plan JSON |
| `new-tools.md` | Two new tools to build (`module_list_files`, `module_read_file`) |
| `integration-checklist.md` | Every file that needs to change, in dependency order |

---

## Quick architecture summary

```
User uploads module ZIP
        │
        ▼
Phase 1 — Analyze   (agent reads every .py and .xml via module_list_files + module_read_file)
        │            classifies each component → Bucket A, B or C
        ▼
Phase 2 — Report    (compatibility report printed, agent WAITS for explicit YES)
        │
        ▼
Phase 3 — Deploy    (fixed order: fields → views → groups → access →
        │            templates → server actions → views complex → menus →
        │            automations → crons → filters)
        ▼
Verification        (odoo_search_records to confirm each record exists)
```

**Bucket A** — JSON-RPC direct (`odoo_create_field`, `odoo_add_field_to_view`)  
**Bucket B** — Browser via Settings > Technical (`browser_navigate` + `browser_*`)  
**Bucket C** — Blocked, Python server required (method overrides, controllers, PDF reports)  

---

## What is NOT in scope

- Method overrides on `_inherit` models (redefining `write`, `create`, `_onchange_*` etc.)
- Custom controllers (`@http.route`)
- QWeb PDF reports (`ir.actions.report`)
- New models whose `_name` does not begin with `x_`
- Import of non-standard Python libraries

These are listed in Bucket C in the compatibility report so the consultant knows
what to handle separately.
