import { Module, forwardRef } from '@nestjs/common';
import { AgentModule } from '../../agent/agent.module';
import { GitHubRepositoryService } from './github-repository.service';
import { ProjectEnvironmentsService } from './project-environments.service';
import { ProjectProvisioningService } from './project-provisioning.service';
import { ProjectDeploymentService } from './project-deployment.service';
import { ProjectMergeService } from './project-merge.service';
import { ProjectPreviewService } from './project-preview.service';
import { ProjectPreviewController } from './project-preview.controller';
import { ProjectProvisioningQueue } from './project-provisioning.queue';
import { ProjectBackupService } from './project-backup.service';
import { ProjectBackupController } from './project-backup.controller';
import { ProjectLogsService } from './project-logs.service';
import { ProjectLogsController } from './project-logs.controller';
import { DeployWebhookService } from './deploy-webhook.service';
import {
  DeployWebhookController,
  GitHubWebhookReceiverController,
} from './deploy-webhook.controller';
import { ProjectTeardownService } from './project-teardown.service';
import { ProjectModulesService } from './project-modules.service';
import { ProjectDbSetupService } from './project-db-setup.service';
import { ProjectModulesController } from './project-modules.controller';
import { ProjectRestoreService } from './project-restore.service';
import { ProjectRestoreController } from './project-restore.controller';
import { ProjectConnectedInstanceService } from './project-connected-instance.service';
import { ProjectConnectedInstanceController } from './project-connected-instance.controller';
import { ProjectBranchInstanceService } from './project-branch-instance.service';
import { ProjectBranchInstanceController } from './project-branch-instance.controller';
import { ProjectDatabaseRestoreService } from './project-database-restore.service';
import { ProjectDatabaseRestoreController } from './project-database-restore.controller';
import { ProjectCheckoutService } from './project-checkout.service';
import { ProjectCheckoutController } from './project-checkout.controller';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

/**
 * Projects, and the host actions that act on one: provisioning, deploy,
 * preview, backup.
 *
 * The circular reference to AgentModule is deliberate and is the shape of the
 * domain (ADR-054): the agent workflow takes a backup before a push onto a
 * staging branch, and a backup is a project concern that needs the project's
 * own record. `forwardRef` on both sides records that, as it already does for
 * ApprovalsModule.
 */
@Module({
  imports: [forwardRef(() => AgentModule)],
  controllers: [
    ProjectsController,
    ProjectPreviewController,
    ProjectBackupController,
    ProjectLogsController,
    DeployWebhookController,
    GitHubWebhookReceiverController,
    ProjectModulesController,
    ProjectCheckoutController,
    ProjectRestoreController,
    ProjectConnectedInstanceController,
    ProjectBranchInstanceController,
    ProjectDatabaseRestoreController,
  ],
  providers: [
    ProjectsService,
    ProjectEnvironmentsService,
    ProjectProvisioningService,
    ProjectProvisioningQueue,
    ProjectDeploymentService,
    ProjectMergeService,
    ProjectPreviewService,
    ProjectBackupService,
    ProjectLogsService,
    DeployWebhookService,
    ProjectTeardownService,
    ProjectModulesService,
    ProjectDbSetupService,
    ProjectCheckoutService,
    ProjectRestoreService,
    ProjectConnectedInstanceService,
    ProjectBranchInstanceService,
    ProjectDatabaseRestoreService,
    GitHubRepositoryService,
  ],
  exports: [
    ProjectsService,
    ProjectEnvironmentsService,
    ProjectProvisioningService,
    ProjectProvisioningQueue,
    ProjectDeploymentService,
    ProjectMergeService,
    ProjectPreviewService,
    ProjectBackupService,
    ProjectTeardownService,
    ProjectModulesService,
    ProjectCheckoutService,
    ProjectRestoreService,
    ProjectConnectedInstanceService,
    GitHubRepositoryService,
    ProjectBranchInstanceService,
    ProjectDatabaseRestoreService,
  ],
})
export class ProjectsModule {}
