# Compatibility Matrix — Module to Odoo Online

The agent uses these rules in Phase 1 to classify every component in the uploaded module.

The three buckets map directly to `migrationItemSchema.bucket` in the plan schema.

---

## Bucket A — JSON-RPC direct deploy

Deploy using the existing `odoo_create_field` and `odoo_add_field_to_view` tools.
No browser required.

| Python / XML construct | Odoo record | Tool | Rule |
|---|---|---|---|
| `fields.Selection` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | Pass selection options as `options` array |
| `fields.Boolean` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | |
| `fields.Integer` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | |
| `fields.Char` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | |
| `fields.Text` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | |
| `fields.Float` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | |
| `fields.Date` / `fields.Datetime` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | |
| `fields.Many2one` with `x_` prefix | `ir.model.fields` | `odoo_create_field` | Pass `relation` |
| Compute field: `for rec in self: rec['x_field'] = ...` using only `rec.fieldname` and standard Python builtins | `ir.model.fields` | `odoo_create_field` with `compute=` | Paste the method body verbatim as the compute string |
| View extension: `position="after"` or `position="inside"` on a `<field name="...">` element | `ir.ui.view` | `odoo_add_field_to_view` | Only if the target is an existing field element |

### Bucket A — disqualifiers

A field or view that meets the above pattern is **not** Bucket A if:

- The compute method calls `self.env`, `self.search()`, `self.env.ref()`, or any external import
- The view XPath targets anything other than a field element (e.g. `//sheet`, `//header`, `//notebook`)
- The view uses `position="replace"` or `position="attributes"`

---

## Bucket B — Browser deploy via Settings > Technical

Deploy by navigating the signed-in browser session. The agent calls `browser_navigate`
to reach each section, then `browser_snapshot` / `browser_click` / `browser_type` to fill
in the form.

| Record type | Navigation path | Notes |
|---|---|---|
| `base.automation` | Settings > Technical > Automation > Automated Actions | Create last — avoids mid-deployment triggers |
| `ir.cron` | Settings > Technical > Automation > Scheduled Actions | Always set Active = No |
| `mail.template` | Settings > Technical > Email > Templates | No dependency on later steps |
| `ir.actions.server` | Settings > Technical > Actions > Server Actions | Create before views that contain `<button name="[action_id]">` |
| `ir.actions.act_window` | Settings > Technical > User Interface > Actions > Window Actions | Create before menus |
| `ir.ui.menu` | Settings > Technical > User Interface > Menu Items | Depends on window action id |
| `res.groups` | Settings > Technical > Users & Companies > Groups | Create before access rights |
| `ir.model.access` | Settings > Technical > Security > Access Rights | Depends on group |
| `ir.rule` | Settings > Technical > Security > Record Rules | Depends on group |
| `ir.filters` | Settings > Technical > User Interface > Filters | Can also use `odoo_create_records` |
| `ir.ui.view` with complex XPath | Settings > Technical > User Interface > Views | See "complex" definition below |
| `mail.activity.plan.template` | Settings > Technical > Email > Activity Plans | |

### "Complex XPath" definition

A view extension is **complex** (Bucket B) when its `arch_db` uses any of:

- `position="replace"` — replaces an existing element
- `position="attributes"` — sets or changes an attribute (e.g. `required`, `options`)
- `position="move"` — moves an existing element
- Deletion of existing nodes (`<xpath expr="..." position="replace"/>` with empty body)
- Insertion inside a non-field node: `//sheet`, `//header`, `//notebook`, `//group`,
  `//page`, `//list`, `//tree`
- Inheritance through a QWeb key (`type="qweb"`, targets email templates)

### URL substitution (Bucket B views and automations)

If the module was developed on a staging instance, its `arch_db` and Python code blocks
may contain hardcoded staging URLs (e.g. `https://staging-company.odoo.com/odoo/documents/...`).

Before creating each view or server action, replace any such URL with the production
URL from `web.base.url` (`ir.config_parameter`). Read it once with `odoo_search_records`
and reuse the value for all subsequent records.

---

## Bucket C — Not deployable (Python server required)

Report each item and suggest a workaround where one exists.

| Construct | Reason | Suggested workaround |
|---|---|---|
| Method override on `_inherit` model: `def write(self, vals)`, `def create(self, vals)`, `def _onchange_x(self)`, `def _compute_y(self)` etc. | Server-side Python only; Odoo Online sandbox does not allow arbitrary method redefinition | Re-implement the logic as a `base.automation` rule with an equivalent trigger and Python code block (Bucket B) if the behaviour can be expressed that way |
| New model with `_name` not starting with `x_` | Odoo Online's Studio naming convention requires `x_` prefix for custom models | Create the model via `odoo_create_model` with an `x_` name, then map field names accordingly |
| `import` of a non-standard library | Odoo Online sandbox disallows arbitrary Python imports | Rewrite the logic without the import, or move to a compute string with only allowed builtins |
| `@http.route` controller | No web controller surface on Odoo Online | Cannot be migrated; document as a known gap |
| `ir.actions.report` QWeb PDF report | Requires Wkhtmltopdf on the server | Cannot be migrated; use a third-party PDF tool or Odoo's built-in reporting features |
| `ir.model.fields.selection` rows on base Odoo models added via data XML | Modifying selection fields on non-`x_` models is restricted | Manual: add via Settings > Technical if the field still accepts custom values, else restructure as a separate `x_` field |

---

## Allowed imports in compute strings (Bucket A)

A compute method is Bucket A only if its body uses nothing outside:

```python
# stdlib — allowed
import datetime
import json
import re
import math
import base64
import logging
import collections
import itertools

# Odoo — allowed
from odoo.exceptions import UserError, ValidationError
import odoo.fields
```

Any other import, including `from odoo.tools import ...`, moves the field to Bucket C.

---

## Worked example — `pb_expense_golive`

The Plastic Bank expense module that proved this classification:

| Count | Bucket | Record types |
|---|---|---|
| 14 | A | `ir.model.fields` (8 on hr.expense, 2 on res.company, 2 on product.template, 2 on res.company) |
| 8 | A | `ir.ui.view` simple field placements |
| 1 | B | `res.groups` |
| 2 | B | `ir.model.access` |
| 2 | B | `ir.rule` |
| 4 | B | `mail.template` |
| 8 | B | `ir.actions.server` |
| 8 | B | `ir.ui.view` complex XPath |
| 2 | B | `ir.actions.act_window` + `ir.ui.menu` |
| 16 | B | `base.automation` |
| 5 | B | `ir.cron` |
| 2 | B | `ir.filters` |
| 1 | B | `mail.activity.plan.template` |
| **0** | **C** | **Nothing fell into Bucket C** |
