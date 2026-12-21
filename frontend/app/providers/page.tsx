'use client';

import React from 'react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Layers, Play, Plus, Trash2, Zap } from 'lucide-react';
import { ModelPickerModal, type ModelPickerItem } from '@/components/providers/model-picker-modal';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type { ModelComboRow, ModelProviderList, ModelProviderTestResult } from '@/lib/types';
import { COMBO_STRATEGY_LABELS } from '@/lib/types';
import {
  PROVIDERS_CATALOG,
  connectionSummary,
  findProvider,
  providerKeyOf,
  rowsFor,
  type ProviderEntry,
  type ProviderGroup,
} from '@/lib/providers-catalog';
import { PROVIDER_MODELS } from '@/lib/provider-models';
import { AppShell } from '@/components/ui/app-shell';
import { PageHeader } from '@/components/ui/page';
import { Alert } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner, PageLoading } from '@/components/ui/spinner';
import { StatusDot } from '@/components/ui/status-dot';
import { ProviderTile } from '@/components/providers/provider-tile';

const GROUPS: { group: ProviderGroup; title: string; description: string }[] = [
  {
    group: 'oauth',
    title: 'OAuth providers',
    description: 'Connect a subscription by signing in. No API key is needed.',
  },
  {
    group: 'apikey',
    title: 'API key providers',
    description: 'Connect with a key from the provider. Billed by the provider per use.',
  },
];

/**
 * Every AI provider Cartenz can use, as cards, with how many connections each
 * has. A card opens that provider's page, where connections are added, tested,
 * ordered and removed.
 *
 * The cards are a view over one ordered list on the server: the order a task
 * tries providers in is set on each provider's page, and is shared across all of
 * them.
 */
export default function ProvidersPage() {
  const { loading, user } = useRequireAuth();
  const [list, setList] = useState<ModelProviderList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<ModelProviderTestResult[] | null>(null);
  /** The row id of the primary (first enabled) provider, for the badge. */
  const [primaryRowId, setPrimaryRowId] = useState<string | null | undefined>(undefined);
  const [combos, setCombos] = useState<ModelComboRow[]>([]);
  const [comboError, setComboError] = useState<string | null>(null);
  const [addingCombo, setAddingCombo] = useState(false);
  const [editingComboId, setEditingComboId] = useState<string | null>(null);
  const [newComboName, setNewComboName] = useState('');
  const [newComboStrategy, setNewComboStrategy] = useState<string>('failover');
  const [newComboMembers, setNewComboMembers] = useState<ModelPickerItem[]>([]);
  const [savingCombo, setSavingCombo] = useState(false);
  const [expandedComboId, setExpandedComboId] = useState<string | null>(null);
  const [showUserModelPicker, setShowUserModelPicker] = useState(false);

  const canEdit = user?.isAdmin ?? false;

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
        caught instanceof ApiError ? caught.message : 'The providers could not be loaded.',
      );
    }
  }, []);

  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  const testAll = async () => {
    setTesting(true);
    setError(null);
    setResults(null);
    try {
      setResults(await api.settings.testModelProviderChain());
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The test could not be run.');
    } finally {
      setTesting(false);
    }
  };

  if (loading || !user) return <PageLoading label="Loading providers" />;

  return (
    <AppShell>
      <div className="page">
        <PageHeader
          title="AI providers"
          description="The models Cartenz can use. A task tries them in order and moves to the next if one fails."
          actions={
            canEdit ? (
              <button
                type="button"
                onClick={() => void testAll()}
                disabled={testing || !list || list.rows.length === 0}
                className="btn-secondary"
              >
                {testing ? <Spinner className="h-4 w-4" /> : <Play className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
                {testing ? 'Testing' : 'Test all'}
              </button>
            ) : null
          }
        />

        {error ? <Alert tone="error">{error}</Alert> : null}

        {results ? (
          <div className="mb-8 space-y-2">
            {results.map((result, index) => (
              <Alert key={index} tone={result.ok ? 'success' : 'error'}>
                {result.label ? `${result.label}: ` : ''}
                {result.ok ? 'Reachable. ' : 'Not reachable. '}
                {result.message}
              </Alert>
            ))}
          </div>
        ) : null}

        {list?.fromEnvironment ? (
          <div className="mb-8">
            <Alert tone="info">
              No provider is connected yet, so the server&apos;s own configuration (
              <code className="code-chip">{list.environmentSummary}</code>) is in use. Connect one
              below to replace it.
            </Alert>
          </div>
        ) : null}

        {!list && !error ? (
          <div className="space-y-4">
            <Skeleton className="h-6 w-48" />
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-24 rounded-2xl" />
              ))}
            </div>
          </div>
        ) : null}

        {list && canEdit ? (
          <section aria-labelledby="combos-title" className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 id="combos-title" className="text-title text-content">
                  Combos
                </h2>
                <p className="mt-1 text-callout text-content-muted">
                  Group provider connections with a routing strategy. A combo sits in the
                  chain like a single entry — tasks use all its members according to the strategy.
                </p>
              </div>
              {!addingCombo ? (
                <button
                  type="button"
                  onClick={() => { setAddingCombo(true); setNewComboMembers([]); setComboError(null); }}
                  className="btn-secondary shrink-0"
                >
                  <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  New combo
                </button>
              ) : null}
            </div>

            {addingCombo ? (
              <ComboForm
                allRows={list.rows}
                error={comboError}
                saving={savingCombo}
                name={newComboName}
                strategy={newComboStrategy}
                selectedItems={newComboMembers}
                onName={setNewComboName}
                onStrategy={setNewComboStrategy}
                onToggleItem={(item) =>
                  setNewComboMembers((prev) => {
                    const exists = prev.some((s) => s.rowId === item.rowId && s.modelId === item.modelId);
                    return exists ? prev.filter((s) => !(s.rowId === item.rowId && s.modelId === item.modelId)) : [...prev, item];
                  })
                }
                onCancel={() => { setAddingCombo(false); setComboError(null); setNewComboMembers([]); }}
                onSave={async () => {
                  if (!newComboName.trim()) return;
                  setSavingCombo(true);
                  setComboError(null);
                  try {
                    const created = await api.settings.createCombo({
                      name: newComboName.trim(),
                      strategy: newComboStrategy,
                    });
                    // Add each (rowId, modelId) pair as a combo member
                    for (const item of newComboMembers) {
                      await api.settings.addComboMember(created.id, item.rowId, item.modelId);
                    }
                    setNewComboName('');
                    setNewComboStrategy('failover');
                    setNewComboMembers([]);
                    setAddingCombo(false);
                    await load();
                  } catch (caught) {
                    setComboError(caught instanceof ApiError ? caught.message : 'Could not create combo.');
                  } finally {
                    setSavingCombo(false);
                  }
                }}
              />
            ) : null}

            {combos.length > 0 ? (
              <ul className="divide-y divide-surface-border rounded-2xl border border-surface-border bg-surface-raised">
                {combos.map((combo) => (
                  <li key={combo.id}>
                    <div className="flex items-center gap-3 p-4">
                      <button
                        type="button"
                        onClick={() => {
                          if (expandedComboId === combo.id) {
                            setExpandedComboId(null);
                            setEditingComboId(null);
                          } else {
                            setExpandedComboId(combo.id);
                          }
                        }}
                        className="flex flex-1 items-center gap-3 text-left"
                      >
                        {expandedComboId === combo.id
                          ? <ChevronDown className="h-4 w-4 shrink-0 text-content-muted" />
                          : <ChevronRight className="h-4 w-4 shrink-0 text-content-muted" />}
                        <Layers className="h-5 w-5 shrink-0 text-accent" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-content">{combo.name}</span>
                            <span className="rounded-full bg-surface-overlay px-2 py-0.5 text-caption text-content-muted">
                              {COMBO_STRATEGY_LABELS[combo.strategy]}
                            </span>

                            {!combo.enabled ? (
                              <span className="rounded-full bg-surface-overlay px-2 py-0.5 text-caption text-state-failure">
                                Disabled
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-meta text-content-subtle">
                            {combo.members.length} model{combo.members.length !== 1 ? 's' : ''}
                            {combo.members.length > 0
                              ? ` · ${combo.members.map((m) => m.modelId).slice(0, 3).join(', ')}${combo.members.length > 3 ? ` +${combo.members.length - 3}` : ''}`
                              : ''}
                          </p>
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => setEditingComboId((id) => id === combo.id ? null : combo.id)}
                        >
                          Edit
                        </button>

                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={async () => {
                            await api.settings.updateCombo(combo.id, { enabled: !combo.enabled });
                            await load();
                          }}
                        >
                          {combo.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          className="icon-btn h-8 w-8 text-state-failure hover:bg-state-failure/10"
                          onClick={async () => {
                            if (!window.confirm(`Remove combo "${combo.name}"? Its connections become standalone.`)) return;
                            await api.settings.removeCombo(combo.id);
                            await load();
                          }}
                          title="Remove combo"
                        >
                          <Trash2 className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {expandedComboId === combo.id ? (
                      <div className="border-t border-surface-border px-4 py-4 space-y-4">
                        {editingComboId === combo.id ? (
                          <ComboForm
                            allRows={list.rows}
                            error={comboError}
                            saving={savingCombo}
                            name={combo.name}
                            strategy={combo.strategy}
                            selectedItems={combo.members.map((m) => ({
                              rowId: m.rowId,
                              providerKey: '',
                              providerName: m.rowLabel,
                              modelId: m.modelId,
                              modelName: m.modelId,
                            }))}
                            onName={() => undefined}
                            onStrategy={() => undefined}
                            onToggleItem={async (item) => {
                              const isMember = combo.members.some(
                                (m) => m.rowId === item.rowId && m.modelId === item.modelId,
                              );
                              if (isMember) {
                                await api.settings.removeComboMember(combo.id, item.rowId, item.modelId);
                              } else {
                                await api.settings.addComboMember(combo.id, item.rowId, item.modelId);
                              }
                              await load();
                            }}
                            onCancel={() => setEditingComboId(null)}
                            onSave={async () => setEditingComboId(null)}
                            editMode
                          />
                        ) : (
                          <>
                            <p className="text-callout font-medium text-content">Members</p>
                            {combo.members.length === 0 ? (
                              <p className="text-callout text-content-muted">
                                No models yet. Click <strong>Edit</strong> to add some.
                              </p>
                            ) : (
                              <ul className="divide-y divide-surface-border rounded-xl border border-surface-border">
                                {combo.members.map((member) => (
                                  <li key={member.id} className="flex items-center gap-3 px-3 py-2.5">
                                    <div className="min-w-0 flex-1">
                                      <p className="text-callout font-medium text-content font-mono">{member.modelId}</p>
                                      <p className="text-meta text-content-subtle">{member.rowLabel}</p>
                                    </div>
                                    <button
                                      type="button"
                                      className="btn-ghost btn-sm text-state-failure"
                                      onClick={async () => {
                                        await api.settings.removeComboMember(combo.id, member.rowId, member.modelId);
                                        await load();
                                      }}
                                    >
                                      Remove
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </>
                        )}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-2xl border border-dashed border-surface-border px-4 py-8 text-center text-callout text-content-muted">
                No combos yet. Create one above to group provider connections.
              </p>
            )}
          </section>
        ) : null}

        {list && canEdit ? (
          <section aria-labelledby="user-models-title" className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 id="user-models-title" className="text-title text-content">
                  Models for users
                </h2>
                <p className="mt-1 text-callout text-content-muted">
                  Which models users can explicitly pick in the workspace. Add from any connected provider.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowUserModelPicker(true)}
                className="btn-secondary shrink-0"
              >
                <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                Manage models
              </button>
            </div>

            {showUserModelPicker ? (
              <UserModelPickerPanel
                rows={list.rows}
                onClose={() => setShowUserModelPicker(false)}
                onSaved={load}
              />
            ) : null}

            {/* Show currently selectable entries */}
            {list.rows.filter((r) => r.userSelectable).length === 0 ? (
              <p className="rounded-2xl border border-dashed border-surface-border px-4 py-6 text-center text-callout text-content-muted">
                No models enabled yet. Click <strong>Manage models</strong> to allow users to pick.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {list.rows.filter((r) => r.userSelectable).flatMap((row) => {
                  const key = providerKeyOf(row);
                  const catalogue = PROVIDER_MODELS[key];
                  const all = catalogue?.models ?? (row.model ? [{ id: row.model, name: row.model }] : []);
                  const shown = row.allowedModels?.length > 0 ? all.filter((m) => row.allowedModels.includes(m.id)) : all;
                  return shown.map((m) => (
                    <span key={`${row.id}:${m.id}`} className="inline-flex items-center gap-1.5 rounded-full border border-surface-border bg-surface-raised px-3 py-1 text-callout text-content">
                      <Zap className="h-3 w-3 text-accent" aria-hidden="true" />
                      {m.name}
                      <span className="text-content-subtle text-meta">({row.label})</span>
                    </span>
                  ));
                })}
              </div>
            )}
          </section>
        ) : null}

        {list ? (
          <div className="space-y-12">
            {GROUPS.map(({ group, title, description }) => (
              <section key={group} aria-labelledby={`group-${group}`}>
                <h2 id={`group-${group}`} className="text-title text-content">
                  {title}
                </h2>
                <p className="mt-1 text-callout text-content-muted">{description}</p>
                <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {PROVIDERS_CATALOG.filter((entry) => entry.group === group).map((entry) => {
                    const rows = rowsFor(list.rows, entry.key);
                    const isPrimary = primaryRowId != null && rows.some((r) => r.id === primaryRowId);
                    return (
                    <ProviderCard
                      key={entry.key}
                      entry={entry}
                      summary={connectionSummary(rows)}
                      isPrimary={isPrimary}
                    />
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        ) : null}
      </div>
    </AppShell>
  );
}

function ProviderCard({
  entry,
  summary,
  isPrimary,
}: {
  entry: ProviderEntry;
  summary: { text: string; active: boolean };
  isPrimary: boolean;
}) {
  const body = (
    <>
      <ProviderTile entry={entry} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="truncate text-body font-semibold text-content">{entry.name}</p>
          {isPrimary ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
              <Zap className="h-2.5 w-2.5" aria-hidden="true" />
              Primary
            </span>
          ) : null}
        </div>
        {!entry.available ? (
          <p className="mt-0.5 text-meta text-content-subtle">Not yet available</p>
        ) : summary.active ? (
          <StatusDot tone="success" size="small" className="mt-0.5">
            {summary.text}
          </StatusDot>
        ) : (
          <p className="mt-0.5 text-meta text-content-subtle">{summary.text}</p>
        )}
      </div>
    </>
  );

  const base =
    'flex items-center gap-4 rounded-2xl border border-surface-border bg-surface-raised p-4';

  return entry.available ? (
    <Link
      href={`/providers/${entry.key}`}
      className={`${base} transition-colors hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
    >
      {body}
    </Link>
  ) : (
    <div className={`${base} opacity-60`} aria-disabled="true">
      {body}
    </div>
  );
}

/**
 * Reusable form for creating or editing a combo.
 *
 * In create mode: name + strategy + "Add models" button that opens ModelPickerModal.
 * In edit mode: only the member checklist via the modal.
 */
function ComboForm({
  allRows,
  error,
  saving,
  name,
  strategy,
  selectedItems,
  onName,
  onStrategy,
  onToggleItem,
  onCancel,
  onSave,
  editMode = false,
}: {
  allRows: import('@/lib/types').ModelProviderRow[];
  error: string | null;
  saving: boolean;
  name: string;
  strategy: string;
  selectedItems: ModelPickerItem[];
  onName: (v: string) => void;
  onStrategy: (v: string) => void;
  onToggleItem: (item: ModelPickerItem) => void;
  onCancel: () => void;
  onSave: () => Promise<void>;
  editMode?: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const eligible = allRows.filter((r) => r.enabled);

  return (
    <>
      {pickerOpen ? (
        <ModelPickerModal
          rows={eligible}
          selected={selectedItems}
          onToggle={onToggleItem}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}

      <div className="rounded-2xl border border-surface-border bg-surface-raised p-4 space-y-4">
        {!editMode ? (
          <h3 className="text-callout font-semibold text-content">New combo</h3>
        ) : null}
        {error ? <Alert tone="error">{error}</Alert> : null}

        {!editMode ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="combo-name" className="field-label">Name</label>
              <input
                id="combo-name"
                type="text"
                value={name}
                onChange={(e) => onName(e.target.value)}
                placeholder="e.g. Production rotation"
                className="field-input mt-1"
                required
              />
            </div>
            <div>
              <label htmlFor="combo-strategy" className="field-label">Strategy</label>
              <select
                id="combo-strategy"
                value={strategy}
                onChange={(e) => onStrategy(e.target.value)}
                className="field-input mt-1"
              >
                {Object.entries(COMBO_STRATEGY_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
              <p className="field-hint mt-1">
                {strategy === 'failover' && 'Try connections in order; move on only after a failure.'}
                {strategy === 'round_robin' && 'Distribute requests evenly in turn.'}
                {strategy === 'random' && 'Pick a connection at random each request.'}
                {strategy === 'least_load' && 'Pick the connection with the fewest in-flight requests.'}
              </p>
            </div>
          </div>
        ) : null}

        {/* Selected models preview */}
        <div>
          <div className="flex items-center justify-between gap-3 mb-2">
            <p className="field-label">
              Models{selectedItems.length > 0 ? ` · ${selectedItems.length} selected` : ''}
            </p>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="btn-secondary btn-sm"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              {selectedItems.length > 0 ? 'Edit models' : 'Add models'}
            </button>
          </div>

          {selectedItems.length === 0 ? (
            <p className="rounded-xl border border-dashed border-surface-border px-4 py-5 text-center text-callout text-content-muted">
              No models selected. Click <strong>Add models</strong> to pick from available providers.
            </p>
          ) : (
            <ul className="divide-y divide-surface-border rounded-xl border border-surface-border">
              {selectedItems.map((item) => (
                <li key={`${item.rowId}-${item.modelId}`} className="flex items-center gap-3 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-callout font-medium text-content">{item.modelName}</p>
                    <p className="text-meta text-content-subtle">{item.providerName}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onToggleItem(item)}
                    className="btn-ghost btn-sm text-state-failure"
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {!editMode ? (
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onCancel} className="btn-secondary btn-sm">
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !name.trim() || selectedItems.length === 0}
              onClick={() => void onSave()}
              className="btn-primary btn-sm"
            >
              {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
              Create combo
            </button>
          </div>
        ) : (
          <div className="flex justify-end">
            <button type="button" onClick={onCancel} className="btn-secondary btn-sm">
              Done
            </button>
          </div>
        )}
      </div>
    </>
  );
}

/**
 * Panel for managing which models are available to users in the workspace dropdown.
 * Shows all models from all connected providers; admin ticks/unticks each.
 * Saves per-connection: marks the connection userSelectable=true with an allowedModels list.
 */
function UserModelPickerPanel({
  rows,
  onClose,
  onSaved,
}: {
  rows: import('@/lib/types').ModelProviderRow[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  // Build initial selection from existing userSelectable rows
  const initial = React.useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (!row.userSelectable) continue;
      const key = providerKeyOf(row);
      const catalogue = PROVIDER_MODELS[key];
      const all = catalogue?.models ?? (row.model ? [{ id: row.model, name: row.model }] : []);
      const allowed = row.allowedModels?.length > 0 ? row.allowedModels : all.map((m) => m.id);
      for (const id of allowed) set.add(`${row.id}:${id}`);
    }
    return set;
  }, [rows]);

  const [selected, setSelected] = React.useState<Set<string>>(new Set(initial));
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const toggle = (rowId: string, modelId: string) => {
    const key = `${rowId}:${modelId}`;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // Group selected by rowId
      const byRow = new Map<string, string[]>();
      for (const key of selected) {
        const [rowId, modelId] = key.split(':');
        const list = byRow.get(rowId) ?? [];
        list.push(modelId);
        byRow.set(rowId, list);
      }

      // For each row: set userSelectable=true + allowedModels if any selected,
      // or userSelectable=false if none selected
      const allRowIds = new Set(rows.map((r) => r.id));
      for (const rowId of allRowIds) {
        const models = byRow.get(rowId) ?? [];
        const row = rows.find((r) => r.id === rowId);
        if (!row) continue;
        const key = providerKeyOf(row);
        const catalogue = PROVIDER_MODELS[key];
        const totalModels = catalogue?.models.length ?? 1;
        // If all models selected → allowedModels=[] (allow all), userSelectable=true
        // If some → allowedModels=[...], userSelectable=true
        // If none → userSelectable=false
        if (models.length > 0) {
          const allowedModels = models.length === totalModels ? [] : models;
          await api.settings.setRowSelectable(rowId, true, row.displayLabel, allowedModels);
        } else if (row.userSelectable) {
          await api.settings.setRowSelectable(rowId, false);
        }
      }

      await onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  const eligible = rows.filter((r) => r.enabled);

  // Group by provider
  const groups = React.useMemo(() => {
    const map = new Map<string, { providerKey: string; providerName: string; row: import('@/lib/types').ModelProviderRow; models: { id: string; name: string }[] }[]>();
    for (const row of eligible) {
      const key = providerKeyOf(row);
      const entry = findProvider(key);
      const name = entry?.name ?? row.label;
      const catalogue = PROVIDER_MODELS[key];
      const models = catalogue?.models ?? (row.model ? [{ id: row.model, name: row.model }] : []);
      if (models.length === 0) continue;
      const list = map.get(key) ?? [];
      list.push({ providerKey: key, providerName: name, row, models });
      map.set(key, list);
    }
    return [...map.entries()].map(([k, v]) => ({ providerKey: k, providerName: v[0].providerName, connections: v }));
  }, [eligible]);

  return (
    <div className="rounded-2xl border border-surface-border bg-surface-raised p-5 space-y-5">
      <div className="flex items-center justify-between">
        <p className="text-callout font-semibold text-content">Select models users can pick</p>
        <div className="flex gap-2">
          <button type="button" onClick={onClose} className="btn-secondary btn-sm">Cancel</button>
          <button type="button" onClick={() => void save()} disabled={saving} className="btn-primary btn-sm">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <p className="text-meta text-content-subtle">
        Tick to show a model in the workspace dropdown. Leave all unticked to hide the dropdown entirely.
      </p>
      <div className="space-y-6">
        {groups.map((group) => (
          <div key={group.providerKey}>
            <p className="mb-2 text-callout font-semibold text-content">{group.providerName}</p>
            {group.connections.map(({ row, models }) => (
              <div key={row.id} className="mb-3">
                {group.connections.length > 1 ? (
                  <p className="mb-1 text-meta text-content-subtle">{row.label}</p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {models.map((model) => {
                    const sel = selected.has(`${row.id}:${model.id}`);
                    return (
                      <button
                        key={model.id}
                        type="button"
                        onClick={() => toggle(row.id, model.id)}
                        className={[
                          'rounded-lg border px-3 py-1.5 text-callout transition-colors',
                          sel
                            ? 'border-accent bg-accent/10 font-medium text-accent'
                            : 'border-surface-border bg-surface-overlay text-content hover:border-accent/50',
                        ].join(' ')}
                      >
                        {model.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ))}
        {groups.length === 0 ? (
          <p className="text-callout text-content-muted">No connected providers found. Add provider connections first.</p>
        ) : null}
      </div>
    </div>
  );
}
