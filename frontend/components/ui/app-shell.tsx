'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import {
  Activity,
  ChevronsUpDown,
  BarChart2,
  Cpu,
  FolderGit2,
  LayoutGrid,
  LogOut,
  Menu,
  PanelLeftClose,
  Server,
  Sparkles,
  Settings,
  UserRound,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useAuth } from '@/lib/auth';
import { USER_REGION_LABELS } from '@/lib/types';
import { CartenzMark } from '@/components/ui/cartenz-mark';
import { ActionMenu } from '@/components/ui/action-menu';
import { ThemeSwitcher } from '@/components/ui/theme-switcher';
import { PushOptIn } from '@/components/ui/push-opt-in';
import { UPDATES, UPDATES_SEEN_KEY, hasUnseenUpdate, visibleUpdates } from '@/lib/updates';
import { SIDEBAR_STORAGE_KEY } from '@/lib/theme-script';

/**
 * The desktop sidebar can shrink to an icon rail. The state is a data
 * attribute on <html> (read before first paint by THEME_INIT_SCRIPT, so a
 * collapsed rail never flashes open) and every collapsed style is a
 * `lg:sidebar-collapsed:` variant: CSS does the layout, React only flips the
 * attribute. Phones keep the drawer, which is always full width.
 */
function useSidebarCollapsed() {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    setCollapsed(document.documentElement.dataset.sidebar === 'collapsed');
  }, []);
  const toggle = () => {
    const next = !(document.documentElement.dataset.sidebar === 'collapsed');
    if (next) document.documentElement.dataset.sidebar = 'collapsed';
    else delete document.documentElement.dataset.sidebar;
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? 'collapsed' : 'expanded');
    } catch {
      // Not remembered this time; the toggle still works.
    }
    setCollapsed(next);
  };
  return [collapsed, toggle] as const;
}

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

/**
 * Primary navigation holds only the places people go every day; the
 * administrative areas sit below a divider. Anything more specific (a
 * project's agent, its settings) is contextual navigation inside the page.
 */
const PRIMARY: NavItem[] = [
  { href: '/dashboard', label: 'Overview', icon: LayoutGrid },
  { href: '/projects', label: 'Projects', icon: FolderGit2 },
  { href: '/ai-office', label: 'AI Office', icon: Activity },
];

/** Below the administration group, for everyone: the changelog (What's new). */
const UPDATES_ITEM: NavItem = { href: '/updates', label: "What's new", icon: Sparkles };

const ADMINISTRATION: NavItem[] = [
  { href: '/users', label: 'Users', icon: Users },
  { href: '/providers', label: 'AI providers', icon: Cpu },
  { href: '/usage', label: 'Usage', icon: BarChart2 },
  { href: '/settings', label: 'Settings', icon: Settings },
];

/**
 * Administrator-only places (ADR-096 §13). The estate page lists every client
 * instance on the host, so a member is not shown the link; the API refuses
 * them regardless.
 */
const ADMIN_ONLY: NavItem[] = [{ href: '/estate', label: 'Estate', icon: Server }];

/**
 * The application frame: a quiet sidebar with identity, navigation and the
 * account, and the page beside it. On narrow screens the sidebar becomes a
 * drawer behind a menu button, so the content keeps the full width.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Close the drawer on navigation, and let Escape close it.
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  return (
    <div className="min-h-screen transition-[padding] duration-200 lg:pl-64 lg:sidebar-collapsed:pl-[4.5rem]">
      {/* Desktop sidebar: full, or an icon rail when collapsed. */}
      <aside className="fixed inset-y-0 left-0 z-20 hidden w-64 border-r border-surface-border bg-surface transition-[width] duration-200 lg:flex lg:sidebar-collapsed:w-[4.5rem]">
        <Sidebar pathname={pathname} collapsible />
      </aside>

      {/* Mobile top bar */}
      <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-surface-border bg-surface/90 px-4 backdrop-blur-md lg:hidden">
        <button
          type="button"
          className="icon-btn -ml-2"
          aria-label="Open navigation"
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen(true)}
        >
          <Menu className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>
        <Link href="/dashboard" className="flex items-center gap-2">
          <CartenzMark size={22} />
          <span className="text-body font-semibold tracking-tight">Cartenz</span>
        </Link>
      </header>

      {/* Mobile drawer */}
      {drawerOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <button
            type="button"
            aria-label="Close navigation"
            className="absolute inset-0 animate-fade-in bg-black/30 backdrop-blur-[2px]"
            onClick={() => setDrawerOpen(false)}
          />
          <aside className="relative flex h-full w-72 max-w-[85vw] animate-slide-in bg-surface shadow-float">
            <button
              type="button"
              className="icon-btn absolute right-3 top-3"
              aria-label="Close navigation"
              onClick={() => setDrawerOpen(false)}
            >
              <X className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
            </button>
            <Sidebar pathname={pathname} />
          </aside>
        </div>
      ) : null}

      <main className="min-w-0">
        <PushOptIn />
        {children}
      </main>
    </div>
  );
}

function Sidebar({ pathname, collapsible = false }: { pathname: string; collapsible?: boolean }) {
  const { user } = useAuth();
  const administration = user?.isAdmin ? [...ADMINISTRATION, ...ADMIN_ONLY] : ADMINISTRATION;
  const unseen = useUnseenUpdates(user?.isAdmin === true, Boolean(user));
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  return (
    <div className="flex h-full w-full flex-col px-3 py-5 lg:sidebar-collapsed:px-2.5">
      <div className="mb-8 flex items-center gap-2 lg:sidebar-collapsed:mb-6 lg:sidebar-collapsed:flex-col lg:sidebar-collapsed:gap-3">
        {/*
          Expanded: the logo goes to the dashboard and the panel button
          collapses. Collapsed: the button is gone and the logo itself is the
          way back open, so the rail keeps a single, obvious control.
        */}
        {collapsible && collapsed ? (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label="Expand sidebar"
            aria-expanded={false}
            title="Expand sidebar"
            className="group flex h-11 w-11 items-center justify-center rounded-xl transition-colors hover:bg-surface-overlay"
          >
            <span className="transition-transform group-hover:scale-110">
              <CartenzMark size={26} />
            </span>
          </button>
        ) : (
          <Link
            href="/dashboard"
            className="flex min-w-0 flex-1 items-center gap-2.5 px-3 lg:sidebar-collapsed:flex-none lg:sidebar-collapsed:px-0"
            title="Cartenz"
          >
            <CartenzMark size={26} />
            <span className="flex flex-col leading-none lg:sidebar-collapsed:hidden">
              <span className="text-headline tracking-tight text-content">Cartenz</span>
              <span className="mt-1 text-caption text-content-subtle">by LinkedERP</span>
            </span>
          </Link>
        )}
        {collapsible ? (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label="Collapse sidebar"
            aria-expanded={true}
            title="Collapse sidebar"
            className="icon-btn h-8 w-8 shrink-0 lg:sidebar-collapsed:hidden"
          >
            <PanelLeftClose className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <nav aria-label="Primary" className="flex flex-1 flex-col">
        <NavGroup items={PRIMARY} pathname={pathname} />
        <div className="mx-3 my-4 border-t border-surface-border lg:sidebar-collapsed:mx-2" />
        <NavGroup items={administration} pathname={pathname} />
        <div className="mx-3 my-4 border-t border-surface-border lg:sidebar-collapsed:mx-2" />
        <NavGroup items={[UPDATES_ITEM]} pathname={pathname} dotted={unseen ? UPDATES_ITEM.href : null} />
      </nav>

      <ThemeSwitcher className="mx-3 mb-3 lg:sidebar-collapsed:mx-0" />
      <AccountMenu pathname={pathname} />
    </div>
  );
}

/**
 * True while the newest update this person can see has not been opened on
 * this browser. Stored locally: a "seen" marker is not worth a database
 * column, and a second browser showing the dot once is harmless.
 */
function useUnseenUpdates(isAdmin: boolean, signedIn: boolean): boolean {
  const [unseen, setUnseen] = useState(false);
  useEffect(() => {
    if (!signedIn) return;
    const check = () => {
      let lastSeen: string | null = null;
      try {
        lastSeen = window.localStorage.getItem(UPDATES_SEEN_KEY);
      } catch {
        lastSeen = null;
      }
      setUnseen(hasUnseenUpdate(visibleUpdates(UPDATES, isAdmin), lastSeen));
    };
    check();
    window.addEventListener('cartenz:updates-seen', check);
    window.addEventListener('storage', check);
    return () => {
      window.removeEventListener('cartenz:updates-seen', check);
      window.removeEventListener('storage', check);
    };
  }, [isAdmin, signedIn]);
  return unseen;
}

function NavGroup({
  items,
  pathname,
  dotted = null,
}: {
  items: NavItem[];
  pathname: string;
  /** The href that carries an "unread" dot, if any. */
  dotted?: string | null;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map(({ href, label, icon: Icon }) => {
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <li key={href}>
            {/*
              Collapsed, the label is gone, so the icon carries the item alone:
              bigger, full-contrast, a filled accent tile when active, and the
              label as a tooltip on hover or keyboard focus.
            */}
            <Link
              href={href}
              aria-current={active ? 'page' : undefined}
              aria-label={label}
              className={`group relative flex items-center gap-3 rounded-control px-3 py-2 text-callout font-medium transition-colors lg:sidebar-collapsed:mx-auto lg:sidebar-collapsed:h-11 lg:sidebar-collapsed:w-11 lg:sidebar-collapsed:justify-center lg:sidebar-collapsed:rounded-xl lg:sidebar-collapsed:px-0 lg:sidebar-collapsed:py-0 ${
                active
                  ? 'bg-surface-raised text-content ring-1 ring-surface-border lg:sidebar-collapsed:bg-accent lg:sidebar-collapsed:text-white lg:sidebar-collapsed:shadow-sm lg:sidebar-collapsed:ring-0'
                  : 'text-content-muted hover:bg-surface-overlay/70 hover:text-content lg:sidebar-collapsed:text-content lg:sidebar-collapsed:hover:bg-surface-overlay'
              }`}
            >
              <Icon
                className={`h-[18px] w-[18px] shrink-0 transition-transform lg:sidebar-collapsed:h-[22px] lg:sidebar-collapsed:w-[22px] lg:sidebar-collapsed:group-hover:scale-110 ${
                  active
                    ? 'text-accent lg:sidebar-collapsed:text-white'
                    : 'text-content-subtle group-hover:text-content-muted lg:sidebar-collapsed:text-content-muted lg:sidebar-collapsed:group-hover:text-content'
                }`}
                strokeWidth={active ? 2 : 1.75}
                aria-hidden="true"
              />
              <span className="lg:sidebar-collapsed:sr-only">{label}</span>
              {dotted === href ? (
                <span
                  className="ml-auto h-2 w-2 rounded-full bg-accent lg:sidebar-collapsed:absolute lg:sidebar-collapsed:right-1.5 lg:sidebar-collapsed:top-1.5 lg:sidebar-collapsed:ml-0 lg:sidebar-collapsed:ring-2 lg:sidebar-collapsed:ring-surface"
                  aria-label="New updates"
                />
              ) : null}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-full top-1/2 z-30 ml-3 hidden -translate-y-1/2 whitespace-nowrap rounded-lg bg-content px-2.5 py-1.5 text-caption font-medium text-surface shadow-float lg:sidebar-collapsed:group-hover:block lg:sidebar-collapsed:group-focus-visible:block"
              >
                {label}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function AccountMenu({ pathname }: { pathname: string }) {
  const { user, signOut } = useAuth();
  if (!user) return null;

  const initials = user.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');

  return (
    <ActionMenu
      label="Account"
      side="top"
      align="start"
      block
      items={[
        { label: 'Account', href: '/account', icon: UserRound },
        { label: 'Sign out', icon: LogOut, onSelect: () => void signOut(), separated: true },
      ]}
      trigger={
        <span
          title={user.name}
          className={`flex w-full items-center gap-3 rounded-control px-3 py-2.5 transition-colors hover:bg-surface-overlay/70 lg:sidebar-collapsed:justify-center lg:sidebar-collapsed:px-0 ${
            pathname === '/account' ? 'bg-surface-raised ring-1 ring-surface-border' : ''
          }`}
        >
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-overlay text-meta font-semibold text-content-muted lg:sidebar-collapsed:h-9 lg:sidebar-collapsed:w-9 lg:sidebar-collapsed:bg-accent/15 lg:sidebar-collapsed:text-accent"
            aria-hidden="true"
          >
            {initials || '?'}
          </span>
          <span className="min-w-0 flex-1 lg:sidebar-collapsed:hidden">
            <span className="block truncate text-callout font-medium text-content">{user.name}</span>
            <span className="block truncate text-caption text-content-subtle">
              {USER_REGION_LABELS[user.region]} · {user.isAdmin ? 'Admin' : 'Member'}
            </span>
          </span>
          <ChevronsUpDown
            className="h-4 w-4 shrink-0 text-content-subtle lg:sidebar-collapsed:hidden"
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </span>
      }
    />
  );
}
