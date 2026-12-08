import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { DatabaseService } from '../../core/database/database.service';
import { projects } from '../../core/database/schema';
import { CommandRunner } from '../../core/process/command-runner.service';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { AuthorizationService } from '../../core/authz/authorization.service';
import { technicalNameFromOnPremisePath } from './project-deployment.service';

/** The default and maximum number of lines a log read returns (ADR-096 §7). */
export const PROJECT_LOG_DEFAULT_LINES = 500;
export const PROJECT_LOG_MAX_LINES = 2000;

export interface ProjectLogResult {
  readonly available: boolean;
  /** Why there is no log to show, when there is none. */
  readonly reason: string | null;
  readonly lines: readonly string[];
  readonly sizeBytes: number | null;
  readonly modifiedAt: string | null;
  readonly truncated: boolean;
}

/**
 * The tail of a provisioned project's Odoo log (ADR-096 §7).
 *
 * The log is `<project>/logs/odoo.log`, owned `odoo:odoo` inside a 750
 * directory, so it is read by a root-run script (`project-logs.sh`) through the
 * same two gates as every other privileged step: the sudoers `Cmnd_Alias` and
 * `assertProvisioningInvocation`, shape `-n <script> <project-name> <lines>`.
 *
 * Anyone who can open the project can read its log. A log can carry record
 * names and tracebacks, which is the same exposure the project page already
 * gives a member; it is never sent to a model.
 */
@Injectable()
export class ProjectLogsService {
  private readonly logger = new Logger(ProjectLogsService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly commands: CommandRunner,
    private readonly database: DatabaseService,
    private readonly authz: AuthorizationService,
  ) {}

  private get script(): string | null {
    return this.config.provisioning?.enabled ? (this.config.provisioning.logsScript ?? null) : null;
  }

  async read(user: AuthenticatedUser, projectId: string, lines: number): Promise<ProjectLogResult> {
    await this.authz.requireProjectAccess(user, projectId, { includeArchived: true });

    const script = this.script;
    if (!script) {
      return unavailable(
        'The log viewer is not configured on this deployment (PROJECT_LOGS_SCRIPT is empty, ' +
          'or provisioning is off).',
      );
    }

    const [project] = await this.database.db
      .select({
        environmentConfig: projects.environmentConfig,
        provisioningStatus: projects.provisioningStatus,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);

    const technicalName = project
      ? technicalNameFromOnPremisePath(project.environmentConfig, [
          this.config.provisioning?.projectsDir ?? '',
          this.config.provisioning?.projectsDir20 ?? '',
        ])
      : null;

    if (!project || !technicalName || project.provisioningStatus !== 'provisioned') {
      return unavailable('This project has no provisioned instance on this host, so it has no log.');
    }

    const count = clampLines(lines);
    const result = await this.commands.run('sudo', ['-n', script, technicalName, String(count)], {
      cwd: '/',
    });

    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ');
      this.logger.warn(`Log read for "${technicalName}" failed: ${detail}`);
      return unavailable(detail || `The log reader exited with code ${result.exitCode}.`);
    }

    return parseLogOutput(result.stdout, result.truncated);
  }
}

export function clampLines(value: number): number {
  if (!Number.isFinite(value)) return PROJECT_LOG_DEFAULT_LINES;
  return Math.min(PROJECT_LOG_MAX_LINES, Math.max(1, Math.trunc(value)));
}

/**
 * Splits the script's output: `KEY=value` header lines, a `---` separator, then
 * the log lines verbatim. Anything before the separator that is not a known key
 * is ignored rather than shown, so a changed script cannot leak a header line
 * into the log view.
 */
export function parseLogOutput(stdout: string, truncated: boolean): ProjectLogResult {
  const separator = stdout.indexOf('\n---\n');
  const header = separator >= 0 ? stdout.slice(0, separator) : '';
  const body = separator >= 0 ? stdout.slice(separator + 5) : '';

  const size = /^LOG_SIZE_BYTES=(\d+)$/m.exec(header)?.[1];
  const modified = /^LOG_MODIFIED_AT=(\S+)$/m.exec(header)?.[1];

  const lines = body.length === 0 ? [] : body.replace(/\n$/, '').split('\n');

  return {
    available: true,
    reason: null,
    lines,
    sizeBytes: size ? Number.parseInt(size, 10) : null,
    modifiedAt: modified ?? null,
    truncated,
  };
}

function unavailable(reason: string): ProjectLogResult {
  return {
    available: false,
    reason,
    lines: [],
    sizeBytes: null,
    modifiedAt: null,
    truncated: false,
  };
}
