import type { ComponentType } from 'react';

import {
  AgentIcon,
  BarsIcon,
  BellIcon,
  BookIcon,
  ChartIcon,
  ClockIcon,
  CodeIcon,
  CubeIcon,
  DashboardIcon,
  GaugeIcon,
  GearIcon,
  KeyIcon,
  ListIcon,
  LockIcon,
  LogIcon,
  PeopleIcon,
  PolicyIcon,
  PullRequestIcon,
  SearchIcon,
  ShieldIcon,
  SparkleIcon,
  StackIcon,
  StarIcon,
  TargetIcon,
  UserIcon,
} from '@/components/icons';
import { teamHref } from '@/lib/team-path';

export type Scope = 'me' | 'team' | 'org' | 'admin';

export type NavItem = {
  /** Match the pathname exactly rather than by prefix — for section roots. */
  exact?: boolean;
  href: string;
  icon: ComponentType<{ size?: number; className?: string }>;
  /**
   * Pages under this one that have their own tabs instead of a rail row. The
   * rail does not draw them; the command palette finds them.
   */
  children?: NavItem[];
  label: string;
};

/** The tabs of /me/settings (`SettingsNav`), and what the palette lists for them. */
export const SETTINGS_NAV_ITEMS: NavItem[] = [
  { href: '/me/settings/profile', icon: UserIcon, label: 'Profile' },
  { href: '/me/settings/privacy', icon: LockIcon, label: 'Privacy' },
  { href: '/me/settings/tokens', icon: KeyIcon, label: 'Tokens' },
  { href: '/me/settings/connections', icon: StackIcon, label: 'Connections' },
  { href: '/me/settings/audit', icon: LogIcon, label: 'Audit log' },
];

export type NavGroup = { items: NavItem[]; label: string };

/**
 * The rail's contents, per scope. This replaces the three stacked horizontal
 * bars the app used to carry (global nav → section sub-nav → page tabs): the
 * sixteen org sections no longer compete for one row, and grouping them makes
 * the shape of each scope legible at a glance.
 */
export function meNav(): NavGroup[] {
  return [
    {
      items: [
        { exact: true, href: '/me', icon: DashboardIcon, label: 'Overview' },
        { href: '/me/sessions', icon: ListIcon, label: 'Sessions' },
        { href: '/me/insights', icon: GaugeIcon, label: 'Insights' },
        { href: '/me/trends', icon: ChartIcon, label: 'Trends' },
        { href: '/me/report', icon: LogIcon, label: 'Report' },
        { href: '/me/prs', icon: PullRequestIcon, label: 'Pull requests' },
        { href: '/me/search', icon: SearchIcon, label: 'Search' },
      ],
      label: 'My agents',
    },
    {
      items: [
        { href: '/me/grants', icon: KeyIcon, label: 'Sharing and access' },
        { children: SETTINGS_NAV_ITEMS, href: '/me/settings', icon: GearIcon, label: 'Settings' },
      ],
      label: 'Account',
    },
  ];
}

export function teamNav(slug: string): NavGroup[] {
  const base = teamHref(slug);
  return [
    {
      items: [
        { exact: true, href: base, icon: DashboardIcon, label: 'Overview' },
        { href: `${base}/roster`, icon: PeopleIcon, label: 'Roster' },
        { href: `${base}/sessions`, icon: ListIcon, label: 'Sessions' },
        { href: `${base}/prs`, icon: PullRequestIcon, label: 'Pull requests' },
        { href: `${base}/report`, icon: LogIcon, label: 'Report' },
        { href: `${base}/trends`, icon: ChartIcon, label: 'Trends' },
      ],
      label: 'Team',
    },
    {
      items: [
        { href: `${base}/adoption`, icon: BarsIcon, label: 'Adoption' },
        { href: `${base}/agents`, icon: AgentIcon, label: 'Subagents' },
        { href: `${base}/tools`, icon: CodeIcon, label: 'Tools' },
        { href: `${base}/mcp`, icon: StackIcon, label: 'MCP' },
        { href: `${base}/skills`, icon: StarIcon, label: 'Skills' },
      ],
      label: 'Usage',
    },
  ];
}

const ORG_NAV: NavGroup[] = [
  {
    items: [
      { href: '/org/dashboard', icon: DashboardIcon, label: 'Dashboard' },
      { href: '/org/adoption', icon: BarsIcon, label: 'Adoption' },
      { href: '/org/delivery', icon: ClockIcon, label: 'Delivery' },
      { href: '/org/roi', icon: GaugeIcon, label: 'ROI' },
      { href: '/org/quality', icon: SparkleIcon, label: 'Quality' },
      { href: '/org/benchmarks', icon: TargetIcon, label: 'Benchmarks' },
      { href: '/org/report', icon: LogIcon, label: 'Report' },
      { href: '/org/trends', icon: ChartIcon, label: 'Trends' },
    ],
    label: 'Overview',
  },
  {
    items: [
      { href: '/org/agents', icon: AgentIcon, label: 'Agents' },
      { href: '/org/tools', icon: CodeIcon, label: 'Tools' },
      { href: '/org/mcp', icon: StackIcon, label: 'MCP' },
      { href: '/org/models', icon: CubeIcon, label: 'Models' },
      { href: '/org/skills', icon: StarIcon, label: 'Skills' },
      { href: '/org/teams', icon: PeopleIcon, label: 'Teams' },
    ],
    label: 'Agents',
  },
  {
    items: [
      { href: '/org/governance', icon: PolicyIcon, label: 'Governance' },
      { href: '/org/security', icon: ShieldIcon, label: 'Security' },
      { href: '/org/knowledge', icon: BookIcon, label: 'Knowledge' },
      { href: '/org/prompts', icon: SparkleIcon, label: 'Prompts' },
      { href: '/org/search', icon: SearchIcon, label: 'Search' },
      { href: '/org/sessions/compare', icon: ListIcon, label: 'Compare sessions' },
    ],
    label: 'Governance',
  },
];

/** Pages about individual sessions, which only an org admin can open. */
const ADMIN_ONLY = new Set(['/org/search', '/org/sessions/compare']);

export function orgNav(isAdmin: boolean): NavGroup[] {
  return isAdmin
    ? ORG_NAV
    : ORG_NAV.map((g) => ({ ...g, items: g.items.filter((i) => !ADMIN_ONLY.has(i.href)) }));
}

export const ADMIN_NAV: NavGroup[] = [
  {
    items: [
      { href: '/admin/jobs', icon: ClockIcon, label: 'Jobs' },
      { href: '/admin/alerts', icon: BellIcon, label: 'Alerts' },
      { href: '/admin/adapters', icon: StackIcon, label: 'Adapters' },
    ],
    label: 'Operations',
  },
  {
    items: [
      { href: '/admin/org-roles', icon: KeyIcon, label: 'Org roles' },
      { href: '/admin/team-roles', icon: PeopleIcon, label: 'Team roles' },
      { href: '/admin/access-grants', icon: KeyIcon, label: 'Access grants' },
      { href: '/admin/audit', icon: LogIcon, label: 'Audit log' },
    ],
    label: 'Access',
  },
  {
    items: [
      { href: '/admin/retention', icon: ClockIcon, label: 'Retention' },
      { href: '/admin/price-tables', icon: StackIcon, label: 'Price tables' },
      { href: '/admin/model-policy', icon: PolicyIcon, label: 'Model policy' },
    ],
    label: 'Data',
  },
];

/**
 * The rail's groups for the scope being viewed. A scope the viewer cannot open
 * falls back to the Me groups: a grant holder reading one `/org/sessions/<id>`
 * would otherwise get the whole Org nav, every item of which answers 404.
 */
export function navGroupsFor(
  scope: Scope | null,
  viewer: {
    activeTeam: string | null;
    canViewOrg: boolean;
    isAdmin: boolean;
  },
): NavGroup[] {
  if (scope === null) {
    return [];
  }
  if (scope === 'team' && viewer.activeTeam) {
    return teamNav(viewer.activeTeam);
  }
  if (scope === 'org' && viewer.canViewOrg) {
    return orgNav(viewer.isAdmin);
  }
  if (scope === 'admin' && viewer.isAdmin) {
    return ADMIN_NAV;
  }
  return meNav();
}

export function scopeOf(pathname: string): Scope | null {
  if (pathname.startsWith('/admin')) {
    return 'admin';
  }
  if (pathname.startsWith('/org')) {
    return 'org';
  }
  if (pathname.startsWith('/team/')) {
    return 'team';
  }
  if (pathname.startsWith('/me')) {
    return 'me';
  }
  return null;
}

export function isActive(pathname: string, item: NavItem): boolean {
  return item.exact ? pathname === item.href : pathname.startsWith(item.href);
}
