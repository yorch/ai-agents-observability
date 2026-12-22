'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { SETTINGS_NAV_ITEMS } from '@/components/shell/nav-model';

export function SettingsNav() {
  const pathname = usePathname();

  return (
    // Pills on phones (the 192px sidebar left ~103px of content at 375px wide);
    // the stacked sidebar returns at md. They wrap rather than scroll: a
    // scrolling row hid the tab you were on.
    <nav
      aria-label="Settings"
      className="flex flex-wrap gap-0.5 md:w-48 md:shrink-0 md:flex-col md:flex-nowrap"
    >
      {SETTINGS_NAV_ITEMS.map(({ href, icon: Icon, label }) => {
        const isActive = pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={isActive ? 'page' : undefined}
            className={`flex shrink-0 items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors ${
              isActive
                ? 'bg-accent-dim text-accent font-medium'
                : 'text-text-2 hover:text-text hover:bg-surface-2'
            }`}
          >
            <Icon size={15} />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
