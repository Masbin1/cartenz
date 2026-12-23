import { Inject, Injectable, Logger } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { TaskRepository, type TaskExecutionSnapshot } from '../task-repository';
import { searchTermsFor } from './odoo-target';
import { ModelAgentPlanner } from './model-agent-planner';
import { ModelImplementationLoop, type LoopToolResult } from './model-implementation-loop';
import { ChatLoop } from './model-chat-loop';
import { buildConversationContext, DEFAULT_CONVERSATION_BUDGET } from './conversation-context';
import { buildProjectHistory, DEFAULT_PROJECT_HISTORY_BUDGET } from './project-history';
import { buildPriorProgress, DEFAULT_PRIOR_PROGRESS_BUDGET } from './prior-progress';
import { ModelCallRecorder } from '../model/model-call-recorder.service';
import { ModelProviderError, type PromptPart } from '../model/model-provider.interface';
import { AiBoundaryRefusalError } from '../../core/ai-boundary/boundary-types';
import { WorkspaceManager, type Workspace } from '../workspace/workspace-manager';
import { ApprovalRequiredError, ToolExecutionService } from '../tools/tool-execution.service';
import { ToolRegistry } from '../tools/tool-registry';
import { ApprovalService } from '../../modules/approvals/approval.service';
import { DocumentsService } from '../../modules/documents/documents.service';
import { OdooSettingsService } from '../../modules/settings/odoo-settings.service';
import { OdooVersionsService } from '../../modules/settings/odoo-versions.service';
import { ProjectBackupService } from '../../modules/projects/project-backup.service';
import { OdooProjectAnalyser } from '../analysis/odoo-project-analyser';
import { ProjectMemoryService } from '../analysis/project-memory.service';
import { GitService } from '../git/git.service';
import { isTerminalStatus, type AgentTaskStatus } from '../task-state';
import type { ModifiedFile, TaskTestResults } from './agent-plan';
import type { ToolExecutionContext, AnyToolDefinition } from '../tools/tool.interface';
import type { ExecutionMode } from '../executors/execution-mode';
import type { CodeSearchMatch } from '../analysis/code-search';
import { rankCandidates, type ModelRelevance } from '../analysis/odoo-model-index';
import { inferOdooTarget, resolveOdooTarget } from './odoo-target';
import type { OdooFieldSummary } from './model-agent-planner';
import { OdooValidationRunner } from '../validation/odoo-validation-runner';
import { changedModules } from '../validation/changed-modules';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import { isProductionBranch } from '../production-branch';

/**
 * How many matched files are read so they can be ranked, and how many are sent.
 *
 * Ranking requires reading - a file cannot be judged on its name - so more are
 * read than sent. Bounded so that a broad search does not become a read of the
 * whole repository.
 */
const CANDIDATES_TO_RANK = 12;
const EXCERPTS_TO_SEND = 3;

/**
 * The agent lifecycle, as a sequence of explicit steps.
 *
 * This is the class a Temporal implementation replaces with an equivalent
 * workflow definition (ADR-011). Three properties make that exchange possible and
 * are maintained deliberately:
 *
 *  1. Every step reads the task's current status from the database before acting
 *     and transitions from it, so the workflow can be entered at any point - a
 *     fresh start, a resumption after approval, or a retry after a worker restart
 *     - without a separate code path for each.
 *  2. The approval wait is a return, not a block. `run` returns when the task
 *     reaches waiting_approval; the worker's job completes, and the approval
 *     decision enqueues a new job that re-enters here.
 *  3. Cancellation is observed at every step boundary rather than interrupting a
 *     step in flight, so the platform never abandons a partially applied effect.
 *
 * Phase 2 changed what the steps do, not their shape. A workspace is now a real
 * clone (ADR-019), so the workspace is allocated once per run and released on the
 * terminal path, rather than being re-created by each step.
 */
@Injectable()
export class AgentWorkflow {
  private readonly logger = new Logger(AgentWorkflow.name);

  /**
   * Workspaces held by this process, keyed by task.
   *
   * A workspace is a real directory now, so it must survive across the steps of
   * one run and be released exactly once. It is deliberately not persisted in
   * memory across runs: a resumed task re-clones, because a worker that restarted
   * has no claim on a directory another process may have removed.
   */
  private readonly workspaces = new Map<string, Workspace>();

  constructor(
    private readonly tasks: TaskRepository,
    private readonly planner: ModelAgentPlanner,
    private readonly implementationLoop: ModelImplementationLoop,
    private readonly chatLoop: ChatLoop,
    private readonly modelCalls: ModelCallRecorder,
    private readonly workspaceManager: WorkspaceManager,
    private readonly tools: ToolExecutionService,
    private readonly registry: ToolRegistry,
    private readonly approvals: ApprovalService,
    private readonly analyser: OdooProjectAnalyser,
    private readonly projectMemory: ProjectMemoryService,
    private readonly git: GitService,
    private readonly validation: OdooValidationRunner,
    private readonly documents: DocumentsService,
    private readonly odooSettings: OdooSettingsService,
    private readonly odooVersions: OdooVersionsService,
    private readonly backups: ProjectBackupService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * The earlier turns of this task's conversation, rendered as one prompt part
   * (ADR-074). Empty for a task outside a session or the first message of one.
   *
   * A failure to read history must never fail the answer: the conversation is
   * context, not a precondition, so a read error is logged and the model answers
   * without it - exactly as it did before this existed.
   */
  private async conversationContext(snapshot: TaskExecutionSnapshot): Promise<PromptPart[]> {
    try {
      const turns = await this.tasks.loadConversationTurns(
        snapshot.taskId,
        snapshot.sessionId,
        DEFAULT_CONVERSATION_BUDGET.maxTurns,
      );
      return buildConversationContext(turns);
    } catch (error) {
      this.logger.warn(
        `Conversation history for ${snapshot.reference} could not be read; answering without it: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /**
   * Prompt and answer text of this conversation's earlier turns, oldest
   * first - not formatted for the model like `conversationContext`, just the
   * raw text `resolveOdooTarget` scans for a custom model name mentioned
   * earlier in the same conversation (ADR-091).
   *
   * Same failure rule as `conversationContext`: a read error degrades to "no
   * history", which only costs `resolveOdooTarget` its one extra source and
   * falls back to `inferOdooTarget`'s existing behaviour - it never fails the
   * task over context that is a convenience, not a precondition.
   */
  private async conversationTurnTexts(snapshot: TaskExecutionSnapshot): Promise<string[]> {
    try {
      const turns = await this.tasks.loadConversationTurns(
        snapshot.taskId,
        snapshot.sessionId,
        DEFAULT_CONVERSATION_BUDGET.maxTurns,
      );
      return turns.flatMap((turn) => [turn.prompt, turn.answer ?? ''].filter(Boolean));
    } catch (error) {
      this.logger.warn(
        `Conversation history for ${snapshot.reference} could not be read for model-name ` +
          `resolution; falling back to the current prompt: ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
      return [];
    }
  }

  /**
   * The model an Odoo Online task is about, honouring a custom model named
   * earlier in the same conversation (ADR-091) ahead of
   * `inferOdooTarget`'s standard-model table.
   */
  private async resolveTarget(snapshot: TaskExecutionSnapshot) {
    const history = await this.conversationTurnTexts(snapshot);
    return resolveOdooTarget(snapshot.prompt, history);
  }

  /**
   * This task's own successful tool calls so far, rendered as one prompt part
   * (ADR-092). Empty for a task's first pass through implementation - it only
   * has something to say the second (or later) time implementation runs,
   * which is exactly a task resuming after an approval suspended it.
   *
   * Same failure rule as the other context builders: a read error degrades
   * to "no prior progress" rather than failing the task - the model simply
   * reasons as if this were its first attempt, the behaviour that existed
   * before ADR-092 for every task, not a new failure mode.
   */
  private async priorProgress(snapshot: TaskExecutionSnapshot): Promise<PromptPart[]> {
    try {
      const actions = await this.tasks.loadPriorActions(
        snapshot.taskId,
        DEFAULT_PRIOR_PROGRESS_BUDGET.maxActions,
      );
      return buildPriorProgress(actions);
    } catch (error) {
      this.logger.warn(
        `Prior actions for ${snapshot.reference} could not be read; resuming as if this were ` +
          `the first attempt: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /**
   * The project's earlier requests across every conversation, rendered as one
   * prompt part (ADR-080). Empty when the project has none besides this task.
   *
   * Same failure rule as the conversation context: history is context, not a
   * precondition, so a read error is logged and the task proceeds without it.
   */
  private async projectHistory(snapshot: TaskExecutionSnapshot): Promise<PromptPart[]> {
    try {
      const history = await this.tasks.projectHistoryForPrompt(
        snapshot.projectId,
        snapshot.taskId,
        DEFAULT_PROJECT_HISTORY_BUDGET.maxTasks,
        // The current task's own conversation is excluded: its turns are
        // already carried in full by conversationContext() just above, so this
        // index would otherwise repeat every other task of the SAME session
        // in summary - a duplicate, not new context - while still bounded by
        // the same character budget that is meant to cover OTHER conversations.
        snapshot.sessionId,
      );
      return buildProjectHistory(history);
    } catch (error) {
      this.logger.warn(
        `Project history for ${snapshot.reference} could not be read; proceeding without it: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /**
   * Loads the text of the task's attached documents (ADR-030), in attachment
   * order, for the planner and chat loop to render as prompt parts.
   */
  private async attachedDocuments(
    snapshot: TaskExecutionSnapshot,
  ): Promise<
    readonly {
      name: string;
      content: string;
      image?: { base64: string; mimeType: string };
    }[]
  > {
    if (snapshot.attachedDocumentIds.length === 0) return [];
    const rows = await this.documents.loadForTask(
      snapshot.projectId,
      snapshot.attachedDocumentIds,
    );
    return rows.map((row) => ({
      name: row.filename,
      content: row.content,
      ...(row.imageDataBase64
        ? { image: { base64: row.imageDataBase64, mimeType: row.mimeType } }
        : {}),
    }));
  }

  /** Advances a task as far as it can go, returning when it settles or suspends. */
  async run(taskId: string): Promise<void> {
    let snapshot = await this.tasks.snapshot(taskId);
    this.logger.log(`Running ${snapshot.reference} from status ${snapshot.status}`);

    try {
      for (;;) {
        if (isTerminalStatus(snapshot.status)) return;
        if (await this.shouldStop(snapshot)) return;

        const advanced = await this.step(snapshot);
        if (!advanced) return;

        snapshot = await this.tasks.snapshot(taskId);
      }
    } finally {
      /**
       * `snapshot.status` can be stale here: `shouldStop` returns as soon as it
       * sees the task's status diverge (a cancellation landing mid-step is the
       * common case), but it never writes that new status back onto `snapshot`
       * before returning. Re-reading from the database is what makes this
       * `finally` see the status the task actually settled at.
       *
       * Without this, a task cancelled while a step is in flight releases with
       * the pre-cancellation status - e.g. `analyzing`, which
       * `releaseWorkspace` treats as non-terminal - so the workspace is kept
       * forever instead of released. The clone's worktree entry then keeps
       * pinning the branch after the task is gone, and every later task
       * targeting that branch fails with "already checked out" until someone
       * finds and removes it by hand.
       */
      const finalStatus = await this.tasks.currentStatus(taskId).catch(() => snapshot.status);
      // A workspace is released when the task settles, or when the run ends
      // without settling - a suspension at an approval, or a yield. Holding a
      // clone open across a human wait of unknown length would be worse than
      // re-cloning on resumption.
      await this.releaseWorkspace(taskId, finalStatus);
    }
  }

  /**
   * Executes the step appropriate to the task's current status. Returns false when
   * the task has settled or is now waiting on a person.
   */
  private async step(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    switch (snapshot.status) {
      case 'created':
        return this.tasks.transition(snapshot.taskId, 'created', 'queued');

      case 'queued':
        return this.tasks.transition(snapshot.taskId, 'queued', 'analyzing');

      case 'analyzing':
        return snapshot.executionMode === 'odoo_online'
          ? this.analyzeOdooOnline(snapshot)
          : this.analyze(snapshot);

      case 'planning':
        return snapshot.executionMode === 'odoo_online'
          ? this.planOdooOnline(snapshot)
          : this.plan(snapshot);

      case 'waiting_approval':
        return this.resumeFromApproval(snapshot);

      case 'implementing':
        if (snapshot.kind === 'chat') return this.implementChat(snapshot);
        return snapshot.executionMode === 'odoo_online'
          ? this.implementOdooOnline(snapshot)
          : this.implement(snapshot);

      case 'testing':
        if (snapshot.kind === 'chat') return this.completeChat(snapshot);
        return snapshot.executionMode === 'odoo_online'
          ? this.validateOdooOnline(snapshot)
          : this.validate(snapshot);

      case 'committing':
        return this.commit(snapshot);

      case 'pushing':
        return this.push(snapshot);

      case 'building':
        // Build monitoring is Phase 5. Until then a pushed task completes.
        return this.tasks.transition(snapshot.taskId, 'building', 'completed');

      case 'completed':
      case 'failed':
      case 'cancelled':
        return false;
    }
  }

  /**
   * Resumes a task suspended at an approval.
   *
   * The decision is read from the database rather than passed in, so the
   * resumption is correct whether it follows the approval immediately, follows a
   * worker restart, or follows a retry of a job that had already run.
   */
  private async resumeFromApproval(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    if (snapshot.pendingApproval) {
      // Still awaiting a person. The worker holds nothing open (ADR-011).
      return false;
    }

    const decision = snapshot.lastDecision;

    if (!decision) {
      return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'failed', {
        failureReason: 'The task is suspended at an approval that no longer exists.',
      });
    }

    if (decision.status === 'rejected') {
      await this.narrate(snapshot, `${humanise(decision.action)} was rejected. Stopping.`);
      return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'failed', {
        failureReason: `The ${humanise(decision.action)} was rejected.`,
      });
    }

    switch (decision.action) {
      case 'implementation_plan':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'implementing', {
          message: 'The plan was approved. Implementing.',
        });

      case 'git_push':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'pushing', {
          message: 'The push was approved. Pushing the branch.',
        });

      case 'file_deletion':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'implementing', {
          message: 'The file deletion was approved. Continuing implementation.',
        });

      case 'chat_edit':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'implementing', {
          message: 'Approved. Continuing.',
        });

      case 'odoo_record_write':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'implementing', {
          message: 'The Odoo data change was approved. Writing the records.',
        });

      case 'odoo_model_create':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'implementing', {
          message: 'The new Odoo model was approved. Creating it.',
        });

      case 'browser_session':
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'implementing', {
          message: 'Working in the Odoo browser session was approved. Continuing.',
        });

      default:
        return this.tasks.transition(snapshot.taskId, 'waiting_approval', 'failed', {
          failureReason: `No resumption is defined for an approved ${decision.action}.`,
        });
    }
  }

  /**
   * ANALYZING. Clones the repository, checks out the task's branch, and reports what the
   * project actually is.
   *
   * This is the step Phase 2 changed most. It previously narrated invented facts;
   * it now clones, parses the repository's own manifests, and writes the result to
   * project memory so that later tasks and the portal share one view of the
   * project.
   */
  private async analyze(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const onPremise = snapshot.executionMode === 'on_premise';
    await this.narrate(
      snapshot,
      onPremise
        ? `Preparing to operate directly on the selected project directory for ${snapshot.projectName}...`
        : `Preparing an isolated workspace for ${snapshot.projectName}...`,
    );

    let workspace: Workspace;
    try {
      workspace = await this.acquireWorkspace(snapshot);
    } catch (error) {
      // A clone failure is the most likely real failure in this step, and its
      // message is the thing a user needs: a bad URL, a rejected credential, a
      // missing branch.
      const reason = (error as Error).message;
      await this.narrate(snapshot, `The workspace could not be prepared: ${reason}`);
      return this.tasks.transition(snapshot.taskId, 'analyzing', 'failed', {
        failureReason: reason,
      });
    }

    await this.tasks.saveBranch(snapshot.taskId, workspace.branch);
    if (workspace.baseCommit) {
      await this.tasks.saveBaseCommit(snapshot.taskId, workspace.baseCommit);
    }

    if (workspace.simulated) {
      await this.narrate(
        snapshot,
        snapshot.kind === 'chat'
          ? 'This project has no repository connected, so there is nothing to clone. Answering from the project specification.'
          : 'This project has no repository connected, so there is nothing to clone. Planning from the project specification.',
      );
      return this.tasks.transition(
        snapshot.taskId,
        'analyzing',
        snapshot.kind === 'chat' ? 'implementing' : 'planning',
      );
    }

    await this.narrate(
      snapshot,
      onPremise
        ? `Operating directly on ${workspace.repositoryPath} (branch ${workspace.branch}).`
        : snapshot.targetEnvironment
          ? `Cloned ${workspace.baseBranch} (${snapshot.targetEnvironment.name}, ${snapshot.targetEnvironment.kind}) ` +
              `at ${workspace.baseCommit?.slice(0, 8)} and created ${workspace.branch}.`
          : `Cloned ${workspace.baseBranch} at ${workspace.baseCommit?.slice(0, 8)} and created ${workspace.branch}.`,
    );

    if (snapshot.kind === 'chat') {
      const cachedMemory = await this.projectMemory.findForProject(snapshot.projectId);
      if (cachedMemory) {
        await this.narrate(
          snapshot,
          `Using cached project analysis (Odoo ${cachedMemory.detectedOdooVersion ?? 'unknown'}). Skipping full repo scan and code search.`,
        );
        return this.tasks.transition(
          snapshot.taskId,
          'analyzing',
          'implementing',
        );
      }
    }

    // Through the tool layer, not called directly: the analysis must appear in the
    // action log and pass the permission validator like any other agent action.
    await this.callTool(snapshot, workspace, 'detect_odoo_version', {});
    await this.callTool(snapshot, workspace, 'list_modules', {});

    const analysis = await this.analyser.analyse(workspace.repositoryPath);

    await this.narrate(
      snapshot,
      analysis.detectedOdooVersion
        ? `Odoo ${analysis.detectedOdooVersion} detected from ${analysis.modules.length} module manifest(s).`
        : `No Odoo module manifest was found in ${analysis.structure.totalFiles} file(s).`,
    );

    if (analysis.modules.length > 0) {
      const names = analysis.modules.slice(0, 6).map((module) => module.technicalName);
      await this.narrate(
        snapshot,
        `Modules: ${names.join(', ')}${analysis.modules.length > names.length ? `, and ${analysis.modules.length - names.length} more` : ''}.`,
      );
    }

    for (const note of analysis.notes.slice(0, 4)) {
      await this.narrate(snapshot, note);
    }

    // Persisted so project context survives the workspace it was derived from.
    await this.projectMemory.record({
      projectId: snapshot.projectId,
              taskId: snapshot.taskId,
      analysis,
    });

    for (const term of searchTermsFor(snapshot.prompt)) {
      await this.callTool(snapshot, workspace, 'search_code', { query: term });
    }

    await this.narrate(snapshot, 'Searching related modules...');

    // A chat task has no plan gate (ADR-029): analysis leads straight into the
    // conversational loop rather than into planning.
    return this.tasks.transition(
      snapshot.taskId,
      'analyzing',
      snapshot.kind === 'chat' ? 'implementing' : 'planning',
    );
  }

  // -------------------------------------------------------------------------
  // Odoo Online (ADR-028)
  //
  // The same four states as every other mode - analyse, plan, approve, implement -
  // against a different surface. There is no clone, no diff and no commit here, so
  // these steps do not share the Git ones: what makes the mode safe is that its
  // tools are the only ones the validator permits, and those reach schema and
  // views only.
  // -------------------------------------------------------------------------

  /**
   * ANALYZING, on Odoo Online. Reads the instance's own schema for the model the
   * request is about.
   *
   * Through the tool layer rather than the client directly, so the reads appear in
   * the action log and pass the permission validator exactly as any other agent
   * action does. A credential that does not authenticate fails here, before a
   * person is asked to approve anything.
   */
  private async analyzeOdooOnline(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const workspace = await this.acquireWorkspace(snapshot);
    const target = (await this.resolveTarget(snapshot)).model;

    await this.narrate(
      snapshot,
      `Reading the Odoo Online instance for ${snapshot.projectName}. No repository is cloned: ` +
        'this project is customised on the instance itself.',
    );

    const fields = await this.callTool(snapshot, workspace, 'odoo_list_fields', { model: target });

    if (fields.status !== 'succeeded') {
      const reason =
        typeof fields.output.error === 'string'
          ? fields.output.error
          : `The Odoo Online instance could not be read for "${target}".`;
      await this.narrate(snapshot, `The instance could not be read: ${reason}`);
      return this.tasks.transition(snapshot.taskId, 'analyzing', 'failed', {
        failureReason: reason,
      });
    }

    await this.narrate(
      snapshot,
      `${fields.output.count ?? 0} field(s) read from ${target} on the live instance.`,
    );

    /**
     * A chat task goes straight to the conversational loop, exactly as it does
     * on every other mode (`analyze` above). Sending it through planning cost a
     * full structured plan - the largest single call a task makes, around 30k
     * input tokens with the conversation attached - and then an approval of a
     * "plan" for what was a question; the chat loop answered afterwards from
     * scratch anyway, without the plan. ADR-088's promise for `chat` on this
     * mode is "run immediately; a write tool still stops for approval inline",
     * and `implementChat` already keeps the second half: the Odoo write tools
     * suspend the task for `chat_edit` through `callTool`.
     */
    return this.tasks.transition(
      snapshot.taskId,
      'analyzing',
      snapshot.kind === 'chat' ? 'implementing' : 'planning',
    );
  }

  /**
   * PLANNING, on Odoo Online.
   *
   * The plan omits `filesToModify` and `validation` because neither exists in this
   * mode; they are filled with empty arrays so the persisted plan keeps one shape.
   * The approval gate is unchanged: a change to a live instance is put to a person
   * before it happens, exactly as a change to a repository is.
   */
  private async planOdooOnline(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    await this.narrate(snapshot, 'Creating implementation plan...');

    const workspace = await this.acquireWorkspace(snapshot);
    const target = (await this.resolveTarget(snapshot)).model;

    // The schema the plan must be true to, read from the instance rather than
    // assumed: a plan naming a field that does not exist cannot be carried out.
    const fields = await this.callTool(snapshot, workspace, 'odoo_list_fields', { model: target });

    let outcome;
    try {
      outcome = await this.planner.createOdooOnlinePlan({
                projectId: snapshot.projectId,
        // ADR-055: a project marked local-only keeps the chain to on-host models.
        localProviderOnly: snapshot.localProviderOnly,
        modelEntryId: snapshot.modelEntryId,
        modelEntryKind: snapshot.modelEntryKind,
        modelOverride: snapshot.modelOverride,
        prompt: snapshot.prompt,
        projectName: snapshot.projectName,
        projectBrief: snapshot.projectBrief,
        taskReference: snapshot.reference,
        odooVersion: snapshot.odooVersion,
        instanceUrl: snapshot.odooOnlineUrl,
        targetModel: target,
        fields: (fields.output.fields as OdooFieldSummary[] | undefined) ?? [],
        grantedTools: this.grantedToolNames(snapshot),
        ...await (async () => {
          const [documents, conversationContext, projectHistory] = await Promise.all([
            this.attachedDocuments(snapshot),
            this.conversationContext(snapshot),
            this.projectHistory(snapshot),
          ]);
          return { documents, conversationContext, projectHistory };
        })(),
      });
    } catch (error) {
      return this.failOnModelError(snapshot, 'planning', 'planning', error);
    }

    await this.modelCalls.record({
      taskId: snapshot.taskId,
            operation: 'planning',
      providerId: outcome.providerId,
      model: outcome.model,
      calledExternalService: outcome.calledExternalService,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      durationMs: outcome.usage.durationMs,
      steps: 1,
      boundaryFindings: outcome.boundaryFindings,
      redactionCount: outcome.redactionCount,
    });

    const plan = outcome.plan;
    await this.tasks.savePlan(snapshot.taskId, plan);

    await this.narrate(
      snapshot,
      outcome.calledExternalService
        ? `Plan produced by ${outcome.providerId}/${outcome.model}.`
        : 'Plan produced without a model call: this deployment has no AI provider configured.',
    );

    await this.approvals.request({
      taskId: snapshot.taskId,
      taskReference: snapshot.reference,
            action: 'implementation_plan',
      requiredReason:
        'This plan changes a live Odoo Online instance. It must be approved before anything is created there.',
      context: {
        summary: plan.summary,
        stepCount: plan.steps.length,
        targetModel: target,
        instance: snapshot.odooOnlineUrl,
        producedBy: plan.generatedBy,
      },
      taskStatus: 'planning',
    });

    await this.narrate(snapshot, 'Waiting for approval.');

    return this.tasks.transition(snapshot.taskId, 'planning', 'waiting_approval', {
      message: 'The implementation plan is awaiting approval.',
    });
  }

  /**
   * IMPLEMENTING, on Odoo Online. The model carries out the approved plan against
   * the instance through the Odoo tools.
   *
   * There is no diff to check the model against here, which the repository modes
   * rely on. The substitute is the tool log: `odoo_create_field` and
   * `odoo_add_field_to_view` each return the id Odoo assigned, so a change either
   * has a recorded id or did not happen. A run that changed nothing is a failure
   * rather than a completion, for the same reason it is in the other modes.
   */
  private async implementOdooOnline(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    if (!snapshot.plan) {
      return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
        failureReason: 'The task reached implementation with no approved plan.',
      });
    }

    const workspace = await this.acquireWorkspace(snapshot);
    await this.narrate(snapshot, 'Applying the approved plan to the Odoo Online instance...');

    const applied: string[] = [];

    let outcome;
    try {
      outcome = await this.implementationLoop.run({
                projectId: snapshot.projectId,
        // ADR-055: a project marked local-only keeps the chain to on-host models.
        localProviderOnly: snapshot.localProviderOnly,
        modelEntryId: snapshot.modelEntryId,
        modelEntryKind: snapshot.modelEntryKind,
        modelOverride: snapshot.modelOverride,
        prompt: snapshot.prompt,
        projectName: snapshot.projectName,
        projectBrief: snapshot.projectBrief,
        taskReference: snapshot.reference,
        branch: 'the live instance',
        odooVersion: snapshot.odooVersion,
        plan: snapshot.plan,
        agentPermissions: snapshot.agentPermissions,
        executionMode: 'odoo_online',
        // ADR-092: a resumption after an approval suspended this task sees what
        // it already did, instead of re-entering implementation with no memory
        // of the steps already taken before the pause.
        priorProgress: await this.priorProgress(snapshot),
        run: async (call) => {
          const result = await this.callTool(snapshot, workspace, call.name, call.input);
          if (result.status === 'succeeded' && CHANGING_ODOO_TOOLS.includes(call.name)) {
            applied.push(describeOdooChange(call.name, result.output));
          }
          return {
            status: toLoopResult(result.status),
            output: result.output,
            denialReason: result.denialReason,
          };
        },
      });
    } catch (error) {
      return this.failOnModelError(snapshot, 'implementing', 'implementation', error);
    }

    await this.modelCalls.record({
      taskId: snapshot.taskId,
            operation: 'implementation',
      providerId: outcome.providerId,
      model: outcome.model,
      calledExternalService: outcome.calledExternalService,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      durationMs: outcome.usage.durationMs,
      steps: outcome.steps,
      toolCalls: outcome.toolCalls,
      boundaryFindings: outcome.boundaryFindings,
      redactionCount: outcome.redactionCount,
      haltReason: outcome.haltReason,
    });

    if (outcome.summary.trim().length > 0) {
      await this.narrate(snapshot, outcome.summary.trim());
    }

    if (outcome.suspended) return false;

    if (outcome.haltReason) {
      await this.narrate(snapshot, `The agent stopped early: ${outcome.haltReason}.`);
    }

    /**
     * An approved read-only plan (an investigation, "why is August's carry
     * forward 0?") answers; it was never going to change the instance. The
     * answer is the deliverable, kept on the task and settled through
     * `testing` like a repository plan that named no file. Only `true` counts:
     * a plan from before the field existed keeps the strict rule below.
     */
    if (applied.length === 0 && snapshot.plan?.readOnly === true) {
      const answer = outcome.summary.trim();
      if (answer.length === 0) {
        return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
          failureReason: outcome.haltReason
            ? `The agent produced no answer: ${outcome.haltReason}.`
            : 'The agent reported completion but produced no answer.',
        });
      }
      await this.tasks.saveAnswer(snapshot.taskId, answer);
      return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
        message: 'Answered. The approved plan only reads the instance, so nothing was changed.',
      });
    }

    if (applied.length === 0) {
      // The tool log, not the model's account of itself. A summary claiming a
      // field was created is contradicted by the absence of an id.
      //
      // The summary is still kept as the task's answer: a run that stopped
      // short (task_986962 computed every value, then stopped to ask for a
      // confirmation it could never receive) has done reading and calculation
      // the person needs in order to re-prompt. The settlement report uses the
      // stored answer as its body, so it reaches the thread with the failure.
      //
      // A run that wrote nothing but reported something - a QA pass that
      // stopped at a precondition, an audit, a run cut short by the step
      // budget - settles as a delivered report, not a failure (task_19049:
      // a correct "BLOCKED: Cascade must run first" was shown as Failed).
      // The report says plainly what was and was not done; the red badge is
      // kept for a run that produced nothing at all.
      const partial = outcome.summary.trim();
      if (partial.length > 0) {
        await this.tasks.saveAnswer(snapshot.taskId, partial);
        return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
          message: REPORT_ONLY_MESSAGE,
        });
      }
      return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
        failureReason:
          outcome.haltReason
            ? `Nothing was changed on the instance: ${outcome.haltReason}.`
            : 'The agent reported completion but changed nothing on the Odoo Online instance.',
      });
    }

    for (const change of applied) {
      await this.narrate(snapshot, change);
    }

    // ADR-081: the reply names what was created on the instance, with the ids
    // Odoo returned - the tool log, not the model's prose, is the evidence.
    await this.tasks.saveAnswer(
      snapshot.taskId,
      [outcome.summary.trim(), applied.map((change) => `- ${change}`).join('\n')]
        .filter((section) => section.length > 0)
        .join('\n\n'),
    );

    /**
     * Through `testing`, not straight to `completed`.
     *
     * The state table has no `implementing -> completed` edge, and taking one
     * anyway is not a cosmetic error: the transition throws *after* the instance
     * has already been written, the job fails, and the queue retries the whole
     * step - which applied the same change three times to a live instance before
     * the task was cancelled. The lifecycle is the authority on what may follow
     * what; a new mode routes through it rather than around it.
     */
    return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
      message: `${applied.length} change(s) applied to the Odoo Online instance across ${outcome.toolCalls} tool call(s).`,
    });
  }

  /**
   * TESTING, on Odoo Online.
   *
   * Runs a second, read-focused pass of the implementation loop (ADR-094) to
   * check what the just-applied plan actually built, rather than only
   * recording that Odoo accepted the writes. Odoo accepting a write is real
   * evidence the schema or record is well-formed - an unknown field type or a
   * malformed view arch is an RPC error, not a silent success - but it is not
   * evidence the *behaviour* the request asked for exists: `odoo_create_field`
   * has no compute/formula parameter at all, so a Monetary field created to be
   * "computed automatically" is, by construction, a static empty column until
   * something else makes it compute - and nothing before this step ever
   * checked that part.
   *
   * Skipped - not failed - when the project grants neither
   * `database_record_write`, `database_record_read` nor `browser_control`:
   * there is no tool this pass could use to check anything, and a task that
   * only ever had schema-write tools available is not broken for lacking a
   * capability it was never granted. The person who scoped the project's
   * permissions made that call, not this task.
   */
  private async validateOdooOnline(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    // Nothing was built, so there is nothing to verify, and a verification
    // pass is a second full tool loop - all cost, no information.
    if (snapshot.plan?.readOnly === true) {
      return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
        message: 'Answered from the instance; nothing was changed.',
      });
    }

    // A run that wrote nothing delivered a report, not a change: there is
    // nothing built to verify, and a second pass would only repeat the reads.
    if (!(await this.changedTheInstance(snapshot))) {
      return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
        message: REPORT_ONLY_MESSAGE,
      });
    }

    const verification = await this.verifyOdooOnline(snapshot);

    await this.tasks.saveTestResults(snapshot.taskId, {
      passed: verification.status === 'passed' ? 1 : 0,
      // Not counted as a failed test: the reply would otherwise read "1 of 1
      // test(s) failed" for a change Odoo accepted. The finding is kept on the
      // suite and in the reply below.
      failed: 0,
      skipped: verification.status === 'skipped' ? 1 : 0,
      suites: [{ name: 'Verification', status: verification.status, detail: verification.detail }],
      simulated: false,
    });

    await this.narrate(snapshot, verification.narration);

    // A FAILED verdict no longer fails the task (task_2978, task_322264): the
    // writes happened and Odoo accepted them, and for a QA request the
    // verdict is often about the module under test rather than about this
    // run. The task completes and the reply carries the verification notes in
    // full, so the person reads the finding instead of a red badge over a run
    // that did its work.
    if (verification.status === 'failed') {
      await this.tasks.appendAnswer(
        snapshot.taskId,
        `\n\n---\n\n${VERIFICATION_NOTES_HEADING}\n\n${verification.detail}`,
      );
      return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
        message: VERIFICATION_NOTES_MESSAGE,
      });
    }

    return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
      message: 'The change was applied to the Odoo Online instance.',
    });
  }

  /**
   * Whether this task's implementation actually wrote to the instance, read
   * from the action log (the same tool list `implementOdooOnline` counts).
   * A read error assumes it did, so verification still runs rather than being
   * skipped on a guess.
   */
  private async changedTheInstance(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    try {
      const actions = await this.tasks.loadPriorActions(snapshot.taskId, 10_000);
      return actions.some((action) => CHANGING_ODOO_TOOLS.includes(action.toolName));
    } catch (error) {
      this.logger.warn(
        `Could not read the actions of ${snapshot.reference}; verifying anyway: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return true;
    }
  }

  /**
   * Checks what `implementOdooOnline` just built, by running the
   * implementation loop again in `'verify'` mode (ADR-094): the same tools
   * except the three schema-write ones, and an instruction to create sample
   * data, read it back, and compare it to hand arithmetic rather than to
   * carry out more of the plan.
   *
   * Deliberately best-effort and never fails the task on its own: a
   * verification pass that itself errors, times out, or finds nothing it can
   * check is recorded as `skipped` with the reason, exactly as a project with
   * no read/browser access at all is. The thing this step must never do is
   * let a verification problem overturn an already-applied, already-approved
   * change - that would be strictly worse than ADR-094 not existing, since a
   * person would see a change they approved reported as failed over a
   * follow-up check's own trouble, not over anything wrong with the change.
   */
  private async verifyOdooOnline(
    snapshot: TaskExecutionSnapshot,
  ): Promise<{ status: 'passed' | 'failed' | 'skipped'; detail: string; narration: string }> {
    const canVerify =
      snapshot.agentPermissions.database_record_write === true ||
      snapshot.agentPermissions.database_record_read === true ||
      snapshot.agentPermissions.browser_control === true;

    if (!canVerify) {
      const detail =
        'This project grants no database read/write or browser access, so there is no tool ' +
        'this pass could use to check the result. Nothing was verified.';
      return {
        status: 'skipped',
        detail,
        narration:
          'No verification was possible: this project has no database read/write or browser ' +
          'permission granted. Each change was accepted by Odoo as it was applied, which is the ' +
          'only check that ran.',
      };
    }

    if (!snapshot.plan) {
      // Nothing to verify a plan-less run against. Should not happen for a
      // task that reached `implementing` on this path, but a missing plan is
      // context to skip on, not a reason to fail an already-applied change.
      return {
        status: 'skipped',
        detail: 'No plan was recorded for this task, so there was nothing to verify against.',
        narration: 'No verification was possible: no implementation plan was recorded.',
      };
    }

    const workspace = await this.acquireWorkspace(snapshot);
    await this.narrate(snapshot, 'Verifying the result against the instance...');

    let outcome;
    try {
      outcome = await this.implementationLoop.run({
        projectId: snapshot.projectId,
        localProviderOnly: snapshot.localProviderOnly,
        modelEntryId: snapshot.modelEntryId,
        modelEntryKind: snapshot.modelEntryKind,
        modelOverride: snapshot.modelOverride,
        prompt: snapshot.prompt,
        projectName: snapshot.projectName,
        projectBrief: snapshot.projectBrief,
        taskReference: snapshot.reference,
        branch: 'the live instance',
        odooVersion: snapshot.odooVersion,
        plan: snapshot.plan,
        agentPermissions: snapshot.agentPermissions,
        executionMode: 'odoo_online',
        mode: 'verify',
        run: async (call) => {
          const result = await this.callTool(snapshot, workspace, call.name, call.input);
          return {
            status: toLoopResult(result.status),
            output: result.output,
            denialReason: result.denialReason,
          };
        },
      });
    } catch (error) {
      // A verification pass that itself breaks is reported as unverified, not
      // as the just-applied change having failed - see the method docstring.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Verification for ${snapshot.reference} could not run: ${message}`);
      return {
        status: 'skipped',
        detail: `The verification pass could not run: ${message}`,
        narration: `Verification could not run (${message}). Each change was accepted by Odoo ` +
          'as it was applied, which is the only check that ran.',
      };
    }

    if (outcome.suspended) {
      // A write tool mid-verification needing approval is unusual (verify
      // mode is meant to read and create small sample data that earlier
      // approvals already cover) but not impossible. Treated as unverified
      // rather than suspending the whole task a second time over a check.
      return {
        status: 'skipped',
        detail: 'The verification pass paused for an approval it was not expected to need.',
        narration:
          'Verification could not finish: it reached an action that required approval. Each ' +
          'change was accepted by Odoo as it was applied, which is the only check that ran.',
      };
    }

    const summary = outcome.summary.trim();
    const verdict = parseVerificationVerdict(summary);

    return {
      status: verdict,
      detail: summary || 'The verification pass produced no summary.',
      narration: summary.length > 0 ? summary : 'Verification finished with no summary.',
    };
  }

  /**
   * PLANNING. Asks the model for a plan, persists it, and requests the approval
   * that gates implementation.
   *
   * The model call is the only part of this step that changed in Phase 3. What did
   * not change is that the plan is validated against a schema, written to the task,
   * and put to a person before anything is modified - so a bad plan is a rejected
   * plan rather than a bad change.
   */
  private async plan(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    await this.narrate(snapshot, 'Creating implementation plan...');

    const workspace = await this.acquireWorkspace(snapshot);
    const analysis = workspace.simulated
      ? null
      : await this.analyser.analyse(workspace.repositoryPath);

    const searchMatches = workspace.simulated
      ? []
      : await this.gatherSearchMatches(workspace, snapshot.prompt);

    // The model the request is about, inferred once here so the candidate files
    // can be ranked against it before either provider sees them (ADR-025).
    const targetModel = inferOdooTarget(snapshot.prompt).model;

    const candidates = workspace.simulated
      ? { excerpts: [], ranked: [] }
      : await this.gatherCandidates(workspace, searchMatches, targetModel);

    let outcome;
    try {
      outcome = await this.planner.createPlan({
                projectId: snapshot.projectId,
        // ADR-055: a project marked local-only keeps the chain to on-host models.
        localProviderOnly: snapshot.localProviderOnly,
        modelEntryId: snapshot.modelEntryId,
        modelEntryKind: snapshot.modelEntryKind,
        modelOverride: snapshot.modelOverride,
        prompt: snapshot.prompt,
        projectName: snapshot.projectName,
        projectBrief: snapshot.projectBrief,
        taskReference: snapshot.reference,
        branch: workspace.branch,
        declaredOdooVersion: snapshot.odooVersion,
        analysis,
        searchMatches,
        excerpts: candidates.excerpts,
        rankedCandidates: candidates.ranked,
        grantedTools: this.grantedToolNames(snapshot),
        ...await (async () => {
          const [documents, conversationContext, projectHistory] = await Promise.all([
            this.attachedDocuments(snapshot),
            this.conversationContext(snapshot),
            this.projectHistory(snapshot),
          ]);
          return { documents, conversationContext, projectHistory };
        })(),
        odooSourcePrefixes: workspace.readOnlyRoots.map((root) => root.prefix),
      });
    } catch (error) {
      return this.failOnModelError(snapshot, 'planning', 'planning', error);
    }

    await this.modelCalls.record({
      taskId: snapshot.taskId,
              operation: 'planning',
      providerId: outcome.providerId,
      model: outcome.model,
      calledExternalService: outcome.calledExternalService,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      durationMs: outcome.usage.durationMs,
      steps: 1,
      boundaryFindings: outcome.boundaryFindings,
      redactionCount: outcome.redactionCount,
    });

    if (outcome.redactionCount > 0) {
      await this.narrate(
        snapshot,
        `The AI data boundary removed ${outcome.redactionCount} item(s) before the request left the platform: ` +
          outcome.boundaryFindings.map((finding) => finding.rule).join(', ') + '.',
      );
    }

    await this.narrate(
      snapshot,
      outcome.calledExternalService
        ? `Plan produced by ${outcome.providerId}/${outcome.model}.`
        : 'Plan produced without a model call: this deployment has no AI provider configured.',
    );

    const plan = outcome.plan;
    await this.tasks.savePlan(snapshot.taskId, plan);

    await this.approvals.request({
      taskId: snapshot.taskId,
      taskReference: snapshot.reference,
              action: 'implementation_plan',
      requiredReason: 'The implementation plan must be approved before any file is modified.',
      context: {
        summary: plan.summary,
        stepCount: plan.steps.length,
        filesToModify: plan.filesToModify.map(
          (file) => `${file.change === 'added' ? '+' : file.change === 'deleted' ? '-' : '~'} ${file.path}`,
        ),
        odooVersion: plan.odooVersion,
        producedBy: plan.generatedBy,
      },
      taskStatus: 'planning',
    });

    await this.narrate(snapshot, 'Waiting for approval.');

    return this.tasks.transition(snapshot.taskId, 'planning', 'waiting_approval', {
      message: 'The implementation plan is awaiting approval.',
    });
  }

  /**
   * IMPLEMENTING. Hands the approved plan to the model, which carries it out
   * through tools.
   *
   * The model chooses what to read and what to write; every call it makes goes
   * through the same mediated path the workflow uses, so the permission validator
   * and the approval gate apply to it exactly as they do to a call made here
   * (ADR-020).
   *
   * What the model reports is not what gets recorded. The authoritative account of
   * what changed comes from `git diff` afterwards, so a model that claims a change
   * it did not make is contradicted by the diff rather than believed.
   */
  private async implement(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    if (!snapshot.plan) {
      return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
        failureReason: 'The task reached implementation with no approved plan.',
      });
    }

    const workspace = await this.acquireWorkspace(snapshot);

    if (workspace.simulated) {
      return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
        failureReason:
          'There is no repository to modify. Connect one to this project before submitting a change.',
      });
    }

    await this.narrate(snapshot, 'Applying the approved plan...');

    let outcome;
    try {
      outcome = await this.implementationLoop.run({
                projectId: snapshot.projectId,
        // ADR-055: a project marked local-only keeps the chain to on-host models.
        localProviderOnly: snapshot.localProviderOnly,
        modelEntryId: snapshot.modelEntryId,
        modelEntryKind: snapshot.modelEntryKind,
        modelOverride: snapshot.modelOverride,
        prompt: snapshot.prompt,
        projectName: snapshot.projectName,
        projectBrief: snapshot.projectBrief,
        taskReference: snapshot.reference,
        branch: workspace.branch,
        odooVersion: snapshot.odooVersion,
        plan: snapshot.plan,
        agentPermissions: snapshot.agentPermissions,
        executionMode: snapshot.executionMode,
        odooSourcePrefixes: workspace.readOnlyRoots.map((root) => root.prefix),
        // ADR-092: parallelised with Promise.all even though it is currently
        // the only async context here, so adding more later stays fast.
        priorProgress: await this.priorProgress(snapshot),
        run: async (call) => {
          const outcome = await this.callTool(snapshot, workspace, call.name, call.input);
          return {
            status: toLoopResult(outcome.status),
            output: outcome.output,
            denialReason: outcome.denialReason,
          };
        },
      });
    } catch (error) {
      return this.failOnModelError(snapshot, 'implementing', 'implementation', error);
    }

    await this.modelCalls.record({
      taskId: snapshot.taskId,
              operation: 'implementation',
      providerId: outcome.providerId,
      model: outcome.model,
      calledExternalService: outcome.calledExternalService,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      durationMs: outcome.usage.durationMs,
      steps: outcome.steps,
      toolCalls: outcome.toolCalls,
      boundaryFindings: outcome.boundaryFindings,
      redactionCount: outcome.redactionCount,
      haltReason: outcome.haltReason,
    });

    if (outcome.summary.trim().length > 0) {
      await this.narrate(snapshot, outcome.summary.trim());
    }

    // A tool needed an approval. The task has already been moved to
    // waiting_approval by callTool, so the run simply ends here.
    if (outcome.suspended) return false;

    if (outcome.haltReason) {
      await this.narrate(snapshot, `The agent stopped early: ${outcome.haltReason}.`);
    }

    // git is the authority on what changed, not the model.
    const diff = await this.git.diff(workspace.repositoryPath, workspace.baseCommit ?? 'HEAD');

    const modified: ModifiedFile[] = diff.files.map((file) => ({
      path: file.path,
      change: file.change === 'renamed' ? 'modified' : file.change,
      summary:
        snapshot.plan?.filesToModify.find((planned) => planned.path === file.path)?.reason ??
        'Changed while carrying out the approved plan',
      linesAdded: file.linesAdded,
      linesRemoved: file.linesRemoved,
    }));

    await this.tasks.saveModifiedFiles(snapshot.taskId, modified);
    await this.tasks.saveDiffStats(snapshot.taskId, {
      filesChanged: diff.files.length,
      linesAdded: diff.linesAdded,
      linesRemoved: diff.linesRemoved,
      patchTruncated: diff.patchTruncated,
      toolCalls: outcome.toolCalls,
    });
    // Retained with the task: the workspace is destroyed when the run ends, so
    // this is the only copy a reviewer will have.
    await this.tasks.saveDiffPatch(snapshot.taskId, diff.patch);

    /**
     * ADR-081: the model's account of its work becomes the body of the reply
     * the thread shows - but only once git confirms there is work to account
     * for (a change, or a pull). A summary claiming edits over an empty diff is
     * exactly what the gate below fails, and it must not reach the person as if
     * it were true.
     */
    const summary = outcome.summary.trim();

    /**
     * A plan that named no file is a request whose deliverable is not a file:
     * a pull, or an inspection ("is this commit pushed?", "what is on Staging?").
     * Its answer is kept on the task for the same reason a chat's is, and the
     * gate below must not read an honest empty diff as a model that did nothing.
     *
     * `planFiles === 0` is false when the plan is absent, so a change task with
     * no plan (or one that named files) keeps the strict rule untouched.
     */
    const planFiles = snapshot.plan?.filesToModify.length;
    const readOnlyPlan = planFiles === 0;

    if (summary.length > 0 && (modified.length > 0 || outcome.pulled || readOnlyPlan)) {
      await this.tasks.saveAnswer(snapshot.taskId, summary);
    }

    if (modified.length === 0) {
      /**
       * A pull that reported success is work, even though it changed no file.
       *
       * "Pull the latest changes" is a request whose whole result is that the
       * branch moved - or that there was nothing to move, which is the same
       * success. The diff is empty in both cases, so the gate below would read a
       * fulfilled request as a model that did nothing and fail the task, which is
       * exactly what happened: the model correctly refused to invent a file
       * change and was failed for it.
       *
       * The task completes here rather than moving on to commit and push: there
       * is nothing to commit, and pushing would be a no-op the platform would
       * then have to report as a delivery (ADR-060).
       */
      if (outcome.pulled) {
        const { outcome: pull, branch, commits } = outcome.pulled;

        await this.tasks.saveDiffStats(snapshot.taskId, {
          filesChanged: 0,
          linesAdded: 0,
          linesRemoved: 0,
          patchTruncated: false,
          toolCalls: outcome.toolCalls,
          pull: { outcome: pull, branch, commits },
        });

        await this.narrate(
          snapshot,
          pull === 'up_to_date'
            ? `${branch} was already up to date with the remote; nothing to pull.`
            : `Pulled ${commits} commit(s) into ${branch}. No file in this plan needed changing.`,
        );

        // Straight to testing rather than committing: there is nothing to
        // commit, and validation is where a repository task settles when it has
        // no commit to make - which is exactly how a chat task completes (see
        // `completeChat`). The edge out of `implementing` exists for that reason
        // and this is the same shape of task.
        return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
          message:
            pull === 'up_to_date'
              ? `${branch} is already at the remote tip. There was nothing new to pull.`
              : `Pulled ${commits} commit(s) into ${branch}. Nothing further was asked for.`,
        });
      }

      /**
       * The approved plan named no file, so nothing was ever going to change.
       *
       * An inspection request - "is this commit pushed?", "what is on Staging?" -
       * plans read-only steps, and a model that answers it correctly leaves the
       * working tree exactly as it found it. Failing that as "no change to the
       * working tree" reports a fulfilled request as a broken one, which reads
       * to a person as the platform being unable to do what it was asked.
       *
       * The task still passes through `testing` (the state machine keeps
       * `implementing -> completed` absent, ADR-018), where a clean tree
       * completes it - exactly the route a pull-only task takes. The guard that
       * matters is untouched below: a plan that DID name files and produced an
       * empty diff still fails.
       */
      if (readOnlyPlan) {
        if (summary.length === 0) {
          return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
            failureReason: outcome.haltReason
              ? `The agent produced no answer: ${outcome.haltReason}.`
              : 'The agent reported completion but produced no answer.',
          });
        }

        return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
          message:
            (snapshot.plan?.delivery ?? 'commit') === 'push_existing'
              ? 'Nothing to change: the plan delivers the commits already on the branch.'
              : 'Answered. The approved plan named no file to change, so there is nothing to commit.',
        });
      }

      /**
       * The model reported completion but changed nothing.
       *
       * Reported as a failure rather than passed on, because the alternative is a
       * task that reaches "completed" with an empty commit and a summary claiming
       * work was done - which is worse than a visible failure.
       */
      return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
        failureReason:
          outcome.haltReason
            ? `No change was made to the working tree: ${outcome.haltReason}.`
            : 'The agent reported completion but made no change to the working tree.',
      });
    }

    await this.callTool(snapshot, workspace, 'git_diff', {});

    return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
      message: `${modified.length} file(s) changed, +${diff.linesAdded}/-${diff.linesRemoved} across ${outcome.toolCalls} tool call(s). Running validation.`,
    });
  }

  /**
   * IMPLEMENTING, for a chat task (ADR-029).
   *
   * Runs the conversational loop instead of the plan-carrying one. There is no
   * plan and no diff to check the model against: the deliverable is the
   * natural-language answer, saved on the task and narrated so it survives the
   * destroyed workspace. A write tool pauses the task for the `chat_edit`
   * approval through the same callTool path a change task uses, and the run
   * resumes into implementing once a person decides.
   */
  private async implementChat(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const workspace = await this.acquireWorkspace(snapshot);
    await this.narrate(snapshot, 'Thinking about your request...');

    let outcome;
    try {
      outcome = await this.chatLoop.run({
                projectId: snapshot.projectId,
        // ADR-055: a project marked local-only keeps the chain to on-host models.
        localProviderOnly: snapshot.localProviderOnly,
        modelEntryId: snapshot.modelEntryId,
        modelEntryKind: snapshot.modelEntryKind,
        modelOverride: snapshot.modelOverride,
        prompt: snapshot.prompt,
        projectName: snapshot.projectName,
        projectBrief: snapshot.projectBrief,
        taskReference: snapshot.reference,
        branch: workspace.branch,
        odooVersion: snapshot.odooVersion,
        agentPermissions: snapshot.agentPermissions,
        hasModule: snapshot.hasModule,
        executionMode: snapshot.executionMode,
        ...await (async () => {
          const [documents, conversationContext, projectHistory, priorProgress] = await Promise.all([
            this.attachedDocuments(snapshot),
            this.conversationContext(snapshot),
            this.projectHistory(snapshot),
            this.priorProgress(snapshot),
          ]);
          return { documents, conversationContext, projectHistory, priorProgress };
        })(),
        odooSourcePrefixes: workspace.readOnlyRoots.map((root) => root.prefix),
        run: async (call) => {
          const result = await this.callTool(snapshot, workspace, call.name, call.input);
          return {
            status: toLoopResult(result.status),
            output: result.output,
            denialReason: result.denialReason,
          };
        },
      });
    } catch (error) {
      return this.failOnModelError(snapshot, 'implementing', 'chat', error);
    }

    await this.modelCalls.record({
      taskId: snapshot.taskId,
            operation: 'chat',
      providerId: outcome.providerId,
      model: outcome.model,
      calledExternalService: outcome.calledExternalService,
      inputTokens: outcome.usage.inputTokens,
      outputTokens: outcome.usage.outputTokens,
      durationMs: outcome.usage.durationMs,
      steps: outcome.steps,
      toolCalls: outcome.toolCalls,
      boundaryFindings: outcome.boundaryFindings,
      redactionCount: outcome.redactionCount,
      haltReason: outcome.haltReason,
    });

    // A write tool needed the `chat_edit` approval. callTool has already
    // requested the approval and moved the task to waiting_approval, so the run
    // simply ends here and resumes once a person decides.
    if (outcome.suspended) return false;

    const answer = outcome.answer.trim();

    if (answer.length > 0) {
      await this.tasks.saveAnswer(snapshot.taskId, answer);
      await this.narrate(snapshot, answer);
    }

    if (outcome.haltReason) {
      await this.narrate(snapshot, `The agent stopped early: ${outcome.haltReason}.`);
    }

    // An approved write has to be reviewable, and - since ADR-053 - landable.
    // A workspace with no clone (an `ai_project` without a repository, or an
    // `odoo_online` instance) has no filesystem a write could have produced a
    // change in, so a diff is only asked for where one can exist. Asking anyway
    // would fail the task after the model had already been paid for.
    const diff = workspace.simulated
      ? null
      : await this.git.diff(workspace.repositoryPath, workspace.baseCommit ?? 'HEAD');

    if (diff && diff.files.length > 0) {
      const modified: ModifiedFile[] = diff.files.map((file) => ({
        path: file.path,
        change: file.change === 'renamed' ? 'modified' : file.change,
        summary: 'Changed in conversation, with your approval',
        linesAdded: file.linesAdded,
        linesRemoved: file.linesRemoved,
      }));

      await this.tasks.saveModifiedFiles(snapshot.taskId, modified);
      await this.tasks.saveDiffStats(snapshot.taskId, {
        filesChanged: diff.files.length,
        linesAdded: diff.linesAdded,
        linesRemoved: diff.linesRemoved,
        patchTruncated: diff.patchTruncated,
        toolCalls: outcome.toolCalls,
      });
      await this.tasks.saveDiffPatch(snapshot.taskId, diff.patch);
    }

    const wrote = diff !== null && diff.files.length > 0;

    // The platform never works or pushes to `main` directly (ADR-021, ADR-028).
    // A clone-backed task on a main-targeted environment works on a branch of its
    // own instead (ADR-046), so this only trips where the work happens in place
    // on the environment's branch - on-premise. An approved write is then kept as
    // the retained diff and not committed, exactly as before ADR-053, and the
    // person is told how to land it.
    if (wrote && workspace.branch === 'main') {
      await this.narrate(
        snapshot,
        'The approved change was written, but it was not committed: this conversation ' +
          'is on the main branch, and the platform never works or pushes to main directly ' +
          '(ADR-021, ADR-028). The diff is on the task. Submit the change as a development ' +
          'request against a development or staging environment to land it.',
      );

      return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
        message: 'Answered. The approved change was not committed: main is not worked on directly.',
      });
    }

    // ADR-095: a chat task that wrote files now passes through `testing` exactly
    // as a change task does, instead of going straight to `committing`. Chat
    // used to skip validation entirely for any write, which is exactly the gap
    // that let an unreviewed, untested change land through a conversation that
    // happened to use a write tool - the person asked for one toggle-free mode
    // that still always tests, and this is the other half of that: `completeChat`
    // (TESTING) runs `validate()` when there is something to validate, instead
    // of completing unconditionally.
    if (wrote) {
      return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
        message: `${diff.files.length} file(s) changed, +${diff.linesAdded}/-${diff.linesRemoved} ` +
          `across ${outcome.toolCalls} tool call(s). Running validation.`,
      });
    }

    // A chat task that answered a question and changed nothing completes
    // successfully. There is no "made no change to the working tree" failure
    // here - that is a change-task rule, and a chat's deliverable is the answer.
    // The state machine has no implementing -> completed edge (ADR-018), so the
    // task passes through `testing`, where the chat branch completes it at once:
    // a conversation with nothing to land has nothing to validate, commit or push.
    //
    // But a chat with no answer and nothing written has no deliverable at all.
    // The empty-answer guard on the model provider (ai-sdk-model-provider.ts)
    // and the failover chain reading it (failover-model-provider.ts) exist to
    // stop this upstream, by treating "answered nothing" as a retryable failure
    // that moves to the next provider - so reaching here with an empty answer
    // means every provider in the chain either agreed there was nothing to say,
    // or the loop halted early (budget, a denial) before producing one. Either
    // way, "completed" with a blank answer is the outcome task_355199 hit: no
    // error anywhere, an event log reading "Answered.", and nothing for the
    // person to read. Reported as a failure for the same reason an unchanged
    // working tree is: a visible failure is recoverable, a silent non-answer
    // is not.
    if (answer.length === 0) {
      return this.tasks.transition(snapshot.taskId, 'implementing', 'failed', {
        failureReason: outcome.haltReason
          ? `The agent produced no answer: ${outcome.haltReason}.`
          : 'The agent reported completion but produced no answer.',
      });
    }

    // Same exit as a change task that changed nothing: the repository lifecycle
    // owns `implementing -> testing`, so a conversation that only answered uses
    // it instead of completing here.
    return this.tasks.transition(snapshot.taskId, 'implementing', 'testing', {
      message: `Answered in ${outcome.steps} step(s) across ${outcome.toolCalls} tool call(s).`,
    });
  }

  /**
   * TESTING, on a chat task.
   *
   * ADR-095: a chat that wrote files now runs the same `validate()` a change
   * task does, rather than completing unconditionally - closing the gap
   * `implementChat` already closed on its side (routing a write through
   * `testing` instead of straight to `committing`). A chat that only
   * answered, with nothing in the working tree to validate, still completes
   * at once: there is genuinely nothing for `validate()` to check, and
   * calling it anyway would mean asking the repository's own test runner to
   * grade a diff that does not exist.
   */
  private async completeChat(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const workspace = await this.acquireWorkspace(snapshot);

    if (!workspace.simulated) {
      const status = await this.git.status(workspace.repositoryPath);
      if (!status.clean) return this.validate(snapshot);
    }

    return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
      message: 'Answered.',
    });
  }

  /**
   * Commits this branch has that its remote-tracking ref does not, or null when
   * the comparison cannot be made.
   *
   * Null means "unknown", never zero: a branch that has never been fetched has no
   * `origin/<branch>` to count against, and reporting that as 0 would say "already
   * at the remote tip" about a branch nobody has compared with anything.
   */
  private async unpushedCount(workspace: Workspace): Promise<number | null> {
    const tracking = `origin/${workspace.branch}`;
    const resolved = await this.git.resolveRef(workspace.repositoryPath, tracking);
    if (!resolved) return null;

    return this.git.countCommits(workspace.repositoryPath, tracking, workspace.branch);
  }

  /**
   * TESTING. Runs the validation tools named in the plan.
   *
   * These remain simulated (ADR-019): each executes repository code, which is the
   * risk the isolation boundary exists for. The step is real in every other
   * respect - it runs through the tool layer, records actions, and its results are
   * persisted - so replacing the tools is the whole of Phase 4.
   */
  private async validate(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const workspace = await this.acquireWorkspace(snapshot);

    // A configured deployment runs the repository's own tests (ADR-027). One that
    // is not falls through to the simulated tools below, and says so.
    if (this.validation.available) {
      const resumed = await this.validateForReal(snapshot, workspace);
      if (resumed !== null) return resumed;
    }

    await this.narrate(
      snapshot,
      'Running validation. These results are simulated: executing repository code requires the isolated workspace of a later phase.',
    );

    const suites: TaskTestResults['suites'][number][] = [];
    let passed = 0;
    let failed = 0;

    for (const toolName of snapshot.plan?.validation ?? ['run_linter']) {
      const result = await this.callTool(snapshot, workspace, toolName, {});
      if (result.status === 'suspended') return false;

      const ok = result.status === 'succeeded';
      suites.push({
        name: toolName,
        status: ok ? 'passed' : 'failed',
        ...(ok ? {} : { detail: 'The tool did not complete successfully.' }),
      });
      if (ok) passed += 1;
      else failed += 1;

      await this.pause();
    }

    const results: TaskTestResults = { passed, failed, skipped: 0, suites, simulated: true };
    await this.tasks.saveTestResults(snapshot.taskId, results);

    // "Validation passed, simulated" reads as a pass, especially when it follows a
    // line explaining that the real run was skipped. Say what did not happen.
    await this.narrate(
      snapshot,
      failed === 0
        ? `Validation reported ${passed} simulated step(s). No repository code was ` +
          'executed, so this is not evidence the change works.'
        : `Validation failed: ${failed} of ${passed + failed} simulated step(s).`,
    );

    if (failed > 0) {
      return this.tasks.transition(snapshot.taskId, 'testing', 'failed', {
        failureReason: `${failed} validation step(s) failed.`,
      });
    }

    if (workspace.simulated) {
      return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
        message: 'Validation passed. No repository is connected, so no commit was made.',
      });
    }

    /**
     * Nothing to commit, so nothing to push: the task is done.
     *
     * A pull-only request reaches here with a clean tree and no file change to
     * commit, and the previous behaviour fell through to `git_commit`, which
     * stages nothing and fails with "nothing to commit" - a task failed for
     * having done exactly what was asked. `git status` is the authority on
     * whether there is anything to commit, and it is the same call the commit
     * itself would make implicitly.
     */
    const status = await this.git.status(workspace.repositoryPath);
    if (status.clean) {
      /**
       * A clean tree is not the same as "nothing to deliver" (ADR-083).
       *
       * A request to push commits that are already on the branch approves a plan
       * whose only work is the push: the tree is clean because there was nothing
       * to author, and the commits to send pre-date the task. Completing here -
       * "nothing to commit or push" - is the false success this exists to remove,
       * so the ahead count decides instead of the tree.
       *
       * Only an explicit `push_existing` plan may reach the push from a clean
       * tree. A read-only inspection (ADR-082) also runs with a clean tree and
       * must never push, which is why this cannot be inferred from the status.
       */
      if ((snapshot.plan?.delivery ?? 'commit') === 'push_existing') {
        const ahead = await this.unpushedCount(workspace);

        if (ahead !== null && ahead > 0) {
          return this.tasks.transition(snapshot.taskId, 'testing', 'committing', {
            message:
              `Nothing to commit: ${ahead} commit(s) on ${workspace.branch} are not on ` +
              `origin/${workspace.branch}. Preparing the push.`,
          });
        }

        return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
          message:
            ahead === null
              ? `There was nothing to commit, and ${workspace.branch} has no fetched ` +
                'remote to compare against, so nothing was pushed.'
              : `There was nothing to commit, and ${workspace.branch} is already at the ` +
                'remote tip: nothing was pushed.',
        });
      }

      return this.tasks.transition(snapshot.taskId, 'testing', 'completed', {
        message:
          'The working tree is unchanged: there is nothing to commit or push. ' +
          'Any work this task did was on the branch itself.',
      });
    }

    return this.tasks.transition(snapshot.taskId, 'testing', 'committing');
  }

  /**
   * Runs the repository's own Odoo modules (ADR-027).
   *
   * Returns null when the runner declined - a series with no configured runtime,
   * a change touching no module - so the caller falls through to the simulated
   * path rather than failing a task for a reason the person cannot act on. The
   * reason is narrated either way, because "validation was skipped" without a
   * reason is worse than no validation.
   */
  private async validateForReal(
    snapshot: TaskExecutionSnapshot,
    workspace: Workspace,
  ): Promise<boolean | null> {
    // git is the authority on what changed here too. The plan is a statement of
    // intent; the modules to install are the ones actually touched.
    const diff = await this.git.diff(workspace.repositoryPath, workspace.baseCommit ?? 'HEAD');
    const modules = changedModules(diff.files.map((file) => file.path));

    const outcome = await this.validation.run({
      taskReference: snapshot.reference,
      attempt: 1,
      repositoryPath: workspace.repositoryPath,
      metadataPath: workspace.metadataPath,
      odooVersion: workspace.odooVersion ?? snapshot.odooVersion,
      modules,
    });

    if (!outcome.ran) {
      await this.narrate(snapshot, outcome.skippedReason ?? 'Validation was skipped.');
      return null;
    }

    const results: TaskTestResults = outcome.results ?? {
      passed: 0,
      failed: 1,
      skipped: 0,
      suites: [],
      simulated: false,
    };

    await this.tasks.saveTestResults(snapshot.taskId, results);

    await this.narrate(
      snapshot,
      results.failed === 0
        ? `Validation passed on ${outcome.runtime}: ${results.passed} test(s) in ` +
          `${modules.join(', ')}, in ${Math.round(outcome.durationMs / 1000)}s.`
        : `Validation failed on ${outcome.runtime}: ${results.failed} failure(s)` +
          (outcome.fatal ? `. The run stopped early: ${outcome.fatal}` : '.'),
    );

    if (results.failed > 0) {
      return this.tasks.transition(snapshot.taskId, 'testing', 'failed', {
        failureReason:
          outcome.fatal ??
          `${results.failed} test(s) failed when the change was run against ${outcome.runtime}.`,
      });
    }

    return this.tasks.transition(snapshot.taskId, 'testing', 'committing');
  }

  /** COMMITTING. Commits locally, then requests approval for the push. */
  private async commit(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const workspace = await this.acquireWorkspace(snapshot);

    /**
     * A `push_existing` plan has nothing to author (ADR-083): the commits it
     * delivers were made before the task, so `git_commit` would stage nothing and
     * fail with "nothing to commit" - the task failed for doing what was asked.
     * The branch tip is recorded as the commit this task settles at, which is what
     * the push verification and the settlement report read.
     *
     * The check is on the tree, not on the plan alone: a plan may say
     * `push_existing` and still leave the model having written something, and that
     * work must be committed rather than silently left behind.
     */
    const cleanTree = (await this.git.status(workspace.repositoryPath)).clean;
    let commit: string;
    /**
     * The message of the commit this task made, when it made one. A
     * `push_existing` task authors nothing, so the approval shows no message
     * rather than the message of a commit it did not write.
     */
    let commitMessage: string | null = null;

    if (cleanTree) {
      if ((snapshot.plan?.delivery ?? 'commit') !== 'push_existing') {
        return this.tasks.transition(snapshot.taskId, 'committing', 'completed', {
          message: 'There was nothing to commit: the working tree is clean.',
        });
      }

      const ahead = (await this.unpushedCount(workspace)) ?? 0;
      commit = await this.git.revParse(workspace.repositoryPath, 'HEAD');
      await this.tasks.saveCommitHash(snapshot.taskId, commit);
      await this.narrate(
        snapshot,
        `Nothing to author: ${ahead} commit(s) already on ${workspace.branch} are not on ` +
          'the remote. Preparing to push them.',
      );
    } else {
      const message = commitMessageFor(snapshot);
      commitMessage = message.split('\n')[0];

      const result = await this.callTool(snapshot, workspace, 'git_commit', { message });

      if (result.status === 'suspended') return false;
      if (result.status !== 'succeeded') {
        return this.tasks.transition(snapshot.taskId, 'committing', 'failed', {
          failureReason: 'The commit could not be created.',
        });
      }

      commit = await this.git.revParse(workspace.repositoryPath, 'HEAD');
      await this.tasks.saveCommitHash(snapshot.taskId, commit);
      await this.narrate(snapshot, `Committed ${commit.slice(0, 8)} on ${workspace.branch}.`);
    }

    // On-premise pushes to the remote the selected repository already carries,
    // rather than to a URL the platform cloned from (ADR-028). It reaches the same
    // approval gate as every other mode: the commit is local until a person says
    // it may leave.
    const onPremise = snapshot.executionMode === 'on_premise';

    if (snapshot.grantedApprovals.includes('git_push')) {
      return this.tasks.transition(snapshot.taskId, 'committing', 'pushing');
    }

    /**
     * A non-production task pushes without waiting for a person (ADR-041).
     *
     * The approval exists so that nothing leaves the platform unasked (ADR-021), and
     * that stays true here in the only sense that matters: the deployment asked, once,
     * by setting GIT_AUTO_PUSH_ON_TASK, and the request is limited to `development`
     * and `staging`. Production is unaffected because a task cannot target it at all
     * — it is refused at task creation, before this point is reachable. A task with no
     * resolved environment keeps the approval: the narrower behaviour is the default
     * when the platform does not know what it is pushing to.
     *
     * Recorded rather than silent, so "who authorised this push" has an answer beyond
     * the configuration file it came from.
     */
    if (
      this.config.git.pushEnabled &&
      this.config.git.autoPushOnTask &&
      isNonProductionTarget(snapshot)
    ) {
      /**
       * Nowhere to push is a fact about the project, not a failure of this task.
       *
       * A project created before its repository had a remote — or one whose directory
       * was never connected — reaches here with the change committed locally. Failing
       * the task would blame the person's request for a missing remote and lose the
       * work's status along with it, so this completes and says what is missing, the
       * same way the disabled-push branch below does.
       */
      const remote = onPremise
        ? await this.git.originUrl(workspace.repositoryPath)
        : workspace.repositoryUrl;

      if (!remote) {
        await this.narrate(
          snapshot,
          `Committed on ${workspace.branch}. This project has no remote configured, so nothing ` +
            'was pushed. Connect the project to a repository, or create it through Cartenz so ' +
            'that its GitHub repository is created with it.',
        );

        return this.tasks.transition(snapshot.taskId, 'committing', 'completed', {
          message:
            `Commit ${commit.slice(0, 8)} is on ${workspace.branch} locally. The project has ` +
            'no remote, so nothing was pushed.',
        });
      }

      await this.audit.record({
        event: AUDIT_EVENTS.TASK_PUSH_AUTO_APPROVED,
                projectId: snapshot.projectId,
        userId: null,
        metadata: {
          branch: workspace.branch,
          commit: commit.slice(0, 12),
          environment: snapshot.targetEnvironment?.name ?? null,
          environmentKind: snapshot.targetEnvironment?.kind ?? null,
        },
      });

      /**
       * The grant the tool gate reads, written before the task leaves `committing`.
       *
       * ADR-041 lets a deployment push development and staging work without a
       * per-task approval, but the gate guarding every operation that leaves the
       * platform consults approval *rows*, not this configuration. Deciding here
       * and not recording it is what made one push produce two or three identical
       * prompts: the gate refused the push the workflow had just authorised, the
       * suspension out of `pushing` was illegal, the job died, and each retry
       * asked again. Recording it makes the two agree, and the record names the
       * configuration that authorised it, so "who approved this" still has an
       * answer.
       */
      await this.approvals.autoGrant({
        taskId: snapshot.taskId,
        taskReference: snapshot.reference,
        action: 'git_push',
        requiredReason:
          'This deployment pushes development and staging work automatically ' +
          '(GIT_AUTO_PUSH_ON_TASK=true), so the push is authorised by configuration ' +
          'rather than by a person.',
        context: {
          branch: workspace.branch,
          commit: commit.slice(0, 12),
          baseBranch: workspace.baseBranch,
        },
        taskStatus: 'committing',
        authorisedBy: 'GIT_AUTO_PUSH_ON_TASK=true',
      });

      await this.narrate(
        snapshot,
        `Pushing ${workspace.branch} to the remote without an approval: this deployment ` +
          'pushes development and staging work automatically (GIT_AUTO_PUSH_ON_TASK=true).',
      );

      return this.tasks.transition(snapshot.taskId, 'committing', 'pushing');
    }

    // With pushing disabled at the process layer, asking for push approval would
    // be asking a person to authorise something the platform cannot do (ADR-021
    // s1). An approval that cannot lead to the act it names teaches people that
    // approvals are decoration, so the task completes instead and says why.
    if (!this.config.git.pushEnabled) {
      // Where the commit now sits differs by mode, and saying it wrongly sends
      // somebody looking in the wrong place: on-premise committed in the
      // directory they selected, every other mode in a workspace the platform
      // will destroy.
      const where = onPremise
        ? 'the commit stays in the selected local directory'
        : 'the branch stays in the workspace';

      await this.narrate(
        snapshot,
        `Committed on ${workspace.branch}. Pushing is disabled on this server ` +
          `(GIT_PUSH_ENABLED=false), so ${where} and the ` +
          'diff is on the task. Review it there, or ask an operator to enable ' +
          'pushing if this platform should write to the repository.',
      );

      return this.tasks.transition(snapshot.taskId, 'committing', 'completed', {
        message:
          `Commit ${commit.slice(0, 8)} is ready on ${workspace.branch}. Pushing is disabled ` +
          'on this server, so nothing was sent to the repository.',
      });
    }

    await this.approvals.request({
      taskId: snapshot.taskId,
      taskReference: snapshot.reference,
              action: 'git_push',
      requiredReason:
        'Pushing the branch sends the change to the connected repository, outside the platform.',
      context: {
        branch: workspace.branch,
        commit: commit.slice(0, 12),
        baseBranch: workspace.baseBranch,
        ...(commitMessage ? { commitMessage } : {}),
      },
      taskStatus: 'committing',
    });

    return this.tasks.transition(snapshot.taskId, 'committing', 'waiting_approval', {
      message: 'The push is awaiting approval.',
    });
  }

  /** PUSHING. Real once GIT_PUSH_ENABLED=true; refused at the process layer otherwise. */
  private async push(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    // ADR-054: a push that promotes work into a staging (or main-named) branch
    // takes a per-client backup first, so a promotion always has an immediately
    // preceding restore point. A push whose backup fails does not proceed.
    const backupDecision = await this.backupBeforePush(snapshot);
    if (backupDecision !== null) return backupDecision;

    const workspace = await this.acquireWorkspace(snapshot);
    const result = await this.callTool(snapshot, workspace, 'git_push', {
      // The commit this task recorded making. The tool refuses to report success
      // when the branch in this workspace is not that commit.
      ...(snapshot.commitHash ? { commit: snapshot.commitHash } : {}),
    });

    if (result.status === 'suspended') return false;
    if (result.status !== 'succeeded') {
      /**
       * The tool's own words, not a generic sentence.
       *
       * A push that was reported as successful by git but did not put this task's
       * commit on the remote fails here with an explanation naming both commits,
       * and that explanation is the only thing that tells an operator whether the
       * work is on GitHub. Replacing it with "The push did not complete" was how a
       * lost commit stayed invisible.
       */
      const detail =
        typeof result.output.error === 'string' ? ` ${result.output.error}` : '';

      return this.tasks.transition(snapshot.taskId, 'pushing', 'failed', {
        failureReason: `The push did not complete.${detail}`,
      });
    }

    const commit =
      typeof result.output.commit === 'string' ? result.output.commit.slice(0, 8) : null;

    await this.narrate(
      snapshot,
      commit
        ? `Pushed ${workspace.branch} to the remote repository, verified at commit ${commit}.`
        : `Pushed ${workspace.branch} to the remote repository.`,
    );

    return this.tasks.transition(snapshot.taskId, 'pushing', 'completed', {
      message: commit
        ? `Branch ${workspace.branch} was pushed to the remote repository at commit ${commit}.`
        : `Branch ${workspace.branch} was pushed to the remote repository.`,
    });
  }

  /**
   * The pre-push restore point (ADR-054).
   *
   * Returns null when the push may proceed (a backup was taken, or there was
   * nothing to back up and the reason is narrated), or the result of failing
   * the task when the backup itself failed. Three outcomes are deliberately
   * distinct:
   *
   *  - `taken`: narrated with the backup's own id, so the restore point is
   *    findable from the task record.
   *  - `skipped` (no provisioned instance, or no script on this deployment):
   *    narrated and the push proceeds. Failing the push would blame the person
   *    for a fact about the project or the host, and would break every push on
   *    a deployment that has not installed the script.
   *  - `failed`: the task fails and nothing is pushed. A promotion without its
   *    restore point is the one case the backup exists to prevent.
   *
   * Only a staging-kind environment or a main-named branch is guarded: a
   * development push is routine, and a snapshot per development push would
   * fill the disk with near-identical backups.
   */
  private async backupBeforePush(snapshot: TaskExecutionSnapshot): Promise<boolean | null> {
    const guarded =
      snapshot.targetEnvironment?.kind === 'staging' || snapshot.targetBranch === 'main';
    if (!guarded) return null;

    const outcome = await this.backups.run(snapshot.projectId, {
      reason: 'pre_push',
      taskId: snapshot.taskId,
      userId: null,
    });

    if (outcome.kind === 'taken') {
      await this.narrate(
        snapshot,
        `Restore point taken before the push: backup ${outcome.backup.backupId ?? outcome.backup.id} ` +
          (outcome.backup.path ? `at ${outcome.backup.path}.` : 'recorded on the project.'),
      );
      return null;
    }

    if (outcome.kind === 'skipped') {
      await this.narrate(
        snapshot,
        `No backup was taken before this push: ${outcome.message}`,
      );
      return null;
    }

    await this.narrate(
      snapshot,
      `The push was not performed: the pre-push backup failed. ${outcome.message}`,
    );

    return this.tasks.transition(snapshot.taskId, 'pushing', 'failed', {
      failureReason: `The pre-push backup failed, so nothing was pushed: ${outcome.message}`,
    });
  }

  // -------------------------------------------------------------------------
  // Model support
  // -------------------------------------------------------------------------

  /**
   * The tools this project grants, by name.
   *
   * Named in the system prompt so the model knows what it can do. It is not what
   * enforces the limit - the permission validator does that on every call - but a
   * model told the truth about its tools wastes less of its budget discovering it.
   */
  private grantedToolNames(snapshot: TaskExecutionSnapshot): string[] {
    return this.registry
      .all()
      .filter((tool) => tool.availableToModel)
      .filter((tool) => toolAllowedInMode(tool, snapshot.executionMode))
      .filter((tool) => snapshot.agentPermissions[tool.permission] === true)
      .map((tool) => tool.name);
  }

  /**
   * Reads the files a search matched, ordered by how they relate to the model.
   *
   * The ordering is the point (ADR-025). Search results arrive in the order the
   * walker found them, and a text search cannot distinguish a file that extends
   * `sale.order` from one that mentions it in a comment. On a real repository that
   * put a dashboard file first and a plan targeted it, while the module that
   * actually extends the model went unread.
   *
   * More paths are read than are sent, because ranking requires reading: a file
   * cannot be judged on its name. The read is bounded so a broad search cannot
   * turn into reading the repository.
   */
  private async gatherCandidates(
    workspace: Workspace,
    matches: readonly CodeSearchMatch[],
    targetModel: string,
  ): Promise<{
    excerpts: { path: string; content: string }[];
    ranked: { path: string; relevance: ModelRelevance }[];
  }> {
    const paths = [...new Set(matches.map((match) => match.path))].slice(0, CANDIDATES_TO_RANK);

    const sources: { path: string; source: string }[] = [];
    for (const path of paths) {
      const source = await readFile(join(workspace.repositoryPath, path), 'utf8').catch(() => null);
      if (source !== null) sources.push({ path, source });
    }

    const ranked = rankCandidates(sources, targetModel);
    const limit = this.config.limits.readFileMaxBytes;

    const excerpts = ranked.slice(0, EXCERPTS_TO_SEND).map((candidate) => {
      const source = sources.find((entry) => entry.path === candidate.path)?.source ?? '';
      return {
        path: candidate.path,
        content:
          source.length > limit
            ? `${source.slice(0, limit)}
... truncated at ${limit} bytes ...`
            : source,
      };
    });

    return { excerpts, ranked };
  }

  /**
   * Fails a task on a model or boundary error, with a message the user can act on.
   *
   * A boundary refusal is distinguished from a provider failure because they call
   * for different responses: the first means the repository contains something that
   * must not be sent, which is a decision for a person; the second means the
   * provider was unavailable, which is worth retrying.
   */
  private async failOnModelError(
    snapshot: TaskExecutionSnapshot,
    from: AgentTaskStatus,
    operation: 'planning' | 'implementation' | 'chat',
    error: unknown,
  ): Promise<boolean> {
    const boundaryRefusal = error instanceof AiBoundaryRefusalError;
    const providerError = error instanceof ModelProviderError;

    const reason = boundaryRefusal
      ? `The AI data boundary refused to send material to the provider: ${error.reason}. ` +
        'Chapter 12 forbids sending customer data to an AI provider.'
      : providerError
        ? `${error.message}${error.retryable ? ' This is usually transient; submitting the task again may succeed.' : ''}`
        : `The ${operation} step failed: ${(error as Error).message}`;

    // The provider that actually failed, not the environment's. A
    // ModelProviderError names its own provider; anything else did not reach one.
    const attemptedProvider =
      error instanceof ModelProviderError ? error.provider : this.config.ai.provider;

    // And its model, for the same reason. A chain's members have different ones,
    // so recording the environment's model here reported a failure against an
    // endpoint that had not been called - the portal named `hermes-agent` for a
    // request DeepSeek had refused.
    const attemptedModel =
      (error instanceof ModelProviderError ? error.model : undefined) ?? this.config.ai.model;

    await this.modelCalls.record({
      taskId: snapshot.taskId,
            operation,
      providerId: attemptedProvider,
      model: attemptedModel,
      calledExternalService: attemptedProvider !== 'mock',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
      steps: 0,
      boundaryFindings: boundaryRefusal ? error.findings : [],
      redactionCount: 0,
      boundaryRefused: boundaryRefusal,
      failureReason: reason,
    });

    await this.narrate(snapshot, reason);
    this.logger.error(`${snapshot.reference} failed during ${operation}: ${reason}`);

    return this.tasks.transition(snapshot.taskId, from, 'failed', { failureReason: reason });
  }

  // -------------------------------------------------------------------------
  // Workspace lifecycle
  // -------------------------------------------------------------------------

  /**
   * Returns the workspace for this run, provisioning it on first use.
   *
   * A run may enter at any step, so every step asks for the workspace rather than
   * assuming an earlier step created it. Within one run it is provisioned once.
   */
  private async acquireWorkspace(snapshot: TaskExecutionSnapshot): Promise<Workspace> {
    const existing = this.workspaces.get(snapshot.taskId);
    if (existing) return existing;

    const workspace = await this.workspaceManager.allocate({
      taskId: snapshot.taskId,
      taskReference: snapshot.reference,
              projectId: snapshot.projectId,
      repositoryUrl: snapshot.repositoryUrl,
      // The environment's branch, not the repository's default. The target is a
      // choice; the default branch is a fact about the repository (ADR-021).
      defaultBranch: snapshot.targetBranch,
      odooVersion: snapshot.odooVersion,
      prompt: snapshot.prompt,
      credentialRef: snapshot.credentialRef,
      credentialKind: snapshot.credentialKind,
      sshHostKey: snapshot.sshHostKey,
      credentialUsername: snapshot.credentialUsername,
      executionMode: snapshot.executionMode,
      onPremiseProjectPath: snapshot.onPremiseProjectPath,
      // The source the agent may read (ADR-033, ADR-037): the per-version
      // catalog row for the project's declared version when one is active
      // (ADR-045), otherwise the organisation-wide paths, falling back to the
      // environment. A community project excludes the enterprise source either
      // way, so the agent reads only what the project is entitled to.
      odooSourcePaths:
        (await this.odooVersions.sourcePathsFor(snapshot.odooVersion, snapshot.odooEdition)) ??
        (await this.odooSettings.sourcePathsFor(snapshot.odooEdition)),
      baseCommit: snapshot.baseCommit,
      /**
       * The commit this task already made, if any. It is what tells the
       * workspace layer that a directory still holding that commit may be
       * reattached, rather than cloning a tree that does not have the work.
       */
      expectedCommit: snapshot.commitHash,
    });

    this.workspaces.set(snapshot.taskId, workspace);
    return workspace;
  }

  /**
   * Releases the workspace held for a task, if any.
   *
   * A workspace holds customer source code, so it is removed as soon as the run
   * ends - whether the task settled, suspended at an approval, or yielded. A
   * resumption re-clones, which costs a few seconds and is the right trade against
   * leaving clones on disk for the duration of a human wait.
   */
  private async releaseWorkspace(taskId: string, status: AgentTaskStatus): Promise<void> {
    const workspace = this.workspaces.get(taskId);
    if (!workspace) return;

    this.workspaces.delete(taskId);

    /**
     * A task that has not settled keeps its clone on disk.
     *
     * The commit this run made exists nowhere else: it was never pushed, and the
     * diff saved on the task is a patch, not the commit. Deleting the directory
     * when a run ends at an approval therefore destroys the work, and the
     * resumption - a separate job, often a separate process - cloned the remote
     * afresh, pushed a branch identical to the remote's, exited 0 and reported
     * success. The workspace row stays `ready` so the resumption reattaches to
     * this directory instead.
     *
     * The directory is removed when the task settles, which is the point at which
     * nothing further needs it.
     */
    if (!isTerminalStatus(status)) {
      this.logger.log(
        `Workspace ${workspace.workspaceId} kept for ${taskId}: the task is ${status} and its ` +
          'commit lives only in that clone.',
      );
      return;
    }

    await this.workspaceManager.release(workspace, status === 'failed' ? 'failed' : 'completed');
  }

  // -------------------------------------------------------------------------
  // Step helpers
  // -------------------------------------------------------------------------

  /** Runs the prompt's search terms and returns the combined matches. */
  private async gatherSearchMatches(
    workspace: Workspace,
    prompt: string,
  ): Promise<CodeSearchMatch[]> {
    const { searchCode } = await import('../analysis/code-search');
    const matches: CodeSearchMatch[] = [];

    for (const term of searchTermsFor(prompt)) {
      const result = await searchCode(workspace.repositoryPath, term, {
        maxResults: this.config.limits.searchMaxResults,
        maxFileBytes: this.config.limits.searchMaxFileBytes,
      });
      matches.push(...result.matches);
    }

    return matches;
  }

  /**
   * Issues a tool request through the mediated execution path.
   *
   * `suspended` is returned when the tool needs an approval that has not been
   * granted: the task moves to waiting_approval and the caller stops. This is the
   * only place ApprovalRequiredError is handled, so every tool in every step
   * suspends the same way.
   */
  private async callTool(
    snapshot: TaskExecutionSnapshot,
    workspace: Workspace,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<{
    status: 'succeeded' | 'failed' | 'denied' | 'suspended';
    output: Record<string, unknown>;
    denialReason?: string;
  }> {
    const context: ToolExecutionContext = {
      taskId: snapshot.taskId,
      taskReference: snapshot.reference,
      projectId: snapshot.projectId,
              executionMode: snapshot.executionMode,
      workspace: {
        workspaceId: workspace.workspaceId,
        repositoryPath: workspace.repositoryPath,
        branch: workspace.branch,
        baseBranch: workspace.baseBranch,
        baseCommit: workspace.baseCommit,
        repositoryUrl: workspace.repositoryUrl,
        odooVersion: workspace.odooVersion,
        simulated: workspace.simulated,
        readOnlyRoots: workspace.readOnlyRoots,
        metadataPath: workspace.metadataPath,
        credentialRef: workspace.credentialRef,
        credentialKind: workspace.credentialKind,
        sshHostKey: workspace.sshHostKey,
        credentialUsername: workspace.credentialUsername,
      },
    };

    try {
      const result = await this.tools.execute({
        toolName,
        input,
        context,
        policy: {
          agentPermissions: snapshot.agentPermissions,
          grantedApprovals: snapshot.grantedApprovals,
          executionMode: snapshot.executionMode,
          taskKind: snapshot.kind,
          readOnly: isProductionBranch(
            snapshot.projectType,
            snapshot.targetEnvironment?.kind ?? null,
            snapshot.targetBranch,
          ),
        },
        taskStatus: snapshot.status,
      });

      return {
        status: result.status,
        // The output has already been through the audit redaction filter, and it
        // passes the AI data boundary before it reaches a model.
        output: result.output ?? {},
        denialReason: result.denialReason,
      };
    } catch (error) {
      if (error instanceof ApprovalRequiredError) {
        await this.approvals.request({
          taskId: snapshot.taskId,
          taskReference: snapshot.reference,
                    action: error.approvalAction,
          requiredReason: error.reason,
          context: approvalContextFor(error.toolName, workspace.branch, input),
          taskStatus: snapshot.status,
        });

        await this.tasks.transition(snapshot.taskId, snapshot.status, 'waiting_approval', {
          message: `${error.toolName} is awaiting approval.`,
        });

        return { status: 'suspended', output: {} };
      }
      throw error;
    }
  }

  private async narrate(snapshot: TaskExecutionSnapshot, message: string): Promise<void> {
    await this.tasks.appendReasoning(snapshot.taskId, snapshot.reference, snapshot.status, message);
  }

  /**
   * Observes cancellation between steps. The status is re-read rather than taken
   * from the snapshot, because a cancellation may have landed while the previous
   * step was running.
   */
  private async shouldStop(snapshot: TaskExecutionSnapshot): Promise<boolean> {
    const current = await this.tasks.currentStatus(snapshot.taskId);
    if (current !== snapshot.status) {
      this.logger.log(
        `Task ${snapshot.reference} changed from ${snapshot.status} to ${current} while running; yielding.`,
      );
      return true;
    }
    return false;
  }

  /**
   * Paces the workflow so the activity stream is legible in the interface. Real
   * work - a clone, a search over a large tree - takes its own time and is not
   * padded; this only spaces the steps that would otherwise complete instantly.
   * Set AGENT_STEP_DELAY_MS to 0 to remove it, which is what the tests do.
   */
  private async pause(): Promise<void> {
    const delay = this.config.agent.stepDelayMs;
    if (delay <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  /** The capability categories that were simulated, recorded on the task. */
  simulatedCapabilities(): readonly string[] {
    return this.registry.simulatedCapabilities();
  }
}

/**
 * Whether a task's target environment is one a push may leave without an approval
 * (ADR-041).
 *
 * `development` and `staging` only, and only when the environment actually resolved:
 * production never reaches this point (refused at task creation, ADR-021 s2), and an
 * unknown target keeps the approval rather than assuming the permissive case.
 */
function isNonProductionTarget(snapshot: TaskExecutionSnapshot): boolean {
  const kind = snapshot.targetEnvironment?.kind;
  return kind === 'development' || kind === 'staging';
}

/**
 * Commit message for a task. Prefixed and attributed, so a reviewer reading the
 * repository history can tell which change the platform made and which task to
 * look up.
 */
function commitMessageFor(snapshot: TaskExecutionSnapshot): string {
  const subject = snapshot.prompt.split(/\r?\n/)[0].slice(0, 68).trim();
  return [
    `[LinkedERP AI] ${subject}`,
    '',
    `Task: ${snapshot.reference}`,
    `Project: ${snapshot.projectName}`,
    '',
    'Produced by the LinkedERP AI Development Agent and approved by a human',
    'reviewer before the change was written.',
  ].join('\n');
}

/**
 * Maps the workflow's tool status to the loop's.
 *
 * `suspended` becomes `approval_required` because the two names describe the same
 * event from different sides: the workflow has suspended the task, and what the
 * model needs to know is that its call needs a person.
 */
function toLoopResult(status: 'succeeded' | 'failed' | 'denied' | 'suspended'): LoopToolResult {
  return status === 'suspended' ? 'approval_required' : status;
}

/**
 * What a reviewer is shown next to an approval request.
 *
 * A file write is identified by its path. A record write on Odoo Online has no
 * path: what the person is deciding on is which model, how many records, and
 * what they look like - so those are what the context carries. The preview is
 * capped; the approval row is a summary, not a copy of the payload (and it passes
 * through `redactMetadata` before it is stored).
 */
export function approvalContextFor(
  toolName: string,
  branch: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (toolName === 'odoo_create_records' || toolName === 'odoo_update_records') {
    const records = Array.isArray(input.records) ? input.records : [];
    const ids = Array.isArray(input.ids) ? input.ids : [];
    return {
      toolName,
      model: input.model,
      ...(toolName === 'odoo_create_records'
        ? { recordCount: records.length, preview: records.slice(0, 5) }
        : { recordCount: ids.length, ids: ids.slice(0, 20), values: input.values }),
    };
  }
  return { toolName, branch, path: input.path };
}

function humanise(value: string): string {
  return value.replace(/_/g, ' ');
}

/**
 * Whether a tool may be offered or executed in the given mode (ADR-028).
 *
 * Mirrors the enforcement in the permission validator, but here it decides what
 * the model is told about rather than what runs: a model told the truth about its
 * tools wastes less of its budget discovering it. The two must not diverge.
 */
function toolAllowedInMode(tool: AnyToolDefinition, mode: ExecutionMode | null): boolean {
  if (tool.modes === undefined) return true;
  return mode !== null && tool.modes.includes(mode);
}

/**
 * Settlement lines for an Odoo Online run. `task-report.ts` localises them by
 * pattern, so keep the wording in step with `localise()` there.
 */
export const REPORT_ONLY_MESSAGE = 'Report delivered; nothing was changed on the Odoo Online instance.';
export const VERIFICATION_NOTES_MESSAGE =
  'The change was applied to the Odoo Online instance; verification left notes to review.';
export const VERIFICATION_NOTES_HEADING = '**Verification notes**';

/** Re-exported so the worker can narrow on the status union. */
export type { AgentTaskStatus };

/**
 * Reads a `verifyOdooOnline` summary for its closing verdict (ADR-094).
 *
 * Order matters: "NOT VERIFIABLE" is checked before "VERIFIED" and "FAILED"
 * because it contains neither word as a whole word, but a careless summary
 * that writes "not verified" (lowercase, no hyphenated instruction followed)
 * must not match `\bVERIFIED\b` and read as a pass - an unmatched case
 * already falls through to `skipped`, which is the right answer for it, but
 * checking the explicit "NOT VERIFIABLE" phrase first makes that the primary
 * path rather than an accident of the catch-all.
 */
export function parseVerificationVerdict(summary: string): 'passed' | 'failed' | 'skipped' {
  // An explicit "Verdict: X" line wins over a stray word in the body
  // (task_774885: "Verdict: FAILED" was read as skipped because a table row
  // further down said "NOT VERIFIABLE" for one step).
  const explicit = /\bVerdict\b\W*(NOT VERIFI(?:ED|ABLE)|VERIFIED|PASSED|FAILED)\b/i.exec(summary);
  if (explicit) {
    const word = explicit[1].toUpperCase();
    if (word.startsWith('NOT')) return 'skipped';
    return word === 'FAILED' ? 'failed' : 'passed';
  }
  if (/\bNOT VERIFI(?:ED|ABLE)\b/.test(summary)) return 'skipped';
  if (/\bVERIFIED\b/.test(summary)) return 'passed';
  if (/\bFAILED\b/.test(summary)) return 'failed';
  return 'skipped';
}

/**
 * The Odoo Online tools that change the instance, as opposed to reading it.
 *
 * The implementation step counts these rather than trusting the model's summary,
 * which is the same rule the repository modes apply by trusting `git diff`.
 *
 * `browser_click` and `browser_type` are here too (ADR-093): task_551621 drove
 * the signed-in browser through "Save manually" on two new products and a new
 * Sales Order - real writes to the live instance - and was still reported as
 * "Nothing was changed on the instance", because this list had never
 * contained a browser tool. A write made through the browser is exactly as
 * real as one made through odoo_create_records; the tool used to make it is
 * an implementation detail the person reviewing the result should not have
 * to know to get an honest answer about whether anything happened.
 * `browser_navigate` and `browser_snapshot` are deliberately excluded - they
 * read a screen, they do not change one.
 */
export const CHANGING_ODOO_TOOLS = [
  'odoo_create_field',
  'odoo_create_model',
  'odoo_add_field_to_view',
  'odoo_create_records',
  'odoo_update_records',
  'browser_click',
  'browser_type',
];

/** One applied change, in the terms a reviewer reads in the activity log. */
export function describeOdooChange(toolName: string, output: Record<string, unknown>): string {
  if (toolName === 'odoo_create_field') {
    return `Created field ${String(output.field)} on ${String(output.model)} (id ${String(output.fieldId)}).`;
  }
  if (toolName === 'odoo_create_model') {
    return (
      `Created model ${String(output.model)} "${String(output.label)}" (id ${String(output.modelId)}) ` +
      `with access rights and form/list views (view ids ${String(output.formViewId)}, ` +
      `${String(output.listViewId)}).`
    );
  }
  if (toolName === 'odoo_create_records') {
    const ids = Array.isArray(output.ids) ? output.ids.join(', ') : '';
    return `Created ${String(output.created)} ${String(output.model)} record(s) (ids ${ids}).`;
  }
  if (toolName === 'odoo_update_records') {
    const ids = Array.isArray(output.ids) ? output.ids.join(', ') : '';
    return `Updated ${String(output.updated)} ${String(output.model)} record(s) (ids ${ids}).`;
  }
  if (toolName === 'browser_click' || toolName === 'browser_type') {
    // Unlike the RPC tools above, a browser action returns a screen, not an
    // id Odoo assigned - there is no record to name here. Honest about what
    // is and is not known: an action was taken on this screen, full stop.
    // Whether it was a save, a line added, or a field filled is for the
    // model's own summary to say; this exists only so the task is not
    // reported as having changed nothing when it did.
    return `Acted in the browser on ${String(output.title ?? output.url ?? 'a screen')}.`;
  }
  return (
    `Placed ${String(output.field)} after ${String(output.after)} on the ${String(output.model)} ` +
    `form view (inherited view id ${String(output.viewId)}).`
  );
}
