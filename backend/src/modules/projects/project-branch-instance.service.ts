import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { createConnection } from 'node:net';
import { DatabaseService } from '../../core/database/database.service';
import {
  projectBranchInstances,
  projectConnections,
  projectEnvironments,
  projects,
} from '../../core/database/schema';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { AuthorizationService } from '../../core/authz/authorization.service';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { CommandRunner } from '../../core/process/command-runner.service';
import { EstateCapacityService } from '../estate/estate-capacity.service';
import { GIT_CONNECTION_TYPES, type OdooEdition, type UserRegion } from '../../core/enums';
import { SECRETS_PROVIDER, type SecretsProvider } from '../../core/secrets/secrets.provider';
import { effectiveRepositoryUrl } from './repository-url';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';

/** The master password line create_project prints (same marker as ADR-069). */
function parseMasterPassword(stdout: string): string | null {
  const match = /Odoo Master Password:\s*\n+\s*(\S+)/.exec(stdout);
  return match ? match[1] : null;
}
import {
  ProjectProvisioningQueue,
  type BranchInstanceJobData,
} from './project-provisioning.queue';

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
  /** Whether a master password is held; the value only via revealMasterPassword. */
  readonly hasMasterPassword: boolean;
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
    @Inject(SECRETS_PROVIDER) private readonly secrets: SecretsProvider,
    private readonly audit: AuditService,
  ) {}

  /** Whether start/stop of existing instances is available on this deployment. */
  get startStopAvailable(): boolean {
    return Boolean(
      this.config.provisioning?.enabled &&
        this.config.provisioning.instanceStartScript &&
        this.config.provisioning.instanceStopScript,
    );
  }

  /**
   * Whether provisioning new branch instances is available. The worker issues
   * HTTPS on `<instance>.<base-domain>`, so a base domain and HTTPS are part of
   * the same gate (the shape ADR-069's connected instance uses).
   */
  get provisionAvailable(): boolean {
    return Boolean(
      this.config.provisioning?.enabled &&
        this.config.provisioning.baseDomain &&
        this.config.https?.enabled &&
        this.config.https.email,
    );
  }

  /** All branch instances for a project, ordered by branch name. */
  async list(user: AuthenticatedUser, projectId: string): Promise<PublicBranchInstance[]> {
    await this.authz.requireProjectAccess(user, projectId);
    const rows = await this.database.db
      .select()
      .from(projectBranchInstances)
      .where(
        and(
          eq(projectBranchInstances.projectId, projectId),
          ne(projectBranchInstances.status, 'torn_down'),
        ),
      )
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
        repositoryUrl: projects.repositoryUrl,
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

    // create_project selects its standard database by version; without one
    // there is nothing to build from.
    if (!project.odooVersion) {
      throw new BadRequestException(
        'This project has no Odoo version recorded, so no standard database can be selected ' +
          'for the instance. Set the version in project settings first.',
      );
    }

    // A git branch name, held to the same rule the pull script enforces: no
    // leading hyphen, no whitespace, no "..". Anything else is refused rather
    // than silently rewritten, so the instance always serves the branch named.
    const normalised = branch.trim();
    if (!isValidBranchName(normalised)) {
      throw new BadRequestException(
        `"${branch}" is not a valid branch name. Use letters, digits, ".", "_", "-" and "/", ` +
          'not starting with "-" or "/".',
      );
    }

    // Derive instance name
    const instanceName = deriveInstanceName(project.name, normalised);
    if (!INSTANCE_NAME.test(instanceName)) {
      throw new BadRequestException(
        `Could not derive a valid instance name from project "${project.name}" and branch ` +
          `"${normalised}".`,
      );
    }

    // One live instance per (project, branch). A torn-down row is replaced,
    // a failed one must be removed (and its host resources cleaned) first.
    const [existing] = await this.database.db
      .select({ id: projectBranchInstances.id, status: projectBranchInstances.status })
      .from(projectBranchInstances)
      .where(
        and(
          eq(projectBranchInstances.projectId, projectId),
          eq(projectBranchInstances.branch, normalised),
        ),
      )
      .limit(1);

    if (existing && existing.status !== 'torn_down') {
      throw new ConflictException(
        `An instance already exists for branch "${normalised}". Remove it first to reprovision.`,
      );
    }

    // The instance name is global on the host (unit, database, directory,
    // Nginx site): refuse a name another live row already holds.
    const [nameTaken] = await this.database.db
      .select({ id: projectBranchInstances.id })
      .from(projectBranchInstances)
      .where(
        and(
          eq(projectBranchInstances.instanceName, instanceName),
          ne(projectBranchInstances.status, 'torn_down'),
        ),
      )
      .limit(1);
    const [nameTakenByProject] = await this.database.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.connectedInstanceName, instanceName))
      .limit(1);
    if (nameTaken || nameTakenByProject) {
      throw new ConflictException(
        `The instance name "${instanceName}" is already in use` +
          (nameTakenByProject ? ' by the project\'s main instance (its default branch).' : '.') +
          ' Choose a different branch.',
      );
    }

    // Check host capacity
    const budget = await this.capacity.checkBudget();
    if (!budget.allowed) {
      throw new BadRequestException(
        'The host has no room for another instance. Free up memory before provisioning.',
      );
    }

    const port = await this.allocatePort();
    if (port === null) {
      throw new ConflictException(
        'No free port was found in the configured range ' +
          `${this.config.provisioning!.portRangeStart}-${this.config.provisioning!.portRangeEnd}.`,
      );
    }

    const connections = await this.database.db
      .select({
        connectionType: projectConnections.connectionType,
        metadata: projectConnections.metadata,
      })
      .from(projectConnections)
      .where(eq(projectConnections.projectId, projectId));
    const repositoryUrl = effectiveRepositoryUrl(project.repositoryUrl, connections);

    const edition = (project.odooEdition ?? 'community') as 'community' | 'enterprise';
    const values = {
      projectId,
      branch: normalised,
      instanceName,
      port,
      url: null,
      status: 'provisioning' as const,
      odooEdition: edition,
      odooVersion: project.odooVersion,
      error: null,
      provisionedAt: null,
      updatedAt: new Date(),
    };

    const [row] = existing
      ? await this.database.db
          .update(projectBranchInstances)
          .set(values)
          .where(eq(projectBranchInstances.id, existing.id))
          .returning()
      : await this.database.db.insert(projectBranchInstances).values(values).returning();

    // The workspace is organised by environment (branch): an instance for a
    // branch the project has not declared yet gets a development environment,
    // so the branch appears in the switcher with its own conversations. A
    // branch (or name) already declared is left as it is.
    await this.database.db
      .insert(projectEnvironments)
      .values({ projectId, name: normalised, branch: normalised, kind: 'development', isDefaultTarget: false })
      .onConflictDoNothing();

    await this.queue.enqueueBranchInstance({
      projectBranchInstanceId: row.id,
      projectId,
      userId: user.userId,
      instanceName,
      branch: normalised,
      port,
      odooEdition: edition as OdooEdition,
      odooVersion: project.odooVersion,
      region: (project.region ?? 'indonesia') as UserRegion,
      repositoryUrl: repositoryUrl ?? null,
    });

    this.logger.log(
      `Branch instance "${instanceName}" queued for project ${projectId} branch "${normalised}" on port ${port}`,
    );

    return this.toPublic(row);
  }

  /**
   * The worker-side half of `provision`: create the instance, grant addons
   * write access, check out the branch, issue HTTPS, and record the outcome on
   * the row. Never throws - there is no request to fail; the portal polls the
   * row.
   */
  async complete(data: BranchInstanceJobData): Promise<void> {
    const startedAt = Date.now();
    const provisioning = this.config.provisioning!;
    const script =
      data.odooEdition === 'enterprise' ? provisioning.enterpriseScript : provisioning.communityScript;

    this.logger.log(
      `Creating branch instance "${data.instanceName}" (${data.odooEdition} ${data.odooVersion}) ` +
        `on port ${data.port} for branch "${data.branch}"`,
    );

    const created = await this.runStep('create', [
      '-n',
      script,
      data.instanceName,
      String(data.port),
      data.odooVersion,
      data.region,
    ]);
    if (!created.ok) return this.markFailed(data.projectBranchInstanceId, created.error);

    // Sealed straight away: create_project prints it once and it is needed to
    // restore a database through /web/database/manager.
    const masterPasswordRef = await this.sealMasterPassword(
      data.projectId,
      data.instanceName,
      created.stdout,
    );

    const granted = await this.runStep('grant', ['-n', provisioning.grantScript, data.instanceName]);
    if (!granted.ok) return this.markFailed(data.projectBranchInstanceId, granted.error);

    // The branch checkout is best-effort: an instance on the template's own
    // addons is still a working instance, and the error is kept on the row.
    let warning: string | null = null;
    if (data.repositoryUrl && provisioning.pullScript) {
      const credential = await this.gitCredential(data.projectId);
      const pulled = await this.runStep(
        'pull',
        ['-n', provisioning.pullScript, data.instanceName, data.repositoryUrl, data.branch],
        credential,
      );
      if (!pulled.ok) warning = `The instance is running, but branch "${data.branch}" was not checked out: ${pulled.error}`;
    } else if (!data.repositoryUrl) {
      warning = 'The project has no repository, so the instance runs on the standard database only.';
    }

    const domain = `${data.instanceName}.${provisioning.baseDomain}`;
    let url = `http://${domain}`;
    const https = await this.runStep('https', [
      '-n',
      this.config.https.script,
      data.instanceName,
      domain,
      this.config.https.email!,
    ]);
    if (https.ok) {
      url = `https://${domain}`;
    } else {
      warning = [warning, `HTTPS was not issued: ${https.error}`].filter(Boolean).join(' ');
    }

    await this.database.db
      .update(projectBranchInstances)
      .set({
        status: 'running',
        url,
        masterPasswordRef,
        provisionedAt: new Date(),
        error: warning ? warning.slice(0, 1000) : null,
        updatedAt: new Date(),
      })
      .where(eq(projectBranchInstances.id, data.projectBranchInstanceId));

    this.logger.log(
      `Branch instance "${data.instanceName}" ready at ${url} in ${Date.now() - startedAt} ms`,
    );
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
      throw new BadRequestException(`Failed to stop instance: ${error}`);
    }

    const [updated] = await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'stopped', error: null, updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId))
      .returning();

    return this.toPublic(updated);
  }

  /**
   * Remove a branch instance: tear down its host resources (unit, database,
   * directory, Nginx site, certificate) through teardown-project.sh, then mark
   * the row torn_down. When the teardown fails nothing is marked, and the
   * error is kept on the row so the operator can see why.
   */
  async remove(user: AuthenticatedUser, instanceId: string): Promise<void> {
    const { row, projectId } = await this.loadRow(instanceId);
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });

    if (row.status === 'running') {
      throw new BadRequestException('Stop the instance before removing it.');
    }
    if (row.status === 'provisioning') {
      throw new BadRequestException('Instance is still being provisioned.');
    }
    if (row.status === 'torn_down') return;

    const teardownScript = this.config.provisioning?.teardownScript;
    if (!teardownScript) {
      throw new BadRequestException(
        'Teardown is not configured on this deployment (PROJECT_TEARDOWN_SCRIPT), so the ' +
          "instance's host resources cannot be removed from the portal.",
      );
    }

    // No pre-teardown backup: a branch instance is a disposable copy, and an
    // admin removing it has said they do not want one.
    const result = await this.runStep('teardown', [
      '-n',
      teardownScript,
      row.instanceName,
      '--skip-backup',
    ]);
    if (!result.ok) {
      await this.database.db
        .update(projectBranchInstances)
        .set({ error: result.error.slice(0, 1000), updatedAt: new Date() })
        .where(eq(projectBranchInstances.id, instanceId));
      throw new BadRequestException(`Failed to remove instance: ${result.error}`);
    }

    await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'torn_down', port: null, url: null, error: null, updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId));
  }

  private async markFailed(instanceId: string, error: string): Promise<void> {
    await this.database.db
      .update(projectBranchInstances)
      .set({ status: 'failed', error: error.slice(0, 1000), updatedAt: new Date() })
      .where(eq(projectBranchInstances.id, instanceId));
    this.logger.error(`Branch instance ${instanceId} failed: ${error}`);
  }

  /** Runs one root step through sudo, never throwing. */
  private async runStep(
    step: string,
    args: readonly string[],
    stdin?: string | null,
  ): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
    try {
      const result = await this.commands.run('sudo', [...args], {
        cwd: '/',
        timeoutMs: this.config.process.maxTimeoutMs,
        ...(stdin ? { stdin } : {}),
      });
      if (result.exitCode !== 0) {
        const detail = summariseTail(result.stderr || result.stdout);
        return { ok: false, error: `The ${step} step failed: ${detail || `exit code ${result.exitCode}`}` };
      }
      return { ok: true, stdout: result.stdout };
    } catch (error) {
      return { ok: false, error: `The ${step} step failed: ${(error as Error).message}` };
    }
  }

  /**
   * Lowest free port pair in the configured range. Checks every column that
   * records an instance port (provisioned, restored, connected, branch) plus
   * the live host, so two units never compete for one socket.
   */
  private async allocatePort(): Promise<number | null> {
    const { portRangeStart, portRangeEnd } = this.config.provisioning!;
    const [provisioned, restored, connected, branches] = await Promise.all([
      this.database.db.select({ port: projects.provisioningPort }).from(projects),
      this.database.db.select({ port: projects.restoredPort }).from(projects),
      this.database.db.select({ port: projects.connectedInstancePort }).from(projects),
      this.database.db
        .select({ port: projectBranchInstances.port })
        .from(projectBranchInstances)
        .where(ne(projectBranchInstances.status, 'torn_down')),
    ]);
    const taken = new Set(
      [...provisioned, ...restored, ...connected, ...branches]
        .map((row) => row.port)
        .filter((port): port is number => port !== null),
    );
    for (let port = portRangeStart; port + 1 <= portRangeEnd; port += 2) {
      if (taken.has(port) || taken.has(port + 1)) continue;
      if ((await isPortFree(port)) && (await isPortFree(port + 1))) return port;
    }
    return null;
  }

  /** The project's git credential, when it has one (same selection as a pull). */
  private async gitCredential(projectId: string): Promise<string | null> {
    const [connection] = await this.database.db
      .select({ secretRef: projectConnections.secretRef })
      .from(projectConnections)
      .where(
        and(
          eq(projectConnections.projectId, projectId),
          isNotNull(projectConnections.secretRef),
          inArray(projectConnections.connectionType, [...GIT_CONNECTION_TYPES]),
        ),
      )
      .orderBy(projectConnections.createdAt)
      .limit(1);
    if (!connection?.secretRef) return null;
    try {
      return await this.secrets.read(connection.secretRef);
    } catch (error) {
      this.logger.warn(
        `Could not read the git credential for project ${projectId}: ${(error as Error).message}`,
      );
      return null;
    }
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

  /**
   * The instance's Odoo master password, for /web/database/manager
   * (restore, duplicate, drop). Admin/owner only; every reveal is audited.
   */
  async revealMasterPassword(
    user: AuthenticatedUser,
    instanceId: string,
  ): Promise<{ masterPassword: string }> {
    const { row, projectId } = await this.loadRow(instanceId);
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    if (!row.masterPasswordRef) {
      throw new NotFoundException(
        'No master password is held for this instance. It was created before Cartenz stored ' +
          'it; an operator can read admin_passwd from its odoo.conf on the host.',
      );
    }
    const masterPassword = await this.secrets.read(row.masterPasswordRef);
    await this.audit.record({
      event: AUDIT_EVENTS.PROJECT_BRANCH_INSTANCE_PASSWORD_REVEALED,
      projectId,
      userId: user.userId,
      metadata: { instanceName: row.instanceName },
    });
    return { masterPassword };
  }

  private async sealMasterPassword(
    projectId: string,
    instanceName: string,
    createOutput: string,
  ): Promise<string | null> {
    const masterPassword = parseMasterPassword(createOutput);
    if (!masterPassword) {
      this.logger.warn(`create_project printed no master password for "${instanceName}"`);
      return null;
    }
    try {
      const sealed = await this.secrets.write({
        projectId,
        purpose: 'odoo-master-password',
        value: masterPassword,
      });
      return sealed.ref;
    } catch (error) {
      this.logger.error(
        `Could not seal the master password for "${instanceName}": ${(error as Error).message}`,
      );
      return null;
    }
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
      hasMasterPassword: Boolean(row.masterPasswordRef),
      provisionedAt: row.provisionedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

/**
 * Instance names must pass the host scripts' own check
 * (`^[a-z0-9][a-z0-9_-]{1,30}$` in create_project and teardown-project.sh),
 * which is also CommandRunner's PROVISIONING_PROJECT_NAME rule.
 */
const INSTANCE_NAME = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const MAX_INSTANCE_NAME = 31;

/** A git branch name the pull script accepts. */
export function isValidBranchName(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 200 &&
    /^[A-Za-z0-9._/-]+$/.test(branch) &&
    !branch.startsWith('-') &&
    !branch.startsWith('/') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.lock') &&
    !branch.includes('..') &&
    !branch.includes('//')
  );
}

/**
 * Derive a host-safe instance name from project name + branch.
 *
 * Lowercase, only [a-z0-9-], at most 31 characters (the host scripts' limit).
 * The branch part is kept whole where possible; the project part is shortened
 * first. When even that does not fit, a short hash of the branch keeps two
 * long branch names from colliding.
 *
 * "My Project" + "feature/JIRA-123" -> "my-project-feature-jira-123"
 */
export function deriveInstanceName(projectName: string, branch: string): string {
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const project = slug(projectName) || 'project';
  const branchSlug = slug(branch) || 'branch';
  const full = `${project}-${branchSlug}`;
  if (full.length <= MAX_INSTANCE_NAME) return full;

  // Shorten: project to 12, branch to the rest minus a 6-char hash.
  const hash = shortHash(branch);
  const projectPart = project.slice(0, 12).replace(/-+$/, '');
  const room = MAX_INSTANCE_NAME - projectPart.length - hash.length - 2;
  const branchPart = branchSlug.slice(0, Math.max(room, 1)).replace(/-+$/, '');
  return `${projectPart}-${branchPart}-${hash}`.replace(/-{2,}/g, '-');
}

/** Six lowercase hex characters, stable for a given input (FNV-1a). */
function shortHash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0').slice(0, 6);
}

function summariseTail(output: string, maxLines = 15): string {
  return output.trim().split('\n').slice(-maxLines).join('\n').slice(0, 2000);
}

/** True when nothing on this host is listening on the given port. */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    const settle = (free: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(free);
    };
    socket.once('connect', () => settle(false));
    socket.once('error', () => settle(true));
    socket.setTimeout(500, () => settle(true));
  });
}
