'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import {
  UPDATES,
  UPDATES_SEEN_KEY,
  UPDATE_KIND_LABELS,
  visibleUpdates,
  type UpdateEntry,
  type UpdateKind,
} from '@/lib/updates';
import { AppShell } from '@/components/ui/app-shell';
import { PageHeader } from '@/components/ui/page';
import { PageLoading } from '@/components/ui/spinner';

const KIND_STYLE: Record<UpdateKind, string> = {
  new: 'bg-accent/10 text-accent ring-accent/30',
  improved: 'bg-state-success/10 text-state-success ring-state-success/30',
  fixed: 'bg-state-waiting/10 text-state-waiting ring-state-waiting/30',
};

const DATE_FORMAT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/**
 * What's new in Cartenz: every change a person using the portal would notice,
 * newest first. Members do not see items that only concern administrators.
 * Opening the page marks the newest entry as seen, which clears the dot on
 * the sidebar link.
 *
 * Each entry folds to one line (date, title, summary, item count) so the page
 * stays short as the log grows; only the newest is open on arrival.
 */
export default function UpdatesPage() {
  const { loading, user } = useRequireAuth();
  const entries = useMemo(() => visibleUpdates(UPDATES, user?.isAdmin === true), [user]);

  useEffect(() => {
    if (!user || entries.length === 0) return;
    try {
      window.localStorage.setItem(UPDATES_SEEN_KEY, entries[0].id);
      window.dispatchEvent(new Event('cartenz:updates-seen'));
    } catch {
      // Private mode or storage disabled: the dot simply stays.
    }
  }, [user, entries]);

  if (loading || !user) return <PageLoading label="Loading updates" />;

  return (
    <AppShell>
      <div className="page max-w-[820px]">
        <PageHeader
          title="What's new"
          description="Changes to Cartenz, newest first."
        />

        {entries.length === 0 ? (
          <p className="text-callout text-content-muted">Nothing to show yet.</p>
        ) : (
          <ol className="space-y-3">
            {entries.map((entry, index) => (
              <li key={entry.id} id={entry.id} className="scroll-mt-24">
                <UpdateCard entry={entry} defaultOpen={index === 0} />
              </li>
            ))}
          </ol>
        )}
      </div>
    </AppShell>
  );
}

function UpdateCard({ entry, defaultOpen }: { entry: UpdateEntry; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const regionId = useId();
  const counts = (['new', 'improved', 'fixed'] as const)
    .map((kind) => ({ kind, n: entry.items.filter((item) => item.kind === kind).length }))
    .filter(({ n }) => n > 0);

  return (
    <article className="panel overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((value) => !value)}
        className="group flex w-full items-start gap-3 px-5 py-4 text-left transition-colors hover:bg-surface-overlay/50 sm:px-6"
      >
        <ChevronRight
          className={`mt-1 h-4 w-4 shrink-0 text-content-subtle transition-transform ${open ? 'rotate-90' : ''}`}
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="text-body font-medium text-content">{entry.title}</span>
            <time dateTime={entry.date} className="text-meta text-content-subtle">
              {DATE_FORMAT.format(new Date(`${entry.date}T00:00:00Z`))}
            </time>
          </span>
          <span className="mt-1 block text-callout text-content-muted">{entry.summary}</span>
          {!open ? (
            <span className="mt-2 flex flex-wrap gap-1.5">
              {counts.map(({ kind, n }) => (
                <span
                  key={kind}
                  className={`rounded-full px-2 py-0.5 text-caption font-medium ring-1 ring-inset ${KIND_STYLE[kind]}`}
                >
                  {n} {UPDATE_KIND_LABELS[kind].toLowerCase()}
                </span>
              ))}
            </span>
          ) : null}
        </span>
      </button>

      {open ? (
        <ul id={regionId} className="divide-y divide-surface-border border-t border-surface-border">
          {entry.items.map((item) => (
            <li key={item.title} className="px-5 py-4 sm:px-6 sm:pl-[3.25rem]">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-full px-2 py-0.5 text-caption font-medium ring-1 ring-inset ${KIND_STYLE[item.kind]}`}
                >
                  {UPDATE_KIND_LABELS[item.kind]}
                </span>
                <h3 className="text-body font-medium text-content">{item.title}</h3>
                {item.audience === 'admins' ? (
                  <span className="text-caption text-content-subtle">Administrators</span>
                ) : null}
              </div>
              <p className="mt-1.5 text-callout leading-relaxed text-content-muted">{item.detail}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}
