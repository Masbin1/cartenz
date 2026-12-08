'use client';

import { useCallback, useState } from 'react';
import { ApiError, api } from '@/lib/api';
import type { DeployWebhook, ProjectLog } from '@/lib/types';
import { formatBytes, webhookOutcome } from '@/lib/estate';
import { relativeTime } from '@/lib/format';
import { Spinner } from '@/components/ui/spinner';
import { StatusDot } from '@/components/ui/status-dot';

const LINE_CHOICES = [200, 500, 2000] as const;

/**
 * The instance's Odoo log (ADR-096 §7): the last lines of logs/odoo.log, read
 * fresh on request through a root-run reader. Read-only. Not polled: a log
 * that scrolls by itself is harder to read than one a person refreshes.
 */
export function InstanceLogsPanel({ projectId }: { projectId: string }) {
  const [lines, setLines] = useState<number>(500);
  const [log, setLog] = useState<ProjectLog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (count: number) => {
      setLoading(true);
      setError(null);
      try {
        setLog(await api.projects.logs(projectId, count));
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'The log could not be read.');
      } finally {
        setLoading(false);
      }
    },
    [projectId],
  );

  return (
    <div className="px-5 py-5 sm:px-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-8">
        <div className="min-w-0 max-w-xl">
          <h3 className="text-body font-medium text-content">Instance log</h3>
          <p className="mt-1 text-callout text-content-muted">
            The last lines of this instance&rsquo;s Odoo log, read when you ask. Useful after a
            deploy or when something on the instance misbehaves.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <label className="sr-only" htmlFor={`log-lines-${projectId}`}>
            Lines
          </label>
          <select
            id={`log-lines-${projectId}`}
            value={lines}
            onChange={(event) => setLines(Number(event.target.value))}
            className="field-input w-auto py-2"
          >
            {LINE_CHOICES.map((count) => (
              <option key={count} value={count}>
                Last {count}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void load(lines)}
            disabled={loading}
            className="btn-secondary"
          >
            {loading ? <Spinner className="h-3.5 w-3.5" /> : null}
            {loading ? 'Reading…' : log ? 'Refresh' : 'Show log'}
          </button>
        </div>
      </div>

      <div className="mt-4 space-y-2 empty:hidden">
        {log && !log.available ? (
          <p className="text-meta text-content-subtle">{log.reason}</p>
        ) : null}

        {log && log.available ? (
          <>
            <p className="text-meta text-content-subtle">
              {log.lines.length} line{log.lines.length === 1 ? '' : 's'}
              {log.sizeBytes !== null ? ` · file ${formatBytes(log.sizeBytes)}` : ''}
              {log.modifiedAt ? ` · written ${relativeTime(log.modifiedAt)}` : ''}
              {log.truncated ? ' · output was capped' : ''}
            </p>
            {log.lines.length === 0 ? (
              <p className="text-meta text-content-subtle">The log is empty.</p>
            ) : (
              <pre
                className="max-h-[28rem] overflow-auto rounded-control border border-surface-border bg-surface px-3 py-2.5 font-mono text-caption leading-relaxed text-content-muted"
                data-testid="instance-log"
              >
                {log.lines.join('\n')}
              </pre>
            )}
          </>
        ) : null}

        {error ? <p className="text-meta text-state-failure">{error}</p> : null}
      </div>
    </div>
  );
}

/**
 * The GitHub deploy webhook (ADR-096 §9). A push to the staging or development
 * branch the instance serves deploys it; main and production never do. The
 * secret is shown once, when created or rotated, and cannot be read back.
 */
export function DeployWebhookPanel({
  projectId,
  canManage,
  initial,
}: {
  projectId: string;
  canManage: boolean;
  initial?: DeployWebhook | null;
}) {
  const [state, setState] = useState<DeployWebhook | null>(initial ?? null);
  const [secret, setSecret] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(Boolean(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setState(await api.projects.deployWebhook(projectId));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The webhook state could not be read.');
    } finally {
      setLoaded(true);
    }
  }, [projectId]);

  const enable = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.projects.enableDeployWebhook(projectId);
      setSecret(result.secret ?? null);
      setState({ ...result, secret: undefined });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The webhook could not be set up.');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    setError(null);
    try {
      setState(await api.projects.disableDeployWebhook(projectId));
      setSecret(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The webhook could not be removed.');
    } finally {
      setBusy(false);
    }
  };

  const outcome = webhookOutcome(state?.lastResult ?? null);

  return (
    <div className="px-5 py-5 sm:px-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-8">
        <div className="min-w-0 max-w-xl">
          <h3 className="text-body font-medium text-content">Deploy on push</h3>
          <p className="mt-1 text-callout text-content-muted">
            A GitHub webhook that deploys this instance when its staging or development branch is
            pushed. Pushes to main or production never deploy this way; ship those with approval.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!loaded ? (
            <button type="button" onClick={() => void load()} className="btn-secondary">
              Show
            </button>
          ) : canManage ? (
            state?.enabled ? (
              <>
                <button
                  type="button"
                  onClick={() => void enable()}
                  disabled={busy}
                  className="btn-secondary"
                >
                  Rotate secret
                </button>
                <button
                  type="button"
                  onClick={() => void disable()}
                  disabled={busy}
                  className="btn-ghost"
                >
                  Turn off
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void enable()}
                disabled={busy}
                className="btn-secondary"
              >
                {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
                Set up
              </button>
            )
          ) : null}
        </div>
      </div>

      <div className="mt-4 space-y-2 empty:hidden">
        {loaded && state && !state.enabled && !canManage ? (
          <p className="text-meta text-content-subtle">Not set up. An administrator can turn it on.</p>
        ) : null}

        {state?.enabled ? (
          <dl className="grid gap-x-6 gap-y-2 text-callout sm:grid-cols-[10rem_1fr]">
            <dt className="text-content-subtle">Payload URL</dt>
            <dd className="min-w-0 break-all font-mono text-caption text-content">
              {state.url ?? 'Set PORTAL_PUBLIC_URL so the payload URL can be shown.'}
            </dd>
            <dt className="text-content-subtle">Content type</dt>
            <dd className="font-mono text-caption text-content">application/json</dd>
            <dt className="text-content-subtle">Events</dt>
            <dd className="text-content">Just the push event</dd>
          </dl>
        ) : null}

        {secret ? (
          <div className="rounded-control border border-state-waiting/40 bg-state-waiting/5 px-3 py-2.5">
            <p className="text-meta text-state-waiting">
              Secret — paste it into GitHub now. It is not shown again.
            </p>
            <p className="mt-1 break-all font-mono text-caption text-content" data-testid="webhook-secret">
              {secret}
            </p>
          </div>
        ) : null}

        {outcome && state?.lastAt ? (
          <p className="text-meta text-content-subtle">
            <StatusDot size="small" tone={outcome.tone}>
              Last delivery {relativeTime(state.lastAt)}
            </StatusDot>{' '}
            · {outcome.text}
          </p>
        ) : null}

        {error ? <p className="text-meta text-state-failure">{error}</p> : null}
      </div>
    </div>
  );
}
