'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Server } from 'lucide-react';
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
              <div className="panel">
                <SkeletonRows rows={3} />
              </div>
            ) : overview.instances.length === 0 ? (
              <EmptyState
                icon={Server}
                title="No instances"
                description="No provisioned Odoo instance is running on this server."
                compact
              />
            ) : (
              <div className="panel overflow-x-auto">
                <table className="w-full min-w-[40rem] text-left">
                  <thead>
                    <tr className="border-b border-surface-border text-meta text-content-subtle">
                      <th className="px-5 py-3 font-medium sm:px-6">Instance</th>
                      <th className="px-3 py-3 font-medium">State</th>
                      <th className="w-[30%] px-3 py-3 font-medium">Memory</th>
                      <th className="px-3 py-3 font-medium">CPU</th>
                      <th className="px-5 py-3 font-medium sm:px-6">Killed for memory</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {overview.instances.map((instance) => {
                      const percent = usagePercent(instance.memoryCurrentMb, instance.memoryMaxMb);
                      return (
                        <tr key={instance.unit} className="text-callout">
                          <td className="px-5 py-3.5 sm:px-6">
                            {instance.project ? (
                              <Link
                                href={`/projects/${instance.project.id}`}
                                className="font-medium text-content hover:text-accent"
                              >
                                {instance.project.name}
                              </Link>
                            ) : (
                              <span className="font-medium text-content">{instance.name}</span>
                            )}
                            <span className="block font-mono text-caption text-content-subtle">
                              {instance.unit}
                            </span>
                          </td>
                          <td className="px-3 py-3.5">
                            <StatusDot
                              size="small"
                              tone={instance.running ? 'success' : 'failure'}
                            >
                              {instance.running ? 'Running' : 'Stopped'}
                            </StatusDot>
                          </td>
                          <td className="px-3 py-3.5">
                            <span className="text-content">
                              {formatMib(instance.memoryCurrentMb)}
                            </span>
                            <span className="text-content-subtle">
                              {' '}
                              of {instance.memoryMaxMb ? formatMib(instance.memoryMaxMb) : 'no cap'}
                            </span>
                            <UsageBar percent={percent} />
                          </td>
                          <td className="px-3 py-3.5 text-content-muted">
                            {instance.cpuPercent === null ? '—' : `${instance.cpuPercent}%`}
                          </td>
                          <td className="px-5 py-3.5 text-content-muted sm:px-6">
                            {instance.oomKills}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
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
