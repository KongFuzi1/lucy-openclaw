/**
 * Per-site URL "lock key" logic for the leash unblock flow.
 *
 * When Mika gets a temporary unblock, we capture the URL he lands on and lock to
 * it. If he navigates away, the lock key changes and Lucy reblocks at DNS. What
 * counts as "away" is per-site (config-driven, never a hardcoded domain list):
 *  - YouTube: the video is identified by the ?v= query param, so lock on that.
 *  - Manga/most sites: the chapter/page is in the path, so lock on the path.
 *  - "exact": any change at all (query/fragment included) breaks the lock.
 *
 * Two URLs are "the same target" iff their lock keys are equal.
 */

export type SiteMatchMode = "query" | "path" | "exact";

export interface SiteMatchRule {
  /** Case-insensitive substring matched against the URL host. "*" matches any. */
  host: string;
  mode: SiteMatchMode;
  /** Query param name to lock on, for mode "query" (e.g. "v" for YouTube). */
  param?: string;
}

/** Sensible defaults; overridable via config (`siteMatchRules`). */
export const DEFAULT_SITE_RULES: SiteMatchRule[] = [
  { host: "youtube.com", mode: "query", param: "v" },
  { host: "youtu.be", mode: "path" },
  { host: "*", mode: "path" },
];

/** Parse a URL that may arrive without a scheme (uiautomator gives "host/path…"). */
export function parseLooseUrl(raw: string): URL | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  try {
    return new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
}

function pickRule(host: string, rules: SiteMatchRule[]): SiteMatchRule {
  const h = host.toLowerCase();
  for (const r of rules) {
    if (r.host !== "*" && h.includes(r.host.toLowerCase())) return r;
  }
  return rules.find((r) => r.host === "*") ?? { host: "*", mode: "path" };
}

/**
 * Compute the lock key for a URL under the given rules. Returns null if the URL
 * can't be parsed (caller should treat null as "unknown" — keep last-known,
 * don't reblock on a transient empty read).
 */
export function urlLockKey(
  rawUrl: string,
  rules: SiteMatchRule[] = DEFAULT_SITE_RULES,
): string | null {
  const u = parseLooseUrl(rawUrl);
  if (!u) return null;
  const host = u.host.toLowerCase().replace(/^www\./, "");
  const rule = pickRule(host, rules);
  if (rule.mode === "exact") {
    return `${host}${u.pathname}${u.search}${u.hash}`;
  }
  if (rule.mode === "query" && rule.param) {
    const v = u.searchParams.get(rule.param);
    // No such param (e.g. youtube.com home, not a /watch): fall back to path so
    // the home feed and a video are still distinct targets.
    return v ? `${host}?${rule.param}=${v}` : `${host}${u.pathname}`;
  }
  // "path"
  return `${host}${u.pathname.replace(/\/$/, "")}`;
}

/** True if `current` is still the same locked target as `locked`. */
export function sameTarget(
  locked: string,
  current: string,
  rules?: SiteMatchRule[],
): boolean {
  const a = urlLockKey(locked, rules);
  const b = urlLockKey(current, rules);
  return a !== null && b !== null && a === b;
}
