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

/** Key families that are pure caches — always safe to drop. */
const DISPOSABLE_PREFIXES = [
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

function isDisposableKey(key: string): boolean {
  return DISPOSABLE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Drop every disposable cache key. Returns how many were removed. */
export async function pruneDisposableCaches(): Promise<number> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const doomed = keys.filter(isDisposableKey);
    if (doomed.length > 0) await AsyncStorage.multiRemove(doomed);
    return doomed.length;
  } catch {
    return 0;
  }
}

/**
 * setItem for data that must not be lost to a full store: on the
 * first failure, prune the disposable caches and retry once.
 * Resolves true when the value is durably stored.
 */
export async function setItemWithQuotaRescue(key: string, value: string): Promise<boolean> {
  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch {
    // Fall through to the rescue path.
  }
  await pruneDisposableCaches();
  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
