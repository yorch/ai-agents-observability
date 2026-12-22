import type { Metadata } from 'next';

import { decodeSegment, teamSlugFromParam } from './team-path';

// Browser titles. Every page.tsx exports `metadata` or `generateMetadata`
// (test/page-titles.test.ts); the root layout appends the product name.
//
// A dynamic title is built from the URL ALONE, never from the database. Metadata
// resolves separately from the page, so a title that looked a name up would need
// the page's access check repeated here, and forgetting it would put a team or
// session name the viewer may not see in the tab of a "not found" page. What the
// viewer typed into the address bar tells them nothing new.

const MAX_PART = 60;

type Params = Promise<Record<string, string | string[]>>;

/** One URL segment as title text: decoded, on one line, bounded. */
export function titlePart(raw: string): string {
  const text = (decodeSegment(raw) ?? raw).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return text.length > MAX_PART ? `${text.slice(0, MAX_PART - 1)}…` : text;
}

/** `titleFrom('Session', 'My agents')` gives "Session · My agents". */
export function titleFrom(...parts: string[]): Metadata {
  return { title: parts.filter(Boolean).join(' · ') };
}

/** "Sessions · acme/platform" for a page under `/team/[slug]`. */
export async function teamTitle(params: Params, ...parts: string[]): Promise<Metadata> {
  const { slug } = await params;
  return titleFrom(...parts, titlePart(teamSlugFromParam(String(slug))));
}

/** The start of a session id: enough to tell two tabs apart, and what the page itself shows. */
export async function sessionRef(params: Params): Promise<string> {
  const { id } = await params;
  return titlePart(String(id)).slice(0, 8);
}

/** A named dynamic segment as title text. */
export async function paramPart(params: Params, name: string): Promise<string> {
  const value = (await params)[name];
  return titlePart(Array.isArray(value) ? value.join('/') : String(value ?? ''));
}
