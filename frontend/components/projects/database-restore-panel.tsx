'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DatabaseBackup, X } from 'lucide-react';
import { ApiError, api } from '@/lib/api';
import type { BranchInstance, DatabaseRestore } from '@/lib/types';
import { Spinner } from '@/components/ui/spinner';

const LABEL = /^[a-z0-9][a-z0-9_]{0,19}$/;

function formatMb(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

function statusText(restore: DatabaseRestore): string {
  switch (restore.status) {
    case 'uploading': return `Uploading… ${Math.floor((restore.receivedBytes / restore.sizeBytes) * 100)}%`;
    case 'queued': return 'Waiting for the host…';
    case 'restoring':
      return restore.mode === 'replace' ? 'Replacing the main database…' : 'Restoring and neutralizing…';
    case 'done': return 'Ready';
    case 'failed': return 'Failed';
  }
}

/**
 * "Restore database" on a branch instance (admins only). Uploads an Odoo
 * backup zip in chunks, then the host loads it, neutralized, either as a new
 * "<instance>_<label>" database (inside the instance's dbfilter, so it shows
 * up in its database list) or in place of the instance's main database.
 */
export function DatabaseRestorePanel({
  projectId,
  instance,
  initiallyOpen = false,
  onClose,
}: {
  projectId: string;
  instance: BranchInstance;
  /** Open the form straight away (when a menu item, not the button, opened it). */
  initiallyOpen?: boolean;
  /** Called when the form is closed; the caller then stops rendering the panel. */
  onClose?: () => void;
}) {
  const [open, setOpenState] = useState(initiallyOpen);
  const setOpen = (value: boolean) => {
    setOpenState(value);
    if (!value) onClose?.();
  };
  const [restores, setRestores] = useState<DatabaseRestore[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [maxBytes, setMaxBytes] = useState(2048 * 1024 * 1024);
  const [label, setLabel] = useState('');
  const [mode, setMode] = useState<'new' | 'replace'>('new');
  const [confirmText, setConfirmText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);

  const load = useCallback(async () => {
    try {
      const result = await api.databaseRestores.list(projectId, instance.id);
      setAvailable(result.available);
      setMaxBytes(result.maxBytes);
      setRestores(result.restores);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not load restores.');
    }
  }, [projectId, instance.id]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  // Poll while the host is working on one.
  const working = restores?.some((r) => r.status === 'queued' || r.status === 'restoring') ?? false;
  useEffect(() => {
    if (!open || !working) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [open, working, load]);

  const normalisedLabel = label.trim().toLowerCase();
  const replace = mode === 'replace';
  // Replace asks for the instance name typed back: it deletes the main database.
  const labelValid = replace ? confirmText.trim() === instance.instanceName : LABEL.test(normalisedLabel);
  const tooBig = file ? file.size > maxBytes : false;
  const uploading = progress !== null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!file || !labelValid || tooBig) return;
    setError(null);
    cancelled.current = false;
    setProgress(0);
    let restoreId: string | null = null;
    try {
      const created = await api.databaseRestores.create(projectId, instance.id, {
        ...(replace ? { mode: 'replace' as const } : { label: normalisedLabel }),
        fileName: file.name,
        sizeBytes: file.size,
      });
      restoreId = created.id;
      const chunkBytes = created.chunkBytes;
      for (let offset = 0; offset < file.size; offset += chunkBytes) {
        if (cancelled.current) throw new Error('Cancelled.');
        const chunk = file.slice(offset, Math.min(offset + chunkBytes, file.size));
        // One retry per chunk: a dropped request on a long upload is common.
        try {
          await api.databaseRestores.chunk(projectId, created.id, offset, chunk);
        } catch {
          await api.databaseRestores.chunk(projectId, created.id, offset, chunk);
        }
        setProgress(Math.min(offset + chunkBytes, file.size) / file.size);
      }
      await api.databaseRestores.finish(projectId, created.id);
      setFile(null);
      setLabel('');
      setConfirmText('');
    } catch (caught) {
      if (restoreId) await api.databaseRestores.cancel(projectId, restoreId).catch(() => undefined);
      setError(
        caught instanceof ApiError
          ? caught.message
          : caught instanceof Error && caught.message === 'Cancelled.'
            ? 'Upload cancelled.'
            : 'The upload failed. Check the connection and try again.',
      );
    } finally {
      setProgress(null);
      await load();
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="btn-secondary btn-sm">
        <DatabaseBackup className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
        Restore database
      </button>
    );
  }

  return (
    <div className="space-y-3 rounded-xl border border-surface-border p-3 text-meta">
      <div className="flex items-center justify-between">
        <p className="font-semibold text-content">Restore database</p>
        <button
          type="button"
          onClick={() => setOpen(false)}
          disabled={uploading}
          className="icon-btn h-6 w-6"
          title="Close"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      {!available ? (
        <p className="text-content-subtle">
          Restore is not enabled on this deployment (<code className="code-chip">PROJECT_DB_RESTORE_SCRIPT</code>).
        </p>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="space-y-2">
          <label className="block space-y-1">
            <span className="text-content-subtle">Backup file (.zip with filestore, max {formatMb(maxBytes)})</span>
            <input
              type="file"
              accept=".zip,application/zip"
              disabled={uploading}
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="block w-full text-meta"
            />
          </label>
          {file && tooBig ? (
            <p className="text-state-failure">
              {file.name} is {formatMb(file.size)}; the limit is {formatMb(maxBytes)}.
            </p>
          ) : null}
          <fieldset className="space-y-1.5" disabled={uploading}>
            <legend className="mb-1 text-content-subtle">Where should the backup go?</legend>
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-surface-border p-2.5 has-[:checked]:border-surface-strong has-[:checked]:bg-surface-overlay/60">
              <input
                type="radio"
                name="restore-mode"
                className="mt-0.5"
                checked={!replace}
                onChange={() => setMode('new')}
              />
              <span>
                <span className="block font-medium text-content">Add as a new database</span>
                <span className="block text-content-subtle">
                  The current database stays as it is. The backup becomes an extra database you can
                  pick from the instance&apos;s database list.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-surface-border p-2.5 has-[:checked]:border-state-failure/50 has-[:checked]:bg-state-failure/[0.04]">
              <input
                type="radio"
                name="restore-mode"
                className="mt-0.5"
                checked={replace}
                onChange={() => setMode('replace')}
              />
              <span>
                <span className="block font-medium text-content">Replace the main database</span>
                <span className="block text-content-subtle">
                  The instance is stopped, its current database{' '}
                  <span className="font-mono">{instance.instanceName}</span> and its files are deleted,
                  and the backup takes its place. The old data cannot be recovered.
                </span>
              </span>
            </label>
          </fieldset>

          {replace ? (
            <label className="block space-y-1">
              <span className="text-state-failure">
                Type <span className="font-mono font-semibold">{instance.instanceName}</span> to confirm
                that the current database will be deleted.
              </span>
              <input
                type="text"
                value={confirmText}
                disabled={uploading}
                onChange={(e) => setConfirmText(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                className="field-input w-full font-mono"
              />
            </label>
          ) : (
            <>
              <label className="block space-y-1">
                <span className="text-content-subtle">Name for the new database</span>
                <input
                  type="text"
                  value={label}
                  disabled={uploading}
                  maxLength={20}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. prod or test1"
                  className="field-input w-full"
                />
              </label>
              <p className="text-content-subtle">
                It will be called{' '}
                <span className="font-mono text-content">
                  {instance.instanceName}_{normalisedLabel || '<name>'}
                </span>
                {label && !labelValid ? (
                  <span className="block text-state-failure">
                    Use lowercase letters, digits and &quot;_&quot; only.
                  </span>
                ) : null}
              </p>
            </>
          )}
          <p className="text-content-subtle">
            The restored data is neutralized: outgoing mail, scheduled actions and integrations are
            switched off.
          </p>

          {uploading ? (
            <div className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-overlay">
                <div
                  className="h-full bg-accent transition-all"
                  style={{ width: `${Math.round((progress ?? 0) * 100)}%` }}
                />
              </div>
              <div className="flex items-center justify-between">
                <span className="text-content-subtle">
                  Uploading {Math.round((progress ?? 0) * 100)}% — keep this page open.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    cancelled.current = true;
                  }}
                  className="text-state-failure hover:underline"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="submit"
              disabled={!file || !labelValid || tooBig}
              className={replace ? 'btn-danger btn-sm' : 'btn-primary btn-sm'}
            >
              {replace ? 'Upload and replace the database' : 'Upload and restore'}
            </button>
          )}
        </form>
      )}

      {error ? <p className="text-state-failure">{error}</p> : null}

      {restores && restores.length > 0 ? (
        <ul className="space-y-1 border-t border-surface-border pt-2">
          {restores.slice(0, 5).map((restore) => (
            <li key={restore.id} className="space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate">
                  <span className="font-mono">{restore.databaseName}</span>
                  {restore.mode === 'replace' ? (
                    <span className="ml-1.5 text-content-subtle">(replaced main)</span>
                  ) : null}
                </span>
                <span
                  className={
                    restore.status === 'done'
                      ? 'text-state-success'
                      : restore.status === 'failed'
                        ? 'text-state-failure'
                        : 'inline-flex items-center gap-1 text-content-subtle'
                  }
                >
                  {restore.status === 'queued' || restore.status === 'restoring' ? (
                    <Spinner className="h-3 w-3" />
                  ) : null}
                  {statusText(restore)}
                </span>
              </div>
              {restore.error && restore.status === 'failed' ? (
                <p className="text-state-failure line-clamp-3">{restore.error}</p>
              ) : null}
              {restore.status === 'done' && instance.url ? (
                <a
                  href={`${instance.url.replace(/\/+$/, '')}/web/login?db=${encodeURIComponent(restore.databaseName)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent hover:underline"
                >
                  Open this database
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
