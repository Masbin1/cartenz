# Plan Schema — `moduleMigratePlanSchema`

Add to `backend/src/agent/orchestration/plan-schema.ts`.

---

## New schema definition

```typescript
// Add after odooOnlinePlanSchema in plan-schema.ts

/**
 * Which deployment bucket a module component falls into after Phase 1 analysis.
 */
export const migrationItemSchema = z.object({
  name: z
    .string()
    .max(200)
    .describe('Technical name or XML id of the record, e.g. x_finance_review or LinkedERP Expense: receipts deadline reminder'),
  model: z
    .string()
    .max(100)
    .describe('Odoo model the record lives on, e.g. ir.model.fields or base.automation'),
  bucket: z.enum(['a_json_rpc', 'b_browser', 'c_blocked']),
  reason: z
    .string()
    .max(400)
    .describe(
      'Why this bucket was chosen. Required for b_browser and c_blocked; ' +
        'optional for a_json_rpc (the type alone is usually sufficient).',
    ),
});

/**
 * The plan schema for a module migration task (ADR-098).
 *
 * No `filesToModify` or `validation` — the agent modifies no repository file
 * and runs no repository test. `steps` carry the whole plan.
 *
 * The three bucket arrays are the approval artefact: the person reviews them,
 * approves, and Phase 3 follows them exactly.
 */
export const moduleMigratePlanSchema = z.object({
  summary: z
    .string()
    .min(20)
    .max(1000)
    .describe(
      'What the module does and which Odoo models it touches, in two or three sentences.',
    ),
  odooVersion: z.string().max(20).nullable(),
  moduleVersion: z
    .string()
    .max(20)
    .nullable()
    .describe("The version key from __manifest__.py, or null if not found."),

  steps: z.array(planStepSchema).min(1).max(20), // reuses existing planStepSchema

  /** All components deployable via JSON-RPC — deployed first. */
  bucketA: z.array(migrationItemSchema).describe(
    'Components deployed via odoo_create_field or odoo_add_field_to_view.',
  ),

  /** All components deployable via browser navigation to Settings > Technical. */
  bucketB: z.array(migrationItemSchema).describe(
    'Components deployed via browser_navigate + browser_* tools.',
  ),

  /** All components that require a Python server and cannot be deployed. */
  bucketC: z.array(migrationItemSchema).describe(
    'Components listed for the customer only. The agent does not attempt to deploy these.',
  ),

  /**
   * True when bucketB is non-empty and no browser session is currently open.
   * The plan is still approved, but the agent asks the person to open the
   * Browser panel before Phase 3 begins.
   */
  requiresBrowser: z.boolean(),

  risks: z
    .array(z.string().min(5).max(500))
    .max(10)
    .describe(
      'What could go wrong. Specific to this module — not generic Odoo advice.',
    ),
});

export type MigrationItem = z.infer<typeof migrationItemSchema>;
export type ModuleMigratePlan = z.infer<typeof moduleMigratePlanSchema>;
```

---

## Export update

Add to the existing exports at the bottom of `plan-schema.ts`:

```typescript
export type { MigrationItem, ModuleMigratePlan };
```

---

## Example plan JSON

This is what the model should produce for the `pb_expense_golive` module:

```json
{
  "summary": "Plastic Bank expense Finance-review workflow. Adds a Finance Review selection field and four related fields to hr.expense, six deadline/reminder fields to res.company, and two manager-approval fields to product.template. Includes 16 automated actions covering the Finance ↔ Manager ↔ Employee notification cycle, 5 scheduled crons (inactive), 4 email templates, 2 configuration menus, and 2 security records.",
  "odooVersion": "18.0",
  "moduleVersion": "18.0.1.0.0",
  "steps": [
    {
      "order": 1,
      "title": "Create 14 custom fields",
      "detail": "odoo_create_field for each x_ field: 8 on hr.expense, 2 on product.template, 4 on res.company. Check odoo_list_fields first on each model to skip any that already exist."
    },
    {
      "order": 2,
      "title": "Create 8 simple view extensions",
      "detail": "odoo_add_field_to_view for the field placements on hr.expense.view.form and product.product.expense.form that use position=after on a field element."
    },
    {
      "order": 3,
      "title": "Create security group via browser",
      "detail": "Settings > Technical > Users & Companies > Groups. Create 'Expense deadlines admin' group."
    },
    {
      "order": 4,
      "title": "Create 2 access rights and 2 record rules via browser",
      "detail": "Settings > Technical > Security. Access rights first (depend on group), then record rules. One rule created inactive."
    },
    {
      "order": 5,
      "title": "Create 4 email templates via browser",
      "detail": "Settings > Technical > Email > Templates. Recipients use Jinja2 ctx.get() pattern — paste body HTML verbatim."
    },
    {
      "order": 6,
      "title": "Create 8 server actions via browser",
      "detail": "Settings > Technical > Actions > Server Actions. Must be created before views: views contain <button name=[server_action_id]> references."
    },
    {
      "order": 7,
      "title": "Create 8 complex view extensions via browser",
      "detail": "Settings > Technical > User Interface > Views. These use position=attributes, position=inside on header/group, and QWeb inheritance — all require the browser. Replace staging URL with production URL from web.base.url."
    },
    {
      "order": 8,
      "title": "Create 2 window actions and 2 menu items via browser",
      "detail": "Settings > Technical > User Interface. Window actions first; menus reference their id via the action field. Parent: Expenses / Configuration."
    },
    {
      "order": 9,
      "title": "Create 16 automated actions via browser",
      "detail": "Settings > Technical > Automation > Automated Actions. Created last to avoid any automation firing while earlier records are still being written. 15 active, 1 inactive as specified in the module."
    },
    {
      "order": 10,
      "title": "Create 5 scheduled crons inactive via browser",
      "detail": "Settings > Technical > Automation > Scheduled Actions. All created with Active = No. Customer enables after user-acceptance testing."
    },
    {
      "order": 11,
      "title": "Create 2 favourite filters and 1 activity plan template",
      "detail": "Filters via odoo_create_records on ir.filters. Activity plan template via browser: Settings > Technical > Email > Activity Plans."
    }
  ],
  "bucketA": [
    {"name": "x_finance_review", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Selection field with x_ prefix on hr.expense"},
    {"name": "x_no_receipt", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Boolean field with x_ prefix"},
    {"name": "x_no_receipt_count", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Computed integer — compute body is a simple search_count loop, no env.ref()"},
    {"name": "x_mgr_preapproval", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Selection field with x_ prefix"},
    {"name": "x_finance_refuse_reason", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Text field with x_ prefix"},
    {"name": "x_manager_refuse_reason", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Text field with x_ prefix"},
    {"name": "x_exp_submit_day", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Integer field on res.company"},
    {"name": "x_exp_approve_day", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Integer field on res.company"},
    {"name": "x_exp_hr_day", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Integer field on res.company"},
    {"name": "x_exp_reminder_lead", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Integer field on res.company"},
    {"name": "x_exp_finance_email", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Char field on res.company"},
    {"name": "x_exp_run_weekday", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Selection field on res.company"},
    {"name": "x_exp_mgr_first", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Boolean field on product.template"},
    {"name": "x_exp_mgr_limit", "model": "ir.model.fields", "bucket": "a_json_rpc", "reason": "Float field on product.template"}
  ],
  "bucketB": [
    {"name": "LinkedERP Expense: Finance Review on the expense form", "model": "ir.ui.view", "bucket": "b_browser", "reason": "XPath inserts a <group> inside //sheet — not a simple field placement"},
    {"name": "LinkedERP Expense: no receipt button and count", "model": "ir.ui.view", "bucket": "b_browser", "reason": "XPath inserts <button> inside //header"},
    {"name": "Expense deadlines admin", "model": "res.groups", "bucket": "b_browser", "reason": "Security group"},
    {"name": "LinkedERP Expense: Finance edits expense approvers", "model": "ir.model.access", "bucket": "b_browser", "reason": "Access right"},
    {"name": "LinkedERP Expense: receipts deadline reminder", "model": "ir.cron", "bucket": "b_browser", "reason": "Scheduled cron with Python code block"},
    {"name": "LinkedERP Expense: resubmission received", "model": "base.automation", "bucket": "b_browser", "reason": "Automation rule with Python code block"}
  ],
  "bucketC": [],
  "requiresBrowser": true,
  "risks": [
    "16 automated actions are created last — if any earlier step fails and an automation references that missing record, the automation will error at runtime rather than at creation time",
    "Cron code blocks reference mail.template by name search rather than XML id; templates must be created (Step 5) before crons are activated",
    "Server action ids in view button name= attributes are instance-specific; the agent resolves these by creating server actions first and noting their new ids before creating views",
    "The module's staging URL (staging-plasticbank.odoo.com) appears in view arch and automation code — must be replaced with the production URL before creation"
  ]
}
```
