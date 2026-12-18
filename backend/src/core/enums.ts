/**
 * Controlled enumerations for the platform.
 *
 * Every enumerated value used by the domain is declared here and nowhere else.
 * Table 4 of the Technical Architecture is the source; divergences are recorded
 * in ADRs and annotated below.
 *
 * Task status is deliberately NOT declared here. It lives in
 * src/agent/task-state.ts together with its transition table, so that a status
 * cannot be introduced without also declaring how a task reaches it.
 */

/**
 * Project type. Table 4 defines odoo_sh, on_premise and odoo_online; ADR-017
 * adds `repository` for standard Git repositories and `ai_project` for projects
 * specified through the AI flow before any repository exists.
 */
export const PROJECT_TYPES = [
  'repository',
  'odoo_sh',
  'on_premise',
  'odoo_online',
  'ai_project',
] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];

/** Project types that require a repository reference before a task may run. */
export const REPOSITORY_BACKED_PROJECT_TYPES: readonly ProjectType[] = ['repository', 'odoo_sh'];

/**
 * Where a project created through the AI flow runs.
 *
 * `on_host` is the long-standing behaviour: Cartenz provisions an instance on
 * this host. `odoo_online` records a project whose database the operator
 * creates at odoo.com/trial and then connects — that signup is protected by
 * reCAPTCHA v3 and Cloudflare Turnstile, so it cannot be automated and is
 * assisted instead. `odoo_sh` is assisted the same way (ADR-071): Odoo.sh has
 * no project-creation API and its login is GitHub OAuth.
 */
export const AI_HOSTING_TARGETS = ['on_host', 'odoo_online', 'odoo_sh'] as const;
export type AiHostingTarget = (typeof AI_HOSTING_TARGETS)[number];

/**
 * Odoo.sh hosting locations, as the values its project form posts (ADR-071).
 * `sa` is Middle East and `me` Southern Asia: Odoo's spelling, kept verbatim.
 */
export const ODOO_SH_REGIONS = ['am', 'ca', 'eu', 'sa', 'me', 'as', 'au'] as const;
export type OdooShRegion = (typeof ODOO_SH_REGIONS)[number];

/**
 * Where a connected project's linked instance actually lives (ADR-050, ADR-054).
 *
 * This is metadata about the *link* a connect-existing flow records, not a new
 * connection mechanism: no code path here ever creates a new repository. A
 * repository-backed connect always points at the operator's own remote
 * (github/gitlab/odoo_sh); `on_premise` is recorded when the linked instance's
 * database manager lives on a host the platform does not otherwise reach.
 */
export const CONNECTION_ORIGINS = ['github', 'gitlab', 'odoo_sh', 'on_premise'] as const;
export type ConnectionOrigin = (typeof CONNECTION_ORIGINS)[number];

/** Connection type. Table 4, unchanged. */
/**
 * Connection type. Table 4 defines github, gitlab, odoo_api and connector; ADR-021
 * adds odoo_sh, because an Odoo.sh project reached over its native git remote is
 * neither a GitHub nor a GitLab connection and needs an SSH key rather than a token.
 */
export const CONNECTION_TYPES = ['github', 'gitlab', 'odoo_sh', 'odoo_api', 'connector'] as const;
export type ConnectionType = (typeof CONNECTION_TYPES)[number];

/**
 * The connection types that name a Git remote, and so can supply the credential for
 * a clone or a push (ADR-041).
 *
 * `odoo_api` and `connector` are deliberately absent: their secrets authenticate an
 * HTTP API, not git, and presenting one to a Git host is a leaked-credential incident
 * waiting for a project that happens to hold both. This is the list the task layer
 * filters on when it picks the credential a workspace uses.
 */
export const GIT_CONNECTION_TYPES: readonly ConnectionType[] = ['github', 'gitlab', 'odoo_sh'];

/** Connection health. Not enumerated in Table 4; kept minimal and closed. */
export const CONNECTION_STATUSES = ['pending', 'connected', 'error', 'disabled'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** Approval status. Table 4, unchanged. */
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/**
 * The action a pending approval authorises. Chapter 11 names production push,
 * production deployment, database migration, production service restart and
 * file deletion as approval-bearing; `implementation_plan` is added because the
 * product workflow requires the plan itself to be approved before any change;
 * `chat_edit` (ADR-029) gates a file write made during a conversational task.
 */
export const APPROVAL_ACTIONS = [
  'implementation_plan',
  'git_push',
  'deployment',
  'database_migration',
  'service_restart',
  'file_deletion',
  'chat_edit',
  'odoo_record_write',
  'odoo_model_create',
  'browser_session',
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

/**
 * The kind of an agent task (ADR-029).
 *
 * `change` is the existing development run: plan, approve, implement, validate,
 * commit and push. `chat` is conversational: the agent reads freely, answers in
 * natural language, and writes a file only after an inline approval.
 */
export const AGENT_TASK_KINDS = ['change', 'chat'] as const;
export type AgentTaskKind = (typeof AGENT_TASK_KINDS)[number];

/** Human-readable label for each task kind, used by the API and the portal. */
export const AGENT_TASK_KIND_LABELS: Readonly<Record<AgentTaskKind, string>> = {
  change: 'Change',
  chat: 'Chat',
};

/**
 * The regions a user or project may belong to (ADR-043 extended).
 *
 * Region is an access boundary, not a cosmetic label: a regular user sees the
 * projects in their own region (plus any cross-region grant), an admin sees
 * every region. The closed list replaces the organisation role hierarchy.
 */
export const USER_REGIONS = ['indonesia', 'south_africa', 'india'] as const;
export type UserRegion = (typeof USER_REGIONS)[number];

/** Human-readable label for each region, used by the API and the portal. */
export const USER_REGION_LABELS: Readonly<Record<UserRegion, string>> = {
  indonesia: 'Indonesia',
  south_africa: 'South Africa',
  india: 'India',
};

/**
 * The lifecycle of a request for access to a project (ADR-043).
 *
 * A decided request is kept rather than deleted: "has this been asked before,
 * and what was said" is the question the queue exists to answer. `cancelled` is
 * the requester withdrawing their own ask, which is not the same as a refusal
 * and must not read as one.
 */
export const PROJECT_ACCESS_REQUEST_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type ProjectAccessRequestStatus = (typeof PROJECT_ACCESS_REQUEST_STATUSES)[number];

/**
 * The lifecycle of an ephemeral preview instance (ADR-052).
 *
 * `creating` — the root-run script has been asked to build it and has not yet
 * reported. `ready` — the instance is up and the URL is usable. `failed` — the
 * script or the build refused; `error` carries the reason. `stopped` — it was
 * torn down, by the reviewer, a TTL expiry, or a replacing preview. A stopped or
 * failed preview holds no database and no process.
 */
export const PREVIEW_STATUSES = ['creating', 'ready', 'failed', 'stopped'] as const;
export type PreviewStatus = (typeof PREVIEW_STATUSES)[number];

/**
 * The lifecycle of one per-client backup (ADR-054).
 *
 * The root-run script is synchronous, so `running` is only observable while the
 * call is in flight or after a crash - it exists so an interrupted run is
 * visible as such rather than silently absent. `completed` carries the path and
 * size; `failed` carries the reason. A backup that failed has no partial
 * directory on disk: the script removes it.
 */
export const BACKUP_STATUSES = ['running', 'completed', 'failed'] as const;
export type BackupStatus = (typeof BACKUP_STATUSES)[number];

/**
 * Why a backup was taken. `pre_push` is the automatic restore point taken
 * before a push onto a staging (or main-named) branch; `manual` is a person
 * asking for one, from the portal or an operator's own call.
 */
export const BACKUP_REASONS = ['pre_push', 'manual'] as const;
export type BackupReason = (typeof BACKUP_REASONS)[number];

/** Agent session lifecycle. */
export const AGENT_SESSION_STATUSES = ['active', 'ended'] as const;
export type AgentSessionStatus = (typeof AGENT_SESSION_STATUSES)[number];

/**
 * Classification of a recorded agent action. `reasoning` covers agent narration,
 * `tool` covers a mediated tool execution, `transition` covers a task state
 * change, and `approval` covers an approval request or decision.
 */
export const AGENT_ACTION_TYPES = ['reasoning', 'tool', 'transition', 'approval'] as const;
export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number];

/** Outcome of a recorded agent action. */
export const AGENT_ACTION_STATUSES = ['running', 'succeeded', 'failed', 'denied'] as const;
export type AgentActionStatus = (typeof AGENT_ACTION_STATUSES)[number];

/**
 * Odoo versions the platform will accept on a project.
 *
 * Narrowed to the versions this host actually runs: 19.0 and, since the
 * create_project/create_project_enterprise scripts became version-aware
 * (selecting /opt/odoo vs /opt/odoo20 — a separate source checkout, venv and
 * PostgreSQL cluster per major version), 20.0 too. Older series (15.0-18.0)
 * were dropped from new projects — the projects created before this change
 * are unaffected, since this only gates new input.
 */
export const ODOO_VERSIONS = ['19.0', '20.0'] as const;
export type OdooVersion = (typeof ODOO_VERSIONS)[number];

/**
 * Odoo edition of a project (ADR-037).
 *
 * `community` runs against the core modules only; `enterprise` also loads the
 * enterprise addons. The distinction governs how the project's generated
 * `odoo.conf` builds its addons path. `enterprise` is the default everywhere so
 * the choice is additive: a project created before this existed keeps the wider
 * path it already had.
 */
export const ODOO_EDITIONS = ['community', 'enterprise'] as const;
export type OdooEdition = (typeof ODOO_EDITIONS)[number];
export const DEFAULT_ODOO_EDITION: OdooEdition = 'enterprise';

/**
 * Provisioning status of a project's live Odoo instance (ADR-039).
 *
 * `none` — no instance was requested, or provisioning is disabled on this
 * deployment: a project scaffolded before this existed, or one created while
 * PROJECT_PROVISIONING_ENABLED was false. `pending` — a provisioning run has
 * been queued but has not finished. `provisioned` — the operator's
 * create_project/create_project_enterprise script ran to completion and the
 * systemd service is enabled. `failed` — the script exited non-zero; the
 * project's scaffolded directory still exists and creation is not retried
 * automatically, because a script failure usually means a port or a name
 * collision the operator has to resolve on the host.
 */
export const PROJECT_PROVISIONING_STATUSES = ['none', 'pending', 'provisioned', 'failed'] as const;
export type ProjectProvisioningStatus = (typeof PROJECT_PROVISIONING_STATUSES)[number];

/**
 * HTTPS issuance status for a provisioned instance (ADR-040).
 *
 * `none` — not attempted: HTTPS is disabled on this deployment
 * (PROJECT_HTTPS_ENABLED=false), or the project is scaffold-only.
 * `pending` — certbot is running or was queued. `issued` — certbot completed
 * and the Nginx vhost now terminates TLS. `failed` — certbot ran and did not
 * succeed; the instance is still reachable over plain HTTP and
 * provisioningUrl keeps its http:// form.
 */
export const PROJECT_HTTPS_STATUSES = ['none', 'pending', 'issued', 'failed'] as const;
export type ProjectHttpsStatus = (typeof PROJECT_HTTPS_STATUSES)[number];

/**
 * Target environment kinds (ADR-021).
 *
 * In Odoo.sh an environment is a branch: production, one or more staging branches,
 * and development branches. The kind is what the platform reasons about, because
 * `production` is refused as a task target and the other two are not.
 */
export const ENVIRONMENT_KINDS = ['production', 'staging', 'development'] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];

/** Kinds a task may target. Production is absent deliberately. */
export const TARGETABLE_ENVIRONMENT_KINDS: readonly EnvironmentKind[] = [
  'staging',
  'development',
];

/**
 * What a stored credential is.
 *
 * A fact about the record rather than something inferred from the remote URL: an
 * Odoo.sh project is reached over SSH with a key, a GitHub project over HTTPS with
 * a token, and guessing from the URL would be one more thing to get wrong.
 */
export const CREDENTIAL_KINDS = ['token', 'ssh_key'] as const;

/**
 * How a project's git remote is reached (ADR-059).
 *
 * A project-level choice rather than a property inferred from the URL, because
 * the two transports need different credentials and a mismatch fails in a way
 * that names nothing the operator did: an HTTPS remote with only an SSH key
 * registered makes `git push` prompt for a username, and the worker has no
 * terminal to answer on. `auto` is the URL's own scheme, which is what every
 * project did before this setting existed.
 */
export const GIT_TRANSPORTS = ['auto', 'ssh', 'https'] as const;
export type GitTransport = (typeof GIT_TRANSPORTS)[number];

/**
 * The model providers this deployment may configure (ADR-023).
 *
 * `openai-compatible` is one entry rather than several because that is what it
 * is: any endpoint speaking the OpenAI wire format, which covers OpenAI itself,
 * Groq, OpenRouter, Together and a self-hosted vLLM equally. Naming each vendor
 * would imply the platform knows something about them that it does not.
 */
/**
 * Routing strategies a combo can use (ADR-056).
 *
 * failover    — try members in order; move to the next only on failure
 * round_robin — distribute requests evenly in turn (Redis counter)
 * random      — pick a member at random each request
 * least_load  — pick the member with the fewest in-flight requests (Redis counter)
 */
export const COMBO_STRATEGIES = [
  'failover',
  'round_robin',
  'random',
  'least_load',
] as const;
export type ComboStrategy = (typeof COMBO_STRATEGIES)[number];

export const MODEL_PROVIDER_IDS = [
  'mock',
  'anthropic',
  'openai-compatible',
  // A Claude subscription signed in through OAuth rather than an API key. Stored
  // like any other row, but only ever created by the sign-in flow, never by the
  // add-provider form, because its credential is a token pair and not a key.
  'claude-oauth',
  'codex-oauth',
] as const;
export type ModelProviderId = (typeof MODEL_PROVIDER_IDS)[number];

/** Providers whose credential comes from an OAuth sign-in rather than a pasted key. */
export const OAUTH_MODEL_PROVIDERS: readonly ModelProviderId[] = [
  'claude-oauth',
  'codex-oauth',
];

export function isOAuthProvider(providerId: string): boolean {
  return (OAUTH_MODEL_PROVIDERS as readonly string[]).includes(providerId);
}

/** Providers that call out and therefore need an API key. Mock needs none. */
export const MODEL_PROVIDERS_REQUIRING_KEY: readonly ModelProviderId[] = [
  'anthropic',
  'openai-compatible',
];
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/**
 * Ready-made configurations, offered in the portal (ADR-023 extended).
 *
 * Presets fill a form; they are not provider kinds, and every one of them stores
 * as an existing MODEL_PROVIDER_ID. The value of naming them is the two fields
 * nobody can guess: which base URL an endpoint uses, and whether it enforces a
 * JSON schema itself.
 *
 * 9router and Hermes share one entry because on the deployment this was written
 * for they are the same process, serving http://127.0.0.1:20128/v1 (ADR-023).
 * Two entries with an identical URL would suggest a difference that is not there.
 */
export const MODEL_PROVIDER_PRESETS = [
  {
    id: 'hermes',
    label: 'Hermes (Claude engine)',
    providerId: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:20128/v1',
    model: 'cc/claude-sonnet-5',
    // Claude through the gateway enforces the plan's JSON schema itself
    // (response_format: json_schema), so structured outputs stay on. Verified
    // against the live gateway returning clean JSON with no reasoning wrapper.
    structuredOutputs: true,
    detail:
      'Claude as the agent engine, through the local gateway. Set this as priority 1 and ' +
      'add a second provider below it as the maintenance fallback.',
  },
  {
    id: 'local-gateway',
    label: 'Local gateway (9router / Hermes)',
    providerId: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:20128/v1',
    model: '',
    structuredOutputs: true,
    detail: 'A gateway on this machine. Load its model list rather than guessing a name.',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    // DeepSeek rejects response_format json_schema and accepts only json_object.
    structuredOutputs: false,
    detail: 'Enforces JSON objects rather than schemas, so schema checking falls to the SDK.',
  },
  {
    id: 'qwen',
    label: 'Qwen (Alibaba Model Studio)',
    providerId: 'openai-compatible',
    // International endpoint, as 9router's "Alibaba Studio" entry uses. The mainland
    // China endpoint is a different host and a different key; change the URL for it.
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    // Left empty on purpose: model names change faster than this list. Load the list
    // from the endpoint once the key is entered.
    model: '',
    // Not verified against the live endpoint. False is the safe setting: the SDK then
    // validates the plan schema itself instead of relying on the provider to.
    structuredOutputs: false,
    detail:
      'Qwen models through Alibaba Model Studio (pay-as-you-go key). Not the Coding or ' +
      'Token Plan subscription, which use other hosts and keys. Load the model list after ' +
      'entering the key.',
  },
  {
    id: 'kimi',
    label: 'Kimi (Moonshot)',
    providerId: 'openai-compatible',
    // Moonshot open platform. 9router's "kimi" entry is the Kimi Code subscription
    // (api.kimi.com/coding), which is a different product and is not used here.
    baseUrl: 'https://api.moonshot.ai/v1',
    model: '',
    // Not verified against the live endpoint; see the note on Qwen.
    structuredOutputs: false,
    detail:
      'Kimi models through the Moonshot open platform (API key from platform.moonshot.ai). ' +
      'Load the model list after entering the key.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    providerId: 'openai-compatible',
    // The OpenAI-compatible surface Google offers, so the SDK path is unchanged. 9router calls
    // the native Gemini API instead, which Cartenz does not need.
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: '',
    // Not verified against the live endpoint; see the note on Qwen.
    structuredOutputs: false,
    detail:
      'Gemini through the OpenAI-compatible endpoint Google provides (API key from Google ' +
      'AI Studio). Load the model list after entering the key.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    structuredOutputs: true,
    detail: 'OpenAI directly.',
  },
  {
    id: 'groq',
    label: 'Groq',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    structuredOutputs: true,
    detail: 'Open-weight models, served fast.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic direct',
    providerId: 'anthropic',
    baseUrl: '',
    model: 'claude-sonnet-4-5',
    structuredOutputs: true,
    detail: 'Claude models, called directly rather than through a gateway.',
  },
] as const;

/**
 * Hosts that mean "this machine", where plain http carries no network risk and a
 * gateway may legitimately require no key (ADR-023).
 *
 * Defined once and shared, because the transport rule and the credential rule ask
 * the same question and must not answer it differently.
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(value).hostname);
  } catch {
    return false;
  }
}
