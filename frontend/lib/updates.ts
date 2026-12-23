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
    id: '2026-12-24-restore-replace',
    date: '2026-12-24',
    title: 'Restore a backup over the main database',
    summary: 'Restore database can now replace a test instance’s main database instead of adding a new one.',
    items: [
      {
        kind: 'new',
        title: 'Replace the main database',
        detail:
          'In a branch tab, … → Restore a database backup → Replace the main database. The backup is loaded first; only when that succeeds ' +
          'is the instance stopped, the old database and its files deleted, the backup put in its place and the instance started again. ' +
          'You confirm by typing the instance name. The old data cannot be recovered. The restored data is neutralized as before.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-23-branch-workspace',
    date: '2026-12-23',
    title: 'One workspace per branch',
    summary:
      'A project workspace now has a tab for each branch. Conversations, the branch instance and deploying all live on the branch they belong to.',
    items: [
      {
        kind: 'new',
        title: 'Branch tabs',
        detail:
          'Open workspace on a project shows one tab per branch (for example main, Staging, Staging-V2). Each tab has its own conversations, ' +
          'and every request in a tab works on that branch, so there is no target to pick per prompt.',
        audience: 'everyone',
      },
      {
        kind: 'new',
        title: 'Deploy to production from any branch',
        detail:
          'Every branch that is not production has Deploy to production: it merges the branch into main and, where Cartenz serves the ' +
          'production instance, upgrades and restarts it. Previously only Staging could be shipped.',
        audience: 'admins',
      },
      {
        kind: 'improved',
        title: 'Ask-only production branch',
        detail:
          'The production branch keeps a conversation for questions. The agent can read it but cannot change files, commit, push or write records there.',
        audience: 'everyone',
      },
      {
        kind: 'new',
        title: 'Odoo Online: Production and Development',
        detail:
          'An Odoo Online project shows its Development database (where the agent works) and, once an admin adds the link, its Production database.',
        audience: 'everyone',
      },
      {
        kind: 'improved',
        title: 'Branch instance on the tab',
        detail:
          'Each tab shows its test instance with Open in Odoo and Deploy to production; start, stop, restore a database and the master password are in the … menu. ' +
          'Add branch on the tab bar starts a test instance and gives the branch its own tab. Deploying shows each step (merge, then update production) in a dialog.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-20-token-usage',
    date: '2026-12-20',
    title: 'Token usage',
    summary: 'A new Usage page shows how many AI tokens are being used, by provider, by project and by task.',
    items: [
      {
        kind: 'new',
        title: 'Usage page',
        detail:
          'Usage, in the sidebar, shows the tokens used this month and in total, a daily chart for the last 7, 30 or 90 days, ' +
          'and a breakdown by AI provider, by project and by task. Only counts, models and timings are shown, never the content of a conversation.',
        audience: 'everyone',
      },
      {
        kind: 'improved',
        title: 'Faster model selection',
        detail:
          'Cartenz now looks up the configured AI providers and combos once and reuses the result, so a task starts on its model sooner.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-20-choose-model',
    date: '2026-12-20',
    title: 'Choose the model for a task',
    summary:
      'You can now pick which AI model runs a task from the agent workspace, from the models an administrator has made available.',
    items: [
      {
        kind: 'new',
        title: 'Model choice in the workspace',
        detail:
          'When an administrator has made models available, a "Choose model" list appears with the message box, offering ' +
          'those models and combos. Leave it on Auto to use the default model, as before. The choice applies to the task you send.',
        audience: 'everyone',
      },
      {
        kind: 'new',
        title: 'Control which models users can pick',
        detail:
          'In AI providers, open a provider and use "Allow user to pick" on a connection, then optionally limit it to ' +
          'specific models. A combo can be offered the same way with "Allow pick". Nothing is offered until you allow it.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-19-combo-model-picker',
    date: '2026-12-19',
    title: 'Easier combo set-up',
    summary: 'Models for a combo are now chosen from a searchable list grouped by provider.',
    items: [
      {
        kind: 'improved',
        title: 'Model picker for combos',
        detail:
          'When creating or editing a combo, "Add models" opens a searchable list of every model, grouped by provider. ' +
          'Click a model to add or remove it.',
        audience: 'admins',
      },
      {
        kind: 'improved',
        title: 'Several models from one connection',
        detail:
          'A combo can now include more than one model from the same provider connection, and models from any number of connections.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-18-ai-providers',
    date: '2026-12-18',
    title: 'AI providers',
    summary:
      'Cartenz now connects directly to AI providers, managed from a new AI providers page, with combos to spread or back up the work.',
    items: [
      {
        kind: 'new',
        title: 'AI providers page',
        detail:
          'AI providers, in the sidebar under Administration, replaces the section in Settings. Connect Claude or OpenAI Codex ' +
          'with a subscription sign-in, or other providers with an API key, then test, reorder, disable or remove each connection.',
        audience: 'admins',
      },
      {
        kind: 'new',
        title: 'Combos',
        detail:
          'A combo groups several models into one entry in the provider order. It can use them in turn, at random, by least load, ' +
          'or as a backup chain that moves on only after a failure.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-18-workspace-and-portal',
    date: '2026-12-18',
    title: 'A clearer workspace',
    summary:
      'The workspace now says what is happening and what to do next, the sidebar can be collapsed, and the live browser view is smoother.',
    items: [
      {
        kind: 'new',
        title: 'Status guidance',
        detail:
          'A card at the top of the workspace shows where the task stands, its progress stages and the next action for you. ' +
          'A plan waiting for your approval is highlighted more clearly.',
        audience: 'everyone',
      },
      {
        kind: 'fixed',
        title: 'The page no longer jumps',
        detail:
          'New activity and messages scroll inside their own boxes, and opening a task no longer jumps the page down to Activity.',
        audience: 'everyone',
      },
      {
        kind: 'new',
        title: 'Collapsible sidebar',
        detail:
          'The panel button collapses the sidebar to a rail of icons, with the name shown on hover. Click the Cartenz logo to open it again.',
        audience: 'everyone',
      },
      {
        kind: 'improved',
        title: 'Live browser view',
        detail:
          'When the agent works in a browser, its screen now streams live and responds faster to clicks, typing and scrolling.',
        audience: 'everyone',
      },
      {
        kind: 'improved',
        title: 'Odoo 20.0 available',
        detail: 'Settings now offers Odoo 20.0 in the version catalogue, and hides versions that are already registered.',
        audience: 'admins',
      },
    ],
  },
  {
    id: '2026-12-18-odoo-online-reliability',
    date: '2026-12-18',
    title: 'More dependable Odoo Online runs',
    summary: 'Checks on Odoo Online are reported as findings, and brief connection problems no longer fail a task.',
    items: [
      {
        kind: 'improved',
        title: 'Checks end with a report',
        detail:
          'A run that only reviews or tests an Odoo Online instance now completes with its report. If a change was applied but ' +
          'could not be fully verified, the task completes and the findings are added to the reply as notes.',
        audience: 'everyone',
      },
      {
        kind: 'fixed',
        title: 'Brief Odoo Online errors are retried',
        detail:
          'When Odoo Online is briefly busy, read requests are retried automatically. Changes are never repeated, so no ' +
          'duplicate records are created.',
        audience: 'everyone',
      },
    ],
  },
  {
    id: '2026-12-10-odoo-online-login',
    date: '2026-12-10',
    title: 'Clearer Odoo Online login errors',
    summary: 'A refused Odoo Online login now says why and what to do, and an approved plan runs without a second confirmation.',
    items: [
      {
        kind: 'fixed',
        title: 'Login refusals explained',
        detail:
          'When Odoo Online refuses the stored login, the task now names the instance, login and database, the likely cause ' +
          '(an expired or revoked API key, or a replaced database) and where to set a new key.',
        audience: 'everyone',
      },
      {
        kind: 'fixed',
        title: 'Approval is final',
        detail:
          'Approving an Odoo Online plan is the go-ahead. The agent no longer stops part-way to ask for a second confirmation.',
        audience: 'everyone',
      },
    ],
  },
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
