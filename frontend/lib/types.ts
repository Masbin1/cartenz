/**
 * API types.
 *
 * Mirrors the enumerations the back end declares in backend/src/core/enums.ts
 * and backend/src/agent/task-state.ts. The task state machine and the tool
 * catalogue are additionally fetched at runtime from /agent/capabilities, so the
 * interface renders the server's definitions rather than these constants where
 * the two could drift.
 */

export type ProjectType = 'repository' | 'odoo_sh' | 'on_premise' | 'odoo_online' | 'ai_project';

export type ConnectionType = 'github' | 'gitlab' | 'odoo_api' | 'connector';

/** How a project's git remote is reached (ADR-059). */
export type GitTransport = 'auto' | 'ssh' | 'https';

export const GIT_TRANSPORTS: readonly GitTransport[] = ['auto', 'ssh', 'https'];

export const GIT_TRANSPORT_LABELS: Record<GitTransport, string> = {
  auto: 'Automatic (from the repository URL)',
  ssh: 'SSH',
  https: 'HTTPS',
};

export type UserRegion = 'indonesia' | 'south_africa' | 'india';

export const USER_REGIONS: readonly UserRegion[] = ['indonesia', 'south_africa', 'india'];

/**
 * The longest project brief the API accepts. Mirrors PROJECT_BRIEF_MAX_CHARS
 * in backend/src/modules/projects/project-brief.ts; the backend is the guard.
 */
export const PROJECT_BRIEF_MAX_CHARS = 12000;

export const USER_REGION_LABELS: Record<UserRegion, string> = {
  indonesia: 'Indonesia',
  south_africa: 'South Africa',
  india: 'India',
};

export type AgentTaskStatus =
  | 'created'
  | 'queued'
  | 'analyzing'
  | 'planning'
  | 'waiting_approval'
  | 'implementing'
  | 'testing'
  | 'committing'
  | 'pushing'
  | 'building'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

/**
 * How the agent is being asked to work. `change` is the development run the
 * workspace was built for; `chat` is a free-form question whose outcome is a
 * natural-language answer (optionally followed by an approved file write).
 */
export type TaskKind = 'change' | 'chat';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  region: UserRegion;
  isAdmin: boolean;
  /** The operator of record; receives the estate alerts. Present on `/users/me`. */
  isSuperuser?: boolean;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
  /** Set after a sign-in code: this browser keeps it to skip the next one. */
  deviceToken?: string;
  user: AuthUser;
}

export interface CurrentUser extends AuthUser {}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  region: UserRegion;
  isAdmin: boolean;
  isSuperuser: boolean;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** Which region this project lives in (ADR-044). */
  region: UserRegion;
  /** Null when the caller cannot open the project (ADR-043). */
  description: string | null;
  projectType: ProjectType;
  odooVersion: string | null;
  defaultBranch: string;
  /** Null when the caller cannot open the project. */
  repositoryUrl: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Null when the caller cannot open the project. */
  taskCount: number | null;
  openTaskCount: number | null;
  /** Whether this caller may open the project at all. */
  hasAccess: boolean;
  /** Their standing request, when they have one worth showing. */
  accessRequestStatus: 'pending' | 'rejected' | null;
}

/** A user as the project access panel sees them (ADR-043, ADR-044). */
export interface ProjectAccessMember {
  userId: string;
  email: string;
  name: string;
  isAdmin: boolean;
  hasAccess: boolean;
  /** Where the access comes from: the admin flag, having created it, or a grant. */
  source: 'admin' | 'creator' | 'grant' | 'none';
  /** Only a grant can be taken away. Admin flag and authorship cannot. */
  revocable: boolean;
}

export interface PendingAccessRequest {
  id: string;
  projectId: string;
  projectName: string;
  userId: string;
  userName: string;
  userEmail: string;
  reason: string | null;
  createdAt: string;
}

export interface ProjectConnection {
  id: string;
  connectionType: ConnectionType;
  status: 'pending' | 'connected' | 'error' | 'disabled';
  metadata: Record<string, unknown>;
  hasCredentials: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface ProjectSpecification {
  project_name: string;
  framework: string;
  odoo_version: string;
  description: string;
  modules: string[];
  requirements: {
    id: string;
    title: string;
    detail?: string;
    /**
     * ADR-073 §6 / Phase 3: 'configuration_gap' marks a requirement that came
     * from the fit-gap setup review, not the brief itself — something no
     * module or configuration could express. Absent means the ordinary case.
     */
    kind?: 'configuration_gap';
  }[];
  deployment: { environment: string };
}

/**
 * The signup plan recorded for a project created on Odoo Online. The database
 * is created by the operator at odoo.com/trial; the portal shows this back as a
 * checklist so what they enter there matches what the project expects. Stored in
 * the project's `environmentConfig` — none of it is a secret.
 */
export interface OdooOnlineSignup {
  subdomain: string;
  companyName: string;
  adminEmail: string;
  countryCode: string;
  apps: string[];
  fullName?: string;
  phone?: string;
  lang?: string;
  companySize?: string;
  plan?: string;
}

export interface ProjectDetail {
  id: string;
  region: UserRegion;
  name: string;
  description: string | null;
  projectType: ProjectType;
  odooVersion: string | null;
  odooEdition: string;
  defaultBranch: string;
  repositoryUrl: string | null;
  environmentConfig: Record<string, unknown>;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  agentPermissions: Record<string, boolean>;
  /** Only on-host models for this project's tasks (ADR-055). */
  localProviderOnly: boolean;
  preferredModelEntryId: string | null;
  preferredModelEntryKind: 'row' | 'combo' | null;
  preferredModelOverride: string | null;
  connections: ProjectConnection[];
  specification: ProjectSpecification | null;
  specificationVersion: number | null;
  memory: ProjectMemory | null;
  recentTasks: TaskSummary[];
  accessReason: 'admin' | 'creator' | 'grant';
  provisioning: ProjectProvisioningInfo;
  restart: ProjectRestartInfo;
  /**
   * A restored copy of this project's odoo.sh instance (ADR-067), when an
   * operator has built one. For a human to look at; the agent never touches it.
   */
  restoredInstance: RestoredInstanceInfo;
  /** ADR-069; absent on a backend build that predates it. */
  connectedInstance?: ConnectedInstanceInfo;
  /**
   * The linked instance this project points at (ADR-050, ADR-054), when the
   * operator connected an existing odoo.sh/on-premise project rather than
   * only a repository - so a restore can be aimed at the right instance.
   */
  link: ProjectLink;
  /** ADR-073; absent on a backend build that predates it. */
  dbSetup?: ProjectDbSetupInfo;
}

/** One configuration entry of a fit-gap setup plan (ADR-073). */
export interface SetupConfigurationItem {
  kind: 'setting' | 'record' | 'company' | 'language';
  settingField?: string;
  model?: string;
  values?: Record<string, string | number | boolean>;
  attributeValues?: string[];
  languageCode?: string;
  reason: string;
}

/** What the brief needs that no module or configuration covers (ADR-073). */
export interface SetupGap {
  title: string;
  detail?: string;
}

/** The suggestion `POST .../setup/recommend` returns, before review. */
export interface SetupPlanRecommendation {
  configuration: SetupConfigurationItem[];
  gaps: SetupGap[];
}

/** The applier's per-entry outcome and the run's overall state (ADR-073 §5). */
export interface ProjectDbSetupInfo {
  status: 'none' | 'pending' | 'applied' | 'partial' | 'failed';
  error: string | null;
  appliedAt: string | null;
  report: {
    item: number;
    kind: string;
    label: string;
    status: 'applied' | 'skipped' | 'failed';
    detail: string;
  }[];
}

/**
 * One per-client backup (ADR-054): the database, filestore and addons
 * repository, snapshotted on the host before a staging push or on request.
 * Restorable by an operator without the platform; `path` names where it lives.
 */
export interface BackupSummary {
  id: string;
  status: 'running' | 'completed' | 'failed';
  reason: 'pre_push' | 'manual';
  backupId: string | null;
  path: string | null;
  sizeBytes: number | null;
  error: string | null;
  taskId: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** The tail of a provisioned project's Odoo log (ADR-096 §7). */
export interface ProjectLog {
  available: boolean;
  reason: string | null;
  lines: string[];
  sizeBytes: number | null;
  modifiedAt: string | null;
  truncated: boolean;
}

/** A project's GitHub deploy webhook (ADR-096 §9). `secret` only on enable/rotate. */
export interface DeployWebhook {
  enabled: boolean;
  url: string | null;
  lastAt: string | null;
  lastResult: string | null;
  secret?: string;
}

/** One provisioned instance on the estate page (ADR-096 §6). */
export interface EstateInstance {
  unit: string;
  name: string;
  running: boolean;
  memoryCurrentMb: number;
  memoryMaxMb: number | null;
  cpuPercent: number | null;
  oomKills: number;
  project: { id: string; name: string } | null;
}

export interface EstateAlert {
  id: string;
  unit: string;
  kind: string;
  severity: 'warn' | 'fail';
  message: string;
  openedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  notifiedAt: string | null;
}

export interface EstateBackupRun {
  finished_at: string;
  status: string;
  ok: number;
  failed: number;
  failed_projects?: string[];
  note?: string;
}

/** `GET /estate`: the administrators' view of the host (ADR-096 §6, §13). */
export interface EstateOverview {
  host: {
    budgetMb: number;
    committedMb: number;
    nextInstanceMb: number;
    roomForAnother: boolean;
    disk: { totalBytes: number; freeBytes: number; usedPercent: number } | null;
  };
  instances: EstateInstance[];
  lastBackup: EstateBackupRun | null;
  alerts: EstateAlert[];
}

/**
 * A provisioned Odoo instance's own connection details (ADR-039, ADR-040).
 * `hasMasterPassword` tells the portal whether a reveal call would return
 * something - the plaintext password is never part of this shape.
 */
export interface ProjectProvisioningInfo {
  status: 'none' | 'pending' | 'provisioned' | 'failed';
  port: number | null;
  url: string | null;
  databaseName: string | null;
  error: string | null;
  provisionedAt: string | null;
  hasMasterPassword: boolean;
  https: {
    status: 'none' | 'pending' | 'issued' | 'failed';
    error: string | null;
  };
}

/** Per-client restore endpoint metadata (ADR-050, ADR-054). */
export interface ProjectLink {
  projectUrl?: string | null;
  database?: string | null;
  isOdoosh: boolean;
}

/**
 * A restored copy of a connected project's odoo.sh instance (ADR-067): a NEW
 * Odoo built on the Cartenz host from a backup zip an operator staged, loaded
 * and neutralized before it ever started. For a human to look at real data —
 * never where the agent works, which stays the project's own standard,
 * always-empty database (ADR-050 §3).
 */
export interface RestoredInstanceInfo {
  status: 'none' | 'pending' | 'restored' | 'failed';
  instanceName: string | null;
  port: number | null;
  backupFile: string | null;
  error: string | null;
  restoredAt: string | null;
}

/**
 * A connected project's own provisioned instance (ADR-069): a NEW, empty
 * Odoo instance on this host, reachable over HTTPS with the database manager
 * open, for the project owner to restore their own backup into. Never where
 * the agent works — that stays the project's own standard, always-empty
 * database (ADR-050 §3), same rule as `RestoredInstanceInfo` above.
 */
export interface ConnectedInstanceInfo {
  status: 'none' | 'pending' | 'ready' | 'failed';
  instanceName: string | null;
  port: number | null;
  url: string | null;
  error: string | null;
  createdAt: string | null;
  hasMasterPassword: boolean;
}

/**
 * The last restart attempt through the platform (ADR-057): pull, `-u all`,
 * restart the unit. 'pending' while the worker runs the upgrade; 'failed'
 * means the code was rolled back to what the instance was serving before, and
 * `commit`/`branch` describe whichever of those two states it landed on.
 */
export interface ProjectRestartInfo {
  status: 'none' | 'pending' | 'restarted' | 'failed';
  error: string | null;
  commit: string | null;
  branch: string | null;
  restartedAt: string | null;
}

export interface TaskSummary {
  id: string;
  reference: string;
  /** The conversation this request belongs to (ADR-046). */
  sessionId?: string | null;
  prompt: string;
  status: AgentTaskStatus;
  kind: TaskKind;
  /** Present on a chat task that has answered; used to render the thread. */
  answer?: string | null;
  branch: string | null;
  commitHash?: string | null;
  simulated?: boolean;
  createdAt: string;
  startedAt?: string | null;
  completedAt: string | null;
}

/**
 * The AI Office board (PRD docs/AI-OFFICE-PRD-draft.md, phase 1).
 *
 * `phase` is the task's own lifecycle state grouped into a column, not a
 * separate department entity - see the server's `ai-office-board.ts` for the
 * mapping. There is no "agent" object here: a card is a task.
 */
export type AiOfficePhase = 'research' | 'development' | 'quality' | 'operations';

export interface AiOfficeCard {
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  prompt: string;
  status: AgentTaskStatus;
  phase: AiOfficePhase;
  /** 0 to 1, derived from the task's position in its state machine. */
  progress: number;
  /** A one-line summary of the last recorded action, or null if none yet. */
  currentAction: string | null;
  startedAt: string | null;
  updatedAt: string;
}

export interface AiOfficeSummary {
  live: number;
  needsAttention: number;
  completedToday: number;
  failedToday: number;
}

export interface AiOfficeBoard {
  cards: AiOfficeCard[];
  /** Tasks that ended in the last few hours, newest first (idle-office tail). */
  recent: AiOfficeFinishedCard[];
  summary: AiOfficeSummary;
}

/**
 * A task that just ended. Shown as a figure standing up from its desk, so a
 * viewer who watched it finish sees where it went instead of it disappearing.
 */
export interface AiOfficeFinishedCard {
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  prompt: string;
  status: AgentTaskStatus;
  endedAt: string;
}

export interface AiOfficeQueueItem {
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  prompt: string;
  status: AgentTaskStatus;
  createdAt: string;
}

/** Tasks waiting for a worker, and how many workers exist (ADR-066). */
export interface AiOfficeQueue {
  waiting: AiOfficeQueueItem[];
  capacity: number;
  running: number;
}

/** One line of the activity feed: a real `agent_actions` row, summarised (ADR-066). */
export interface AiOfficeActivityItem {
  id: string;
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  actionType: string;
  toolName: string | null;
  status: string;
  taskStatus: AgentTaskStatus;
  summary: string | null;
  at: string;
}

export interface AiOfficeAttentionItem {
  approvalId: string;
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  action: string;
  requiredReason: string;
  requestedAt: string;
}

export interface PlanStep {
  order: number;
  title: string;
  detail: string;
}

export interface PlannedFileChange {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  reason: string;
}

export interface ImplementationPlan {
  summary: string;
  odooVersion: string | null;
  steps: PlanStep[];
  filesToModify: PlannedFileChange[];
  validation: string[];
  risks: string[];
  generatedBy: string;
}

export interface ModifiedFile {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  summary: string;
  linesAdded: number;
  linesRemoved: number;
}

export interface TaskTestResults {
  passed: number;
  failed: number;
  skipped: number;
  suites: { name: string; status: 'passed' | 'failed' | 'skipped'; detail?: string }[];
  simulated: boolean;
}

export interface AgentAction {
  id: string;
  sequence: number;
  actionType: 'reasoning' | 'tool' | 'transition' | 'approval';
  toolName: string | null;
  status: 'running' | 'succeeded' | 'failed' | 'denied';
  output: Record<string, unknown> | null;
  denialReason: string | null;
  simulated: boolean;
  durationMs: number | null;
  createdAt: string;
}

export interface Approval {
  id: string;
  taskId: string;
  action: string;
  status: ApprovalStatus;
  context: Record<string, unknown>;
  requiredReason: string;
  decisionNote: string | null;
  requestedAt: string;
  decidedAt: string | null;
}

export interface DiffStats {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  patchTruncated: boolean;
}

export interface TaskDiff {
  reference: string;
  branch: string | null;
  baseCommit: string | null;
  commitHash: string | null;
  stats: DiffStats | null;
  files: ModifiedFile[];
  patch: string | null;
  available: boolean;
}

/** What the AI data boundary removed, by rule. Never the material itself. */
export interface BoundaryFinding {
  kind: 'secret' | 'pii' | 'structured_data' | 'blocked';
  rule: string;
  occurrences: number;
}

/**
 * A record of one model call (ADR-020).
 *
 * Carries no prompt and no response - those are customer source code. What it
 * carries is who was called, what it cost, and what the boundary removed.
 */
export interface ModelCall {
  operation: 'planning' | 'implementation';
  providerId: string;
  model: string;
  /** False for the scripted provider: no network call was made. */
  calledExternalService: boolean;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  steps: number;
  toolCalls: number;
  boundaryFindings: BoundaryFinding[];
  redactionCount: number;
  boundaryRefused: boolean;
  haltReason: string | null;
  createdAt: string;
}

export interface TaskDetail extends TaskSummary {
  projectId: string;
  sessionId: string | null;
  /** For a chat task: the agent's final natural-language reply. */
  answer?: string | null;
  plan: ImplementationPlan | null;
  modifiedFiles: ModifiedFile[];
  /** The commit the AI branch was created from, for the diff base. */
  baseCommit: string | null;
  /**
   * The environment this task ran against (ADR-021). Null for tasks created
   * before environments existed.
   */
  environment: { id: string; name: string; branch: string; kind: EnvironmentKind } | null;
  diffStats: DiffStats | null;
  /** The patch itself is fetched separately, from /tasks/{id}/diff. */
  hasDiff: boolean;
  /**
   * The capability categories whose results were fabricated, e.g.
   * ["push", "validation"]. Shown in place of a single boolean, which could not
   * distinguish "nothing happened" from "some of these numbers are not real".
   */
  simulatedCapabilities: string[];
  testResults: TaskTestResults | null;
  failureReason: string | null;
  actions: AgentAction[];
  approvals: Approval[];
  pendingApproval: Approval | null;
  modelCalls: ModelCall[];
}

/** A module found in the repository by the analysis step. */
export interface DetectedModule {
  technicalName: string;
  name: string | null;
  version: string | null;
  series: string | null;
  path: string;
  depends: string[];
  installable: boolean | null;
  isApplication: boolean;
  fileCount: number;
}

/**
 * Persistent project context (chapter 12): what the agent has learned about the
 * project from its own analysis. Technical facts only, never customer data.
 */
export interface ProjectMemory {
  detectedOdooVersion: string | null;
  pythonVersion: string | null;
  modules: DetectedModule[];
  repositoryStructure: {
    addonRoots?: string[];
    totalFiles?: number;
    fileCountByExtension?: Record<string, number>;
    truncated?: boolean;
  };
  notes: string[];
  updatedAt: string;
}

/**
 * One conversation with the agent (ADR-046).
 *
 * This is what the workspace's history pane lists — not individual requests.
 * The extra fields let a row be read without opening it.
 */
export interface AgentSession {
  id: string;
  title: string | null;
  status: 'active' | 'ended';
  /** The branch (environment) this conversation belongs to. */
  environmentId?: string | null;
  startedAt: string;
  endedAt: string | null;
  /** How many requests this conversation holds. */
  taskCount: number;
  /** When it was last worked on, for ordering and for the relative timestamp. */
  lastActivityAt: string;
  /** The state of its most recent request, or null when it holds none. */
  latestStatus: AgentTaskStatus | null;
  /** The most recent prompt, falling back to the title the session was opened with. */
  latestPrompt: string | null;
}

export type TaskEventType =
  | 'task_started'
  | 'agent_activity'
  | 'tool_started'
  | 'tool_completed'
  | 'file_modified'
  | 'approval_required'
  | 'test_started'
  | 'test_completed'
  | 'task_completed'
  | 'task_failed'
  | 'task_status_changed';

/** The wire format published by the worker, per chapter 15. */
export interface TaskEvent {
  taskId: string;
  taskReference: string;
  sequence: number;
  type: TaskEventType;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  taskStatus: AgentTaskStatus;
  message: string;
  at: string;
  payload?: Record<string, unknown>;
}

export interface PendingApprovalSummary {
  id: string;
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  action: string;
  requiredReason: string;
  context: Record<string, unknown>;
  requestedAt: string;
}

export interface AgentCapabilities {
  tools: {
    name: string;
    description: string;
    permission: string;
    leavesPlatform: boolean;
    simulated: boolean;
  }[];
  taskStatuses: { value: AgentTaskStatus; label: string }[];
  /**
   * Whether this server can push at all (ADR-021). Read from the server rather
   * than assumed, so the portal states the posture of the deployment in front of
   * the person, not the posture the documentation describes.
   */
  git: {
    pushEnabled: boolean;
    pushReason: string;
    sshHostKeyPolicy: string;
  };
}

/** A person's choices about which of the three push events wake their phone. */
export interface NotificationPreferences {
  approvalRequired: boolean;
  taskCompleted: boolean;
  taskFailed: boolean;
  soundEnabled: boolean;
}

/** An environment kind. Production is never a target for a task. */
export type EnvironmentKind = 'production' | 'staging' | 'development';

/** A model provider an organisation may configure (ADR-023). */
export type ModelProviderId =
  | 'mock'
  | 'anthropic'
  | 'openai-compatible'
  | 'claude-oauth'
  | 'codex-oauth';

/**
 * One configured provider (ADR-023 extended).
 *
 * The key is write-only across this boundary, so `hasApiKey` is all that is said
 * about it - there is no field here it could occupy, which is what makes that
 * guarantee structural rather than a habit.
 */
export interface ModelProviderRow {
  id: string;
  priority: number;
  label: string;
  enabled: boolean;
  providerId: ModelProviderId;
  model: string | null;
  baseUrl: string | null;
  hasApiKey: boolean;
  /**
   * How the row authenticates. A signed-in row has a credential but no key to
   * edit: it is repeated by connecting the account again, not by pasting.
   */
  authKind: 'api-key' | 'oauth';
  /** Null follows the server default. False for DeepSeek, which rejects json_schema. */
  structuredOutputs: boolean | null;
  /** Set when the row is accepted but likely to fail, e.g. a keyless local gateway. */
  warning: string | null;
  updatedAt: string | null;
  /** Admin has enabled this row for explicit user selection in the workspace. */
  userSelectable: boolean;
  displayLabel: string | null;
  /** Which model ids users can pick. Empty = all catalogue models. */
  allowedModels: string[];
}

/**
 * The models a subscription sign-in serves, and the one used when none is chosen.
 * Named for Claude, which came first; the Codex list has the same shape.
 */
export interface ClaudeModelCatalogue {
  models: { id: string; name: string }[];
  defaultModel: string;
}

/**
 * The first half of connecting a Claude subscription: where to send the person,
 * and the handle that ties their pasted code to this request. Contains no token.
 */
export interface ClaudeSignInStart {
  flowId: string;
  authorizeUrl: string;
}

/** The same two values start a Codex sign-in. */
export type CodexSignInStart = ClaudeSignInStart;

// ---------------------------------------------------------------------------
// Branch instance types
// ---------------------------------------------------------------------------

export type BranchInstanceStatus = 'provisioning' | 'running' | 'stopped' | 'failed' | 'torn_down';

export interface BranchInstance {
  id: string;
  projectId: string;
  branch: string;
  instanceName: string;
  port: number | null;
  url: string | null;
  status: BranchInstanceStatus;
  odooEdition: 'community' | 'enterprise';
  odooVersion: string | null;
  error: string | null;
  /** A master password is held; read it with branchInstances.revealMasterPassword. */
  hasMasterPassword?: boolean;
  provisionedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DatabaseRestoreStatus = 'uploading' | 'queued' | 'restoring' | 'done' | 'failed';

/** "Restore database": an uploaded backup loaded as <instance>_<label>. */
export interface DatabaseRestore {
  id: string;
  branchInstanceId: string;
  label: string;
  databaseName: string;
  /** new: an extra database; replace: the instance's main database was overwritten. */
  mode?: 'new' | 'replace';
  fileName: string;
  sizeBytes: number;
  receivedBytes: number;
  status: DatabaseRestoreStatus;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface BranchInstanceCapabilities {
  provisionAvailable: boolean;
  startStopAvailable: boolean;
}

// ---------------------------------------------------------------------------
// Usage types
// ---------------------------------------------------------------------------

export interface UsageSummary {
  allTime: {
    totalCalls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    durationMs: number;
  };
  thisMonth: {
    totalCalls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  byProvider: {
    providerId: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  }[];
}

export interface DailyUsagePoint {
  date: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
}

export interface ProjectUsageRow {
  projectId: string;
  projectName: string;
  tasks: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
}

export interface TaskUsageRow {
  taskId: string;
  taskReference: string;
  projectId: string;
  projectName: string;
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  calls: number;
  createdAt: string;
}

/** Routing strategies for a combo. */
export type ComboStrategy = 'failover' | 'round_robin' | 'random' | 'least_load';

/** Human-readable label per strategy. */
export const COMBO_STRATEGY_LABELS: Record<ComboStrategy, string> = {
  failover: 'Failover',
  round_robin: 'Round robin',
  random: 'Random',
  least_load: 'Least load',
};

/** One member of a combo — a specific model on a specific connection. */
export interface ComboMember {
  id: string;        // junction row id
  rowId: string;
  rowLabel: string;
  providerId: string;
  modelId: string;
  position: number;
}

/** A named group of provider rows with a routing strategy. */
export interface ModelComboRow {
  id: string;
  priority: number;
  name: string;
  strategy: ComboStrategy;
  enabled: boolean;
  revision: number;
  updatedAt: string | null;
  members: ComboMember[];
  userSelectable: boolean;
  displayLabel: string | null;
}

/** One pick in the workspace model dropdown. */
export interface ModelPickEntry {
  /** 'row' for a specific model on a connection, 'combo' for a whole combo. */
  kind: 'row' | 'combo';
  id: string;          // row id or combo id
  label: string;       // shown in dropdown
  modelOverride?: string; // only for kind='row' — the specific model id
}

/** Available user-selectable model entries for the workspace dropdown. */
export interface AvailableModels {
  rows: ModelProviderRow[];
  combos: ModelComboRow[];
}

/** An organisation's configured providers, or the environment it falls back to. */
export interface ModelProviderList {
  rows: ModelProviderRow[];
  /** True when the list is empty and the server's own configuration is in use. */
  fromEnvironment: boolean;
  /** What that configuration is, for display. Null when rows are configured. */
  environmentSummary: string | null;
}

/**
 * A ready-made configuration offered in the portal.
 *
 * A preset fills the form; it is not a provider kind, and each one stores as an
 * existing `ModelProviderId`. What it is worth naming for is the two fields
 * nobody can guess: the base URL, and whether the endpoint enforces a schema
 * itself.
 */
export interface ModelProviderPreset {
  id: string;
  label: string;
  providerId: ModelProviderId;
  baseUrl: string;
  model: string;
  structuredOutputs: boolean;
  detail: string;
}

export interface ModelProviderTestResult {
  ok: boolean;
  /** Null when the environment fallback was tested rather than a stored row. */
  rowId: string | null;
  priority: number;
  label: string;
  providerId: ModelProviderId;
  model: string;
  calledExternalService: boolean;
  message: string;
  durationMs: number;
}

/**
 * A target environment (ADR-021). On Odoo.sh an environment is a branch, so this
 * is the mapping from a name a person uses to the branch the platform clones.
 */
export interface ProjectEnvironment {
  id: string;
  name: string;
  branch: string;
  kind: EnvironmentKind;
  isDefaultTarget?: boolean;
  /** Where the environment is served, when recorded (Odoo Online links). */
  url?: string | null;
}

/** Where an organisation's Odoo estate lives (ADR-033). */
export interface OdooPathStatus {
  path: string | null;
  /** Null when unset; otherwise whether the directory is there on the server. */
  exists: boolean | null;
}

export interface OdooSettings {
  basePath: OdooPathStatus;
  enterprisePath: OdooPathStatus;
  projectsRoot: OdooPathStatus;
  /** True when the deployment's environment configuration is what is in force. */
  fromEnvironment: boolean;
  effectiveSourcePaths: string[];
}

/** One row of the per-version Odoo source catalog (ADR-045). */
export interface OdooVersionRepository {
  id: string;
  version: string;
  basePath: string;
  enterprisePath: string | null;
  isActive: boolean;
  description: string | null;
  basePathExists: boolean;
  enterprisePathExists: boolean | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A git credential registered once for the whole deployment (ADR-058).
 *
 * There is no `value` field, and that is deliberate rather than an omission:
 * the key is write-only across the API, so the shape sent to the browser has
 * nowhere to put one. `hasValue` is the only thing said about it.
 */
export interface GitCredential {
  id: string;
  label: string;
  credentialKind: 'token' | 'ssh_key';
  /** Hosts this credential may be presented to. Empty means any host. */
  hosts: string[];
  isDefault: boolean;
  enabled: boolean;
  note: string | null;
  hasValue: boolean;
  /** When this credential was last proved against a repository, if ever. */
  lastVerifiedAt: string | null;
  /** Why the last verification failed. Null after a success. */
    lastVerifyError: string | null;
  createdAt: string;
}

export interface GitCredentialList {
  credentials: GitCredential[];
}

/** A project's git transport and credential choice (ADR-059). */
export interface ProjectGitAccess {
  /** The URL as actually used: the project's own, or the connection's. */
  repositoryUrl: string | null;
  /** How the URL parses, when there is one to parse. Null for none, or an unparseable value. */
  urlTransport: 'ssh' | 'https' | null;
  /** The project's own transport choice. 'auto' defers to `urlTransport`. */
  gitTransport: GitTransport;
  /** What transport a push or clone actually uses, resolving 'auto'. */
  effectiveTransport: 'ssh' | 'https' | null;
  /** The project's own credential choice, when it has made one. */
  gitCredentialId: string | null;
  /** The username to combine with a token credential over HTTPS. */
  gitUsername: string | null;
  /** The credential a push or clone actually uses. */
  effectiveCredentialId: string | null;
  effectiveCredentialLabel: string | null;
  effectiveCredentialKind: 'token' | 'ssh_key' | null;
  /** Where the effective credential came from. */
  effectiveCredentialSource: 'project' | 'connection' | 'deployment_default' | 'none';
  /** True when the credential cannot authenticate the effective transport. */
  transportMismatch: boolean;
  /** The deployment-wide default's label, for the "use the default" option. */
  defaultCredentialLabel: string | null;
  /** Everything selectable, so the form needs no second request. */
  availableCredentials: {
    id: string;
    label: string;
    credentialKind: 'token' | 'ssh_key';
    hosts: string[];
    isDefault: boolean;
    enabled: boolean;
  }[];
  /** Whether the project has a remote at all. */
  hasRepository: boolean;
}

export interface UpdateProjectGitAccessDto {
  gitTransport?: GitTransport;
  gitCredentialId?: string | null;
  gitUsername?: string | null;
}

/** A document attached to a project for the agent to read (ADR-030). */
export interface ProjectDocument {
  id: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  createdAt: string;
}

export interface ProjectDocumentDetail extends ProjectDocument {
  textContent: string;
}

export interface AuditLogEntry {
  id: string;
  eventType: string;
  projectId: string | null;
  userId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

/** The lifecycle of an ephemeral preview instance (ADR-052). */
export type PreviewStatus = 'creating' | 'ready' | 'failed' | 'stopped';

export interface PreviewSummary {
  ref: string;
  status: PreviewStatus;
  url: string | null;
  branch: string;
  error: string | null;
  expiresAt: string;
  ttlRemainingMs: number;
}

export interface ProjectPreviewState {
  available: boolean;
  reason: string | null;
  preview: PreviewSummary | null;
}

/**
 * One branch of the single local clone this host keeps for a project (ADR-063).
 *
 * `behind`/`ahead` are deliberately nullable: they are read from the local
 * remote-tracking ref, so they are the truth as of the last sync, and a branch
 * that has never been compared says so rather than claiming to be current.
 */
export interface CheckoutBranchState {
  branch: string;
  path: string;
  exists: boolean;
  commit: string | null;
  remoteCommit: string | null;
  behind: number | null;
  /** Local commits the remote does not have yet (a task's unpushed work). */
  ahead: number | null;
  dirty: boolean;
  /** A running task has this branch checked out in its worktree. */
  inUse: boolean;
  historyDepth: number | null;
  /** The local branch tip's commit message subject line, when it resolves. */
  commitSubject: string | null;
  /** The local branch tip's author name, when it resolves. */
  commitAuthor: string | null;
  /** The local branch tip's authored-at timestamp (ISO 8601), when it resolves. */
  commitAuthoredAt: string | null;
  lastSyncedAt: string | null;
}

export interface CheckoutStatus {
  enabled: boolean;
  reason: string | null;
  root: string | null;
  /** The project's one clone; every branch and every task worktree comes from it. */
  path: string | null;
  cloned: boolean;
  branches: CheckoutBranchState[];
}

export interface CheckoutSyncResult {
  branch: string;
  outcome: 'cloned' | 'up_to_date' | 'fast_forwarded' | 'refused' | 'failed';
  commit: string | null;
  behind: number | null;
  historyDepth: number | null;
  modules: number | null;
  message: string;
  durationMs: number;
}

/** The in-portal Odoo Online browser session (ADR-087). */
export interface BrowserSessionState {
  /** BROWSER_SESSIONS_ENABLED on the server. */
  enabled: boolean;
  open: boolean;
  url: string | null;
  /** Whether the project grants browser_control, i.e. the agent may act in it. */
  agentAllowed: boolean;
}

export type BrowserInput =
  | { type: 'click'; x: number; y: number }
  | { type: 'scroll'; dy: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string }
  | { type: 'navigate'; url: string }
  | { type: 'back' | 'forward' | 'reload' };
