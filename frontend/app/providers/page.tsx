'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Play, Zap } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import type { ModelProviderList, ModelProviderTestResult } from '@/lib/types';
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

  const canEdit = user?.isAdmin ?? false;

  const load = useCallback(async () => {
    try {
      const [providerList, primary] = await Promise.all([
        api.settings.modelProviders(),
        api.settings.primaryProvider(),
      ]);
      setList(providerList);
      setPrimaryRowId(primary?.id ?? null);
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
