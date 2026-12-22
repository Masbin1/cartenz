import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from '../../core/database/database.service';
import {
  projectBranchInstances,
  projects,
} from '../../core/database/schema';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { AuthorizationService } from '../../core/authz/authorization.service';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { CommandRunner } from '../../core/process/command-runner.service';
import { EstateCapacityService } from '../estate/estate-capacity.service';
import type { OdooEdition } from '../../core/enums';
import { ProjectProvisioningQueue } from './project-provisioning.queue';

export type BranchInstanceStatus = 'provisioning' | 'running' | 'stopped' | 'failed' | 'torn_down';

export interface PublicBranchInstance {
  readonly id: string;
  readonly projectId: string;
  readonly branch: string;
  readonly instanceName: string;
  readonly port: number | null;
  readonly url: string | null;
  readonly status: BranchInstanceStatus;
  readonly odooEdition: 'community' | 'enterprise';
  readonly odooVersion: string | null;
  readonly error: string | null;
  readonly provisionedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Manages per-branch Odoo instances.
 *
 * Each (project, branch) pair can have exactly one instance, named
 * {project_technical_name}-{branch}. The instance is a full Odoo process
 * running under its own systemd unit (odoo-{name}.service), database and
 * Nginx vhost, provisioned by the same scripts that create ai_project
 * instances.
 *
 * Start/stop go through start-instance.sh / stop-instance.sh (systemctl
 * wrappers) so the same sudoers grant that covers the other provisioning
 * scripts covers these too.
 */
@Injectable()
export class ProjectBranchInstanceService {
  private readonly logger = new Logger(ProjectBranchInstanceService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly authz: AuthorizationService,
    private readonly commands: CommandRunner,
    private readonly capacity: EstateCapacityService,
    private readonly queue: ProjectProvisioningQueue,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Whether start/stop of existing instances is available on this deployment. */
  get startStopAvailable(): boolean {
    return Boolean(
      this.config.provisioning?.enabled &&
        this.config.provisioning.instanceStartScript &&
        this.config.provisioning.instanceStopScript,
    );
  }

  /** Whether provisioning new branch instances is available. */
  get provisionAvailable(): boolean {
    return Boolean(this.config.provisioning?.enabled);
  }

  /** All branch instances for a project, ordered by branch name. */
  async list(user: AuthenticatedUser, projectId: string): Promise<PublicBranchInstance[]> {
    await this.authz.requireProjectAccess(user, projectId);
    const rows = await this.database.db
      .select()
      .from(projectBranchInstances)
      .where(eq(projectBranchInstances.projectId, projectId))
      .orderBy(projectBranchInstances.branch);
    return rows.map((r) => this.toPublic(r));
  }

  /**
   * Provision a new instance for a branch.
   *
   * The instance name is derived from the project's technical name and the
   * branch: {technicalName}-{branch} with slashes replaced by hyphens and
   * the result truncated to 63 characters.
   *
   * Refused when:
   *  - an instance already exists for this (project, branch) pair
   *  - the host has no room for another instance
   *  - provisioning is disabled on this deployment
   */
  async provision(
    user: AuthenticatedUser,
    projectId: string,
    branch: string,
  ): Promise<PublicBranchInstance> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });

    if (!this.provisionAvailable) {
      throw new BadRequestException(
        'Provisioning is not enabled on this deployment. ' +
          'Set PROJECT_PROVISIONING_ENABLED=true and configure the provisioning scripts.',
      );
    }

    // Load project
    const [project] = await this.database.db
      .select({
        id: projects.id,
        name: projects.name,
        odooEdition: projects.odooEdition,
        odooVersion: projects.odooVersion,
        region: projects.region,
        projectType: projects.projectType,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);

    if (!project) throw new NotFoundException('Project not found.');

    if (!['on_premise', 'odoo_sh', 'repository', 'ai_project'].includes(project.projectType)) {
      throw new BadRequestException(
        'Branch instances can only be created for on-premise, Odoo.sh, repository, and AI projects.',
      );
    }

    // Check branch exists in environments (or allow any branch for on_premise/repository)
    const normalised = branch.trim().replace(/[^a-z0-9A-Z._/-]/g, '-');
    if (!normalised) {
      throw new BadRequestException('Branch name is invalid.');
    }

    // Derive instance name
    const instanceName = deriveInstanceName(project.name, normalised);

    // Check no existing instance
    const [existing] = await this.database.db
      .select({ id: projectBranchInstances.id })
      .from(projectBranchInstances)
      .where(
        and(
          eq(projectBranchInstances.projectId, projectId),
          eq(projectBranchInstances.branch, normalised),
        ),
      )
      .limit(1);

    if (existing) {
      throw new BadRequestException(
        `An instance already exists for branch "${normalised}". Remove it first to reprovision.`,
      );
    }

    // Check host capacity
    const budget = await this.capacity.checkBudget();
    if (!budget.allowed) {
      throw new BadRequestException(
        'The host has no room for another instance. Free up memory before provisioning.',
      );
    }

    // Insert a row in provisioning state
    const [row] = await this.database.db
      .insert(projectBranchInstances)
      .values({
        projectId,
        branch: normalised,
        instanceName,
        status: 'provisioning',
        odooEdition: (project.odooEdition ?? 'community') as 'community' | 'enterprise',
        odooVersion: project.odooVersion ?? null,
      })
      .returning();

    // Queue the actual provisioning job (same queue as connected instances)
    await this.queue.enqueueBranchInstance({
      projectBranchInstanceId: row.id,
      projectId,
      instanceName,
      branch: normalised,
      odooEdition: (project.odooEdition ?? 'community') as OdooEdition,
      odooVersion: project.odooVersion ?? null,
      region: project.region as import('../../core/enums').UserRegion,
    });

    this.logger.log(
      `Branch instance "${instanceName}" queued for project ${projectId} branch "${normalised}"`,
    );

    return this.toPublic(row);
  }

  /**
   * Start a stopped instance.
   * Calls start-instance.sh <instanceName> via sudo.
   */
  async start(user: AuthenticatedUser, instanceId: string): Promise<PublicBranchInstance> {
    const { row, projectId } = await this.loadRow(instanceId);
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });

    if (!this.startStopAvailable) {
      throw new BadRequestException(
        'Start/stop is not configured on this deployment. ' +
          'Set PROJECT_INSTANCE_START_SCRIPT and PROJECT_INSTANCE_STOP_SCRIPT.',
      );
    }
    if (row.status === 'running') {
      throw new BadRequestException('Instance is already running.');
    }
    if (row.status === 'provisioning') {
      throw new BadRequestException('Instance is still being provisioned.');
    }
    if (row.status === 'torn_down') {
      throw new BadRequestException('Instance has been torn down and cannot be restarted.');
    }

    const script = this.config.provisioning!.instanceStartScript!;
    this.logger.log(`Starting branch instance "${row.instanceName}" via ${script}`);

    const result = await this.commands.run('sudo', ['-n', script, row.instanceName], {
      cwd: '/',
      timeoutMs: 60_000,
    });

    if (result.exitCode !== 0) {
      const error = result.stderr || result.stdout || `exit ${result.exitCode}`;
      await this.database.db
        .update(projectBranchInstances)
        .set({ status: 'failed', error, updatedAt: new Date() })
        .where(eq(projectBranchInstances.id, instanceId));
      throw new BadRequestException(`Failed to start instance: ${error}`);
    }

    const [updated] = await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'running', error: null, updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId))
      .returning();

    return this.toPublic(updated);
  }

  /**
   * Stop a running instance.
   * Calls stop-instance.sh <instanceName> via sudo.
   */
  async stop(user: AuthenticatedUser, instanceId: string): Promise<PublicBranchInstance> {
    const { row, projectId } = await this.loadRow(instanceId);
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });

    if (!this.startStopAvailable) {
      throw new BadRequestException(
        'Start/stop is not configured on this deployment.',
      );
    }
    if (row.status === 'stopped') {
      throw new BadRequestException('Instance is already stopped.');
    }
    if (row.status !== 'running') {
      throw new BadRequestException(`Cannot stop an instance with status "${row.status}".`);
    }

    const script = this.config.provisioning!.instanceStopScript!;
    this.logger.log(`Stopping branch instance "${row.instanceName}" via ${script}`);

    const result = await this.commands.run('sudo', ['-n', script, row.instanceName], {
      cwd: '/',
      timeoutMs: 60_000,
    });

    if (result.exitCode !== 0) {
      const error = result.stderr || result.stdout || `exit ${result.exitCode}`;
      this.logger.warn(`Stop failed for "${row.instanceName}": ${error}`);
      // Still mark as stopped — the unit may have been killed
    }

    const [updated] = await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'stopped', error: null, updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId))
      .returning();

    return this.toPublic(updated);
  }

  /**
   * Remove the branch instance record.
   * Does NOT tear down the host resources — the operator must run
   * teardown-project.sh manually for the instance name.
   * For a full teardown call removeAndTeardown().
   */
  async remove(user: AuthenticatedUser, instanceId: string): Promise<void> {
    const { row, projectId } = await this.loadRow(instanceId);
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });

    if (row.status === 'running') {
      throw new BadRequestException(
        'Stop the instance before removing it.',
      );
    }

    await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'torn_down', updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId));
  }

  /** Mark a branch instance as provisioned (called from the provisioning queue). */
  async markProvisioned(
    instanceId: string,
    port: number,
    url: string,
  ): Promise<void> {
    await this.database.db
      .update(projectBranchInstances)
      .set({
        status: 'running',
        port,
        url,
        provisionedAt: new Date(),
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(projectBranchInstances.id, instanceId));
  }

  /** Mark a branch instance as failed (called from the provisioning queue). */
  async markFailed(instanceId: string, error: string): Promise<void> {
    await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'failed', error, updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId));
  }

  private async loadRow(instanceId: string) {
    const [row] = await this.database.db
      .select()
      .from(projectBranchInstances)
      .where(eq(projectBranchInstances.id, instanceId))
      .limit(1);
    if (!row) throw new NotFoundException('Branch instance not found.');
    return { row, projectId: row.projectId };
  }

  private toPublic(row: typeof projectBranchInstances.$inferSelect): PublicBranchInstance {
    return {
      id: row.id,
      projectId: row.projectId,
      branch: row.branch,
      instanceName: row.instanceName,
      port: row.port,
      url: row.url,
      status: row.status as BranchInstanceStatus,
      odooEdition: row.odooEdition as 'community' | 'enterprise',
      odooVersion: row.odooVersion,
      error: row.error,
      provisionedAt: row.provisionedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

/**
 * Derive an Odoo-safe instance name from project name + branch.
 *
 * Rules (same as create_project validation):
 *   - Lowercase, only [a-z0-9_-], starts with letter/digit
 *   - Max 63 characters
 *
 * "My Project" + "feature/JIRA-123" → "my-project-feature-jira-123"
 */
export function deriveInstanceName(projectName: string, branch: string): string {
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const name = `${slug(projectName)}-${slug(branch)}`;
  return name.slice(0, 63).replace(/-+$/, '');
}
