'use client';

import { useEffect, useMemo } from 'react';
import { useRequireAuth } from '@/lib/auth';
import {
  UPDATES,
  UPDATES_SEEN_KEY,
  UPDATE_KIND_LABELS,
  visibleUpdates,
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
          <ol className="space-y-12">
            {entries.map((entry) => (
              <li key={entry.id} id={entry.id} className="scroll-mt-24">
                <article>
                  <p className="text-meta text-content-subtle">
                    <time dateTime={entry.date}>{DATE_FORMAT.format(new Date(`${entry.date}T00:00:00Z`))}</time>
                  </p>
                  <h2 className="mt-1 text-title text-content">{entry.title}</h2>
                  <p className="mt-2 text-callout text-content-muted">{entry.summary}</p>

                  <ul className="panel mt-5 divide-y divide-surface-border">
                    {entry.items.map((item) => (
                      <li key={item.title} className="px-5 py-4 sm:px-6">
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
                        <p className="mt-1.5 text-callout leading-relaxed text-content-muted">
                          {item.detail}
                        </p>
                      </li>
                    ))}
                  </ul>
                </article>
              </li>
            ))}
          </ol>
        )}
      </div>
    </AppShell>
  );
}
