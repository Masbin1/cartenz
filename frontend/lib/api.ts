import type {
  AgentCapabilities,
  AiOfficeActivityItem,
  AiOfficeAttentionItem,
  AiOfficeBoard,
  AiOfficeQueue,
  NotificationPreferences,
  AgentSession,
  AuditLogEntry,
  AuthTokens,
  CurrentUser,
  EnvironmentKind,
  SetupConfigurationItem,
  SetupGap,
  SetupPlanRecommendation,
  GitCredential,
  GitCredentialList,
  GitTransport,
  ClaudeModelCatalogue,
  ClaudeSignInStart,
  CodexSignInStart,
  ModelProviderId,
  AvailableModels,
  BranchInstance,
  BranchInstanceCapabilities,
  DatabaseRestore,
  DailyUsagePoint,
  ProjectUsageRow,
  TaskUsageRow,
  UsageSummary,
  ModelComboRow,
  ModelProviderList,
  ModelProviderRow,
  ModelProviderTestResult,
  OdooVersionRepository,
  PendingAccessRequest,
  PendingApprovalSummary,
  ProjectAccessMember,
  BackupSummary,
  DeployWebhook,
  EstateOverview,
  ProjectLog,
  BrowserInput,
  BrowserSessionState,
  CheckoutStatus,
  CheckoutSyncResult,
  ProjectDetail,
  ProjectDocument,
  ProjectDocumentDetail,
  ProjectGitAccess,
  OdooSettings,
  ProjectEnvironment,
  ProjectPreviewState,
  ProjectSummary,
  PreviewSummary,
  TaskDetail,
  TaskDiff,
  TaskEvent,
  TaskKind,
  TaskSummary,
  UserRegion,
  UserRow,
} from './types';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
const BASE = `${API_URL}/api/v1`;

const ACCESS_TOKEN_KEY = 'linkederp.accessToken';
const REFRESH_TOKEN_KEY = 'linkederp.refreshToken';
const EXPIRY_KEY = 'linkederp.sessionExpiry';
/**
 * Proof this browser passed a sign-in code (ADR-072 addendum 4). Kept apart
 * from the session and not cleared on sign-out: it is what lets the next
 * sign-in skip the code. A password change makes it worthless server-side.
 */
const DEVICE_TOKEN_KEY = 'linkederp.deviceToken';

export const deviceTokenStore = {
  get: (): string | undefined =>
    typeof window === 'undefined' ? undefined : (window.localStorage.getItem(DEVICE_TOKEN_KEY) ?? undefined),
  set: (token: string) => window.localStorage.setItem(DEVICE_TOKEN_KEY, token),
};

/**
 * How long a session survives without being used, in the browser.
 *
 * A sliding window, not an absolute one: every token write pushes the deadline
 * out, and the deadline is only reached after this much *inactivity*. The
 * server's refresh token lives longer (`JWT_REFRESH_TTL`), so the browser is
 * what decides an idle session is over - a deployment that wants a different
 * window sets the refresh TTL and this together.
 */
const SESSION_IDLE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Token storage.
 *
 * localStorage rather than sessionStorage: sessionStorage is cleared when the
 * tab closes, so an operator who closed a tab came back to a sign-in page while
 * the server still held a valid 30-day refresh token for them. The session is
 * bounded here instead - by an explicit deadline, so the token a shared or
 * unattended machine holds still expires, which is what sessionStorage was
 * standing in for.
 */
export const tokenStore = {
  get access(): string | null {
    if (typeof window === 'undefined') return null;
    if (this.expired) {
      this.clear();
      return null;
    }
    return window.localStorage.getItem(ACCESS_TOKEN_KEY);
  },
  get refresh(): string | null {
    if (typeof window === 'undefined') return null;
    if (this.expired) {
      this.clear();
      return null;
    }
    return window.localStorage.getItem(REFRESH_TOKEN_KEY);
  },
  /** True when a stored session exists but its idle window has passed. */
  get expired(): boolean {
    if (typeof window === 'undefined') return false;
    const raw = window.localStorage.getItem(EXPIRY_KEY);
    if (!raw) return false;
    const deadline = Number(raw);
    return Number.isFinite(deadline) && Date.now() >= deadline;
  },
  set(tokens: { accessToken: string; refreshToken: string }): void {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(ACCESS_TOKEN_KEY, tokens.accessToken);
    window.localStorage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken);
    window.localStorage.setItem(EXPIRY_KEY, String(Date.now() + SESSION_IDLE_WINDOW_MS));
  },
  clear(): void {
    if (typeof window === 'undefined') return;
    window.localStorage.removeItem(ACCESS_TOKEN_KEY);
    window.localStorage.removeItem(REFRESH_TOKEN_KEY);
    window.localStorage.removeItem(EXPIRY_KEY);
  },
};

/** An error carrying the API's status and message, for display. */
/** A one-time link, and whether it was mailed (false when mail is off or failed). */
export interface InvitationLink {
  readonly url: string;
  readonly mailed: boolean;
}

/** Mail settings as the portal sees them; the password itself never leaves the server. */
export interface MailSettings {
  readonly smtpHost: string | null;
  readonly smtpPort: number | null;
  readonly smtpSecure: boolean;
  readonly smtpUser: string | null;
  readonly hasPassword: boolean;
  readonly mailFrom: string | null;
  readonly portalUrl: string | null;
  readonly smtpFromEnvironment: boolean;
  readonly mailEnabled: boolean;
  readonly effectivePortalUrl: string | null;
}

export interface Organization {
  readonly name: string;
  readonly allowedDomains: string[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly correlationId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Set for the auth endpoints, which must not attempt a token refresh. */
  skipRefresh?: boolean;
}

/**
 * Single request path for the whole portal.
 *
 * A 401 triggers one refresh attempt and one retry. Concentrating that here
 * means no page has to think about token expiry, and a shared promise prevents a
 * page that fires several requests at once from starting several refreshes -
 * which would fail, because refresh tokens are single-use.
 */
let refreshInFlight: Promise<boolean> | null = null;

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = tokenStore.access;
    if (token) headers.Authorization = `Bearer ${token}`;

    return fetch(`${BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
    });
  };

  let response = await send();

  if (response.status === 401 && !options.skipRefresh && tokenStore.refresh) {
    refreshInFlight = refreshInFlight ?? attemptRefresh();
    const refreshed = await refreshInFlight;
    refreshInFlight = null;
    if (refreshed) response = await send();
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const payload = text.length > 0 ? safeParse(text) : null;

  if (!response.ok) {
    const message =
      (payload as { message?: string } | null)?.message ??
      `The request failed with status ${response.status}.`;
    throw new ApiError(
      response.status,
      message,
      (payload as { correlationId?: string } | null)?.correlationId,
    );
  }

  return payload as T;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Uploads one file as multipart/form-data and parses the JSON response.
 *
 * Separate from `request` because a FormData body must not carry a JSON
 * Content-Type, and the browser sets the multipart boundary itself. The token
 * and refresh handling mirror `request`.
 */
async function uploadRequest<T>(
  path: string,
  file: File,
  options: { field?: string; fields?: Record<string, string> } = {},
): Promise<T> {
  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = {};
    const token = tokenStore.access;
    if (token) headers.Authorization = `Bearer ${token}`;

    // The text fields go first: multer stops reading text fields once the file
    // has been read, so a field sent after it would be lost.
    const form = new FormData();
    for (const [name, value] of Object.entries(options.fields ?? {})) form.append(name, value);
    form.append(options.field ?? 'file', file, file.name);

    return fetch(`${BASE}${path}`, {
      method: 'POST',
      headers,
      body: form,
      cache: 'no-store',
    });
  };

  let response = await send();

  if (response.status === 401 && tokenStore.refresh) {
    refreshInFlight = refreshInFlight ?? attemptRefresh();
    const refreshed = await refreshInFlight;
    refreshInFlight = null;
    if (refreshed) response = await send();
  }

  const text = await response.text();
  const payload = text.length > 0 ? safeParse(text) : null;

  if (!response.ok) {
    const message =
      (payload as { message?: string } | null)?.message ??
      `The upload failed with status ${response.status}.`;
    throw new ApiError(
      response.status,
      message,
      (payload as { correlationId?: string } | null)?.correlationId,
    );
  }

  return payload as T;
}

/**
 * Sends one binary chunk (application/octet-stream) and parses the JSON
 * response. Token and refresh handling mirror `request`.
 */
async function binaryRequest<T>(path: string, body: Blob): Promise<T> {
  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    const token = tokenStore.access;
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${BASE}${path}`, { method: 'PUT', headers, body, cache: 'no-store' });
  };

  let response = await send();
  if (response.status === 401 && tokenStore.refresh) {
    refreshInFlight = refreshInFlight ?? attemptRefresh();
    const refreshed = await refreshInFlight;
    refreshInFlight = null;
    if (refreshed) response = await send();
  }

  const text = await response.text();
  const payload = text.length > 0 ? safeParse(text) : null;
  if (!response.ok) {
    const message =
      (payload as { message?: string } | null)?.message ??
      `The upload failed with status ${response.status}.`;
    throw new ApiError(
      response.status,
      message,
      (payload as { correlationId?: string } | null)?.correlationId,
    );
  }
  return payload as T;
}

async function attemptRefresh(): Promise<boolean> {
  const refreshToken = tokenStore.refresh;
  if (!refreshToken) return false;

  try {
    const response = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!response.ok) {
      tokenStore.clear();
      return false;
    }
    const tokens = (await response.json()) as AuthTokens;
    tokenStore.set(tokens);
    return true;
  } catch {
    tokenStore.clear();
    return false;
  }
}

/**
 * The API surface, grouped by resource. Every call the portal makes appears
 * here, so the set of endpoints the front end depends on is enumerable.
 */
export const api = {
  auth: {
    /** Tokens for the first account; `pending` for everyone after, until the emailed link is used. */
    register: (body: {
      email: string;
      password?: string;
      name: string;
      region: string;
    }) =>
      request<AuthTokens | { pending: true }>('/auth/register', { method: 'POST', body, skipRefresh: true }),

    /** Tokens, or a challenge when this browser must type a mailed code first. */
    login: (body: { email: string; password: string; deviceToken?: string }) =>
      request<AuthTokens | { otpRequired: true; challenge: string }>('/auth/login', {
        method: 'POST',
        body,
        skipRefresh: true,
      }),

    /** The second step of sign-in: the 6-digit code mailed for a challenge. */
    verifyLogin: (challenge: string, code: string) =>
      request<AuthTokens>('/auth/login/verify', {
        method: 'POST',
        body: { challenge, code },
        skipRefresh: true,
      }),

    /** Mails a new sign-in code (at most once per two minutes); use the challenge it returns. */
    resendLogin: (challenge: string) =>
      request<{ challenge: string }>('/auth/login/resend', {
        method: 'POST',
        body: { challenge },
        skipRefresh: true,
      }),

    logout: (refreshToken: string | null) =>
      request<void>('/auth/logout', {
        method: 'POST',
        body: refreshToken ? { refreshToken } : {},
      }),

    /** Whether sign-up is open, and whether the next account is the first, admin, one (ADR-072). */
    registration: () =>
      request<{ open: boolean; firstAccount: boolean; mailEnabled: boolean }>('/auth/registration', {
        skipRefresh: true,
      }),

    /** Mails a reset link when the address has an account; answers the same either way. */
    forgotPassword: (email: string) =>
      request<{ accepted: true }>('/auth/forgot-password', {
        method: 'POST',
        body: { email },
        skipRefresh: true,
      }),

    /** Sets a password from an invitation or reset link. */
    setPassword: (token: string, newPassword: string) =>
      request<{ set: true }>('/auth/set-password', {
        method: 'POST',
        body: { token, newPassword },
        skipRefresh: true,
      }),

    /** Change your own password. Every other session is revoked on success. */
    changePassword: (body: { currentPassword: string; newPassword: string }) =>
      request<{ changed: true }>('/auth/change-password', { method: 'POST', body }),
  },

  users: {
    me: () => request<CurrentUser>('/users/me'),
    list: () => request<UserRow[]>('/users'),
    /** Creates the account and issues its invitation link (ADR-072). */
    create: (body: { email: string; name: string; region: UserRegion; isAdmin?: boolean }) =>
      request<UserRow & { invitation: InvitationLink }>('/users', { method: 'POST', body }),

    /** A fresh invitation or reset link; earlier unused ones of that kind stop working. */
    issueLink: (userId: string, purpose: 'invite' | 'reset') =>
      request<InvitationLink>(`/users/${userId}/link`, { method: 'POST', body: { purpose } }),
    update: (
      userId: string,
      body: {
        region?: UserRegion;
        isAdmin?: boolean;
        isActive?: boolean;
        isSuperuser?: boolean;
        name?: string;
      },
    ) => request<UserRow>(`/users/${userId}`, { method: 'PATCH', body }),
    remove: (userId: string) => request<{ deleted: true }>(`/users/${userId}`, { method: 'DELETE' }),

    /** Admin sets another account's password; handed over out of band. */
    resetPassword: (userId: string, newPassword: string) =>
      request<{ reset: true }>(`/users/${userId}/reset-password`, {
        method: 'POST',
        body: { newPassword },
      }),
  },

  settings: {
    modelProviders: () => request<ModelProviderList>('/settings/model-providers'),
    combos: () => request<ModelComboRow[]>('/settings/model-providers/combos'),
    createCombo: (body: { name: string; strategy: string; memberRowIds?: string[] }) =>
      request<ModelComboRow>('/settings/model-providers/combos', { method: 'POST', body }),
    updateCombo: (comboId: string, body: { name?: string; strategy?: string; enabled?: boolean }) =>
      request<ModelComboRow>(`/settings/model-providers/combos/${comboId}`, { method: 'PATCH', body }),
    removeCombo: (comboId: string) =>
      request<void>(`/settings/model-providers/combos/${comboId}`, { method: 'DELETE' }),
    addComboMember: (comboId: string, rowId: string, modelId: string) =>
      request<void>(`/settings/model-providers/combos/${comboId}/members`, {
        method: 'POST',
        body: { rowId, modelId },
      }),
    removeComboMember: (comboId: string, rowId: string, modelId: string) =>
      request<void>(`/settings/model-providers/combos/${comboId}/members`, {
        method: 'DELETE',
        body: { rowId, modelId },
      }),
    /** The primary (lowest-priority, enabled) provider. Null when env-fallback. */
    primaryProvider: () =>
      request<{ id: string; label: string; providerId: string; model: string | null } | null>(
        '/settings/model-providers/primary',
      ),
    /** All user-selectable model entries for the workspace dropdown. */
    availableModels: () => request<AvailableModels>('/settings/model-providers/available'),
    setRowSelectable: (rowId: string, userSelectable: boolean, displayLabel?: string | null, allowedModels?: string[]) =>
      request<import('@/lib/types').ModelProviderRow>(
        `/settings/model-providers/${rowId}/selectable`,
        { method: 'PATCH', body: { userSelectable, displayLabel, allowedModels } },
      ),
    setComboSelectable: (comboId: string, userSelectable: boolean, displayLabel?: string | null) =>
      request<ModelComboRow>(
        `/settings/model-providers/combos/${comboId}/selectable`,
        { method: 'PATCH', body: { userSelectable, displayLabel } },
      ),

    /** Outgoing mail and the portal URL (ADR-072). Admin only. Never returns the password. */
    mailSettings: () => request<MailSettings>('/settings/mail-settings'),
    updateMailSettings: (body: {
      smtpHost?: string;
      smtpPort?: number | null;
      smtpSecure?: boolean;
      smtpUser?: string;
      /** Omitted keeps the stored password; empty removes it. */
      smtpPassword?: string;
      mailFrom?: string;
      portalUrl?: string;
    }) => request<MailSettings>('/settings/mail-settings', { method: 'PUT', body }),
    /** Organisation name and the email domains allowed to hold an account. Admin only. */
    organization: () => request<Organization>('/settings/organization'),
    updateOrganization: (body: { name?: string; allowedDomains?: string[] }) =>
      request<Organization>('/settings/organization', { method: 'PUT', body }),

    /** Sends a test email to the signed-in admin with the saved settings. */
    testMail: () => request<{ sent: true }>('/settings/mail-settings/test', { method: 'POST' }),

    /** Where this deployment's Odoo estate lives (ADR-033, ADR-044). */
    odooSettings: () => request<OdooSettings>('/settings/odoo-settings'),
    updateOdooSettings: (body: {
      basePath: string;
      enterprisePath: string;
      projectsRoot: string;
    }) => request<OdooSettings>('/settings/odoo-settings', { method: 'PUT', body }),

    /**
     * The per-version Odoo source catalog (ADR-045). A project created with a
     * cataloged version is generated against that version's own checkout, and
     * its provisioned database is duplicated from the full-installation
     * template built for that version.
     */
    odooVersions: () => request<OdooVersionRepository[]>('/settings/odoo-versions'),

    /**
     * ADR-056: the module picker's catalogue for one version/edition, read
     * live from the host's manifests. `edition` defaults server-side to
     * enterprise when omitted; passed explicitly here so a picker refetch on
     * an edition change always names what it wants.
     */
    odooVersionModules: (version: string, edition: string) =>
      request<{
        version: string;
        edition: string;
        modules: {
          technicalName: string;
          name: string;
          category: string | null;
          isApplication: boolean;
          depends: string[];
        }[];
      }>(`/settings/odoo-versions/${encodeURIComponent(version)}/modules?edition=${encodeURIComponent(edition)}`),
    /** Modules the configured model suggests for a project brief, filtered to the catalogue. */
    recommendOdooModules: (version: string, edition: string, brief: string) =>
      request<{ modules: { technicalName: string; reason: string }[] }>(
        `/settings/odoo-versions/${encodeURIComponent(version)}/modules/recommend`,
        { method: 'POST', body: { edition, brief } },
      ),

    /** ADR-073: a fit-gap setup suggestion for a brief and its chosen modules. */
    recommendOdooSetup: (
      version: string,
      edition: string,
      brief: string,
      modules: string[],
    ) =>
      request<SetupPlanRecommendation>(
        `/settings/odoo-versions/${encodeURIComponent(version)}/setup/recommend`,
        { method: 'POST', body: { edition, brief, modules } },
      ),

    addOdooVersion: (body: {
      version: string;
      basePath: string;
      enterprisePath?: string;
      description?: string;
    }) => request<OdooVersionRepository>('/settings/odoo-versions', { method: 'POST', body }),

    updateOdooVersion: (
      rowId: string,
      body: {
        basePath?: string;
        enterprisePath?: string;
        description?: string;
        isActive?: boolean;
      },
    ) => request<OdooVersionRepository>(`/settings/odoo-versions/${rowId}`, {
      method: 'PATCH',
      body,
    }),

    removeOdooVersion: (rowId: string) =>
      request<void>(`/settings/odoo-versions/${rowId}`, { method: 'DELETE' }),

    /**
     * Adds a provider. `apiKey` is write-only: no endpoint returns it, and there
     * is no response field it could arrive in.
     */
    addModelProvider: (body: {
      label?: string;
      providerId: ModelProviderId;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
      structuredOutputs?: boolean;
      enabled?: boolean;
    }) => request<ModelProviderRow>('/settings/model-providers', { method: 'POST', body }),

    /** The models a Claude subscription serves, so the portal offers a choice. */
    claudeModels: () =>
      request<ClaudeModelCatalogue>('/settings/model-providers/oauth/claude/models'),

    /** Starts connecting a Claude subscription. Returns an address to open, never a token. */
    startClaudeSignIn: () =>
      request<ClaudeSignInStart>('/settings/model-providers/oauth/claude/start', {
        method: 'POST',
      }),

    /** Finishes it with the code the person copied back, and returns the new provider row. */
    completeClaudeSignIn: (body: {
      flowId: string;
      codeInput: string;
      label?: string;
      model?: string;
    }) =>
      request<ModelProviderRow>('/settings/model-providers/oauth/claude/complete', {
        method: 'POST',
        body,
      }),

    /** The models a ChatGPT subscription serves through Codex. */
    codexModels: () =>
      request<ClaudeModelCatalogue>('/settings/model-providers/oauth/codex/models'),

    /** Starts connecting a ChatGPT subscription. Returns an address to open, never a token. */
    startCodexSignIn: () =>
      request<CodexSignInStart>('/settings/model-providers/oauth/codex/start', {
        method: 'POST',
      }),

    /** Finishes it with the address the browser ended on, and returns the new provider row. */
    completeCodexSignIn: (body: {
      flowId: string;
      codeInput: string;
      label?: string;
      model?: string;
    }) =>
      request<ModelProviderRow>('/settings/model-providers/oauth/codex/complete', {
        method: 'POST',
        body,
      }),

    /** Omit `apiKey` to keep the stored key; send an empty string to remove it. */
    updateModelProvider: (
      rowId: string,
      body: {
        label?: string;
        enabled?: boolean;
        providerId?: ModelProviderId;
        model?: string;
        baseUrl?: string;
        apiKey?: string;
        structuredOutputs?: boolean | null;
      },
    ) => request<ModelProviderRow>(`/settings/model-providers/${rowId}`, {
      method: 'PATCH',
      body,
    }),

    removeModelProvider: (rowId: string) =>
      request<void>(`/settings/model-providers/${rowId}`, { method: 'DELETE' }),

    /**
     * PATCH rather than PUT: the API's CORS configuration never allowed PUT, and
     * this call is cross-origin with an Authorization header, so the preflight
     * would block it before it was sent - which presents as reorder doing nothing.
     */
    reorderModelProviders: (order: string[]) =>
      request<ModelProviderList>('/settings/model-providers/order', {
        method: 'PATCH',
        body: { order },
      }),

    testModelProviderRow: (rowId: string) =>
      request<ModelProviderTestResult>(`/settings/model-providers/${rowId}/test`, {
        method: 'POST',
      }),

    testModelProviderChain: () =>
      request<ModelProviderTestResult[]>('/settings/model-providers/test', {
        method: 'POST',
      }),

    /**
     * What models an endpoint serves. Goes through the server because the browser
     * has no key and must not be given one.
     */
    discoverModels: (body: { baseUrl: string; apiKey?: string }) =>
      request<{ models: string[] }>('/settings/model-providers/discover-models', {
        method: 'POST',
        body,
      }),

    /**
     * Git credentials registered once for the whole deployment (ADR-058).
     *
     * Readable by any signed-in account because the project-creation form has to
     * offer the choice; every write is admin-only server-side, so a 403 here
     * means the viewer's role rather than a client bug. No response carries the
     * value — the shape has nowhere to put one.
     */
    gitCredentials: () => request<GitCredentialList>('/settings/git-credentials'),

    addGitCredential: (body: {
      label: string;
      value: string;
      credentialKind?: 'token' | 'ssh_key';
      hosts?: string[];
      isDefault?: boolean;
      note?: string;
    }) => request<GitCredential>('/settings/git-credentials', { method: 'POST', body }),

    updateGitCredential: (
      id: string,
      body: {
        label?: string;
        /** Omitted keeps the stored value: it can never be read back. */
        value?: string;
        credentialKind?: 'token' | 'ssh_key';
        hosts?: string[];
        isDefault?: boolean;
        enabled?: boolean;
        note?: string;
      },
    ) => request<GitCredential>(`/settings/git-credentials/${id}`, { method: 'PATCH', body }),

    removeGitCredential: (id: string) =>
      request<void>(`/settings/git-credentials/${id}`, { method: 'DELETE' }),

    /**
     * Proves a registered credential against a repository and records the
     * outcome. Returns `ok: false` with the reason rather than throwing, because
     * "this key cannot reach that repository" is something the form renders.
     */
    testGitCredential: (id: string, body: { repositoryUrl: string }) =>
      request<{ ok: boolean; branches: string[]; error: string | null }>(
        `/settings/git-credentials/${id}/test`,
        { method: 'POST', body },
      ),

    auditLogs: (limit = 50) => request<AuditLogEntry[]>(`/settings/audit-logs?limit=${limit}`),
  },

  branchInstances: {
    list: (projectId: string) =>
      request<BranchInstance[]>(`/projects/${projectId}/branch-instances`),
    capabilities: (projectId: string) =>
      request<BranchInstanceCapabilities>(`/projects/${projectId}/branch-instances/capabilities`),
    provision: (projectId: string, branch: string) =>
      request<BranchInstance>(`/projects/${projectId}/branch-instances`, {
        method: 'POST',
        body: { branch },
      }),
    start: (projectId: string, instanceId: string) =>
      request<BranchInstance>(`/projects/${projectId}/branch-instances/${instanceId}/start`, {
        method: 'PUT',
      }),
    stop: (projectId: string, instanceId: string) =>
      request<BranchInstance>(`/projects/${projectId}/branch-instances/${instanceId}/stop`, {
        method: 'PUT',
      }),
    remove: (projectId: string, instanceId: string) =>
      request<void>(`/projects/${projectId}/branch-instances/${instanceId}`, {
        method: 'DELETE',
      }),
    revealMasterPassword: (projectId: string, instanceId: string) =>
      request<{ masterPassword: string }>(
        `/projects/${projectId}/branch-instances/${instanceId}/master-password/reveal`,
        { method: 'POST' },
      ),
  },

  /** "Restore database" on a branch instance (admins only). */
  databaseRestores: {
    list: (projectId: string, instanceId: string) =>
      request<{ available: boolean; maxBytes: number; restores: DatabaseRestore[] }>(
        `/projects/${projectId}/branch-instances/${instanceId}/database-restores`,
      ),
    create: (
      projectId: string,
      instanceId: string,
      body: { label?: string; mode?: 'new' | 'replace'; fileName: string; sizeBytes: number },
    ) =>
      request<DatabaseRestore & { chunkBytes: number }>(
        `/projects/${projectId}/branch-instances/${instanceId}/database-restores`,
        { method: 'POST', body },
      ),
    chunk: (projectId: string, restoreId: string, offset: number, chunk: Blob) =>
      binaryRequest<{ receivedBytes: number }>(
        `/projects/${projectId}/database-restores/${restoreId}/chunk?offset=${offset}`,
        chunk,
      ),
    finish: (projectId: string, restoreId: string) =>
      request<DatabaseRestore>(`/projects/${projectId}/database-restores/${restoreId}/finish`, {
        method: 'POST',
      }),
    cancel: (projectId: string, restoreId: string) =>
      request<void>(`/projects/${projectId}/database-restores/${restoreId}`, { method: 'DELETE' }),
  },

  usage: {
    summary: () => request<UsageSummary>('/usage/summary'),
    projects: () => request<ProjectUsageRow[]>('/usage/projects'),
    daily: (days?: number) =>
      request<DailyUsagePoint[]>(`/usage/daily${days ? `?days=${days}` : ''}`),
    tasks: (limit?: number, offset?: number) =>
      request<{ rows: TaskUsageRow[]; total: number }>(
        `/usage/tasks?limit=${limit ?? 50}&offset=${offset ?? 0}`,
      ),
  },

  projects: {
    list: (includeArchived = false) =>
      request<ProjectSummary[]>(
        `/projects${includeArchived ? '?includeArchived=true' : ''}`,
      ),

    get: (projectId: string) => request<ProjectDetail>(`/projects/${projectId}`),

    /**
     * Reads a project brief out of a DOCX, PDF or Markdown/text file, for the
     * create form. Stores nothing; the text is returned for review.
     */
    extractBrief: (file: File) =>
      uploadRequest<{
        text: string;
        originalLength: number;
        truncated: boolean;
        filename: string;
      }>('/projects/brief/extract', file),

    /**
     * Reveals the Odoo master password for a provisioned instance (ADR-040).
     * admin/owner only, enforced by the API - a 403 from this call means the
     * viewer's role, not a client bug.
     */
    revealMasterPassword: (projectId: string) =>
      request<{ masterPassword: string }>(`/projects/${projectId}/provisioning-secret`),

    create: (body: {
      region: string;
      name: string;
      description?: string;
      projectType: string;
      odooVersion?: string;
      odooEdition?: string;
      defaultBranch?: string;
      repositoryUrl?: string;
      environmentConfig?: Record<string, unknown>;
      environments?: { name: string; branch: string; kind: EnvironmentKind }[];
      /**
       * ADR-050/ADR-054: the customer's own odoo.sh/on-premise instance this
       * connect points at, so a restore can later reach its database manager.
       * Distinct from `repositoryUrl`, which is the git remote the platform
       * pulls from.
       */
      projectUrl?: string;
      projectDatabase?: string;
      isOdoosh?: boolean;
    }) => request<ProjectDetail>('/projects', { method: 'POST', body }),

    createWithAi: (body: {
      region: string;
      name: string;
      odooVersion: string;
      odooEdition?: string;
      description: string;
      modules?: string[];
      /** ADR-073: the configuration accepted on the fit-gap review. */
      setupConfiguration?: SetupConfigurationItem[];
      /** ADR-073: gaps accepted on review; they become REQ-NNN requirements. */
      setupGaps?: SetupGap[];
      /**
       * Where the project runs. Omitted means on this host (Cartenz provisions
       * it); `odoo_online` records the project and its signup plan for a
       * database the operator creates at odoo.com/trial, then connects.
       */
      hosting?: 'on_host' | 'odoo_online' | 'odoo_sh';
      odooOnline?: {
        companyName: string;
        adminEmail: string;
        subdomain: string;
        countryCode: string;
        apps: string[];
        fullName?: string;
        phone?: string;
        lang?: string;
        companySize?: string;
        plan?: string;
      };
      /** The Odoo.sh deploy plan (ADR-071); required when `hosting` is `odoo_sh`. */
      odooSh?: { owner: string; repositoryName: string; region: string };
    }) => request<ProjectDetail>('/projects/ai', { method: 'POST', body }),

    /** The branches a repository advertises, before the project exists. */
    remoteBranchesFor: (body: {
      repositoryUrl: string;
      /**
       * Optional. A private repository cannot be probed without one, and there is
       * no connection yet to hold a credential (ADR-021). Used for this single
       * `ls-remote` and not stored.
       */
      credential?: string;
      credentialKind?: 'token' | 'ssh_key';
      sshHostKey?: string;
      /** A registered credential to resolve server-side (ADR-058). */
      credentialId?: string;
    }) =>
      request<{ branches: string[]; credentialLabel: string | null }>(
        '/projects/remote-branches',
        { method: 'POST', body },
      ),

    /** The folders an on-premise project may be pointed at. */
    onPremiseLocations: () =>
      request<{
        root: string | null;
        folders: { name: string; path: string; isGitRepository: boolean }[];
      }>('/projects/on-premise-locations'),

    /**
     * Proves an Odoo Online API key works, before the project exists.
     *
     * Call this before `create()` for an Odoo Online connect: it creates and
     * stores nothing, so a bad URL/login/key is a form error with no project
     * left behind — the gap this closes is `create()` succeeding and then
     * `createConnection()` failing, which used to leave an orphaned project
     * whose name was then stuck on a later retry.
     */
    verifyOdooOnlineConnection: (body: {
      url: string;
      login: string;
      db?: string;
      apiKey: string;
    }) =>
      request<{ url: string; db: string; login: string }>('/projects/odoo-online/verify', {
        method: 'POST',
        body,
      }),

    remoteBranches: (projectId: string) =>
      request<{ branches: string[] }>(`/projects/${projectId}/remote-branches`),

    /**
     * Brings the project's provisioned instance up to date with its repository
     * (ADR-049): the platform runs the project's own branch onto the server,
     * the way odoo.sh deploys a build.
     */
    pull: (projectId: string) =>
      request<{
        ok: boolean;
        commit: string | null;
        branch: string | null;
        message: string;
        durationMs: number;
      }>(`/projects/${projectId}/pull`, { method: 'POST' }),

    /**
     * Promotes the project's `staging` branch onto `main` (ADR-057 §1): the
     * reviewed state becomes the promoted state. On a conflict `staging` wins
     * (`-X theirs`), so this always produces a commit rather than stopping for
     * a human there is nobody to ask.
     */
    mergeToMain: (projectId: string, sourceEnvironmentId?: string) =>
      request<{
        ok: boolean;
        commit: string | null;
        sourceBranch: string | null;
        message: string;
        durationMs: number;
      }>(`/projects/${projectId}/merge-to-main`, {
        method: 'POST',
        body: sourceEnvironmentId ? { sourceEnvironmentId } : {},
      }),

    /**
     * Brings the instance onto `branch`'s tip *and serves it* (ADR-057 §2):
     * pull, `-u all` against the instance's database, restart the unit. Queued
     * — the request returns once the job is on the queue, and the project's
     * own `restart` block is what a caller polls for the outcome.
     */
    restart: (projectId: string, branch: string) =>
      request<{ queued: boolean; technicalName: string; branch: string }>(
        `/projects/${projectId}/restart`,
        { method: 'POST', body: { branch } },
      ),

    /** ADR-073 §5: re-apply the accepted setup plan; idempotent. */
    runDbSetupAgain: (projectId: string) =>
      request<{ queued: boolean; technicalName: string }>(
        `/projects/${projectId}/db-setup`,
        { method: 'POST' },
      ),

    /**
     * A restored copy of a connected odoo.sh project (ADR-067).
     * `restoreBackups` lists the zips an operator has staged on the host and
     * whether this deployment can build one; `restoreFromBackup` queues the
     * build. The project's own `restoredInstance` block is what a caller polls.
     */
    restoreBackups: (projectId: string) =>
      request<{ available: boolean; reason: string | null; backups: string[] }>(
        `/projects/${projectId}/restored-instance/backups`,
      ),

    restoreFromBackup: (projectId: string, backupFile: string) =>
      request<{ queued: boolean; instanceName: string }>(
        `/projects/${projectId}/restored-instance`,
        { method: 'POST', body: { backupFile } },
      ),

    /**
     * A connected project's own instance (ADR-069). `connectedInstanceAvailability`
     * reports whether this deployment can create one (provisioning and HTTPS
     * both on); `createConnectedInstance` queues the creation. The project's own
     * `connectedInstance` block is what a caller polls. `revealConnectedInstanceMasterPassword`
     * is admin/owner only — a 403 means the viewer's role, not a client bug.
     */
    connectedInstanceAvailability: (projectId: string) =>
      request<{ available: boolean; reason: string | null }>(
        `/projects/${projectId}/connected-instance/availability`,
      ),

    createConnectedInstance: (projectId: string) =>
      request<{ queued: boolean; instanceName: string; port: number }>(
        `/projects/${projectId}/connected-instance`,
        { method: 'POST' },
      ),

    revealConnectedInstanceMasterPassword: (projectId: string) =>
      request<{ masterPassword: string }>(
        `/projects/${projectId}/connected-instance/master-password/reveal`,
        { method: 'POST' },
      ),

    /**
     * The ephemeral preview instance (ADR-052): a short-lived running Odoo built
     * from a task's retained draft, so a reviewer sees the real UI before
     * approving. `preview` reads the live one, `startPreview` builds it,
     * `stopPreview` tears it down early.
     */
    preview: (projectId: string) =>
      request<ProjectPreviewState>(`/projects/${projectId}/preview`),

    startPreview: (projectId: string, taskId: string) =>
      request<{ preview: PreviewSummary | null; message: string }>(
        `/projects/${projectId}/preview`,
        { method: 'POST', body: { taskId } },
      ),

    stopPreview: (projectId: string) =>
      request<{ stopped: boolean; message: string }>(`/projects/${projectId}/preview`, {
        method: 'DELETE',
      }),

    /** The in-portal Odoo Online browser (ADR-087): a server-side session a person signs in to. */
    browser: (projectId: string) => request<BrowserSessionState>(`/projects/${projectId}/browser`),

    openBrowser: (projectId: string) =>
      request<BrowserSessionState>(`/projects/${projectId}/browser`, { method: 'POST' }),

    browserInput: (projectId: string, body: BrowserInput) =>
      request<{ url: string }>(`/projects/${projectId}/browser/input`, { method: 'POST', body }),

    closeBrowser: (projectId: string) =>
      request<void>(`/projects/${projectId}/browser`, { method: 'DELETE' }),

    /**
     * The per-client backups (ADR-054): a restorable snapshot of the instance's
     * database, filestore and addons repository. `backups` reads what exists and
     * whether this deployment can take one; `runBackup` takes one on request.
     */
    backups: (projectId: string) =>
      request<{ available: boolean; reason: string | null; backups: BackupSummary[] }>(
        `/projects/${projectId}/backups`,
      ),

    runBackup: (projectId: string) =>
      request<{ backup: BackupSummary | null; message: string }>(
        `/projects/${projectId}/backups`,
        { method: 'POST' },
      ),

    /** The tail of the instance's Odoo log (ADR-096 §7); at most 2,000 lines. */
    logs: (projectId: string, lines = 500) =>
      request<ProjectLog>(`/projects/${projectId}/logs?lines=${lines}`),

    /**
     * The GitHub deploy webhook (ADR-096 §9). `enableDeployWebhook` creates or
     * rotates it and is the only call that ever returns the secret.
     */
    deployWebhook: (projectId: string) =>
      request<DeployWebhook>(`/projects/${projectId}/deploy-webhook`),

    enableDeployWebhook: (projectId: string) =>
      request<DeployWebhook>(`/projects/${projectId}/deploy-webhook`, { method: 'POST' }),

    disableDeployWebhook: (projectId: string) =>
      request<DeployWebhook>(`/projects/${projectId}/deploy-webhook`, { method: 'DELETE' }),

    /**
     * What is actually installed in the project's own provisioned instance
     * (ADR-056). Read fresh on every call — no cache — so a list fetched right
     * after an install is not stale.
     */
    installedModules: (projectId: string) =>
      request<{
        available: boolean;
        reason: string | null;
        modules: { name: string; state: string }[];
      }>(`/projects/${projectId}/installed-modules`),

    /**
     * The local clone this host keeps for a project (ADR-063). The GET reads
     * disk only, so `behind` is as of the last sync and the page says so; `sync`
     * is the call that reaches the remote.
     */
    checkoutStatus: (projectId: string) =>
      request<CheckoutStatus>(`/projects/${projectId}/checkout`),

    syncCheckout: (projectId: string, branch: string | null) =>
      request<CheckoutSyncResult>(`/projects/${projectId}/checkout/sync`, {
        method: 'POST',
        body: { branch },
      }),

    analyzeCheckout: (projectId: string, branch: string | null) =>
      request<{ branch: string | null; modules: number | null; message: string }>(
        `/projects/${projectId}/checkout/analyze`,
        { method: 'POST', body: { branch } },
      ),

    update: (projectId: string, body: Record<string, unknown>) =>
      request<ProjectDetail>(`/projects/${projectId}`, { method: 'PATCH', body }),

    /**
     * A project's git transport and credential choice (ADR-059). Read on demand
     * rather than off the project detail: it is consulted rarely, and only the
     * settings page cares.
     */
    gitAccess: (projectId: string) =>
      request<ProjectGitAccess>(`/projects/${projectId}/git-access`),

    /**
     * Sets the transport and the credential. Sending `gitCredentialId: null`
     * clears the project's own choice so it falls back to the deployment default
     * again — that is a different intent from leaving the field out, which keeps
     * whatever is stored.
     */
    updateGitAccess: (
      projectId: string,
      body: { gitTransport?: GitTransport; gitCredentialId?: string | null; gitUsername?: string | null },
    ) =>
      request<ProjectGitAccess>(`/projects/${projectId}/git-access`, {
        method: 'PATCH',
        body,
      }),

    updateAgentPermissions: (projectId: string, permissions: Record<string, boolean>) =>
      request<Record<string, boolean>>(`/projects/${projectId}/agent-permissions`, {
        method: 'PATCH',
        body: { permissions },
      }),

    createConnection: (
      projectId: string,
      body: {
        connectionType: string;
        credential?: string;
        /**
         * What the credential is (ADR-021). A token for HTTPS; an SSH private
         * key for an `ssh://` or `git@host:path` remote. Omitted, the server
         * infers it from the repository URL — but sending it explicitly keeps
         * the two from disagreeing when both are known here.
         */
        credentialKind?: 'token' | 'ssh_key';
        sshHostKey?: string;
        /**
         * A credential registered in deployment settings (ADR-058) to attach
         * instead of supplying `credential` again. The server stores that
         * credential's existing secret reference, so rotating it reaches this
         * project without editing it.
         */
        credentialId?: string;
        metadata?: Record<string, unknown>;
      },
    ) => request<ProjectConnectionResponse>(`/projects/${projectId}/connections`, {
      method: 'POST',
      body,
    }),

    /** Links an assisted Odoo.sh project to the repository Odoo.sh created (ADR-071). */
    connectOdooSh: (projectId: string, body: { credentialId?: string }) =>
      request<{ repository: string; url: string; defaultBranch: string; createdBranch: boolean }>(
        `/projects/${projectId}/odoo-sh/connect`,
        { method: 'POST', body },
      ),

    deleteConnection: (projectId: string, connectionId: string) =>
      request<void>(`/projects/${projectId}/connections/${connectionId}`, { method: 'DELETE' }),

    /**
     * Updates an Odoo Online connection's url, login, db and/or API key.
     *
     * Every field is optional — send only what changed. The server re-verifies
     * the full resulting set (not just the changed field) against the live
     * instance before saving, so a typo or a revoked key surfaces here rather
     * than at the next task's first read.
     */
    updateOdooOnlineConnection: (
      projectId: string,
      connectionId: string,
      body: { url?: string; login?: string; db?: string; apiKey?: string },
    ) =>
      request<ProjectConnectionResponse>(
        `/projects/${projectId}/connections/${connectionId}/odoo-online`,
        { method: 'PATCH', body },
      ),

    environments: (projectId: string) =>
      request<ProjectEnvironment[]>(`/projects/${projectId}/environments`),

    /** Sets or clears the URL an environment is served at (admin). */
    updateEnvironment: (projectId: string, environmentId: string, body: { url: string | null }) =>
      request<ProjectEnvironment[]>(`/projects/${projectId}/environments/${environmentId}`, {
        method: 'PATCH',
        body,
      }),

    addEnvironment: (
      projectId: string,
      body: { name: string; branch: string; kind: EnvironmentKind; url?: string },
    ) => request<ProjectEnvironment>(`/projects/${projectId}/environments`, {
      method: 'POST',
      body,
    }),

    setDefaultEnvironment: (projectId: string, environmentId: string) =>
      request<ProjectEnvironment[]>(
        `/projects/${projectId}/environments/${environmentId}/default`,
        { method: 'PATCH' },
      ),

    /**
     * Archives a project. Reversible, and what "remove it from my list" usually
     * means. The response says which of the two happened, so the caller does not
     * have to infer it from the verb.
     */
    archive: (projectId: string) =>
      request<{ archived: boolean; message: string }>(`/projects/${projectId}`, {
        method: 'DELETE',
      }),

    restore: (projectId: string) =>
      request<ProjectDetail>(`/projects/${projectId}/restore`, { method: 'POST' }),

    /**
     * Deletes a project and everything it owns, permanently. `confirmName` must be
     * the project's exact name; the server refuses anything else.
     *
     * The GitHub repository this platform created is deleted with it (ADR-076)
     * unless `keepRepository` is true. A repository this platform did not create
     * is never deleted.
     */
    destroy: (projectId: string, confirmName: string, keepRepository = false) =>
      request<{
        deleted: boolean;
        projectName: string;
        tasksDeleted: number;
        secretsDestroyed: number;
        workspacesDiscarded: number;
        githubRepository?: {
          deletion: 'deleted' | 'absent' | 'skipped' | 'failed';
          repository: string | null;
          message: string;
        };
      }>(`/projects/${projectId}/permanent`, {
        method: 'DELETE',
        body: { confirmName, ...(keepRepository ? { keepRepository: true } : {}) },
      }),
  },

  /** Per-project access: who may open a project, and requests to (ADR-043). */
  access: {
    members: (projectId: string) =>
      request<ProjectAccessMember[]>(`/projects/${projectId}/members`),

    grant: (projectId: string, userId: string) =>
      request<{ granted: boolean }>(`/projects/${projectId}/members`, {
        method: 'POST',
        body: { userId },
      }),

    revoke: (projectId: string, userId: string) =>
      request<void>(`/projects/${projectId}/members/${userId}`, { method: 'DELETE' }),

    requestAccess: (projectId: string, reason?: string) =>
      request<{ id: string }>(`/projects/${projectId}/access-requests`, {
        method: 'POST',
        body: { reason },
      }),

    pendingRequests: () => request<PendingAccessRequest[]>('/access-requests'),

    decide: (
      projectId: string,
      requestId: string,
      decision: 'approved' | 'rejected',
      note?: string,
    ) =>
      request<{ decision: string }>(`/projects/${projectId}/access-requests/${requestId}`, {
        method: 'PATCH',
        body: { decision, note },
      }),
  },

  tasks: {
    /**
     * A conversation that carries an Odoo module (.zip), which the agent reads and
     * reports on (ADR-098). Odoo Online projects only; nothing is written.
     */
    createWithModule: (
      projectId: string,
      file: File,
      fields: { prompt?: string; sessionId?: string; environmentId?: string },
    ) =>
      uploadRequest<{ task_id: string; id: string; status: string; sessionId: string }>(
        `/projects/${projectId}/tasks/module`,
        file,
        {
          field: 'module',
          fields: Object.fromEntries(
            Object.entries(fields).filter((entry): entry is [string, string] => Boolean(entry[1])),
          ),
        },
      ),

    listForProject: (projectId: string) =>
      request<TaskSummary[]>(`/projects/${projectId}/tasks`),

    /**
     * The requests of one conversation, oldest first (ADR-046). This is what
     * the workspace renders as a thread when a session is opened.
     */
    listForSession: (projectId: string, sessionId: string) =>
      request<TaskSummary[]>(
        `/projects/${projectId}/tasks?sessionId=${encodeURIComponent(sessionId)}`,
      ),

    create: (
      projectId: string,
      body: {
        prompt: string;
        sessionId?: string;
        environmentId?: string;
        kind?: TaskKind;
        documentIds?: string[];
        modelEntryId?: string;
        modelEntryKind?: 'row' | 'combo';
        modelOverride?: string;
      },
    ) =>
      request<{ task_id: string; id: string; status: string; sessionId: string }>(
        `/projects/${projectId}/tasks`,
        { method: 'POST', body },
      ),

    get: (taskId: string) => request<TaskDetail>(`/tasks/${taskId}`),

    /**
     * The unified diff. On its own call rather than in the task detail, because a
     * patch can be a quarter of a megabyte and the detail is re-fetched on every
     * realtime event.
     */
    diff: (taskId: string) => request<TaskDiff>(`/tasks/${taskId}/diff`),

    events: (taskId: string) =>
      request<
        {
          id: string;
          sequence: number;
          eventType: string;
          status: string;
          message: string;
          payload: Record<string, unknown> | null;
          createdAt: string;
        }[]
      >(`/tasks/${taskId}/events`),

    cancel: (taskId: string, reason?: string) =>
      request<{ id: string; status: string }>(`/tasks/${taskId}/cancel`, {
        method: 'POST',
        body: reason ? { reason } : {},
      }),

    sessions: (projectId: string, environmentId?: string) =>
      request<AgentSession[]>(
        `/projects/${projectId}/sessions${environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : ''}`,
      ),
  },

  documents: {
    list: (projectId: string) =>
      request<ProjectDocument[]>(`/projects/${projectId}/documents`),

    read: (projectId: string, documentId: string) =>
      request<ProjectDocumentDetail>(`/projects/${projectId}/documents/${documentId}`),

    upload: (projectId: string, file: File) =>
      uploadRequest<ProjectDocument>(`/projects/${projectId}/documents`, file),

    remove: (projectId: string, documentId: string) =>
      request<{ id: string }>(`/projects/${projectId}/documents/${documentId}`, {
        method: 'DELETE',
      }),
  },

  approvals: {
    pending: () => request<PendingApprovalSummary[]>('/approvals'),

    decide: (taskId: string, decision: 'approved' | 'rejected', note?: string) =>
      request<{ id: string; action: string; status: string }>(`/tasks/${taskId}/approve`, {
        method: 'POST',
        body: note ? { decision, note } : { decision },
      }),
  },

  agent: {
    capabilities: () => request<AgentCapabilities>('/agent/capabilities'),
  },

  aiOffice: {
    board: () => request<AiOfficeBoard>('/ai-office/board'),
    attention: () => request<AiOfficeAttentionItem[]>('/ai-office/attention'),
    queue: () => request<AiOfficeQueue>('/ai-office/queue'),
    activity: (query: { before?: string; limit?: number } = {}) => {
      const params = new URLSearchParams();
      if (query.before) params.set('before', query.before);
      if (query.limit) params.set('limit', String(query.limit));
      const suffix = params.toString();
      return request<AiOfficeActivityItem[]>(`/ai-office/activity${suffix ? `?${suffix}` : ''}`);
    },
  },

  notifications: {
    /** Whether the deployment has push configured, and the key to subscribe with. */
    config: () => request<{ enabled: boolean; publicKey: string | null }>('/notifications/config'),

    subscribe: (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
      request<void>('/notifications/subscriptions', { method: 'POST', body: subscription }),

    unsubscribe: (endpoint: string) =>
      request<void>('/notifications/subscriptions', { method: 'DELETE', body: { endpoint } }),

    subscriptionCount: () => request<{ count: number }>('/notifications/subscriptions'),

    preferences: () => request<NotificationPreferences>('/notifications/preferences'),

    updatePreferences: (body: Partial<NotificationPreferences>) =>
      request<NotificationPreferences>('/notifications/preferences', { method: 'PUT', body }),

    test: () => request<{ sent: number }>('/notifications/test', { method: 'POST' }),
  },

  /** The administrators' view of the provisioned estate (ADR-096 §6). */
  estate: {
    overview: () => request<EstateOverview>('/estate'),
  },

  health: {
    ready: () =>
      request<{ status: string; checks: Record<string, string> }>('/health/ready', {
        skipRefresh: true,
      }),
  },
};

interface ProjectConnectionResponse {
  id: string;
  connectionType: string;
  status: string;
  metadata: Record<string, unknown>;
  hasCredentials: boolean;
  createdAt: string;
}

/**
 * One frame of a browser session, as an object URL the caller revokes. Its own
 * fetch because the body is a JPEG, not JSON; a 401 is left to the next JSON
 * call to refresh, since frames are polled every second anyway.
 */
export async function fetchBrowserFrame(projectId: string): Promise<string | null> {
  const token = tokenStore.access;
  const response = await fetch(`${BASE}/projects/${projectId}/browser/screenshot`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  return response.ok ? URL.createObjectURL(await response.blob()) : null;
}

/** WebSocket URL for a browser session's live stream (ADR-087), token attached. */
export function browserStreamSocketUrl(projectId: string): string | null {
  const token = tokenStore.access;
  if (!token) return null;
  const wsUrl = process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:4000/ws';
  const base = wsUrl.replace(/\/ws\/?$/, '') + '/ws/browser';
  return `${base}?projectId=${encodeURIComponent(projectId)}&token=${encodeURIComponent(token)}`;
}

/** WebSocket URL for the task event stream, with the access token attached. */
export function taskEventSocketUrl(): string | null {
  const token = tokenStore.access;
  if (!token) return null;
  const wsUrl = process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:4000/ws';
  return `${wsUrl}?token=${encodeURIComponent(token)}`;
}

export type { TaskEvent };
