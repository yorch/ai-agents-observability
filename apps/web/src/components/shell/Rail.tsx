'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';

import { ThemeToggle } from '@/components/ThemeToggle';
import { cx } from '@/components/ui/cx';
import { Select } from '@/components/ui/Field';
import { switchTeamHref, teamHref, teamSlugFromPathname } from '@/lib/team-path';
import { useFocusTrap } from '@/lib/use-focus-trap';
import { CommandPalette } from './CommandPalette';
import { isActive, navGroupsFor, type Scope, scopeOf } from './nav-model';
import { homeTeam, type RailTeam } from './rail-teams';
import { SignOutButton } from './SignOutButton';

type RailProps = {
  canViewOrg: boolean;
  isAdmin: boolean;
  showGrants: boolean;
  teams: RailTeam[];
  userLabel: string;
};

/** Browser-local: which team the TEAM segment reopens. */
const LAST_TEAM_KEY = 'last-team';

function readLastTeam(): string | null {
  try {
    return localStorage.getItem(LAST_TEAM_KEY);
  } catch {
    // Storage can be blocked; the home team is a fine default.
    return null;
  }
}

function storeLastTeam(slug: string) {
  try {
    localStorage.setItem(LAST_TEAM_KEY, slug);
  } catch {
    // Same: only the convenience is lost.
  }
}

const SCOPE_LABEL: Record<Scope, string> = {
  admin: 'Admin',
  me: 'Me',
  org: 'Org',
  team: 'Team',
};

function initials(name: string): string {
  const parts = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  const letters =
    parts.length > 1 ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}` : name.slice(0, 2);
  return letters.toUpperCase();
}

export function Rail({ canViewOrg, isAdmin, showGrants, teams, userLabel }: RailProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const drawerId = useId();
  const drawerRef = useRef<HTMLElement>(null);

  // A navigation is the end of a drawer's usefulness.
  useEffect(() => setOpen(false), [pathname]);

  // While the mobile drawer is open, keep keyboard focus inside it; the trap
  // also owns Escape-to-close (focus returns to the Menu button on teardown).
  // Crossing up to the desktop breakpoint drops the drawer state so the trap
  // cannot linger on the always-visible rail.
  useFocusTrap(drawerRef, open, () => setOpen(false));
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => {
      if (mq.matches) {
        setOpen(false);
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const scope = scopeOf(pathname);
  // A team URL the viewer cannot open is a 404 page: it must not bring its nav
  // with it. (An admin may open any team, including one past the picker's cap.)
  const slug = scope === 'team' ? teamSlugFromPathname(pathname) : null;
  const canOpenSlug = slug !== null && (isAdmin || teams.some((t) => t.githubSlug === slug));
  // Outside team scope the TEAM segment reopens the team last looked at. Read after
  // mount: the server does not know it, and a different first render would not hydrate.
  const [lastTeam, setLastTeam] = useState<string | null>(null);
  useEffect(() => {
    if (canOpenSlug && slug) {
      storeLastTeam(slug);
      setLastTeam(slug);
    } else {
      setLastTeam(readLastTeam());
    }
  }, [canOpenSlug, slug]);
  const activeTeam = canOpenSlug ? slug : homeTeam(teams, lastTeam);
  const activeTeamName = teams.find((t) => t.githubSlug === activeTeam)?.name ?? activeTeam;

  const groups = navGroupsFor(scope, { activeTeam, canViewOrg, isAdmin, showGrants });

  // Bring the current page's link into view when the list is taller than the window.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
  }, [pathname]);

  const scopes: { href: string; scope: Scope }[] = [
    { href: '/me', scope: 'me' },
    ...(activeTeam ? [{ href: teamHref(activeTeam), scope: 'team' as Scope }] : []),
    ...(canViewOrg ? [{ href: '/org/dashboard', scope: 'org' as Scope }] : []),
    ...(isAdmin ? [{ href: '/admin', scope: 'admin' as Scope }] : []),
  ];

  return (
    <>
      {/* Mobile bar — the rail collapses to a single control below `lg`. Sticky,
          so the Menu button is reachable from anywhere down a long page. Its
          height (h-14) is what the open drawer is offset by. */}
      <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b border-border bg-bg px-4 lg:hidden print:hidden">
        <Link href="/me" className="font-display text-sm font-semibold tracking-tight text-text">
          Observability
        </Link>
        <div className="flex items-center gap-4">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={drawerId}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex h-8 items-center rounded-md border border-border px-2.5 font-mono text-[10px] uppercase tracking-widest text-text-2 transition-colors hover:text-text"
          >
            {open ? 'Close' : 'Menu'}
          </button>
        </div>
      </header>

      <nav
        id={drawerId}
        ref={drawerRef}
        aria-label="Primary"
        className={cx(
          open ? 'flex' : 'hidden',
          'shrink-0 flex-col gap-6 border-border bg-surface px-3 py-4 lg:flex lg:w-56 lg:border-r print:hidden',
          'rail-md:gap-4 rail-sm:gap-3 rail-sm:pt-3',
          // Below lg the open drawer overlays the page under the sticky bar
          // rather than pushing the content down.
          'max-lg:fixed max-lg:inset-x-0 max-lg:top-14 max-lg:bottom-0 max-lg:z-40 max-lg:overflow-y-auto',
          // On desktop the rail holds still while the page scrolls, so the
          // account row stays pinned to the viewport, not the page bottom. Only
          // the link list scrolls; the switcher and account row never leave.
          'lg:sticky lg:top-0 lg:h-screen lg:self-start lg:pb-0',
        )}
      >
        <Link
          href="/me"
          className="hidden items-center gap-2 px-2 font-display text-sm font-semibold tracking-tight text-text lg:flex"
        >
          Observability
        </Link>

        <CommandPalette
          canViewOrg={canViewOrg}
          isAdmin={isAdmin}
          showGrants={showGrants}
          teamName={activeTeamName}
          teamSlug={activeTeam}
        />

        {scopes.length > 1 && (
          <div className="flex rounded-lg border border-border bg-surface-2 p-0.5">
            {scopes.map((s) => (
              <Link
                key={s.scope}
                href={s.href}
                aria-current={scope === s.scope ? 'page' : undefined}
                className={cx(
                  'flex-1 rounded-md py-1.5 text-center font-mono text-[10px] uppercase tracking-widest transition-colors',
                  // The hairline carries selection in light theme, where the
                  // surface step against surface-2 is nearly invisible.
                  scope === s.scope
                    ? 'bg-surface text-text shadow-[inset_0_0_0_1px_var(--c-border-strong)]'
                    : 'text-text-3 hover:text-text',
                )}
              >
                {SCOPE_LABEL[s.scope]}
              </Link>
            ))}
          </div>
        )}

        {scope === 'team' && teams.length > 1 && <TeamPicker current={activeTeam} teams={teams} />}

        {/* The org section has 20 links. Rows tighten on shorter windows (the
            `rail-*` variants in globals.css) so all of them fit at 1366x768;
            below that the list scrolls and `scroll-cue-y` says so. */}
        <div
          ref={listRef}
          className="scroll-cue-y flex flex-col gap-6 rail-md:gap-3 rail-sm:gap-2 lg:-mx-3 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:px-3 lg:py-0.5"
        >
          {groups.map((group) => (
            <div key={group.label} className="flex flex-col gap-0.5 rail-sm:gap-0">
              <p className="px-2 pb-1.5 rail-sm:pb-0.5 font-mono text-[9.5px] uppercase tracking-widest text-text-3">
                {group.label}
              </p>
              {group.items.map((item) => {
                const active = isActive(pathname, item);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? 'page' : undefined}
                    className={cx(
                      'relative flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors rail-md:py-1 rail-sm:py-0.5',
                      active
                        ? 'bg-accent-dim font-medium text-text before:absolute before:top-1.5 before:bottom-1.5 before:-left-3 before:w-0.5 before:rounded-r-sm before:bg-accent'
                        : 'text-text-2 hover:bg-surface-2 hover:text-text',
                    )}
                  >
                    <Icon size={14} className="shrink-0 opacity-80" />
                    {item.label}
                  </Link>
                );
              })}
            </div>
          ))}
        </div>

        {/* One account row, not one per breakpoint — a second copy would mean a
            second hydrated ThemeToggle and a second MutationObserver. Ordered
            first in the drawer, pinned last in the rail, outside the part
            that scrolls. */}
        <div className="flex items-center gap-1 px-2 max-lg:order-first max-lg:border-b max-lg:border-border max-lg:pb-3 lg:-mx-3 lg:border-t lg:border-border lg:px-5 lg:py-3 rail-sm:py-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-surface-2 font-mono text-[9px] text-text-2">
            {initials(userLabel)}
          </span>
          <span className="ml-1.5 min-w-0 flex-1 truncate text-xs text-text-2" title={userLabel}>
            {userLabel}
          </span>
          <ThemeToggle />
          <SignOutButton />
        </div>
      </nav>
    </>
  );
}

function TeamPicker({ current, teams }: { current: string | null; teams: RailTeam[] }) {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <div className="px-1">
      <Select
        size="sm"
        className="w-full"
        aria-label="Team"
        value={current ?? ''}
        onChange={(e) => {
          // Same section and period on the other team: comparing two teams is why
          // the picker gets used.
          router.push(switchTeamHref(e.target.value, pathname, window.location.search));
        }}
      >
        {teams.map((t) => (
          <option key={t.githubSlug} value={t.githubSlug}>
            {t.name}
          </option>
        ))}
      </Select>
    </div>
  );
}
