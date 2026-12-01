/**
 * Quota rescue for AsyncStorage writes (SW v119, TV-test
 * re-check v117 Item 1 — the aged-profile history defect).
 *
 * Root cause, proven in a real browser: an aged profile's
 * localStorage fills to the browser quota (~5 MB) with
 * RE-FETCHABLE caches (channel uploads pages, search caches).
 * From then on, any write that GROWS a value throws
 * QuotaExceededError — while a same-size rewrite still succeeds.
 * That asymmetry is exactly what four re-check rounds observed:
 * history CREATES (which grow hs.localHistory.v1 by one entry)
 * silently died in the aged profile while UPDATES to existing
 * entries (same-size rewrites) landed, and fresh profiles —
 * nowhere near quota — created fine.
 *
 * The priority order this module encodes: the user's own data
 * (history, view-count pins) outranks every cache, because every
 * cache below can simply be fetched again. When a protected
 * write fails, the disposable caches are pruned and the write is
 * retried once. Pruning is silent and safe: readers of those
 * caches treat a miss as "fetch again", which is their designed
 * cold path.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

/** Key families that are pure caches — always safe to drop.
 *  Exported for the history journal's synchronous web rescue
 *  (history round 3), which must evict the same
 *  families through the raw localStorage face when a durable
 *  write is about to be lost to a full store. */
export const DISPOSABLE_PREFIXES = [
  // features/channels/channelCache.ts — uploads pages, channel
  // info/avatars, live checks (the bulk of an aged profile).
  '@haftawari/channels:v1:',
  // features/search/youtubeSearch.ts — search result caches and
  // the deep uploads-scan caches behind them.
  '@haftawari/yt-search:',
  '@haftawari/yt-channel:',
  '@haftawari/yt-titles:',
  '@haftawari/yt-uploads:',
] as const;

export function isDisposableKey(key: string): boolean {
  return DISPOSABLE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

// ── F-40 caps + tiered eviction (SW v123) ────────────────────────
//
// v119's rescue stopped the bleeding reactively (a protected
// write fails → wipe every cache → retry). The caches themselves
// were still unbounded: every family is TTL'd on READ but entries
// were never deleted and never capped, so an aged profile kept
// growing back to the quota wall. v123 adds the preventive half:
//
//   - per-family KEY CAPS, enforced on write (both writeCache
//     helpers call enforceCacheCaps after a successful write);
//   - a lazy TTL SWEEP at app start (sweepExpiredCaches) that
//     removes entries past their family's sweep age — hygiene
//     for entries no screen has read since they expired;
//   - the rescue prune becomes TIERED: rebuildable families
//     are sacrificed in full, least-valuable first, and the
//     identity tier (channel info/avatar) is touched only when
//     the write that failed still cannot land without it —
//     instead of wiping everything on the first failure.
//
// Eviction priority (lowest rank dies first), from the Phase 2
// report §B(ii): expired → deepest channel pages → oldest search
// keys → large yt-uploads/yt-titles values → channel identity
// (info/avatar) last of all. Protected stores (history, pins,
// follows, preferences) are never in a disposable family and are
// never touched here. The full IndexedDB migration for the two
// large-value families remains the documented later step.

/** One disposable cache entry, as the planners see it. */
export interface CacheEntryInfo {
  key: string;
  /** Envelope timestamp (ms), or null when unparseable. */
  fetchedAt: number | null;
  sizeBytes: number;
}

type CacheFamily = 'channels' | 'yt-search' | 'yt-channel' | 'yt-titles' | 'yt-uploads';

function familyOf(key: string): CacheFamily | null {
  if (key.startsWith('@haftawari/channels:v1:')) return 'channels';
  if (key.startsWith('@haftawari/yt-search:')) return 'yt-search';
  if (key.startsWith('@haftawari/yt-channel:')) return 'yt-channel';
  if (key.startsWith('@haftawari/yt-titles:')) return 'yt-titles';
  if (key.startsWith('@haftawari/yt-uploads:')) return 'yt-uploads';
  return null;
}

/** Max keys per family — beyond this, writes evict by tier. */
export const CACHE_FAMILY_CAPS: Record<CacheFamily, number> = {
  channels: 200,
  'yt-search': 50,
  'yt-channel': 30,
  'yt-titles': 30,
  'yt-uploads': 20,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long an entry may sit unread before the sweep calls it
 * expired. Deliberately far beyond each family's READ TTL: the
 * channel info/avatar stale-serve fallback reads entries at ANY
 * age on a quota-dead day, so identity data gets a week; the
 * bulky page/search families get two days.
 */
function sweepAgeMsFor(key: string): number {
  const family = familyOf(key);
  if (family === 'channels') {
    return key.includes(':info:') || key.includes(':avatar:') ? 7 * DAY_MS : 2 * DAY_MS;
  }
  if (family === 'yt-channel') return 7 * DAY_MS;
  return 2 * DAY_MS;
}

function isExpired(entry: CacheEntryInfo, nowMs: number): boolean {
  if (entry.fetchedAt === null) return true;
  return nowMs - entry.fetchedAt > sweepAgeMsFor(entry.key);
}

/** Eviction tier: lower dies earlier. See the order above. */
function tierRank(entry: CacheEntryInfo, nowMs: number): number {
  if (isExpired(entry, nowMs)) return 0;
  const family = familyOf(entry.key);
  if (family === 'channels') {
    // Deepest uploads pages first: page:<playlist>:<token> where
    // the token is not the first page.
    if (entry.key.includes(':page:') && !entry.key.endsWith(':first')) return 1;
    if (entry.key.includes(':info:') || entry.key.includes(':avatar:')) return 5;
    return 4;
  }
  if (family === 'yt-search') return 2;
  if (family === 'yt-uploads' || family === 'yt-titles') return 3;
  if (family === 'yt-channel') return 5;
  return 4;
}

/** Shared victim order: tier, then oldest, then largest. */
function byEvictionPriority(nowMs: number) {
  return (a: CacheEntryInfo, b: CacheEntryInfo): number => {
    const tier = tierRank(a, nowMs) - tierRank(b, nowMs);
    if (tier !== 0) return tier;
    const aAt = a.fetchedAt ?? Number.NEGATIVE_INFINITY;
    const bAt = b.fetchedAt ?? Number.NEGATIVE_INFINITY;
    if (aAt !== bAt) return aAt - bAt;
    return b.sizeBytes - a.sizeBytes;
  };
}

/** Entries past their sweep age — the app-start sweep's victims. */
export function planSweepEvictions(entries: CacheEntryInfo[], nowMs: number): string[] {
  return entries.filter((e) => isExpired(e, nowMs)).map((e) => e.key);
}

/** Per-family cap excess, in eviction-priority order. */
export function planCapEvictions(entries: CacheEntryInfo[], nowMs: number): string[] {
  const byFamily = new Map<CacheFamily, CacheEntryInfo[]>();
  for (const entry of entries) {
    const family = familyOf(entry.key);
    if (!family) continue;
    const list = byFamily.get(family) ?? [];
    list.push(entry);
    byFamily.set(family, list);
  }
  const doomed: string[] = [];
  for (const [family, list] of byFamily) {
    const excess = list.length - CACHE_FAMILY_CAPS[family];
    if (excess <= 0) continue;
    doomed.push(...[...list].sort(byEvictionPriority(nowMs)).slice(0, excess).map((e) => e.key));
  }
  return doomed;
}

/**
 * The rescue prune's removal list. The rebuildable tiers
 * (expired, pages, search, uploads/titles) are always sacrificed
 * in full, in tier order — they are cheap to rebuild and a prune
 * that frees too little just fails the same write again. The
 * identity tier (channel info/avatar, yt-channel) is spared
 * unless the rebuildable tiers cannot free `minFreeBytes` on
 * their own: that data backs the quota-dead-day stale-serve
 * fallback, so it dies only when the protected write truly
 * needs the room. `minFreeBytes` 0/omitted = free everything
 * (the v119 contract for callers that just need the caches gone).
 */
export function planTieredPrune(
  entries: CacheEntryInfo[],
  nowMs: number,
  minFreeBytes = 0,
): string[] {
  const ordered = [...entries].sort(byEvictionPriority(nowMs));
  if (minFreeBytes <= 0) return ordered.map((e) => e.key);
  const doomed: string[] = [];
  let freed = 0;
  for (const entry of ordered) {
    if (tierRank(entry, nowMs) >= 5) continue;
    doomed.push(entry.key);
    freed += entry.sizeBytes;
  }
  if (freed >= minFreeBytes) return doomed;
  for (const entry of ordered) {
    if (tierRank(entry, nowMs) < 5) continue;
    if (freed >= minFreeBytes) break;
    doomed.push(entry.key);
    freed += entry.sizeBytes;
  }
  return doomed;
}

/** Read every disposable entry's envelope (best-effort). */
async function readDisposableEntries(): Promise<CacheEntryInfo[]> {
  const keys = (await AsyncStorage.getAllKeys()).filter(isDisposableKey);
  if (keys.length === 0) return [];
  // multiGet is the fast path; fall back to per-key reads so the
  // prune keeps working against any AsyncStorage-shaped store.
  const pairs: readonly (readonly [string, string | null])[] =
    typeof AsyncStorage.multiGet === 'function'
      ? await AsyncStorage.multiGet(keys)
      : await Promise.all(
          keys.map(async (k): Promise<[string, string | null]> => [k, await AsyncStorage.getItem(k)]),
        );
  return pairs.map(([key, raw]) => {
    let fetchedAt: number | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { fetchedAt?: unknown };
        if (typeof parsed.fetchedAt === 'number') fetchedAt = parsed.fetchedAt;
      } catch {
        // Unparseable → treated as oldest by the planners.
      }
    }
    return { key, fetchedAt, sizeBytes: raw?.length ?? 0 };
  });
}

/**
 * Drop disposable caches in tier order until `minFreeBytes` has
 * been freed (default: all of them). Returns how many keys were
 * removed.
 */
export async function pruneDisposableCaches(minFreeBytes = 0): Promise<number> {
  try {
    const entries = await readDisposableEntries();
    const doomed = planTieredPrune(entries, Date.now(), minFreeBytes);
    if (doomed.length > 0) await AsyncStorage.multiRemove(doomed);
    return doomed.length;
  } catch {
    return 0;
  }
}

let capsInFlight: Promise<number> | null = null;
let lastCapsRunAt = 0;
const CAPS_MIN_INTERVAL_MS = 30 * 1000;

/**
 * Write-time cap enforcement, called (fire-and-forget) by both
 * cache writers after a successful write. Throttled: at most one
 * pass per 30 s, concurrent calls share the in-flight pass. The
 * pass also removes sweep-expired entries it finds — the same
 * hygiene as the app-start sweep, spread over the session.
 */
export function enforceCacheCaps(): Promise<number> {
  if (capsInFlight) return capsInFlight;
  if (Date.now() - lastCapsRunAt < CAPS_MIN_INTERVAL_MS) return Promise.resolve(0);
  capsInFlight = (async () => {
    try {
      const entries = await readDisposableEntries();
      const now = Date.now();
      const doomed = new Set<string>([
        ...planSweepEvictions(entries, now),
        ...planCapEvictions(entries, now),
      ]);
      if (doomed.size > 0) await AsyncStorage.multiRemove([...doomed]);
      return doomed.size;
    } catch {
      return 0;
    } finally {
      lastCapsRunAt = Date.now();
      capsInFlight = null;
    }
  })();
  return capsInFlight;
}

/** App-start hygiene: remove entries past their sweep age. */
export async function sweepExpiredCaches(): Promise<number> {
  try {
    const entries = await readDisposableEntries();
    const doomed = planSweepEvictions(entries, Date.now());
    if (doomed.length > 0) await AsyncStorage.multiRemove(doomed);
    return doomed.length;
  } catch {
    return 0;
  }
}

/**
 * setItem for data that must not be lost to a full store: on the
 * first failure, prune the disposable caches (tiered — just
 * enough room for this value, least-valuable first) and retry
 * once. Resolves true when the value is durably stored.
 */
export async function setItemWithQuotaRescue(key: string, value: string): Promise<boolean> {
  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch {
    // Fall through to the rescue path.
  }
  await pruneDisposableCaches(value.length);
  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
