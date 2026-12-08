import { z } from 'zod';

/**
 * The schema a model must satisfy to produce a plan (ADR-020).
 *
 * This is the contract between the model and the platform, and it is deliberately
 * strict. A plan is what a human approves and what the implementation step then
 * applies, so a malformed one must fail at generation rather than halfway through
 * being carried out.
 *
 * Bounds are on every field. They are not defensive clutter: a model asked for a
 * plan can return forty steps or a ten-thousand-character summary, and a plan that
 * cannot be read is a plan that gets approved without being read.
 */

export const planStepSchema = z.object({
  order: z.number().int().min(1).max(20),
  title: z.string().min(3).max(200).describe('A short imperative title for the step.'),
  detail: z
    .string()
    .min(10)
    .max(1000)
    .describe('What to do, naming the specific file and symbol involved.'),
});

export const plannedFileChangeSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(1024)
    .describe(
      'Path relative to the repository root. Must be a file you have read, or a new file in a module that exists.',
    ),
  change: z.enum(['added', 'modified', 'deleted']),
  reason: z.string().min(5).max(500).describe('Why this file changes.'),
});

export const implementationPlanSchema = z.object({
  summary: z
    .string()
    .min(20)
    .max(1000)
    .describe(
      'What the change does and where, in two or three sentences. Name the Odoo model and the module.',
    ),
  odooVersion: z
    .string()
    .max(20)
    .nullable()
    .describe('The Odoo series the repository targets, or null if it could not be determined.'),
  steps: z.array(planStepSchema).min(1).max(12),
  /**
   * `min(0)`, deliberately (git-pull feature).
   *
   * A request that is purely a git operation - "pull the latest changes" - has
   * no file to name. Requiring at least one here is what forced a model asked
   * for exactly that to invent a placeholder file and a fabricated reason for
   * it, which a person then approved and the implementation model correctly
   * refused to write. Empty is the honest answer for a plan with nothing to
   * change on disk.
   */
  filesToModify: z.array(plannedFileChangeSchema).min(0).max(20),
  /**
   * What the task delivers (ADR-083).
   *
   * Two requests look identical on disk and differ only in what the person wants
   * done with the branch: a change (the platform commits the files above) and
   * "push what is already committed here" (nothing to author, the commits exist).
   * Without this field the second one had no path at all - a clean tree completed
   * the task with "nothing to commit or push", which reads like success and
   * delivers nothing.
   *
   * `commit` is the default so an older plan, or a planner that omits the field,
   * keeps the behaviour it had; a push of pre-existing commits is never inferred
   * from a clean tree alone.
   */
  delivery: z
    .enum(['commit', 'push_existing'])
    .default('commit')
    .describe(
      "'commit' when this task changes files and the platform commits them. " +
        "'push_existing' when the request only sends commits that are already on the branch: " +
        'filesToModify stays empty, nothing is committed, and the push delivers the existing tip.',
    ),
  validation: z
    .array(z.string().max(100))
    .min(1)
    .max(10)
    .describe('The validation tools to run, by name.'),
  risks: z
    .array(z.string().min(5).max(500))
    .max(12)
    .describe(
      'What could go wrong, or what the reviewer should check. Be specific to this repository rather than generic.',
    ),
});

export type ModelImplementationPlan = z.infer<typeof implementationPlanSchema>;

/**
 * The plan schema for a mode with no filesystem (ADR-028).
 *
 * `filesToModify` and `validation` are removed rather than relaxed, because an
 * Odoo Online change modifies no file and runs no repository test: asked for at
 * least one of each, a model invents both, and a person then approves a plan
 * naming files that do not exist. The steps carry the whole of the plan here, and
 * the platform fills the two fields with empty arrays so the persisted plan keeps
 * one shape across every mode.
 */
export const odooOnlinePlanSchema = implementationPlanSchema
  .omit({
    filesToModify: true,
    validation: true,
    delivery: true,
  })
  .extend({
    /**
     * True when the request only asks to look something up or explain it - an
     * investigation, a count, "why is this 0?" - and nothing on the instance
     * is to be created or changed. The Odoo Online counterpart of a
     * repository plan's empty `filesToModify` (ADR-096 follow-up): without it
     * a correct read-only answer was failed as "changed nothing on the
     * instance", after the whole plan-and-implement cost had been paid.
     */
    readOnly: z
      .boolean()
      .default(false)
      .describe(
        'true when the request only reads or explains (no record, field, model or view is ' +
          'created or changed); false when anything on the instance is to change.',
      ),
  });
