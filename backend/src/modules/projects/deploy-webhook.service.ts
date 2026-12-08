import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { DatabaseService } from '../../core/database/database.service';
import {
  projectConnections,
  projectEnvironments,
  projects,
  users,
} from '../../core/database/schema';
import { SECRETS_PROVIDER, type SecretsProvider } from '../../core/secrets/secrets.provider';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { AuthorizationService } from '../../core/authz/authorization.service';
import { ProjectProvisioningQueue } from './project-provisioning.queue';
import { ProjectDeploymentService, technicalNameFromOnPremisePath } from './project-deployment.service';
import { effectiveRepositoryUrl } from './repository-url';
import { decidePush, verifyGitHubSignature, type WebhookEnvironment } from './deploy-webhook';

export interface DeployWebhookSummary {
  readonly enabled: boolean;
  /** The payload URL to paste into GitHub, when enabled. */
  readonly url: string | null;
  readonly lastAt: string | null;
  readonly lastResult: string | null;
}

export interface DeployWebhookSetup extends DeployWebhookSummary {
  /** Shown once, at creation or rotation; never readable again. */
  readonly secret: string;
}

/**
 * The per-project GitHub deploy webhook (ADR-096 §9).
 *
 * An administrator of the project turns it on and receives a payload URL and a
 * secret, once, to paste into the repository's webhook settings. GitHub then
 * signs every delivery with that secret. A verified `push` to the branch the
 * instance serves, when that branch is a staging or development environment,
 * queues the existing ADR-057 restart job (pull, `-u all`, start, roll back on
 * failure). `main`, `master`, `production` and production environments are
 * never deployed this way: they stay behind "Ship to production" and its
 * approval.
 */
@Injectable()
export class DeployWebhookService {
  private readonly logger = new Logger(DeployWebhookService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SECRETS_PROVIDER) private readonly secrets: SecretsProvider,
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly authz: AuthorizationService,
    private readonly queue: ProjectProvisioningQueue,
    private readonly deployment: ProjectDeploymentService,
  ) {}

  async summary(user: AuthenticatedUser, projectId: string): Promise<DeployWebhookSummary> {
    await this.authz.requireProjectAccess(user, projectId);
    const project = await this.row(projectId);
    return this.present(projectId, project);
  }

  /** Creates or rotates the secret. The old secret stops working at once. */
  async enable(user: AuthenticatedUser, projectId: string): Promise<DeployWebhookSetup> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    const project = await this.row(projectId);

    const secret = randomBytes(32).toString('hex');
    const sealed = await this.secrets.write({
      projectId,
      purpose: 'deploy-webhook-secret',
      value: secret,
    });

    await this.database.db
      .update(projects)
      .set({ deployWebhookSecretRef: sealed.ref })
      .where(eq(projects.id, projectId));

    if (project.deployWebhookSecretRef) {
      await this.secrets.destroy(project.deployWebhookSecretRef).catch(() => undefined);
    }

    await this.audit.record({
      event: AUDIT_EVENTS.PROJECT_DEPLOY_WEBHOOK_CONFIGURED,
      projectId,
      userId: user.userId,
      metadata: { action: project.deployWebhookSecretRef ? 'rotated' : 'enabled' },
    });

    const updated = await this.row(projectId);
    return { ...this.present(projectId, updated), secret };
  }

  async disable(user: AuthenticatedUser, projectId: string): Promise<DeployWebhookSummary> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    const project = await this.row(projectId);

    if (project.deployWebhookSecretRef) {
      await this.database.db
        .update(projects)
        .set({ deployWebhookSecretRef: null })
        .where(eq(projects.id, projectId));
      await this.secrets.destroy(project.deployWebhookSecretRef).catch(() => undefined);
      await this.audit.record({
        event: AUDIT_EVENTS.PROJECT_DEPLOY_WEBHOOK_CONFIGURED,
        projectId,
        userId: user.userId,
        metadata: { action: 'disabled' },
      });
    }

    return this.present(projectId, await this.row(projectId));
  }

  /**
   * Handles one delivery. Throws 404 for a project with no webhook (without
   * reading the body), 401 for a bad signature; returns what was done.
   */
  async receive(
    projectId: string,
    rawBody: Buffer | undefined,
    signature: string | undefined,
    event: string | undefined,
  ): Promise<{ accepted: boolean; action: 'deploy' | 'ignore'; detail: string }> {
    const [project] = await this.database.db
      .select({
        id: projects.id,
        name: projects.name,
        repositoryUrl: projects.repositoryUrl,
        defaultBranch: projects.defaultBranch,
        restartBranch: projects.restartBranch,
        environmentConfig: projects.environmentConfig,
        provisioningStatus: projects.provisioningStatus,
        createdByUserId: projects.createdByUserId,
        secretRef: projects.deployWebhookSecretRef,
        archivedAt: projects.archivedAt,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);

    if (!project || !project.secretRef || project.archivedAt) {
      throw new NotFoundException('No deploy webhook for this project.');
    }
    if (!rawBody) {
      throw new BadRequestException('The delivery had no body.');
    }

    const secret = await this.secrets.read(project.secretRef);
    if (!verifyGitHubSignature(rawBody, secret, signature)) {
      this.logger.warn(`Deploy webhook for "${project.name}": signature rejected`);
      throw new UnauthorizedException('Signature does not match.');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('The delivery body is not JSON. Set the content type to application/json.');
    }

    const environments = (await this.database.db
      .select({ branch: projectEnvironments.branch, kind: projectEnvironments.kind })
      .from(projectEnvironments)
      .where(eq(projectEnvironments.projectId, projectId))) as WebhookEnvironment[];

    // The branch the instance serves: the last restart's branch, else the
    // project's default branch ("Instance branch" in Settings).
    const instanceBranch = project.restartBranch ?? project.defaultBranch ?? null;
    const decision = decidePush(event, payload, environments, instanceBranch);

    if (decision.action === 'ignore') {
      await this.recordResult(projectId, `ignored: ${decision.reason}`);
      return { accepted: true, action: 'ignore', detail: decision.reason };
    }

    const technicalName =
      project.provisioningStatus === 'provisioned'
        ? technicalNameFromOnPremisePath(project.environmentConfig, [
            this.config.provisioning.projectsDir,
            this.config.provisioning.projectsDir20,
          ])
        : null;
    if (!technicalName || !this.deployment.restartAvailable) {
      const reason = !technicalName
        ? 'the project has no provisioned instance on this host'
        : 'restarting is not configured on this deployment';
      await this.recordResult(projectId, `ignored: ${reason}`);
      return { accepted: true, action: 'ignore', detail: reason };
    }

    const connections = await this.database.db
      .select({ connectionType: projectConnections.connectionType, metadata: projectConnections.metadata })
      .from(projectConnections)
      .where(eq(projectConnections.projectId, projectId));
    const repositoryUrl = effectiveRepositoryUrl(project.repositoryUrl, connections);
    if (!repositoryUrl) {
      await this.recordResult(projectId, 'ignored: the project has no repository');
      return { accepted: true, action: 'ignore', detail: 'the project has no repository' };
    }

    // The restart job and its audit trail are attributed to a person. A
    // webhook has none, so the deploy is recorded against the project's
    // creator, or the first administrator when the creator is gone.
    const actor = project.createdByUserId ?? (await this.firstAdmin());
    if (!actor) {
      await this.recordResult(projectId, 'ignored: no user to attribute the deploy to');
      return { accepted: true, action: 'ignore', detail: 'no user to attribute the deploy to' };
    }

    await this.database.db
      .update(projects)
      .set({ restartStatus: 'pending', restartError: null, restartBranch: decision.branch })
      .where(eq(projects.id, projectId));

    // Same job id as a manual restart (`restart-<name>`): a burst of pushes,
    // or a push while a deploy is running, does not stack deploys.
    await this.queue.enqueueRestart({
      projectId,
      technicalName,
      repositoryUrl,
      branch: decision.branch,
      userId: actor,
    });

    await this.audit.record({
      event: AUDIT_EVENTS.PROJECT_DEPLOY_WEBHOOK_TRIGGERED,
      projectId,
      userId: actor,
      metadata: { branch: decision.branch, commit: decision.commit, via: 'github-webhook' },
    });
    await this.recordResult(
      projectId,
      `deploy queued: ${decision.branch}${decision.commit ? ` @ ${decision.commit.slice(0, 7)}` : ''}`,
    );

    this.logger.log(`Deploy webhook for "${project.name}": queued ${decision.branch}`);
    return { accepted: true, action: 'deploy', detail: `deploy of ${decision.branch} queued` };
  }

  private async firstAdmin(): Promise<string | null> {
    const [admin] = await this.database.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.isAdmin, true), eq(users.isActive, true)))
      .orderBy(asc(users.createdAt))
      .limit(1);
    return admin?.id ?? null;
  }

  private async recordResult(projectId: string, result: string): Promise<void> {
    await this.database.db
      .update(projects)
      .set({ deployWebhookLastAt: new Date(), deployWebhookLastResult: result.slice(0, 500) })
      .where(eq(projects.id, projectId));
  }

  private async row(projectId: string) {
    const [project] = await this.database.db
      .select({
        deployWebhookSecretRef: projects.deployWebhookSecretRef,
        deployWebhookLastAt: projects.deployWebhookLastAt,
        deployWebhookLastResult: projects.deployWebhookLastResult,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new NotFoundException('Project not found.');
    return project;
  }

  private present(
    projectId: string,
    project: Awaited<ReturnType<DeployWebhookService['row']>>,
  ): DeployWebhookSummary {
    const enabled = Boolean(project.deployWebhookSecretRef);
    const base = this.config.push.portalUrl;
    return {
      enabled,
      url: enabled && base ? `${base}/api/v1/webhooks/github/${projectId}` : null,
      lastAt: project.deployWebhookLastAt?.toISOString() ?? null,
      lastResult: project.deployWebhookLastResult ?? null,
    };
  }
}
