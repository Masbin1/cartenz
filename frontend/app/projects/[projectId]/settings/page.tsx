'use client';

import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { PROVIDER_MODELS } from '@/lib/provider-models';
import { providerKeyOf } from '@/lib/providers-catalog';
import { GitBranch, Lock, RefreshCw } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import { AppShell } from '@/components/ui/app-shell';
import { PageLoading, Spinner } from '@/components/ui/spinner';
import { Alert } from '@/components/ui/alert';
import { BackLink, PageHeader } from '@/components/ui/page';
import { StatusDot } from '@/components/ui/status-dot';
import { EmptyState } from '@/components/ui/empty-state';
import { DetailItem, DetailList } from '@/components/ui/detail-list';
import { Skeleton, SkeletonRows } from '@/components/ui/skeleton';
import { humanise, relativeTime } from '@/lib/format';
import { EnvironmentKindBadge } from '@/components/projects/environment-editor';
import { ProjectAccessPanel } from '@/components/projects/project-access-panel';
import type {
  AgentCapabilities,
  EnvironmentKind,
  GitTransport,
  ProjectDetail,
  ProjectEnvironment,
  ProjectGitAccess,
} from '@/lib/types';
import { GIT_TRANSPORT_LABELS, GIT_TRANSPORTS } from '@/lib/types';

const NEVER_GRANTABLE = ['database_export', 'database_backup'];

const PERMISSION_NOTES: Record<string, string> = {
  repository_read: 'Read source code, module structure, views and manifests.',
  repository_write: 'Modify files on the isolated task branch.',
  git_commit: 'Create commits on the task branch.',
  git_push: 'Push the branch to the connected repository. Always requires approval.',
  run_tests: 'Run linting and tests against an isolated temporary database.',
  database_metadata_read: 'Read model and field names. Carries no customer data.',
  database_record_read: 'Read customer records. Denied by default.',
  database_record_write: 'Write customer records. Denied by default; requires approval.',
  project_history_read: 'Read this project\'s earlier conversations, so a new request can see what was already discussed and tried.',
  restart_odoo: 'Restart the Odoo service. Requires approval.',
  browser_control: 'Odoo Online only. Act in the Odoo session a person signed in to in the Browser panel. Bypasses the record limits; denied by default, approved once per task.',
  production_deploy: 'Deploy to production. Out of scope for the MVP.',
};

/**
 * Project settings: agent permissions, the data boundary, environments, git
 * access, connections, who may open the project, and its removal.
 *
 * Laid out as a column of settings groups, each with its explanation beside
 * its controls; the destructive group comes last and is set apart.
 *
 * The two capabilities that can never be granted are shown as permanently
 * disabled rows rather than omitted, so an operator can see that the platform
 * refuses them by design and does not simply lack the feature.
 */
export default function ProjectSettingsPage() {
  const { loading, user } = useRequireAuth();
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;
  const router = useRouter();

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [permissions, setPermissions] = useState<Record<string, boolean>>({});
  const [localOnly, setLocalOnly] = useState(false);
  const [preferredModel, setPreferredModel] = useState<{
    entryId: string | null;
    entryKind: 'row' | 'combo' | null;
    modelOverride: string | null;
    label: string;
  }>({ entryId: null, entryKind: null, modelOverride: null, label: '' });
  const [available, setAvailable] = useState<import('@/lib/types').AvailableModels | null>(null);
  const [savingPreferred, setSavingPreferred] = useState(false);
  const [boundarySaving, setBoundarySaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [environments, setEnvironments] = useState<ProjectEnvironment[]>([]);
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(null);
  const [gitAccess, setGitAccess] = useState<ProjectGitAccess | null>(null);
  const [gitAccessDraft, setGitAccessDraft] = useState<{
    gitTransport: GitTransport;
    gitCredentialId: string;
    gitUsername: string;
  }>({ gitTransport: 'auto', gitCredentialId: '', gitUsername: '' });
  const [gitAccessSaving, setGitAccessSaving] = useState(false);

  /**
   * The Odoo Online connection's url, login and API key (project settings,
   * "Odoo instance"). A development/staging instance's address genuinely
   * changes over the project's life, and this is how it is followed there
   * without deleting and re-creating the connection.
   *
   * The API key field is deliberately never pre-filled from the loaded
   * connection - the server never returns one, by design (ADR-014) - so it
   * starts blank and is sent only when the person actually types a new one.
   */
  const [odooOnlineDraft, setOdooOnlineDraft] = useState<{ url: string; login: string; apiKey: string }>({
    url: '',
    login: '',
    apiKey: '',
  });
  const [odooOnlineSaving, setOdooOnlineSaving] = useState(false);

  const canEdit = user?.isAdmin ?? false;

  const load = useCallback(async () => {
    try {
      const [detail, environmentList, avail] = await Promise.all([
        api.projects.get(projectId),
        api.projects.environments(projectId),
        api.settings.availableModels(),
      ]);
      setProject(detail);
      setPermissions(detail.agentPermissions);
      setLocalOnly(detail.localProviderOnly);
      setAvailable(avail);
      if (detail.preferredModelEntryId) {
        // Build label from available rows/combos
        const row = avail.rows.find((r) => r.id === detail.preferredModelEntryId);
        const combo = avail.combos.find((c) => c.id === detail.preferredModelEntryId);
        setPreferredModel({
          entryId: detail.preferredModelEntryId,
          entryKind: detail.preferredModelEntryKind ?? null,
          modelOverride: detail.preferredModelOverride ?? null,
          label: combo?.displayLabel ?? combo?.name ?? row?.displayLabel ?? row?.label ?? detail.preferredModelEntryId,
        });
      }
      setEnvironments(environmentList);
      setBranchDraft((previous) => (previous === '' ? detail.defaultBranch : previous));

      const odooOnline = detail.connections.find((c) => c.connectionType === 'odoo_api');
      if (odooOnline) {
        setOdooOnlineDraft((previous) => ({
          ...previous,
          url: typeof odooOnline.metadata.url === 'string' ? odooOnline.metadata.url : previous.url,
          login:
            typeof odooOnline.metadata.login === 'string' ? odooOnline.metadata.login : previous.login,
        }));
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The project could not be loaded.');
    }
  }, [projectId]);

  useEffect(() => {
    void api.agent
      .capabilities()
      .then(setCapabilities)
      .catch(() => setCapabilities(null));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Moves the default target. The server refuses to point it at production, so
   * this only ever offers the environments that can hold it.
   */
  const [confirmName, setConfirmName] = useState('');
  const [keepRepository, setKeepRepository] = useState(false);
  const [busy, setBusy] = useState(false);

  const isOwner = user?.isAdmin ?? false;

  /**
   * The GitHub repository this project records, when it has one (ADR-076).
   *
   * Only the `github` connection carries it. A project whose code lives in a
   * repository connected from elsewhere has no such value, and the deletion copy
   * says nothing changes on GitHub — which stays true.
   */
  const githubRepository = project?.connections.find(
    (connection) =>
      connection.connectionType === 'github' &&
      typeof connection.metadata.repository === 'string',
  )?.metadata.repository as string | undefined;

  /** Archive, restore and delete share their reporting, so they share a wrapper. */
  const run = async (
    action: () => Promise<void>,
    failure: string,
  ) => {
    setBusy(true);
    setError(null);
    setNotice(null);

    try {
      await action();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : failure);
    } finally {
      setBusy(false);
    }
  };

  const archive = () =>
    run(async () => {
      const result = await api.projects.archive(projectId);
      setNotice(result.message);
      await load();
    }, 'The project could not be archived.');

  const restore = () =>
    run(async () => {
      await api.projects.restore(projectId);
      setNotice('The project was restored.');
      await load();
    }, 'The project could not be restored.');

  /**
   * On success there is no project left to render, so this navigates away rather
   * than reloading into a 404.
   */
  const destroy = () =>
    run(async () => {
      const result = await api.projects.destroy(projectId, confirmName, keepRepository);
      router.replace(
        `/projects?deleted=${encodeURIComponent(result.projectName)}` +
          `&tasks=${result.tasksDeleted}`,
      );
    }, 'The project could not be deleted.');

  const [newEnvironment, setNewEnvironment] = useState<{
    name: string;
    branch: string;
    kind: EnvironmentKind;
  }>({ name: '', branch: '', kind: 'development' });

  /**
   * A project's git transport and credential (ADR-059).
   *
   * Loaded alongside the page rather than lazily: unlike the branch list, this
   * panel is the page's whole reason for existing once an operator has a
   * repository connected, and an empty form would misrepresent a project that
   * already has a credential.
   */
  const loadGitAccess = useCallback(async () => {
    try {
      const access = await api.projects.gitAccess(projectId);
      setGitAccess(access);
      setGitAccessDraft({
        gitTransport: access.gitTransport,
        gitCredentialId: access.gitCredentialId ?? '',
        gitUsername: access.gitUsername ?? '',
      });
    } catch {
      // The panel stays hidden: it is not the page's primary purpose, and a
      // project that cannot report its git access has nothing useful to show.
      setGitAccess(null);
    }
  }, [projectId]);

  useEffect(() => {
    void loadGitAccess();
  }, [loadGitAccess]);

  /**
   * Saves the transport and credential.
   *
   * An empty selection is sent as `null` rather than omitted, so clearing the
   * choice actually clears it: the server then falls back to the deployment
   * default instead of keeping the old value.
   */
  const saveGitAccess = async () => {
    setGitAccessSaving(true);
    setError(null);
    setNotice(null);

    try {
      const updated = await api.projects.updateGitAccess(projectId, {
        gitTransport: gitAccessDraft.gitTransport,
        gitCredentialId: gitAccessDraft.gitCredentialId || null,
        gitUsername: gitAccessDraft.gitUsername.trim() || null,
      });
      setGitAccess(updated);
      setNotice('Git access updated.');
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The git access could not be updated.',
      );
    } finally {
      setGitAccessSaving(false);
    }
  };

  /**
   * Saves this project's JSON-RPC Odoo connection (url, login, API key):
   * `odoo_online` project settings, or project settings on a repository-
   * backed (`odoo_sh`/`repository`) or `on_premise` project's separate live
   * instance.
   *
   * Creates the connection when the project has none yet (odoo_sh/repository/
   * on_premise never get one at project creation, unlike odoo_online); once
   * one exists this instead edits it in place, so the connection keeps its id
   * and audit history as the address moves between development, staging and
   * the customer's own instance.
   *
   * Editing sends only fields that changed from what was loaded — an
   * unchanged url or login is omitted so the server keeps its current value
   * rather than re-verifying a value that was never edited, and the API key
   * is sent only when the field was actually typed into (it is never
   * pre-filled). Whatever is sent, the server re-verifies the FULL resulting
   * set against the live instance before saving, so a wrong URL or a revoked
   * key is a form error here rather than every task's first read failing
   * afterwards.
   */
  const saveOdooOnline = async () => {
    const connection = project?.connections.find((c) => c.connectionType === 'odoo_api');

    if (!connection) {
      if (!odooOnlineDraft.url.trim() || !odooOnlineDraft.login.trim() || !odooOnlineDraft.apiKey.trim()) {
        setError('The instance needs a url, a login and an API key to connect.');
        return;
      }

      setOdooOnlineSaving(true);
      setError(null);
      setNotice(null);

      try {
        await api.projects.createConnection(projectId, {
          connectionType: 'odoo_api',
          credential: odooOnlineDraft.apiKey.trim(),
          metadata: { url: odooOnlineDraft.url.trim(), login: odooOnlineDraft.login.trim() },
        });
        setOdooOnlineDraft((previous) => ({ ...previous, apiKey: '' }));
        await load();
        setNotice('Instance connected and verified.');
      } catch (caught) {
        setError(
          caught instanceof ApiError ? caught.message : 'The instance could not be connected.',
        );
      } finally {
        setOdooOnlineSaving(false);
      }
      return;
    }

    const currentUrl = typeof connection.metadata.url === 'string' ? connection.metadata.url : '';
    const currentLogin =
      typeof connection.metadata.login === 'string' ? connection.metadata.login : '';

    const body: { url?: string; login?: string; apiKey?: string } = {};
    if (odooOnlineDraft.url.trim() && odooOnlineDraft.url.trim() !== currentUrl) {
      body.url = odooOnlineDraft.url.trim();
    }
    if (odooOnlineDraft.login.trim() && odooOnlineDraft.login.trim() !== currentLogin) {
      body.login = odooOnlineDraft.login.trim();
    }
    if (odooOnlineDraft.apiKey.trim()) {
      body.apiKey = odooOnlineDraft.apiKey.trim();
    }

    if (Object.keys(body).length === 0) {
      setNotice('Nothing changed.');
      return;
    }

    setOdooOnlineSaving(true);
    setError(null);
    setNotice(null);

    try {
      await api.projects.updateOdooOnlineConnection(projectId, connection.id, body);
      setOdooOnlineDraft((previous) => ({ ...previous, apiKey: '' }));
      await load();
      setNotice('Instance connection updated and verified.');
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : 'The instance connection could not be updated.',
      );
    } finally {
      setOdooOnlineSaving(false);
    }
  };

  const [branches, setBranches] = useState<string[] | undefined>(undefined);
  const [readingBranches, setReadingBranches] = useState(false);

  /**
   * The instance's default branch (ADR-057's `restart`): what `Deploy latest`
   * and `Restart instance` pull and serve when no other branch is named.
   * Changing it here is just the project row; it takes effect on the running
   * instance only once "Restart instance" (or Deploy) is pressed afterwards —
   * the same two-step the project page's restart button already keeps apart.
   */
  const [branchDraft, setBranchDraft] = useState('');
  const [savingBranch, setSavingBranch] = useState(false);

  const saveDefaultBranch = async () => {
    const branch = branchDraft.trim();
    if (!branch || branch === project?.defaultBranch) return;

    setSavingBranch(true);
    setError(null);
    setNotice(null);
    try {
      // Not `setProject(updated)`: the PATCH response is `present()`'s bare
      // project shape, missing `connections`, `recentTasks`, `specification`
      // and the rest this page reads off `project` elsewhere. Replacing the
      // whole object with it is what threw "Something went wrong" on save.
      await api.projects.update(projectId, { defaultBranch: branch });
      setProject((previous) => (previous ? { ...previous, defaultBranch: branch } : previous));
      setNotice(
        `Default branch set to "${branch}". Restart the instance to bring it onto this branch.`,
      );
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The default branch could not be changed.',
      );
    } finally {
      setSavingBranch(false);
    }
  };

  /**
   * Restart instance, right here next to the field that sets the branch it
   * restarts onto (ADR-057/ADR-069) — the project page's own restart button
   * lives far from Settings and a connected odoo.sh project's instance isn't
   * even in the section that button is part of (see `projects.service.ts`'s
   * `restart`, which resolves either kind). Always restarts onto
   * `project.defaultBranch` as currently saved, not `branchDraft`: an unsaved
   * edit in the field above must not be silently what gets deployed.
   */
  const [restartingInstance, setRestartingInstance] = useState(false);
  const [restartInstanceQueued, setRestartInstanceQueued] = useState(false);

  const restartInstance = async () => {
    if (!project) return;
    setRestartingInstance(true);
    setError(null);
    setRestartInstanceQueued(false);
    try {
      await api.projects.restart(projectId, project.defaultBranch);
      setRestartInstanceQueued(true);
      setNotice(`Restart queued onto "${project.defaultBranch}".`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The restart could not be queued.');
    } finally {
      setRestartingInstance(false);
    }
  };

  /**
   * Asks the repository which branches it has, so the branch below is picked
   * rather than typed. Not read on load: it is a network call to the remote,
   * and most visits to this page are not about environments.
   */
  const readBranches = async () => {
    setReadingBranches(true);
    setError(null);

    try {
      const { branches: found } = await api.projects.remoteBranches(projectId);
      setBranches(found);
    } catch (caught) {
      // The field stays typeable, so this is a note rather than a dead end.
      setError(
        caught instanceof ApiError ? caught.message : 'The branches could not be read.',
      );
    } finally {
      setReadingBranches(false);
    }
  };

  /**
   * Adds an environment to an existing project.
   *
   * Needed because a project created before environments existed has none, and
   * without this there is no way to give it one: it lists nothing, no task can
   * run, and the portal offers no way out (ADR-021 declares environments at
   * creation only). Not back-filled automatically on purpose — guessing that a
   * project's default branch is a development branch is exactly the mistake the
   * production refusal exists to prevent.
   */
  const addEnvironment = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      await api.projects.addEnvironment(projectId, {
        name: newEnvironment.name.trim(),
        branch: newEnvironment.branch.trim(),
        kind: newEnvironment.kind,
      });
      setEnvironments(await api.projects.environments(projectId));
      setNewEnvironment({ name: '', branch: '', kind: 'development' });
      setNotice(`Added the "${newEnvironment.name.trim()}" environment.`);
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The environment could not be added.',
      );
    } finally {
      setSaving(false);
    }
  };
  const makeDefault = async (environmentId: string) => {
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      setEnvironments(await api.projects.setDefaultEnvironment(projectId, environmentId));
      setNotice('The default target environment was changed.');
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The default target could not be changed.',
      );
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.projects.updateAgentPermissions(projectId, permissions);
      setPermissions(updated);
      setNotice('Agent permissions updated.');
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The permissions could not be updated.',
      );
    } finally {
      setSaving(false);
    }
  };

  /**
   * The data-boundary switch (ADR-055). Saved immediately rather than on a Save
   * button: it is one boolean, and a half-saved permissions form must not carry
   * it along.
   */
  const saveLocalOnly = async (next: boolean) => {
    setBoundarySaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.projects.update(projectId, { localProviderOnly: next });
      setLocalOnly(Boolean((updated as { localProviderOnly?: boolean }).localProviderOnly));
      setNotice(
        next
          ? 'This project now uses on-host models only. Nothing about it leaves the server.'
          : 'The restriction was lifted: tasks may use any configured provider again.',
      );
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The restriction could not be updated.',
      );
    } finally {
      setBoundarySaving(false);
    }
  };

  if (loading || !user) return <PageLoading />;
  if (!project) {
    return (
      <AppShell>
        <div className="page">
          <BackLink href={`/projects/${projectId}`} label="Project" />
          {error ? (
            <div className="max-w-2xl">
              <Alert tone="error" title="Settings unavailable">
                {error}
              </Alert>
            </div>
          ) : (
            <SettingsSkeleton />
          )}
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <div className="page">
        <PageHeader
          back={{ href: `/projects/${project.id}`, label: project.name }}
          title="Settings"
          description="What the agent may do on this project, where it works, and who can open it."
        />

        {notice || error ? (
          <div className="-mt-4 mb-10 space-y-3 sm:-mt-6">
            {notice ? <Alert tone="success">{notice}</Alert> : null}
            {error ? <Alert tone="error">{error}</Alert> : null}
          </div>
        ) : null}

        <div className="divide-y divide-surface-border">
          <SettingsGroup
            title="Agent permissions"
            description="What the agent may do on this project. Independent of user roles: holding the owner role does not let the agent read production data."
            aside={canEdit ? undefined : 'Admin role required to change.'}
          >
            <div className="panel overflow-hidden">
              <ul className="divide-y divide-surface-border/70">
                {Object.entries(permissions).map(([permission, granted]) => (
                  <li key={permission}>
                    <label
                      className={`flex items-start justify-between gap-4 px-5 py-4 sm:px-6 ${
                        canEdit ? 'cursor-pointer' : ''
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block text-callout font-medium text-content">
                          {humanise(permission)}
                        </span>
                        <span className="mt-0.5 block text-meta text-content-subtle">
                          {PERMISSION_NOTES[permission] ?? ''}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2.5 pt-0.5">
                        <span
                          className={`hidden text-meta sm:inline ${
                            granted ? 'text-content' : 'text-content-subtle'
                          }`}
                        >
                          {granted ? 'Granted' : 'Denied'}
                        </span>
                        <input
                          type="checkbox"
                          checked={granted}
                          disabled={!canEdit}
                          aria-label={`${humanise(permission)}: ${granted ? 'granted' : 'denied'}`}
                          onChange={(event) =>
                            setPermissions((previous) => ({
                              ...previous,
                              [permission]: event.target.checked,
                            }))
                          }
                          className="h-4 w-4 accent-accent"
                        />
                      </span>
                    </label>
                  </li>
                ))}

                {NEVER_GRANTABLE.map((capability) => (
                  <li
                    key={capability}
                    className="flex items-start justify-between gap-4 px-5 py-4 sm:px-6"
                  >
                    <span className="min-w-0">
                      <span className="block text-callout font-medium text-content-muted">
                        {humanise(capability)}
                      </span>
                      <span className="mt-0.5 block text-meta text-content-subtle">
                        Never grantable. The agent is refused this capability by design.
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-meta text-content-subtle">
                      <Lock className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      Always denied
                    </span>
                  </li>
                ))}
              </ul>

              {canEdit ? (
                <div className="flex justify-end border-t border-surface-border px-5 py-4 sm:px-6">
                  <button
                    type="button"
                    onClick={() => void save()}
                    disabled={saving}
                    className="btn-primary"
                  >
                    {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
                    Save permissions
                  </button>
                </div>
              ) : null}
            </div>
          </SettingsGroup>

          <SettingsGroup
            title="Data boundary"
            description="Keep this project's tasks on models that run on this server."
            aside={canEdit ? 'Saved immediately.' : 'Admin role required to change.'}
          >
            <div className="panel">
              <label
                className={`flex items-start gap-3.5 px-5 py-5 sm:px-6 ${
                  canEdit && !boundarySaving ? 'cursor-pointer' : ''
                }`}
              >
                <input
                  type="checkbox"
                  checked={localOnly}
                  disabled={!canEdit || boundarySaving}
                  onChange={(event) => void saveLocalOnly(event.target.checked)}
                  className="mt-1 h-4 w-4 shrink-0 accent-accent"
                />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-callout font-medium text-content">
                    On-host models only, no off-host egress
                    {boundarySaving ? <Spinner className="h-3.5 w-3.5 text-content-subtle" /> : null}
                  </span>
                  <span className="mt-1 block text-meta text-content-subtle">
                    Every task on this project uses only providers whose base URL is loopback, so no
                    source code, document or screenshot reaches an external model. A task is refused
                    when this deployment has no such provider. Turning it off allows off-host egress
                    again.
                  </span>
                </span>
              </label>
            </div>
          </SettingsGroup>

          <SettingsGroup
            title="Default model"
            description="Which model this project uses by default. Leave on Auto to follow the global AI provider chain."
            aside={canEdit ? 'Saved immediately.' : 'Admin role required to change.'}
          >
            <div className="panel px-5 py-5 sm:px-6 space-y-3">
              {available && (available.rows.length + available.combos.length) > 0 ? (
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    value={preferredModel.entryId
                      ? preferredModel.modelOverride
                        ? `row:${preferredModel.entryId}:${preferredModel.modelOverride}`
                        : `combo:${preferredModel.entryId}`
                      : 'auto'}
                    disabled={!canEdit || savingPreferred}
                    onChange={async (e) => {
                      const val = e.target.value;
                      let entryId: string | null = null;
                      let entryKind: 'row' | 'combo' | null = null;
                      let modelOverride: string | null = null;
                      let label = '';
                      if (val !== 'auto') {
                        if (val.startsWith('combo:')) {
                          entryId = val.slice(6);
                          entryKind = 'combo';
                          const combo = available.combos.find((c) => c.id === entryId);
                          label = combo?.displayLabel ?? combo?.name ?? entryId;
                        } else {
                          const [, rowId, modelId] = val.split(':');
                          entryId = rowId;
                          entryKind = 'row';
                          modelOverride = modelId;
                          const row = available.rows.find((r) => r.id === rowId);
                          label = `${modelId} (${row?.label ?? rowId})`;
                        }
                      }
                      setPreferredModel({ entryId, entryKind, modelOverride, label });
                      setSavingPreferred(true);
                      try {
                        await api.projects.update(projectId, {
                          preferredModelEntryId: entryId,
                          preferredModelEntryKind: entryKind,
                          preferredModelOverride: modelOverride,
                        });
                        setNotice(entryId ? `Default model set to ${label}.` : 'Default model cleared — using global chain.');
                      } catch { setError('Could not save preference.'); }
                      finally { setSavingPreferred(false); }
                    }}
                    className="h-9 max-w-[16rem] truncate rounded-xl border border-surface-border bg-surface-raised px-3 text-callout text-content"
                  >
                    <option value="auto">Auto (global chain)</option>
                    {available.rows.map((row) => {
                      const key = providerKeyOf(row);
                      const catalogue = PROVIDER_MODELS[key];
                      const all = catalogue?.models ?? (row.model ? [{ id: row.model, name: row.model }] : []);
                      const shown = row.allowedModels?.length > 0 ? all.filter((m: { id: string }) => row.allowedModels.includes(m.id)) : all;
                      if (shown.length === 0) return null;
                      return (
                        <optgroup key={row.id} label={row.displayLabel ?? row.label}>
                          {shown.map((m: { id: string; name: string }) => (
                            <option key={m.id} value={`row:${row.id}:${m.id}`}>{m.name}</option>
                          ))}
                        </optgroup>
                      );
                    })}
                    {available.combos.length > 0 && (
                      <optgroup label="Combos">
                        {available.combos.map((combo) => (
                          <option key={combo.id} value={`combo:${combo.id}`}>
                            {combo.displayLabel ?? combo.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  {savingPreferred ? <Spinner className="h-4 w-4 text-content-subtle" /> : null}
                </div>
              ) : (
                <p className="text-callout text-content-muted">
                  No user-selectable models configured.{' '}
                  <a href="/providers" className="text-accent hover:underline">Set up models for users</a>{' '}
                  in AI providers first.
                </p>
              )}
              <p className="text-meta text-content-subtle">
                Users can still override this per task from the workspace dropdown.
              </p>
            </div>
          </SettingsGroup>

          {project?.projectType !== 'odoo_online' ? <SettingsGroup
            title="Environments"
            description="On Odoo.sh an environment is a branch. A task may target a staging or development environment; one marked production is refused, because that branch is the live business."
          >
            <div className="panel overflow-hidden">
              {environments.length === 0 ? (
                <EmptyState
                  compact
                  icon={GitBranch}
                  title="No environments"
                  description="No environments declared, so no task can run. Add one through the API or by recreating the project."
                />
              ) : (
                <ul className="divide-y divide-surface-border/70">
                  {environments.map((environment) => (
                    <li
                      key={environment.id}
                      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-4 sm:px-6"
                    >
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-callout font-medium text-content">
                            {environment.name}
                          </span>
                          <EnvironmentKindBadge kind={environment.kind} />
                          {environment.isDefaultTarget ? (
                            <span className="text-meta text-content-muted">Default target</span>
                          ) : null}
                        </p>
                        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-meta text-content-subtle">
                          <span className="font-mono text-caption">{environment.branch}</span>
                          {environment.kind === 'production' ? (
                            <span className="text-state-failure">Not targetable</span>
                          ) : null}
                        </p>
                      </div>
                      {environment.kind !== 'production' &&
                      !environment.isDefaultTarget &&
                      canEdit ? (
                        <button
                          type="button"
                          onClick={() => void makeDefault(environment.id)}
                          disabled={saving}
                          className="btn-ghost btn-sm -mr-2"
                        >
                          Make default
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}

              {canEdit ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void addEnvironment();
                  }}
                  className="border-t border-surface-border bg-surface/40 px-5 py-5 sm:px-6"
                >
                  <p className="text-callout font-medium text-content">Add an environment</p>
                  <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_10rem]">
                    <label className="block min-w-0">
                      <span className="mb-1.5 block text-meta font-medium text-content-muted">
                        Name
                      </span>
                      <input
                        aria-label="Environment name"
                        value={newEnvironment.name}
                        onChange={(event) =>
                          setNewEnvironment((previous) => ({ ...previous, name: event.target.value }))
                        }
                        placeholder="staging"
                        disabled={saving}
                        className="field-input"
                      />
                    </label>
                    <label className="block min-w-0">
                      <span className="mb-1.5 block text-meta font-medium text-content-muted">
                        Branch
                      </span>
                      {branches ? (
                        <select
                          aria-label="Environment branch"
                          value={newEnvironment.branch}
                          onChange={(event) =>
                            setNewEnvironment((previous) => ({
                              ...previous,
                              branch: event.target.value,
                            }))
                          }
                          disabled={saving}
                          className="field-input font-mono text-callout"
                        >
                          <option value="">Pick a branch</option>
                          {branches.map((branch) => (
                            <option key={branch} value={branch}>
                              {branch}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label="Environment branch"
                          value={newEnvironment.branch}
                          onChange={(event) =>
                            setNewEnvironment((previous) => ({
                              ...previous,
                              branch: event.target.value,
                            }))
                          }
                          placeholder="StagingDM"
                          disabled={saving}
                          className="field-input font-mono text-callout"
                        />
                      )}
                    </label>
                    <label className="block min-w-0">
                      <span className="mb-1.5 block text-meta font-medium text-content-muted">
                        Type
                      </span>
                      <select
                        aria-label="Environment kind"
                        value={newEnvironment.kind}
                        onChange={(event) =>
                          setNewEnvironment((previous) => ({
                            ...previous,
                            kind: event.target.value as EnvironmentKind,
                          }))
                        }
                        disabled={saving}
                        className="field-input"
                      >
                        <option value="development">Development</option>
                        <option value="staging">Staging</option>
                        <option value="production">Production</option>
                      </select>
                    </label>
                  </div>
                  <p className="field-hint">
                    {branches
                      ? `Picking from the ${branches.length} branch${branches.length === 1 ? '' : 'es'} the repository has.`
                      : 'Branch names are case-sensitive: read the branches to pick one that exists.'}
                  </p>
                  {environments.length === 0 ? (
                    <p className="mt-2 text-meta text-state-waiting">
                      This project has no environments, so no task can run against it. Add the
                      branch you want the agent to work on.
                    </p>
                  ) : null}
                  <div className="mt-5 flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={
                        saving ||
                        newEnvironment.name.trim() === '' ||
                        newEnvironment.branch.trim() === ''
                      }
                      className="btn-secondary"
                    >
                      Add environment
                    </button>
                    <button
                      type="button"
                      onClick={() => void readBranches()}
                      disabled={saving || readingBranches}
                      className="btn-ghost"
                    >
                      {readingBranches ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <RefreshCw className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                      )}
                      {readingBranches ? 'Reading' : 'Read branches'}
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          </SettingsGroup> : null}

          {project?.projectType !== 'odoo_online' ? <SettingsGroup
            title="Instance branch"
            description="The branch the provisioned instance pulls and serves: Deploy latest, Restart instance and Ship to production all fall back to this when no other branch is named."
            aside={canEdit ? undefined : 'Admin role required to change.'}
          >
            <div className="panel overflow-hidden">
              <div className="px-5 py-5 sm:px-6">
                <DetailList>
                  <DetailItem label="Current default branch" mono>
                    {project.defaultBranch}
                  </DetailItem>
                </DetailList>
              </div>

              {canEdit ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveDefaultBranch();
                  }}
                  className="border-t border-surface-border bg-surface/40 px-5 py-5 sm:px-6"
                >
                  <label htmlFor="defaultBranch" className="field-label">
                    Default branch
                  </label>
                  {branches ? (
                    <select
                      id="defaultBranch"
                      value={branchDraft}
                      onChange={(event) => setBranchDraft(event.target.value)}
                      disabled={savingBranch}
                      className="field-input font-mono text-callout"
                    >
                      <option value={project.defaultBranch}>{project.defaultBranch}</option>
                      {branches
                        .filter((branch) => branch !== project.defaultBranch)
                        .map((branch) => (
                          <option key={branch} value={branch}>
                            {branch}
                          </option>
                        ))}
                    </select>
                  ) : (
                    <input
                      id="defaultBranch"
                      value={branchDraft}
                      onChange={(event) => setBranchDraft(event.target.value)}
                      placeholder={project.defaultBranch}
                      disabled={savingBranch}
                      autoComplete="off"
                      className="field-input font-mono text-callout"
                    />
                  )}
                  <p className="field-hint">
                    Changing this only updates what the project records. Nothing on the server
                    moves until you press "Restart instance" (or Deploy latest) on the project
                    page.
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={
                        savingBranch ||
                        branchDraft.trim() === '' ||
                        branchDraft.trim() === project.defaultBranch
                      }
                      className="btn-primary"
                    >
                      {savingBranch ? <Spinner className="h-3.5 w-3.5" /> : null}
                      Save default branch
                    </button>
                    <button
                      type="button"
                      onClick={() => void readBranches()}
                      disabled={savingBranch || readingBranches}
                      className="btn-ghost"
                    >
                      {readingBranches ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <RefreshCw className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                      )}
                      {readingBranches ? 'Reading' : 'Read branches'}
                    </button>
                  </div>
                </form>
              ) : null}

              {canEdit ? (
                <div className="border-t border-surface-border bg-surface/40 px-5 py-5 sm:px-6">
                  <p className="field-label">Restart instance</p>
                  <p className="field-hint">
                    Pulls <span className="font-mono">{project.defaultBranch}</span>, upgrades every
                    installed module, then bounces the service. The instance is briefly stopped
                    while the upgrade runs.
                  </p>
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => void restartInstance()}
                      disabled={restartingInstance || project.restart.status === 'pending'}
                      className="btn-secondary"
                    >
                      {restartingInstance || project.restart.status === 'pending' ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : null}
                      {restartingInstance
                        ? 'Queuing…'
                        : project.restart.status === 'pending'
                          ? 'Restarting…'
                          : 'Restart instance'}
                    </button>
                  </div>
                  {restartInstanceQueued ? (
                    <p className="mt-2 text-meta text-state-success">
                      Restart queued onto {project.defaultBranch}.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </SettingsGroup> : null}

          {project?.projectType !== 'odoo_online' && capabilities ? (
            <SettingsGroup
              title="Pushing"
              description="Whether this server lets the agent push branches to a repository."
            >
              <div className="panel px-5 py-5 sm:px-6">
                <StatusDot tone={capabilities.git.pushEnabled ? 'success' : 'idle'}>
                  {capabilities.git.pushEnabled
                    ? 'Enabled on this server'
                    : 'Disabled on this server'}
                </StatusDot>
                <p className="mt-2 text-meta text-content-subtle">{capabilities.git.pushReason}</p>
              </div>
            </SettingsGroup>
          ) : null}

          {gitAccess && project?.projectType !== 'odoo_online' ? (
            <SettingsGroup
              title="Git access"
              description="How the agent reaches this repository. A token works over HTTPS; an SSH key works over SSH. The two are not interchangeable, so a project whose remote is HTTPS and whose only credential is an SSH key cannot push."
              aside={canEdit ? undefined : 'Admin role required to change.'}
            >
              <div className="panel overflow-hidden">
                <div className="space-y-6 px-5 py-6 sm:px-6">
                  <DetailList>
                    <DetailItem label="Repository" mono>
                      <span className="break-all">
                        {gitAccess.repositoryUrl ?? 'No repository connected.'}
                      </span>
                    </DetailItem>
                  </DetailList>

                  <div>
                    <label htmlFor="gitTransport" className="field-label">
                      Transport
                    </label>
                    <select
                      id="gitTransport"
                      value={gitAccessDraft.gitTransport}
                      disabled={!canEdit}
                      onChange={(event) =>
                        setGitAccessDraft((previous) => ({
                          ...previous,
                          gitTransport: event.target.value as GitTransport,
                        }))
                      }
                      className="field-input"
                    >
                      {GIT_TRANSPORTS.map((transport) => (
                        <option key={transport} value={transport}>
                          {GIT_TRANSPORT_LABELS[transport]}
                        </option>
                      ))}
                    </select>
                    <p className="field-hint">
                      {gitAccess.effectiveTransport
                        ? `In effect: ${gitAccess.effectiveTransport.toUpperCase()}.` +
                          (gitAccess.urlTransport &&
                          gitAccess.effectiveTransport !== gitAccess.urlTransport
                            ? ' The repository URL is rewritten to match; the stored URL is left alone.'
                            : '')
                        : 'Set a repository URL first.'}
                    </p>
                  </div>

                  <div>
                    <label htmlFor="gitCredential" className="field-label">
                      Credential
                    </label>
                    <select
                      id="gitCredential"
                      value={gitAccessDraft.gitCredentialId}
                      disabled={!canEdit}
                      onChange={(event) =>
                        setGitAccessDraft((previous) => ({
                          ...previous,
                          gitCredentialId: event.target.value,
                        }))
                      }
                      className="field-input"
                    >
                      <option value="">Use the deployment default</option>
                      {gitAccess.availableCredentials.map((credential) => (
                        <option key={credential.id} value={credential.id}>
                          {credential.label} ({credential.credentialKind === 'ssh_key' ? 'SSH key' : 'token'}
                          {credential.isDefault ? ', default' : ''})
                        </option>
                      ))}
                    </select>
                    <p className="field-hint">
                      {gitAccess.effectiveCredentialLabel
                        ? `In effect: ${gitAccess.effectiveCredentialLabel} (${gitAccess.effectiveCredentialSource.replace('_', ' ')}).`
                        : 'No credential is in effect for this project, so a push to a private repository will fail.'}
                    </p>
                  </div>

                  <div>
                    {/*
                      Only meaningful over HTTPS: an SSH remote carries its own user
                      in the URL, and git ignores this value there.
                    */}
                    <label htmlFor="gitUsername" className="field-label">
                      Username <span className="font-normal text-content-subtle">(HTTPS only)</span>
                    </label>
                    <input
                      id="gitUsername"
                      type="text"
                      value={gitAccessDraft.gitUsername}
                      disabled={!canEdit}
                      onChange={(event) =>
                        setGitAccessDraft((previous) => ({
                          ...previous,
                          gitUsername: event.target.value,
                        }))
                      }
                      placeholder="e.g. x-access-token"
                      className="field-input"
                    />
                    <p className="field-hint">
                      Left empty, tokens are presented as{' '}
                      <code className="code-chip">x-access-token</code>, which GitHub and GitLab
                      both accept.
                    </p>
                  </div>

                  {gitAccess.urlTransport && gitAccess.effectiveTransport &&
                  gitAccess.urlTransport !== gitAccess.effectiveTransport ? (
                    <Alert tone="warning">
                      The repository URL is stored as {gitAccess.urlTransport.toUpperCase()} but this
                      project is set to use {gitAccess.effectiveTransport.toUpperCase()}. The URL is
                      converted when the agent runs; change the stored URL on the repository form if
                      you want the two to agree.
                    </Alert>
                  ) : null}

                  {gitAccess.effectiveCredentialSource === 'deployment_default' ? (
                    <p className="text-meta text-content-subtle">
                      Falling back to the deployment default from Settings → Git credentials. Pick one
                      here to give this project its own.
                    </p>
                  ) : null}

                  {gitAccess.effectiveCredentialSource === 'none' ? (
                    <Alert tone="error" title="No credential applies">
                      Pushing to a private repository will fail with a credential prompt the server
                      cannot answer.
                    </Alert>
                  ) : null}
                </div>

                {canEdit ? (
                  <div className="flex justify-end border-t border-surface-border px-5 py-4 sm:px-6">
                    <button
                      type="button"
                      onClick={() => void saveGitAccess()}
                      disabled={gitAccessSaving}
                      className="btn-primary"
                    >
                      {gitAccessSaving ? <Spinner className="h-3.5 w-3.5" /> : null}
                      Save git access
                    </button>
                  </div>
                ) : null}
              </div>
            </SettingsGroup>
          ) : null}

          {(() => {
            const odooOnlineConnection = project.connections.find(
              (c) => c.connectionType === 'odoo_api',
            );

            /**
             * This panel also offers to CREATE the connection, but only for
             * project types that have no connection yet at creation time
             * (odoo_sh/repository/on_premise). `odoo_online` already gets its
             * connection from the dedicated setup panel on the project page
             * (OdooOnlineSetupPanel) - that project type's only mode IS this
             * JSON-RPC instance, so it is never shown here with nothing
             * connected.
             */
            const canConnectHere =
              project.projectType === 'odoo_sh' ||
              project.projectType === 'repository' ||
              project.projectType === 'on_premise';
            if (!odooOnlineConnection && !canConnectHere) return null;

            const isOdooOnlineProject = project.projectType === 'odoo_online';
            const title = isOdooOnlineProject ? 'Odoo instance' : 'Odoo.sh / live instance';
            const description = isOdooOnlineProject
              ? 'The Odoo Online database this project works against. The address changes as the project moves between development, staging and the customer\u2019s own instance — update it here rather than disconnecting and reconnecting, so the connection keeps its history.'
              : 'A separate JSON-RPC connection to this project\u2019s live Odoo.sh (or on-premise) database — distinct from the Git push path above. Lets a chat or task read records to check data, or create/update them (e.g. inject sample data), the same way Odoo Studio does, gated by the database_record_read/database_record_write permissions.';

            return (
              <SettingsGroup
                title={title}
                description={description}
                aside={canEdit ? undefined : 'Admin role required to change.'}
              >
                <div className="panel overflow-hidden">
                  <div className="space-y-6 px-5 py-6 sm:px-6">
                    <div>
                      <label htmlFor="odooOnlineUrl" className="field-label">
                        Instance URL
                      </label>
                      <input
                        id="odooOnlineUrl"
                        type="text"
                        value={odooOnlineDraft.url}
                        disabled={!canEdit}
                        onChange={(event) =>
                          setOdooOnlineDraft((previous) => ({ ...previous, url: event.target.value }))
                        }
                        placeholder="https://your-database.odoo.com"
                        className="field-input"
                      />
                      <p className="field-hint">
                        Paste the address exactly as it appears in the browser — the database
                        name is read from its subdomain.
                      </p>
                    </div>

                    <div>
                      <label htmlFor="odooOnlineLogin" className="field-label">
                        Login
                      </label>
                      <input
                        id="odooOnlineLogin"
                        type="email"
                        value={odooOnlineDraft.login}
                        disabled={!canEdit}
                        onChange={(event) =>
                          setOdooOnlineDraft((previous) => ({ ...previous, login: event.target.value }))
                        }
                        placeholder="you@company.com"
                        className="field-input"
                      />
                    </div>

                    <div>
                      <label htmlFor="odooOnlineApiKey" className="field-label">
                        API key
                      </label>
                      <input
                        id="odooOnlineApiKey"
                        type="password"
                        autoComplete="new-password"
                        value={odooOnlineDraft.apiKey}
                        disabled={!canEdit}
                        onChange={(event) =>
                          setOdooOnlineDraft((previous) => ({ ...previous, apiKey: event.target.value }))
                        }
                        placeholder={
                          odooOnlineConnection?.hasCredentials
                            ? 'Leave blank to keep the current key'
                            : 'Generate one in the instance under Settings → Users → API Keys'
                        }
                        className="field-input"
                      />
                      <p className="field-hint">
                        Never shown again once saved
                        {odooOnlineConnection ? ' — leave this blank to keep the one already stored.' : '.'}
                      </p>
                    </div>

                    {odooOnlineConnection ? (
                      <DetailList>
                        <DetailItem label="Status">
                          <StatusDot
                            size="small"
                            tone={
                              odooOnlineConnection.status === 'connected'
                                ? 'success'
                                : odooOnlineConnection.status === 'error'
                                  ? 'failure'
                                  : 'idle'
                            }
                          >
                            {humanise(odooOnlineConnection.status)}
                          </StatusDot>
                        </DetailItem>
                        {odooOnlineConnection.lastCheckedAt ? (
                          <DetailItem label="Last verified">
                            {new Date(odooOnlineConnection.lastCheckedAt).toLocaleString()}
                          </DetailItem>
                        ) : null}
                      </DetailList>
                    ) : null}

                    {odooOnlineConnection?.status === 'error' && odooOnlineConnection.lastError ? (
                      <Alert tone="error" title="The instance refused the stored credentials">
                        {odooOnlineConnection.lastError}
                      </Alert>
                    ) : null}
                  </div>

                  {canEdit ? (
                    <div className="flex justify-end border-t border-surface-border px-5 py-4 sm:px-6">
                      <button
                        type="button"
                        onClick={() => void saveOdooOnline()}
                        disabled={odooOnlineSaving}
                        className="btn-primary"
                      >
                        {odooOnlineSaving ? <Spinner className="h-3.5 w-3.5" /> : null}
                        {odooOnlineConnection ? 'Save and verify' : 'Connect and verify'}
                      </button>
                    </div>
                  ) : null}
                </div>
              </SettingsGroup>
            );
          })()}

          <SettingsGroup
            title="Connections"
            description="The repository connections this project holds."
          >
            <div className="panel overflow-hidden">
              {project.connections.length === 0 ? (
                <p className="px-5 py-5 text-callout text-content-muted sm:px-6">
                  No connection configured. Add one when creating a project, or through the API.
                </p>
              ) : (
                <ul className="divide-y divide-surface-border/70">
                  {project.connections.map((connection) => (
                    <li
                      key={connection.id}
                      className="flex items-center justify-between gap-4 px-5 py-4 sm:px-6"
                    >
                      <div className="min-w-0">
                        <p className="text-callout font-medium text-content">
                          {humanise(connection.connectionType)}
                        </p>
                        <p className="mt-0.5 text-meta text-content-subtle">
                          {connection.hasCredentials
                            ? 'Credential held, encrypted under a key unique to this project'
                            : 'No credential held'}
                        </p>
                      </div>
                      <StatusDot
                        size="small"
                        tone={
                          connection.status === 'connected'
                            ? 'success'
                            : connection.status === 'error'
                              ? 'failure'
                              : 'idle'
                        }
                        className="shrink-0"
                      >
                        {humanise(connection.status)}
                      </StatusDot>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </SettingsGroup>

          {/* Only an owner or admin may change who reaches this project (ADR-043). */}
          {canEdit ? (
            <SettingsGroup
              title="Project access"
              description="Owners and admins reach every project. Everyone else needs to be given access here."
            >
              <ProjectAccessPanel projectId={projectId} />
            </SettingsGroup>
          ) : null}

          <SettingsGroup
            title="Archive or delete"
            description="Archiving can be undone at any time. Deleting cannot."
            danger
          >
            <div className="panel divide-y divide-surface-border border-state-failure/30">
              <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-start sm:justify-between sm:gap-8 sm:px-6">
                <div className="min-w-0 max-w-xl">
                  <p className="text-body font-medium text-content">
                    {project.archivedAt ? 'Archived' : 'Archive'}
                  </p>
                  <p className="mt-1 text-callout text-content-muted">
                    {project.archivedAt
                      ? `Archived ${relativeTime(project.archivedAt)}. It is hidden from the ` +
                        'project list and cannot accept new tasks. Nothing has been deleted.'
                      : 'Hides it from the project list and stops it accepting new tasks. ' +
                        'Nothing is deleted, and it can be restored at any time.'}
                  </p>
                </div>

                {canEdit ? (
                  <button
                    type="button"
                    onClick={() => void (project.archivedAt ? restore() : archive())}
                    disabled={busy}
                    className="btn-secondary shrink-0 self-start"
                  >
                    {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
                    {project.archivedAt ? 'Restore project' : 'Archive project'}
                  </button>
                ) : null}
              </div>

              <div className="px-5 py-5 sm:px-6">
                <p className="text-body font-medium text-state-failure">Delete permanently</p>
                <p className="mt-1 max-w-xl text-callout text-content-muted">
                  Removes the project and everything it owns: every task and its diffs, the
                  approval history, the environments, the connections and any stored credential.
                  This cannot be undone.
                </p>
                <p className="mt-2 max-w-xl text-meta text-content-subtle">
                  {githubRepository
                    ? `The GitHub repository ${githubRepository} is deleted with it. A repository ` +
                      'this platform did not create is left untouched.'
                    : 'No GitHub repository is recorded for this project, so nothing changes on GitHub.'}
                </p>

                {isOwner ? (
                  <div className="mt-5 max-w-md">
                    {githubRepository ? (
                      <label className="mb-5 flex items-start gap-3 text-callout text-content-muted">
                        <input
                          type="checkbox"
                          checked={keepRepository}
                          onChange={(event) => setKeepRepository(event.target.checked)}
                          disabled={busy}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                        />
                        <span>
                          Keep the GitHub repository instead — the code is meant to outlive this
                          project.
                        </span>
                      </label>
                    ) : null}

                    <label htmlFor="confirmName" className="field-label">
                      Type <span className="font-mono text-meta">{project.name}</span> to confirm
                    </label>
                    <input
                      id="confirmName"
                      value={confirmName}
                      onChange={(event) => setConfirmName(event.target.value)}
                      disabled={busy}
                      autoComplete="off"
                      placeholder={project.name}
                      className="field-input font-mono text-callout"
                    />
                    <button
                      type="button"
                      onClick={() => void destroy()}
                      disabled={busy || confirmName.trim() !== project.name}
                      className="btn-danger mt-3"
                    >
                      {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
                      Delete this project permanently
                    </button>
                  </div>
                ) : (
                  <p className="mt-4 text-meta text-content-subtle">
                    Only an organisation owner can delete a project permanently.
                  </p>
                )}
              </div>
            </div>
          </SettingsGroup>
        </div>
      </div>
    </AppShell>
  );
}

/**
 * One group of settings. On wide screens the title and a line of explanation
 * sit on the left and the controls on the right, so a long page reads as a
 * column of short decisions; on narrow screens the two stack.
 *
 * `danger` marks the destructive group, which is always last.
 */
function SettingsGroup({
  title,
  description,
  aside,
  danger = false,
  children,
}: {
  title: string;
  description: string;
  /** A quiet note under the explanation, such as who may change it. */
  aside?: string;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={`grid gap-5 py-10 first:pt-0 last:pb-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] lg:gap-12 ${
        danger ? 'mt-8' : ''
      }`}
    >
      <div className="min-w-0">
        <h2 className={`text-headline ${danger ? 'text-state-failure' : 'text-content'}`}>
          {title}
        </h2>
        <p className="mt-1.5 text-callout text-content-muted">{description}</p>
        {aside ? <p className="mt-2 text-meta text-content-subtle">{aside}</p> : null}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** Placeholders for the settings layout while the project loads. */
function SettingsSkeleton() {
  return (
    <div role="status" aria-label="Loading settings">
      <div className="mb-10 space-y-3 sm:mb-12">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-4 w-2/3 max-w-md" />
      </div>
      <div className="space-y-12">
        {[0, 1, 2].map((index) => (
          <div key={index} className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] lg:gap-12">
            <div className="space-y-2">
              <Skeleton className="h-5 w-36" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-4/5" />
            </div>
            <div className="panel">
              <SkeletonRows rows={3} className="px-1 py-1 sm:px-2" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
