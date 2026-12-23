# Integration Checklist

Every file that needs to change to wire up the `module_migrate` feature,
in dependency order. Each item depends on the ones above it.

The agent implementing this feature should:
1. Read this file first to understand the full scope.
2. Read each source file listed before modifying it.
3. Work top to bottom — do not skip a step or reorder them.

---

## Step 1 — New permission

**File:** `backend/src/core/authz/agent-permissions.ts`

Add `module_read` to the permission enum/constant and its metadata.
See `new-tools.md → New permission` for the exact object to add.

This must exist before any tool can declare `permission: 'module_read'`.

---

## Step 2 — Tool schemas

**File:** `backend/src/agent/tools/tool-schemas.ts`

Add two schema constants:

```typescript
export const ODOO_MODULE_LIST_FILES_SCHEMA = { ... }  // see new-tools.md
export const ODOO_MODULE_READ_FILE_SCHEMA  = { ... }  // see new-tools.md
```

---

## Step 3 — New tools file

**File:** `backend/src/agent/tools/real/module.tools.ts` *(new file)*

Create `ModuleTools` as an `@Injectable()` class following the same pattern as
`OdooOnlineTools`. It needs:

- Constructor: inject a `ModuleZipStore` service (or equivalent) that can retrieve
  the ZIP for a given task id.
- `get definitions()`: returns `[this.listFiles, this.readFile]`
- Two `ToolDefinition` instances: `module_list_files` and `module_read_file`

For the ZIP store: the simplest initial implementation stores the ZIP on the local
filesystem keyed by task id, cleaned up on task completion. An S3-backed version
can be substituted later without changing the tool interface.

---

## Step 4 — Plan schema addition

**File:** `backend/src/agent/orchestration/plan-schema.ts`

Add `migrationItemSchema` and `moduleMigratePlanSchema` after `odooOnlinePlanSchema`.
Export `MigrationItem` and `ModuleMigratePlan` types.

See `plan-schema.md` for the exact Zod definitions.

---

## Step 5 — System prompt function

**File:** `backend/src/agent/model/prompt-assembly.ts`

Add `buildModuleMigrateSystemPrompt(context)` as a **standalone function**.
Do not modify `buildSystemPrompt` or `buildOdooOnlineSystemPrompt`.

The function signature:

```typescript
export function buildModuleMigrateSystemPrompt(context: {
  readonly projectName: string;
  readonly projectBrief?: string | null;
  readonly odooVersion: string | null;
  readonly grantedTools: readonly string[];
}): string
```

The prompt text is in `system-prompt.md`, sections 1–5. Join sections with `\n\n`.

---

## Step 6 — Task kind classifier

**File:** `backend/src/agent/orchestration/task-kind-classifier.ts`

Add `'module_migrate'` to the task kind type/enum.

Add keyword detection for the new kind. Trigger phrases (case-insensitive):

```
"migrate module"
"deploy module"
"convert module to online"
"module to odoo online"
"install module online"
"port module"
"migrate ke odoo online"       // Indonesian
"deploy ke odoo online"        // Indonesian
"modul ke odoo online"         // Indonesian
```

**Important:** Refuse with a clear error if `executionMode !== 'odoo_online'`:

```
This task kind is only available for Odoo Online projects.
For Odoo.sh or on-premise projects, install the module directly on the server.
```

---

## Step 7 — Register ModuleTools in the NestJS module

**File:** `backend/src/agent/agent.module.ts`

Add `ModuleTools` to `providers` and add its definitions to whatever `ToolRegistry`
registration pattern exists for the other tool classes.

---

## Step 8 — Wire into the planner

**File:** `backend/src/agent/orchestration/model-agent-planner.ts`

In the `OdooOnlinePlanningInput` handling (or wherever `odoo_online` mode dispatches):

```typescript
if (taskKind === 'module_migrate') {
  systemPrompt = buildModuleMigrateSystemPrompt({
    projectName: input.projectName,
    projectBrief: input.projectBrief,
    odooVersion: input.odooVersion,
    grantedTools: [...input.grantedTools, 'module_list_files', 'module_read_file'],
  });
  planSchema = moduleMigratePlanSchema;
  // grant module_read for this task
} else {
  // existing odoo_online path unchanged
}
```

---

## Step 9 — Verification pass

**File:** `backend/src/agent/validation/odoo-validation-runner.ts` (or equivalent)

Add a `validateModuleMigrate` function that runs `odoo_search_records` checks
on the deployed records and collects results, following the same pattern as
the ADR-094 verification pass but scoped to bulk-migration output.

It reads the `bucketA` and `bucketB` arrays from the persisted plan to know
what to verify.

Wire it into `agent-workflow.ts` in the `testing` state for `module_migrate` tasks,
replacing the standard `validateOdooOnline` call.

---

## Step 10 — API endpoint (Phase 6, can ship separately)

**File:** New route in the API layer

```
POST /api/tasks/module-migrate
Content-Type: multipart/form-data

Fields:
  projectId   string   Required
  module      file     Required — .zip file of the Odoo module
```

This endpoint:
1. Validates the ZIP (non-empty, contains a `__manifest__.py`)
2. Stores the ZIP against the new task id
3. Creates the task with `taskKind: 'module_migrate'` and `permission: 'module_read'` enabled
4. Returns the task id

The portal UI for this endpoint is tracked separately.
The backend endpoint itself can be tested with `curl -F module=@pb_expense_golive.zip ...`
before the UI ships.

---

## Checklist summary

```
[ ] agent-permissions.ts         — add module_read permission
[ ] tool-schemas.ts              — add ODOO_MODULE_LIST_FILES_SCHEMA, ODOO_MODULE_READ_FILE_SCHEMA
[ ] module.tools.ts (new)        — ModuleTools with module_list_files + module_read_file
[ ] plan-schema.ts               — add migrationItemSchema + moduleMigratePlanSchema
[ ] prompt-assembly.ts           — add buildModuleMigrateSystemPrompt
[ ] task-kind-classifier.ts      — add 'module_migrate' kind with keyword triggers
[ ] agent.module.ts              — register ModuleTools
[ ] model-agent-planner.ts       — dispatch to new schema + prompt for module_migrate
[ ] odoo-validation-runner.ts    — add validateModuleMigrate
[ ] agent-workflow.ts            — wire validateModuleMigrate into testing state
[ ] API endpoint (Phase 6)       — POST /api/tasks/module-migrate upload endpoint
[ ] Portal UI (Phase 6)          — Upload button + task creation flow
```

---

## Tests to write

For each new piece, follow the existing `*.spec.ts` pattern in the same directory:

| File | What to test |
|---|---|
| `module.tools.spec.ts` | `module_list_files` returns correct directory tree; `module_read_file` returns content; path traversal is refused; binary files are refused; missing file returns clear error |
| `plan-schema.spec.ts` addition | `moduleMigratePlanSchema` accepts the example plan from `plan-schema.md`; rejects a plan with no bucketA/B/C arrays |
| `task-kind-classifier.spec.ts` addition | Each keyword phrase triggers `module_migrate`; non-odoo_online mode returns refusal; unrelated prompts do not trigger it |
| `prompt-assembly.spec.ts` addition | `buildModuleMigrateSystemPrompt` includes all five sections; context values are interpolated; granted tools list appears |
