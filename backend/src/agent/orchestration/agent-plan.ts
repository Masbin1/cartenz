/**
 * The structured implementation plan the agent produces in the planning state and
 * the user approves before anything is implemented.
 *
 * Persisted on the task rather than only narrated in the conversation, so the
 * approval is against a definite artefact and the same plan can be re-read after
 * the fact.
 */
export interface ImplementationPlan {
  readonly summary: string;
  readonly odooVersion: string | null;
  readonly steps: readonly PlanStep[];
  readonly filesToModify: readonly PlannedFileChange[];
  /**
   * What the task delivers (ADR-083): `commit` when it changes files, or
   * `push_existing` when the request only sends commits already on the branch.
   *
   * Optional on the type as well as defaulted in the schema: a plan persisted
   * before this existed has no field, and `undefined` must keep the old behaviour
   * rather than read as "not a commit".
   */
  readonly delivery?: 'commit' | 'push_existing';
  readonly validation: readonly string[];
  readonly risks: readonly string[];
  /**
   * Odoo Online only: the plan changes nothing on the instance (an
   * investigation or an explanation). Optional so plans persisted before it
   * existed keep the strict "must change something" rule.
   */
  readonly readOnly?: boolean;
  /** True while the plan is produced by the mock planner (ADR-013). */
  readonly generatedBy: string;
}

export interface PlanStep {
  readonly order: number;
  readonly title: string;
  readonly detail: string;
}

export interface PlannedFileChange {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted';
  readonly reason: string;
}

/** A file the task reports as modified, as shown in the workspace. */
export interface ModifiedFile {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted';
  readonly summary: string;
  readonly linesAdded: number;
  readonly linesRemoved: number;
}

/** Validation and test outcome recorded on the task. */
export interface TaskTestResults {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly suites: readonly {
    readonly name: string;
    /**
     * `skipped` (ADR-094) is distinct from `failed`: it means the check could
     * not be attempted at all - no permission to read data back, no browser
     * session open - rather than that it was attempted and the result was
     * wrong. Counted into `skipped`, not `failed`, so a task with nothing
     * verifiable is not reported the same as one that is actually broken.
     */
    readonly status: 'passed' | 'failed' | 'skipped';
    readonly detail?: string;
  }[];
  readonly simulated: boolean;
}
