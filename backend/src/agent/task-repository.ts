import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { and, asc, desc, eq, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../core/database/database.service';
import { withSequenceRetry } from '../core/database/task-sequence';
import {
  agentActions,
  agentSessions,
  agentTasks,
  approvals,
  projectEnvironments,
  projects,
  taskModuleArchives,
} from '../core/database/schema';
import { AuditService } from '../core/audit/audit.service';
import { AUDIT_EVENTS } from '../core/audit/audit-events';
import { TaskEventPublisher } from '../core/events/task-event-publisher.service';
import { resolveAgentPermissions, type AgentPermission } from '../core/authz/agent-permissions';
import {
  type AgentTaskKind,
  type OdooEdition,
  type ProjectType,
} from '../core/enums';
import { assertTransition, isTerminalStatus, type AgentTaskStatus } from './task-state';
import { executionModeFor, type ExecutionMode } from './executors/execution-mode';
import type { ImplementationPlan, ModifiedFile, TaskTestResults } from './orchestration/agent-plan';
import { GitCredentialsService } from '../modules/settings/git-credentials.service';
import { resolveProjectGitAccess } from './git/project-git-access';
import type { ConversationTurn } from './orchestration/conversation-context';
import type { ProjectHistory, ProjectHistoryTask } from './orchestration/project-history';
import type { PriorAction } from './orchestration/prior-progress';
import { composeTaskReport, reportFactsFromTask, type TaskSettlement } from './orchestration/task-report';

/** Everything a workflow step needs about a task, read in one query. */
export interface TaskExecutionSnapshot {
  readonly taskId: string;
  readonly reference: string;
  readonly projectId: string;
  /** The conversation this task belongs to (ADR-047), when it belongs to one. */
  readonly sessionId: string | null;
  readonly projectName: string;
  /** The latest specification's brief (`description`), when the project has one. */
  readonly projectBrief: string | null;
  readonly projectType: ProjectType;
  /**
   * The execution mode this task runs in, derived from the project type (ADR-028).
   * Null for a project type with no execution surface, such as an `ai_project`.
   */
  readonly executionMode: ExecutionMode | null;
  readonly prompt: string;
  /**
   * Documents attached to the task (ADR-030). Their text is passed to the model
   * as prompt parts; the workflow resolves the ids to text, the snapshot only
   * carries the ids so a later deletion does not change what was submitted.
   */
  readonly attachedDocumentIds: readonly string[];
  /** Which product shape this task is: a development run or a conversation (ADR-029). */
  readonly kind: AgentTaskKind;
  readonly status: AgentTaskStatus;
  readonly branch: string | null;
  /**
   * The commit the change is based on, saved during analysis and used to diff.
   * Null before the task has analysed once, which is how a resumed on-premise
   * task is told apart from a first allocation.
   */
  readonly baseCommit: string | null;
  /**
   * The commit this task has already created, once it has created one.
   *
   * Saved by the commit step. It is what the push is verified against: a push
   * that reported success without putting this commit on the remote is a lost
   * change wearing the costume of a delivered one.
   */
  readonly commitHash: string | null;
  readonly odooVersion: string | null;
  /** The project's Odoo edition (ADR-037). Governs which source the agent reads. */
  readonly odooEdition: OdooEdition;
  readonly repositoryUrl: string | null;
  readonly defaultBranch: string;
  /**
   * Secret reference for the repository credential, taken from the project's
   * first credential-bearing connection. The value is never in the snapshot: the
   * workspace manager unseals it at the moment of the clone (ADR-014).
   */
  readonly credentialRef: string | null;
  /** What that credential is: a token for HTTPS, or an SSH key (ADR-021). */
  readonly credentialKind: 'token' | 'ssh_key';
  /** Recorded host key for the remote, where one is held. */
  readonly sshHostKey: string | null;
  /** The account to present with a token over HTTPS (ADR-059). */
  readonly credentialUsername: string | null;
  /**
   * The environment this task targets, and the branch that is (ADR-021).
   *
   * Separate from `defaultBranch`, which is a repository fact. The target is a
   * choice, and it is never a production environment - task creation refuses that.
   */
  readonly targetBranch: string;
  readonly targetEnvironment: { name: string; kind: string } | null;
  /**
   * For an on-premise project, the selected local custom-module directory
   * (ADR-028). Null for every other mode.
   */
  readonly onPremiseProjectPath: string | null;
  /**
   * For odoo_online: the instance root, from the project's `odoo_api` connection.
   *
   * The URL only. The API key stays sealed and is unsealed by the Odoo tools at
   * the moment they call, so it never enters a snapshot, a prompt or a log.
   */
  readonly odooOnlineUrl: string | null;
  readonly plan: ImplementationPlan | null;
  readonly agentPermissions: Record<AgentPermission, boolean>;
  /** An Odoo module (.zip) was uploaded with this task (ADR-098). */
  readonly hasModule: boolean;
  /** Only on-host models for this project (ADR-055). */
  readonly localProviderOnly: boolean;
  /**
   * User-selected model entry (ADR-057). Null means auto-chain.
   * kind disambiguates row vs combo.
   */
  readonly modelEntryId: string | null;
  readonly modelEntryKind: 'row' | 'combo' | null;
  /** Specific model the user chose; null means use connection default. */
  readonly modelOverride: string | null;
  readonly grantedApprovals: readonly string[];
  /** Action of the approval still awaiting a decision, if any. */
  readonly pendingApproval: string | null;
  /**
   * The most recently decided approval. This is what tells a resumed workflow
   * where to continue from waiting_approval: the plan gate resumes into
   * implementing, the push gate into pushing.
   */
  readonly lastDecision: { readonly action: string; readonly status: string } | null;
}

/**
 * The only writer of agent task status.
 *
 * Concentrating the writes here is what makes the state machine enforceable:
 * `transition` is the sole path, it calls assertTransition, and it appends the
 * transition to the action log and publishes the event in the same call. A caller
 * cannot change a status without the audit trail and the event stream following.
 *
 * The status is re-read inside the same statement that updates it, using a
 * conditional WHERE, so two workers cannot both believe they made the same
 * transition.
 */
@Injectable()
export class TaskRepository {
  private readonly logger = new Logger(TaskRepository.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly events: TaskEventPublisher,
    private readonly audit: AuditService,
    private readonly gitCredentials: GitCredentialsService,
  ) {}

  async snapshot(taskId: string): Promise<TaskExecutionSnapshot> {
    const [row] = await this.database.db
      .select({
        taskId: agentTasks.id,
        reference: agentTasks.reference,
        projectId: agentTasks.projectId,
        sessionId: agentTasks.sessionId,
        createdAt: agentTasks.createdAt,
        projectName: projects.name,
        projectBrief: sql<string | null>`(
          select specification->>'description' from project_specifications
          where project_id = ${projects.id} order by version desc limit 1
        )`,
        prompt: agentTasks.prompt,
        attachedDocumentIds: agentTasks.attachedDocumentIds,
        kind: agentTasks.kind,
        status: agentTasks.status,
        branch: agentTasks.branch,
        baseCommit: agentTasks.baseCommit,
        commitHash: agentTasks.commitHash,
        plan: agentTasks.plan,
        odooVersion: projects.odooVersion,
        odooEdition: projects.odooEdition,
        repositoryUrl: projects.repositoryUrl,
        defaultBranch: projects.defaultBranch,
        projectType: projects.projectType,
        agentPermissions: projects.agentPermissions,
        localProviderOnly: projects.localProviderOnly,
        modelEntryId: agentTasks.modelEntryId,
        modelEntryKind: agentTasks.modelEntryKind,
        modelOverride: agentTasks.modelOverride,
        environmentConfig: projects.environmentConfig,
        environmentId: agentTasks.environmentId,
        gitTransport: projects.gitTransport,
        gitCredentialId: projects.gitCredentialId,
        gitUsername: projects.gitUsername,
      })
      .from(agentTasks)
      .innerJoin(projects, eq(projects.id, agentTasks.projectId))
      .where(eq(agentTasks.id, taskId))
      .limit(1);

    if (!row) throw new NotFoundException(`Task ${taskId} not found`);

    /**
     * The environment this task targets.
     *
     * Recorded on the task at creation, so a change to the project's environments
     * afterwards does not silently redirect a task that is already running.
     */
    // Whether a module was uploaded with this task. A key lookup, not the archive.
    const [moduleRow] = await this.database.db
      .select({ taskId: taskModuleArchives.taskId })
      .from(taskModuleArchives)
      .where(eq(taskModuleArchives.taskId, taskId))
      .limit(1);
    const hasModule = Boolean(moduleRow);

    const [environment] = row.environmentId
      ? await this.database.db
          .select({
            name: projectEnvironments.name,
            branch: projectEnvironments.branch,
            kind: projectEnvironments.kind,
          })
          .from(projectEnvironments)
          .where(eq(projectEnvironments.id, row.environmentId))
          .limit(1)
      : [];

    const allApprovals = await this.database.db
      .select({
        action: approvals.action,
        status: approvals.status,
        decidedAt: approvals.decidedAt,
      })
      .from(approvals)
      .where(eq(approvals.taskId, taskId))
      .orderBy(approvals.requestedAt);

    const granted = allApprovals.filter((entry) => entry.status === 'approved');
    const pending = allApprovals.find((entry) => entry.status === 'pending') ?? null;
    const decided = allApprovals
      .filter((entry) => entry.status !== 'pending' && entry.decidedAt !== null)
      .sort((a, b) => (a.decidedAt as Date).getTime() - (b.decidedAt as Date).getTime());
    const lastDecision = decided.length > 0 ? decided[decided.length - 1] : null;

    // Read once: it decides both the execution mode (ADR-036: an ai_project with
    // a local directory runs on-premise) and is reported to the workspace layer.
    const onPremiseProjectPath = readOnPremisePath(row.environmentConfig);

    /**
     * The URL this task clones from and pushes to, and the credential it
     * presents (ADR-021, ADR-041, ADR-059).
     *
     * Resolved through `resolveProjectGitAccess`, which is the same function the
     * project's long-lived checkout resolves through (ADR-063). One
     * implementation of the three-tier order is the point: two would let a task
     * authenticate as one identity and the checkout as another against the same
     * remote.
     */
    const access = await resolveProjectGitAccess(
      { database: this.database, gitCredentials: this.gitCredentials },
      {
        projectId: row.projectId,
        repositoryUrl: row.repositoryUrl,
        gitCredentialId: row.gitCredentialId,
        gitUsername: row.gitUsername,
        gitTransport: row.gitTransport,
      },
    );

    const repositoryUrl = access.repositoryUrl;

    return {
      taskId: row.taskId,
      reference: row.reference,
      projectId: row.projectId,
      sessionId: row.sessionId ?? null,
      projectName: row.projectName,
      projectBrief: row.projectBrief,
      projectType: row.projectType as ProjectType,
      executionMode: executionModeFor(row.projectType as ProjectType, {
        hasLocalDirectory: onPremiseProjectPath !== null,
        // A connected project with a repository is repo-backed (ADR-050): it
        // clones the branch rather than operating on the local directory.
        hasRepository: repositoryUrl !== null,
      }),
      prompt: row.prompt,
      attachedDocumentIds: row.attachedDocumentIds ?? [],
      kind: row.kind as AgentTaskKind,
      status: row.status as AgentTaskStatus,
      branch: row.branch,
      baseCommit: row.baseCommit,
      commitHash: row.commitHash,
      odooVersion: row.odooVersion,
      odooEdition: row.odooEdition as OdooEdition,
      repositoryUrl,
      defaultBranch: row.defaultBranch,
      credentialRef: access.secretRef,
      /**
       * The kind of the credential actually resolved, not the connection's.
       *
       * A project using the deployment default has no connection to read it
       * from, and defaulting to `token` there is what made an SSH-key project
       * present a token to an SSH remote. The resolver knows which kind it
       * returned; this reports that.
       */
      credentialKind: access.credentialKind,
      sshHostKey: access.sshHostKey,
      credentialUsername: access.credentialUsername,
      targetBranch: environment?.branch ?? row.defaultBranch,
      targetEnvironment: environment
        ? { name: environment.name, kind: environment.kind }
        : null,
      onPremiseProjectPath,
      odooOnlineUrl: readOdooOnlineUrl(access.connectionMetadata),
      plan: (row.plan as ImplementationPlan | null) ?? null,
      // module_read is not a project setting: it is on for exactly the task that
      // carries an uploaded module (ADR-098), and for no other. Derived here, per
      // snapshot, so it cannot leak into another task through the project row.
      agentPermissions: {
        ...resolveAgentPermissions(row.agentPermissions),
        module_read: hasModule,
      },
      hasModule,
      localProviderOnly: row.localProviderOnly,
      modelEntryId: row.modelEntryId ?? null,
      modelEntryKind: (row.modelEntryKind as 'row' | 'combo' | null) ?? null,
      modelOverride: row.modelOverride ?? null,
      grantedApprovals: granted.map((entry) => entry.action),
      pendingApproval: pending?.action ?? null,
      lastDecision: lastDecision
        ? { action: lastDecision.action, status: lastDecision.status }
        : null,
    };
  }

  async currentStatus(taskId: string): Promise<AgentTaskStatus> {
    const [row] = await this.database.db
      .select({ status: agentTasks.status })
      .from(agentTasks)
      .where(eq(agentTasks.id, taskId))
      .limit(1);

    if (!row) throw new NotFoundException(`Task ${taskId} not found`);
    return row.status as AgentTaskStatus;
  }

  /**
   * Moves a task to a new status.
   *
   * The transition is asserted against the state machine first, then applied with
   * a conditional update so that it only lands if the task is still in the state
   * the caller observed. If the update matches no row, another worker or a
   * cancellation moved the task, and the caller is told so rather than
   * proceeding on a stale view.
   */
  async transition(
    taskId: string,
    from: AgentTaskStatus,
    to: AgentTaskStatus,
    options: { message?: string; failureReason?: string } = {},
  ): Promise<boolean> {
    assertTransition(from, to, taskId);

    const patch: Record<string, unknown> = { status: to, updatedAt: new Date() };
    if (to === 'analyzing') patch.startedAt = new Date();
    if (isTerminalStatus(to)) patch.completedAt = new Date();
    if (options.failureReason) patch.failureReason = options.failureReason;
    /**
     * The reply the thread shows (ADR-081).
     *
     * A task that settles gets a reply composed from what it recorded - the
     * model's report, the files git changed, validation, the commit and how it
     * ended - instead of the last status line. Before this a change task's reply
     * was "Branch Staging was pushed to the remote repository at commit
     * 4e389b49." and a failed one had none at all.
     *
     * Composing is best-effort: if the row cannot be read the transition still
     * lands, with the earlier behaviour (`coalesce(answer, message)` on
     * completion) as the fallback. A reply is never worth a stuck task.
     */
    if (to === 'completed' || to === 'failed') {
      const report = await this.composeSettlementReport(taskId, from, to, options);
      // 'keep': a chat's own answer is the reply; the column is not touched.
      if (report === 'keep') {
        // nothing to write
      } else if (report !== null) {
        patch.answer = report;
      } else if (to === 'completed' && options.message) {
        patch.answer = sql`coalesce(${agentTasks.answer}, ${options.message})`;
      }
    }

    const updated = await this.database.db
      .update(agentTasks)
      .set(patch)
      .where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, from)))
      .returning({
        id: agentTasks.id,
        reference: agentTasks.reference,
        projectId: agentTasks.projectId,
      });

    if (updated.length === 0) {
      this.logger.warn(
        `Transition ${from} -> ${to} for task ${taskId} did not apply: the task is no longer in ${from}.`,
      );
      return false;
    }

    const { reference, projectId } = updated[0];

    await this.appendTransition(taskId, from, to);

    await this.events.publish({
      taskId,
      taskReference: reference,
      type: eventTypeForStatus(to),
      status: eventStatusForStatus(to),
      taskStatus: to,
      message: options.message ?? `Task ${reference} is now ${to.replace(/_/g, ' ')}`,
      payload: { from, to, ...(options.failureReason ? { reason: options.failureReason } : {}) },
    });

    await this.audit.record({
      event: auditEventForStatus(to),
      projectId,
      metadata: { taskReference: reference, from, to, reason: options.failureReason },
    });

    return true;
  }

  async savePlan(taskId: string, plan: ImplementationPlan): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ plan: plan as unknown as Record<string, unknown>, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  /** Stores the natural-language answer a chat task produced (ADR-029). */
  async saveAnswer(taskId: string, answer: string): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ answer, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  /** Adds text to the end of the stored answer (or starts it when there is none). */
  async appendAnswer(taskId: string, text: string): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ answer: sql`coalesce(${agentTasks.answer}, '') || ${text}`, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  /**
   * Composes the reply a settling task shows in the thread (ADR-081), from the
   * row as it stands right before the transition applies.
   *
   * - a string: the composed reply, written to `answer`;
   * - `'keep'`: a chat that only answered already has its reply - the answer it
   *   saved - and the column is left exactly as it is;
   * - `null`: nothing could be composed (the row could not be read, or there is
   *   no fact to report), so the caller falls back to the status line.
   */
  private async composeSettlementReport(
    taskId: string,
    from: AgentTaskStatus,
    to: 'completed' | 'failed',
    options: { message?: string; failureReason?: string },
  ): Promise<string | 'keep' | null> {
    try {
      const [row] = await this.database.db
        .select({
          kind: agentTasks.kind,
          prompt: agentTasks.prompt,
          answer: agentTasks.answer,
          plan: agentTasks.plan,
          modifiedFiles: agentTasks.modifiedFiles,
          diffStats: agentTasks.diffStats,
          testResults: agentTasks.testResults,
          commitHash: agentTasks.commitHash,
          branch: agentTasks.branch,
        })
        .from(agentTasks)
        .where(eq(agentTasks.id, taskId))
        .limit(1);

      if (!row) return null;

      // A chat that only answered keeps its answer exactly as written: that
      // answer IS the reply. (A chat that also wrote, committed or failed is
      // composed like any other task, with its answer as the body.)
      const touchedRepository =
        Boolean(row.commitHash) || (Array.isArray(row.modifiedFiles) && row.modifiedFiles.length > 0);
      if (row.kind === 'chat' && to === 'completed' && row.answer && !touchedRepository) return 'keep';

      const facts = reportFactsFromTask(row);
      const settlement: TaskSettlement = {
        outcome: to,
        from,
        message: options.message ?? null,
        failureReason: options.failureReason ?? null,
      };

      return composeTaskReport(facts, settlement);
    } catch (error) {
      this.logger.warn(
        `Could not compose a settlement reply for task ${taskId}; falling back to the status line: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  async saveBranch(taskId: string, branch: string): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ branch, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  async saveModifiedFiles(taskId: string, files: readonly ModifiedFile[]): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ modifiedFiles: [...files], updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  async saveTestResults(taskId: string, results: TaskTestResults): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({
        testResults: results as unknown as Record<string, unknown>,
        updatedAt: new Date(),
      })
      .where(eq(agentTasks.id, taskId));
  }

  async saveBaseCommit(taskId: string, baseCommit: string): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ baseCommit, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  async saveDiffStats(taskId: string, stats: Record<string, unknown>): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ diffStats: stats, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  /**
   * Stores the unified diff, truncated to a bound. The cap is applied here rather
   * than trusted from the caller, because this is the last point before the
   * database.
   */
  async saveDiffPatch(taskId: string, patch: string, maxBytes = 262144): Promise<void> {
    const bounded =
      patch.length > maxBytes
        ? `${patch.slice(0, maxBytes)}
... diff truncated at ${maxBytes} bytes ...
`
        : patch;

    await this.database.db
      .update(agentTasks)
      .set({ diffPatch: bounded, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  async saveCommitHash(taskId: string, commitHash: string): Promise<void> {
    await this.database.db
      .update(agentTasks)
      .set({ commitHash, updatedAt: new Date() })
      .where(eq(agentTasks.id, taskId));
  }

  /**
   * Records the agent's narration. Kept in the same append-only log as tool
   * calls so that reasoning and action are interleaved in one ordered record.
   */
  async appendReasoning(
    taskId: string,
    taskReference: string,
    taskStatus: AgentTaskStatus,
    message: string,
  ): Promise<void> {
    await withSequenceRetry(
      () =>
        this.database.db.insert(agentActions).values({
          taskId,
          sequence: sql`(
            select coalesce(max(a.sequence), 0) + 1
            from agent_actions a
            where a.task_id = ${taskId}
          )`,
          actionType: 'reasoning',
          status: 'succeeded',
          output: { message },
          simulated: true,
        }),
      'agent_actions_task_sequence_unique',
    );

    await this.events.publish({
      taskId,
      taskReference,
      type: 'agent_activity',
      status: 'running',
      taskStatus,
      message,
    });
  }

  /**
   * Allocates a candidate task reference in the documented task_9281 form.
   *
   * Generated rather than drawn from a sequence: a sequence would need its own
   * migration and would disclose the platform-wide task count to every
   * customer. The unique index on the column is the authority, and the caller
   * retries on collision.
   */
  candidateReference(): string {
    return `task_${randomInt(1000, 1000000)}`;
  }
  private async appendTransition(
    taskId: string,
    from: AgentTaskStatus,
    to: AgentTaskStatus,
  ): Promise<void> {
    await withSequenceRetry(
      () =>
        this.database.db.insert(agentActions).values({
          taskId,
          sequence: sql`(
            select coalesce(max(a.sequence), 0) + 1
            from agent_actions a
            where a.task_id = ${taskId}
          )`,
          actionType: 'transition',
          status: 'succeeded',
          input: { from },
          output: { to },
          simulated: false,
        }),
      'agent_actions_task_sequence_unique',
    );
  }

  /**
   * Earlier turns of the conversation `taskId` belongs to (ADR-074), oldest
   * first, excluding `taskId` itself.
   *
   * Null for a task with no session - there is nothing to read - and never
   * reads another project's tasks, since a session is scoped to one project at
   * creation and never reassigned.
   */
  async loadConversationTurns(
    taskId: string,
    sessionId: string | null,
    maxTurns: number,
  ): Promise<ConversationTurn[]> {
    if (!sessionId) return [];

    /**
     * Single query with a correlated subquery instead of two serial round-trips.
     * The subquery resolves the current task's createdAt so we can filter prior
     * turns in one statement.
     */
    const rows = await this.database.db
      .select({
        reference: agentTasks.reference,
        kind: agentTasks.kind,
        status: agentTasks.status,
        prompt: agentTasks.prompt,
        answer: agentTasks.answer,
        failureReason: agentTasks.failureReason,
        plan: agentTasks.plan,
        modifiedFiles: agentTasks.modifiedFiles,
        createdAt: agentTasks.createdAt,
      })
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.sessionId, sessionId),
          lt(
            agentTasks.createdAt,
            sql`(SELECT created_at FROM agent_tasks WHERE id = ${taskId} LIMIT 1)`,
          ),
        ),
      )
      .orderBy(asc(agentTasks.createdAt))
      .limit(maxTurns);

    return rows.map((row) => ({
      reference: row.reference,
      kind: row.kind as 'change' | 'chat',
      status: row.status,
      prompt: row.prompt,
      answer: row.answer,
      failureReason: row.failureReason,
      planSummary:
        row.plan && typeof row.plan === 'object' && 'summary' in row.plan
          ? String((row.plan as { summary?: unknown }).summary ?? '') || null
          : null,
      modifiedPaths: Array.isArray(row.modifiedFiles)
        ? row.modifiedFiles
            .map((file) =>
              file && typeof file === 'object' && 'path' in file
                ? String((file as { path?: unknown }).path ?? '')
                : '',
            )
            .filter((path) => path.length > 0)
        : [],
    }));
  }

  /**
   * Successful tool calls `taskId` itself has already made, oldest first
   * (ADR-092).
   *
   * Exists for exactly one case: a task suspended mid-implementation for an
   * approval (`waiting_approval`) re-enters `implementChat`/`implementOdooOnline`/
   * `implement` from the top on resume - same prompt, same plan, a brand new
   * model call with no memory of the steps already taken before the
   * suspension. `loadConversationTurns` cannot help here: it is *other*
   * turns in the conversation, explicitly excluding the one currently
   * running. Without this, a model that got as far as opening the
   * Automation Rules screen and was paused for `browser_click`'s approval
   * came back from "approved, continuing" with no idea it had gotten that
   * far, and treated the fields it had already created as the whole task -
   * which is what task_131131 did.
   *
   * Reads successes only: a failed or denied attempt is not progress to
   * repeat, and including it would just invite the model to re-litigate a
   * call the platform already settled.
   */
  async loadPriorActions(taskId: string, maxActions: number): Promise<PriorAction[]> {
    const rows = await this.database.db
      .select({
        toolName: agentActions.toolName,
        input: agentActions.input,
        output: agentActions.output,
      })
      .from(agentActions)
      .where(and(eq(agentActions.taskId, taskId), eq(agentActions.status, 'succeeded')))
      .orderBy(asc(agentActions.sequence));

    return rows
      .filter((row): row is typeof row & { toolName: string } => row.toolName !== null)
      .slice(0, maxActions)
      .map((row) => ({
        toolName: row.toolName,
        input: row.input ?? {},
        output: row.output ?? {},
      }));
  }

  /**
   * The project's requests across every conversation (ADR-080), newest first,
   * optionally narrowed to one conversation or one request.
   *
   * This is the read side of project-wide memory: a request typed into a new
   * conversation can see what was discussed and attempted in the project before
   * it, which the session grouping never carried to the model (ADR-074 covers
   * only the same conversation).
   */
  async loadProjectHistory(
    projectId: string,
    options: {
      readonly excludeTaskId?: string;
      /**
       * Excludes every task of this session, not just the current one.
       *
       * Used when the caller already carries the current session's full turns
       * (ADR-074's `conversationContext`) alongside this index (ADR-080): without
       * this, every other task of the SAME conversation appeared twice - once in
       * full by conversationContext, once summarised here - spending tokens on a
       * duplicate rather than on history this index exists to add. Omitted by
       * `read_project_history` (the tool has no conversation of its own to
       * exclude) and by any caller reading a single session's history on its own.
       */
      readonly excludeSessionId?: string;
      readonly sessionId?: string;
      readonly reference?: string;
      readonly limit: number;
    },
  ): Promise<ProjectHistoryTask[]> {
    const filters = [eq(agentTasks.projectId, projectId)];

    if (options.excludeTaskId) filters.push(ne(agentTasks.id, options.excludeTaskId));
    if (options.excludeSessionId) {
      filters.push(
        or(
          ne(agentTasks.sessionId, options.excludeSessionId),
          isNull(agentTasks.sessionId),
        )!,
      );
    }
    if (options.sessionId) filters.push(eq(agentTasks.sessionId, options.sessionId));
    if (options.reference) filters.push(eq(agentTasks.reference, options.reference));

    const rows = await this.database.db
      .select({
        reference: agentTasks.reference,
        kind: agentTasks.kind,
        status: agentTasks.status,
        sessionId: agentTasks.sessionId,
        sessionTitle: agentSessions.title,
        createdAt: agentTasks.createdAt,
        prompt: agentTasks.prompt,
        answer: agentTasks.answer,
        failureReason: agentTasks.failureReason,
        plan: agentTasks.plan,
        modifiedFiles: agentTasks.modifiedFiles,
        commitHash: agentTasks.commitHash,
      })
      .from(agentTasks)
      .leftJoin(agentSessions, eq(agentSessions.id, agentTasks.sessionId))
      .where(and(...filters))
      .orderBy(desc(agentTasks.createdAt))
      .limit(options.limit);

    return rows.map((row) => ({
      reference: row.reference,
      kind: row.kind as 'change' | 'chat',
      status: row.status,
      sessionId: row.sessionId ?? null,
      sessionTitle: row.sessionTitle ?? null,
      createdAt: row.createdAt.toISOString(),
      prompt: row.prompt,
      answer: row.answer,
      failureReason: row.failureReason,
      planSummary:
        row.plan && typeof row.plan === 'object' && 'summary' in row.plan
          ? String((row.plan as { summary?: unknown }).summary ?? '') || null
          : null,
      modifiedPaths: Array.isArray(row.modifiedFiles)
        ? row.modifiedFiles
            .map((file) =>
              file && typeof file === 'object' && 'path' in file
                ? String((file as { path?: unknown }).path ?? '')
                : '',
            )
            .filter((path) => path.length > 0)
        : [],
      commitHash: row.commitHash ?? null,
    }));
  }

  /**
   * How much history the project holds, so the prompt index can say what it is
   * leaving out rather than reading as the whole record.
   */
  async countProjectHistory(projectId: string): Promise<{ tasks: number; conversations: number }> {
    const [row] = await this.database.db
      .select({
        tasks: sql<number>`count(*)::int`,
        conversations: sql<number>`count(distinct ${agentTasks.sessionId})::int`,
      })
      .from(agentTasks)
      .where(eq(agentTasks.projectId, projectId));

    return { tasks: row?.tasks ?? 0, conversations: row?.conversations ?? 0 };
  }

  /**
   * The index a prompt carries: the project's most recent requests plus the
   * totals needed to say what the index leaves out (ADR-080).
   *
   * `excludeSessionId` is the current task's own conversation: its turns are
   * already carried in full by `conversationContext` (ADR-074), so this index
   * covers every OTHER conversation instead of repeating them in summary.
   */
  async projectHistoryForPrompt(
    projectId: string,
    excludeTaskId: string,
    maxTasks: number,
    excludeSessionId?: string | null,
  ): Promise<ProjectHistory> {
    const [tasks, counts] = await Promise.all([
      this.loadProjectHistory(projectId, {
        excludeTaskId,
        limit: maxTasks,
        ...(excludeSessionId ? { excludeSessionId } : {}),
      }),
      this.countProjectHistory(projectId),
    ]);

    return {
      tasks,
      // The current request is counted by the totals but never listed.
      totalTasks: Math.max(0, counts.tasks - 1),
      conversationCount: counts.conversations,
    };
  }

  /** Only pending tasks may be listed for cancellation and resumption. */
  async listActiveForProject(projectId: string) {
    return this.database.db
      .select({ id: agentTasks.id, status: agentTasks.status })
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.projectId, projectId),
          isNull(agentTasks.completedAt),
        ),
      );
  }
}

/**
 * Maps a task status to the realtime event type that announces it.
 *
 * `task_status_changed` is the general case; the specific types documented in
 * chapter 15 are used where one exists, so a client can either handle the
 * specific events or fall back to the general one.
 */
function eventTypeForStatus(status: AgentTaskStatus) {
  switch (status) {
    case 'analyzing':
      return 'task_started' as const;
    case 'waiting_approval':
      return 'approval_required' as const;
    case 'testing':
      return 'test_started' as const;
    case 'completed':
      return 'task_completed' as const;
    case 'failed':
      return 'task_failed' as const;
    default:
      return 'task_status_changed' as const;
  }
}

function eventStatusForStatus(status: AgentTaskStatus) {
  if (status === 'completed') return 'succeeded' as const;
  if (status === 'failed' || status === 'cancelled') return 'failed' as const;
  if (status === 'waiting_approval') return 'pending' as const;
  return 'running' as const;
}

function auditEventForStatus(status: AgentTaskStatus) {
  switch (status) {
    case 'analyzing':
      return AUDIT_EVENTS.TASK_STARTED;
    case 'completed':
      return AUDIT_EVENTS.TASK_COMPLETED;
    case 'failed':
      return AUDIT_EVENTS.TASK_FAILED;
    case 'cancelled':
      return AUDIT_EVENTS.TASK_CANCELLED;
    default:
      return AUDIT_EVENTS.TASK_TRANSITIONED;
  }
}

/**
 * The selected local directory for an on-premise project, stored in the project's
 * environment configuration. Null when absent or not a string.
 */
function readOnPremisePath(
  environmentConfig: Record<string, unknown> | null | undefined,
): string | null {
  if (!environmentConfig || typeof environmentConfig !== 'object') return null;
  const value = environmentConfig.onPremisePath;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The Odoo Online instance root, from the connection's metadata.
 *
 * The URL is not secret and the plan needs it, so a reviewer can see which
 * instance a change is about to be made on. The API key alongside it is a sealed
 * reference and is deliberately not read here.
 */
function readOdooOnlineUrl(metadata: Record<string, unknown> | null | undefined): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = metadata.url;
  return typeof value === 'string' && value.length > 0 ? value : null;
}