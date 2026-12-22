import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { isLoopbackUrl } from '../enums';

/**
 * Environment contract for the API and the worker.
 *
 * The schema is the only place environment variables are read. Nothing else in
 * the codebase touches process.env, so a value cannot be consumed without first
 * being declared, documented in .env.example and validated here.
 *
 * Validation runs at boot. A misconfigured deployment fails to start rather than
 * failing at the first request that happens to need the missing value.
 */

const HEX_64 = /^[0-9a-fA-F]{64}$/;

const durationSchema = z
  .string()
  .regex(/^[0-9]+(ms|s|m|h|d)$/, 'must be a duration such as 15m, 24h or 30d');

const csvOrigins = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  )
  .pipe(z.array(z.string().url()).min(1, 'at least one CORS origin is required'));

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_HOST: z.string().min(1).default('0.0.0.0'),
  CORS_ORIGINS: csvOrigins.default('http://localhost:3000'),

  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (value) => value.startsWith('postgres://') || value.startsWith('postgresql://'),
      'DATABASE_URL must be a postgres:// or postgresql:// connection string',
    ),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_SSL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),


  REDIS_URL: z
    .string()
    .min(1, 'REDIS_URL is required')
    .refine(
      (value) => value.startsWith('redis://') || value.startsWith('rediss://'),
      'REDIS_URL must be a redis:// or rediss:// connection string',
    ),

  // ADR-015. No default: a deployable secret must be supplied deliberately.
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL: durationSchema.default('15m'),
  JWT_REFRESH_TTL: durationSchema.default('30d'),

  // ADR-014. 32 bytes, hex encoded. Wraps every per-project data key.
  SECRETS_ROOT_KEY: z
    .string()
    .regex(HEX_64, 'SECRETS_ROOT_KEY must be 64 hex characters (32 bytes)'),
  SECRETS_PROVIDER: z.enum(['envelope', 'vault']).default('envelope'),

  AI_PROVIDER: z.enum(['mock', 'openai-compatible', 'anthropic']).default('mock'),
  AI_MODEL: z.string().min(1).default('mock-agent-v1'),
  AI_BASE_URL: z.union([z.string().url(), z.literal('')]).optional(),
  AI_API_KEY: z.string().optional(),

  /**
   * Model call bounds (ADR-020).
   *
   * These are what stop a task running until something else stops it. A loop that
   * exhausts any of them fails with the reason stated rather than continuing.
   */
  /**
   * Implementation-loop budgets.
   *
   * A flash-class model exploring an unfamiliar repository before it writes
   * anything reaches 12 steps and 30 tool calls routinely — observed on a
   * 13-module Odoo project where the model spent every step reading and then
   * had no budget left to make a single edit, failing the task as "the step
   * budget of 12 was exhausted". The budgets exist to stop a loop that is not
   * making progress, not to cap an ordinary task: a normal change uses 4-10
   * steps, so the ceiling is set well above that. The tool-call budget is
   * raised alongside it — tightening one while leaving the other merely moves
   * which message the failure carries.
   */
  AI_MAX_STEPS: z.coerce.number().int().min(1).max(200).default(30),
  AI_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(500).default(60),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(64000).default(8000),
  /**
   * Per-operation output token ceilings (ADR-057 addendum).
   *
   * Planning produces a structured JSON object — 4096 tokens is enough for
   * plans with 20+ steps. Structured checks (connectivity, classification)
   * need far less. Chat answers can be longer but still bounded.
   * Defaults are conservative; operators can raise them via env.
   */
  AI_MAX_TOKENS_PLANNING: z.coerce.number().int().min(256).max(32000).default(4096),
  AI_MAX_TOKENS_STRUCTURED: z.coerce.number().int().min(64).max(8000).default(2048),
  AI_MAX_TOKENS_CHAT: z.coerce.number().int().min(256).max(64000).default(8000),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(5000).max(1800000).default(120000),
  /** 0 for the most deterministic output, which is what a code change wants. */
  AI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),

  /**
   * Whether the model endpoint enforces a JSON schema itself.
   *
   * True (the default) sends `response_format: json_schema`, which Claude and
   * OpenAI support and enforce server-side. False sends `json_object` mode
   * instead, which DeepSeek supports — DeepSeek rejects `json_schema`. The plan
   * is a structured value either way; with false the schema is enforced by the
   * SDK's own validation rather than by the endpoint, which is why the default
   * stays true.
   */
  AI_STRUCTURED_OUTPUTS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  /**
   * How many times one provider is asked again when it answers with JSON that
   * does not match the plan's schema before the failover chain moves on.
   *
   * Counts the first attempt, so 1 disables retrying. Cheap self-hosted and
   * round-robin endpoints answer an occasionally empty or malformed object even
   * at temperature 0; one extra attempt usually fixes it, and two cover the
   * case where the same gateway backend is hit again.
   */
  AI_STRUCTURED_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),

  AGENT_STEP_DELAY_MS: z.coerce.number().int().min(0).max(60000).default(900),
  AGENT_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),

  // Workspaces (ADR-019). Every task clones into its own directory below this
  // root, and the root is the boundary every filesystem operation is checked
  // against.
  WORKSPACE_ROOT: z.string().min(1).default('.runtime/workspaces'),
  WORKSPACE_MAX_BYTES: z.coerce.number().int().min(1048576).default(536870912),
  WORKSPACE_MAX_FILES: z.coerce.number().int().min(100).default(50000),
  // Workspaces are destroyed with their task. Retaining them is a debugging aid
  // and is refused in production, because a retained clone is customer source
  // code left on platform disk.
  WORKSPACE_RETAIN_ON_FAILURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * Where a connected project's long-lived clone lives (`PROJECT_CHECKOUT_ROOT`).
   *
   * Empty - the default - means nothing outlives its task: every task still
   * clones into its own throwaway workspace, which is the behaviour this
   * deployment has always had.
   *
   * Set it, and a connected project gets one clone, holding every branch, under
   * it that survives between tasks and can be synced on demand. What that buys is
   * the ability to read a repository's history instead of only its tip, a
   * project page that can answer "how far behind is this?" without waiting for a
   * task to run, and tasks that take a worktree from that clone instead of
   * downloading the repository again. What it costs is customer source code resting on platform disk for as
   * long as the project exists - the same retention WORKSPACE_RETAIN_ON_FAILURE
   * refuses by default, accepted deliberately here because a clone that dies with
   * its task cannot be read at all.
   */
  PROJECT_CHECKOUT_ROOT: z.string().default(''),

  /**
   * Whether a task takes a worktree from the project's clone (ADR-063).
   *
   * Only meaningful with PROJECT_CHECKOUT_ROOT set. On by default: that is the
   * point of keeping the clone - one download per project, and the branch a
   * task works on chosen from the ones already there, as on a developer's
   * laptop. `false` is the rollback: every task clones for itself again, exactly
   * as before ADR-063, while the project clone stays for reading and syncing.
   */
  PROJECT_CHECKOUT_REUSE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  /**
   * On-premise execution (ADR-028).
   *
   * ON_PREMISE_ROOT is the base directory under which on-premise projects live,
   * e.g. /home/masbintang/linkederp. Empty means on-premise execution is disabled:
   * a task on an on_premise project is refused with a message an operator can act
   * on rather than failing obscurely inside the workspace layer.
   *
   * ON_PREMISE_READ_ONLY_PATHS names the shared Odoo directories (base,
   * enterprise) the agent may READ for dependency analysis and testing but must
   * never modify. Comma-separated absolute paths; each becomes a read-only root
   * whose prefix is its directory name.
   */
  ON_PREMISE_ROOT: z.string().default(''),
  /**
   * Additional on-premise roots beyond ON_PREMISE_ROOT, comma-separated
   * absolute paths. A project directory under any of these is accepted the
   * same as one under ON_PREMISE_ROOT itself — for a second Odoo major
   * version's runtime (e.g. /opt/odoo20) living next to the original
   * ON_PREMISE_ROOT (/opt/odoo/projects) rather than inside it.
   */
  ON_PREMISE_EXTRA_ROOTS: z.string().default(''),
  ON_PREMISE_READ_ONLY_PATHS: z.string().default(''),

  /**
   * Provisioning a real, running Odoo instance for a "Create with AI" project
   * (ADR-039).
   *
   * Off by default, and — like GIT_PUSH_ENABLED and VALIDATION_ENABLED —
   * enforced at the process chokepoint (ProvisioningRunner) rather than only by
   * a permission or an approval: a guarantee that rests on how one tool is
   * implemented ends the moment someone implements it. With this false, no
   * project ever leaves the scaffold-only path, whatever else is configured.
   *
   * Enabling it lets the platform run `sudo <PROJECT_PROVISION_SCRIPT>` /
   * `sudo <PROJECT_PROVISION_SCRIPT_ENTERPRISE>` as root on this host: real
   * PostgreSQL databases, systemd services and Nginx vhosts. That is the
   * operator's decision, not something a project or an organisation can grant
   * itself.
   */
  PROJECT_PROVISIONING_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /** Absolute path to the Community project-creation script (ADR-039). */
  PROJECT_PROVISION_SCRIPT: z.string().default('/opt/odoo/scripts/create_project'),
  /** Absolute path to the Enterprise project-creation script (ADR-039). */
  PROJECT_PROVISION_SCRIPT_ENTERPRISE: z
    .string()
    .default('/opt/odoo/scripts/create_project_enterprise'),
  /**
   * Absolute path to the addons/ ownership fix-up script (ADR-039).
   *
   * create_project / create_project_enterprise chown the whole project
   * directory to odoo:odoo, mode 750, which leaves addons/ unwritable by this
   * platform's own user. This script narrows a chown/chmod to addons/ alone so
   * the agent can git init and commit into it.
   */
  PROJECT_PROVISION_GRANT_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/grant-addons-write.sh'),

  /**
   * The port range a new project's Odoo instance is allocated from.
   *
   * Each project takes two consecutive ports (HTTP, then gevent/websocket), so
   * the allocator only ever hands out an even PROJECT_PORT_RANGE_START plus a
   * multiple of two, matching what create_project itself derives
   * (gevent = http + 1).
   */
  PROJECT_PORT_RANGE_START: z.coerce.number().int().min(1024).max(65000).default(7000),
  PROJECT_PORT_RANGE_END: z.coerce.number().int().min(1024).max(65534).default(7999),

  /** The domain a provisioned project is reachable at: <project>.<this>. */
  PROJECT_BASE_DOMAIN: z.string().default(''),

  /**
   * Issuing a real HTTPS certificate for a provisioned project's Nginx site
   * (ADR-040), immediately after create_project/create_project_enterprise
   * succeeds.
   *
   * Off by default and enforced at the process chokepoint the same way as
   * PROJECT_PROVISIONING_ENABLED itself: with this false, the platform never
   * runs certbot, and a provisioned project stays reachable over plain HTTP
   * only. Requires PROJECT_PROVISIONING_ENABLED=true and a non-empty
   * PROJECT_BASE_DOMAIN and PROJECT_HTTPS_EMAIL — refused at boot otherwise
   * (an HTTPS certificate needs a real domain to issue for and a real email
   * for Let's Encrypt's expiry notifications).
   */
  PROJECT_HTTPS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /** Absolute path to the HTTPS-issuance script (ADR-040). */
  PROJECT_HTTPS_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/setup-project-https.sh'),

  /**
   * Absolute path to the project-pull script (ADR-049).
   *
   * Defaulted rather than required, and empty disables the feature: a deployment
   * that has not installed the script's sudoers entry would otherwise offer a
   * Deploy button whose every press is refused by the second gate.
   */
  PROJECT_PULL_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/pull-project.sh'),

  /**
   * Absolute path to the per-client backup script (ADR-054).
   *
   * Same shape as PROJECT_PULL_SCRIPT and for the same reason: defaulted, and
   * empty disables the feature on a deployment that has not installed the
   * script's sudoers entry. With it enabled, a push onto a staging (or
   * main-named) branch takes a backup first, and a push whose backup fails does
   * not proceed.
   */
  PROJECT_BACKUP_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/backup-project.sh'),

  /**
   * Absolute path to the installed-modules read script (ADR-056).
   *
   * Same shape as PROJECT_PULL_SCRIPT and PROJECT_BACKUP_SCRIPT: defaulted,
   * and empty disables the feature on a deployment that has not installed the
   * script's sudoers entry. It runs one fixed, whitelisted read — `SELECT
   * name, state FROM ir_module_module` against exactly the one project it is
   * asked about — nothing this platform grants gets it a general database
   * connection.
   */
  PROJECT_MODULES_LIST_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/list-installed-modules.sh'),

  /**
   * Absolute path to the database-setup applier (ADR-073).
   *
   * Applies a reviewed fit-gap configuration plan to a provisioned project's
   * database, as a step after module install. Same posture as
   * PROJECT_MODULES_LIST_SCRIPT: defaulted, and empty disables the feature on
   * a deployment that has not installed the script's sudoers entry — a
   * project then creates and provisions exactly as before ADR-073, with no
   * setup step offered.
   */
  PROJECT_DB_SETUP_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/apply-db-setup.sh'),

  /**
   * Absolute path to the on-premise record read/write script (ADR-075).
   *
   * Same posture as PROJECT_DB_SETUP_SCRIPT: defaulted, and empty disables
   * the on-premise record tools (odoo_search_records, odoo_aggregate_records,
   * odoo_create_records, odoo_update_records) on a deployment that has not
   * installed the script's sudoers entry — a project then behaves exactly as
   * before ADR-075, with on_premise's tool surface limited to
   * detect_odoo_version and list_modules.
   */
  PROJECT_RECORDS_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/project-records.sh'),

  /**
   * Absolute path to the project-restart script (ADR-057).
   *
   * Same posture as PROJECT_PULL_SCRIPT and PROJECT_BACKUP_SCRIPT: defaulted,
   * and empty disables the feature on a deployment that has not installed the
   * script's sudoers entry. This is the one script that may stop and start a
   * project's systemd unit and run an Odoo module upgrade against its
   * database, so an empty value is what keeps the action off entirely rather
   * than offered and then refused.
   */
  PROJECT_RESTART_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/restart-project.sh'),
  /**
   * Script that starts a named instance's systemd unit.
   * Empty disables the start/stop feature for branch instances.
   */
  PROJECT_INSTANCE_START_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/start-instance.sh'),
  /**
   * Script that stops a named instance's systemd unit.
   */
  PROJECT_INSTANCE_STOP_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/stop-instance.sh'),
  /**
   * Loads an uploaded Odoo backup zip as an extra "<instance>_<label>"
   * database of a branch instance. Empty disables "Restore database".
   */
  PROJECT_DB_RESTORE_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/restore-database.sh'),
  /**
   * Where uploaded backup zips are written before restore-database.sh reads
   * them. Must match UPLOAD_DIR in that script.
   */
  PROJECT_DB_UPLOAD_DIR: z.string().default('/opt/cartenz/.runtime/db-uploads'),
  /** Largest backup zip "Restore database" accepts, in MiB. */
  PROJECT_DB_UPLOAD_MAX_MB: z.coerce.number().int().min(1).max(20480).default(2048),

  /**
   * Absolute path to the restored-copy script (ADR-067).
   *
   * Connects an existing odoo.sh project by building a NEW Odoo instance on
   * this host from a backup zip the operator downloaded from odoo.sh. Empty
   * disables the action end to end, the same posture as PROJECT_RESTART_SCRIPT:
   * the served script is what the sudoers entry grants, and a deployment that
   * has not installed either must not offer a button whose every press is
   * refused.
   */
  PROJECT_RESTORE_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/restore-existing-instance.sh'),

  /**
   * Absolute path to the project-teardown script (ADR-068).
   *
   * Same posture as PROJECT_RESTART_SCRIPT: this one stops a project's
   * systemd unit, drops its database, and deletes its project directory,
   * Nginx site and certificate — the widest-reaching of the provisioning
   * scripts after restore, so an empty value is what keeps a permanent
   * project delete from touching anything on the host rather than offered
   * and then refused. Without this configured, deleting a project only
   * removes the platform's own database row; the on-premise instance
   * (unit, database, directory) survives untouched.
   */
  PROJECT_TEARDOWN_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/teardown-project.sh'),

  /**
   * Absolute path to the project log reader (ADR-096 §7).
   *
   * Prints the tail of a provisioned project's own logs/odoo.log, which is
   * odoo-owned and unreadable to the platform user. Read-only. Same posture as
   * the other provisioning scripts: defaulted, and empty disables the log
   * viewer on a deployment that has not installed the script's sudoers entry.
   */
  PROJECT_LOGS_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/project-logs.sh'),

  /**
   * The memory, in MiB, the provisioned Odoo instances on this host may be
   * capped at in total (ADR-096 §4). Provisioning refuses a new instance when
   * the sum of every running odoo-* unit's MemoryMax plus the new instance's
   * profile would exceed it. 0 disables the check.
   *
   * The default suits the 3.8 GiB Cartenz host: total RAM less about 1 GiB for
   * the platform's own units and headroom for the page cache.
   */
  ESTATE_MEMORY_BUDGET_MB: z.coerce.number().int().min(0).max(1048576).default(2560),

  /**
   * MemoryMax, in MiB, assumed for a provisioned instance whose unit has no
   * cap yet (created before ADR-096). Counting it as 0 would let the budget
   * admit instances the host cannot carry.
   */
  ESTATE_UNCAPPED_INSTANCE_MB: z.coerce.number().int().min(0).max(1048576).default(900),

  /** MemoryMax, in MiB, of the profile a new dedicated instance gets (ADR-096 §4). */
  ESTATE_DEDICATED_PROFILE_MB: z.coerce.number().int().min(64).max(1048576).default(900),

  /**
   * Where an operator places the odoo.sh backup zips a restore reads (ADR-067).
   *
   * Read only to *list* what is available; the script resolves its own copy of
   * this path and never takes a path from the platform. The class of bug this
   * closes is the one where a caller-supplied path is the thing that decides
   * which file a root-run loader opens.
   */
  PROJECT_RESTORE_STAGING_DIR: z.string().default('/opt/cartenz/restore-staging'),

  /**
   * The email certbot registers a Let's Encrypt account under. Never a
   * secret — passed as a plain argument to certbot, and used only for expiry
   * notifications — but required (not defaulted) once PROJECT_HTTPS_ENABLED is
   * true, since an operator's own address must be the one that finds out a
   * certificate is about to lapse.
   */
  PROJECT_HTTPS_EMAIL: z.string().default(''),

  /**
   * The PROJECTS_DIR the operator's scripts create project directories under.
   *
   * Hardcoded inside create_project / create_project_enterprise as
   * `${BASE_DIR}/projects` — the scripts take no argument for it, so this
   * value exists only so the platform can find the addons/ directory those
   * scripts just created, to git-init it. Must match the scripts' own
   * BASE_DIR/projects exactly, or provisioning will succeed while the platform
   * fails to locate the resulting directory.
   */
  PROJECT_PROVISION_PROJECTS_DIR: z.string().default('/opt/odoo/projects'),

  /**
   * The PROJECTS_DIR for Odoo 20.0+ projects specifically.
   *
   * create_project/create_project_enterprise pick BASE_DIR by version
   * (/opt/odoo20 for 20.0+, /opt/odoo otherwise — a separate source tree,
   * venv and PostgreSQL cluster per ADR: 20.0-separate-runtime). This value
   * must match that script's own 20.0 BASE_DIR/projects exactly, or
   * provisioning succeeds while the platform looks for addons/ in the wrong
   * directory and reports a false failure.
   */
  PROJECT_PROVISION_PROJECTS_DIR_20: z.string().default('/opt/odoo20/projects'),

  /**
   * The ephemeral Odoo preview (ADR-052).
   *
   * A preview instance is built for a task's retained draft, so a reviewer sees
   * the real Odoo UI before approving. It runs behind the same provisioning
   * switch and sudo grant as the other root-run scripts; a deployment with no
   * script installed leaves the feature off rather than offering an action whose
   * every press is refused (the same posture as the pull script above).
   */
  PROJECT_PREVIEW_SCRIPT: z
    .string()
    .default('/opt/cartenz/infrastructure/provisioning/preview-project.sh'),

  /**
   * Where the platform writes a preview's job file and patch for the root-run
   * script to read. The script reads a fixed directory rather than a path from
   * its argument vector, so no caller can point it at an arbitrary file.
   */
  PROJECT_PREVIEW_STAGING_DIR: z.string().default('/opt/cartenz/preview-staging'),

  /** How long a preview instance lives before it is torn down. */
  PROJECT_PREVIEW_TTL_MS: z.coerce.number().int().min(60_000).default(1_800_000),

  /** The port range a preview instance's Odoo is allocated from. */
  PROJECT_PREVIEW_PORT_RANGE_START: z.coerce.number().int().min(1024).max(65000).default(8100),
  PROJECT_PREVIEW_PORT_RANGE_END: z.coerce.number().int().min(1024).max(65534).default(8199),

  /** The domain a preview is served under: preview-<ref>.<this>. */
  PROJECT_PREVIEW_BASE_DOMAIN: z.string().default(''),

  /**
   * The Odoo source the agent reads as a reference on every Odoo project
   * (ADR-031), not only on-premise ones.
   *
   * Comma-separated absolute paths, typically the Odoo base checkout and the
   * enterprise addons. Each becomes a read-only root whose prefix is its
   * directory name, so the model refers to `odoo/addons/sale/...` rather than a
   * host path, and the write tools refuse any path that lands inside one.
   *
   * Left empty, the paths are derived from what a deployment configured for
   * validation already has: ON_PREMISE_READ_ONLY_PATHS, ODOO_SHARED_ADDON_PATHS
   * and the runtime paths in ODOO_RUNTIMES. Set it explicitly to have the
   * reference without enabling validation.
   */
  ODOO_SOURCE_PATHS: z.string().default(''),

  // Git. Shallow by default: a task needs a branch and a diff, not history.
  /**
   * How much history a clone takes.
   *
   * 0 means the whole history, which is what a deployment that wants the agent to
   * be able to reason about why code looks the way it does should use: a shallow
   * clone carries one commit and no past. A positive value is the number of
   * commits to fetch - the depth a task needs, and nothing more.
   *
   * The default stays 1 because it is the cheapest, and a deployment that only
   * ever changes files at the tip never notices the difference.
   */
  GIT_CLONE_DEPTH: z.coerce.number().int().min(0).max(1000).default(1),
  GIT_AUTHOR_NAME: z.string().min(1).default('LinkedERP AI Agent'),
  GIT_AUTHOR_EMAIL: z.string().email().default('ai-agent@linkederp.com'),
  /**
   * Permits file:// remotes. Off by default and refused in production: a
   * file:// remote lets a caller read any repository on the platform host. It
   * exists so the test suite can clone without network access.
   */
  GIT_ALLOW_LOCAL_REMOTES: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * The master switch for pushing to a customer repository (ADR-021).
   *
   * Off by default, and enforced by CommandRunner refusing the subcommand before
   * the process is built. It is not a permission or an approval: with this false,
   * no code path in the platform can push, whatever else is configured.
   */
  GIT_PUSH_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * The master switch for the in-portal Odoo Online browser (ADR-087, Option B).
   *
   * Off by default: each open session is one headless Chromium on this host
   * (200-500 MB), so an operator turns it on knowing the host has the room.
   */
  BROWSER_SESSIONS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * SSH host key policy (ADR-021).
   *
   * "yes" is correct and requires a recorded host key on the connection.
   * "accept-new" trusts the first connection and records what it learned, which is
   * a real compromise and is logged as one. "no" is not offered: it accepts any
   * host key and makes the connection trivially man-in-the-middleable.
   */
  GIT_SSH_HOST_KEY_POLICY: z.enum(['yes', 'accept-new']).default('accept-new'),

  /**
   * Pushing without a per-task approval, for work that is not production.
   *
   * Off by default. With `GIT_PUSH_ENABLED=false` this does nothing at all: the
   * process layer refuses the subcommand before an approval could matter. With both
   * on, a task whose target environment is `development` or `staging` pushes as soon
   * as it commits instead of parking in `waiting_approval` until a person clicks
   * (ADR-041). `production` is unaffected because a task cannot target production in
   * the first place (ADR-021 s2) - it is refused at task creation.
   */
  GIT_AUTO_PUSH_ON_TASK: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * GitHub, for a project this platform creates (ADR-041).
   *
   * A created project's code lives only on this host. `GIT_PUSH_ENABLED` alone
   * therefore changes nothing for it: there is no remote to push to, and no
   * repository on the other end. When these are set, creating a project also
   * creates its GitHub repository, points the project's repository at it, and
   * pushes the initial commit and every environment branch.
   *
   * `GITHUB_OWNER` is the user or organisation that owns the created repositories -
   * not necessarily the account the token belongs to, which is why the two are
   * separate settings.
   *
   * The token is a fine-grained PAT needing **Administration: read and write** (to
   * create a repository under the owner) and **Contents: read and write** (to push).
   * It is a deployment credential: never logged, never returned in a response, and
   * sealed through the secrets store per project before any push uses it.
   */
  GITHUB_TOKEN: z.string().default(''),
  GITHUB_OWNER: z.string().default(''),
  GITHUB_REPOSITORY_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /**
   * Private by default. A project scaffold is a customer's code and starts
   * unpublished; a deployment that wants public repositories says so explicitly.
   */
  GITHUB_REPOSITORY_VISIBILITY: z.enum(['private', 'public']).default('private'),
  /**
   * Validation: running the repository's own Odoo modules (ADR-027).
   *
   * Off by default, and enforced at the process chokepoint rather than by the
   * tool, for the same reason as GIT_PUSH_ENABLED: a guarantee that rests on a
   * tool being unimplemented ends the moment someone implements it.
   *
   * Enabling it lets the platform start an Odoo process on this host. That is a
   * deliberate widening of what the platform may execute, and it is the operator's
   * decision, not a permission a project can grant itself.
   */
  VALIDATION_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  /**
   * Which Odoo core serves which series: `19.0=/opt/odoo19,17.0=/opt/odoo17`.
   *
   * A consultancy host carries several. A project whose series is not configured
   * is skipped rather than run against a different one.
   */
  ODOO_RUNTIMES: z.string().default(''),

  /** Addon directories shared across series: enterprise, OCA, and so on. */
  ODOO_SHARED_ADDON_PATHS: z.string().default(''),

  /**
   * The Postgres role validation runs as. NOT the customer's Odoo role.
   *
   * On the host this was written for, the `odoo` role is a superuser owning every
   * customer database. A test run authenticating as it would have superuser on the
   * cluster, and an Odoo test run writes.
   */
  VALIDATION_DB_USER: z.string().default(''),
  VALIDATION_DB_PASSWORD: z.string().default(''),

  /**
   * Where validation reaches Postgres.
   *
   * Separate from DATABASE_URL rather than parsed out of it, because they are not
   * the same connection: the platform's own database may be elsewhere, and the
   * one that matters here is the cluster Odoo uses.
   */
  VALIDATION_DB_HOST: z.string().default('127.0.0.1'),
  VALIDATION_DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),

  /** A run that has not finished by here is killed. Installing modules is slow. */
  VALIDATION_TIMEOUT_MS: z.coerce.number().int().min(60_000).default(900_000),

  /**
   * The interpreter a validation run uses to start Odoo (ADR-034).
   *
   * Odoo needs a Python with its dependencies installed, which on a normal
   * deployment is a virtualenv rather than the system interpreter — for example
   * /home/user/venv/bin/python. Defaults to `python3`, which is what the runner
   * used before this was configurable.
   */
  ODOO_PYTHON: z.string().min(1).default('python3'),

  // Child process limits, enforced by CommandRunner.
  PROCESS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).default(60000),
  PROCESS_MAX_TIMEOUT_MS: z.coerce.number().int().min(1000).max(1800000).default(300000),
  PROCESS_MAX_OUTPUT_BYTES: z.coerce.number().int().min(65536).default(8388608),

  // Bounds on the read and search tools, so one tool call cannot return a
  // repository's worth of text to a model or a browser.
  CODE_SEARCH_MAX_RESULTS: z.coerce.number().int().min(1).max(1000).default(60),
  CODE_SEARCH_MAX_FILE_BYTES: z.coerce.number().int().min(1024).default(1048576),
  READ_FILE_MAX_BYTES: z.coerce.number().int().min(1024).default(262144),

  /**
   * Web push (ADR-065). Generate once with `npx web-push generate-vapid-keys`
   * and never rotate casually: every browser subscription is bound to the
   * public key, so a new pair makes every existing subscription dead. Leave
   * both empty to keep the feature off.
   */
  VAPID_PUBLIC_KEY: z.string().default(''),
  VAPID_PRIVATE_KEY: z.string().default(''),
  /** `mailto:` or `https:` contact the push services may use to reach the operator. */
  VAPID_SUBJECT: z.string().default(''),
  /**
   * The portal's public origin, used to build the absolute link a
   * notification opens. Falls back to the first CORS origin when empty.
   */
  PORTAL_PUBLIC_URL: z.string().default(''),
  /**
   * Outgoing mail for invitations and password resets (ADR-072), as one URL:
   * `smtps://user:pass@smtp.example.com:465` or `smtp://…:587` (STARTTLS).
   * Empty keeps mail off: links are still issued, and an admin copies them
   * from the Users page instead.
   */
  SMTP_URL: z.string().default(''),
  /** The From header, e.g. `Cartenz <no-reply@linkederp.com>`. */
  MAIL_FROM: z.string().default(''),
});

export type Environment = z.infer<typeof environmentSchema>;

/**
 * Typed configuration exposed to the application. Grouped by concern so that a
 * consumer injects the section it needs rather than reaching for a flat bag of
 * strings.
 */
export interface AppConfig {
  readonly env: Environment['NODE_ENV'];
  readonly isProduction: boolean;
  readonly api: {
    readonly port: number;
    readonly host: string;
    readonly corsOrigins: readonly string[];
  };
  readonly database: {
    readonly url: string;
    readonly poolMax: number;
    readonly ssl: boolean;
  };
  readonly redis: {
    readonly url: string;
  };
  readonly auth: {
    readonly jwtSecret: string;
    readonly accessTtl: string;
    readonly refreshTtl: string;
  };
  readonly secrets: {
    readonly rootKey: Buffer;
    readonly provider: Environment['SECRETS_PROVIDER'];
  };
  readonly ai: {
    readonly provider: Environment['AI_PROVIDER'];
    readonly model: string;
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly structuredOutputs: boolean;
    readonly structuredMaxAttempts: number;
    readonly maxSteps: number;
    readonly maxToolCalls: number;
    readonly maxOutputTokens: number;
    readonly maxTokensPlanning: number;
    readonly maxTokensStructured: number;
    readonly maxTokensChat: number;
    readonly requestTimeoutMs: number;
    readonly temperature: number;
  };
  readonly agent: {
    readonly stepDelayMs: number;
    readonly workerConcurrency: number;
  };
  readonly workspace: {
    readonly root: string;
    readonly maxBytes: number;
    readonly maxFiles: number;
    readonly retainOnFailure: boolean;
  };
  readonly onPremise: {
    /** Base directory for on-premise projects, or null when disabled. */
    readonly root: string | null;
    /**
     * Every accepted on-premise root: `root` plus ON_PREMISE_EXTRA_ROOTS.
     *
     * A single ON_PREMISE_ROOT stopped being enough once a second Odoo major
     * version runtime landed at its own base path (e.g. /opt/odoo20 next to
     * /opt/odoo) — a project under that second root is otherwise rejected as
     * "outside the configured on-premise root" even though it is a project
     * this platform provisioned. Validation checks membership in this list,
     * not equality with `root` alone; `root` itself stays the single value
     * used wherever only one path makes sense (admin folder listing, the
     * default projects root).
     */
    readonly roots: readonly string[];
    /** Shared Odoo directories the agent may read but never write. */
    readonly readOnlyPaths: readonly string[];
  };
  /**
   * One clone per project, kept between tasks (`PROJECT_CHECKOUT_ROOT`).
   *
   * `root` null means disabled, which is the default: no clone outlives its task.
   */
  readonly checkouts: {
    readonly root: string | null;
    /** Hand a task the project's checkout rather than cloning its own. */
    readonly reuse: boolean;
  };
  /**
   * Provisioning a real Odoo instance for a "Create with AI" project (ADR-039).
   */
  readonly provisioning: {
    readonly enabled: boolean;
    readonly communityScript: string;
    readonly enterpriseScript: string;
    readonly grantScript: string;
    /**
     * The project-pull script (ADR-049), or null when the deployment has not
     * configured one. Null disables the deploy/pull feature end to end: the
     * guard refuses the invocation and the portal does not offer it.
     */
    readonly pullScript: string | null;
    /**
     * The per-client backup script (ADR-054), or null when the deployment has
     * not configured one. Null disables the pre-push backup: the guard refuses
     * the invocation and a push proceeds without a restore point.
     */
    readonly backupScript: string | null;
    /**
     * The installed-modules read script (ADR-056), or null when the deployment
     * has not configured one. Null disables the panel rather than offering one
     * whose every read is refused by the guard.
     */
    readonly modulesListScript: string | null;
    /**
     * The database-setup applier (ADR-073), or null when the deployment has
     * not configured one. Null disables the setup step end to end: the guard
     * refuses the invocation and the portal does not offer the setup review
     * screen.
     */
    readonly dbSetupScript: string | null;
    /**
     * The on-premise record read/write script (ADR-075), or null when the
     * deployment has not configured one. Null disables
     * odoo_search_records/odoo_aggregate_records/odoo_create_records/
     * odoo_update_records for `on_premise` tasks end to end: the guard
     * refuses the invocation, and those tools stay `odoo_online`-only.
     */
    readonly recordsScript: string | null;
    /**
     * The project-restart script (ADR-057), or null when the deployment has
     * not configured one. Null disables the restart action end to end: the
     * guard refuses the invocation and the portal does not offer it.
     */
    readonly restartScript: string | null;
    readonly instanceStartScript: string | null;
    readonly instanceStopScript: string | null;
    /** restore-database.sh, or null when "Restore database" is disabled. */
    readonly dbRestoreScript: string | null;
    readonly dbUploadDir: string;
    readonly dbUploadMaxBytes: number;
    /**
     * The restored-copy script (ADR-067), or null when the deployment has not
     * configured one. Null disables connecting an existing project by restore:
     * the guard refuses the invocation and the portal does not offer it.
     */
    readonly restoreScript: string | null;
    /**
     * The project-teardown script (ADR-068), or null when the deployment has
     * not configured one. Null disables the on-premise side of deleting a
     * project: the guard refuses the invocation, and a project delete only
     * removes the platform's own database row.
     */
    readonly teardownScript: string | null;
    /**
     * The project log reader (ADR-096 §7), or null when the deployment has not
     * configured one. Null disables the log viewer: the guard refuses the
     * invocation and the portal says why.
     */
    readonly logsScript: string | null;
    /** Where the operator places odoo.sh backup zips (ADR-067). Read-only. */
    readonly restoreStagingDir: string;
    readonly portRangeStart: number;
    readonly portRangeEnd: number;
    readonly baseDomain: string | null;
    readonly projectsDir: string;
    readonly projectsDir20: string;
  };
  /**
   * The ephemeral Odoo preview (ADR-052). `enabled` is true only when both
   * provisioning is on (the preview shares its sudo grant) and a script is
   * configured.
   */
  readonly preview: {
    readonly enabled: boolean;
    readonly script: string | null;
    readonly stagingDir: string;
    readonly ttlMs: number;
    readonly portRangeStart: number;
    readonly portRangeEnd: number;
    readonly baseDomain: string | null;
  };
  /** HTTPS issuance for a provisioned instance (ADR-040). */
  readonly https: {
    readonly enabled: boolean;
    readonly script: string;
    readonly email: string | null;
  };
  /**
   * The Odoo source the agent reads as a reference on every Odoo project
   * (ADR-031). Empty when no Odoo source is configured, in which case every read
   * resolves inside the workspace.
   */
  readonly odooSource: {
    readonly paths: readonly string[];
  };
  readonly git: {
    readonly cloneDepth: number;
    readonly authorName: string;
    readonly authorEmail: string;
    readonly allowLocalRemotes: boolean;
    readonly pushEnabled: boolean;
    /** Push a non-production task without a per-task approval (ADR-041). */
    readonly autoPushOnTask: boolean;
    readonly sshHostKeyPolicy: Environment['GIT_SSH_HOST_KEY_POLICY'];
  };
  /** The in-portal Odoo Online browser (ADR-087). */
  readonly browser: {
    readonly enabled: boolean;
  };
  /** Creating and pushing to a GitHub repository for a created project (ADR-041). */
  readonly github: {
    readonly token: string | null;
    readonly owner: string | null;
    readonly repositoryEnabled: boolean;
    readonly visibility: Environment['GITHUB_REPOSITORY_VISIBILITY'];
  };
  readonly validation: {
    readonly enabled: boolean;
    readonly runtimes: string;
    readonly sharedAddonPaths: readonly string[];
    readonly databaseUser: string;
    readonly databasePassword: string;
    readonly databaseHost: string;
    readonly databasePort: number;
    readonly timeoutMs: number;
    /** Interpreter used to start Odoo; a virtualenv on most deployments. */
    readonly python: string;
  };
  readonly process: {
    readonly timeoutMs: number;
    readonly maxTimeoutMs: number;
    readonly maxOutputBytes: number;
  };
  readonly limits: {
    readonly searchMaxResults: number;
    readonly searchMaxFileBytes: number;
    readonly readFileMaxBytes: number;
  };
  /**
   * Web push notifications (ADR-065).
   *
   * `publicKey` empty means the feature is off end to end: the portal is told
   * so, no subscription is accepted, and no push is attempted. The keys are
   * supplied by the operator rather than generated at boot, because a key that
   * changed on restart would silently invalidate every existing subscription.
   */
  readonly push: {
    readonly publicKey: string;
    readonly privateKey: string;
    readonly subject: string;
    readonly portalUrl: string | null;
  };
  readonly mail: {
    /** Null when mail is off. */
    readonly smtpUrl: string | null;
    readonly from: string;
  };
  /** Host-level limits for the provisioned estate (ADR-096 §4, §6). */
  readonly estate: {
    /** Total MemoryMax, in MiB, the odoo-* units may add up to. 0 disables the check. */
    readonly memoryBudgetMb: number;
    /** MemoryMax, in MiB, assumed for an instance whose unit has no cap. */
    readonly uncappedInstanceMb: number;
    /** MemoryMax, in MiB, of the profile a new dedicated instance gets. */
    readonly dedicatedProfileMb: number;
  };
}

export class ConfigurationError extends Error {
  constructor(issues: readonly string[]) {
    super(
      'Invalid environment configuration. The process will not start.\n' +
        issues.map((issue) => `  - ${issue}`).join('\n') +
        '\nSee .env.example for the full contract.',
    );
    this.name = 'ConfigurationError';
  }
}

/** Splits a comma-separated setting into trimmed, non-empty entries. */
function splitPaths(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Removes duplicates while preserving first-seen order. */
function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Parses and validates the environment. Throws ConfigurationError listing every
 * problem at once, so a developer fixes one round of errors rather than
 * discovering them one restart at a time.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = environmentSchema.safeParse(source);

  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new ConfigurationError(issues);
  }

  const env = result.data;

  /**
   * A provider named without a key would fail at the first task rather than at
   * boot, which is the wrong place: the operator who set AI_PROVIDER is not the
   * person who submits the task.
   */
  if (env.AI_PROVIDER !== 'mock' && !env.AI_API_KEY) {
    throw new ConfigurationError([
      `AI_PROVIDER is "${env.AI_PROVIDER}" but AI_API_KEY is not set. Set a key, or set AI_PROVIDER=mock.`,
    ]);
  }

  /**
   * The same transport rule the portal applies (ADR-023).
   *
   * The portal refuses a plaintext endpoint that is not on this machine, because
   * the prompt carries repository source and the key travels with it. The
   * environment path did not, which meant the safer of the two ways to configure
   * a gateway was the one with the check — and the operator path, where a mistake
   * is quietest, was the one without.
   */
  if (
    env.AI_PROVIDER === 'openai-compatible' &&
    env.AI_BASE_URL &&
    env.AI_BASE_URL.startsWith('http://') &&
    !isLoopbackUrl(env.AI_BASE_URL)
  ) {
    throw new ConfigurationError([
      'AI_BASE_URL uses plain http for an endpoint that is not on this machine. The prompt ' +
        'carries repository source code and the API key travels with it. Use https, or a ' +
        'gateway on localhost.',
    ]);
  }

  if (env.AI_PROVIDER === 'openai-compatible' && !env.AI_BASE_URL) {
    throw new ConfigurationError([
      'AI_PROVIDER is "openai-compatible" but AI_BASE_URL is not set.',
    ]);
  }

  // On-premise paths are validated at boot so a typo fails here rather than at the
  // first task that targets the misconfigured directory.
  if (env.ON_PREMISE_ROOT && !isAbsolute(env.ON_PREMISE_ROOT)) {
    throw new ConfigurationError(['ON_PREMISE_ROOT must be an absolute path.']);
  }
  const onPremiseExtraRoots = splitPaths(env.ON_PREMISE_EXTRA_ROOTS);
  for (const path of onPremiseExtraRoots) {
    if (!isAbsolute(path)) {
      throw new ConfigurationError([
        `ON_PREMISE_EXTRA_ROOTS entry "${path}" must be an absolute path.`,
      ]);
    }
  }
  // Validated at boot rather than at the first sync: a relative or misspelled
  // checkout root would otherwise be discovered as an empty directory listing on
  // a project page that claims the code is current.
  if (env.PROJECT_CHECKOUT_ROOT.trim().length > 0 && !isAbsolute(env.PROJECT_CHECKOUT_ROOT)) {
    throw new ConfigurationError([
      'PROJECT_CHECKOUT_ROOT must be an absolute path when set.',
    ]);
  }
  const readOnlyPaths = splitPaths(env.ON_PREMISE_READ_ONLY_PATHS);
  for (const path of readOnlyPaths) {
    if (!isAbsolute(path)) {
      throw new ConfigurationError([
        `ON_PREMISE_READ_ONLY_PATHS entry "${path}" must be an absolute path.`,
      ]);
    }
  }

  /**
   * Provisioning (ADR-039). Validated at boot, not at the first project
   * creation, for the same reason every other path setting is: a typo here is
   * an operator's mistake, and it should fail loudly before anyone has
   * clicked "Create with AI".
   */
  if (!isAbsolute(env.PROJECT_PROVISION_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_PROVISION_SCRIPT must be an absolute path.']);
  }
  if (!isAbsolute(env.PROJECT_PROVISION_SCRIPT_ENTERPRISE)) {
    throw new ConfigurationError([
      'PROJECT_PROVISION_SCRIPT_ENTERPRISE must be an absolute path.',
    ]);
  }
  if (!isAbsolute(env.PROJECT_PROVISION_GRANT_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_PROVISION_GRANT_SCRIPT must be an absolute path.']);
  }
  // ADR-049. Empty is meaningful and allowed: it disables the pull feature on a
  // deployment that has not installed the script's sudoers entry, rather than
  // offering a Deploy button that is refused by the second gate every time.
  if (env.PROJECT_PULL_SCRIPT && !isAbsolute(env.PROJECT_PULL_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_PULL_SCRIPT must be an absolute path.']);
  }
  // ADR-054, the same shape as the pull: empty disables the feature rather than
  // offering a backup the second gate would refuse every time.
  if (env.PROJECT_LOGS_SCRIPT && !isAbsolute(env.PROJECT_LOGS_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_LOGS_SCRIPT must be an absolute path.']);
  }
  if (env.PROJECT_BACKUP_SCRIPT && !isAbsolute(env.PROJECT_BACKUP_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_BACKUP_SCRIPT must be an absolute path.']);
  }
  // ADR-057, the same shape as the pull and backup scripts: empty disables the
  // restart action rather than offering one the second gate would refuse
  // every time.
  if (env.PROJECT_RESTART_SCRIPT && !isAbsolute(env.PROJECT_RESTART_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_RESTART_SCRIPT must be an absolute path.']);
  }
  if (!isAbsolute(env.PROJECT_PROVISION_PROJECTS_DIR)) {
    throw new ConfigurationError(['PROJECT_PROVISION_PROJECTS_DIR must be an absolute path.']);
  }
  if (env.PROJECT_PORT_RANGE_END <= env.PROJECT_PORT_RANGE_START) {
    throw new ConfigurationError([
      'PROJECT_PORT_RANGE_END must be greater than PROJECT_PORT_RANGE_START.',
    ]);
  }

  // The ephemeral preview (ADR-052). Staging dir and ports must be sane; a
  // preview with no domain is allowed and simply reports a loopback URL, which
  // an operator can reach through an SSH tunnel.
  if (env.PROJECT_PREVIEW_SCRIPT && !isAbsolute(env.PROJECT_PREVIEW_SCRIPT)) {
    throw new ConfigurationError(['PROJECT_PREVIEW_SCRIPT must be an absolute path.']);
  }
  if (!isAbsolute(env.PROJECT_PREVIEW_STAGING_DIR)) {
    throw new ConfigurationError(['PROJECT_PREVIEW_STAGING_DIR must be an absolute path.']);
  }
  if (env.PROJECT_PREVIEW_PORT_RANGE_END <= env.PROJECT_PREVIEW_PORT_RANGE_START) {
    throw new ConfigurationError([
      'PROJECT_PREVIEW_PORT_RANGE_END must be greater than PROJECT_PREVIEW_PORT_RANGE_START.',
    ]);
  }

  /**
   * HTTPS issuance (ADR-040). Same boot-time validation posture as
   * provisioning above: an operator's misconfiguration should fail loudly
   * here, not at the first "Create with AI" submission.
   */
  if (env.PROJECT_HTTPS_ENABLED) {
    if (!env.PROJECT_PROVISIONING_ENABLED) {
      throw new ConfigurationError([
        'PROJECT_HTTPS_ENABLED is true but PROJECT_PROVISIONING_ENABLED is false. HTTPS is ' +
          'issued for an instance provisioning creates; there is nothing to issue a ' +
          'certificate for without it.',
      ]);
    }
    if (!isAbsolute(env.PROJECT_HTTPS_SCRIPT)) {
      throw new ConfigurationError(['PROJECT_HTTPS_SCRIPT must be an absolute path.']);
    }
    if (!env.PROJECT_BASE_DOMAIN) {
      throw new ConfigurationError([
        'PROJECT_HTTPS_ENABLED is true but PROJECT_BASE_DOMAIN is empty. A certificate is ' +
          'issued for <project>.<PROJECT_BASE_DOMAIN>; there is no domain to request one for.',
      ]);
    }
    if (!env.PROJECT_HTTPS_EMAIL) {
      throw new ConfigurationError([
        "PROJECT_HTTPS_ENABLED is true but PROJECT_HTTPS_EMAIL is empty. Let's Encrypt " +
          'requires a registration email for expiry notifications.',
      ]);
    }
  }

  /**
   * The Odoo source the agent reads as a reference (ADR-031).
   *
   * Explicit when ODOO_SOURCE_PATHS is set; otherwise derived from what a
   * deployment configured for validation already holds, so the reference costs
   * no new setting on an existing install. Deduplicated while preserving order,
   * because the read-only prefix is the directory's basename and a duplicate
   * would make `odoo/...` ambiguous.
   */
  const odooSourcePaths = ((): readonly string[] => {
    const explicit = splitPaths(env.ODOO_SOURCE_PATHS);
    if (explicit.length > 0) return dedupe(explicit);

    // `series=path` pairs; the path is what the reference needs.
    const runtimePaths = splitPaths(env.ODOO_RUNTIMES)
      .map((entry) => {
        const separator = entry.indexOf('=');
        return separator === -1 ? entry : entry.slice(separator + 1).trim();
      })
      .filter((entry) => entry.length > 0);

    return dedupe([
      ...readOnlyPaths,
      ...splitPaths(env.ODOO_SHARED_ADDON_PATHS),
      ...runtimePaths,
    ]);
  })();

  for (const path of odooSourcePaths) {
    if (!isAbsolute(path)) {
      throw new ConfigurationError([
        `Odoo source path "${path}" must be absolute (ODOO_SOURCE_PATHS, ODOO_RUNTIMES or ODOO_SHARED_ADDON_PATHS).`,
      ]);
    }
  }

  // Guard against a production deployment left on the development providers.
  if (env.NODE_ENV === 'production') {
    const unsafe: string[] = [];
    if (env.SECRETS_PROVIDER === 'envelope') {
      unsafe.push('SECRETS_PROVIDER=envelope is not permitted in production; see docs/adr/ADR-014');
    }
    if (env.AI_PROVIDER === 'mock') {
      unsafe.push('AI_PROVIDER=mock is not permitted in production');
    }
    if (env.GIT_ALLOW_LOCAL_REMOTES) {
      unsafe.push(
        'GIT_ALLOW_LOCAL_REMOTES=true is not permitted in production; see docs/adr/ADR-019',
      );
    }
    if (env.WORKSPACE_RETAIN_ON_FAILURE) {
      unsafe.push(
        'WORKSPACE_RETAIN_ON_FAILURE=true is not permitted in production: it leaves customer source code on platform disk',
      );
    }
    if (unsafe.length > 0) {
      throw new ConfigurationError(unsafe);
    }
  }

  const emptyToUndefined = (value: string | undefined): string | undefined =>
    value === undefined || value.length === 0 ? undefined : value;

  return {
    env: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    api: {
      port: env.API_PORT,
      host: env.API_HOST,
      corsOrigins: env.CORS_ORIGINS,
    },
    database: {
      url: env.DATABASE_URL,
      poolMax: env.DATABASE_POOL_MAX,
      ssl: env.DATABASE_SSL,
    },
    redis: {
      url: env.REDIS_URL,
    },
    auth: {
      jwtSecret: env.JWT_SECRET,
      accessTtl: env.JWT_ACCESS_TTL,
      refreshTtl: env.JWT_REFRESH_TTL,
    },
    secrets: {
      rootKey: Buffer.from(env.SECRETS_ROOT_KEY, 'hex'),
      provider: env.SECRETS_PROVIDER,
    },
    ai: {
      provider: env.AI_PROVIDER,
      model: env.AI_MODEL,
      baseUrl: emptyToUndefined(env.AI_BASE_URL),
      apiKey: emptyToUndefined(env.AI_API_KEY),
      structuredOutputs: env.AI_STRUCTURED_OUTPUTS,
      structuredMaxAttempts: env.AI_STRUCTURED_MAX_ATTEMPTS,
      maxSteps: env.AI_MAX_STEPS,
      maxToolCalls: env.AI_MAX_TOOL_CALLS,
      maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
      maxTokensPlanning: env.AI_MAX_TOKENS_PLANNING,
      maxTokensStructured: env.AI_MAX_TOKENS_STRUCTURED,
      maxTokensChat: env.AI_MAX_TOKENS_CHAT,
      requestTimeoutMs: env.AI_REQUEST_TIMEOUT_MS,
      temperature: env.AI_TEMPERATURE,
    },
    agent: {
      stepDelayMs: env.AGENT_STEP_DELAY_MS,
      workerConcurrency: env.AGENT_WORKER_CONCURRENCY,
    },
    workspace: {
      root: env.WORKSPACE_ROOT,
      maxBytes: env.WORKSPACE_MAX_BYTES,
      maxFiles: env.WORKSPACE_MAX_FILES,
      retainOnFailure: env.WORKSPACE_RETAIN_ON_FAILURE,
    },
    onPremise: {
      root: emptyToUndefined(env.ON_PREMISE_ROOT) ?? null,
      roots: [emptyToUndefined(env.ON_PREMISE_ROOT), ...onPremiseExtraRoots].filter(
        (path): path is string => typeof path === 'string' && path.length > 0,
      ),
      readOnlyPaths,
    },
    checkouts: {
      root: emptyToUndefined(env.PROJECT_CHECKOUT_ROOT) ?? null,
      reuse: env.PROJECT_CHECKOUT_REUSE,
    },
    provisioning: {
      enabled: env.PROJECT_PROVISIONING_ENABLED,
      communityScript: env.PROJECT_PROVISION_SCRIPT,
      enterpriseScript: env.PROJECT_PROVISION_SCRIPT_ENTERPRISE,
      grantScript: env.PROJECT_PROVISION_GRANT_SCRIPT,
      pullScript: emptyToUndefined(env.PROJECT_PULL_SCRIPT) ?? null,
      backupScript: emptyToUndefined(env.PROJECT_BACKUP_SCRIPT) ?? null,
      modulesListScript: emptyToUndefined(env.PROJECT_MODULES_LIST_SCRIPT) ?? null,
      dbSetupScript: emptyToUndefined(env.PROJECT_DB_SETUP_SCRIPT) ?? null,
      recordsScript: emptyToUndefined(env.PROJECT_RECORDS_SCRIPT) ?? null,
      restartScript: emptyToUndefined(env.PROJECT_RESTART_SCRIPT) ?? null,
      instanceStartScript: emptyToUndefined(env.PROJECT_INSTANCE_START_SCRIPT) ?? null,
      instanceStopScript: emptyToUndefined(env.PROJECT_INSTANCE_STOP_SCRIPT) ?? null,
      dbRestoreScript: emptyToUndefined(env.PROJECT_DB_RESTORE_SCRIPT) ?? null,
      dbUploadDir: env.PROJECT_DB_UPLOAD_DIR,
      dbUploadMaxBytes: env.PROJECT_DB_UPLOAD_MAX_MB * 1024 * 1024,
      restoreScript: emptyToUndefined(env.PROJECT_RESTORE_SCRIPT) ?? null,
      teardownScript: emptyToUndefined(env.PROJECT_TEARDOWN_SCRIPT) ?? null,
      logsScript: emptyToUndefined(env.PROJECT_LOGS_SCRIPT) ?? null,
      restoreStagingDir: env.PROJECT_RESTORE_STAGING_DIR,
      portRangeStart: env.PROJECT_PORT_RANGE_START,
      portRangeEnd: env.PROJECT_PORT_RANGE_END,
      baseDomain: emptyToUndefined(env.PROJECT_BASE_DOMAIN) ?? null,
      projectsDir: env.PROJECT_PROVISION_PROJECTS_DIR,
      projectsDir20: env.PROJECT_PROVISION_PROJECTS_DIR_20,
    },
    preview: {
      // Shares the provisioning switch, because the preview runs through the
      // same sudo grant (ADR-052): a deployment with provisioning off cannot
      // start one, and saying so up front is better than a refused button.
      enabled:
        env.PROJECT_PROVISIONING_ENABLED &&
        Boolean(emptyToUndefined(env.PROJECT_PREVIEW_SCRIPT)),
      script: emptyToUndefined(env.PROJECT_PREVIEW_SCRIPT) ?? null,
      stagingDir: env.PROJECT_PREVIEW_STAGING_DIR,
      ttlMs: env.PROJECT_PREVIEW_TTL_MS,
      portRangeStart: env.PROJECT_PREVIEW_PORT_RANGE_START,
      portRangeEnd: env.PROJECT_PREVIEW_PORT_RANGE_END,
      baseDomain:
        emptyToUndefined(env.PROJECT_PREVIEW_BASE_DOMAIN) ??
        emptyToUndefined(env.PROJECT_BASE_DOMAIN) ??
        null,
    },
    https: {
      // Requires provisioning itself to be on: HTTPS is issued for an instance
      // create_project/create_project_enterprise just stood up, not on its own.
      enabled: env.PROJECT_HTTPS_ENABLED && env.PROJECT_PROVISIONING_ENABLED,
      script: env.PROJECT_HTTPS_SCRIPT,
      email: emptyToUndefined(env.PROJECT_HTTPS_EMAIL) ?? null,
    },
    odooSource: {
      paths: odooSourcePaths,
    },
    git: {
      cloneDepth: env.GIT_CLONE_DEPTH,
      authorName: env.GIT_AUTHOR_NAME,
      authorEmail: env.GIT_AUTHOR_EMAIL,
      allowLocalRemotes: env.GIT_ALLOW_LOCAL_REMOTES,
      pushEnabled: env.GIT_PUSH_ENABLED,
      autoPushOnTask: env.GIT_AUTO_PUSH_ON_TASK,
      sshHostKeyPolicy: env.GIT_SSH_HOST_KEY_POLICY,
    },
    browser: {
      enabled: env.BROWSER_SESSIONS_ENABLED,
    },
    github: {
      token: emptyToUndefined(env.GITHUB_TOKEN) ?? null,
      owner: emptyToUndefined(env.GITHUB_OWNER) ?? null,
      // Requires both the switch and something to authenticate with and create
      // under: a token with no owner cannot decide where a repository goes, and an
      // owner with no token cannot create one. A half-configured pair is off rather
      // than an error at project-creation time.
      repositoryEnabled:
        env.GITHUB_REPOSITORY_ENABLED &&
        Boolean(emptyToUndefined(env.GITHUB_TOKEN)) &&
        Boolean(emptyToUndefined(env.GITHUB_OWNER)),
      visibility: env.GITHUB_REPOSITORY_VISIBILITY,
    },
    validation: {
      enabled: env.VALIDATION_ENABLED,
      runtimes: env.ODOO_RUNTIMES,
      sharedAddonPaths: env.ODOO_SHARED_ADDON_PATHS.split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
      databaseUser: env.VALIDATION_DB_USER,
      databasePassword: env.VALIDATION_DB_PASSWORD,
      databaseHost: env.VALIDATION_DB_HOST,
      databasePort: env.VALIDATION_DB_PORT,
      timeoutMs: env.VALIDATION_TIMEOUT_MS,
      python: env.ODOO_PYTHON,
    },
    process: {
      timeoutMs: env.PROCESS_TIMEOUT_MS,
      maxTimeoutMs: env.PROCESS_MAX_TIMEOUT_MS,
      maxOutputBytes: env.PROCESS_MAX_OUTPUT_BYTES,
    },
    limits: {
      searchMaxResults: env.CODE_SEARCH_MAX_RESULTS,
      searchMaxFileBytes: env.CODE_SEARCH_MAX_FILE_BYTES,
      readFileMaxBytes: env.READ_FILE_MAX_BYTES,
    },
    push: {
      // A half-configured pair is off, not an error: a public key without its
      // private key can let a browser subscribe but never deliver to it.
      publicKey:
        emptyToUndefined(env.VAPID_PUBLIC_KEY) && emptyToUndefined(env.VAPID_PRIVATE_KEY)
          ? env.VAPID_PUBLIC_KEY.trim()
          : '',
      privateKey:
        emptyToUndefined(env.VAPID_PUBLIC_KEY) && emptyToUndefined(env.VAPID_PRIVATE_KEY)
          ? env.VAPID_PRIVATE_KEY.trim()
          : '',
      subject: emptyToUndefined(env.VAPID_SUBJECT)?.trim() ?? 'mailto:ai-agent@linkederp.com',
      portalUrl:
        emptyToUndefined(env.PORTAL_PUBLIC_URL)?.trim().replace(/\/+$/, '') ??
        env.CORS_ORIGINS[0]?.replace(/\/+$/, '') ??
        null,
    },
    mail: {
      smtpUrl: emptyToUndefined(env.SMTP_URL)?.trim() ?? null,
      from: emptyToUndefined(env.MAIL_FROM)?.trim() ?? 'Cartenz <no-reply@linkederp.com>',
    },
    estate: {
      memoryBudgetMb: env.ESTATE_MEMORY_BUDGET_MB,
      uncappedInstanceMb: env.ESTATE_UNCAPPED_INSTANCE_MB,
      dedicatedProfileMb: env.ESTATE_DEDICATED_PROFILE_MB,
    },
  };
}
