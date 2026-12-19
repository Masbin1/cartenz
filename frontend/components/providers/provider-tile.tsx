import type { ProviderEntry } from '@/lib/providers-catalog';

/**
 * A provider's square mark: its brand colour with its initials. No vendor logo is
 * used, so there is nothing here that implies endorsement and nothing to license.
 */
export function ProviderTile({
  entry,
  size = 'default',
}: {
  entry: Pick<ProviderEntry, 'color' | 'textIcon'>;
  size?: 'default' | 'large' | 'sm';
}) {
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center font-semibold text-white ${
        size === 'large' ? 'h-14 w-14 rounded-2xl text-body' :
        size === 'sm' ? 'h-6 w-6 rounded-lg text-[10px]' :
        'h-10 w-10 rounded-xl text-callout'
      }`}
      style={{ backgroundColor: entry.color }}
    >
      {entry.textIcon}
    </span>
  );
}
