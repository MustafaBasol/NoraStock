/**
 * navActiveMatch.ts — EPIC-05-UX-CONV-001 (finding #4, sidebar active-state
 * bug). Pure so the matching rule is unit-testable without rendering
 * MainLayout.tsx (same rationale as stockNavigation.ts).
 *
 * Production observation: on any inventory child route (e.g. /inventory/scan,
 * /inventory/custody) BOTH that leaf AND "Stok Yönetimi" (/inventory) lit up
 * as active, because MainLayout.tsx tested each item independently with
 * `pathname === item.path || pathname.startsWith(item.path + '/')` — a prefix
 * match against /inventory is also true for every one of its sibling routes
 * in the same flat nav list.
 *
 * The fix is a single "best match wins" rule applied across ALL rendered nav
 * items at once: among every item whose path matches the current location,
 * only the one with the LONGEST path is active. A leaf's own exact path is
 * always at least as long as any ancestor prefix that also matches it, so
 * this naturally picks the most specific item without special-casing any one
 * route — the bug report's "audit the matching, don't hardcode one
 * screenshot" instruction.
 */

/** Mirrors the exact-vs-prefix rule MainLayout.tsx has always used per item. */
export function isNavPathMatch(pathname: string, itemPath: string, search = ''): boolean {
  // An item path may carry a query (e.g. '/messages?tab=voice&voiceTab=calls'): it matches only when the pathname matches AND every
  // query parameter it names is present with the same value. Items without a query ignore `search` (unchanged behaviour).
  const queryAt = itemPath.indexOf('?');
  if (queryAt >= 0) {
    if (pathname !== itemPath.slice(0, queryAt)) return false;
    const wanted = new URLSearchParams(itemPath.slice(queryAt + 1));
    const actual = new URLSearchParams(search);
    for (const [k, v] of wanted) if (actual.get(k) !== v) return false;
    return true;
  }
  if (itemPath === '/') return pathname === '/';
  return pathname === itemPath || pathname.startsWith(itemPath + '/');
}

/**
 * Returns the single most specific matching path among `itemPaths`, or null
 * if none match. Ties (two items sharing the exact same path string) resolve
 * to that path — MainLayout.tsx never renders two items with the same path
 * in one nav pass, so this cannot pick between two different real items.
 */
export type NavMatchEntry = string | { path: string; activeMatch?: string };

export function resolveActiveNavPath(pathname: string, items: NavMatchEntry[], search = ''): string | null {
  let best: string | null = null;
  let bestLen = -1;
  for (const entry of items) {
    const path = typeof entry === 'string' ? entry : entry.path;
    // An item may declare a narrower/different rule than its link (`activeMatch`); specificity is judged on the rule used.
    const rule = typeof entry === 'string' ? entry : (entry.activeMatch ?? entry.path);
    if (!isNavPathMatch(pathname, rule, search)) continue;
    if (best === null || rule.length > bestLen) {
      best = path;
      bestLen = rule.length;
    }
  }
  return best;
}
