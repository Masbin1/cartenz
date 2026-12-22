'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { ExternalLink, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type { BranchInstance, BranchInstanceCapabilities, ProjectDetail } from '@/lib/types';
import { AppShell } from '@/components/ui/app-shell';
import { BackLink, PageHeader } from '@/components/ui/page';
import { Alert } from '@/components/ui/alert';
import { StatusDot } from '@/components/ui/status-dot';
import { Spinner, PageLoading } from '@/components/ui/spinner';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { DatabaseRestorePanel } from '@/components/projects/database-restore-panel';

function statusTone(status: BranchInstance['status']): 'success' | 'idle' | 'waiting' | 'failure' {
  switch (status) {
    case 'running': return 'success';
    case 'stopped': return 'idle';
    case 'provisioning': return 'waiting';
    case 'failed': return 'failure';
    case 'torn_down': return 'idle';
  }
}

function statusLabel(status: BranchInstance['status']): string {
  switch (status) {
    case 'running': return 'Running';
    case 'stopped': return 'Stopped';
    case 'provisioning': return 'Provisioning…';
    case 'failed': return 'Failed';
    case 'torn_down': return 'Torn down';
  }
}

export default function BranchInstancesPage() {
  const { loading, user } = useRequireAuth();
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [instances, setInstances] = useState<BranchInstance[] | null>(null);
  const [capabilities, setCapabilities] = useState<BranchInstanceCapabilities | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [provisioning, setProvisioning] = useState(false);
  const [newBranch, setNewBranch] = useState('');
  const [availableBranches, setAvailableBranches] = useState<string[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Above every early return: hooks must run in the same order on each render.
  const [revealed, setRevealed] = useState<Record<string, string>>({});

  const isAdmin = user?.isAdmin ?? false;

  const load = useCallback(async () => {
    try {
      const [proj, list, caps] = await Promise.all([
        api.projects.get(projectId),
        api.branchInstances.list(projectId),
        api.branchInstances.capabilities(projectId),
      ]);
      setProject(proj);
      setInstances(list);
      setCapabilities(caps);
      // Load branch list (best-effort — not all project types have remote branches)
      if (['on_premise', 'odoo_sh', 'repository', 'ai_project'].includes(proj.projectType)) {
        setLoadingBranches(true);
        api.projects.remoteBranches(projectId)
          .then((r) => {
            const branches = r.branches ?? [];
            setAvailableBranches(branches);
            if (branches.length > 0 && !newBranch) setNewBranch(branches[0]);
          })
          .catch(() => undefined)
          .finally(() => setLoadingBranches(false));
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not load instances.');
    }
  }, [projectId]);

  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  // Auto-refresh while any instance is provisioning
  useEffect(() => {
    const hasProvisioning = instances?.some((i) => i.status === 'provisioning');
    if (!hasProvisioning) return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [instances, load]);

  if (loading || !user) return <PageLoading label="Loading instances" />;

  const provision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBranch.trim()) return;
    setProvisioning(true);
    setError(null);
    try {
      await api.branchInstances.provision(projectId, newBranch.trim());
      setNewBranch('');
      setNotice(`Instance for branch "${newBranch.trim()}" is being provisioned.`);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not provision instance.');
    } finally {
      setProvisioning(false);
    }
  };

  const start = async (instance: BranchInstance) => {
    setBusyId(instance.id);
    setError(null);
    try {
      await api.branchInstances.start(projectId, instance.id);
      setNotice(`Instance "${instance.instanceName}" started.`);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not start instance.');
    } finally {
      setBusyId(null);
    }
  };

  const stop = async (instance: BranchInstance) => {
    setBusyId(instance.id);
    setError(null);
    try {
      await api.branchInstances.stop(projectId, instance.id);
      setNotice(`Instance "${instance.instanceName}" stopped.`);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not stop instance.');
    } finally {
      setBusyId(null);
    }
  };

  const reveal = async (instance: BranchInstance) => {
    setBusyId(instance.id);
    setError(null);
    try {
      const { masterPassword } = await api.branchInstances.revealMasterPassword(projectId, instance.id);
      setRevealed((current) => ({ ...current, [instance.id]: masterPassword }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The master password could not be revealed.');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (instance: BranchInstance) => {
    if (!window.confirm(`Permanently remove the instance for branch "${instance.branch}"? This deletes odoo-${instance.instanceName}.service, its database, files, Nginx site and certificate. No backup is taken. This cannot be undone.`)) return;
    setBusyId(instance.id);
    setError(null);
    try {
      await api.branchInstances.remove(projectId, instance.id);
      setNotice(`Instance "${instance.instanceName}" removed.`);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not remove instance.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <AppShell>
      <div className="page">
        <BackLink href={`/projects/${projectId}`} label={project?.name ?? 'Project'} />
        <PageHeader
          title="Branch instances"
          description="One Odoo instance per branch. Each runs as its own systemd unit, database and Nginx vhost."
        />

        {error ? <Alert tone="error">{error}</Alert> : null}
        {notice ? <Alert tone="success">{notice}</Alert> : null}

        {/* Provision form */}
        {isAdmin && capabilities?.provisionAvailable ? (
          <form onSubmit={(e) => void provision(e)} className="rounded-2xl border border-surface-border bg-surface-raised p-5 space-y-3">
            <p className="text-callout font-semibold text-content">New instance</p>
            <div className="flex gap-3">
              {availableBranches.length > 0 ? (
                <select
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                  className="field-input flex-1"
                  disabled={provisioning}
                >
                  {availableBranches
                    .filter((b) => !instances?.some((i) => i.branch === b && i.status !== 'torn_down'))
                    .map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                  placeholder={loadingBranches ? 'Loading branches…' : 'Branch name, e.g. staging'}
                  className="field-input flex-1"
                  disabled={provisioning || loadingBranches}
                />
              )}
              <button type="submit" disabled={provisioning || !newBranch.trim()} className="btn-primary shrink-0">
                {provisioning ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-4 w-4" strokeWidth={1.75} />}
                {provisioning ? 'Provisioning…' : 'Create'}
              </button>
            </div>
            <p className="text-meta text-content-subtle">
              Instance name: <span className="font-mono">{newBranch.trim() ? previewInstanceName(project?.name ?? '', newBranch.trim()) : '—'}</span>
              {' '}— served at <span className="font-mono">https://&lt;instance&gt;.&lt;base-domain&gt;</span> once provisioning finishes (a few minutes).
            </p>
          </form>
        ) : capabilities && !capabilities.provisionAvailable && isAdmin ? (
          <Alert tone="info">
            Provisioning is not enabled on this deployment. It needs <code className="code-chip">PROJECT_PROVISIONING_ENABLED=true</code>, a <code className="code-chip">PROJECT_BASE_DOMAIN</code> and HTTPS (<code className="code-chip">PROJECT_HTTPS_ENABLED</code>, <code className="code-chip">PROJECT_HTTPS_EMAIL</code>).
          </Alert>
        ) : null}

        {/* Instance list */}
        {instances === null ? (
          <div className="space-y-3">
            {[0, 1].map((i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}
          </div>
        ) : instances.length === 0 ? (
          <EmptyState
            title="No instances yet"
            description={isAdmin && capabilities?.provisionAvailable
              ? (availableBranches.length > 0 ? 'Select a branch above to provision the first instance.' : 'Enter a branch name above to provision the first instance.')
              : 'No branch instances have been provisioned for this project.'}
          />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {instances.map((instance) => {
              const busy = busyId === instance.id;
              const canStart = instance.status === 'stopped' || instance.status === 'failed';
              const canStop = instance.status === 'running';
              // Admins only (the API refuses anyone else too).
              const canRemove = isAdmin && instance.status !== 'running' && instance.status !== 'provisioning';

              return (
                <div
                  key={instance.id}
                  className="flex flex-col rounded-2xl border border-surface-border bg-surface-raised p-5 gap-3"
                >
                  {/* Header */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-semibold text-body text-content truncate">
                        {instance.branch}
                      </p>
                      <p className="font-mono text-caption text-content-subtle truncate">
                        odoo-{instance.instanceName}
                      </p>
                    </div>
                    <StatusDot size="small" tone={statusTone(instance.status)}>
                      {statusLabel(instance.status)}
                    </StatusDot>
                  </div>

                  {/* Meta */}
                  <div className="flex flex-wrap gap-2 text-meta text-content-subtle">
                    {instance.odooVersion ? (
                      <span className="rounded-full bg-surface-overlay px-2 py-0.5 text-caption">
                        Odoo {instance.odooVersion}
                      </span>
                    ) : null}
                    <span className="rounded-full bg-surface-overlay px-2 py-0.5 text-caption capitalize">
                      {instance.odooEdition}
                    </span>
                    {instance.port ? (
                      <span className="rounded-full bg-surface-overlay px-2 py-0.5 font-mono text-caption">
                        :{instance.port}
                      </span>
                    ) : null}
                  </div>

                  {/* Error */}
                  {instance.error ? (
                    <p className="text-meta text-state-failure line-clamp-2">{instance.error}</p>
                  ) : null}

                  {/* Master password: for /web/database/manager (restore a backup) */}
                  {isAdmin && instance.hasMasterPassword && instance.status !== 'torn_down' ? (
                    <div className="space-y-1 text-meta">
                      {revealed[instance.id] ? (
                        <>
                          <p className="text-content-subtle">Master password — store it safely:</p>
                          <code className="code-chip block select-all break-all">{revealed[instance.id]}</code>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void reveal(instance)}
                          className="btn-secondary btn-sm"
                        >
                          Reveal master password
                        </button>
                      )}
                      {instance.url ? (
                        <a
                          href={`${instance.url.replace(/\/+$/, '')}/web/database/manager`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block text-accent hover:underline"
                        >
                          Database manager (restore / duplicate)
                        </a>
                      ) : null}
                      <p className="text-content-subtle">
                        Restore as <span className="font-mono">{instance.instanceName}</span> or{' '}
                        <span className="font-mono">{instance.instanceName}_&lt;name&gt;</span>; other names are hidden by the dbfilter.
                      </p>
                    </div>
                  ) : null}

                  {/* Restore a backup zip as <instance>_<label> (admins only) */}
                  {isAdmin && (instance.status === 'running' || instance.status === 'stopped') ? (
                    <DatabaseRestorePanel projectId={projectId} instance={instance} />
                  ) : null}

                  {/* Actions */}
                  {isAdmin ? (
                    <div className="flex flex-wrap items-center gap-2 mt-auto pt-2 border-t border-surface-border">
                      {capabilities?.startStopAvailable && canStart ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void start(instance)}
                          className="btn-secondary btn-sm"
                        >
                          {busy ? <Spinner className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />}
                          Start
                        </button>
                      ) : null}
                      {capabilities?.startStopAvailable && canStop ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void stop(instance)}
                          className="btn-secondary btn-sm"
                        >
                          {busy ? <Spinner className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />}
                          Stop
                        </button>
                      ) : null}
                      {instance.url ? (
                        <a
                          href={instance.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-meta font-medium text-accent hover:underline ml-auto"
                        >
                          Open Odoo
                          <ExternalLink className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        </a>
                      ) : null}
                      {canRemove ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void remove(instance)}
                          className="icon-btn h-7 w-7 text-state-failure hover:bg-state-failure/10 ml-auto"
                          title="Remove instance record"
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : instance.url ? (
                    <div className="mt-auto pt-2 border-t border-surface-border">
                      <a
                        href={instance.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-meta font-medium text-accent hover:underline"
                      >
                        Open Odoo
                        <ExternalLink className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      </a>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </AppShell>
  );
}

/**
 * Mirrors the backend's deriveInstanceName (project-branch-instance.service.ts)
 * closely enough for a preview: names longer than 31 characters are shortened
 * and suffixed with a hash by the backend, so the preview says so instead of
 * guessing the hash.
 */
function previewInstanceName(projectName: string, branch: string): string {
  const slug = (value: string) =>
    value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const full = `${slug(projectName) || 'project'}-${slug(branch) || 'branch'}`;
  return full.length <= 31 ? full : `${full.slice(0, 24).replace(/-+$/, '')}… (shortened)`;
}
