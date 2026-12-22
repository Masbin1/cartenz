'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ArrowUpRight, Copy, GitBranch, MessageSquarePlus, Settings2 } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import { AppShell } from '@/components/ui/app-shell';
import { PageLoading, Spinner } from '@/components/ui/spinner';
import { StatusBadge } from '@/components/ui/status-badge';
import { StatusDot, type StatusTone } from '@/components/ui/status-dot';
import { EmptyState } from '@/components/ui/empty-state';
import { Alert } from '@/components/ui/alert';
import { BackLink, PageHeader } from '@/components/ui/page';
import { Section } from '@/components/ui/section';
import { Disclosure } from '@/components/ui/disclosure';
import { DetailItem, DetailList } from '@/components/ui/detail-list';
import { Skeleton, SkeletonRows, SkeletonText } from '@/components/ui/skeleton';
import { PROJECT_TYPE_LABELS, humanise, relativeTime } from '@/lib/format';
import { gapTaskHref, isConfigurationGap } from '@/lib/gap-task';
import {
  appLabel,
  odooOnlineInstanceUrl,
  trialFillBookmarklet,
  trialSignupUrl,
} from '@/lib/odoo-online-apps';
import type {
  BackupSummary,
  CheckoutStatus,
  ProjectConnection,
  ProjectDetail,
  ProjectProvisioningInfo,
  ProjectRestartInfo,
  ProjectDbSetupInfo,
  RestoredInstanceInfo,
  ConnectedInstanceInfo,
  OdooOnlineSignup,
} from '@/lib/types';
import { RestoredInstancePanel } from '@/components/projects/restored-instance-panel';
import { ConnectedInstancePanel } from '@/components/projects/connected-instance-panel';
import { OdooShSetupPanel } from '@/components/projects/odoo-sh-setup-panel';
import { DeployWebhookPanel, InstanceLogsPanel } from '@/components/projects/instance-estate-panels';
import { odooShSignupOf } from '@/lib/odoo-sh';

/**
 * The shape `project.restoredInstance` falls back to when it is absent from
 * the API response - an older backend build still running (predates
 * ADR-067's field) or any other gap between frontend and backend deploys.
 * Rendering as "no restored copy" here is what keeps a rolling deploy from
 * crashing this page instead of just hiding one panel.
 */
const NO_RESTORED_INSTANCE: RestoredInstanceInfo = {
  status: 'none',
  instanceName: null,
  port: null,
  backupFile: null,
  error: null,
  restoredAt: null,
};

/** ADR-069's counterpart to NO_RESTORED_INSTANCE, for the same rolling-deploy reason. */
const NO_CONNECTED_INSTANCE: ConnectedInstanceInfo = {
  status: 'none',
  instanceName: null,
  port: null,
  url: null,
  error: null,
  createdAt: null,
  hasMasterPassword: false,
};

/**
 * The instance's provisioning state, in the words a person would use. Shown
 * under the project name and again at the head of the instance section, so the
 * one thing that changes on its own is the first thing read.
 */
const INSTANCE_STATE: Record<
  ProjectProvisioningInfo['status'],
  { tone: StatusTone; label: string; pulse: boolean }
> = {
  none: { tone: 'idle', label: 'No instance', pulse: false },
  pending: { tone: 'running', label: 'Installing modules', pulse: true },
  provisioned: { tone: 'success', label: 'Instance ready', pulse: false },
  failed: { tone: 'failure', label: 'Provisioning failed', pulse: false },
};

/**
 * The Odoo Online project has no provisioning step of its own: the operator
 * connects an instance that already exists, and its address is whatever they
 * pasted into the connection's credentials. We read it back out of the
 * connection's metadata rather than asking them to remember or re-find it.
 */
interface OdooOnlineInstance {
  url: string | null;
  database: string | null;
  status: ProjectConnection['status'];
}

function odooOnlineInstanceOf(project: ProjectDetail): OdooOnlineInstance | null {
  const connection = project.connections.find((c) => c.connectionType === 'odoo_api');
  if (!connection) return null;
  const url = typeof connection.metadata.url === 'string' ? connection.metadata.url : null;
  const database = typeof connection.metadata.db === 'string' ? connection.metadata.db : null;
  return { url, database, status: connection.status };
}

/**
 * The signup plan recorded when an Odoo Online project was created with AI,
 * read back from the project's `environmentConfig`. Null for anything else -
 * including an Odoo Online project connected the older way, which never had a
 * plan and reaches the ordinary overview instead.
 */
function odooOnlineSignupOf(project: ProjectDetail): OdooOnlineSignup | null {
  if (project.projectType !== 'odoo_online') return null;
  const signup = project.environmentConfig?.signup;
  if (!signup || typeof signup !== 'object') return null;

  const value = signup as Record<string, unknown>;
  if (typeof value.subdomain !== 'string' || value.subdomain.length === 0) return null;

  return {
    subdomain: value.subdomain,
    companyName: typeof value.companyName === 'string' ? value.companyName : '',
    adminEmail: typeof value.adminEmail === 'string' ? value.adminEmail : '',
    countryCode: typeof value.countryCode === 'string' ? value.countryCode : '',
    apps: Array.isArray(value.apps)
      ? value.apps.filter((name): name is string => typeof name === 'string')
      : [],
    fullName: typeof value.fullName === 'string' ? value.fullName : undefined,
    phone: typeof value.phone === 'string' ? value.phone : undefined,
    lang: typeof value.lang === 'string' ? value.lang : undefined,
    companySize: typeof value.companySize === 'string' ? value.companySize : undefined,
    plan: typeof value.plan === 'string' ? value.plan : undefined,
  };
}

const ODOO_ONLINE_STATE: Record<
  ProjectConnection['status'],
  { tone: StatusTone; label: string; pulse: boolean }
> = {
  connected: { tone: 'success', label: 'Connected', pulse: false },
  pending: { tone: 'running', label: 'Connecting', pulse: true },
  error: { tone: 'failure', label: 'Connection error', pulse: false },
  disabled: { tone: 'idle', label: 'Disabled', pulse: false },
};

/**
 * The project's workspace page. The name dominates, its state sits directly
 * beneath it, and the page then reads from what is happening now (the instance,
 * recent tasks) down to how the project is configured. Identifiers, long lists
 * and credentials are kept lower and behind disclosures.
 */
export default function ProjectDetailPage() {
  const { loading, user } = useRequireAuth();
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setProject(await api.projects.get(projectId));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The project could not be loaded.');
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * ADR-056: a queued selective install is the one project state that changes
   * without anyone doing anything, so the page watches it.
   *
   * Three seconds: fast enough that the transition to `provisioned` reads as
   * the page having noticed rather than the person having refreshed, slow
   * enough that a multi-minute install is not thousands of requests. The timer
   * stops as soon as the status leaves `pending`, because a finished install
   * never changes again on its own.
   */
  // ADR-067: a queued restored copy changes on its own in the same way.
  // ADR-069: so does a connected project's own instance being created.
  const watching =
    project?.provisioning.status === 'pending' ||
    project?.restoredInstance?.status === 'pending' ||
    project?.connectedInstance?.status === 'pending';

  useEffect(() => {
    if (!watching) return;

    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [watching, load]);

  if (loading || !user) return <PageLoading />;

  if (error) {
    return (
      <AppShell>
        <div className="page">
          <BackLink href="/projects" label="Projects" />
          <div className="max-w-2xl">
            <Alert tone="error" title="Project unavailable">
              {error}
            </Alert>
          </div>
        </div>
      </AppShell>
    );
  }

  if (!project) return <ProjectDetailSkeleton />;

  const grantedPermissions = Object.entries(project.agentPermissions);
  const grantedCount = grantedPermissions.filter(([, granted]) => granted).length;
  const odooOnline = project.projectType === 'odoo_online' ? odooOnlineInstanceOf(project) : null;
  const odooShSignup = odooShSignupOf(project);
  const instance = odooOnline ? ODOO_ONLINE_STATE[odooOnline.status] : INSTANCE_STATE[project.provisioning.status];
  const hasInstance =
    project.provisioning.status !== 'none' || project.connectedInstance?.status === 'ready';
  const workspaceHref = `/projects/${project.id}/agent`;

  return (
    <AppShell>
      <div className="page">
        <PageHeader
          back={{ href: '/projects', label: 'Projects' }}
          title={<span className="break-words">{project.name}</span>}
          meta={
            <>
              <StatusDot tone={instance.tone} pulse={instance.pulse} size="small">
                {instance.label}
              </StatusDot>
              <MetaFact>
                {project.odooVersion ? `Odoo ${project.odooVersion}` : 'Odoo version not set'}
              </MetaFact>
              <MetaFact>{PROJECT_TYPE_LABELS[project.projectType] ?? project.projectType}</MetaFact>
              <MetaFact className="hidden sm:inline-flex">
                <GitBranch className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                <span className="font-mono text-caption">{project.defaultBranch}</span>
              </MetaFact>
              <MetaFact className="hidden sm:inline-flex">
                Updated {relativeTime(project.updatedAt)}
              </MetaFact>
            </>
          }
          actions={
            <>
              {['on_premise', 'odoo_sh', 'repository', 'ai_project'].includes(project.projectType) ? (
                <Link href={`/projects/${project.id}/instances`} className="btn-secondary">
                  Manage instances
                </Link>
              ) : null}
              <Link href={`/projects/${project.id}/settings`} className="btn-secondary">
                <Settings2 className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
                Settings
              </Link>
              {odooOnline?.url ? (
                <a href={odooOnline.url} target="_blank" rel="noreferrer" className="btn-secondary">
                  Open Odoo
                  <ArrowUpRight className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
                </a>
              ) : null}
              <Link href={workspaceHref} className="btn-primary">
                Open branches
              </Link>
            </>
          }
        />

        <div className="grid gap-12 lg:grid-cols-3 lg:gap-16">
          <div className="min-w-0 space-y-12 lg:col-span-2 lg:space-y-16">
            {odooOnline ? (
              <OdooOnlineInstanceOverview projectId={project.id} instance={odooOnline} />
            ) : project.projectType === 'odoo_online' ? (
              <OdooOnlineSetupPanel
                projectId={project.id}
                signup={odooOnlineSignupOf(project)}
                onConnected={() => void load()}
              />
            ) : odooShSignup && !project.repositoryUrl ? (
              <OdooShSetupPanel
                projectId={project.id}
                signup={odooShSignup}
                onConnected={() => void load()}
              />
            ) : hasInstance ? (
              <InstanceOverview provisioning={project.provisioning} />
            ) : null}

            <Section
              title="Recent tasks"
              actions={
                project.recentTasks.length > 0 ? (
                  <Link href={workspaceHref} className="link-quiet text-callout">
                    View all
                  </Link>
                ) : null
              }
            >
              {project.recentTasks.length === 0 ? (
                <div className="panel">
                  <EmptyState
                    compact
                    icon={MessageSquarePlus}
                    title="No tasks yet"
                    description="Open the workspace and describe the change you want in plain language."
                    action={
                      <Link href={workspaceHref} className="btn-secondary">
                        Start a task
                      </Link>
                    }
                  />
                </div>
              ) : (
                <ul className="-mx-4 space-y-0.5">
                  {project.recentTasks.map((task) => (
                    <li key={task.id}>
                      <Link
                        href={`/projects/${project.id}/agent?task=${task.id}`}
                        className="list-row items-start"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="line-clamp-2 text-body font-medium text-content">
                            {task.prompt}
                          </p>
                          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-meta text-content-subtle">
                            <span className="hidden font-mono text-caption sm:inline">
                              {task.reference}
                            </span>
                            {task.branch ? (
                              <span className="hidden min-w-0 truncate font-mono text-caption sm:inline">
                                {task.branch}
                              </span>
                            ) : null}
                            <span>{relativeTime(task.createdAt)}</span>
                          </p>
                        </div>
                        <StatusBadge status={task.status} className="mt-0.5 shrink-0" />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            {hasInstance ? (
              <InstanceOperations
                projectId={project.id}
                provisioning={project.provisioning}
                connectedInstanceReady={project.connectedInstance?.status === 'ready'}
                restart={project.restart}
                dbSetup={project.dbSetup}
                repositoryUrl={project.repositoryUrl}
                defaultBranch={project.defaultBranch}
                isAdmin={user.isAdmin}
              />
            ) : null}

            {/*
              Shown for every project whose customer instance is an odoo.sh one.
              The gate is the project's type, not the legacy `link.isOdoosh`
              checkbox: connect-existing creates `odoo_sh` projects and that
              checkbox was easy to leave unticked, which hid this whole panel
              for a project that plainly is an odoo.sh one. `link.isOdoosh`
              stays in the condition so an older row still shows it, and the
              restored row keeps it visible on any type once a copy exists.
            */}
            {/*
              ADR-069: a connected odoo.sh project's own, empty instance on
              HTTPS, which the owner fills through /web/database/manager.
              Offered on every odoo_sh project, and kept visible for any
              project that already has one.
            */}
            {project.projectType === 'odoo_sh' ||
            (project.connectedInstance && project.connectedInstance.status !== 'none') ? (
              <ConnectedInstancePanel
                projectId={project.id}
                instance={project.connectedInstance ?? NO_CONNECTED_INSTANCE}
                isAdmin={user.isAdmin}
                onQueued={() => void load()}
              />
            ) : null}

            {project.link.isOdoosh ||
            project.projectType === 'odoo_sh' ||
            (project.restoredInstance && project.restoredInstance.status !== 'none') ? (
              <RestoredInstancePanel
                projectId={project.id}
                restored={project.restoredInstance ?? NO_RESTORED_INSTANCE}
                isAdmin={user.isAdmin}
                onQueued={() => void load()}
              />
            ) : null}

            {project.repositoryUrl ? (
              <CheckoutPanel projectId={project.id} defaultBranch={project.defaultBranch} />
            ) : null}

            {project.memory ? (
              <Section
                title="What the agent found"
                description={`Analysed from the repository ${relativeTime(project.memory.updatedAt)}.`}
              >
                <div className="space-y-8">
                  <DetailList columns={3}>
                    <DetailItem label="Odoo version">
                      {project.memory.detectedOdooVersion ?? 'Not determined'}
                      {project.memory.detectedOdooVersion &&
                      project.odooVersion &&
                      project.memory.detectedOdooVersion !== project.odooVersion ? (
                        <span className="mt-0.5 block text-meta text-state-waiting">
                          The project is set to {project.odooVersion}
                        </span>
                      ) : null}
                    </DetailItem>
                    <DetailItem label="Python version">
                      {project.memory.pythonVersion ?? 'Not declared'}
                    </DetailItem>
                    <DetailItem label="Files">
                      {String(project.memory.repositoryStructure?.totalFiles ?? 0)}
                    </DetailItem>
                  </DetailList>

                  {project.memory.notes.length > 0 ? (
                    <Alert tone="warning" title="Observations">
                      <ul className="space-y-1">
                        {project.memory.notes.map((note) => (
                          <li key={note}>{note}</li>
                        ))}
                      </ul>
                    </Alert>
                  ) : null}

                  {project.memory.modules.length > 0 ? (
                    <Disclosure
                      summary="Modules in the repository"
                      hint={project.memory.modules.length}
                    >
                      <ul className="divide-y divide-surface-border/70 border-y border-surface-border/70">
                        {project.memory.modules.map((module) => (
                          <li
                            key={module.path}
                            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
                          >
                            <span className="min-w-0">
                              <span className="font-mono text-meta text-content">
                                {module.technicalName}
                              </span>
                              {module.name ? (
                                <span className="ml-2 text-callout text-content-muted">
                                  {module.name}
                                </span>
                              ) : null}
                              {module.isApplication ? (
                                <span className="ml-2 text-meta text-content-subtle">
                                  · Application
                                </span>
                              ) : null}
                              {module.installable === false ? (
                                <span className="ml-2 text-meta text-state-waiting">
                                  Not installable
                                </span>
                              ) : null}
                            </span>
                            <span className="shrink-0 font-mono text-caption text-content-subtle">
                              {module.version ?? 'no version'} · {module.fileCount} files
                            </span>
                          </li>
                        ))}
                      </ul>
                    </Disclosure>
                  ) : null}

                  <p className="max-w-2xl text-meta text-content-subtle">
                    Read from the repository&rsquo;s own manifests and file names. Manifests are
                    parsed as text and never executed, and this record holds technical facts only,
                    never customer data.
                  </p>
                </div>
              </Section>
            ) : null}

            {project.specification ? (
              <Section
                title="Specification"
                description={`Version ${project.specificationVersion}`}
              >
                <div className="space-y-6">
                  <p className="max-w-2xl whitespace-pre-line text-body text-content-muted">
                    {project.specification.description}
                  </p>
                  <p className="text-meta text-content-subtle">
                    Target environment:{' '}
                    <span className="text-content-muted">
                      {project.specification.deployment.environment}
                    </span>
                  </p>
                  {/* Older projects carry a requirement list; a brief-only project does not. */}
                  {project.specification.requirements.length > 0 ? (
                    <Disclosure
                      summary="Requirements"
                      hint={project.specification.requirements.length}
                    >
                      <ul className="space-y-3">
                        {project.specification.requirements.map((requirement) => {
                          const isGap = isConfigurationGap(requirement);
                          return (
                            <li key={requirement.id} className="flex gap-3">
                              <span className="mt-0.5 w-14 shrink-0 font-mono text-caption text-content-subtle">
                                {requirement.id}
                              </span>
                              <span className="min-w-0 flex-1 text-callout text-content">
                                <span className="flex flex-wrap items-baseline gap-2">
                                  <span>{requirement.title}</span>
                                  {isGap ? (
                                    <span className="rounded-full bg-surface-overlay px-2 py-0.5 text-caption font-medium text-content-subtle">
                                      Configuration gap
                                    </span>
                                  ) : null}
                                </span>
                                {requirement.detail ? (
                                  <span className="block text-content-muted">{requirement.detail}</span>
                                ) : null}
                                {isGap ? (
                                  <Link
                                    href={gapTaskHref(project.id, requirement.id)}
                                    className="link-quiet mt-1 inline-block text-caption"
                                  >
                                    Open as task
                                  </Link>
                                ) : null}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </Disclosure>
                  ) : null}
                </div>
              </Section>
            ) : null}
          </div>

          <aside className="min-w-0 space-y-10 lg:border-l lg:border-surface-border lg:pl-10">
            <Section size="small" title="Details">
              <DetailList>
                <DetailItem label="Odoo version">{project.odooVersion ?? 'Not set'}</DetailItem>
                <DetailItem label="Odoo edition">
                  {project.odooEdition === 'community' ? 'Community' : 'Enterprise'}
                </DetailItem>
                <DetailItem label="Default branch" mono>
                  {project.defaultBranch}
                </DetailItem>
                <DetailItem label="Repository" mono>
                  <span className="break-all">{project.repositoryUrl ?? 'None connected'}</span>
                </DetailItem>
                <DetailItem label="Your access">{humanise(project.accessReason)}</DetailItem>
                <DetailItem label="Created">{relativeTime(project.createdAt)}</DetailItem>
              </DetailList>
              {project.link.projectUrl ? (
                <Disclosure
                  summary="Linked instance"
                  hint={project.link.isOdoosh ? 'Odoo.sh' : 'On-premise'}
                  className="mt-6"
                >
                  <DetailList>
                    <DetailItem label="URL" mono>
                      <span className="break-all">{project.link.projectUrl}</span>
                    </DetailItem>
                    <DetailItem label="Database" mono>
                      {project.link.database ?? 'Not set'}
                    </DetailItem>
                    <DetailItem label="Kind">
                      {project.link.isOdoosh ? 'Odoo.sh' : 'On-premise'}
                    </DetailItem>
                  </DetailList>
                </Disclosure>
              ) : null}
            </Section>

            <Section size="small" title="Connections">
              {project.connections.length === 0 ? (
                <p className="text-callout text-content-muted">
                  No connection configured. The agent cannot reach a repository until one exists.
                </p>
              ) : (
                <ul className="space-y-4">
                  {project.connections.map((connection) => (
                    <li key={connection.id}>
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-callout font-medium text-content">
                          {humanise(connection.connectionType)}
                        </span>
                        <StatusDot
                          size="small"
                          tone={
                            connection.status === 'connected'
                              ? 'success'
                              : connection.status === 'error'
                                ? 'failure'
                                : 'idle'
                          }
                        >
                          {humanise(connection.status)}
                        </StatusDot>
                      </div>
                      <p className="mt-0.5 text-meta text-content-subtle">
                        {connection.hasCredentials
                          ? 'Credential held (encrypted, never returned)'
                          : 'No credential held'}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section
              size="small"
              title="Agent permissions"
              actions={
                <Link href={`/projects/${project.id}/settings`} className="link text-callout">
                  Change
                </Link>
              }
            >
              <p className="text-callout text-content-muted">
                {grantedCount} of {grantedPermissions.length} granted
              </p>
              <Disclosure summary="Show permissions" className="mt-2">
                <ul className="space-y-2.5">
                  {grantedPermissions.map(([permission, granted]) => (
                    <li key={permission} className="flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate text-callout text-content-muted">
                        {humanise(permission)}
                      </span>
                      <StatusDot size="small" tone={granted ? 'success' : 'idle'}>
                        {granted ? 'Granted' : 'Denied'}
                      </StatusDot>
                    </li>
                  ))}
                </ul>
              </Disclosure>
              <p className="mt-4 text-meta text-content-subtle">
                Database export and backup are never grantable. Production database records are
                denied by default and are not read, transmitted or stored.
              </p>
            </Section>

            {project.description ? (
              <Section size="small" title="Description">
                <p className="whitespace-pre-line break-words text-callout text-content-muted">
                  {project.description}
                </p>
              </Section>
            ) : null}
          </aside>
        </div>
      </div>
    </AppShell>
  );
}

/** One quiet fact in the header's meta row. */
function MetaFact({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-meta text-content-subtle ${className}`}>
      {children}
    </span>
  );
}

/**
 * The page frame while the project loads: the same header and two columns,
 * with placeholders where the content will land, so nothing jumps on arrival.
 */
function ProjectDetailSkeleton() {
  return (
    <AppShell>
      <div className="page" role="status" aria-label="Loading project">
        <BackLink href="/projects" label="Projects" />
        <div className="mb-10 space-y-4 sm:mb-12">
          <Skeleton className="h-10 w-2/3 max-w-md" />
          <Skeleton className="h-4 w-1/2 max-w-sm" />
          <Skeleton className="h-3.5 w-3/4 max-w-lg" />
        </div>
        <div className="grid gap-12 lg:grid-cols-3 lg:gap-16">
          <div className="space-y-12 lg:col-span-2">
            <div className="space-y-4">
              <Skeleton className="h-6 w-32" />
              <SkeletonText lines={2} />
            </div>
            <div className="space-y-4">
              <Skeleton className="h-6 w-40" />
              <SkeletonRows rows={4} className="-mx-4" />
            </div>
          </div>
          <div className="space-y-4">
            <Skeleton className="h-5 w-24" />
            <SkeletonText lines={6} />
          </div>
        </div>
      </div>
    </AppShell>
  );
}

/**
 * The Odoo Online counterpart to `InstanceOverview`. Nothing here is
 * provisioned by Cartenz, so the section's job is orientation: which instance
 * this project talks to, and a way to open it. The URL is the one saved with
 * the connection, which is also the address the agent writes to.
 */
function OdooOnlineInstanceOverview({
  projectId,
  instance,
}: {
  projectId: string;
  instance: OdooOnlineInstance;
}) {
  const state = ODOO_ONLINE_STATE[instance.status];

  return (
    <Section
      title="Odoo instance"
      actions={
        <Link href={`/projects/${projectId}/settings`} className="link-quiet text-callout">
          Settings
        </Link>
      }
    >
      <div className="space-y-6">
        <div className="min-w-0">
          <StatusDot tone={state.tone} pulse={state.pulse}>
            {state.label}
          </StatusDot>
          {instance.url ? (
            <a
              href={instance.url}
              target="_blank"
              rel="noreferrer"
              className="mt-2 flex w-fit max-w-full items-center gap-1.5 break-all text-headline text-content transition-colors hover:text-accent"
            >
              {instance.url}
              <ArrowUpRight className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </a>
          ) : (
            <p className="mt-2 text-body text-content-muted">
              No instance address saved. Add one in Settings to let the agent reach Odoo.
            </p>
          )}
        </div>

        <p className="text-callout text-content-muted">
          This project works against an Odoo Online database you already own. Its address is the
          one from the project&apos;s Odoo connection — the agent reads and writes there, subject
          to the project&apos;s permissions and your approval.
        </p>

        <DetailList columns={2}>
          <DetailItem label="Database" mono>
            {instance.database ?? 'Unknown'}
          </DetailItem>
          <DetailItem label="Instance">
            <span className="break-all">{instance.url ?? 'Not set'}</span>
          </DetailItem>
        </DetailList>
      </div>
    </Section>
  );
}

/**
 * The assisted half of Odoo Online creation: the project row and the signup
 * plan exist, but the database is created by the operator at odoo.com — its
 * signup is behind a CAPTCHA and cannot be automated. This panel shows the plan
 * as a checklist, links to the signup, and takes the API key that connects the
 * finished instance. Once a connection exists the page renders the ordinary
 * `OdooOnlineInstanceOverview` instead.
 */
function OdooOnlineSetupPanel({
  projectId,
  signup,
  onConnected,
}: {
  projectId: string;
  signup: OdooOnlineSignup | null;
  onConnected: () => void;
}) {
  const [url, setUrl] = useState(signup ? odooOnlineInstanceUrl(signup.subdomain) : '');
  const [login, setLogin] = useState(signup?.adminEmail ?? '');
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const connect = useCallback(async () => {
    setSubmitting(true);
    setError(null);
    try {
      await api.projects.createConnection(projectId, {
        connectionType: 'odoo_api',
        credential: apiKey,
        // The database defaults to the subdomain server-side, proven by a real
        // authentication call before the connection is stored.
        metadata: { url, login },
      });
      onConnected();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The instance could not be connected.');
    } finally {
      setSubmitting(false);
    }
  }, [projectId, url, login, apiKey, onConnected]);

  const copy = (label: string, value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopied(label);
  };

  // The button opens the trial with this project's plan in the URL fragment,
  // which the one generic bookmark reads; the checklist shows the plain link.
  const signupUrl = trialSignupUrl(signup?.apps ?? [], signup?.companyName, signup);
  const plainSignupUrl = trialSignupUrl(signup?.apps ?? [], signup?.companyName);

  const checklist: { label: string; value: string }[] = signup
    ? [
        { label: 'Signup link', value: plainSignupUrl },
        { label: 'Instance', value: odooOnlineInstanceUrl(signup.subdomain) },
        { label: 'Name', value: signup.fullName ?? '' },
        { label: 'Company name', value: signup.companyName },
        { label: 'Admin email', value: signup.adminEmail },
        { label: 'Phone', value: signup.phone ?? '' },
        { label: 'Country', value: signup.countryCode },
        { label: 'Apps', value: signup.apps.map(appLabel).join(', ') },
      ].filter((entry) => entry.value.length > 0)
    : [];

  return (
    <Section
      title="Finish Odoo Online setup"
      description="The database is created at odoo.com. Cartenz connects it once it exists."
    >
      <div className="space-y-8">
        <ol className="space-y-1.5 text-callout text-content-muted">
          <li>
            1. Once only: drag <span className="text-content">Fill from Cartenz</span> to your
            bookmarks bar. The same bookmark works for every project.
          </li>
          <li>
            2. Press <span className="text-content">Open odoo.com/trial</span> below, click the
            bookmark on that tab, then press <span className="text-content">Start Now</span>. Enter
            the code if odoo.com sends one.
          </li>
          <li>3. Verify the email and set the admin password.</li>
          <li>
            4. In the new database, open{' '}
            <span className="text-content">Preferences &rarr; Account Security</span> and generate an{' '}
            <span className="text-content">API key</span> for this project.
          </li>
          <li>5. Paste the instance URL, the login and the API key here.</li>
        </ol>

        <div className="flex flex-wrap gap-3">
          {signup ? (
            // A bookmarklet: React refuses javascript: hrefs as props, so it is set
            // on the DOM node. Clicking it here does nothing; it runs on odoo.com.
            <a
              ref={(node) => node?.setAttribute('href', trialFillBookmarklet())}
              onClick={(event) => event.preventDefault()}
              className="btn-secondary w-fit cursor-grab"
              title="Drag to your bookmarks bar once, then click it on the odoo.com/trial tab Cartenz opens"
            >
              Fill from Cartenz
            </a>
          ) : null}
          <a
            href={signupUrl}
            target="_blank"
            rel="noreferrer"
            className="btn-primary w-fit"
          >
            Open odoo.com/trial
            <ArrowUpRight className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
          </a>
        </div>

        {checklist.length > 0 ? (
          <div className="panel divide-y divide-surface-border">
            {checklist.map((entry) => (
              <div
                key={entry.label}
                className="flex items-center justify-between gap-4 px-4 py-3"
              >
                <span className="min-w-0">
                  <span className="block text-meta text-content-subtle">{entry.label}</span>
                  <span className="block break-all font-mono text-callout text-content">
                    {entry.value}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => copy(entry.label, entry.value)}
                  className="btn-ghost btn-sm shrink-0"
                  aria-label={`Copy ${entry.label}`}
                >
                  <Copy className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  {copied === entry.label ? 'Copied' : 'Copy'}
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <label htmlFor="oo-url" className="field-label">
              Instance URL
            </label>
            <input
              id="oo-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              className="field-input"
              placeholder="https://acme.odoo.com"
            />
          </div>

          <div>
            <label htmlFor="oo-login" className="field-label">
              Login
            </label>
            <input
              id="oo-login"
              value={login}
              onChange={(event) => setLogin(event.target.value)}
              className="field-input"
              placeholder="you@company.com"
            />
          </div>

          <div className="sm:col-span-2">
            <label htmlFor="oo-apikey" className="field-label">
              API key
            </label>
            <input
              id="oo-apikey"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              className="field-input"
              placeholder="Paste the API key from the new database"
            />
            <p className="field-hint">
              External API access needs an Odoo Online <span className="text-content-muted">Custom</span>{' '}
              plan; the free trial may refuse the key.
            </p>
          </div>
        </div>

        {error ? <Alert tone="error">{error}</Alert> : null}

        <button
          type="button"
          onClick={() => void connect()}
          disabled={submitting || !url || !login || !apiKey}
          className="btn-primary"
        >
          {submitting ? <Spinner className="h-3.5 w-3.5" /> : null}
          {submitting ? 'Connecting…' : 'Connect instance'}
        </button>
      </div>
    </Section>
  );
}

/**
 * The instance as a person first wants it: is it up, and where is it. The
 * connection details that follow are the ones needed to reach it; everything
 * that acts on the instance sits lower, in `InstanceOperations`.
 */
function InstanceOverview({ provisioning }: { provisioning: ProjectProvisioningInfo }) {
  const state = INSTANCE_STATE[provisioning.status];

  return (
    <Section title="Instance">
      <div className="space-y-6">
        <div className="min-w-0">
          <StatusDot tone={state.tone} pulse={state.pulse}>
            {state.label}
          </StatusDot>
          {provisioning.url ? (
            <a
              href={provisioning.url}
              target="_blank"
              rel="noreferrer"
              className="mt-2 flex w-fit max-w-full items-center gap-1.5 break-all text-headline text-content transition-colors hover:text-accent"
            >
              {provisioning.url}
              <ArrowUpRight className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </a>
          ) : (
            <p className="mt-2 text-body text-content-muted">Not provisioned</p>
          )}
        </div>

        {provisioning.status === 'failed' && provisioning.error ? (
          <Alert tone="error" title="Provisioning failed">
            {provisioning.error}
          </Alert>
        ) : null}

        {provisioning.status === 'pending' ? (
          <Alert tone="info" title="Provisioning in progress">
            The selected modules are being installed in the background. This page updates
            automatically once the instance is ready.
          </Alert>
        ) : null}

        <DetailList columns={3}>
          <DetailItem label="Database" mono>
            {provisioning.databaseName ?? 'None'}
          </DetailItem>
          <DetailItem label="HTTPS">
            {provisioning.https.status === 'issued'
              ? 'Active'
              : provisioning.https.status === 'failed'
                ? `Failed${provisioning.https.error ? ` — ${provisioning.https.error}` : ''}`
                : provisioning.https.status === 'pending'
                  ? 'Pending'
                  : 'Not issued (plain HTTP)'}
          </DetailItem>
          {provisioning.provisionedAt ? (
            <DetailItem label="Provisioned">{relativeTime(provisioning.provisionedAt)}</DetailItem>
          ) : null}
        </DetailList>
      </div>
    </Section>
  );
}

/**
 * One action on the instance: what it does on the left, the control on the
 * right (below on narrow screens), and its outcome underneath.
 */
function OperationRow({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="px-5 py-5 sm:px-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-8">
        <div className="min-w-0 max-w-xl">
          <h3 className="text-body font-medium text-content">{title}</h3>
          {description ? (
            <p className="mt-1 text-callout text-content-muted">{description}</p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div className="mt-4 space-y-2 empty:hidden">{children}</div>
    </div>
  );
}

/** An outcome line under an operation: a success or a failure, in words. */
function Outcome({ tone, children }: { tone: 'success' | 'failure' | 'neutral'; children: ReactNode }) {
  const colour =
    tone === 'success'
      ? 'text-state-success'
      : tone === 'failure'
        ? 'text-state-failure'
        : 'text-content-subtle';
  return <p className={`text-meta ${colour}`}>{children}</p>;
}

/**
 * What can be done to the provisioned instance (ADR-039, ADR-040): deploy,
 * ship to production, back up, read its modules, and a "reveal" control for
 * the master password gated to admin/owner (enforced by the API; the button is
 * simply not shown to anyone else, since a 403 from clicking it would be a
 * confusing dead end).
 */
function InstanceOperations({
  projectId,
  provisioning,
  connectedInstanceReady,
  restart,
  dbSetup,
  repositoryUrl,
  defaultBranch,
  isAdmin,
}: {
  projectId: string;
  provisioning: ProjectProvisioningInfo;
  connectedInstanceReady: boolean;
  restart: ProjectRestartInfo;
  dbSetup?: ProjectDbSetupInfo;
  repositoryUrl: string | null;
  defaultBranch: string;
  isAdmin: boolean;
}) {
  const canReveal = isAdmin;
  const [revealed, setRevealed] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);

  /**
   * Re-run database setup (ADR-073 §5): re-applies the fit-gap configuration
   * accepted at creation. Idempotent; the applier skips what already exists.
   * Shown only when there is a plan to re-apply — `dbSetup.status` is 'none'
   * on a project created before this, or one with no configuration accepted.
   */
  const [rerunningDbSetup, setRerunningDbSetup] = useState(false);
  const [dbSetupQueued, setDbSetupQueued] = useState(false);
  const [dbSetupTriggerError, setDbSetupTriggerError] = useState<string | null>(null);

  const rerunDbSetup = useCallback(async () => {
    setRerunningDbSetup(true);
    setDbSetupTriggerError(null);
    setDbSetupQueued(false);
    try {
      await api.projects.runDbSetupAgain(projectId);
      setDbSetupQueued(true);
    } catch (caught) {
      setDbSetupTriggerError(
        caught instanceof ApiError ? caught.message : 'The setup run could not be queued.',
      );
    } finally {
      setRerunningDbSetup(false);
    }
  }, [projectId]);

  const reveal = useCallback(async () => {
    setRevealing(true);
    setRevealError(null);
    try {
      const { masterPassword } = await api.projects.revealMasterPassword(projectId);
      setRevealed(masterPassword);
    } catch (caught) {
      setRevealError(
        caught instanceof ApiError ? caught.message : 'The master password could not be revealed.',
      );
    } finally {
      setRevealing(false);
    }
  }, [projectId]);

  /**
   * Deploy: put the project's own branch onto the running instance (ADR-049).
   *
   * Shown only to an admin on a provisioned instance, which is the same gate the
   * API applies — the button is not the guard, but offering it to someone the API
   * will refuse is a dead end that reads like a bug.
   */
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deployed, setDeployed] = useState<{ commit: string | null; branch: string | null } | null>(
    null,
  );

  const deploy = useCallback(async () => {
    setDeploying(true);
    setDeployError(null);
    setDeployed(null);
    try {
      const result = await api.projects.pull(projectId);
      if (result.ok) {
        setDeployed({ commit: result.commit, branch: result.branch });
      } else {
        // The API reports a refusal as a normal result, not a throw: what to say
        // is the script's own message, which names the cause.
        setDeployError(result.message);
      }
    } catch (caught) {
      setDeployError(caught instanceof ApiError ? caught.message : 'The deploy could not be run.');
    } finally {
      setDeploying(false);
    }
  }, [projectId]);

  /**
   * Restart instance: pull `defaultBranch` onto the running instance, upgrade
   * every installed module (`-u all`), bounce the unit (ADR-057). Unlike Ship
   * to production this does not touch GitHub — it restarts onto whatever the
   * project's own default branch is set to, which the project's Settings page
   * lets an admin change. Pointing that at a different branch and pressing
   * this button is the whole "change the branch, then restart" flow.
   */
  const [restartingInstance, setRestartingInstance] = useState(false);
  const [restartInstanceError, setRestartInstanceError] = useState<string | null>(null);
  const [restartInstanceQueued, setRestartInstanceQueued] = useState(false);

  const restartInstance = useCallback(async () => {
    setRestartingInstance(true);
    setRestartInstanceError(null);
    setRestartInstanceQueued(false);
    try {
      await api.projects.restart(projectId, defaultBranch);
      setRestartInstanceQueued(true);
    } catch (caught) {
      setRestartInstanceError(
        caught instanceof ApiError ? caught.message : 'The restart could not be queued.',
      );
    } finally {
      setRestartingInstance(false);
    }
  }, [projectId, defaultBranch]);

  /**
   * Ship to production (ADR-057): promote staging onto main, then bring the
   * instance onto main and serve it.
   *
   * Two separate routes, sequenced here because that is the common case the ADR
   * calls out: "get what I just promted on staging actually live". Merge first
   * and only restart if it landed — restarting onto main after a merge that
   * failed would deploy whatever main already held, which is not what pressing
   * this button means.
   */
  const [shipping, setShipping] = useState(false);
  const [shipError, setShipError] = useState<string | null>(null);
  const [shipStage, setShipStage] = useState<'idle' | 'merging' | 'restarting' | 'queued'>('idle');
  const [merged, setMerged] = useState<string | null>(null);

  const shipToProduction = useCallback(async () => {
    setShipping(true);
    setShipError(null);
    setMerged(null);
    try {
      setShipStage('merging');
      const merge = await api.projects.mergeToMain(projectId);
      if (!merge.ok) {
        setShipError(merge.message);
        setShipStage('idle');
        return;
      }
      setMerged(merge.commit);

      // Queued, not awaited: the upgrade can outlast a request. The restart
      // status the page already polls reports the outcome.
      setShipStage('restarting');
      await api.projects.restart(projectId, 'main');
      setShipStage('queued');
    } catch (caught) {
      setShipError(caught instanceof ApiError ? caught.message : 'The change could not be shipped.');
      setShipStage('idle');
    } finally {
      setShipping(false);
    }
  }, [projectId]);

  // A restart runs on the worker, so "in flight" is the project row's own
  // status plus the moment between the merge landing and the job being queued.
  // "Restart instance" below queues the very same job, so it counts here too —
  // pressing Ship while a plain restart is still running would queue a second
  // upgrade onto a database the first one is still migrating.
  const restarting =
    restart.status === 'pending' ||
    shipStage === 'queued' ||
    restartingInstance ||
    restartInstanceQueued;

  const provisioned = provisioning.status === 'provisioned';
  // A connected odoo.sh project's own instance (ADR-069) is a separate
  // record from `provisioning` (see projects.service.ts's `restart`): it is
  // never "provisioned" the normal way, but restart() now resolves it too,
  // so the button belongs here as well — otherwise there is no restart
  // control for the one project type Settings' "Instance branch" text
  // promises it to.
  const canRestart = provisioned || connectedInstanceReady;

  // Every row below is gated on a provisioned instance or a held master
  // password; with neither, the section would be an empty box.
  if (!provisioned && !connectedInstanceReady && !provisioning.hasMasterPassword) return null;

  return (
    <Section
      title="Instance operations"
      description="Deploy, ship and back up the instance, and reach its credentials."
    >
      <div className="panel divide-y divide-surface-border">
        {canReveal && provisioned ? (
          <OperationRow
            title="Deploy latest"
            description="Run this project's branch onto the instance. The server resets to the tip of the branch, so anything that is only on the server and not in the repository is replaced."
            action={
              <button
                type="button"
                onClick={() => void deploy()}
                disabled={deploying}
                className="btn-secondary"
              >
                {deploying ? <Spinner className="h-3.5 w-3.5" /> : null}
                {deploying ? 'Deploying…' : 'Deploy latest'}
              </button>
            }
          >
            {deployed ? (
              <Outcome tone="success">
                Deployed {deployed.branch ?? 'the branch'}
                {deployed.commit ? ` at ${deployed.commit.slice(0, 8)}` : ''}.
              </Outcome>
            ) : null}
            {deployError ? <Outcome tone="failure">{deployError}</Outcome> : null}
          </OperationRow>
        ) : null}

        {canReveal && canRestart ? (
          <OperationRow
            title="Restart instance"
            description={
              <>
                Pulls <code className="font-mono">{defaultBranch}</code> (the project&apos;s default
                branch, changeable in Settings), upgrades every installed module, then bounces
                the service. The instance is briefly stopped while the upgrade runs.
              </>
            }
            action={
              <button
                type="button"
                onClick={() => void restartInstance()}
                disabled={restarting}
                className="btn-secondary"
              >
                {restarting ? <Spinner className="h-3.5 w-3.5" /> : null}
                {restartingInstance
                  ? 'Queuing…'
                  : restarting
                    ? 'Restarting…'
                    : 'Restart instance'}
              </button>
            }
          >
            {restartInstanceQueued ? (
              <Outcome tone="success">Restart queued onto {defaultBranch}.</Outcome>
            ) : null}
            {restartInstanceError ? <Outcome tone="failure">{restartInstanceError}</Outcome> : null}
          </OperationRow>
        ) : null}

        {canReveal && provisioned && dbSetup && dbSetup.status !== 'none' ? (
          <OperationRow
            title="Database setup"
            description="Applies the configuration accepted when the project was created (settings, units, attributes, warehouses, work centres, company). Safe to repeat: anything already in place is skipped."
            action={
              <button
                type="button"
                onClick={() => void rerunDbSetup()}
                disabled={rerunningDbSetup || dbSetup.status === 'pending'}
                className="btn-secondary"
              >
                {rerunningDbSetup || dbSetup.status === 'pending' ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : null}
                {rerunningDbSetup
                  ? 'Queuing…'
                  : dbSetup.status === 'pending'
                    ? 'Applying…'
                    : 'Run setup again'}
              </button>
            }
          >
            <Outcome
              tone={
                dbSetup.status === 'applied'
                  ? 'success'
                  : dbSetup.status === 'failed'
                    ? 'failure'
                    : 'neutral'
              }
            >
              Last setup: {humanise(dbSetup.status)}
              {dbSetup.report.length > 0
                ? ` — ${dbSetup.report.filter((entry) => entry.status === 'applied').length} applied, ${
                    dbSetup.report.filter((entry) => entry.status === 'skipped').length
                  } skipped, ${dbSetup.report.filter((entry) => entry.status === 'failed').length} failed`
                : ''}
              {dbSetup.appliedAt ? ` (${relativeTime(dbSetup.appliedAt)})` : ''}.
            </Outcome>
            {dbSetup.error ? <Outcome tone="failure">{dbSetup.error}</Outcome> : null}
            {dbSetup.report
              .filter((entry) => entry.status === 'failed')
              .map((entry) => (
                <Outcome key={entry.item} tone="failure">
                  {entry.label}: {entry.detail}
                </Outcome>
              ))}
            {dbSetupQueued ? <Outcome tone="success">Setup queued.</Outcome> : null}
            {dbSetupTriggerError ? <Outcome tone="failure">{dbSetupTriggerError}</Outcome> : null}
          </OperationRow>
        ) : null}

        {canReveal && repositoryUrl && provisioned ? (
          <OperationRow
            title="Ship to production"
            description="Merges this project's staging branch onto main (conflicts resolve in staging's favour), then upgrades and restarts the instance onto it. The instance is briefly stopped while the upgrade runs."
            action={
              <button
                type="button"
                onClick={() => void shipToProduction()}
                disabled={shipping || restarting}
                className="btn-secondary"
              >
                {shipping || restarting ? <Spinner className="h-3.5 w-3.5" /> : null}
                {shipStage === 'merging'
                  ? 'Merging staging into main…'
                  : shipStage === 'restarting' || restarting
                    ? 'Upgrading and restarting…'
                    : 'Ship staging to production'}
              </button>
            }
          >
            {merged ? (
              <Outcome tone="success">
                Merged into main at {merged.slice(0, 8)}.
                {shipStage === 'queued' ? ' Restart queued.' : ''}
              </Outcome>
            ) : null}
            {shipError ? <Outcome tone="failure">{shipError}</Outcome> : null}
            {restart.status !== 'none' ? (
              <Outcome tone={restart.status === 'failed' ? 'failure' : 'neutral'}>
                Last restart: {humanise(restart.status)}
                {restart.branch ? ` (${restart.branch})` : ''}
                {restart.commit ? ` @ ${restart.commit.slice(0, 8)}` : ''}
                {restart.error ? ` — ${restart.error}` : ''}
                {restart.restartedAt ? ` · ${relativeTime(restart.restartedAt)}` : ''}
              </Outcome>
            ) : null}
          </OperationRow>
        ) : null}

        <BackupsPanel projectId={projectId} provisioned={provisioned} />
        <ModulesPanel projectId={projectId} provisioned={provisioned} />
        {provisioned ? (
          <>
            <InstanceLogsPanel projectId={projectId} />
            <DeployWebhookPanel projectId={projectId} canManage={isAdmin} />
          </>
        ) : null}

        {provisioning.hasMasterPassword ? (
          <OperationRow
            title="Master password"
            description={
              revealed
                ? 'Store this somewhere safe. It will not be shown here again without another reveal.'
                : canReveal
                  ? 'The instance’s database master password, held encrypted.'
                  : 'Held, encrypted. Only an organisation admin or owner can reveal it.'
            }
            action={
              !revealed && canReveal ? (
                <button
                  type="button"
                  onClick={() => void reveal()}
                  disabled={revealing}
                  className="btn-secondary"
                >
                  {revealing ? <Spinner className="h-3.5 w-3.5" /> : null}
                  {revealing ? 'Revealing…' : 'Reveal master password'}
                </button>
              ) : null
            }
          >
            {revealed ? (
              <code className="block break-all rounded-control bg-surface-overlay px-3 py-2.5 font-mono text-meta text-content">
                {revealed}
              </code>
            ) : null}
            {!revealed && canReveal && revealError ? (
              <Outcome tone="failure">{revealError}</Outcome>
            ) : null}
          </OperationRow>
        ) : null}
      </div>
    </Section>
  );
}

const BACKUP_TONE: Record<BackupSummary['status'], StatusTone> = {
  completed: 'success',
  failed: 'failure',
  running: 'running',
};

/**
 * The one long-lived local clone this host keeps of a connected project's
 * repository (ADR-063): a second source, so this project's code on this host
 * matches what is on GitHub or odoo.sh without waiting for a task to fetch it.
 *
 * One clone, every branch, like a working copy on a laptop. A Sync fetches all
 * of them at once and analyses the chosen one; a task takes its own worktree
 * from the same clone rather than downloading the repository again.
 *
 * Loads on mount so a person opening the page immediately sees whether the
 * local clone is behind, not only after pressing a button - that gap (a branch
 * updated upstream, not reflected here) is exactly the confusion this panel
 * exists to close.
 */
function CheckoutPanel({
  projectId,
  defaultBranch,
}: {
  projectId: string;
  defaultBranch: string;
}) {
  const [status, setStatus] = useState<CheckoutStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.projects.checkoutStatus(projectId);
      setStatus(result);
      setLoadError(null);
    } catch (caught) {
      setLoadError(caught instanceof ApiError ? caught.message : 'Could not read the local clone.');
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loadError) {
    return (
      <Section size="small" title="Local clone">
        <Outcome tone="failure">{loadError}</Outcome>
      </Section>
    );
  }

  if (!status) return null;

  if (!status.enabled) {
    return (
      <Section size="small" title="Local clone">
        <p className="text-callout text-content-muted">
          {status.reason ?? 'Local clones are not enabled on this deployment.'}
        </p>
      </Section>
    );
  }

  const sync = async (branch: string) => {
    setSyncing(branch);
    setSyncError(null);
    setSyncNotice(null);
    try {
      const result = await api.projects.syncCheckout(projectId, branch);
      setSyncNotice(result.message);
      await load();
    } catch (caught) {
      setSyncError(caught instanceof ApiError ? caught.message : 'The sync could not run.');
    } finally {
      setSyncing(null);
    }
  };

  return (
    <Section
      size="small"
      title="Local clone"
      description={
        status.path
          ? `${status.cloned ? 'One clone, kept' : 'Will be cloned'} at ${status.path} — every branch is fetched together, and tasks work from it instead of cloning again.`
          : undefined
      }
    >
      {status.reason ? (
        <p className="text-callout text-content-muted">{status.reason}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <p className="text-meta text-content-subtle">
              {status.cloned
                ? `${status.branches.filter((branch) => branch.exists).length} of ${status.branches.length} branch(es) here.`
                : 'Not cloned yet. Cloning brings every branch onto this host at once.'}
            </p>
            <button
              type="button"
              onClick={() => void sync(defaultBranch)}
              disabled={syncing !== null}
              className="btn-secondary shrink-0"
            >
              {syncing === defaultBranch ? <Spinner className="h-3.5 w-3.5" /> : null}
              {syncing === defaultBranch
                ? status.cloned
                  ? 'Syncing…'
                  : 'Cloning…'
                : status.cloned
                  ? 'Sync'
                  : `Clone ${defaultBranch}`}
            </button>
          </div>

          <ul className="mt-3 divide-y divide-surface-border/70 border-y border-surface-border/70">
            {status.branches.map((branch) => (
              <li
                key={branch.branch}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3.5"
              >
                <div className="min-w-0">
                  <p className="flex items-center gap-2 font-mono text-callout text-content">
                    <GitBranch className="h-3.5 w-3.5 shrink-0 text-content-subtle" strokeWidth={1.75} aria-hidden="true" />
                    {branch.branch}
                  </p>
                  <p className="mt-1 text-meta text-content-subtle">
                    {!branch.exists
                      ? 'Not on this host — the remote has no such branch, or it has not been fetched.'
                      : branch.inUse
                        ? `A task is working on this branch${branch.dirty ? ' with uncommitted changes' : ''}.`
                        : branch.ahead
                          ? `${branch.ahead} local commit(s) not on the remote yet.`
                          : branch.behind === null
                            ? `At ${branch.commit?.slice(0, 8) ?? 'unknown'}. Sync to compare with the remote.`
                            : branch.behind === 0
                              ? `Up to date at ${branch.commit?.slice(0, 8) ?? ''}.`
                              : `${branch.behind} commit${branch.behind === 1 ? '' : 's'} behind the remote.`}
                    {branch.lastSyncedAt ? ` · Synced ${relativeTime(branch.lastSyncedAt)}` : ''}
                  </p>
                  {branch.exists && branch.commitSubject ? (
                    <p className="mt-0.5 truncate text-meta text-content-subtle" title={branch.commitSubject}>
                      {branch.commitSubject}
                      {branch.commitAuthor ? ` — ${branch.commitAuthor}` : ''}
                    </p>
                  ) : null}
                </div>
                <p className="shrink-0 font-mono text-meta text-content-subtle">
                  {branch.historyDepth !== null ? `${branch.historyDepth} commits` : ''}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}

      {syncNotice ? <Outcome tone="success">{syncNotice}</Outcome> : null}
      {syncError ? <Outcome tone="failure">{syncError}</Outcome> : null}
    </Section>
  );
}

/**
 * The per-client backups (ADR-054): a restorable snapshot of the database, the
 * filestore and the addons repository, taken before a push onto a staging (or
 * main-named) branch and on request here. The snapshot itself lives under
 * /opt/odoo/backups on the host and is restorable by an operator without this
 * platform; this row shows what exists and asks for one more.
 */
function BackupsPanel({ projectId, provisioned }: { projectId: string; provisioned: boolean }) {
  const [backups, setBackups] = useState<BackupSummary[]>([]);
  const [available, setAvailable] = useState(true);
  const [availabilityReason, setAvailabilityReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.projects.backups(projectId);
      setBackups(result.backups);
      setAvailable(result.available);
      setAvailabilityReason(result.reason);
    } catch {
      setBackups([]);
    }
  }, [projectId]);

  useEffect(() => {
    if (!provisioned) return;
    void load();
  }, [load, provisioned]);

  if (!provisioned) return null;

  const runBackup = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.projects.runBackup(projectId);
      setNotice(result.message);
      await load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The backup could not be run.');
    } finally {
      setBusy(false);
    }
  };

  const latest = backups[0] ?? null;

  return (
    <OperationRow
      title="Backups"
      description="A restore point of this instance's database, filestore and addons repository, kept on the host under /opt/odoo/backups. One is taken automatically before a push onto a staging or main branch."
      action={
        available ? (
          <button
            type="button"
            onClick={() => void runBackup()}
            disabled={busy}
            className="btn-secondary"
          >
            {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
            {busy ? 'Backing up…' : 'Back up now'}
          </button>
        ) : null
      }
    >
      {latest ? (
        <ul className="divide-y divide-surface-border/70">
          {backups.slice(0, 3).map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5"
            >
              <span className="min-w-0 truncate font-mono text-caption text-content-muted">
                {row.backupId ?? row.createdAt}
              </span>
              <span className="flex items-center gap-2 text-meta text-content-subtle">
                <StatusDot size="small" tone={BACKUP_TONE[row.status] ?? 'neutral'}>
                  {humanise(row.status)}
                </StatusDot>
                {row.reason === 'pre_push' ? <span>· Before a push</span> : null}
                {row.sizeBytes ? (
                  <span>· {Math.round(row.sizeBytes / 1024 / 1024)} MB</span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <Outcome tone="neutral">No backups yet.</Outcome>
      )}

      {!available ? (
        <Outcome tone="neutral">
          {availabilityReason ?? 'Backup is not enabled on this deployment.'}
        </Outcome>
      ) : null}

      {notice ? <Outcome tone="success">{notice}</Outcome> : null}
      {error ? <Outcome tone="failure">{error}</Outcome> : null}
    </OperationRow>
  );
}

/**
 * What is actually installed in the instance (ADR-056) — as opposed to what
 * the module picker asked for at creation, which is only ever a request. Reads
 * fresh on request, once (no polling: unlike provisioning status this does not
 * change on its own between visits, and the button is right there to ask
 * again after installing something new).
 */
function ModulesPanel({ projectId, provisioned }: { projectId: string; provisioned: boolean }) {
  const [modules, setModules] = useState<{ name: string; state: string }[]>([]);
  const [available, setAvailable] = useState(true);
  const [reason, setReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.projects.installedModules(projectId);
      setModules(result.modules);
      setAvailable(result.available);
      setReason(result.reason);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not read installed modules.');
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [projectId]);

  if (!provisioned) return null;

  const installed = modules.filter((module) => module.state === 'installed');

  return (
    <OperationRow
      title="Installed modules"
      description={
        !loaded
          ? 'Read fresh from the instance’s own database on request, not cached.'
          : undefined
      }
      action={
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="btn-secondary"
        >
          {loading ? <Spinner className="h-3.5 w-3.5" /> : null}
          {loading ? 'Reading…' : loaded ? 'Refresh' : 'Show modules'}
        </button>
      }
    >
      {!loaded ? null : !available ? (
        <Outcome tone="neutral">
          {reason ?? 'Reading installed modules is not enabled on this deployment.'}
        </Outcome>
      ) : reason ? (
        <Outcome tone="failure">{reason}</Outcome>
      ) : installed.length === 0 ? (
        <Outcome tone="neutral">No modules reported.</Outcome>
      ) : (
        <>
          <p className="text-callout text-content-muted">
            {installed.length} module{installed.length === 1 ? '' : 's'} installed
          </p>
          <ul className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto">
            {installed.map((module) => (
              <li key={module.name} className="code-chip">
                {module.name}
              </li>
            ))}
          </ul>
        </>
      )}

      {error ? <Outcome tone="failure">{error}</Outcome> : null}
    </OperationRow>
  );
}
