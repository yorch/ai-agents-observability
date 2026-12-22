// The ONE place a team slug becomes a URL and back. Client-safe (no `next/*`, no server imports).
//
// `teams.github_slug` is `org/team` for every team synced from GitHub, so a slug cannot be
// dropped into a path: `/team/acme/platform` does not match `/team/[slug]`. The slash is written
// as `~` rather than `%2F` because reverse proxies commonly reject or rewrite an encoded slash.
// `~` needs no escaping and GitHub allows it in neither an org nor a team slug.

const SLASH = '~';

function encodeSlug(slug: string): string {
  return slug.split('/').map(encodeURIComponent).join(SLASH);
}

/** Percent-decodes one path segment. Null when it is malformed. */
export function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function build(base: string, slug: string, segments: readonly string[]): string {
  return [base, encodeSlug(slug), ...segments.map(encodeURIComponent)].join('/');
}

/** `teamHref('acme/platform', 'member', 'ana')` gives `/team/acme~platform/member/ana`. */
export function teamHref(slug: string, ...segments: string[]): string {
  return build('/team', slug, segments);
}

/** The same for `/api/team/[slug]/*`. */
export function teamApiHref(slug: string, ...segments: string[]): string {
  return build('/api/team', slug, segments);
}

/**
 * The stored slug for a `[slug]` route param. Pages receive the param still encoded and route
 * handlers receive it decoded; both work, as does a hand-written `acme%2Fplatform`. A malformed
 * param comes back unchanged and matches no team.
 */
export function teamSlugFromParam(param: string): string {
  return (decodeSegment(param) ?? param).replaceAll(SLASH, '/');
}

/** `/team/acme~platform/roster` gives `acme/platform`. */
export function teamSlugFromPathname(pathname: string): string | null {
  const [, scope, param] = pathname.split('/');
  return scope === 'team' && param ? teamSlugFromParam(param) : null;
}

/** Search params that mean the same on every team. A repo filter or a page number does not. */
const SHARED_PARAMS = ['range', 'from', 'to', 'tz'] as const;

/**
 * The page to open when the viewer picks another team: the same section and period. A page about
 * one session or member of the old team maps to the list it came from, since the new team has no
 * such row.
 */
export function switchTeamHref(slug: string, pathname: string, search: string): string {
  const section = pathname.split('/')[3] ?? '';
  const target = section === 'member' ? 'roster' : section;
  const current = new URLSearchParams(search);
  const kept = new URLSearchParams();
  for (const key of SHARED_PARAMS) {
    const value = current.get(key);
    if (value) {
      kept.set(key, value);
    }
  }
  const query = kept.toString();
  return `${teamHref(slug, ...(target ? [target] : []))}${query ? `?${query}` : ''}`;
}
