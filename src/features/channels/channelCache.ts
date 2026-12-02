/**
 * Quota-saving caches for per-channel YouTube data (see
 * docs/CHANNELS.md for the full strategy and unit budget).
 *
 * Everything is AsyncStorage-backed with a TTL, mirroring the search
 * stream's cache helpers:
 *   - channel metadata (channels.list, 1 unit)      — 6 hours
 *   - first uploads page (playlistItems 1 + videos 1) — 30 minutes
 *   - live/upcoming check (search.list, 100 units ×2) — 5 minutes,
 *     and callers additionally stagger checks so opening
 *     Subscriptions never fires every channel's check at once.
 *
 * Live state is only ever what the API reported at fetch time; the
 * short TTL keeps that honest (a stale "live" can survive at most
 * 5 minutes, and the badge always means "YouTube reported this
 * broadcast as live", never a session label).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  CATALOGUE_UPLOADS_FRESH_MS,
  fetchCatalogueLiveEntries,
  fetchCatalogueUploadsPage,
} from '../../lib/catalogueDb';
import { enforceCacheCaps } from '../../lib/quotaPrune';
import {
  ensureMetadataFresh,
  fetchChannelById,
  fetchChannelLiveAndUpcoming,
  fetchChannelUploads,
  fetchChannelsByIds,
  fetchVideosMetadata,
  noteVideosMetadataAt,
  overlayFreshestMetadata,
  searchChannelVideoPage,
  type YouTubeChannelInfo,
  type YouTubeVideoMetadata,
} from '../../lib/youtube';

const PREFIX = '@haftawari/channels:v1:';
export const CHANNEL_INFO_TTL_MS = 6 * 60 * 60 * 1000;
export const UPLOADS_TTL_MS = 30 * 60 * 1000;
export const LIVE_TTL_MS = 10 * 60 * 1000;

async function readCache<T>(key: string, ttlMs: number): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { fetchedAt: number; value: T };
    if (Date.now() - parsed.fetchedAt > ttlMs) return null;
    return parsed.value;
  } catch {
    return null;
  }
}

async function writeCache<T>(key: string, value: T): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify({ fetchedAt: Date.now(), value }));
    // F-40 (SW v123): keep every cache family under its key cap
    // (throttled inside quotaPrune; fire-and-forget).
    void enforceCacheCaps();
  } catch {
    // Best-effort: a full/blocked store must not fail the screen.
  }
}

/** Cache entry WITH its age — the stale-while-revalidate reads below need it. */
async function readCacheEntry<T>(key: string): Promise<{ value: T; ageMs: number } | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { fetchedAt: number; value: T };
    return { value: parsed.value, ageMs: Date.now() - parsed.fetchedAt };
  } catch {
    return null;
  }
}

const inflight = new Map<string, Promise<unknown>>();

function dedupe<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const promise = run().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/** Channel metadata, cached 6h (channels.list = 1 unit). */
export async function getChannelInfoCached(channelId: string): Promise<YouTubeChannelInfo | null> {
  const key = `${PREFIX}info:${channelId}`;
  const cached = await readCache<YouTubeChannelInfo>(key, CHANNEL_INFO_TTL_MS);
  if (cached) return cached;
  return dedupe(key, async () => {
    const info = await fetchChannelById(channelId).catch(() => null);
    if (info) {
      await writeCache(key, info);
      return info;
    }
    // The live fetch failed (e.g. the day's YouTube quota is gone):
    // serve the last persisted copy at ANY age rather than nothing —
    // a channel's name and DP change rarely, and a blank channel row
    // on Watch is worse than a slightly old copy (mobile sweep,
    // 27 Nov 2026: Watch channel row rendered an empty avatar circle
    // and no name while Home, fed by the uploads cache, was fine).
    const stale = await readCacheEntry<YouTubeChannelInfo>(key);
    return stale?.value ?? null;
  });
}

/**
 * Avatar (DP) urls for a batch of channels, cached 6h per channel
 * (same TTL as channel info). ONE channels.list call covers every
 * uncached id (1 unit per 50 ids) — this is how the built-in
 * registry channels, which carry no stored avatar, get their real
 * YouTube DP at the source (channelsService feeds the result into
 * fetchActiveChannels, so every surface — Subscriptions rail, Home
 * cards, channel lists — shows the DP without per-screen lookups).
 * A channel the API does not return, or a failed call, maps to null
 * and the caller's letter/initial fallback applies; failures are
 * NOT cached, so the next fetch retries.
 *
 * Stale fallback (channel-DP fix, 30 Nov 2026): when the live fetch
 * fails or omits a channel, the last persisted DP is served at ANY
 * age — the same rule getChannelInfoCached already applies to the
 * Watch channel row. Before this, an avatar entry older than the
 * 6h TTL plus ONE failed batch call (a quota-dead day, a network
 * blip at the wrong moment) stripped every registry channel's DP
 * on Home and in the channel lists while Watch, fed by the info
 * cache, kept showing its stale copy. A channel's DP changes
 * rarely; a slightly old DP beats an initial letter. The stale
 * entry's timestamp is left untouched, so the next call still
 * retries the live fetch — stale is a fallback, never the truth.
 */
export async function getChannelAvatarsCached(
  channelIds: string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const missing: string[] = [];
  for (const id of channelIds) {
    if (!id) continue;
    const cached = await readCache<string | null>(`${PREFIX}avatar:${id}`, CHANNEL_INFO_TTL_MS);
    if (cached !== null) out.set(id, cached);
    else missing.push(id);
  }
  if (missing.length > 0) {
    let byId = new Map<string, string | null>();
    try {
      const infos = await fetchChannelsByIds(missing);
      byId = new Map(infos.map((i) => [i.channelId, i.avatarUrl]));
    } catch {
      // Live fetch failed outright: every missing id falls back to
      // its persisted copy below (or null when none exists).
    }
    for (const id of missing) {
      const avatarUrl = byId.get(id) ?? null;
      if (avatarUrl) {
        out.set(id, avatarUrl);
        await writeCache<string | null>(`${PREFIX}avatar:${id}`, avatarUrl);
      } else {
        const stale = await readCacheEntry<string | null>(`${PREFIX}avatar:${id}`);
        out.set(id, stale?.value ?? null);
      }
    }
  }
  return out;
}

/** First page of a channel's uploads, cached 30 min (2 units). */
export async function getUploadsCached(
  channelId: string,
  uploadsPlaylistId: string,
): Promise<YouTubeVideoMetadata[]> {
  const page = await getUploadsPageCached(uploadsPlaylistId);
  return page.videos;
}

export interface UploadsPage {
  videos: YouTubeVideoMetadata[];
  nextPageToken: string | null;
}

/** How long a stale uploads page may be SERVED while it refreshes. */
export const UPLOADS_SWR_MS = 6 * 60 * 60 * 1000;

/**
 * ANY page of a channel's uploads (page 1 = no token), cached with
 * stale-while-revalidate — the "loads fast" fix (user, 27 Nov 2026):
 *
 * - Fresh (≤30 min): served from disk, zero API calls.
 * - Stale (30 min – 6 h): served from disk INSTANTLY and refreshed
 *   in the background (deduped), so the next open is fresh — the
 *   screen never waits on YouTube for data it already showed once.
 * - Older / missing: fetched live (2 units), then cached.
 *
 * Before this, only page 1 was cached and every deeper page — the
 * topic-chip scans, Channel paging, Watch's Up Next — went live to
 * the API on every single visit: slow on mobile data and the main
 * drain on the app's daily YouTube quota. Failures are never
 * cached; a failed background refresh simply keeps the stale page.
 */
/**
 * Drop the cached FIRST uploads page for the given playlists
 * (manual pull-to-refresh): the next read then fetches fresh from
 * the API instead of serving the SWR copy. Deeper pages keep their
 * cache — a refresh is about what's new at the top.
 */
export async function invalidateUploadsFirstPages(uploadsPlaylistIds: string[]): Promise<void> {
  await Promise.all(
    uploadsPlaylistIds.map((id) =>
      AsyncStorage.removeItem(`${PREFIX}page:${id}:first`).catch(() => undefined),
    ),
  );
}

/**
 * Serve-time count unification (SW v111, TV-test re-check #12): a
 * disk page's embedded statistics are a snapshot from the page's
 * own fetch moment, while Watch reads the shared metadata funnel
 * in lib/youtube — the same video showed different view counts on
 * different pages in the same minute. Every disk serve therefore
 * (a) overlays the funnel's freshest copy of each video (never
 * older than the page's own copy — see overlayFreshestMetadata),
 * and (b) kicks a deduped background funnel refresh for the served
 * ids: fetchVideosMetadata skips ids the funnel still trusts, so
 * this costs an API call only for genuinely stale ids and makes
 * the NEXT read on every surface agree.
 */
function servePageWithFreshestCounts(page: UploadsPage): UploadsPage {
  const videos = overlayFreshestMetadata(page.videos);
  if (videos.length > 0) {
    const ids = videos.map((v) => v.youtubeVideoId);
    void dedupe(`funnel:${ids.join(',')}`, () => fetchVideosMetadata(ids)).catch(
      () => undefined,
    );
  }
  return videos === page.videos ? page : { ...page, videos };
}

/**
 * DB-first uploads page (SW v127, Phase 2 held piece): when the
 * server catalogue mirror holds this channel and its page-1 rows
 * are within one catalogue cycle, pages are cut from the mirror
 * (lib/catalogueDb) at ZERO YouTube API cost. The mirror has no
 * continuation tokens, so its pages ride a synthetic
 * `dbp:<offset>` token through the existing paging contract.
 *
 * Returns null when the caller must run the SWR/API path below:
 * a non-uploads playlist id, a real YouTube token (the API path
 * owns it), a first page the mirror cannot answer (tables
 * absent/empty, query failed, or the channel's mirror rows are
 * stale — the sync is not alive for it). A DB continuation that
 * fails mid-paging instead returns an honest end-of-pages: its
 * token means nothing to the API path, and silently restarting
 * the channel from page 1 under an API token would duplicate
 * items the pager already emitted.
 */
const DB_PAGE_TOKEN_PREFIX = 'dbp:';
const UPLOADS_PAGE_SIZE = 25;

async function tryCatalogueUploadsPage(
  uploadsPlaylistId: string,
  pageToken?: string,
): Promise<UploadsPage | null> {
  if (!uploadsPlaylistId.startsWith('UU')) return null;
  const channelId = `UC${uploadsPlaylistId.slice(2)}`;
  let offset: number;
  if (pageToken === undefined) {
    offset = 0;
  } else if (pageToken.startsWith(DB_PAGE_TOKEN_PREFIX)) {
    const parsed = Number.parseInt(pageToken.slice(DB_PAGE_TOKEN_PREFIX.length), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return { videos: [], nextPageToken: null };
    offset = parsed;
  } else {
    return null;
  }
  const page = await fetchCatalogueUploadsPage(channelId, offset, UPLOADS_PAGE_SIZE).catch(
    () => null,
  );
  if (!page || page.entries.length === 0) {
    return offset > 0 ? { videos: [], nextPageToken: null } : null;
  }
  if (offset === 0 && Date.now() - page.newestFetchedAtMs > CATALOGUE_UPLOADS_FRESH_MS) {
    return null; // mirror holds the channel but is not being refreshed — today's path serves
  }
  for (const entry of page.entries) noteVideosMetadataAt([entry.meta], entry.fetchedAtMs);
  return {
    videos: overlayFreshestMetadata(page.entries.map((e) => e.meta)),
    nextPageToken: page.hasMore ? `${DB_PAGE_TOKEN_PREFIX}${offset + UPLOADS_PAGE_SIZE}` : null,
  };
}

export async function getUploadsPageCached(
  uploadsPlaylistId: string,
  pageToken?: string,
): Promise<UploadsPage> {
  // SW v127: the mirror answers first when it can (see
  // tryCatalogueUploadsPage); everything below is today's path,
  // unchanged, and runs whenever the mirror cannot.
  const dbPage = await tryCatalogueUploadsPage(uploadsPlaylistId, pageToken);
  if (dbPage) return dbPage;
  const key = `${PREFIX}page:${uploadsPlaylistId}:${pageToken ?? 'first'}`;
  const entry = await readCacheEntry<UploadsPage>(key);
  if (entry && entry.ageMs <= UPLOADS_TTL_MS) return servePageWithFreshestCounts(entry.value);
  if (entry && entry.ageMs <= UPLOADS_SWR_MS) {
    void dedupe(key, async () => {
      const page = await fetchChannelUploads(uploadsPlaylistId, pageToken);
      await writeCache(key, page);
      return page;
    }).catch(() => undefined);
    return servePageWithFreshestCounts(entry.value);
  }
  return dedupe(key, async () => {
    try {
      const page = await fetchChannelUploads(uploadsPlaylistId, pageToken);
      await writeCache(key, page);
      return page;
    } catch (e) {
      // Last-resort stale source for page 1: the pre-SWR cache
      // entries (videos only, no continuation token) written by
      // getUploadsCached before this function existed. Serving one
      // during an API outage (e.g. the daily quota window) keeps
      // the feed alive on data the device already had, instead of
      // collapsing to the catalogue alone; the missing token just
      // means this channel contributes its first page until a
      // fresh fetch succeeds again.
      if (!pageToken && uploadsPlaylistId.startsWith('UU')) {
        const legacy = await readCacheEntry<YouTubeVideoMetadata[]>(
          `${PREFIX}uploads:UC${uploadsPlaylistId.slice(2)}`,
        );
        if (legacy && legacy.ageMs <= UPLOADS_SWR_MS) {
          return servePageWithFreshestCounts({ videos: legacy.value, nextPageToken: null });
        }
      }
      throw e;
    }
  });
}

/** Topic-search first pages (Home chips) — 60 min: topics move slowly. */
export const TOPIC_TTL_MS = 60 * 60 * 1000;

export interface TopicSearchPage {
  videos: YouTubeVideoMetadata[];
  nextPageToken: string | null;
}

/**
 * First page of a within-channel topic search, cached 60 minutes
 * (search.list has its own small daily bucket — repeat chip taps
 * within the hour must be free). Deeper pages fetch directly via
 * searchChannelVideoPage; only page 1 is cached, mirroring uploads.
 */
export async function getTopicSearchPageCached(
  channelId: string,
  query: string,
): Promise<TopicSearchPage> {
  const key = `${PREFIX}topic:${channelId}:${query.toLowerCase()}`;
  const cached = await readCache<TopicSearchPage>(key, TOPIC_TTL_MS);
  if (cached) return { ...cached, videos: overlayFreshestMetadata(cached.videos) };
  return dedupe(key, async () => {
    const page = await searchChannelVideoPage(channelId, query);
    await writeCache(key, page);
    return page;
  });
}

/**
 * A channel's live-now + upcoming broadcasts AS REPORTED BY YOUTUBE
 * (search.list eventType, 100 units each), cached 10 min. This is the
 * most expensive call in the app — never call it per keystroke or in a
 * tight loop; Subscriptions staggers it across channels.
 */
/**
 * Live discovery, DB-first (SW v127, Phase 2 held piece): when
 * the server catalogue mirror is authoritative for this channel
 * (its newest row is within one live-sweep cycle — see
 * fetchCatalogueLiveEntries), its live/upcoming rows ARE the
 * discovery answer, including the authoritative empty answer —
 * at zero search.list cost. When the mirror cannot speak for
 * the channel (absent, empty, stale, erroring), today's direct
 * discovery (fetchChannelLiveAndUpcoming: search.list legs +
 * uploads leg) runs wholesale, unchanged, and its failures
 * propagate exactly as before.
 */
async function fetchLiveDiscovery(channelId: string): Promise<YouTubeVideoMetadata[]> {
  const dbEntries = await fetchCatalogueLiveEntries(channelId).catch(() => null);
  if (dbEntries) {
    for (const entry of dbEntries) noteVideosMetadataAt([entry.meta], entry.fetchedAtMs);
    return overlayFreshestMetadata(dbEntries.map((e) => e.meta));
  }
  return fetchChannelLiveAndUpcoming(channelId);
}

/**
 * Forced live recheck (manual pull-to-refresh): skips the 10-minute
 * read cache so a pull really re-asks YouTube what is live NOW,
 * then writes the fresh answer back for everyone else.
 */
export async function getLiveFresh(channelId: string): Promise<YouTubeVideoMetadata[]> {
  // SW v115: the live key carries :v2: — pre-v115 entries could
  // hold a state-poisoned result (a broadcast whose enrichment
  // was served from a pre-live funnel copy; see
  // fetchChannelLiveAndUpcoming) and would be re-served for the
  // full 10 minutes. The version bump orphans them; they expire
  // on their own TTL and are never read again.
  const key = `${PREFIX}live:v2:${channelId}`;
  return dedupe(key, async () => {
    const items = await fetchLiveDiscovery(channelId);
    await writeCache(key, items);
    return items;
  });
}

/**
 * STALE-WHILE-REVALIDATE for live discovery (SW v117, Item 2).
 *
 * The 10-minute disk serve in getLiveCached was the fresh-load
 * gap the TV Test re-checks of v115/v116 proved: a copy written
 * while a channel's stream was down (or before it started)
 * answered "not live" for its whole TTL on every fresh load,
 * and only an SPA navigation (a focus pass with a force fetch,
 * or TTL expiry) ever re-ran discovery — live state visibly
 * "ran on an SPA-navigation lifecycle, not on fresh load". A
 * served copy older than LIVE_REVALIDATE_MS now also kicks a
 * deduped background re-discovery; the fresh items seed the
 * funnel, and when the live/upcoming id set actually changes,
 * subscribers (Home, Subscriptions) are notified so the visible
 * cards flip in place — no navigation, no reload.
 */
export const LIVE_REVALIDATE_MS = 60_000;

const liveSubscribers = new Map<string, Set<(items: YouTubeVideoMetadata[]) => void>>();

/** Subscribe to background live revalidations for a channel.
 *  Returns the unsubscribe. Fires only when a revalidation
 *  changes the channel's live/upcoming id set. */
export function subscribeToLiveUpdates(
  channelId: string,
  cb: (items: YouTubeVideoMetadata[]) => void,
): () => void {
  let set = liveSubscribers.get(channelId);
  if (!set) {
    set = new Set();
    liveSubscribers.set(channelId, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) liveSubscribers.delete(channelId);
  };
}

function notifyLiveSubscribers(channelId: string, items: YouTubeVideoMetadata[]): void {
  const set = liveSubscribers.get(channelId);
  if (!set) return;
  for (const cb of [...set]) {
    try {
      cb(items);
    } catch {
      // A broken subscriber must not break revalidation.
    }
  }
}

const liveRevalidating = new Set<string>();

function revalidateLive(channelId: string, previous: YouTubeVideoMetadata[]): void {
  if (liveRevalidating.has(channelId)) return;
  liveRevalidating.add(channelId);
  void (async () => {
    try {
      const key = `${PREFIX}live:v2:${channelId}`;
      const items = await dedupe(key, async () => {
        const fresh = await fetchLiveDiscovery(channelId);
        await writeCache(key, fresh);
        return fresh;
      });
      // Seed the funnel at fetch time so every card surface
      // (Home, Subs, Search) sees the fresh state/counts.
      noteVideosMetadataAt(items, Date.now());
      const idSet = (list: YouTubeVideoMetadata[]) =>
        list
          .map((m) => `${m.youtubeVideoId}:${m.liveBroadcastContent}`)
          .sort()
          .join('|');
      if (idSet(items) !== idSet(previous)) notifyLiveSubscribers(channelId, items);
    } catch {
      // Discovery failed (quota/network): the served copy
      // stands; the next stale serve retries.
    } finally {
      liveRevalidating.delete(channelId);
    }
  })();
}

export async function getLiveCached(channelId: string): Promise<YouTubeVideoMetadata[]> {
  const key = `${PREFIX}live:v2:${channelId}`;
  const entry = await readCacheEntry<YouTubeVideoMetadata[]>(key);
  if (entry && entry.ageMs <= LIVE_TTL_MS) {
    // Same serve-time unification as uploads pages (SW v111,
    // #12/#41/#45): overlay the funnel's fresher figure where one
    // exists, and seed the funnel with this copy at its TRUE age
    // so the card builder's funnel read (cardData) judges it by
    // the funnel's own 25 s live TTL — a just-fetched disk copy
    // supplies the live count on Subscriptions/Channel, an old
    // one honestly reads as no count yet.
    const items = overlayFreshestMetadata(entry.value);
    noteVideosMetadataAt(items, Date.now() - entry.ageMs);
    // SW v112 (#41/45): the seeded copy sits at its TRUE age —
    // usually past the funnel's 25 s live TTL — so card builders
    // reading the funnel (cardData) saw NO count and painted
    // "Live now" on exactly the surfaces that had only ever
    // served this disk copy, while a surface whose own fresh
    // fetch had seeded the funnel showed numbers. Kick the
    // shared deduped refresh for the live ids in the served
    // copy: the funnel gains a current copy moments later and
    // every subscribed surface repaints with the same number.
    const liveIds = items
      .filter((m) => m.liveBroadcastContent === 'live')
      .map((m) => m.youtubeVideoId);
    if (liveIds.length > 0) ensureMetadataFresh(liveIds);
    // SW v117 (Item 2): a copy older than the revalidate window
    // is served AND re-checked in the background — discovery
    // itself re-runs, not just the counts of ids already known
    // live, so a stream that STARTED after this copy was written
    // is discovered on a fresh load too.
    if (entry.ageMs > LIVE_REVALIDATE_MS) revalidateLive(channelId, entry.value);
    return items;
  }
  return dedupe(key, async () => {
    // Only a SUCCESS is cached (audit P1, 28 Nov 2026): previously a
    // failed check (quota death, network blip) was swallowed into []
    // and persisted for the full TTL, so a genuinely-live channel
    // showed as not-live for 10 minutes after one transient failure.
    // Failures now propagate: callers fall back to their error/empty
    // handling and the next call retries for real.
    const items = await fetchLiveDiscovery(channelId);
    await writeCache(key, items);
    return items;
  });
}
