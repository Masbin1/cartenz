# New Tools — `module_list_files` and `module_read_file`

Two new tools are required for the `module_migrate` task kind.
All other operations (field creation, view creation, browser navigation) reuse existing tools.

---

## Where to put them

Create `backend/src/agent/tools/real/module.tools.ts`.

Register `ModuleTools` in `agent.module.ts` and add both tool definitions to `ToolRegistry`.

---

## `module_list_files`

```typescript
/**
 * Lists every file path in the uploaded module ZIP, relative to the module root.
 *
 * Returns paths grouped by directory so the agent can decide which files to read.
 * Called once at the start of Phase 1 — before any odoo_* or browser_* call.
 */
const moduleListFiles: ToolDefinition<Record<string, never>> = {
  name: 'module_list_files',
  description:
    'List every file in the uploaded Odoo module. ' +
    'Returns paths relative to the module root, grouped by directory. ' +
    'Call this once at the start to decide which files to read.',
  permission: 'module_read',
  modes: ['odoo_online'],
  leavesPlatform: false,
  simulated: false,
  parameters: ODOO_MODULE_LIST_FILES_SCHEMA,  // {} — no inputs
  availableToModel: true,
  validate: () => null,
  execute: async (_input, context) => {
    // Implementation: unzip the module ZIP stored against context.taskId,
    // return { directories: { [dir: string]: string[] } }
  },
};
```

### Schema (`tool-schemas.ts` addition)

```typescript
export const ODOO_MODULE_LIST_FILES_SCHEMA = {
  type: 'object' as const,
  properties: {},
  required: [],
  additionalProperties: false,
};
```

### Return shape

```json
{
  "moduleRoot": "pb_expense_golive",
  "totalFiles": 21,
  "directories": {
    ".": ["__init__.py", "__manifest__.py", "README.md"],
    "models": ["__init__.py", "hr_expense.py", "hr_expense_sheet.py", "hr_employee.py", "product_template.py", "res_company.py"],
    "views": ["hr_expense_views.xml", "hr_expense_sheet_views.xml", "hr_employee_views.xml", "product_product_views.xml", "res_company_views.xml", "menus.xml"],
    "security": ["ir_groups.xml", "ir_model_access.xml", "ir_rule.xml"],
    "data": ["ir_cron.xml", "ir_filters.xml", "mail_activity_plan_template.xml"],
    "email_templates": ["mail_template.xml"]
  }
}
```

---

## `module_read_file`

```typescript
/**
 * Returns the full text content of one file from the uploaded module ZIP.
 *
 * Max 100 KB per call. Binary files are refused with a clear error.
 * Called repeatedly in Phase 1 to read .py and .xml files.
 */
const moduleReadFile: ToolDefinition<{ path: string }> = {
  name: 'module_read_file',
  description:
    'Read the text content of one file from the uploaded Odoo module. ' +
    'Use the path exactly as returned by module_list_files. ' +
    'Binary files are refused. Max 100 KB per call.',
  permission: 'module_read',
  modes: ['odoo_online'],
  leavesPlatform: false,
  simulated: false,
  parameters: ODOO_MODULE_READ_FILE_SCHEMA,
  availableToModel: true,
  validate: (input) => {
    if (!input.path || input.path.includes('..')) return 'path must be relative and must not traverse upward';
    return null;
  },
  execute: async (input, context) => {
    // Implementation: read the file at input.path from the module ZIP
    // stored against context.taskId
    // Return { path, sizeBytes, content }
  },
};
```

### Schema (`tool-schemas.ts` addition)

```typescript
export const ODOO_MODULE_READ_FILE_SCHEMA = {
  type: 'object' as const,
  properties: {
    path: {
      type: 'string',
      description: 'File path relative to the module root, as returned by module_list_files',
      maxLength: 512,
    },
  },
  required: ['path'],
  additionalProperties: false,
};
```

### Return shape

```json
{
  "path": "models/hr_expense.py",
  "sizeBytes": 1842,
  "content": "# -*- coding: utf-8 -*-\nfrom odoo import fields, models\n\nclass HrExpense(models.Model):\n    _inherit = 'hr.expense'\n    ..."
}
```

### Error responses

| Condition | Error message |
|---|---|
| File not found | `File not found: models/nonexistent.py` |
| Binary file | `Cannot read binary file: static/icon.png. Only text files are supported.` |
| File too large | `File too large: data/large.json (245 KB). Maximum is 100 KB per call.` |
| Path traversal | `Invalid path: paths must not contain '..'` |

---

## New permission

Add to `backend/src/core/authz/agent-permissions.ts`:

```typescript
module_read: {
  label: 'Read uploaded module files',
  description:
    'Grants the agent read access to the files inside the module ZIP uploaded ' +
    'with this task. No writes. Only valid in odoo_online mode.',
  defaultValue: false,          // must be explicitly enabled per task
  modes: ['odoo_online'],
},
```

This permission is enabled automatically when a task is created with
`taskKind: 'module_migrate'`. It is not user-settable in the project settings panel.

---

## Module ZIP storage

The module ZIP is uploaded with the task through a new API endpoint:

```
POST /api/tasks/module-migrate
Content-Type: multipart/form-data

Fields:
  projectId   string   The Cartenz project id
  module      file     The .zip file (or the agent can receive a path string
                       pointing to a module folder on the on-host filesystem
                       for on-premise projects — not in scope for this spec)
```

The ZIP is stored temporarily (keyed by task id) and deleted when the task
completes or expires. The two new tools read from this stored ZIP.

The portal UI for this endpoint is a Phase 6 deliverable and is tracked
separately. The endpoint itself can be exercised via API before the UI ships.

---

## Existing tools reused — no changes needed

| Tool | Used in Phase | Purpose |
|---|---|---|
| `odoo_list_fields` | 3, Step 1 | Pre-flight: skip fields that already exist |
| `odoo_create_field` | 3, Step 1 | Create Bucket A fields |
| `odoo_add_field_to_view` | 3, Step 2 | Create Bucket A simple view placements |
| `odoo_search_records` | Verification | Confirm deployed records exist |
| `browser_navigate` | 3, Steps 3–11 | Navigate Settings > Technical |
| `browser_snapshot` | 3, Steps 3–11 | Read the current screen state |
| `browser_click` | 3, Steps 3–11 | Click buttons and form controls |
| `browser_type` | 3, Steps 3–11 | Enter values into form fields |
| `odoo_create_records` | 3, Step 11 | Alternative path for ir.filters |
