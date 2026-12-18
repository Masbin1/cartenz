'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Layers, Play, Plus, Trash2, Zap } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type { ModelComboRow, ModelProviderList, ModelProviderTestResult } from '@/lib/types';
import { COMBO_STRATEGY_LABELS } from '@/lib/types';
import {
  PROVIDERS_CATALOG,
  connectionSummary,
  rowsFor,
  type ProviderEntry,
  type ProviderGroup,
} from '@/lib/providers-catalog';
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
  const [newComboName, setNewComboName] = useState('');
  const [newComboStrategy, setNewComboStrategy] = useState<string>('failover');
  const [savingCombo, setSavingCombo] = useState(false);
  const [expandedComboId, setExpandedComboId] = useState<string | null>(null);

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
                  Group providers with a routing strategy. A combo sits in the chain like a single
                  provider: tasks try its members according to the selected strategy.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAddingCombo((v) => !v)}
                className="btn-secondary shrink-0"
              >
                <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                New combo
              </button>
            </div>

            {addingCombo ? (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newComboName.trim()) return;
                  setSavingCombo(true);
                  try {
                    await api.settings.createCombo({ name: newComboName.trim(), strategy: newComboStrategy });
                    setNewComboName('');
                    setNewComboStrategy('failover');
                    setAddingCombo(false);
                    await load();
                  } catch (caught) {
                    setComboError(caught instanceof ApiError ? caught.message : 'Could not create combo.');
                  } finally {
                    setSavingCombo(false);
                  }
                }}
                className="rounded-2xl border border-surface-border bg-surface-raised p-4 space-y-4"
              >
                <h3 className="text-callout font-semibold text-content">New combo</h3>
                {comboError ? <Alert tone="error">{comboError}</Alert> : null}
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="combo-name" className="field-label">Name</label>
                    <input
                      id="combo-name"
                      type="text"
                      value={newComboName}
                      onChange={(e) => setNewComboName(e.target.value)}
                      placeholder="e.g. Production rotation"
                      className="field-input mt-1"
                      required
                    />
                  </div>
                  <div>
                    <label htmlFor="combo-strategy" className="field-label">Strategy</label>
                    <select
                      id="combo-strategy"
                      value={newComboStrategy}
                      onChange={(e) => setNewComboStrategy(e.target.value)}
                      className="field-input mt-1"
                    >
                      {Object.entries(COMBO_STRATEGY_LABELS).map(([k, label]) => (
                        <option key={k} value={k}>{label}</option>
                      ))}
                    </select>
                    <p className="field-hint mt-1">
                      {newComboStrategy === 'failover' && 'Try providers in order; move to the next only on failure.'}
                      {newComboStrategy === 'round_robin' && 'Distribute requests evenly in turn.'}
                      {newComboStrategy === 'random' && 'Pick a provider at random each request.'}
                      {newComboStrategy === 'least_load' && 'Pick the provider with the fewest in-flight requests.'}
                    </p>
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setAddingCombo(false)} className="btn-secondary btn-sm">Cancel</button>
                  <button type="submit" disabled={savingCombo} className="btn-primary btn-sm">
                    {savingCombo ? <Spinner className="h-3.5 w-3.5" /> : null}
                    Create
                  </button>
                </div>
              </form>
            ) : null}

            {combos.length > 0 ? (
              <ul className="divide-y divide-surface-border rounded-2xl border border-surface-border bg-surface-raised">
                {combos.map((combo) => (
                  <li key={combo.id}>
                    <div className="flex items-center gap-3 p-4">
                      <button
                        type="button"
                        onClick={() => setExpandedComboId((id) => id === combo.id ? null : combo.id)}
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
                            {combo.memberRows.length} member{combo.memberRows.length !== 1 ? 's' : ''}
                            {' · '}Priority {combo.priority}
                          </p>
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={async () => {
                            await api.settings.updateCombo(combo.id, { enabled: !combo.enabled });
                            await load();
                          }}
                          title={combo.enabled ? 'Disable combo' : 'Enable combo'}
                        >
                          {combo.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm text-state-failure"
                          onClick={async () => {
                            if (!window.confirm(`Remove combo "${combo.name}"? Its providers become standalone.`)) return;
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
                      <div className="border-t border-surface-border px-4 py-3">
                        {combo.memberRows.length === 0 ? (
                          <p className="text-callout text-content-muted">
                            No members yet. Assign provider connections from their pages.
                          </p>
                        ) : (
                          <ul className="space-y-2">
                            {combo.memberRows.map((row) => (
                              <li key={row.id} className="flex items-center justify-between gap-3">
                                <span className="text-callout text-content">{row.label}</span>
                                <span className="text-meta text-content-subtle">{row.providerId}</span>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  onClick={async () => {
                                    await api.settings.assignComboMember(row.id, null);
                                    await load();
                                  }}
                                >
                                  Remove from combo
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-2xl border border-dashed border-surface-border px-4 py-8 text-center text-callout text-content-muted">
                No combos yet. Create one above to group providers.
              </p>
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
