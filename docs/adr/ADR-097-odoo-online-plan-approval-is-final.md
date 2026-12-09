# ADR-097: On Odoo Online, the plan approval is the only approval — no confirmation step inside a plan

- Status: Proposed
- Date: 9 December 2026
- Milestone: Phase 5 (connected-server estate)
- Builds on: ADR-028 (Odoo Online execution), ADR-081 (settlement reply), ADR-092 (prior progress)

## Context

task_926528 and task_986962 (vania-dev2, `vif_sales_incentive` carry forward)
both failed with "The agent reported completion but changed nothing on the
Odoo Online instance." Neither was a tool or platform error. In task_986962
the planner wrote step 7 "Minta persetujuan angka sebelum menulis": present
the values and write only after the person agrees. The plan was approved; the
implementer read the instance, calculated every value, reached step 7, and
ended its run asking the person to reply "setuju".

An implementation run cannot wait for a chat reply. Only a tool-level
approval suspends a task (`callTool` → `waiting_approval`). A model that stops
talking has finished, so `implementOdooOnline` saw zero changing tool calls on
a non-read-only plan and failed the task. The calculated values existed only
in an `agent_task_events` reasoning row; the task's `answer` held only the
generic failure.

## Decision

1. **The planner is told the plan approval is the only approval.** The Odoo
   Online planning instruction forbids a step that asks the person to confirm,
   approve or reply before writing. When values must be reviewed before they
   are written, the plan is `readOnly: true` (calculate and answer); the write
   is a follow-up request. Open choices go into the risks with the default the
   implementer will apply.
2. **The implementer is told the approval is its go-ahead.** The Odoo Online
   implementation instruction states that the approval is final, that stopping
   to ask ends the task as failed, and that an open choice takes the default
   named in the risks (or the most conservative one) and is reported.
3. **A run that changed nothing keeps its summary.** Before the "changed
   nothing" failure, the implementer's summary is saved as the task's answer.
   The settlement report (ADR-081) uses the stored answer as its body, so the
   person sees the work done and the failure together, and can re-prompt from
   it. The task still fails: the tool log, not the summary, decides.

## Consequences

- A plan that would have asked mid-run now either writes on approval or is
  planned read-only. The person reviews values in the read-only answer, then
  asks for the write explicitly.
- No new task state or approval type. A genuine mid-run confirmation would
  need a new approval action and a resumption path; not adopted.
- Prompt rules are not enforcement: a model may still stop early. Decision 3
  makes that case recoverable rather than silent.
- Guarded by `odoo-online-no-midrun-confirmation.spec.ts` (source-pattern).
