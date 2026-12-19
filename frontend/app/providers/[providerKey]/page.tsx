'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { ArrowDown, ArrowUp, Copy, ExternalLink, Layers, Pencil, Plus, Power, PowerOff, Trash2, Zap } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type {
  ClaudeModelCatalogue,
  ModelComboRow,
  ModelProviderList,
  ModelProviderRow,
  ModelProviderTestResult,
} from '@/lib/types';
import {
  findProvider,
  orderAfterMove,
  presetFor,
  providerKeyOf,
  rowsFor,
  type ProviderEntry,
} from '@/lib/providers-catalog';
import { staticModelsFor, PROVIDER_MODELS } from '@/lib/provider-models';
import { AppShell } from '@/components/ui/app-shell';
import { BackLink } from '@/components/ui/page';
import { Alert } from '@/components/ui/alert';
import { ActionMenu } from '@/components/ui/action-menu';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner, PageLoading } from '@/components/ui/spinner';
import { StatusDot } from '@/components/ui/status-dot';
import { ProviderTile } from '@/components/providers/provider-tile';
import { ApiKeyConnectionForm } from '@/components/providers/api-key-connection-form';
import { ClaudeConnectPanel } from '@/components/settings/claude-connect-panel';
import { CodexConnectPanel } from '@/components/providers/codex-connect-panel';
import { ClaudeModelSelect } from '@/components/settings/claude-model-select';

/**
 * One provider: its connections, and the models it offers.
 *
 * The connection list is this provider's slice of the deployment's single ordered
 * chain. Moving a connection up or down swaps it with its neighbour among this
 * provider's own connections and leaves every other provider's rows where they
 * were; the order a task tries them in is that one chain.
 */
export default function ProviderPage() {
  const { loading, user } = useRequireAuth();
  const params = useParams<{ providerKey: string }>();
  const entry = findProvider(params.providerKey);

  const [list, setList] = useState<ModelProviderList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ModelProviderTestResult>>({});
  const [primaryRowId, setPrimaryRowId] = useState<string | null>(null);
  const [combos, setCombos] = useState<ModelComboRow[]>([]);
  const [editingSelectableId, setEditingSelectableId] = useState<string | null>(null);
  // The models a subscription sign-in serves, for whichever one this page is.
  const [signInModels, setSignInModels] = useState<ClaudeModelCatalogue | null>(null);

  const canEdit = user?.isAdmin ?? false;
  const isClaudeCode = entry?.key === 'claude-code';
  const isCodex = entry?.key === 'openai-codex';
  const isSignIn = isClaudeCode || isCodex;
  // An Anthropic key serves the same models as a Claude sign-in, so it shares the list.
  const usesServerList = isSignIn || entry?.key === 'anthropic';

  const load = useCallback(async () => {
    try {
      const [providerList, primary, comboList] = await Promise.all([
        api.settings.modelProviders(),
        api.settings.primaryProvider(),
        api.settings.combos(),
      ]);
      setList(providerList);
      setPrimaryRowId(primary?.id ?? null);
      setCombos(comboList);
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The connections could not be loaded.',
      );
    }
  }, []);

  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  useEffect(() => {
    if (!user || !usesServerList) return;
    (isCodex ? api.settings.codexModels() : api.settings.claudeModels())
      .then(setSignInModels)
      .catch(() => undefined);
  }, [user, usesServerList, isCodex]);

  if (loading || !user) return <PageLoading label="Loading provider" />;

  if (!entry) {
    return (
      <AppShell>
        <div className="page">
          <BackLink href="/providers" label="Providers" />
          <Alert tone="error">There is no provider called &quot;{params.providerKey}&quot;.</Alert>
        </div>
      </AppShell>
    );
  }

  const rows = list ? rowsFor(list.rows, entry.key) : [];

  const run = async (id: string, action: () => Promise<unknown>, done: string) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await action();
      await load();
      setNotice(done);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'That could not be done.');
    } finally {
      setBusyId(null);
    }
  };

  const test = async (row: ModelProviderRow) => {
    setTestingId(row.id);
    setError(null);
    try {
      const result = await api.settings.testModelProviderRow(row.id);
      setResults((current) => ({ ...current, [row.id]: result }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The test could not be run.');
    } finally {
      setTestingId(null);
    }
  };

  const move = (row: ModelProviderRow, direction: -1 | 1) => {
    if (!list) return;
    const order = orderAfterMove(
      list.rows,
      rows.map((candidate) => candidate.id),
      row.id,
      direction,
    );
    if (order) {
      void run(row.id, () => api.settings.reorderModelProviders(order), 'The order was changed.');
    }
  };

  const remove = (row: ModelProviderRow) => {
    if (!window.confirm(`Remove "${row.label}"? Its stored credential is deleted.`)) return;
    void run(row.id, () => api.settings.removeModelProvider(row.id), 'The connection was removed.');
  };

  const toggle = (row: ModelProviderRow) =>
    run(
      row.id,
      () => api.settings.updateModelProvider(row.id, { enabled: !row.enabled }),
      row.enabled ? 'The connection was disabled.' : 'The connection was enabled.',
    );

  const finish = (message: string) => {
    setAdding(false);
    setEditingId(null);
    setNotice(message);
    void load();
  };

  const modelNames = Array.from(
    new Set([
      ...rows.map((row) => row.model).filter((name): name is string => Boolean(name)),
    ]),
  );

  return (
    <AppShell>
      <div className="page">
        <BackLink href="/providers" label="Back to providers" />

        <header className="mb-8 flex flex-wrap items-center gap-4">
          <ProviderTile entry={entry} size="large" />
          <div>
            <h1 className="flex flex-wrap items-center gap-3 text-display-sm text-content">
              {entry.name}
              {entry.link ? (
                <a
                  href={entry.link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-callout font-normal text-accent"
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                  {entry.link.label}
                </a>
              ) : null}
            </h1>
            <p className="mt-1 text-callout text-content-muted">
              {list
                ? `${rows.length} ${rows.length === 1 ? 'connection' : 'connections'}`
                : 'Loading'}
            </p>
          </div>
        </header>

        {entry.notice ? (
          <div className="mb-6">
            <Alert tone="warning">
              <strong>Risk notice:</strong> {entry.notice}
            </Alert>
          </div>
        ) : null}
        {error ? (
          <div className="mb-6">
            <Alert tone="error">{error}</Alert>
          </div>
        ) : null}
        {notice ? (
          <div className="mb-6">
            <Alert tone="success">{notice}</Alert>
          </div>
        ) : null}

        <div className="space-y-10">
          <Section
            title="Connections"
            description="Tried in this order, together with the other providers' connections."
            actions={
              canEdit && entry.available ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditingId(null);
                    setAdding(true);
                    setNotice(null);
                  }}
                  disabled={adding}
                  className="btn-primary btn-sm"
                >
                  <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  Add
                </button>
              ) : null
            }
          >
            {!list ? (
              <Skeleton className="h-20 w-full rounded-2xl" />
            ) : rows.length === 0 && !adding ? (
              <p className="rounded-2xl border border-dashed border-surface-border px-4 py-8 text-center text-callout text-content-muted">
                No connections yet.
                {canEdit ? ' Use Add to connect one.' : ' An administrator can connect one.'}
              </p>
            ) : (
              <ul className="divide-y divide-surface-border rounded-2xl border border-surface-border bg-surface-raised">
                {rows.map((row, index) => (
                  <li key={row.id} className="p-4">
                    <ConnectionRow
                      row={row}
                      index={index}
                      count={rows.length}
                      isPrimary={primaryRowId === row.id}
                      canEdit={canEdit}
                      busy={busyId === row.id}
                      testing={testingId === row.id}
                      result={results[row.id]}
                      editing={editingId === row.id}
                      onTest={() => void test(row)}
                      onEdit={() => {
                        setAdding(false);
                        setEditingId(editingId === row.id ? null : row.id);
                      }}
                      onMove={(direction) => move(row, direction)}
                      onToggle={() => void toggle(row)}
                      onRemove={() => remove(row)}
                      combos={combos}
                      onAssignCombo={() => undefined}
                      onToggleSelectable={() =>
                        void run(row.id, () => api.settings.setRowSelectable(row.id, !row.userSelectable), 'Updated.')
                      }
                    />
                    {editingId === row.id ? (
                      <div className="mt-4 border-t border-surface-border pt-4">
                        {row.authKind === 'oauth' ? (
                          <SignedInEditForm
                            row={row}
                            catalogue={signInModels}
                            onSaved={finish}
                            onCancel={() => setEditingId(null)}
                          />
                        ) : (
                          <ApiKeyConnectionForm
                            entry={entry}
                            preset={presetFor(entry)}
                            editing={row}
                            onSaved={finish}
                            onCancel={() => setEditingId(null)}
                          />
                        )}
                      </div>
                    ) : null}
                    {row.userSelectable && canEdit ? (
                      <AllowedModelsPanel
                        row={row}
                                        serverModels={signInModels?.models}
                        expanded={editingSelectableId === row.id}
                        onToggle={() => setEditingSelectableId((id) => id === row.id ? null : row.id)}
                        onSave={async (ids) => {
                          await api.settings.setRowSelectable(row.id, true, row.displayLabel, ids);
                          await load();
                          setEditingSelectableId(null);
                        }}
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            )}

            {adding && canEdit ? (
              <div className="mt-5 rounded-2xl border border-surface-border bg-surface-raised p-5">
                <h3 className="mb-4 text-body font-semibold text-content">
                  {isClaudeCode
                    ? 'Connect a Claude subscription'
                    : isCodex
                      ? 'Connect a ChatGPT subscription'
                      : `Connect ${entry.name}`}
                </h3>
                {isClaudeCode ? (
                  <ClaudeConnectPanel
                    onCancel={() => setAdding(false)}
                    onConnected={(row) =>
                      finish(`${row.label} is connected. Use Test on it to confirm Claude answers.`)
                    }
                  />
                ) : isCodex ? (
                  <CodexConnectPanel
                    onCancel={() => setAdding(false)}
                    onConnected={(row) =>
                      finish(`${row.label} is connected. Use Test on it to confirm Codex answers.`)
                    }
                  />
                ) : (
                  <ApiKeyConnectionForm
                    entry={entry}
                    preset={presetFor(entry)}
                    editing={null}
                    onSaved={finish}
                    onCancel={() => setAdding(false)}
                  />
                )}
              </div>
            ) : null}

            {!canEdit ? (
              <p className="mt-4 text-meta text-content-subtle">
                Only an owner or admin can change connections.
              </p>
            ) : null}
          </Section>

          <Section
            title="Available models"
            description={
              isSignIn
                ? 'What this subscription serves. Pick one per connection; copy a name to use it elsewhere.'
                : entry.key === 'custom'
                  ? 'The models set on the connections above. What an endpoint serves depends on the endpoint: use Load models when adding one.'
                  : 'What this provider offers. Pick one per connection, or use Load models on a connection to see exactly what its key can use.'
            }
          >
            <ModelChips
              entry={entry}
              signInModels={signInModels}
              fallbackNames={modelNames}
            />
          </Section>
        </div>
      </div>
    </AppShell>
  );
}

function ConnectionRow({
  row,
  index,
  count,
  isPrimary,
  canEdit,
  busy,
  testing,
  result,
  editing,
  onTest,
  onEdit,
  onMove,
  onToggle,
  onRemove,
  combos,
  onAssignCombo,
  onToggleSelectable,
}: {
  row: ModelProviderRow;
  index: number;
  count: number;
  isPrimary: boolean;
  canEdit: boolean;
  busy: boolean;
  testing: boolean;
  result: ModelProviderTestResult | undefined;
  editing: boolean;
  onTest: () => void;
  onEdit: () => void;
  onMove: (direction: -1 | 1) => void;
  onToggle: () => void;
  onRemove: () => void;
  combos: ModelComboRow[];
  onAssignCombo: () => void;
  onToggleSelectable: () => void;
}) {
  return (
    <div>
      <div className="flex flex-wrap items-start gap-3">
        <span
          className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-overlay text-caption font-medium text-content-muted"
          aria-label={`Priority ${row.priority}`}
        >
          {row.priority}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-body font-medium text-content">{row.label}</span>
            {isPrimary ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
                <Zap className="h-2.5 w-2.5" aria-hidden="true" />
                Primary
              </span>
            ) : null}
            <span className="rounded-full bg-surface-overlay px-2 py-0.5 text-caption text-content-muted">
              {row.authKind === 'oauth' ? 'OAuth' : 'API key'}
            </span>
            <StatusDot tone={row.enabled ? 'success' : 'idle'} size="small">
              {row.enabled ? 'Active' : 'Disabled'}
            </StatusDot>
            {row.userSelectable ? (
              <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
                User pick
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-meta text-content-subtle">
            {row.model ? <span className="font-mono text-caption">{row.model}</span> : 'Default model'}
            {row.warning ? <span className="text-state-waiting"> · {row.warning}</span> : null}

          </p>
        </div>

        {canEdit ? (
          <div className="flex shrink-0 items-center gap-1">
            <button type="button" onClick={onTest} disabled={testing || busy} className="btn-ghost btn-sm">
              {testing ? <Spinner className="h-3.5 w-3.5" /> : null}
              {testing ? 'Testing' : 'Test'}
            </button>
            <button
              type="button"
              onClick={onEdit}
              disabled={busy}
              aria-expanded={editing}
              aria-label={`Edit ${row.label}`}
              className="btn-ghost btn-sm"
            >
              <Pencil className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              Edit
            </button>
            <ActionMenu
              label={`Actions for ${row.label}`}
              items={[
                {
                  label: 'Move up',
                  icon: ArrowUp,
                  onSelect: () => onMove(-1),
                  disabled: index === 0 || busy,
                },
                {
                  label: 'Move down',
                  icon: ArrowDown,
                  onSelect: () => onMove(1),
                  disabled: index === count - 1 || busy,
                },
                {
                  label: row.enabled ? 'Disable' : 'Enable',
                  icon: row.enabled ? PowerOff : Power,
                  onSelect: onToggle,
                  disabled: busy,
                  separated: true,
                },
                {
                  label: row.userSelectable ? 'Remove from user picks' : 'Allow user to pick',
                  icon: Zap,
                  onSelect: onToggleSelectable,
                  disabled: busy,
                  separated: true,
                },
                {
                  label: 'Assign to combo',
                  icon: Layers,
                  onSelect: onAssignCombo,
                  disabled: busy || combos.length === 0,
                  separated: false,
                },
                {
                  label: 'Remove',
                  icon: Trash2,
                  tone: 'danger',
                  onSelect: onRemove,
                  disabled: busy,
                },
              ]}
            />
          </div>
        ) : null}
      </div>

      {result ? (
        <div className="mt-3">
          <Alert tone={result.ok ? 'success' : 'error'}>
            {result.ok ? 'Working. ' : 'Not working. '}
            {result.message}
          </Alert>
        </div>
      ) : null}
    </div>
  );
}

/** A signed-in row has no key: only its name, its model and whether it is in use. */
function SignedInEditForm({
  row,
  catalogue,
  onSaved,
  onCancel,
}: {
  row: ModelProviderRow;
  catalogue: ClaudeModelCatalogue | null;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState(row.label);
  const [model, setModel] = useState(row.model ?? '');
  const [enabled, setEnabled] = useState(row.enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.settings.updateModelProvider(row.id, {
        label: label.trim(),
        model: model.trim(),
        enabled,
      });
      onSaved('The connection was saved.');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The connection could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="edit-label" className="field-label">
            Name
          </label>
          <input
            id="edit-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            disabled={busy}
            className="field-input"
          />
        </div>
        <div>
          <label htmlFor="edit-model" className="field-label">
            Model
          </label>
          <ClaudeModelSelect
            id="edit-model"
            value={model}
            onChange={setModel}
            catalogue={catalogue}
            disabled={busy}
          />
        </div>
      </div>
      <p className="field-hint">
        This connection is signed in, so there is no key to change. To use a different account,
        remove it and connect again.
      </p>
      <label className="flex items-center gap-2 text-callout text-content">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          disabled={busy}
        />
        Enabled
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void save()} disabled={busy} className="btn-primary">
          {busy ? <Spinner /> : null}
          {busy ? 'Saving' : 'Save changes'}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

function ModelChips({
  entry,
  signInModels,
  fallbackNames,
}: {
  entry: ProviderEntry;
  signInModels: ClaudeModelCatalogue | null;
  fallbackNames: string[];
}) {
  const [copied, setCopied] = useState<string | null>(null);

  // The server's list for a sign-in (and for an Anthropic key, which serves the
  // same models), else the fixed list for the provider, else whatever the
  // connections are set to. A model a connection uses that the list lacks is added,
  // so what a row says is always on the page.
  const listed =
    (entry.group === 'oauth' || entry.key === 'anthropic') && signInModels
      ? signInModels
      : staticModelsFor(entry.key);
  const items: { id: string; name: string }[] = listed
    ? [...listed.models]
    : [];
  for (const name of fallbackNames) {
    if (!items.some((item) => item.id === name)) items.push({ id: name, name: '' });
  }

  if (items.length === 0) {
    return (
      <p className="text-callout text-content-muted">
        {entry.key === 'custom'
          ? 'Models appear here once a connection is added. They depend on the endpoint, so use Load models on the connection to list what it serves.'
          : 'The list could not be loaded. Reload the page.'}
      </p>
    );
  }

  const copy = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(id);
      window.setTimeout(() => setCopied((current) => (current === id ? null : current)), 1500);
    } catch {
      // Clipboard access can be refused; the name is still on screen to select.
    }
  };

  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item) => (
        <li
          key={item.id}
          className="flex items-center justify-between gap-3 rounded-xl border border-surface-border bg-surface-raised px-4 py-3"
        >
          <div className="min-w-0">
            <p className="truncate font-mono text-callout text-content">{item.id}</p>
            {item.name ? <p className="mt-0.5 text-meta text-content-subtle">{item.name}</p> : null}
          </div>
          <button
            type="button"
            onClick={() => void copy(item.id)}
            aria-label={`Copy ${item.id}`}
            className="btn-ghost btn-sm shrink-0"
          >
            <Copy className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
            {copied === item.id ? 'Copied' : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Panel for managing which models a user-selectable connection exposes.
 * Empty allowlist = all catalogue models. Admin ticks/unticks to restrict.
 */
function AllowedModelsPanel({
  row,
  serverModels,
  expanded,
  onToggle,
  onSave,
}: {
  row: import('@/lib/types').ModelProviderRow;
  serverModels?: { id: string; name: string }[];
  expanded: boolean;
  onToggle: () => void;
  onSave: (ids: string[]) => Promise<void>;
}) {
  const key = providerKeyOf(row);
  const catalogue = serverModels ?? PROVIDER_MODELS[key]?.models ?? (row.model ? [{ id: row.model, name: row.model }] : []);
  const [selected, setSelected] = React.useState<Set<string>>(new Set(row.allowedModels));
  const [saving, setSaving] = React.useState(false);

  // Reset when row changes
  React.useEffect(() => {
    setSelected(new Set(row.allowedModels));
  }, [row.allowedModels]);

  if (catalogue.length === 0) return null;

  return (
    <div className="mt-3 border-t border-surface-border pt-3">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <span className="text-meta font-medium text-content-muted">
          Allowed models for user picks
          {row.allowedModels.length > 0
            ? ` · ${row.allowedModels.length} of ${catalogue.length} selected`
            : ` · all ${catalogue.length} models`}
        </span>
        <span className="text-meta text-accent">{expanded ? 'Close' : 'Edit'}</span>
      </button>

      {expanded ? (
        <div className="mt-3 space-y-3">
          <p className="text-meta text-content-subtle">
            Tick to allow. Untick all to allow every model.
          </p>
          <ul className="divide-y divide-surface-border rounded-xl border border-surface-border">
            {catalogue.map((model) => (
              <li key={model.id}>
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-surface-overlay/50 transition-colors">
                  <input
                    type="checkbox"
                    checked={selected.size === 0 || selected.has(model.id)}
                    onChange={() => {
                      setSelected((prev) => {
                        const next = new Set(prev.size === 0 ? catalogue.map((m) => m.id) : prev);
                        if (next.has(model.id)) next.delete(model.id);
                        else next.add(model.id);
                        // If all selected, treat as "allow all" (empty)
                        if (next.size === catalogue.length) return new Set();
                        return next;
                      });
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-callout text-content">{model.name}</p>
                    <p className="font-mono text-meta text-content-subtle">{model.id}</p>
                  </div>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onToggle} className="btn-secondary btn-sm">Cancel</button>
            <button
              type="button"
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                try { await onSave([...selected]); } finally { setSaving(false); }
              }}
              className="btn-primary btn-sm"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
