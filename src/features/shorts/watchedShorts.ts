import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Device-local memory of watched Shorts (user order, 29 Nov
 * 2026: "reloading and reopening Shorts starts them from the
 * beginning — the ones I've already watched come right back at
 * the top. This must not happen."). Real Shorts deprioritises
 * what you have already seen; this store is the feed's memory of
 * that, kept exactly the way the avatar pick is kept (AsyncStorage
 * under an hs.* key — localStorage on web — with a synchronous
 * first read on web so the very first feed build already honours
 * it). DEVICE-LOCAL ONLY: nothing is uploaded, no backend call is
 * added; a Short watched on another device is unseen here.
 *
 * The feed (ShortsScreen) takes a SNAPSHOT of this map when a
 * pool loads and orders that pool unseen-first, watched appended
 * least-recently-watched first. Marking during the session writes
 * through to this store but never reorders the list already on
 * screen — it takes effect on the next open, like YouTube's.
 */
export const WATCHED_SHORTS_KEY = 'hs.shorts.watched.v1';

/** Bounded memory: the most recent ~2000 watched ids are kept;
 *  older ones are pruned. SW v148 raised the cap from 500: the
 *  deepened feed (the registry channels' full Shorts history —
 *  585+ Shorts within 15 uploads pages per channel, more
 *  beyond) plus the user's hard rule — a watched Short must
 *  NEVER be inserted again while scrolling down — needs the
 *  memory to cover the pool it guards, or a pruned id would
 *  read as unseen and return. 2000 id→timestamp pairs are
 *  ~90 KB of JSON, far inside the storage budget the SW v119
 *  quota lesson leaves for small maps like this. */
const MAX_WATCHED_SHORTS = 2000;

/** youtubeVideoId → watched-at epoch ms. */
type WatchedMap = Map<string, number>;

function parseWatched(raw: string | null): WatchedMap {
  const out: WatchedMap = new Map();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return out;
    for (const [id, ts] of Object.entries(parsed)) {
      if (id && typeof ts === 'number' && Number.isFinite(ts)) out.set(id, ts);
    }
  } catch {
    // Corrupt value: start fresh rather than crash the feed.
  }
  return out;
}

/** Synchronous first read on web (the avatarStore pattern):
 *  AsyncStorage on web IS localStorage under the same key, so a
 *  reload's first feed build can order by the real watched set
 *  instead of flashing the unwatched order and reshuffling. */
function initialFromWebStorage(): WatchedMap {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return new Map();
    return parseWatched(window.localStorage.getItem(WATCHED_SHORTS_KEY));
  } catch {
    return new Map();
  }
}

let watched: WatchedMap = initialFromWebStorage();

// Native hydration: AsyncStorage reads are async there, so the
// first build may start empty and the snapshot taken at pool load
// (a network round-trip later) sees the merged map.
void AsyncStorage.getItem(WATCHED_SHORTS_KEY)
  .then((raw) => {
    if (!raw) return;
    for (const [id, ts] of parseWatched(raw)) {
      const current = watched.get(id);
      if (current == null || ts > current) watched.set(id, ts);
    }
  })
  .catch(() => undefined);

function persist(): void {
  if (watched.size > MAX_WATCHED_SHORTS) {
    // Prune oldest-watched first; snapshots already handed to a
    // loaded feed are copies and keep their own ordering.
    const newestFirst = [...watched.entries()].sort((a, b) => b[1] - a[1]);
    watched = new Map(newestFirst.slice(0, MAX_WATCHED_SHORTS));
  }
  const obj: Record<string, number> = {};
  for (const [id, ts] of watched) obj[id] = ts;
  void AsyncStorage.setItem(WATCHED_SHORTS_KEY, JSON.stringify(obj)).catch(() => undefined);
}

/** A copy of the current watched set, for one feed build's
 *  ordering. Copying matters: marks landing mid-session must not
 *  mutate the ordering of the list already on screen. */
export function getWatchedShortsSnapshot(): ReadonlyMap<string, number> {
  return new Map(watched);
}

/** Record that a Short was actually viewed (the feed calls this
 *  when a slide becomes the active, on-screen one — never for a
 *  slide that merely rendered in the pool). Re-watching refreshes
 *  the timestamp, which is what pushes it to the back of the
 *  watched recycle queue. */
export function markShortWatched(youtubeVideoId: string): void {
  if (!youtubeVideoId) return;
  watched.set(youtubeVideoId, Date.now());
  persist();
}
