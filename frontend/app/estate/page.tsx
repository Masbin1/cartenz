'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, Server } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type { EstateOverview } from '@/lib/types';
import {
  alertLabel,
  alertTone,
  formatBytes,
  formatMib,
  usagePercent,
  usageTone,
} from '@/lib/estate';
import { relativeTime } from '@/lib/format';
import { AppShell } from '@/components/ui/app-shell';
import { PageHeader } from '@/components/ui/page';
import { Section } from '@/components/ui/section';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { SkeletonRows } from '@/components/ui/skeleton';
import { StatusDot, type StatusTone } from '@/components/ui/status-dot';
import { PageLoading, Spinner } from '@/components/ui/spinner';

const REFRESH_MS = 60_000;

const BAR: Record<StatusTone, string> = {
  running: 'bg-state-running',
  waiting: 'bg-state-waiting',
  success: 'bg-state-success',
  failure: 'bg-state-failure',
  idle: 'bg-state-idle',
  neutral: 'bg-content-subtle',
};

/**
 * The provisioned estate on this host, for administrators (ADR-096 §6, §13):
 * the memory budget, disk, every Odoo instance against its cap, the last
 * nightly backup and the monitor's alerts. Refreshes itself once a minute,
 * the monitor's own sampling interval.
 */
export default function EstatePage() {
  const { loading, user } = useRequireAuth();
  const [overview, setOverview] = useState<EstateOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setOverview(await api.estate.overview());
      setError(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The estate could not be read.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!user?.isAdmin) return;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [user, load]);

  if (loading || !user) return <PageLoading label="Loading the estate" />;

  if (!user.isAdmin) {
    return (
      <AppShell>
        <div className="page">
          <PageHeader title="Estate" />
          <Alert tone="info">The estate page is for administrators.</Alert>
        </div>
      </AppShell>
    );
  }

  const host = overview?.host;
  const budgetPercent = host ? usagePercent(host.committedMb, host.budgetMb || null) : null;
  const openAlerts = overview?.alerts.filter((alert) => !alert.resolvedAt) ?? [];
  const recentAlerts = overview?.alerts.filter((alert) => alert.resolvedAt) ?? [];

  return (
    <AppShell>
      <div className="page-wide">
        <PageHeader
          title="Estate"
          description="Every Odoo instance on this server, against its memory cap and the host's budget. Sampled once a minute."
          meta={
            overview ? (
              <span className="meta">
                {overview.instances.length === 1
                  ? '1 instance'
                  : `${overview.instances.length} instances`}
                {openAlerts.length > 0
                  ? ` · ${openAlerts.length} open alert${openAlerts.length === 1 ? '' : 's'}`
                  : ' · no open alerts'}
              </span>
            ) : null
          }
          actions={
            <button
              type="button"
              onClick={() => void load()}
              disabled={refreshing}
              className="btn-secondary"
            >
              {refreshing ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <RefreshCw className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              )}
              Refresh
            </button>
          }
        />

        <div className="space-y-12">
          {error ? <Alert tone="error">{error}</Alert> : null}

          {openAlerts.length > 0 ? (
            <Section title="Needs attention">
              <ul className="panel divide-y divide-surface-border">
                {openAlerts.map((alert) => (
                  <li key={alert.id} className="px-5 py-4 sm:px-6">
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <StatusDot tone={alertTone(alert.severity, false)}>
                        {alertLabel(alert.kind)}
                      </StatusDot>
                      <span className="text-meta text-content-subtle">
                        {alert.unit} · since {relativeTime(alert.openedAt)}
                        {alert.notifiedAt ? ' · emailed' : ''}
                      </span>
                    </div>
                    <p className="mt-1.5 text-callout text-content-muted">{alert.message}</p>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          <Section title="Host">
            {!overview ? (
              <div className="panel">
                <SkeletonRows rows={2} />
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-3">
                <div className="panel px-5 py-5">
                  <p className="text-meta text-content-subtle">Memory budget</p>
                  <p className="mt-1 text-title text-content">
                    {formatMib(host?.committedMb)}{' '}
                    <span className="text-callout text-content-subtle">
                      of {host?.budgetMb ? formatMib(host.budgetMb) : 'no limit'}
                    </span>
                  </p>
                  <UsageBar percent={budgetPercent} />
                  <p className="mt-2 text-meta text-content-subtle">
                    {host?.roomForAnother
                      ? `Room for another instance (${formatMib(host.nextInstanceMb)}).`
                      : 'No room for another instance. New projects will be refused until one is removed or downsized.'}
                  </p>
                </div>

                <div className="panel px-5 py-5">
                  <p className="text-meta text-content-subtle">Disk</p>
                  <p className="mt-1 text-title text-content">
                    {host?.disk ? `${host.disk.usedPercent}%` : '—'}{' '}
                    <span className="text-callout text-content-subtle">used</span>
                  </p>
                  <UsageBar percent={host?.disk?.usedPercent ?? null} />
                  <p className="mt-2 text-meta text-content-subtle">
                    {host?.disk
                      ? `${formatBytes(host.disk.freeBytes)} free of ${formatBytes(host.disk.totalBytes)}. Instances, databases and backups share it.`
                      : 'Not readable.'}
                  </p>
                </div>

                <div className="panel px-5 py-5">
                  <p className="text-meta text-content-subtle">Nightly backup</p>
                  {overview.lastBackup ? (
                    <>
                      <p className="mt-1 text-title text-content">
                        {relativeTime(overview.lastBackup.finished_at)}
                      </p>
                      <p className="mt-2 text-meta">
                        <StatusDot
                          size="small"
                          tone={overview.lastBackup.status === 'ok' ? 'success' : 'failure'}
                        >
                          {overview.lastBackup.status === 'ok'
                            ? `${overview.lastBackup.ok} project${overview.lastBackup.ok === 1 ? '' : 's'} backed up`
                            : overview.lastBackup.status === 'skipped_low_disk'
                              ? 'Skipped: low disk'
                              : `${overview.lastBackup.failed} failed: ${(overview.lastBackup.failed_projects ?? []).join(', ')}`}
                        </StatusDot>
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="mt-1 text-title text-content">Not yet</p>
                      <p className="mt-2 text-meta text-content-subtle">
                        The nightly timer runs at 01:30 once it is installed on the host.
                      </p>
                    </>
                  )}
                </div>
              </div>
            )}
          </Section>

          <Section title="Instances">
            {!overview ? (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="rounded-2xl border border-surface-border bg-surface-raised p-5 space-y-3 animate-pulse">
                    <div className="h-4 w-32 rounded bg-surface-overlay" />
                    <div className="h-3 w-24 rounded bg-surface-overlay" />
                    <div className="h-2 w-full rounded bg-surface-overlay" />
                  </div>
                ))}
              </div>
            ) : overview.instances.length === 0 ? (
              <EmptyState
                icon={Server}
                title="No instances"
                description="No provisioned Odoo instance is running on this server."
                compact
              />
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {overview.instances.map((instance) => {
                  const memPercent = usagePercent(instance.memoryCurrentMb, instance.memoryMaxMb);
                  const cpuPercent = instance.cpuPercent;
                  const tone: StatusTone = instance.running ? 'success' : 'idle';
                  return (
                    <div
                      key={instance.unit}
                      className="flex flex-col rounded-2xl border border-surface-border bg-surface-raised p-5 gap-3"
                    >
                      {/* Header */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          {instance.project ? (
                            <Link
                              href={`/projects/${instance.project.id}`}
                              className="text-body font-semibold text-content hover:text-accent truncate block"
                            >
                              {instance.project.name}
                            </Link>
                          ) : (
                            <span className="text-body font-semibold text-content truncate block">
                              {instance.name}
                            </span>
                          )}
                          <span className="font-mono text-caption text-content-subtle">{instance.unit}</span>
                        </div>
                        <StatusDot size="small" tone={tone}>
                          {instance.running ? 'Running' : 'Stopped'}
                        </StatusDot>
                      </div>

                      {/* Metrics */}
                      <div className="space-y-2">
                        <div>
                          <div className="flex items-center justify-between text-meta text-content-muted mb-1">
                            <span>CPU</span>
                            <span className="tabular-nums">
                              {cpuPercent === null ? '—' : `${cpuPercent.toFixed(1)} %`}
                            </span>
                          </div>
                          <UsageBar percent={cpuPercent} />
                        </div>
                        <div>
                          <div className="flex items-center justify-between text-meta text-content-muted mb-1">
                            <span>RAM</span>
                            <span className="tabular-nums">
                              {instance.memoryMaxMb
                                ? `${memPercent ?? 0} %`
                                : formatMib(instance.memoryCurrentMb)}
                            </span>
                          </div>
                          <UsageBar percent={memPercent} />
                        </div>
                      </div>

                      {/* Footer */}
                      <div className="flex items-center justify-between gap-2 mt-auto pt-1 border-t border-surface-border">
                        <span className="text-meta text-content-subtle truncate">
                          {instance.memoryMaxMb
                            ? `${formatMib(instance.memoryCurrentMb)} / ${formatMib(instance.memoryMaxMb)}`
                            : `${formatMib(instance.memoryCurrentMb)} · no cap`}
                          {instance.oomKills > 0
                            ? ` · ${instance.oomKills} OOM kill${instance.oomKills === 1 ? '' : 's'}`
                            : ''}
                        </span>
                        {instance.project && (
                          <div className="flex items-center gap-2">
                            <Link
                              href={`/projects/${instance.project.id}/instances`}
                              className="text-meta text-content-subtle hover:text-accent transition-colors"
                              title="Branch instances"
                            >
                              Instances
                            </Link>
                            <Link
                              href={`/projects/${instance.project.id}`}
                              className="inline-flex items-center gap-1 text-meta font-medium text-accent hover:underline shrink-0"
                            >
                              Open
                              <ExternalLink className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                            </Link>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {overview?.instances.some((instance) => instance.memoryMaxMb === null) ? (
              <p className="mt-3 text-meta text-content-subtle">
                An instance with no cap was created before resource profiles. It counts as{' '}
                {formatMib(overview.host.nextInstanceMb)} in the budget until an operator applies a
                profile to it (apply-resource-profile.sh).
              </p>
            ) : null}
          </Section>

          {recentAlerts.length > 0 ? (
            <Section title="Resolved in the last 7 days">
              <ul className="panel divide-y divide-surface-border">
                {recentAlerts.slice(0, 20).map((alert) => (
                  <li
                    key={alert.id}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-3 sm:px-6"
                  >
                    <StatusDot size="small" tone={alertTone(alert.severity, true)}>
                      {alertLabel(alert.kind)}
                    </StatusDot>
                    <span className="text-meta text-content-subtle">
                      {alert.unit} · {relativeTime(alert.openedAt)} →{' '}
                      {alert.resolvedAt ? relativeTime(alert.resolvedAt) : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </div>
      </div>
    </AppShell>
  );
}

function UsageBar({ percent }: { percent: number | null }) {
  if (percent === null) return null;
  return (
    <div
      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-overlay"
      role="meter"
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className={`h-full ${BAR[usageTone(percent)]}`} style={{ width: `${percent}%` }} />
    </div>
  );
}
