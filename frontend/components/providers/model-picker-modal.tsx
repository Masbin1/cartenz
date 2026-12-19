'use client';

import { useEffect, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { ModelProviderRow } from '@/lib/types';
import { PROVIDERS_CATALOG, providerKeyOf, findProvider } from '@/lib/providers-catalog';
import { staticModelsFor } from '@/lib/provider-models';
import { ProviderTile } from '@/components/providers/provider-tile';

/**
 * One selectable item in the picker: a specific model on a specific connection.
 * Selecting it means "use this connection (row) for this model".
 */
export interface ModelPickerItem {
  /** The connection (model_settings row) that serves this model. */
  rowId: string;
  rowLabel: string;
  /** Provider key for grouping (claude-code, openai, deepseek, …). */
  providerKey: string;
  providerName: string;
  /** The model id to use. */
  modelId: string;
  modelName: string;
}

interface Props {
  /** All active (enabled, not in a combo yet) connections. */
  rows: readonly ModelProviderRow[];
  /** Already selected items (rowId + modelId pairs). */
  selected: ModelPickerItem[];
  onToggle: (item: ModelPickerItem) => void;
  onClose: () => void;
  /** Optional: models from server for OAuth providers (claude, codex). */
  serverModels?: Record<string, { id: string; name: string }[]>;
}

/**
 * 9router-style model picker modal.
 *
 * Shows all models from all connected providers, grouped by provider, with
 * search. Click to select, click again to deselect.
 */
export function ModelPickerModal({ rows, selected, onToggle, onClose, serverModels = {} }: Props) {
  const [query, setQuery] = useState('');

  // Lock body scroll while modal is open
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  /** Build a flat list of all available items. */
  const allItems = useMemo<ModelPickerItem[]>(() => {
    const items: ModelPickerItem[] = [];

    for (const row of rows) {
      const key = providerKeyOf(row);
      const entry = findProvider(key);
      const providerName = entry?.name ?? row.label;

      // Get model list: server list for OAuth, static list for API key providers
      let models: { id: string; name: string }[] = [];
      if (serverModels[row.id]) {
        models = serverModels[row.id];
      } else {
        const catalogue = staticModelsFor(key);
        if (catalogue) {
          models = catalogue.models;
        } else if (row.model) {
          // Custom endpoint with a configured model
          models = [{ id: row.model, name: row.model }];
        }
      }

      for (const model of models) {
        items.push({
          rowId: row.id,
          rowLabel: row.label,
          providerKey: key,
          providerName,
          modelId: model.id,
          modelName: model.name,
        });
      }
    }

    return items;
  }, [rows, serverModels]);

  /** Filter by query (case-insensitive, matches model name, provider name, or row label). */
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(
      (item) =>
        item.modelName.toLowerCase().includes(q) ||
        item.modelId.toLowerCase().includes(q) ||
        item.providerName.toLowerCase().includes(q) ||
        item.rowLabel.toLowerCase().includes(q),
    );
  }, [allItems, query]);

  /** Group filtered items by providerKey. */
  const groups = useMemo(() => {
    const map = new Map<string, { providerKey: string; providerName: string; items: ModelPickerItem[] }>();
    for (const item of filtered) {
      if (!map.has(item.providerKey)) {
        map.set(item.providerKey, {
          providerKey: item.providerKey,
          providerName: item.providerName,
          items: [],
        });
      }
      map.get(item.providerKey)!.items.push(item);
    }
    // Sort groups: preserve PROVIDERS_CATALOG order
    const catalogKeys = PROVIDERS_CATALOG.map((e) => e.key);
    return [...map.values()].sort(
      (a, b) =>
        (catalogKeys.indexOf(a.providerKey) ?? 99) - (catalogKeys.indexOf(b.providerKey) ?? 99),
    );
  }, [filtered]);

  const isSelected = (item: ModelPickerItem) =>
    selected.some((s) => s.rowId === item.rowId && s.modelId === item.modelId);

  const selectedCount = selected.length;

  return (
    /* Backdrop */
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="flex w-full max-w-lg flex-col rounded-2xl border border-surface-border bg-surface-raised shadow-2xl"
        style={{ maxHeight: 'min(80vh, 640px)' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-surface-border px-5 py-4">
          <h2 className="text-headline font-semibold text-content">Add Model to Combo</h2>
          <button
            type="button"
            onClick={onClose}
            className="icon-btn h-8 w-8 text-content-muted"
            aria-label="Close"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Info */}
        <div className="border-b border-surface-border bg-accent/5 px-5 py-2.5">
          <p className="text-meta text-content-muted">
            Click to add, click again to remove. Models are grouped by provider.
          </p>
        </div>

        {/* Search */}
        <div className="border-b border-surface-border px-4 py-3">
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
            <span>{filtered.length} model{filtered.length !== 1 ? 's' : ''}</span>
            {selectedCount > 0 ? (
              <span className="font-medium text-accent">{selectedCount} selected</span>
            ) : null}
          </div>
        </div>

        {/* Model list */}
        <div className="flex-1 overflow-y-auto">
          {groups.length === 0 ? (
            <p className="px-5 py-10 text-center text-callout text-content-muted">
              {allItems.length === 0
                ? 'No models available. Add provider connections first.'
                : 'No models match your search.'}
            </p>
          ) : (
            <div className="divide-y divide-surface-border">
              {groups.map((group) => {
                const entry = findProvider(group.providerKey);
                return (
                  <div key={group.providerKey}>
                    {/* Group header */}
                    <div className="flex items-center gap-2.5 px-5 py-3 sticky top-0 bg-surface-raised border-b border-surface-border/50">
                      {entry ? (
                        <ProviderTile entry={entry} size="sm" />
                      ) : null}
                      <span className="text-callout font-semibold text-content">
                        {group.providerName}
                      </span>
                      <span className="text-meta text-content-subtle">
                        ({group.items.length})
                      </span>
                    </div>
                    {/* Model chips */}
                    <div className="flex flex-wrap gap-2 px-5 py-3">
                      {group.items.map((item) => {
                        const sel = isSelected(item);
                        return (
                          <button
                            key={`${item.rowId}-${item.modelId}`}
                            type="button"
                            onClick={() => onToggle(item)}
                            className={[
                              'rounded-lg border px-3 py-1.5 text-callout transition-colors',
                              sel
                                ? 'border-accent bg-accent/10 font-medium text-accent'
                                : 'border-surface-border bg-surface-overlay text-content hover:border-accent/50 hover:text-content',
                            ].join(' ')}
                          >
                            {item.modelName}
                            {item.rowLabel !== group.providerName ? (
                              <span className="ml-1 text-meta text-content-subtle">
                                ({item.rowLabel})
                              </span>
                            ) : null}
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
        <div className="flex items-center justify-between gap-3 border-t border-surface-border px-5 py-3">
          <span className="text-callout text-content-muted">
            {selectedCount === 0 ? 'No models selected' : `${selectedCount} model${selectedCount !== 1 ? 's' : ''} selected`}
          </span>
          <button type="button" onClick={onClose} className="btn-primary btn-sm">
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
