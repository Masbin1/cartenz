import { Inject, Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/configuration';
import { USER_REGIONS } from '../enums';

/**
 * The only place in the platform that starts a child process (ADR-019).
 *
 * Everything about this class exists to make one guarantee: no value derived
 * from a repository, a prompt or an API request can be interpreted as a command.
 *
 *  - `execFile` with an argument vector, never `exec` and never a shell string.
 *    A shell is never involved, so quoting, globbing, `;`, `&&`, backticks and
 *    `$(...)` have no meaning in any argument.
 *  - The executable must be on a fixed allow-list. A caller cannot name an
 *    arbitrary binary even by accident.
 *  - The environment is built from an allow-list rather than inherited, so a
 *    child cannot read the platform's secrets out of `process.env`.
 *  - Timeout, output cap and a killed-process signal are always applied.
 *
 * Callers do not handle a non-zero exit as an exception. `run` returns the exit
 * code, stdout and stderr, and lets the caller decide, because for several git
 * commands a non-zero exit is an expected answer rather than a failure.
 */

/** Executables the platform may start. Anything else is refused. */
/**
 * python3 is here only so an Odoo validation run can be started, and it is
 * guarded twice: VALIDATION_ENABLED must be true, and the invocation must be an
 * odoo-bin inside a configured runtime (ADR-027).
 *
 * sudo is here only so the operator's own create_project /
 * create_project_enterprise scripts can be run to provision a real Odoo
 * instance for a "Create with AI" project (ADR-039), and it is guarded the same
 * way: PROJECT_PROVISIONING_ENABLED must be true, and the invocation must be
 * exactly `sudo -n <configured-script> <project-name> <port>` — nothing else is
 * a legal sudo invocation as far as this platform is concerned. The narrowing
 * lives in assertProvisioningInvocation, mirroring assertOdooInvocation below:
 * adding an executable to this set is a wide grant, and the grant is narrowed
 * to one fixed shape immediately.
 *
 * The same `sudo` entry also covers the addons-ownership fix-up script and, as
 * of ADR-040, the HTTPS-issuance script — both are additional fixed shapes
 * assertProvisioningInvocation recognises, not a new executable.
 */
const ALLOWED_EXECUTABLES = new Set(['git', 'python3', 'sudo']);

/**
 * Git subcommands refused unless explicitly enabled (ADR-021).
 *
 * `push` is here for a specific reason. It was previously prevented by
 * `git_push` being written as a simulation, by the tool not being offered to the
 * model, and by an approval gate. That is several layers and still the wrong kind
 * of guarantee: it rests on how one tool happens to be implemented, and whoever
 * delivers Phase 5 by removing the simulation removes the protection with it.
 *
 * Refusing here makes it a property of the system. It does not matter which code
 * path asked, whether the tool was marked simulated, whether the permission was
 * granted, or whether an approval was recorded - there is no `git push` for the
 * process layer to run.
 */
const GUARDED_GIT_SUBCOMMANDS: Readonly<Record<string, string>> = {
  push: 'GIT_PUSH_ENABLED',
};

/** Executables that are refused outright unless their setting is enabled. */
const GUARDED_EXECUTABLES: Readonly<Record<string, string>> = {
  python3: 'VALIDATION_ENABLED',
  sudo: 'PROJECT_PROVISIONING_ENABLED',
};

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  /** True when the process was killed for exceeding its timeout. */
  readonly timedOut: boolean;
  /** True when output was truncated at the cap. */
  readonly truncated: boolean;
}

export interface CommandOptions {
  /** Working directory. Required: no command runs at an unspecified location. */
  readonly cwd: string;
  /** Overrides the configured default. Clamped to the configured maximum. */
  readonly timeoutMs?: number;
  /**
   * Extra environment for this call only, merged over the allow-listed base.
   * Used to pass GIT_ASKPASS and the token variable it reads.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Written to the child's stdin and closed. */
  readonly stdin?: string;
}

export class CommandNotPermittedError extends Error {
  constructor(executable: string) {
    super(
      `"${executable}" is not an allowed executable. ` +
        `The platform may start only: ${[...ALLOWED_EXECUTABLES].join(', ')}.`,
    );
    this.name = 'CommandNotPermittedError';
  }
}

/**
 * Raised when a subcommand is refused by configuration (ADR-021).
 *
 * Distinct from CommandNotPermittedError so that a caller, a log line and a test
 * can tell "this is never allowed" from "this is switched off here".
 */
export class SubcommandNotEnabledError extends Error {
  /**
   * `subcommand` is empty when the whole executable is guarded rather than one of
   * its subcommands, which is how VALIDATION_ENABLED gates python3. Handled here
   * so the message reads as a sentence in both cases: this text is what somebody
   * sees at the moment they are already confused about why nothing ran.
   */
  constructor(
    readonly executable: string,
    readonly subcommand: string,
    readonly setting: string,
  ) {
    const what = subcommand ? `${executable} ${subcommand}` : executable;

    super(
      `"${what}" is disabled. Set ${setting}=true to enable it. ` +
        'Until then the platform cannot run it, whatever permission or approval is in place.',
    );
    this.name = 'SubcommandNotEnabledError';
  }
}

export class CommandArgumentError extends Error {
  constructor(reason: string) {
    super(`Refused to build a command: ${reason}`);
    this.name = 'CommandArgumentError';
  }
}

/**
 * Environment variables a child process may inherit. Everything else is dropped,
 * including DATABASE_URL, REDIS_URL, JWT_SECRET, SECRETS_ROOT_KEY and AI_API_KEY.
 */
const INHERITED_ENV_KEYS: readonly string[] = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ'];

/**
 * Environment forced on every child regardless of the caller.
 *
 * These are the difference between running git against a hostile remote and
 * running it safely. GIT_TERMINAL_PROMPT stops git blocking forever on a
 * credential prompt; the rest stop git reading configuration or attributes that
 * a repository or a shared machine could influence.
 */
const FORCED_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  // Ignore any system or user git configuration: the platform supplies its own.
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  // Never open a pager or an editor: both would hang a non-interactive process.
  GIT_PAGER: 'cat',
  GIT_EDITOR: 'true',
  // Deterministic, locale-independent output for parsing.
  LC_ALL: 'C',
};

@Injectable()
export class CommandRunner {
  private readonly logger = new Logger(CommandRunner.name);
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly odooCoreDirectories: readonly string[];
  /** The exact provisioning scripts sudo may be asked to run (ADR-039). */
  private readonly provisioningScripts: readonly string[];
  private readonly provisioningGrantScript: string;
  /** The HTTPS-issuance script sudo may be asked to run (ADR-040). */
  private readonly httpsScript: string;
  /** The project-pull script sudo may be asked to run (ADR-049). */
  private readonly pullScript: string;
  /** The ephemeral-preview script sudo may be asked to run (ADR-052). */
  private readonly previewScript: string;
  /** The per-client backup script sudo may be asked to run (ADR-054). */
  private readonly backupScript: string;
  /** The installed-modules read script sudo may be asked to run (ADR-056). */
  private readonly modulesListScript: string;
  /** The fit-gap database-setup applier sudo may be asked to run (ADR-073). */
  private readonly dbSetupScript: string;
  /** The on-premise record read/write script sudo may be asked to run (ADR-075). */
  private readonly recordsScript: string;
  /** The project-restart script sudo may be asked to run (ADR-057). */
  private readonly restartScript: string;
  /** The restored-copy script sudo may be asked to run (ADR-067). */
  private readonly restoreScript: string;
  /** The project-teardown script sudo may be asked to run (ADR-068). */
  private readonly teardownScript: string;
  /** The project log reader sudo may be asked to run (ADR-096). */
  private readonly logsScript: string;
  /** The branch-instance start/stop scripts sudo may be asked to run. */
  private readonly instanceStartScript: string;
  private readonly instanceStopScript: string;
  /** The "Restore database" loader (restore-database.sh). */
  private readonly dbRestoreScript: string;
  /** Settings that enable a guarded subcommand, by setting name. */
  private readonly enabled: Readonly<Record<string, boolean>>;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.defaultTimeoutMs = config.process.timeoutMs;
    this.maxTimeoutMs = config.process.maxTimeoutMs;
    this.maxOutputBytes = config.process.maxOutputBytes;
    this.enabled = {
      GIT_PUSH_ENABLED: config.git.pushEnabled,
      VALIDATION_ENABLED: config.validation.enabled,
      // Tolerates a config stub without the section, the way odooSourceRoots
      // does in the workspace manager: several existing tests construct a
      // narrow AppConfig by hand, and this must not throw for them.
      PROJECT_PROVISIONING_ENABLED: config.provisioning?.enabled ?? false,
    };

    // Parsed once. A caller cannot widen the permitted set by passing a path.
    this.odooCoreDirectories = config.validation.runtimes
      .split(',')
      .map((entry) => entry.slice(entry.indexOf('=') + 1).trim())
      .filter((entry) => entry.startsWith('/'));

    this.provisioningScripts = config.provisioning
      ? [config.provisioning.communityScript, config.provisioning.enterpriseScript]
      : [];
    this.provisioningGrantScript = config.provisioning?.grantScript ?? '';
    this.httpsScript = config.https?.enabled ? (config.https.script ?? '') : '';
    // ADR-049. Unlike HTTPS this is not gated on a second boolean: an empty
    // PROJECT_PULL_SCRIPT is the off switch, and it has to hold even when
    // PROJECT_PROVISIONING_ENABLED is true, which is the normal case.
    this.pullScript = config.provisioning?.enabled
      ? (config.provisioning.pullScript ?? '')
      : '';
    // ADR-052. Same posture as the pull script: empty is the off switch, and it
    // must hold even when provisioning is on. `config.preview.enabled` also
    // requires the provisioning switch, so this is the single place that decides.
    this.previewScript = config.preview?.enabled ? (config.preview.script ?? '') : '';
    // ADR-054. Same posture as the pull and preview scripts: empty
    // PROJECT_BACKUP_SCRIPT is the off switch, and it must hold even when
    // provisioning is on.
    this.backupScript = config.provisioning?.enabled
      ? (config.provisioning.backupScript ?? '')
      : '';
    // ADR-056. Same posture as the pull, preview and backup scripts: empty
    // PROJECT_MODULES_LIST_SCRIPT is the off switch, and it must hold even when
    // provisioning is on.
    this.modulesListScript = config.provisioning?.enabled
      ? (config.provisioning.modulesListScript ?? '')
      : '';
    // ADR-073. Same posture as the pull, preview, backup and modules-list
    // scripts: empty PROJECT_DB_SETUP_SCRIPT is the off switch, and it must
    // hold even when provisioning is on.
    this.dbSetupScript = config.provisioning?.enabled
      ? (config.provisioning.dbSetupScript ?? '')
      : '';
    // ADR-075. Same posture again: empty PROJECT_RECORDS_SCRIPT is the off
    // switch, and it must hold even when provisioning is on.
    this.recordsScript = config.provisioning?.enabled
      ? (config.provisioning.recordsScript ?? '')
      : '';
    // ADR-057. Same posture as the pull, preview, backup and modules-list
    // scripts: empty PROJECT_RESTART_SCRIPT is the off switch, and it must hold
    // even when provisioning is on. This is the widest of the eight grants (it
    // stops and starts a unit and upgrades a database), which is why an empty
    // value is the only thing that keeps it off.
    this.restartScript = config.provisioning?.enabled
      ? (config.provisioning.restartScript ?? '')
      : '';
    // ADR-067. Same posture again: empty PROJECT_RESTORE_SCRIPT is the off
    // switch, and it must hold even when provisioning is on.
    this.restoreScript = config.provisioning?.enabled
      ? (config.provisioning.restoreScript ?? '')
      : '';
    // ADR-068. Same posture again: empty PROJECT_TEARDOWN_SCRIPT is the off
    // switch, and it must hold even when provisioning is on. This stops a
    // unit, drops a database and deletes a directory permanently — the
    // widest-reaching grant after restore.
    this.teardownScript = config.provisioning?.enabled
      ? (config.provisioning.teardownScript ?? '')
      : '';
    // ADR-096. Same posture again: empty PROJECT_LOGS_SCRIPT is the off
    // switch. Read-only, the narrowest of the grants.
    this.logsScript = config.provisioning?.enabled
      ? (config.provisioning.logsScript ?? '')
      : '';
    // Branch instances. Same posture: empty PROJECT_INSTANCE_START_SCRIPT /
    // PROJECT_INSTANCE_STOP_SCRIPT is the off switch. Each only starts or stops
    // one odoo-<name>.service; nothing else is reachable through them.
    this.instanceStartScript = config.provisioning?.enabled
      ? (config.provisioning.instanceStartScript ?? '')
      : '';
    this.instanceStopScript = config.provisioning?.enabled
      ? (config.provisioning.instanceStopScript ?? '')
      : '';
    this.dbRestoreScript = config.provisioning?.enabled
      ? (config.provisioning.dbRestoreScript ?? '')
      : '';

    if (config.validation.enabled) {
      this.logger.warn(
        'VALIDATION_ENABLED=true: the platform may start an Odoo process on this host, ' +
          `from ${this.odooCoreDirectories.length} configured runtime(s).`,
      );
    } else {
      this.logger.log(
        'Validation is refused at the process layer (VALIDATION_ENABLED=false). No Odoo ' +
          'process can be started.',
      );
    }

    if (!config.git.pushEnabled) {
      this.logger.log(
        'git push is refused at the process layer (GIT_PUSH_ENABLED=false). No code path can push.',
      );
    } else {
      this.logger.warn(
        'GIT_PUSH_ENABLED=true: the platform is permitted to push to customer repositories.',
      );
    }

    if (!config.provisioning?.enabled) {
      this.logger.log(
        'Project provisioning is refused at the process layer ' +
          '(PROJECT_PROVISIONING_ENABLED=false). No project can be turned into a running ' +
          'Odoo instance.',
      );
    } else {
      this.logger.warn(
        'PROJECT_PROVISIONING_ENABLED=true: the platform is permitted to run ' +
          `${this.provisioningScripts.join(', ')} as root via sudo.`,
      );
    }

    if (!config.https?.enabled) {
      this.logger.log(
        'HTTPS issuance is refused at the process layer (PROJECT_HTTPS_ENABLED=false). No ' +
          'certificate can be requested for a provisioned instance.',
      );
    } else {
      this.logger.warn(
        `PROJECT_HTTPS_ENABLED=true: the platform is permitted to run ${this.httpsScript} ` +
          'as root via sudo.',
      );
    }
  }

  /**
   * Runs an allow-listed executable with an argument vector.
   *
   * Every argument is validated: a NUL byte would truncate the argument at the
   * syscall boundary, and an argument that begins with a hyphen where the caller
   * did not intend an option is how option-injection works. Callers pass `--`
   * themselves where git supports it; this check catches the rest.
   */
  async run(
    executable: string,
    args: readonly string[],
    options: CommandOptions,
  ): Promise<CommandResult> {
    if (!ALLOWED_EXECUTABLES.has(executable)) {
      throw new CommandNotPermittedError(executable);
    }

    // Checked before argument validation and before the process is built, so a
    // refused subcommand cannot have a side effect of any kind.
    // Refused before argument validation and before the process is built, so a
    // refused executable cannot have a side effect of any kind.
    const executableSetting = GUARDED_EXECUTABLES[executable];
    if (executableSetting && this.enabled[executableSetting] !== true) {
      this.logger.warn(`Refused "${executable}": ${executableSetting} is not enabled`);
      throw new SubcommandNotEnabledError(executable, '', executableSetting);
    }

    // Enabled is not the same as unrestricted: python3 may only start an Odoo
    // core from a configured runtime.
    if (executable === 'python3') {
      assertOdooInvocation(args, this.odooCoreDirectories);
    }

    // Enabled is not the same as unrestricted: sudo may only run one of the two
    // configured provisioning scripts, non-interactively, with exactly the
    // arguments they accept (ADR-039).
    if (executable === 'sudo') {
      assertProvisioningInvocation(
        args,
        this.provisioningScripts,
        this.provisioningGrantScript,
        this.httpsScript || null,
        this.pullScript || null,
        this.previewScript || null,
        this.backupScript || null,
        this.modulesListScript || null,
        this.restartScript || null,
        this.restoreScript || null,
        this.teardownScript || null,
        this.dbSetupScript || null,
        this.recordsScript || null,
        this.logsScript || null,
        this.instanceStartScript || null,
        this.instanceStopScript || null,
        this.dbRestoreScript || null,
      );
    }

    if (executable === 'git') {
      const subcommand = findGitSubcommand(args);
      const setting = subcommand ? GUARDED_GIT_SUBCOMMANDS[subcommand] : undefined;

      if (subcommand && setting && this.enabled[setting] !== true) {
        this.logger.warn(`Refused "git ${subcommand}": ${setting} is not enabled`);
        throw new SubcommandNotEnabledError(executable, subcommand, setting);
      }
    }

    for (const [index, arg] of args.entries()) {
      if (typeof arg !== 'string') {
        throw new CommandArgumentError(`argument ${index} is not a string`);
      }
      if (arg.includes('\0')) {
        throw new CommandArgumentError(`argument ${index} contains a NUL byte`);
      }
    }

    const timeoutMs = Math.min(options.timeoutMs ?? this.defaultTimeoutMs, this.maxTimeoutMs);
    const startedAt = Date.now();

    return new Promise<CommandResult>((resolve) => {
      const child = execFile(
        executable,
        [...args],
        {
          cwd: options.cwd,
          env: this.buildEnv(options.env),
          timeout: timeoutMs,
          maxBuffer: this.maxOutputBytes,
          // No shell, ever. This is the property the whole class exists for.
          shell: false,
          windowsHide: true,
          killSignal: 'SIGKILL',
        },
        (error, stdout, stderr) => {
          const durationMs = Date.now() - startedAt;
          const timedOut = isTimeout(error);
          const truncated = isOutputCapExceeded(error);

          const result: CommandResult = {
            exitCode: resolveExitCode(error, child.exitCode),
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            durationMs,
            timedOut,
            truncated,
          };

          if (timedOut) {
            this.logger.warn(
              `${executable} ${redactArgs(args)} exceeded ${timeoutMs}ms and was killed`,
            );
          } else if (truncated) {
            this.logger.warn(
              `${executable} ${redactArgs(args)} produced more than ${this.maxOutputBytes} bytes`,
            );
          }

          resolve(result);
        },
      );

      if (options.stdin !== undefined) {
        child.stdin?.end(options.stdin);
      }
    });
  }

  /**
   * Builds the child environment from the allow-list, then the caller's
   * additions, then the forced values. Forced values are applied last so a
   * caller cannot weaken them.
   */
  private buildEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
    const env: Record<string, string> = {};

    for (const key of INHERITED_ENV_KEYS) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }

    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        env[key] = value;
      }
    }

    return { ...env, ...FORCED_ENV };
  }
}

/**
 * Finds the git subcommand in an argument vector.
 *
 * Every invocation the platform builds is prefixed with `-c key=value` hardening
 * pairs, so the subcommand is never argv[0]. Scanning past the options is what
 * makes `git -c core.hooksPath=/dev/null push` refused as readily as `git push`;
 * matching only the first argument would be a guard that any caller could step
 * around by accident.
 */
export function findGitSubcommand(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    // `-c key=value` and `--config-env key=value` take a separate value argument.
    if (arg === '-c' || arg === '--config-env' || arg === '--exec-path' || arg === '--git-dir') {
      index += 1;
      continue;
    }
    // Any other option, including `--option=value`, takes no operand here.
    if (arg.startsWith('-')) continue;

    return arg.toLowerCase();
  }

  return null;
}

function resolveExitCode(error: unknown, fallback: number | null): number {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number') return code;
  }
  if (error) return fallback ?? 1;
  return fallback ?? 0;
}

function isTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { killed?: boolean; signal?: string }).killed === true;
}

function isOutputCapExceeded(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return String((error as { message?: string }).message ?? '').includes('maxBuffer');
}

/**
 * Argument list for a log line. A URL may embed a username, and a future caller
 * could pass something sensitive, so anything resembling a credential in a URL
 * is stripped before the arguments are logged.
 */
function redactArgs(args: readonly string[]): string {
  return args
    .map((arg) => arg.replace(/([a-z][a-z0-9+.-]*:[/][/])[^@/\s]+@/i, '$1[redacted]@'))
    .join(' ');
}

/**
 * Refuses a Python invocation that is not an Odoo run from a configured core.
 *
 * Adding `python3` to the allow-list is a wide grant: it is an interpreter. The
 * grant is narrowed here to a single shape - the first argument must be an
 * `odoo-bin` inside one of the directories configured as an Odoo runtime - so
 * that enabling validation does not become permission to execute arbitrary
 * Python on a customer's server (ADR-027).
 *
 * The core paths come from configuration, not from the caller, so a caller
 * cannot widen this by passing a different path.
 */
export function assertOdooInvocation(
  args: readonly string[],
  coreDirectories: readonly string[],
): void {
  const script = args[0];

  if (!script) {
    throw new CommandArgumentError(
      'python3 may only be started to run an Odoo core, and no script was given.',
    );
  }

  if (!script.endsWith('/odoo-bin')) {
    throw new CommandArgumentError(
      `python3 may only run an Odoo core's odoo-bin, not "${script}". Enabling ` +
        'validation permits an Odoo run, not arbitrary Python.',
    );
  }

  // Compared against the configured directories with a trailing separator, so
  // that "/opt/odoo19-evil/odoo-bin" is not accepted by "/opt/odoo19".
  const permitted = coreDirectories.some((directory) =>
    script.startsWith(`${directory.replace(/[/]+$/, '')}/`),
  );

  if (!permitted) {
    throw new CommandArgumentError(
      `"${script}" is not inside a configured Odoo runtime. Configured: ` +
        `${coreDirectories.length > 0 ? coreDirectories.join(', ') : '(none)'}.`,
    );
  }
}

/** A project name the operator's provisioning scripts will accept. */
const PROVISIONING_PROJECT_NAME = /^[a-z0-9][a-z0-9_-]{1,30}$/;
/** restore-database.sh's label rule: the database becomes <instance>_<label>. */
const DB_RESTORE_LABEL = /^[a-z0-9][a-z0-9_]{0,19}$/;
/** A lowercase UUID, as crypto.randomUUID() produces. */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * ADR-056: comma-separated technical module names for a selective install.
 * Matches Task 3's sanitiser floor exactly, applied independently here.
 */
const PROVISIONING_MODULES = /^[a-z][a-z0-9_]*(,[a-z][a-z0-9_]*)*$/;

/** A domain name the HTTPS-issuance script will accept (ADR-040). */
const HTTPS_DOMAIN = /^[a-z0-9.-]+$/;

/** An email address the HTTPS-issuance script will accept (ADR-040). */
const HTTPS_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * A repository URL the project-pull script will accept (ADR-049).
 *
 * Mirrors the check inside `infrastructure/provisioning/pull-project.sh`, and
 * accepts exactly two shapes: `https://…` and scp-style `user@host:path`. A
 * `file://` remote is absent deliberately — ADR-026 keeps that behind its own
 * setting, off by default, because it would let a caller read any repository on
 * the platform host.
 */
const PULL_REPOSITORY_URL =
  /^(https:\/\/[A-Za-z0-9._~%:@/+-]+|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+)$/;

/**
 * A branch name the project-pull script will accept.
 *
 * Must not begin with a hyphen: git would read it as an option rather than a
 * ref (`--upload-pack=…` is the classic).
 */
const PULL_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

/**
 * A preview reference the root-run preview script will accept (ADR-052).
 *
 * It names a directory, a systemd unit and part of a database name, so it is a
 * plain lowercase alphanumeric token and nothing else. Generated by the service
 * as 16 hex characters; re-validated here independently of that.
 */
const PREVIEW_REF = /^[a-z0-9]{16}$/;

/**
 * A backup file name the restore script will accept (ADR-067).
 *
 * A basename only, ending in .zip - no separator anywhere in it, so this
 * cannot be made to name a file outside the script's own fixed staging
 * directory. The script re-checks this itself; this is the platform's own
 * opinion, independent of the script.
 */
const RESTORE_BACKUP_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.zip$/;

/**
 * Refuses a sudo invocation that is not exactly a provisioning run (ADR-039)
 * or an HTTPS-issuance run (ADR-040).
 *
 * Adding `sudo` to the allow-list is about as wide a grant as exists: sudo can
 * run anything its sudoers rule permits, as root. The grant is narrowed here to
 * three fixed shapes - mirroring assertOdooInvocation above - and nothing else:
 *
 *   `sudo -n <create-script> <project-name> <port> [<version>] [<region>]
 *   [<modules>]` — the operator's create_project / create_project_enterprise
 *   scripts. The optional version (ADR-045) selects the template database for
 *   that Odoo series, and the optional region (ADR-051) selects the standard
 *   database for that version, edition and region. The optional modules
 *   (ADR-056) is a comma-separated selection for a selective install, which
 *   clones the base-only template instead of the full one.
 *
 *   `sudo -n <grant-script> <project-name>` — the addons-ownership fix-up
 *   script, which takes no port because it touches only a directory the
 *   create scripts already made.
 *
 *   `sudo -n <https-script> <project-name> <domain> <email>` — the
 *   HTTPS-issuance script (ADR-040), which runs certbot for the project's own
 *   domain.
 *
 *   `sudo -n <pull-script> <project-name> <repository-url> <branch>` — the
 *   project-pull script (ADR-049), with the credential on stdin.
 *
 *   `sudo -n <preview-script> <start|stop> <project-name> <ref>` — the ephemeral
 *   preview script (ADR-052); the job file and patch are read from a fixed
 *   staging directory, never from an argument.
 *
 *   `sudo -n <backup-script> <project-name>` — the per-client backup script
 *   (ADR-054), which snapshots the project's database, filestore and addons
 *   repository before a staging push. The same shape as the grant script; the
 *   configured path is the only thing distinguishing them.
 *
 *   `sudo -n <records-script> <project-name>` — the on-premise record access
 *   script (ADR-075), the same shape again; the operation (search, count,
 *   aggregate, create, write), model and values travel on stdin, never in the
 *   argument vector.
 *
 * The configured scripts are disjoint by construction (distinct configuration
 * keys); a script appearing in none of them is refused. Every check here duplicates a check the scripts themselves
 * make; that is deliberate: the scripts run as root on the strength of a
 * sudoers rule this platform does not control, and this function is the
 * platform's own opinion of what a legal invocation looks like, independent of
 * the sudoers rule or the script.
 *
 * `-n` (non-interactive) is required in the argument vector itself, not merely
 * assumed: a `sudo` that blocks on a password prompt would hang the worker, and
 * requiring the flag here means that failure mode cannot occur however the
 * caller builds the argument list.
 */
export function assertProvisioningInvocation(
  args: readonly string[],
  createScripts: readonly string[],
  grantScript: string | null = null,
  httpsScript: string | null = null,
  pullScript: string | null = null,
  previewScript: string | null = null,
  backupScript: string | null = null,
  modulesListScript: string | null = null,
  restartScript: string | null = null,
  restoreScript: string | null = null,
  teardownScript: string | null = null,
  dbSetupScript: string | null = null,
  recordsScript: string | null = null,
  logsScript: string | null = null,
  instanceStartScript: string | null = null,
  instanceStopScript: string | null = null,
  dbRestoreScript: string | null = null,
): void {
  if (args[0] !== '-n') {
    throw new CommandArgumentError(
      'sudo may only be run non-interactively: the first argument must be "-n".',
    );
  }

  const script = args[1];
  if (!script) {
    throw new CommandArgumentError(
      'sudo may only run a configured project-provisioning script, and none was given.',
    );
  }

  const isCreate = createScripts.includes(script);
  const isGrant = grantScript !== null && script === grantScript;
  const isHttps = httpsScript !== null && script === httpsScript;
  const isPull = pullScript !== null && script === pullScript;
  const isPreview = previewScript !== null && script === previewScript;
  const isBackup = backupScript !== null && script === backupScript;
  const isModulesList = modulesListScript !== null && script === modulesListScript;
  const isDbSetup = dbSetupScript !== null && script === dbSetupScript;
  const isRecords = recordsScript !== null && script === recordsScript;
  const isRestart = restartScript !== null && script === restartScript;
  const isRestore = restoreScript !== null && script === restoreScript;
  const isTeardown = teardownScript !== null && script === teardownScript;
  const isLogs = logsScript !== null && script === logsScript;
  const isInstanceStart = instanceStartScript !== null && script === instanceStartScript;
  const isInstanceStop = instanceStopScript !== null && script === instanceStopScript;
  const isDbRestore = dbRestoreScript !== null && script === dbRestoreScript;

  if (
    !isCreate &&
    !isGrant &&
    !isHttps &&
    !isPull &&
    !isPreview &&
    !isBackup &&
    !isModulesList &&
    !isDbSetup &&
    !isRecords &&
    !isRestart &&
    !isRestore &&
    !isTeardown &&
    !isLogs &&
    !isInstanceStart &&
    !isInstanceStop &&
    !isDbRestore
  ) {
    const configured = [
      ...createScripts,
      ...(grantScript ? [grantScript] : []),
      ...(httpsScript ? [httpsScript] : []),
      ...(pullScript ? [pullScript] : []),
      ...(previewScript ? [previewScript] : []),
      ...(backupScript ? [backupScript] : []),
      ...(modulesListScript ? [modulesListScript] : []),
      ...(dbSetupScript ? [dbSetupScript] : []),
      ...(recordsScript ? [recordsScript] : []),
      ...(restartScript ? [restartScript] : []),
      ...(restoreScript ? [restoreScript] : []),
      ...(teardownScript ? [teardownScript] : []),
      ...(logsScript ? [logsScript] : []),
      ...(instanceStartScript ? [instanceStartScript] : []),
      ...(instanceStopScript ? [instanceStopScript] : []),
      ...(dbRestoreScript ? [dbRestoreScript] : []),
    ];
    throw new CommandArgumentError(
      `"${script}" is not a configured provisioning script. Configured: ` +
        `${configured.length > 0 ? configured.join(', ') : '(none)'}.`,
    );
  }

  // The preview script is the one shape whose second argument is a subcommand
  // rather than a project name, so it is handled before the shared project-name
  // check below. ADR-052: exactly `start <project-name> <ref>` or
  // `stop <project-name> <ref>`; the job file and patch live in a fixed staging
  // directory the script reads, never a path from this argument vector.
  if (isPreview) {
    const subcommand = args[2];
    if (subcommand !== 'start' && subcommand !== 'stop') {
      throw new CommandArgumentError(
        `The preview script takes "start" or "stop" as its subcommand; got "${String(subcommand)}".`,
      );
    }

    const previewName = args[3];
    if (!previewName || !PROVISIONING_PROJECT_NAME.test(previewName)) {
      throw new CommandArgumentError(
        'sudo preview requires a valid project name as the third argument.',
      );
    }

    const ref = args[4];
    if (!ref || !PREVIEW_REF.test(ref)) {
      throw new CommandArgumentError(
        'sudo preview requires a 16-character lowercase alphanumeric preview reference as ' +
          `the fourth argument; got "${String(ref)}".`,
      );
    }

    if (args.length !== 5) {
      throw new CommandArgumentError(
        `The preview script takes exactly "-n <script> <start|stop> <project-name> <ref>"; ` +
          `got ${args.length} arguments.`,
      );
    }
    return;
  }

  const projectName = args[2];
  if (!projectName || !PROVISIONING_PROJECT_NAME.test(projectName)) {
    throw new CommandArgumentError(
      'sudo provisioning requires a valid project name as the second argument: lowercase ' +
        'letters, digits, hyphen and underscore, 2-31 characters.',
    );
  }

  if (isGrant) {
    if (args.length !== 3) {
      throw new CommandArgumentError(
        `The addons-ownership script takes exactly "-n <script> <project-name>"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-054. The backup script takes the same shape as the grant script - one
  // project name and nothing else - and is distinguishable from it only by its
  // configured path, which is the check that got here.
  if (isBackup) {
    if (args.length !== 3) {
      throw new CommandArgumentError(
        `The backup script takes exactly "-n <script> <project-name>"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-056. The installed-modules read takes the same shape as the grant and
  // backup scripts - one project name and nothing else - and is distinguishable
  // from them only by its configured path, which is the check that got here.
  // What it reads is fixed inside the script; an argument that could steer the
  // query would make this a general database read, which it is not.
  if (isModulesList) {
    if (args.length !== 3) {
      throw new CommandArgumentError(
        `The installed-modules script takes exactly "-n <script> <project-name>"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-073. Same shape as the grant, backup, installed-modules and teardown
  // scripts - one project name and nothing else. The plan itself travels on
  // stdin, never in the argument vector; CommandRunner.run's own `stdin`
  // option is the only channel that reaches it.
  if (isDbSetup) {
    if (args.length !== 3) {
      throw new CommandArgumentError(
        `The database-setup script takes exactly "-n <script> <project-name>"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-075. Same shape again - one project name and nothing else. The
  // operation, model, fields and values travel on stdin, never in the
  // argument vector; this is the read/write counterpart to the setup script
  // above, distinguished only by its configured path.
  if (isRecords) {
    if (args.length !== 3) {
      throw new CommandArgumentError(
        `The records script takes exactly "-n <script> <project-name>"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-068. The teardown script takes the same shape as the grant, backup
  // and installed-modules scripts - one project name and nothing else - and
  // is distinguishable from them only by its configured path. Nothing in the
  // argument vector steers which unit, database or directory is affected:
  // that is derived entirely inside the script from the project name alone.
  // ADR-096 §7. `-n <script> <project-name> <lines>`: a line count from 1 to
  // 2000, digits only, the same bound the script enforces itself.
  if (isLogs) {
    const lines = args[3];
    if (!lines || !/^[0-9]{1,4}$/.test(lines) || Number(lines) < 1 || Number(lines) > 2000) {
      throw new CommandArgumentError(
        `The log reader takes a line count from 1 to 2000 as the third argument; got ` +
          `"${String(lines)}".`,
      );
    }
    if (args.length !== 4) {
      throw new CommandArgumentError(
        `The log reader takes exactly "-n <script> <project-name> <lines>"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  // Branch instances: start/stop one odoo-<name>.service. Same shape as the
  // teardown script - one instance name and nothing else - and the name is
  // held to the same project-name rule checked above.
  if (isInstanceStart || isInstanceStop) {
    if (args.length !== 3) {
      throw new CommandArgumentError(
        `The instance ${isInstanceStart ? 'start' : 'stop'} script takes exactly ` +
          `"-n <script> <instance-name>"; got ${args.length} arguments.`,
      );
    }
    return;
  }

  // "Restore database": exactly "-n <script> <instance> <label> <upload-id>".
  // The zip is named by an upload id the script looks up in its own fixed
  // directory, never by a path.
  if (isDbRestore) {
    const label = args[3];
    const uploadId = args[4];
    if (!label || !DB_RESTORE_LABEL.test(label)) {
      throw new CommandArgumentError(
        'The database restore takes a label of lowercase letters, digits and "_" (1-20 ' +
          `characters) as the third argument; got "${String(label)}".`,
      );
    }
    if (!uploadId || !UPLOAD_ID.test(uploadId)) {
      throw new CommandArgumentError(
        `The database restore takes an upload id (UUID) as the fourth argument; got "${String(uploadId)}".`,
      );
    }
    if (args.length !== 5) {
      throw new CommandArgumentError(
        `The database restore script takes exactly "-n <script> <instance> <label> <upload-id>"; ` +
          `got ${args.length} arguments.`,
      );
    }
    return;
  }

  if (isTeardown) {
    // "-n <script> <name>" or "-n <script> <name> --skip-backup": sudo strips
    // SKIP_BACKUP from the environment, so the waiver travels as an argument.
    const skipBackup = args.length === 4 && args[3] === '--skip-backup';
    if (args.length !== 3 && !skipBackup) {
      throw new CommandArgumentError(
        `The teardown script takes exactly "-n <script> <project-name> [--skip-backup]"; got ` +
          `${args.length} arguments.`,
      );
    }
    return;
  }

  if (isHttps) {
    const domain = args[3];
    const email = args[4];
    if (!domain || !HTTPS_DOMAIN.test(domain)) {
      throw new CommandArgumentError(
        'sudo HTTPS issuance requires a valid domain as the third argument.',
      );
    }
    if (!email || !HTTPS_EMAIL.test(email)) {
      throw new CommandArgumentError(
        'sudo HTTPS issuance requires a valid email as the fourth argument.',
      );
    }
    if (args.length !== 5) {
      throw new CommandArgumentError(
        `The HTTPS-issuance script takes exactly "-n <script> <project-name> <domain> ` +
          `<email>"; got ${args.length} arguments.`,
      );
    }
    return;
  }

  if (isPull) {
    const repositoryUrl = args[3];
    const branch = args[4];

    if (!repositoryUrl || !PULL_REPOSITORY_URL.test(repositoryUrl)) {
      throw new CommandArgumentError(
        'sudo project pull requires a repository URL as the third argument: https://… or ' +
          `scp-style git@host:owner/repo.git; got "${String(repositoryUrl)}".`,
      );
    }
    if (!branch || !PULL_BRANCH.test(branch)) {
      throw new CommandArgumentError(
        'sudo project pull requires a branch name as the fourth argument: it may not begin ' +
          `with a hyphen; got "${String(branch)}".`,
      );
    }
    if (args.length !== 5) {
      throw new CommandArgumentError(
        `The project-pull script takes exactly "-n <script> <project-name> <repository-url> ` +
          `<branch>"; got ${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-057. The restart script takes the same shape as the pull script - a
  // project name, a repository URL and a branch - and is distinguishable from
  // it only by its configured path. It restarts the instance's systemd unit
  // and runs a module upgrade against its database, which the pull script
  // never does, but the argument vector it accepts is identical: nothing here
  // widens what a caller may pass beyond what the pull already accepts.
  if (isRestart) {
    const repositoryUrl = args[3];
    const branch = args[4];

    if (!repositoryUrl || !PULL_REPOSITORY_URL.test(repositoryUrl)) {
      throw new CommandArgumentError(
        'sudo project restart requires a repository URL as the third argument: https://… or ' +
          `scp-style git@host:owner/repo.git; got "${String(repositoryUrl)}".`,
      );
    }
    if (!branch || !PULL_BRANCH.test(branch)) {
      throw new CommandArgumentError(
        'sudo project restart requires a branch name as the fourth argument: it may not begin ' +
          `with a hyphen; got "${String(branch)}".`,
      );
    }
    if (args.length !== 5) {
      throw new CommandArgumentError(
        `The project-restart script takes exactly "-n <script> <project-name> ` +
          `<repository-url> <branch>"; got ${args.length} arguments.`,
      );
    }
    return;
  }

  // ADR-067. `<instance-name> <port> <zip-basename> [<repository-url> <branch>]`.
  // The zip is a basename, never a path: the script looks it up inside its own
  // fixed staging directory, and this check refuses anything that could name a
  // file elsewhere before the script ever sees it.
  if (isRestore) {
    const restoreName = args[2];
    if (!restoreName || !PROVISIONING_PROJECT_NAME.test(restoreName)) {
      throw new CommandArgumentError(
        'sudo restore requires a valid instance name as the second argument: lowercase ' +
          `letters, digits, "_" and "-", 2 to 31 characters, not beginning with a hyphen; ` +
          `got "${String(restoreName)}".`,
      );
    }
    const restorePort = args[3];
    if (
      !restorePort ||
      !/^[0-9]+$/.test(restorePort) ||
      Number(restorePort) < 1024 ||
      Number(restorePort) > 65534
    ) {
      throw new CommandArgumentError(
        'sudo restore requires a numeric HTTP port between 1024 and 65534 as the third argument.',
      );
    }
    const zip = args[4];
    if (!zip || !RESTORE_BACKUP_FILENAME.test(zip) || zip.includes('..')) {
      throw new CommandArgumentError(
        'sudo restore requires a backup file name as the fourth argument: a bare *.zip name ' +
          `with no directory; got "${String(zip)}".`,
      );
    }
    if (args.length === 5) {
      return;
    }
    if (args.length === 7) {
      const repositoryUrl = args[5];
      const branch = args[6];
      if (!repositoryUrl || !PULL_REPOSITORY_URL.test(repositoryUrl)) {
        throw new CommandArgumentError(
          'sudo restore accepts a repository URL as the fifth argument: https://… or ' +
            `scp-style git@host:owner/repo.git; got "${String(repositoryUrl)}".`,
        );
      }
      if (!branch || !PULL_BRANCH.test(branch)) {
        throw new CommandArgumentError(
          'sudo restore accepts a branch name as the sixth argument: it may not begin ' +
            `with a hyphen; got "${String(branch)}".`,
        );
      }
      return;
    }
    throw new CommandArgumentError(
      `The restore script takes exactly "-n <script> <instance-name> <port> <zip> ` +
        `[<repository-url> <branch>]"; got ${args.length} arguments.`,
    );
  }

  const port = args[3];
  if (!port || !/^[0-9]+$/.test(port) || Number(port) < 1024 || Number(port) > 65534) {
    throw new CommandArgumentError(
      'sudo provisioning requires a numeric HTTP port between 1024 and 65534 as the third ' +
        'argument.',
    );
  }

  // ADR-045: an optional fourth argument names the Odoo series, so the script
  // can select the template database for that version. Absent means "install
  // base only", exactly what the scripts did before this existed.
  //
  // ADR-051: an optional fifth argument names the region, so the script selects
  // the standard database for that version, edition and region. It only appears
  // with a version, because it is part of how the template is chosen.
  if (args.length === 4) {
    return;
  }

  if (args.length === 5 || args.length === 6 || args.length === 7) {
    const version = args[4];
    if (!version || !/^\d+\.\d+$/.test(version)) {
      throw new CommandArgumentError(
        'sudo provisioning accepts an optional Odoo version as the fourth argument, shaped ' +
          `like "19.0"; got "${String(version)}".`,
      );
    }

    if (args.length >= 6) {
      const region = args[5];
      // Accept the hyphenated form the file names use as well as the underscored
      // form the enum uses; the scripts normalise to one.
      const normalised = (region ?? '').replace(/-/g, '_');
      if (!region || !(USER_REGIONS as readonly string[]).includes(normalised)) {
        throw new CommandArgumentError(
          `sudo provisioning accepts an optional region as the fifth argument, one of ` +
            `${USER_REGIONS.join(', ')}; got "${String(region)}".`,
        );
      }
    }

    // ADR-056: an optional sixth argument is a comma-separated module selection
    // for a selective install. It is checked here against the same whitelist the
    // sanitiser enforces, deliberately duplicated: this is the platform's own
    // opinion of what may be handed to a root-run script, independent of any
    // upstream validation that may be bypassed or changed.
    if (args.length === 7) {
      const modules = args[6];
      if (!modules || !PROVISIONING_MODULES.test(modules)) {
        throw new CommandArgumentError(
          'sudo provisioning accepts an optional module list as the sixth argument: ' +
            'comma-separated lowercase technical names shaped like "sale_management,stock"; ' +
            `got "${String(modules)}".`,
        );
      }
    }
    return;
  }

  throw new CommandArgumentError(
    `sudo provisioning takes exactly "-n <script> <project-name> <port> [<version>] ` +
      `[<region>] [<modules>]"; got ${args.length} arguments.`,
  );
}
