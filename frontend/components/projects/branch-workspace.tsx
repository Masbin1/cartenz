'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  DatabaseBackup,
  GitBranch,
  KeyRound,
  Lock,
  Play,
  Plus,
  Rocket,
  Server,
  Square,
  X,
} from 'lucide-react';
import { ApiError, api } from '@/lib/api';
import type { BranchInstance, ProjectDetail, ProjectEnvironment } from '@/lib/types';
import { Spinner } from '@/components/ui/spinner';
import type { StatusTone } from '@/components/ui/status-dot';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/action-menu';
import { DatabaseRestorePanel } from '@/components/projects/database-restore-panel';

/**
 * The branch-scoped workspace header: one tab per branch, and under it one
 * card describing the open branch: what the agent does here, where it runs,
 * and the one or two things a person does next.
 *
 * Vocabulary, kept the same everywhere:
 *   - tab name          the Git branch (Odoo Online: Production / Development);
 *   - "Live"            the production branch; the agent only answers questions;
 *   - "test instance"   the Odoo server Cartenz runs for a working branch;
 *   - "Deploy to production"  merge this branch into main, then update Live.
 */

const REPOSITORY_TYPES = ['on_premise', 'odoo_sh', 'repository', 'ai_project'];

/** Mirrors backend `isProductionBranch` (agent/production-branch.ts). */
export function isProductionEnvironment(
  project: Pick<ProjectDetail, 'projectType'>,
  environment: Pick<ProjectEnvironment, 'kind' | 'branch'>,
): boolean {
  if (environment.kind === 'production') return true;
  return (
    (project.projectType === 'odoo_sh' || project.projectType === 'on_premise') &&
    environment.branch === 'main'
  );
}

/**
 * One name per tab. Repository projects are named by their Git branch (what
 * people say: "push it to Staging-V2"); the environment's own name is an
 * internal label that only confused ("development" shown for Staging-V2).
 * Odoo Online has no branches, so its two databases keep fixed names.
 */
export function tabLabel(
  project: Pick<ProjectDetail, 'projectType'>,
  environment: Pick<ProjectEnvironment, 'name' | 'branch' | 'kind'>,
): string {
  if (project.projectType === 'odoo_online') {
    return isProductionEnvironment(project, environment) ? 'Production' : 'Development';
  }
  return environment.branch;
}

/** Live first, then the default working branch, then by name. */
export function orderEnvironments(
  project: Pick<ProjectDetail, 'projectType'>,
  environments: ProjectEnvironment[],
): ProjectEnvironment[] {
  const rank = (entry: ProjectEnvironment) =>
    isProductionEnvironment(project, entry) ? 0 : entry.isDefaultTarget ? 1 : 2;
  return [...environments].sort(
    (a, b) => rank(a) - rank(b) || tabLabel(project, a).localeCompare(tabLabel(project, b)),
  );
}

/** The branch a workspace opens on when none is in the URL: never Live if avoidable. */
export function defaultEnvironment(
  project: Pick<ProjectDetail, 'projectType'>,
  environments: ProjectEnvironment[],
): ProjectEnvironment | null {
  const workable = environments.filter((entry) => !isProductionEnvironment(project, entry));
  return (
    workable.find((entry) => entry.isDefaultTarget) ?? workable[0] ?? environments[0] ?? null
  );
}

type InstanceState = { tone: StatusTone; label: string; pulse: boolean };

const BRANCH_INSTANCE_STATE: Record<BranchInstance['status'], InstanceState> = {
  provisioning: { tone: 'running', label: 'Test instance starting', pulse: true },
  running: { tone: 'success', label: 'Test instance running', pulse: false },
  stopped: { tone: 'idle', label: 'Test instance stopped', pulse: false },
  failed: { tone: 'failure', label: 'Test instance failed', pulse: false },
  torn_down: { tone: 'idle', label: 'No test instance', pulse: false },
};

const DOT: Record<StatusTone, string> = {
  running: 'bg-state-running animate-pulse',
  waiting: 'bg-state-waiting',
  success: 'bg-state-success',
  failure: 'bg-state-failure',
  idle: 'bg-state-idle',
  neutral: 'bg-content-subtle',
};

interface BranchView {
  environment: ProjectEnvironment;
  label: string;
  live: boolean;
  instance: BranchInstance | null;
  url: string | null;
  state: InstanceState | null;
}

function liveOrInstanceState(
  project: ProjectDetail,
  live: boolean,
  instance: BranchInstance | null,
): InstanceState | null {
  if (project.projectType === 'odoo_online') return null;
  if (instance) return BRANCH_INSTANCE_STATE[instance.status];
  if (live) {
    if (project.connectedInstance?.status === 'ready' || project.provisioning.status === 'provisioned') {
      return { tone: 'success', label: 'Running on this server', pulse: false };
    }
    if (project.projectType === 'odoo_sh') return { tone: 'neutral', label: 'Hosted on Odoo.sh', pulse: false };
    return null;
  }
  return { tone: 'idle', label: 'No test instance', pulse: false };
}

/** The URL a branch is served at, when the portal knows it. */
function branchUrl(
  project: ProjectDetail,
  environment: ProjectEnvironment,
  live: boolean,
  instance: BranchInstance | null,
): string | null {
  if (environment.url) return environment.url;
  if (project.projectType === 'odoo_online') {
    if (live) return null;
    const connection = project.connections.find((entry) => entry.connectionType === 'odoo_api');
    const url = connection?.metadata.url;
    return typeof url === 'string' ? url : null;
  }
  if (instance?.url) return instance.url;
  if (live) return project.connectedInstance?.url ?? project.provisioning.url ?? null;
  return null;
}

export function BranchWorkspaceHeader({
  project,
  environments,
  selectedId,
  onSelect,
  isAdmin,
  mergeEnabled,
  onEnvironmentsChanged,
  browserOpen,
  onToggleBrowser,
  extraActions,
}: {
  project: ProjectDetail;
  environments: ProjectEnvironment[];
  selectedId: string | null;
  onSelect: (environmentId: string) => void;
  isAdmin: boolean;
  mergeEnabled: boolean;
  /** Reload the environment list and return it. */
  onEnvironmentsChanged: () => Promise<ProjectEnvironment[]>;
  /** The in-portal browser beside the conversation: whether it is open, and how to toggle it. */
  browserOpen?: boolean;
  onToggleBrowser?: () => void;
  /** Buttons the page adds beside Open in Odoo / Browser (conversation controls). */
  extraActions?: React.ReactNode;
}) {
  const repositoryBacked = REPOSITORY_TYPES.includes(project.projectType);
  const [instances, setInstances] = useState<BranchInstance[]>([]);

  const loadInstances = useCallback(async () => {
    if (!repositoryBacked) return;
    try {
      setInstances(await api.branchInstances.list(project.id));
    } catch {
      /* keep what is shown */
    }
  }, [project.id, repositoryBacked]);

  useEffect(() => {
    void loadInstances();
  }, [loadInstances]);

  const starting = instances.some((entry) => entry.status === 'provisioning');
  useEffect(() => {
    if (!starting) return;
    const timer = setInterval(() => void loadInstances(), 10_000);
    return () => clearInterval(timer);
  }, [starting, loadInstances]);

  const views: BranchView[] = useMemo(
    () =>
      orderEnvironments(project, environments).map((environment) => {
        const live = isProductionEnvironment(project, environment);
        const instance =
          instances.find(
            (entry) => entry.branch === environment.branch && entry.status !== 'torn_down',
          ) ?? null;
        return {
          environment,
          label: tabLabel(project, environment),
          live,
          instance,
          url: branchUrl(project, environment, live, instance),
          state: liveOrInstanceState(project, live, instance),
        };
      }),
    [project, environments, instances],
  );

  const selected = views.find((view) => view.environment.id === selectedId) ?? null;

  // One bounded block: a rule above and below, and a hairline between the open
  // branch and the row for switching, so where this header ends is unmistakable.
  return (
    <div className="mb-6 divide-y divide-surface-border border-y border-surface-strong">
      {selected ? (
        <BranchCard
          key={selected.environment.id}
          project={project}
          view={selected}
          isAdmin={isAdmin}
          mergeEnabled={mergeEnabled}
          repositoryBacked={repositoryBacked}
          onChanged={() => void loadInstances()}
          browserOpen={browserOpen}
          onToggleBrowser={onToggleBrowser}
          extraActions={extraActions}
        />
      ) : null}
      <BranchSwitcher
        project={project}
        views={views}
        selectedId={selectedId}
        onSelect={onSelect}
        isAdmin={isAdmin}
        repositoryBacked={repositoryBacked}
        onBranchAdded={async (branch) => {
          await loadInstances();
          const list = await onEnvironmentsChanged();
          const added = list.find((entry) => entry.branch === branch);
          if (added) onSelect(added.id);
        }}
        onLinkAdded={() => void onEnvironmentsChanged()}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function BranchSwitcher({
  project,
  views,
  selectedId,
  onSelect,
  isAdmin,
  repositoryBacked,
  onBranchAdded,
  onLinkAdded,
}: {
  project: ProjectDetail;
  views: BranchView[];
  selectedId: string | null;
  onSelect: (environmentId: string) => void;
  isAdmin: boolean;
  repositoryBacked: boolean;
  onBranchAdded: (branch: string) => Promise<void>;
  onLinkAdded: () => void;
}) {
  const odooOnline = project.projectType === 'odoo_online';
  const [adding, setAdding] = useState(false);
  const hasLive = views.some((view) => view.live);
  const addLabel = repositoryBacked ? 'Add branch' : odooOnline && !hasLive ? 'Add production link' : null;
  const others = views.filter((view) => view.environment.id !== selectedId);

  if (others.length === 0 && !(isAdmin && addLabel)) return null;

  return (
    <div className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-caption font-semibold uppercase tracking-wider text-content-subtle">
          Switch to
        </span>
        {others.map((view) => (
          <button
            key={view.environment.id}
            type="button"
            onClick={() => onSelect(view.environment.id)}
            title={
              view.live
                ? `${view.label} — production. The agent only answers questions here.`
                : `${view.label} — the agent changes this ${odooOnline ? 'database' : 'branch'}.`
            }
            className="inline-flex items-center gap-2 rounded-xl border border-surface-border bg-surface-raised px-3 py-2 text-callout transition-colors hover:border-surface-strong"
          >
            {view.live ? (
              <Lock className="h-3.5 w-3.5 shrink-0 text-content-subtle" strokeWidth={1.75} aria-hidden="true" />
            ) : view.state ? (
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${DOT[view.state.tone]}`}
                role="img"
                aria-label={view.state.label}
              />
            ) : (
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-content-subtle" strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="font-medium text-content">{view.label}</span>
            <span className="text-meta text-content-subtle">{view.live ? 'production · live' : 'test'}</span>
          </button>
        ))}
        {isAdmin && addLabel && !adding ? (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-dashed border-surface-strong px-3 py-2 text-callout text-content-muted transition-colors hover:border-accent hover:text-content"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            {addLabel}
          </button>
        ) : null}
      </div>
      {adding && repositoryBacked ? (
        <AddBranchForm
          projectId={project.id}
          existing={views.map((view) => view.environment.branch)}
          onCancel={() => setAdding(false)}
          onAdded={async (branch) => {
            setAdding(false);
            await onBranchAdded(branch);
          }}
        />
      ) : null}
      {adding && odooOnline ? (
        <AddProductionLinkForm
          projectId={project.id}
          onCancel={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            onLinkAdded();
          }}
        />
      ) : null}
    </div>
  );
}

function AddBranchForm({
  projectId,
  existing,
  onCancel,
  onAdded,
}: {
  projectId: string;
  existing: string[];
  onCancel: () => void;
  onAdded: (branch: string) => Promise<void>;
}) {
  const [branches, setBranches] = useState<string[] | null>(null);
  const [branch, setBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.projects
      .remoteBranches(projectId)
      .then((result) => {
        const free = (result.branches ?? []).filter((name) => !existing.includes(name));
        setBranches(free);
        setBranch(free[0] ?? '');
      })
      .catch(() => setBranches([]));
    // Read once when the form opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!branch.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.branchInstances.provision(projectId, branch.trim());
      await onAdded(branch.trim());
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The branch could not be added.');
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="mt-3 space-y-3 rounded-2xl border border-surface-border bg-surface-raised p-4"
    >
      <div>
        <p className="text-callout font-medium text-content">Add a branch</p>
        <p className="mt-0.5 text-meta text-content-muted">
          The branch gets its own tab, its own conversations and a test instance. Starting the
          instance takes a few minutes.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {branches === null ? (
          <span className="inline-flex items-center gap-2 text-meta text-content-subtle">
            <Spinner className="h-3.5 w-3.5" /> Loading branches from the repository…
          </span>
        ) : branches.length > 0 ? (
          <select
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            disabled={busy}
            className="field-input h-9 min-w-[14rem] max-w-sm"
            aria-label="Branch"
          >
            {branches.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder="Branch name in the repository"
            disabled={busy}
            className="field-input h-9 min-w-[14rem] max-w-sm"
            aria-label="Branch"
          />
        )}
        <button type="submit" className="btn-primary btn-sm" disabled={busy || !branch.trim()}>
          {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
          {busy ? 'Adding…' : 'Add branch'}
        </button>
        <button type="button" className="btn-ghost btn-sm" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
      {error ? <p className="text-meta text-state-failure">{error}</p> : null}
    </form>
  );
}

function AddProductionLinkForm({
  projectId,
  onCancel,
  onAdded,
}: {
  projectId: string;
  onCancel: () => void;
  onAdded: () => void;
}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.projects.addEnvironment(projectId, {
        name: 'Production',
        branch: 'production',
        kind: 'production',
        url: url.trim(),
      });
      onAdded();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The production link could not be saved.');
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="mt-3 space-y-3 rounded-2xl border border-surface-border bg-surface-raised p-4"
    >
      <div>
        <p className="text-callout font-medium text-content">Add the production link</p>
        <p className="mt-0.5 text-meta text-content-muted">
          The address of the live Odoo Online database. It gets a Production tab; the agent keeps
          working on Development only.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="url"
          required
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="https://company.odoo.com"
          className="field-input h-9 min-w-[16rem] max-w-sm flex-1"
          disabled={busy}
        />
        <button type="submit" className="btn-primary btn-sm" disabled={busy || !url.trim()}>
          {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
          Save link
        </button>
        <button type="button" className="btn-ghost btn-sm" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
      {error ? <p className="text-meta text-state-failure">{error}</p> : null}
    </form>
  );
}

// ---------------------------------------------------------------------------
// The open branch
// ---------------------------------------------------------------------------

function BranchCard({
  project,
  view,
  isAdmin,
  mergeEnabled,
  repositoryBacked,
  onChanged,
  browserOpen,
  onToggleBrowser,
  extraActions,
}: {
  project: ProjectDetail;
  view: BranchView;
  isAdmin: boolean;
  mergeEnabled: boolean;
  repositoryBacked: boolean;
  onChanged: () => void;
  browserOpen?: boolean;
  onToggleBrowser?: () => void;
  extraActions?: React.ReactNode;
}) {
  const { environment, instance, live, url, state, label } = view;
  const [urlCopied, setUrlCopied] = useState(false);
  const odooOnline = project.projectType === 'odoo_online';
  const [busy, setBusy] = useState<null | 'start' | 'stop' | 'reveal' | 'create'>(null);
  const [message, setMessage] = useState<{ tone: 'success' | 'failure'; text: string } | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [deployOpen, setDeployOpen] = useState(false);
  const [password, setPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const canDeploy = isAdmin && repositoryBacked && !live && mergeEnabled;
  const instanceUsable = instance !== null && (instance.status === 'running' || instance.status === 'stopped');

  const run = async (kind: 'start' | 'stop' | 'reveal' | 'create') => {
    setBusy(kind);
    setMessage(null);
    try {
      if (kind === 'create') {
        await api.branchInstances.provision(project.id, environment.branch);
        setMessage({ tone: 'success', text: 'The test instance is starting. This takes a few minutes.' });
      } else if (instance && kind === 'start') {
        await api.branchInstances.start(project.id, instance.id);
      } else if (instance && kind === 'stop') {
        await api.branchInstances.stop(project.id, instance.id);
      } else if (instance && kind === 'reveal') {
        const { masterPassword } = await api.branchInstances.revealMasterPassword(project.id, instance.id);
        setPassword(masterPassword);
      }
      onChanged();
    } catch (caught) {
      setMessage({
        tone: 'failure',
        text: caught instanceof ApiError ? caught.message : 'The action could not be completed.',
      });
    } finally {
      setBusy(null);
    }
  };

  // Rare or risky actions live in the "…" menu, so the card shows at most
  // three buttons: Open in Odoo, Deploy to production, and the menu.
  const menu: ActionMenuItem[] = [];
  if (isAdmin && instance?.status === 'running') {
    menu.push({ label: 'Stop test instance', icon: Square, onSelect: () => void run('stop') });
  }
  if (isAdmin && instance && (instance.status === 'stopped' || instance.status === 'failed')) {
    menu.push({ label: 'Start test instance', icon: Play, onSelect: () => void run('start') });
  }
  if (isAdmin && instanceUsable) {
    menu.push({ label: 'Restore a database backup…', icon: DatabaseBackup, onSelect: () => setRestoreOpen(true) });
  }
  if (isAdmin && instance?.hasMasterPassword) {
    menu.push({ label: 'Show master password', icon: KeyRound, onSelect: () => void run('reveal') });
  }
  if (isAdmin && repositoryBacked) {
    menu.push({
      label: 'Manage all instances',
      icon: Server,
      href: `/projects/${project.id}/instances`,
      separated: menu.length > 0,
    });
  }

  const explanation = live
    ? odooOnline
      ? 'The live database. Open it from here; the agent does not work on it.'
      : 'Production. The agent only answers questions here and changes nothing. To change production, make the change on another branch and deploy it.'
    : odooOnline
      ? 'A copy of production. The agent makes its changes here.'
      : `Requests here change the ${label} branch. Check the result on its test instance, then deploy it to production.`;

  const shownUrl = url ? url.replace(/^https?:\/\//, '').replace(/\/$/, '') : null;
  const deployBlocked =
    !live && repositoryBacked && !mergeEnabled
      ? 'Blocked · this server cannot push yet'
      : null;

  return (
    <section aria-label={`Branch ${label}`} className="animate-rise-in py-4">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between lg:gap-8">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span
              className={`h-3 w-3 shrink-0 rounded-full ${
                state ? DOT[state.tone] : live ? 'bg-state-success' : 'bg-content-subtle'
              }`}
              aria-hidden="true"
            />
            <h2 className="text-[1.75rem] font-semibold leading-none tracking-tight text-content">{label}</h2>
            <span
              className={`rounded-md px-2 py-1 text-caption font-bold uppercase tracking-wider ${
                live ? 'bg-state-success/15 text-state-success' : 'bg-surface-overlay text-content-muted'
              }`}
            >
              {live ? 'Live' : 'Test'}
            </span>
            {state ? (
              <span className="text-callout font-medium text-accent">
                {state.label.replace(/^Test instance /, 'Instance ')}
              </span>
            ) : null}
          </div>
          {shownUrl ? (
            <p className="flex items-center gap-2 font-mono text-callout text-content-muted">
              <span className="break-all">{shownUrl}</span>
              <button
                type="button"
                className="icon-btn h-7 w-7 shrink-0"
                title="Copy address"
                aria-label="Copy address"
                onClick={() => {
                  void navigator.clipboard?.writeText(url ?? '');
                  setUrlCopied(true);
                  setTimeout(() => setUrlCopied(false), 1500);
                }}
              >
                {urlCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </p>
          ) : null}
          <p className="max-w-2xl text-meta text-content-subtle">{explanation}</p>
        </div>

        <div className="flex shrink-0 flex-col items-stretch gap-1.5 lg:items-end">
          <div className="flex flex-wrap items-center gap-2">
            {busy && busy !== 'create' ? <Spinner className="h-4 w-4" /> : null}
            {!live && !instance && isAdmin && repositoryBacked ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy !== null}
                onClick={() => void run('create')}
              >
                {busy === 'create' ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                )}
                Start a test instance
              </button>
            ) : null}
            {url ? (
              <a href={url} target="_blank" rel="noopener noreferrer" className="btn-secondary">
                Open in Odoo
                <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              </a>
            ) : null}
            {onToggleBrowser ? (
              <button
                type="button"
                className={`btn-secondary ${browserOpen ? 'bg-surface-overlay' : ''}`}
                aria-pressed={browserOpen}
                onClick={onToggleBrowser}
                title="Open a browser beside the conversation"
              >
                {browserOpen ? 'Hide browser' : 'Browser'}
              </button>
            ) : null}
            {extraActions}
            {canDeploy ? (
              <button
                type="button"
                className="btn-primary"
                onClick={() => setDeployOpen(true)}
                disabled={busy !== null}
              >
                <Rocket className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                Deploy to production
              </button>
            ) : null}
            {menu.length > 0 ? <ActionMenu items={menu} label={`More actions for ${label}`} /> : null}
          </div>
          {deployBlocked && isAdmin ? (
            <p className="text-meta text-state-waiting">{deployBlocked}</p>
          ) : null}
        </div>
      </div>

      {password ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-surface-overlay px-3 py-2">
          <KeyRound className="h-3.5 w-3.5 text-content-subtle" strokeWidth={1.75} aria-hidden="true" />
          <span className="text-meta text-content-muted">Master password</span>
          <code className="break-all font-mono text-meta text-content">{password}</code>
          <button
            type="button"
            className="icon-btn h-7 w-7"
            title="Copy"
            onClick={() => {
              void navigator.clipboard?.writeText(password);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          <button type="button" className="icon-btn ml-auto h-7 w-7" title="Hide" onClick={() => setPassword(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {restoreOpen && instance ? (
        <div className="mt-3">
          <DatabaseRestorePanel
            projectId={project.id}
            instance={instance}
            initiallyOpen
            onClose={() => setRestoreOpen(false)}
          />
        </div>
      ) : null}

      {message ? (
        <p className={`mt-3 text-meta ${message.tone === 'failure' ? 'text-state-failure' : 'text-state-success'}`}>
          {message.text}
        </p>
      ) : null}

      {deployOpen ? (
        <DeployDialog project={project} branch={environment} label={label} onClose={() => setDeployOpen(false)} />
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Deploy to production
// ---------------------------------------------------------------------------

type DeployStage = 'confirm' | 'merging' | 'restarting' | 'done' | 'failed';

function DeployDialog({
  project,
  branch,
  label,
  onClose,
}: {
  project: ProjectDetail;
  branch: ProjectEnvironment;
  label: string;
  onClose: () => void;
}) {
  const [stage, setStage] = useState<DeployStage>('confirm');
  const [detail, setDetail] = useState<string | null>(null);
  const servesLive =
    project.provisioning.status === 'provisioned' || project.connectedInstance?.status === 'ready';
  const working = stage === 'merging' || stage === 'restarting';

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !working) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [working, onClose]);

  const deploy = async () => {
    setDetail(null);
    try {
      setStage('merging');
      const merge = await api.projects.mergeToMain(project.id, branch.id);
      if (!merge.ok) {
        setDetail(merge.message);
        setStage('failed');
        return;
      }
      const commit = merge.commit ? ` (${merge.commit.slice(0, 8)})` : '';
      if (servesLive) {
        setStage('restarting');
        await api.projects.restart(project.id, 'main');
        setDetail(
          `${label} is merged into main${commit}. Production is being updated and restarted; it is briefly unavailable while modules upgrade.`,
        );
      } else {
        setDetail(
          `${label} is merged into main${commit}.` +
            (project.projectType === 'odoo_sh' ? ' Odoo.sh now builds and deploys main by itself.' : ''),
        );
      }
      setStage('done');
    } catch (caught) {
      setDetail(caught instanceof ApiError ? caught.message : 'The deploy could not be completed.');
      setStage('failed');
    }
  };

  const steps: { key: string; text: string }[] = [
    { key: 'merging', text: `Merge ${label} into main` },
    ...(servesLive
      ? [{ key: 'restarting', text: 'Update production: upgrade modules and restart' }]
      : project.projectType === 'odoo_sh'
        ? [{ key: 'odoosh', text: 'Odoo.sh deploys main automatically' }]
        : []),
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="deploy-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !working) onClose();
      }}
    >
      <div className="w-full max-w-md space-y-4 rounded-2xl border border-surface-border bg-surface-raised p-5 shadow-float">
        <div>
          <h2 id="deploy-title" className="text-body font-semibold text-content">
            Deploy {label} to production
          </h2>
          <p className="mt-1 text-meta text-content-muted">
            Everything on {label} goes live. Where {label} and main changed the same lines, {label}’s
            version is kept.
          </p>
        </div>

        <ol className="space-y-2">
          {steps.map((step, index) => {
            const active = stage === step.key;
            const finished = stage === 'done' || (stage === 'restarting' && step.key === 'merging');
            return (
              <li key={step.key} className="flex items-center gap-2.5 text-callout">
                <span
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-caption ${
                    finished ? 'bg-state-success text-white' : 'bg-surface-overlay text-content-subtle'
                  }`}
                >
                  {finished ? (
                    <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
                  ) : active ? (
                    <Spinner className="h-3 w-3" />
                  ) : (
                    index + 1
                  )}
                </span>
                <span className={finished || active ? 'text-content' : 'text-content-muted'}>{step.text}</span>
              </li>
            );
          })}
        </ol>

        {detail ? (
          <p className={`text-meta ${stage === 'failed' ? 'text-state-failure' : 'text-state-success'}`}>{detail}</p>
        ) : null}

        <div className="flex justify-end gap-2 pt-1">
          {stage === 'confirm' ? (
            <>
              <button type="button" className="btn-ghost btn-sm" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn-primary btn-sm" onClick={() => void deploy()}>
                <Rocket className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                Deploy now
              </button>
            </>
          ) : working ? (
            <button type="button" className="btn-secondary btn-sm" disabled>
              <Spinner className="h-3.5 w-3.5" />
              Deploying…
            </button>
          ) : (
            <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
