'use client';

import { useEffect, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { ModelProviderRow } from '@/lib/types';
import { PROVIDERS_CATALOG, providerKeyOf, findProvider } from '@/lib/providers-catalog';
import { PROVIDER_MODELS } from '@/lib/provider-models';
import { ProviderTile } from '@/components/providers/provider-tile';

/**
 * One selectable item in the picker.
 *
 * A combo member is a (providerKey, modelId) pair. The rowId is the first
 * enabled connection for that provider — it is what gets assigned to the combo,
 * and the combo provider calls that connection with the chosen model.
 */
export interface ModelPickerItem {
  /** The connection (model_settings row) used to call this model. */
  rowId: string;
  /** Provider key for grouping and display. */
  providerKey: string;
  providerName: string;
  /** The model id. */
  modelId: string;
  modelName: string;
}

interface Props {
  /** All enabled connections — used to resolve which rowId to assign per provider. */
  rows: readonly ModelProviderRow[];
  selected: ModelPickerItem[];
  onToggle: (item: ModelPickerItem) => void;
  onClose: () => void;
}

/**
 * 9router-style model picker modal.
 *
 * Shows all models from PROVIDER_MODELS grouped by provider. Each model chip
 * represents a (provider, model) choice — independent of how many accounts are
 * connected for that provider.
 */
export function ModelPickerModal({ rows, selected, onToggle, onClose }: Props) {
  const [query, setQuery] = useState('');

  // Lock body scroll while modal is open
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  /**
   * Map providerKey → first enabled rowId for that provider.
   * When a model is selected the combo gets this rowId assigned.
   */
  const rowByProvider = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of rows) {
      if (!row.enabled) continue;
      const key = providerKeyOf(row);
      if (!map.has(key)) map.set(key, row.id);
    }
    return map;
  }, [rows]);

  /**
   * Build all groups from PROVIDER_MODELS. Only include providers that have at
   * least one connected row, so the picker never shows models you cannot use.
   */
  const allGroups = useMemo(() => {
    // Follow PROVIDERS_CATALOG order
    return PROVIDERS_CATALOG
      .map((entry) => {
        const catalogue = PROVIDER_MODELS[entry.key];
        const rowId = rowByProvider.get(entry.key);
        if (!catalogue || !rowId) return null;
        return {
          providerKey: entry.key,
          providerName: entry.name,
          rowId,
          models: catalogue.models,
        };
      })
      .filter(Boolean) as {
        providerKey: string;
        providerName: string;
        rowId: string;
        models: { id: string; name: string }[];
      }[];
  }, [rowByProvider]);

  /** Flat list for counting */
  const totalModels = allGroups.reduce((n, g) => n + g.models.length, 0);

  /** Filter by query */
  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allGroups;
    return allGroups
      .map((g) => ({
        ...g,
        models: g.models.filter(
          (m) =>
            m.name.toLowerCase().includes(q) ||
            m.id.toLowerCase().includes(q) ||
            g.providerName.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.models.length > 0);
  }, [allGroups, query]);

  const filteredTotal = filteredGroups.reduce((n, g) => n + g.models.length, 0);

  const isSelected = (providerKey: string, modelId: string) =>
    selected.some((s) => s.providerKey === providerKey && s.modelId === modelId);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="flex w-full max-w-lg flex-col rounded-2xl border border-surface-border bg-surface-raised shadow-2xl"
        style={{ maxHeight: 'min(80vh, 640px)' }}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-surface-border px-5 py-4">
          <h2 className="text-headline font-semibold text-content">Add Model to Combo</h2>
          <button type="button" onClick={onClose} className="icon-btn h-8 w-8 text-content-muted" aria-label="Close">
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Info */}
        <div className="shrink-0 border-b border-surface-border bg-accent/5 px-5 py-2.5">
          <p className="text-meta text-content-muted">
            Click to add, click again to remove. Models are grouped by provider.
          </p>
        </div>

        {/* Search */}
        <div className="shrink-0 border-b border-surface-border px-4 py-3">
          <div className="flex items-center gap-2 rounded-xl border border-surface-border bg-surface-overlay px-3 py-2">
            <Search className="h-4 w-4 shrink-0 text-content-muted" aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models…"
              className="min-w-0 flex-1 bg-transparent text-callout text-content placeholder:text-content-subtle focus:outline-none"
              autoFocus
            />
          </div>
          <div className="mt-2 flex items-center justify-between text-meta text-content-subtle">
            <span>
              {query ? `${filteredTotal} of ${totalModels}` : totalModels} model{totalModels !== 1 ? 's' : ''}
            </span>
            {selected.length > 0 ? (
              <span className="font-medium text-accent">
                {selected.length} selected
              </span>
            ) : null}
          </div>
        </div>

        {/* Model list — scrollable */}
        <div className="flex-1 overflow-y-auto">
          {filteredGroups.length === 0 ? (
            <p className="px-5 py-10 text-center text-callout text-content-muted">
              {totalModels === 0
                ? 'No connected providers found. Add provider connections first.'
                : 'No models match your search.'}
            </p>
          ) : (
            <div>
              {filteredGroups.map((group) => {
                const entry = findProvider(group.providerKey);
                return (
                  <div key={group.providerKey}>
                    {/* Group header */}
                    <div className="flex items-center gap-2.5 border-b border-surface-border/50 bg-surface-raised px-5 py-2.5 sticky top-0 z-10">
                      {entry ? <ProviderTile entry={entry} size="sm" /> : null}
                      <span className="text-callout font-semibold text-content">{group.providerName}</span>
                      <span className="text-meta text-content-subtle">({group.models.length})</span>
                    </div>
                    {/* Model chips */}
                    <div className="flex flex-wrap gap-2 px-5 py-3">
                      {group.models.map((model) => {
                        const sel = isSelected(group.providerKey, model.id);
                        return (
                          <button
                            key={model.id}
                            type="button"
                            onClick={() =>
                              onToggle({
                                rowId: group.rowId,
                                providerKey: group.providerKey,
                                providerName: group.providerName,
                                modelId: model.id,
                                modelName: model.name,
                              })
                            }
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
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-surface-border px-5 py-3">
          <span className="text-callout text-content-muted">
            {selected.length === 0
              ? 'No models selected'
              : `${selected.length} model${selected.length !== 1 ? 's' : ''} selected`}
          </span>
          <button type="button" onClick={onClose} className="btn-primary btn-sm">
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
