'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type { DailyUsagePoint, ProjectUsageRow, TaskUsageRow, UsageSummary } from '@/lib/types';
import { AppShell } from '@/components/ui/app-shell';
import { PageHeader } from '@/components/ui/page';
import { Alert } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { PageLoading } from '@/components/ui/spinner';

/** Format a large integer with k/M suffix. */
function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Format milliseconds as human duration. */
function dur(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
}

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-2xl border border-surface-border bg-surface-raised p-5">
      <p className="text-meta text-content-muted">{label}</p>
      <p className="mt-1 text-[1.75rem] font-semibold tabular-nums text-content leading-none">{value}</p>
      {sub ? <p className="mt-1 text-meta text-content-subtle">{sub}</p> : null}
    </div>
  );
}

/** Minimal bar chart — pure SVG, no library. */
function TokenChart({ points, days }: { points: DailyUsagePoint[]; days: number }) {
  if (points.length === 0) return null;

  const max = Math.max(...points.map((p) => p.totalTokens), 1);
  const W = 600;
  const H = 120;
  const barW = Math.max(2, Math.floor((W - points.length) / points.length));
  const gap = Math.max(1, Math.floor(W / points.length) - barW);

  return (
    <div className="rounded-2xl border border-surface-border bg-surface-raised p-5">
      <div className="mb-3 flex items-center justify-between gap-4">
        <p className="text-callout font-semibold text-content">Daily token usage</p>
        <div className="flex items-center gap-4 text-meta text-content-subtle">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-3 rounded-sm bg-accent/60" />
            Input
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-3 rounded-sm bg-accent" />
            Output
          </span>
        </div>
      </div>
      <svg viewBox={`0 0 ${W} ${H + 20}`} className="w-full" aria-hidden="true">
        {points.map((pt, i) => {
          const x = i * (barW + gap);
          const inH = Math.round((pt.inputTokens / max) * H);
          const outH = Math.round((pt.outputTokens / max) * H);
          const totalH = Math.round((pt.totalTokens / max) * H);
          return (
            <g key={pt.date}>
              {/* Background bar */}
              <rect x={x} y={0} width={barW} height={H} fill="currentColor" className="text-surface-overlay" rx={2} />
              {/* Input portion */}
              <rect x={x} y={H - totalH} width={barW} height={inH} fill="currentColor" className="text-accent/60" rx={2} />
              {/* Output stacked on input */}
              <rect x={x} y={H - outH} width={barW} height={outH} fill="currentColor" className="text-accent" rx={2} />
              {/* Date label every 7 days */}
              {i % 7 === 0 ? (
                <text x={x + barW / 2} y={H + 14} textAnchor="middle" fontSize={9} fill="currentColor" className="text-content-subtle">
                  {pt.date.slice(5)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <p className="mt-1 text-meta text-content-subtle text-right">Last {days} days</p>
    </div>
  );
}

export default function UsagePage() {
  const { loading, user } = useRequireAuth();
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [daily, setDaily] = useState<DailyUsagePoint[]>([]);
  const [tasks, setTasks] = useState<TaskUsageRow[]>([]);
  const [taskTotal, setTaskTotal] = useState(0);
  const [projects, setProjects] = useState<ProjectUsageRow[]>([]);
  const [taskOffset, setTaskOffset] = useState(0);
  const [days, setDays] = useState(30);
  const [error, setError] = useState<string | null>(null);
  const [loadingData, setLoadingData] = useState(true);

  const TASK_LIMIT = 25;

  const load = useCallback(async (d: number, offset: number) => {
    setLoadingData(true);
    setError(null);
    try {
      const [s, dl, t, pr] = await Promise.all([
        api.usage.summary(),
        api.usage.daily(d),
        api.usage.tasks(TASK_LIMIT, offset),
        api.usage.projects(),
      ]);
      setSummary(s);
      setDaily(dl);
      setTasks(t.rows);
      setTaskTotal(t.total);
      setProjects(pr);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Usage data could not be loaded.');
    } finally {
      setLoadingData(false);
    }
  }, []);

  useEffect(() => {
    if (user) void load(days, taskOffset);
  }, [user, days, taskOffset, load]);

  if (loading || !user) return <PageLoading label="Loading usage" />;

  return (
    <AppShell>
      <div className="page">
        <PageHeader
          title="Token usage"
          description="Token consumption and model call activity across the deployment."
          actions={
            <select
              value={days}
              onChange={(e) => { setDays(Number(e.target.value)); setTaskOffset(0); }}
              className="h-9 rounded-xl border border-surface-border bg-surface-raised px-3 text-callout text-content"
            >
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
            </select>
          }
        />

        {error ? <Alert tone="error">{error}</Alert> : null}

        {/* Summary cards */}
        {loadingData && !summary ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}
          </div>
        ) : summary ? (
          <div className="space-y-8">
            <div>
              <h2 className="mb-3 text-callout font-semibold text-content-muted uppercase tracking-wide">This month</h2>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard label="Total tokens" value={fmt(summary.thisMonth.totalTokens)} />
                <StatCard label="Input tokens" value={fmt(summary.thisMonth.inputTokens)} />
                <StatCard label="Output tokens" value={fmt(summary.thisMonth.outputTokens)} />
                <StatCard label="Model calls" value={fmt(summary.thisMonth.totalCalls)} />
              </div>
            </div>

            <div>
              <h2 className="mb-3 text-callout font-semibold text-content-muted uppercase tracking-wide">All time</h2>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard label="Total tokens" value={fmt(summary.allTime.totalTokens)} />
                <StatCard label="Input tokens" value={fmt(summary.allTime.inputTokens)} />
                <StatCard label="Output tokens" value={fmt(summary.allTime.outputTokens)} />
                <StatCard label="Total call time" value={dur(summary.allTime.durationMs)} sub={`${fmt(summary.allTime.totalCalls)} calls`} />
              </div>
            </div>

            {/* Chart */}
            {daily.length > 0 ? <TokenChart points={daily} days={days} /> : null}

            {/* Per-provider breakdown */}
            {summary.byProvider.length > 0 ? (
              <div>
                <h2 className="mb-3 text-callout font-semibold text-content-muted uppercase tracking-wide">By provider</h2>
                <div className="rounded-2xl border border-surface-border bg-surface-raised">
                  <table className="w-full text-left text-callout">
                    <thead>
                      <tr className="border-b border-surface-border">
                        <th className="px-4 py-3 font-semibold text-content-muted">Provider</th>
                        <th className="px-4 py-3 font-semibold text-content-muted">Model</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Calls</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Input</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Output</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-surface-border">
                      {summary.byProvider.map((row, i) => (
                        <tr key={i} className="hover:bg-surface-overlay/40 transition-colors">
                          <td className="px-4 py-3 text-content">{row.providerId}</td>
                          <td className="px-4 py-3 font-mono text-meta text-content-subtle">{row.model}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content">{fmt(row.calls)}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.inputTokens)}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.outputTokens)}</td>
                          <td className="px-4 py-3 text-right tabular-nums font-medium text-content">{fmt(row.totalTokens)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {/* Per-project table */}
            {projects.length > 0 ? (
              <div>
                <h2 className="mb-3 text-callout font-semibold text-content-muted uppercase tracking-wide">By project</h2>
                <div className="rounded-2xl border border-surface-border bg-surface-raised">
                  <table className="w-full text-left text-callout">
                    <thead>
                      <tr className="border-b border-surface-border">
                        <th className="px-4 py-3 font-semibold text-content-muted">Project</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Tasks</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Calls</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Input</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Output</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Total</th>
                        <th className="hidden px-4 py-3 text-right font-semibold text-content-muted lg:table-cell">Time</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-surface-border">
                      {projects.map((row) => (
                        <tr key={row.projectId} className="hover:bg-surface-overlay/40 transition-colors">
                          <td className="px-4 py-3">
                            <Link
                              href={`/projects/${row.projectId}/agent`}
                              className="font-medium text-content hover:text-accent transition-colors"
                            >
                              {row.projectName}
                            </Link>
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.tasks)}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.calls)}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.inputTokens)}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.outputTokens)}</td>
                          <td className="px-4 py-3 text-right tabular-nums font-medium text-content">{fmt(row.totalTokens)}</td>
                          <td className="hidden px-4 py-3 text-right tabular-nums text-content-subtle lg:table-cell">{dur(row.durationMs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {/* Per-task table */}
            <div>
              <div className="mb-3 flex items-center justify-between gap-4">
                <h2 className="text-callout font-semibold text-content-muted uppercase tracking-wide">
                  By task
                  <span className="ml-2 text-content-subtle normal-case font-normal">
                    {taskTotal > 0 ? `${taskOffset + 1}–${Math.min(taskOffset + TASK_LIMIT, taskTotal)} of ${taskTotal}` : ''}
                  </span>
                </h2>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={taskOffset === 0}
                    onClick={() => setTaskOffset(Math.max(0, taskOffset - TASK_LIMIT))}
                    className="btn-secondary btn-sm disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={taskOffset + TASK_LIMIT >= taskTotal}
                    onClick={() => setTaskOffset(taskOffset + TASK_LIMIT)}
                    className="btn-secondary btn-sm disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              </div>

              {loadingData ? (
                <div className="space-y-2">
                  {[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 rounded-xl" />)}
                </div>
              ) : tasks.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-surface-border px-4 py-8 text-center text-callout text-content-muted">
                  No model calls recorded yet.
                </p>
              ) : (
                <div className="rounded-2xl border border-surface-border bg-surface-raised">
                  <table className="w-full text-left text-callout">
                    <thead>
                      <tr className="border-b border-surface-border">
                        <th className="px-4 py-3 font-semibold text-content-muted">Task</th>
                        <th className="px-4 py-3 font-semibold text-content-muted">Project</th>
                        <th className="hidden px-4 py-3 font-semibold text-content-muted md:table-cell">Model</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Input</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Output</th>
                        <th className="px-4 py-3 text-right font-semibold text-content-muted">Total</th>
                        <th className="hidden px-4 py-3 text-right font-semibold text-content-muted lg:table-cell">Time</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-surface-border">
                      {tasks.map((row) => (
                        <tr key={row.taskId} className="hover:bg-surface-overlay/40 transition-colors">
                          <td className="px-4 py-3">
                            <Link
                              href={`/projects/${row.projectId}/agent?task=${row.taskId}`}
                              className="font-mono text-meta text-accent hover:underline"
                            >
                              {row.taskReference}
                            </Link>
                          </td>
                          <td className="max-w-[12rem] truncate px-4 py-3 text-content-muted">{row.projectName}</td>
                          <td className="hidden px-4 py-3 font-mono text-meta text-content-subtle md:table-cell">
                            {row.providerId}/{row.model}
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.inputTokens)}</td>
                          <td className="px-4 py-3 text-right tabular-nums text-content-muted">{fmt(row.outputTokens)}</td>
                          <td className="px-4 py-3 text-right tabular-nums font-medium text-content">{fmt(row.totalTokens)}</td>
                          <td className="hidden px-4 py-3 text-right tabular-nums text-content-subtle lg:table-cell">{dur(row.durationMs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </AppShell>
  );
}
