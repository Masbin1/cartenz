/**
 * The portal's "What's new" log: one entry per shipped change a person using
 * Cartenz would notice, newest first, in plain English.
 *
 * Kept as typed data rather than a markdown file or a table: the page needs no
 * parser and no migration, a malformed entry fails the build instead of the
 * page, and the test in `updates.test.ts` holds the ordering and id rules.
 *
 * Adding an entry: put it at the TOP, give it a new unique `id` (date plus a
 * short slug), and write for the person using the portal, not for a developer
 * - what changed, where to find it, and what it means for them. Internal
 * refactors with no visible effect do not belong here.
 */

export type UpdateAudience = 'everyone' | 'admins';

export type UpdateKind = 'new' | 'improved' | 'fixed';

export interface UpdateItem {
  readonly kind: UpdateKind;
  readonly title: string;
  /** One to three sentences: what it does, where to find it, why it matters. */
  readonly detail: string;
  /** Who sees this item. Admin-only items are hidden from members. */
  readonly audience: UpdateAudience;
}

export interface UpdateEntry {
  /** Stable and unique; the "seen" marker compares against the newest id. */
  readonly id: string;
  /** ISO date, YYYY-MM-DD. */
  readonly date: string;
  readonly title: string;
  readonly summary: string;
  readonly items: readonly UpdateItem[];
}

export const UPDATES: readonly UpdateEntry[] = [
  {
    id: '2026-12-09-longer-prompts',
    date: '2026-12-09',
    title: 'Longer prompts',
    summary: 'A message to the agent can now be up to 100,000 characters, up from 32,000.',
    items: [
      {
        kind: 'improved',
        title: 'Up to 100,000 characters per message',
        detail:
          'Paste a whole specification or a long error log straight into the message box. For anything longer, ' +
          'attach it as a document (up to 10 MB) instead.',
        audience: 'everyone',
      },
    ],
  },
  {
    id: '2026-12-09-superuser',
    date: '2026-12-09',
    title: 'Superuser role',
    summary:
      'One administrator can now be named the operator of record, and server alerts go to that person only.',
    items: [
      {
        kind: 'new',
        title: 'Superuser',
        detail:
          'A superuser is an administrator who receives the server alert emails (an instance down, memory, disk, backups). ' +
          'Only a superuser can make another administrator a superuser, or remove one. ' +
          'Set it from Users, Edit, Superuser.',
        audience: 'admins',
      },
      {
        kind: 'improved',
        title: 'Alert emails reach the right person',
        detail:
          'Server alerts no longer go to every administrator. If no superuser is set, they still go to all ' +
          'administrators, so an alert is never lost. The last superuser cannot be removed.',
        audience: 'admins',
      },
      {
        kind: 'new',
        title: "What's new",
        detail: 'This page. Every change to Cartenz that you would notice is listed here, newest first.',
        audience: 'everyone',
      },
    ],
  },
  {
    id: '2026-12-08-agent-efficiency',
    date: '2026-12-08',
    title: 'A faster, more economical agent',
    summary:
      'Questions are answered directly, investigations no longer fail, and a long run always ends with an answer you can continue from.',
    items: [
      {
        kind: 'improved',
        title: 'Questions on Odoo Online are answered directly',
        detail:
          'A question about an Odoo Online instance used to produce a plan to approve first. It is now answered ' +
          'straight away. Anything that would change the instance still stops and asks for your approval.',
        audience: 'everyone',
      },
      {
        kind: 'fixed',
        title: 'Investigations are no longer reported as failed',
        detail:
          'A request such as "why is August\'s carry forward 0?" changes nothing on the instance by design. ' +
          'The agent now marks such a plan as read-only, and the task completes with its answer.',
        audience: 'everyone',
      },
      {
        kind: 'improved',
        title: 'A long run always ends with an answer',
        detail:
          'When the agent reaches its step limit, its last step writes up what it found, what it could not check yet, ' +
          'and what to check next. Reply "continue" in the same conversation and it picks up from there.',
        audience: 'everyone',
      },
      {
        kind: 'improved',
        title: 'Lower model usage',
        detail:
          'Work that was paid for and then discarded has been removed, and the tokens each task uses are now recorded in full.',
        audience: 'admins',
      },
      {
        kind: 'fixed',
        title: 'Local-only projects stay local',
        detail:
          'A project restricted to on-host models now keeps planning, conversation and request classification on those models too.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-08-private-cloud',
    date: '2026-12-08',
    title: 'On-premise (private cloud) hosting',
    summary:
      'Instances Cartenz runs on LinkedERP\'s server now have their own limits, nightly backups, monitoring and logs.',
    items: [
      {
        kind: 'new',
        title: 'On-premise (private cloud)',
        detail:
          'Creating a project with AI now offers "On-premise (private cloud)": a dedicated Odoo instance on LinkedERP\'s ' +
          'server with its own memory and CPU limits, so one busy client cannot slow the others down.',
        audience: 'everyone',
      },
      {
        kind: 'new',
        title: 'Estate',
        detail:
          'Estate, in the sidebar, shows every instance on the server against its memory limit, CPU, disk, the last nightly ' +
          'backup and any open alert. It refreshes itself every minute.',
        audience: 'admins',
      },
      {
        kind: 'new',
        title: 'Instance log',
        detail:
          'A project\'s page, under Instance operations, can show the last 200, 500 or 2,000 lines of its Odoo log - useful ' +
          'after a deploy or when something misbehaves.',
        audience: 'everyone',
      },
      {
        kind: 'new',
        title: 'Deploy on push',
        detail:
          'A GitHub webhook can deploy an instance when its staging or development branch is pushed. Pushes to main or ' +
          'production never deploy this way; those still go through approval. Set it up under Instance operations.',
        audience: 'admins',
      },
      {
        kind: 'new',
        title: 'Nightly backups',
        detail:
          'Every project is backed up at 01:30, keeping 7 daily, 4 weekly and 3 monthly copies. A failed or missed backup ' +
          'raises an alert.',
        audience: 'admins',
      },
      {
        kind: 'new',
        title: 'Monitoring and alerts',
        detail:
          'The server is checked every minute for an instance that stopped, memory near its limit, a process killed for ' +
          'memory, low disk and backups. New problems are emailed.',
        audience: 'admins',
      },
      {
        kind: 'improved',
        title: 'Room is checked before an instance is created',
        detail:
          'A new on-premise instance is refused up front when the server has no memory left for it, instead of being ' +
          'created and slowing everything down.',
        audience: 'admins',
      },
    ],
  },
];

/** The entries a person sees: admin-only items removed for members, empty entries dropped. */
export function visibleUpdates(
  entries: readonly UpdateEntry[],
  isAdmin: boolean,
): UpdateEntry[] {
  return entries
    .map((entry) => ({
      ...entry,
      items: entry.items.filter((item) => isAdmin || item.audience === 'everyone'),
    }))
    .filter((entry) => entry.items.length > 0);
}

/** True when there is an entry newer than the one last seen. */
export function hasUnseenUpdate(entries: readonly UpdateEntry[], lastSeenId: string | null): boolean {
  if (entries.length === 0) return false;
  return entries[0].id !== lastSeenId;
}

export const UPDATES_SEEN_KEY = 'cartenz.updates.lastSeen';

export const UPDATE_KIND_LABELS: Record<UpdateKind, string> = {
  new: 'New',
  improved: 'Improved',
  fixed: 'Fixed',
};
