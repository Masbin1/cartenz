'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ExternalLink, GitBranch, Lock, Play, Plus, Rocket, Square } from 'lucide-react';
import { ApiError, api } from '@/lib/api';
import type { BranchInstance, ProjectDetail, ProjectEnvironment } from '@/lib/types';
import { Spinner } from '@/components/ui/spinner';
import { DatabaseRestorePanel } from '@/components/projects/database-restore-panel';

/**
 * The branch-scoped workspace (one tab per environment/branch).
 *
 * Every conversation belongs to one branch, the branch's own instance is
 * shown beside it, and "Deploy to production" is offered on every branch that
 * is not production itself. Odoo Online has no branches: its two tabs are the
 * Production and Development databases, and work happens on Development only.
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

/** Production first, then the default target, then by name. */
export function orderEnvironments(
  project: Pick<ProjectDetail, 'projectType'>,
  environments: ProjectEnvironment[],
): ProjectEnvironment[] {
  const rank = (entry: ProjectEnvironment) =>
    isProductionEnvironment(project, entry) ? 0 : entry.isDefaultTarget ? 1 : 2;
  return [...environments].sort(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name),
  );
}

/** The branch a workspace opens on when none is in the URL: never production if avoidable. */
export function defaultEnvironment(
  project: Pick<ProjectDetail, 'projectType'>,
  environments: ProjectEnvironment[],
): ProjectEnvironment | null {
  const workable = environments.filter((entry) => !isProductionEnvironment(project, entry));
  return (
    workable.find((entry) => entry.isDefaultTarget) ?? workable[0] ?? environments[0] ?? null
  );
}

/** The URL an environment is served at, when the portal knows it. */
function environmentUrl(
  project: ProjectDetail,
  environment: ProjectEnvironment,
  instance: BranchInstance | null,
): string | null {
  if (environment.url) return environment.url;
  if (project.projectType === 'odoo_online') {
    // The project's connection is the database the agent works on: Development.
    if (isProductionEnvironment(project, environment)) return null;
    const connection = project.connections.find((entry) => entry.connectionType === 'odoo_api');
    const url = connection?.metadata.url;
    return typeof url === 'string' ? url : null;
  }
  if (instance?.url) return instance.url;
  if (isProductionEnvironment(project, environment) || environment.branch === project.defaultBranch) {
    return project.connectedInstance?.url ?? project.provisioning.url ?? null;
  }
  return null;
}

export function BranchTabs({
  project,
  environments,
  selectedId,
  onSelect,
  isAdmin,
  onEnvironmentsChanged,
}: {
  project: ProjectDetail;
  environments: ProjectEnvironment[];
  selectedId: string | null;
  onSelect: (environmentId: string) => void;
  isAdmin: boolean;
  onEnvironmentsChanged: () => void;
}) {
  const ordered = orderEnvironments(project, environments);
  const odooOnline = project.projectType === 'odoo_online';
  const hasProduction = environments.some((entry) => isProductionEnvironment(project, entry));
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addProductionLink = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.projects.addEnvironment(project.id, {
        name: 'Production',
        branch: 'production',
        kind: 'production',
        url: url.trim(),
      });
      setAdding(false);
      setUrl('');
      onEnvironmentsChanged();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The production link could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-4 space-y-2">
      <nav aria-label="Branches" className="flex flex-wrap items-center gap-1.5">
        {ordered.map((environment) => {
          const selected = environment.id === selectedId;
          const production = isProductionEnvironment(project, environment);
          return (
            <button
              key={environment.id}
              type="button"
              onClick={() => onSelect(environment.id)}
              aria-current={selected ? 'page' : undefined}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-meta transition-colors ${
                selected
                  ? 'bg-surface-raised font-medium text-content ring-1 ring-surface-strong'
                  : 'text-content-muted ring-1 ring-surface-border hover:bg-surface-overlay/70'
              }`}
              title={`${environment.name} (${environment.branch})`}
            >
              {production ? (
                <Lock className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <GitBranch className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>{environment.name}</span>
              {!odooOnline && environment.name !== environment.branch ? (
                <span className="font-mono text-caption text-content-subtle">{environment.branch}</span>
              ) : null}
              {production ? (
                <span className="rounded-full bg-surface-overlay px-1.5 text-caption text-content-subtle">
                  production
                </span>
              ) : null}
            </button>
          );
        })}
        {isAdmin && REPOSITORY_TYPES.includes(project.projectType) ? (
          <Link
            href={`/projects/${project.id}/instances`}
            className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-meta text-content-subtle border border-dashed border-surface-border hover:text-content"
            title="Create an instance for another branch; the branch then gets its own tab"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            Branch
          </Link>
        ) : null}
        {isAdmin && odooOnline && !hasProduction && !adding ? (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-meta text-content-subtle ring-1 ring-surface-border hover:text-content"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            Production link
          </button>
        ) : null}
      </nav>
      {adding ? (
        <form onSubmit={(event) => void addProductionLink(event)} className="flex flex-wrap items-center gap-2">
          <input
            type="url"
            required
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://company.odoo.com"
            className="field-input h-8 max-w-sm flex-1 text-meta"
            disabled={busy}
          />
          <button type="submit" className="btn-secondary btn-sm" disabled={busy || !url.trim()}>
            {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
            Save
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setAdding(false)} disabled={busy}>
            Cancel
          </button>
          <span className="text-caption text-content-subtle">
            The live database. The agent keeps working on Development.
          </span>
        </form>
      ) : null}
      {error ? <p className="text-meta text-state-failure">{error}</p> : null}
    </div>
  );
}

/**
 * The selected branch's instance and actions: open, start/stop, restore a
 * database, and deploy to production.
 */
export function BranchPanel({
  project,
  environment,
  isAdmin,
  mergeEnabled,
}: {
  project: ProjectDetail;
  environment: ProjectEnvironment;
  isAdmin: boolean;
  mergeEnabled: boolean;
}) {
  const production = isProductionEnvironment(project, environment);
  const repositoryBacked = REPOSITORY_TYPES.includes(project.projectType);
  const [instance, setInstance] = useState<BranchInstance | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'success' | 'failure'; text: string } | null>(null);

  const load = useCallback(async () => {
    if (!repositoryBacked) {
      setInstance(null);
      return;
    }
    try {
      const list = await api.branchInstances.list(project.id);
      setInstance(
        list.find((entry) => entry.branch === environment.branch && entry.status !== 'torn_down') ?? null,
      );
    } catch {
      setInstance(null);
    }
  }, [project.id, environment.branch, repositoryBacked]);

  useEffect(() => {
    setMessage(null);
    void load();
  }, [load]);

  useEffect(() => {
    if (instance?.status !== 'provisioning') return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [instance?.status, load]);

  const url = environmentUrl(project, environment, instance);
  const mainInstanceServed =
    project.provisioning.status === 'provisioned' || project.connectedInstance?.status === 'ready';
  const canDeploy = isAdmin && repositoryBacked && !production && mergeEnabled;

  const startStop = async (action: 'start' | 'stop') => {
    if (!instance) return;
    setBusy(true);
    setMessage(null);
    try {
      if (action === 'start') await api.branchInstances.start(project.id, instance.id);
      else await api.branchInstances.stop(project.id, instance.id);
      await load();
    } catch (caught) {
      setMessage({ tone: 'failure', text: caught instanceof ApiError ? caught.message : `Could not ${action} the instance.` });
    } finally {
      setBusy(false);
    }
  };

  const deploy = async () => {
    if (
      !window.confirm(
        `Deploy "${environment.branch}" to production? It is merged into main (conflicts resolve in ` +
          `${environment.branch}'s favour)${mainInstanceServed ? ', then the production instance is upgraded and restarted' : ''}.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const merge = await api.projects.mergeToMain(project.id, environment.id);
      if (!merge.ok) {
        setMessage({ tone: 'failure', text: merge.message });
        return;
      }
      if (mainInstanceServed) {
        await api.projects.restart(project.id, 'main');
        setMessage({
          tone: 'success',
          text: `Merged into main at ${merge.commit?.slice(0, 8) ?? '—'}. The production instance is being upgraded and restarted.`,
        });
      } else {
        setMessage({
          tone: 'success',
          text: `Merged into main at ${merge.commit?.slice(0, 8) ?? '—'}.` +
            (project.projectType === 'odoo_sh' ? ' Odoo.sh deploys main on its own.' : ''),
        });
      }
    } catch (caught) {
      setMessage({ tone: 'failure', text: caught instanceof ApiError ? caught.message : 'The deploy failed.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-4 space-y-3 rounded-2xl border border-surface-border bg-surface-raised px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-meta">
        <span className="text-content-subtle">
          {production
            ? project.projectType === 'odoo_online'
              ? 'Live database. Read-only here: the agent works on Development.'
              : 'Production branch. Ask-only: the agent answers but does not change anything here.'
            : project.projectType === 'odoo_online'
              ? 'Development database: the agent works here.'
              : `Requests here change branch ${environment.branch}.`}
        </span>
        {instance ? (
          <span className="font-mono text-caption text-content-subtle">
            odoo-{instance.instanceName} · {instance.status.replace('_', ' ')}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {isAdmin && instance && (instance.status === 'stopped' || instance.status === 'failed') ? (
            <button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={() => void startStop('start')}>
              <Play className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              Start
            </button>
          ) : null}
          {isAdmin && instance?.status === 'running' ? (
            <button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={() => void startStop('stop')}>
              <Square className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              Stop
            </button>
          ) : null}
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="btn-secondary btn-sm">
              Open Odoo
              <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            </a>
          ) : null}
          {canDeploy ? (
            <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => void deploy()}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : <Rocket className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />}
              Deploy to production
            </button>
          ) : null}
        </div>
      </div>
      {isAdmin && instance && (instance.status === 'running' || instance.status === 'stopped') ? (
        <DatabaseRestorePanel projectId={project.id} instance={instance} />
      ) : null}
      {message ? (
        <p className={`text-meta ${message.tone === 'failure' ? 'text-state-failure' : 'text-state-success'}`}>
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
