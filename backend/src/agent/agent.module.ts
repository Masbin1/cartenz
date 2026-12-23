import { Module, forwardRef } from '@nestjs/common';
import { TaskRepository } from './task-repository';
import { ToolRegistry } from './tools/tool-registry';
import { ToolPermissionValidator } from './tools/permission-validator';
import { ToolExecutionService } from './tools/tool-execution.service';
import { RealRepositoryTools } from './tools/real/repository.tools';
import { RealGitTools } from './tools/real/git.tools';
import { RealOdooTools } from './tools/real/odoo.tools';
import { OdooOnlineTools } from './tools/real/odoo-online.tools';
import { BrowserTools } from './tools/real/browser.tools';
import { ModuleTools } from './tools/real/module.tools';
import { ModuleArchiveStore } from './module-migration/module-archive.store';
import { ProjectRecordsClient } from './on-premise/project-records-client';
import { ProjectHistoryTools } from './tools/real/project-history.tools';
import { OdooOnlineClient } from './odoo-online/odoo-online-client';
import { GitHubClient } from './git/github-client';
import { WorkspaceManager } from './workspace/workspace-manager';
import { OdooValidationRunner } from './validation/odoo-validation-runner';
import { GitService } from './git/git.service';
import { OdooProjectAnalyser } from './analysis/odoo-project-analyser';
import { ProjectMemoryService } from './analysis/project-memory.service';
import { ModelAgentPlanner } from './orchestration/model-agent-planner';
import { ModelImplementationLoop } from './orchestration/model-implementation-loop';
import { ChatLoop } from './orchestration/model-chat-loop';
import { TaskKindClassifier } from './orchestration/task-kind-classifier';
import { ModelCallRecorder } from './model/model-call-recorder.service';
import { ModelModule } from './model/model.module';
import { AgentWorkflow } from './orchestration/agent-workflow';
import { QueueAgentOrchestrator } from './orchestration/queue-agent-orchestrator';
import { AGENT_ORCHESTRATOR } from './orchestration/agent-orchestrator.interface';
import { ExecutorRegistry } from './executors/executor-registry';
import { EXECUTOR } from './executors/executor.interface';
import { OnPremiseExecutor } from './executors/on-premise.executor';
import { OdooSHExecutor } from './executors/odoo-sh.executor';
import { OdooOnlineExecutor } from './executors/odoo-online.executor';
import { ApprovalsModule } from '../modules/approvals/approvals.module';
import { DocumentsModule } from '../modules/documents/documents.module';
import { ProjectsModule } from '../modules/projects/projects.module';

/**
 * The agent layer: orchestration, tools, git, analysis and the workspace seam
 * (ADR-016).
 *
 * The orchestrator is bound to its interface token here and nowhere else, which
 * is the single edit a Temporal implementation requires. The planner is likewise
 * a single binding: a Vercel AI SDK planner replaces AgentPlanner and nothing
 * else changes.
 *
 * The circular reference to ApprovalsModule is intentional and is the shape of the
 * domain: the workflow requests approvals, and an approval decision resumes the
 * workflow. forwardRef records that rather than hiding it behind an event bus that
 * would make the sequence harder to follow.
 *
 * The circular reference to ProjectsModule is the same shape (ADR-054): the
 * workflow takes a per-client backup before a push onto a staging branch, and a
 * backup resolves the project's own record through the projects module.
 */
@Module({
  imports: [
    ModelModule,
    forwardRef(() => ApprovalsModule),
    DocumentsModule,
    forwardRef(() => ProjectsModule),
  ],
  providers: [
    TaskRepository,
    GitService,
    OdooProjectAnalyser,
    ProjectMemoryService,
    WorkspaceManager,
    OdooValidationRunner,
    RealRepositoryTools,
    RealGitTools,
    RealOdooTools,
    OdooOnlineTools,
    ProjectRecordsClient,
    ProjectHistoryTools,
    BrowserTools,
    ModuleTools,
    ModuleArchiveStore,
    OdooOnlineClient,
    GitHubClient,
    ToolRegistry,
    ToolPermissionValidator,
    ToolExecutionService,
    ModelAgentPlanner,
    ModelImplementationLoop,
    ChatLoop,
    TaskKindClassifier,
    ModelCallRecorder,
    AgentWorkflow,
    ExecutorRegistry,
    OnPremiseExecutor,
    OdooSHExecutor,
    OdooOnlineExecutor,
    QueueAgentOrchestrator,
    { provide: AGENT_ORCHESTRATOR, useExisting: QueueAgentOrchestrator },
    {
      provide: EXECUTOR,
      useFactory: (
        onPremise: OnPremiseExecutor,
        odooSh: OdooSHExecutor,
        odooOnline: OdooOnlineExecutor,
      ) => [onPremise, odooSh, odooOnline],
      inject: [OnPremiseExecutor, OdooSHExecutor, OdooOnlineExecutor],
    },
  ],
  exports: [
    TaskRepository,
    OdooOnlineClient,
    GitHubClient,
    ToolRegistry,
    ToolExecutionService,
    AgentWorkflow,
    WorkspaceManager,
    OdooValidationRunner,
    GitService,
    ProjectMemoryService,
    OdooProjectAnalyser,
    ModelCallRecorder,
    ModuleArchiveStore,
    TaskKindClassifier,
    ExecutorRegistry,
    AGENT_ORCHESTRATOR,
  ],
})
export class AgentModule {}
