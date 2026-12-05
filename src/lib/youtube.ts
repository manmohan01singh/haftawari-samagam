/**
 * YouTube Data API v3 client.
 *
 * Read-only metadata access ONLY, using the official API:
 *   - validate a video id / URL the admin pasted
 *   - fetch permitted metadata (title, description, thumbnails, duration,
 *     view/like counts, live-streaming details — all real API values)
 *   - resolve + describe the official channel, list its uploads, and
 *     search within it (Phase 2 channel + search screens)
 * Playback always uses the official YouTube embedded player — this module
 * never downloads, scrapes or extracts streams, and never hides ads,
 * attribution or player controls.
 *
 * The API key comes from EXPO_PUBLIC_YOUTUBE_API_KEY (see .env.example).
 * No key is hard-coded. When the key is absent, every method throws
 * `YouTubeNotConfiguredError` so callers can show an honest empty state.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { setItemWithQuotaRescue } from './quotaPrune';

import {
  fetchCatalogueMetasByIds,
  isCatalogueEntryUsable,
  type CatalogueMetaEntry,
} from './catalogueDb';
import { parseIso8601Duration } from './format';
import {
  getYouTubeApiKeys,
  isYouTubeKeySearchDead,
  noteYouTubeKeyQuotaDead,
  noteYouTubeKeySearchDead,
  noteYouTubeKeyWorked,
  orderedYouTubeApiKeys,
  orderedYouTubeApiKeysForSearch,
} from './youtubeKeys';

const API_BASE = 'https://www.googleapis.com/youtube/v3';

/** The one channel this app's archive belongs to (resolved via the API). */
export const OFFICIAL_CHANNEL_HANDLE = '@bhaigursharansinghjiofficial';
/** UC id of the official channel, resolved via channels?forHandle on 2026-11-26. */
export const OFFICIAL_CHANNEL_ID = 'UCu7xpk9fOQRs4AvYEOakBfg';

export class YouTubeNotConfiguredError extends Error {
  constructor() {
    super(
      'YouTube Data API is not configured. Set EXPO_PUBLIC_YOUTUBE_API_KEY (see .env.example).',
    );
    this.name = 'YouTubeNotConfiguredError';
  }
}

export const isYouTubeConfigured: boolean = getYouTubeApiKeys().length > 0;

async function apiGet<T>(path: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  // SW v138: search.list draws on its own per-project daily
  // bucket. When every key's bucket is known-dead, a search call
  // fails IMMEDIATELY with the same error the pool would produce
  // after exhausting all keys — instead of paying
  // one doomed, sequential round trip per key first (measured
  // 2026-12-04: 56–135 dead search calls per surface round,
  // because the search-bucket 429 carries reason
  // rateLimitExceeded and never marked a key dead anywhere).
  // Callers already treat a search throw as "no search answer"
  // and fall back (live discovery's uploads leg, the catalogue
  // mirror), so outcomes are identical — only faster and quieter.
  const isSearchPath = path.startsWith('search?');
  const keys = isSearchPath ? orderedYouTubeApiKeysForSearch() : orderedYouTubeApiKeys();
  if (keys.length === 0) {
    if (isSearchPath && getYouTubeApiKeys().length > 0) {
      // Same wording the pool produced for this exact situation
      // before the breaker existed (the 429 branch below sets
      // lastWasQuota=false), so a surfaced error reads the same.
      throw new Error('YouTube could not be reached just now. Please try again in a little while.');
    }
    throw new YouTubeNotConfiguredError();
  }
  const separator = path.includes('?') ? '&' : '?';
  // Key pool: try each key in order; a quota-exhausted key is marked
  // dead and the next key takes over, so one project's daily cap no
  // longer takes the whole app down.
  let lastWasQuota = false;
  for (const key of keys) {
    // SW v138: a sibling search call running concurrently may
    // have proven this key's search bucket dead while this loop
    // was failing over — skip it instead of paying the same
    // doomed round trip again (live discovery fires 18 search
    // legs in one tick; without the re-check each leg repeated
    // every other leg's failures).
    if (isSearchPath && isYouTubeKeySearchDead(key)) continue;
    // 12s timeout (audit P2, 28 Nov 2026): this client previously
    // fetched with no abort at all, so a stalled connection hung a
    // screen's load forever with no error and no failover.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    let response: Response;
    try {
      response = await fetchImpl(`${API_BASE}/${path}${separator}key=${encodeURIComponent(key)}`, {
        signal: controller.signal,
      });
    } catch {
      // Transient transport failure on THIS key (APK v3 item 6): a
      // network drop or the 12s timeout used to escape the loop and
      // fail the whole call while other keys sat idle. Fail over.
      lastWasQuota = false;
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) {
      noteYouTubeKeyWorked(key);
      return (await response.json()) as T;
    }
    // Human wording, never the raw HTTP string: screens surface
    // this message directly (mobile sweep, 27 Nov 2026: the Channel
    // page showed "YouTube Data API request failed with HTTP 403"
    // when the app's daily YouTube quota ran out). The quota case
    // gets its own honest explanation; everything else stays
    // generic rather than guessing a cause.
    const body = await response.text().catch(() => '');
    if (body.includes('quotaExceeded') || body.includes('dailyLimitExceeded')) {
      noteYouTubeKeyQuotaDead(key);
      lastWasQuota = true;
      continue;
    }
    // Per-key failures (audit P1, 28 Nov 2026): an invalid key or a
    // project where the API was never enabled must not poison the
    // pool — mark the key dead and let the next key serve, exactly
    // like quota. Only genuinely shared failures surface.
    if (
      body.includes('keyInvalid') ||
      body.includes('accessNotConfigured') ||
      body.includes('ipRefererBlocked') ||
      body.includes('refererBlocked')
    ) {
      noteYouTubeKeyQuotaDead(key);
      lastWasQuota = false;
      continue;
    }
    // SW v138: the search bucket's daily exhaustion is a 429
    // whose body names the 'Search Queries' metric (reason
    // rateLimitExceeded — NOT the quotaExceeded shape the branch
    // above recognises, so it used to fall into the burst branch
    // and retry every key on every call, all day). Mark THIS key
    // search-dead (general quota untouched — the same key keeps
    // serving videos.list / playlistItems) and fail over; once
    // every key is search-dead the pre-loop check in this
    // function fails search calls without any network at all.
    if (isSearchPath && response.status === 429 && body.includes('Search Queries')) {
      noteYouTubeKeySearchDead(key);
      lastWasQuota = false;
      continue;
    }
    // Transient server-side failures (APK v3 item 6): a 429 rate
    // burst or a 5xx on one project says nothing about the others —
    // fail over before surfacing anything. The key is NOT marked
    // dead (a burst is per-minute, not per-day).
    if (response.status === 429 || response.status >= 500) {
      lastWasQuota = false;
      continue;
    }
    throw new Error('YouTube could not be reached just now. Please try again in a little while.');
  }
  // The honest end-of-pool message names the cause the pool actually
  // died of: the daily-limit wording ONLY when the last failure was
  // quota (previously it was claimed for every pool exhaustion,
  // including pure network failures — a transient error mapped to
  // the quota message, APK v3 item 6).
  throw new Error(
    lastWasQuota
      ? "YouTube's daily limit for this app has been reached. Please try again tomorrow."
      : 'YouTube could not be reached just now. Please try again in a little while.',
  );
}

type ThumbnailSet = Record<string, { url: string; width: number } | undefined>;

function bestThumbnail(thumbs: ThumbnailSet): string | null {
  const best = thumbs.maxres ?? thumbs.standard ?? thumbs.high ?? thumbs.medium ?? thumbs.default;
  return best?.url ?? null;
}

/** Metadata the API is permitted to return for a video. */
export interface YouTubeVideoMetadata {
  youtubeVideoId: string;
  title: string;
  description: string;
  channelId: string;
  channelTitle: string;
  publishedAt: string; // ISO 8601, as returned by the API
  durationIso8601: string; // e.g. "PT2H5M27S", as returned by the API
  durationSeconds: number | null;
  thumbnailUrl: string | null; // best available thumbnail URL from the API
  /** 'live'/'upcoming' describe the video's OWN YouTube broadcast state. */
  liveBroadcastContent: 'none' | 'live' | 'upcoming';
  /** Real statistics from the API (null when the API omits them). */
  viewCount: number | null;
  likeCount: number | null;
  /** Real concurrent viewers — present only for a broadcast live right now. */
  concurrentViewers: number | null;
}

/** Extract a video id from a bare id or a youtube.com / youtu.be URL. */
export function parseYouTubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const patterns = [
    /[?&]v=([A-Za-z0-9_-]{11})/,
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/(?:embed|live|shorts)\/([A-Za-z0-9_-]{11})/,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match) return match[1];
  }
  return null;
}

interface VideosListResponse {
  items?: {
    id: string;
    snippet: {
      title: string;
      description: string;
      channelId: string;
      channelTitle: string;
      publishedAt: string;
      liveBroadcastContent: 'none' | 'live' | 'upcoming';
      thumbnails: ThumbnailSet;
    };
    contentDetails: { duration: string };
    statistics?: { viewCount?: string; likeCount?: string };
    liveStreamingDetails?: { concurrentViewers?: string };
  }[];
}

type VideosListItem = NonNullable<VideosListResponse['items']>[number];

function toVideoMetadata(item: VideosListItem): YouTubeVideoMetadata {
  return {
    youtubeVideoId: item.id,
    title: item.snippet.title,
    description: item.snippet.description,
    channelId: item.snippet.channelId,
    channelTitle: item.snippet.channelTitle,
    publishedAt: item.snippet.publishedAt,
    durationIso8601: item.contentDetails.duration,
    durationSeconds: parseIso8601Duration(item.contentDetails.duration),
    thumbnailUrl: bestThumbnail(item.snippet.thumbnails),
    liveBroadcastContent: item.snippet.liveBroadcastContent,
    viewCount: item.statistics?.viewCount == null ? null : Number(item.statistics.viewCount),
    likeCount: item.statistics?.likeCount == null ? null : Number(item.statistics.likeCount),
    concurrentViewers:
      item.liveStreamingDetails?.concurrentViewers == null
        ? null
        : Number(item.liveStreamingDetails.concurrentViewers),
  };
}

const VIDEO_PARTS = 'snippet,contentDetails,statistics,liveStreamingDetails';

/**
 * Shared metadata cache (SW v109, TV-test catalogue #12/#41/#45/#F).
 *
 * Before v109 every surface kept its OWN copy of a video's numbers:
 * Home's live/stats maps, Watch's fresh fetch, Subscriptions' and
 * Channel's uploads pages each called videos.list at a different
 * moment, so the SAME live stream showed different watching/view
 * counts on different pages in the same minute (and every repeat
 * open paid a fresh network round-trip — the 2–15 s skeleton stalls
 * of #13/#24/#48). Now both fetch funnels below read and write ONE
 * module-level cache, and the uploads/live fetchers already route
 * through fetchVideosMetadata, so every surface shares one
 * freshness base:
 *  - a broadcast live right now is trusted for 25 s (Home's live
 *    refresh tick is 30 s, so the tick always re-fetches and every
 *    page reading in between agrees with it);
 *  - anything else is trusted for 5 minutes (view counts move
 *    slowly; repeat opens inside the window are instant).
 * The cache holds at most 300 entries, evicting the oldest first.
 * Admin validation (validateVideoUrlOrId) BYPASSES the read side —
 * a validation must be a real API answer, never a cached one.
 */
const META_CACHE_TTL_LIVE_MS = 25_000;
const META_CACHE_TTL_RECORDED_MS = 5 * 60_000;
const META_CACHE_MAX_ENTRIES = 300;
const metadataCache = new Map<string, { meta: YouTubeVideoMetadata; fetchedAt: number }>();

export function freshCachedMetadata(youtubeVideoId: string): YouTubeVideoMetadata | null {
  const hit = metadataCache.get(youtubeVideoId);
  if (!hit) return null;
  const ttl =
    hit.meta.liveBroadcastContent === 'live' ? META_CACHE_TTL_LIVE_MS : META_CACHE_TTL_RECORDED_MS;
  if (Date.now() - hit.fetchedAt >= ttl) return null;
  return hit.meta;
}

/**
 * The funnel's newest copy of a video, WHATEVER its age (SW v112,
 * TV-test re-check #12). freshCachedMetadata above is the
 * paint-gate for LIVE counts (a stale "watching" figure must never
 * paint — the v110 rule). Recorded view counts are different: they
 * only ever grow, and the re-check showed two surfaces painting
 * two different funnel-vintage figures in the same minute because
 * each card fell back to its own fetch-moment snapshot whenever
 * the funnel copy had crossed the 5-minute TTL. The unification
 * rule is now: a card paints the funnel's NEWEST figure (this
 * peek) whenever the funnel holds one — every fetch in the app
 * seeds the funnel, so the funnel copy is never older than the
 * snapshot a surface fetched for itself — and the surface
 * triggers a refresh (ensureMetadataFresh below) whenever the
 * peeked copy is older than its TTL, repainting when it lands
 * via subscribeToMetadataUpdates. The age is returned so callers
 * can make exactly that judgement.
 */
export function peekCachedMetadata(
  youtubeVideoId: string,
): { meta: YouTubeVideoMetadata; fetchedAt: number } | null {
  return metadataCache.get(youtubeVideoId) ?? null;
}

/** True when the funnel holds no copy of this video inside its TTL. */
function metadataNeedsRefresh(youtubeVideoId: string): boolean {
  return freshCachedMetadata(youtubeVideoId) == null;
}

const metadataListeners = new Set<(ids: string[]) => void>();

/**
 * Hear about funnel updates (SW v112): fired from
 * noteVideosMetadataAt with the ids whose funnel copy actually
 * changed. Screens subscribe (useMetadataRepaint) so a card whose
 * figure was stale repaints the moment the refresh it triggered
 * lands — the second half of the one-number rule (the first half
 * is painting the funnel's newest figure in the first place).
 */
export function subscribeToMetadataUpdates(
  listener: (ids: string[]) => void,
): () => void {
  metadataListeners.add(listener);
  return () => {
    metadataListeners.delete(listener);
  };
}

function notifyMetadataUpdated(ids: string[]): void {
  if (ids.length === 0) return;
  for (const listener of metadataListeners) {
    try {
      listener(ids);
    } catch {
      // A broken listener must never break a fetch path.
    }
  }
}

const metadataRefreshInflight = new Map<string, Promise<unknown>>();

/**
 * Trigger a background funnel refresh for the ids whose funnel
 * copy is missing or past its TTL (SW v112). Deduped by id set —
 * every card on a screen asking at once costs one batched
 * videos.list call, and ids the funnel still trusts are skipped
 * by fetchVideosMetadata itself, so this is free when everything
 * is fresh. Fire-and-forget: failures keep the last figure, and
 * the next trigger retries.
 */
export function ensureMetadataFresh(youtubeVideoIds: string[]): void {
  const stale = youtubeVideoIds.filter((id) => id && metadataNeedsRefresh(id));
  if (stale.length === 0) return;
  const key = stale.slice().sort().join(',');
  if (metadataRefreshInflight.has(key)) return;
  const promise = fetchVideosMetadata(stale)
    .catch(() => undefined)
    .finally(() => {
      metadataRefreshInflight.delete(key);
    });
  metadataRefreshInflight.set(key, promise);
}

/**
 * Overlay the funnel's freshest copy onto metadata obtained
 * elsewhere (SW v111, TV-test re-check #12). The disk caches
 * (channelCache uploads/live pages) embed the statistics snapshot
 * from THEIR fetch moment — up to 30 min (fresh window) or 6 h
 * (SWR window) old — while Watch reads this funnel, so the same
 * video showed 1.97 lakh on Home/Subs/Channel and 2.58 lakh on
 * Watch in the same minute. Every metadata object in the app is
 * produced through the funnel (noteVideosMetadata runs at fetch
 * time), so a funnel entry is never OLDER than a disk page's
 * embedded copy of the same video: replacing the volatile fields
 * with the funnel's copy whenever one exists can only move a
 * surface toward the freshest figure the app has. Surfaces that
 * serve disk pages call this on the way out, so every surface
 * reads the one freshness base.
 */
export function overlayFreshestMetadata(
  metas: YouTubeVideoMetadata[],
): YouTubeVideoMetadata[] {
  if (metas.length === 0) return metas;
  let changed = false;
  const out = metas.map((meta) => {
    const hit = metadataCache.get(meta.youtubeVideoId);
    if (hit && hit.meta !== meta) {
      changed = true;
      return hit.meta;
    }
    return meta;
  });
  return changed ? out : metas;
}

/**
 * DURABLE VIEW-COUNT PINS (SW v115, TV-test re-check #7).
 *
 * The v114 monotonicity pin lived only in the in-memory funnel:
 * a reload rebuilt the funnel from disk/API snapshots, and an
 * older statistics snapshot could win alternate loads — the
 * re-check watched a Nanded card alternate 77.6K ↔ 78.2K across
 * reloads (decreasing twice). The highest recorded viewCount the
 * app has EVER served for a video is now persisted (AsyncStorage,
 * capped at 500 videos) and merged into the funnel on load and on
 * every seed, so no reload can serve a lower figure than a
 * previous load served. concurrentViewers is exempt, exactly as
 * in the funnel pin: a live watching count legitimately falls.
 */
const VIEW_COUNT_PINS_KEY = 'hs.viewCountPins.v1';
// SW v119 (Item 2): the cap was 500 — and a single Home +
// Subscriptions load learns MORE than 500 pins (9 channels of
// uploads plus the feed), so the insertion-ordered eviction
// dropped the floors of videos the user actually watches before
// their cards repainted: the v117 re-check's Sukhmani painted
// its stale snapshot first on every load and Subscriptions never
// converged. Pins are ~30 bytes each; 5000 pins ≈ 150 KB is a
// fair price for a floor that survives a session's learning
// storm. Eviction remains oldest-first, but pinnedViewCount now
// touches on read (LRU), so a displayed video's floor is never
// the eviction candidate.
const VIEW_COUNT_PINS_MAX = 5000;
const viewCountPins = new Map<string, number>();
let viewCountPinsLoadStarted = false;

function persistViewCountPins(): void {
  while (viewCountPins.size > VIEW_COUNT_PINS_MAX) {
    const oldest = viewCountPins.keys().next().value;
    if (oldest === undefined) break;
    viewCountPins.delete(oldest);
  }
  const snapshot: Record<string, number> = {};
  for (const [id, count] of viewCountPins) snapshot[id] = count;
  // SW v119: pins are user data, not a cache — the write goes
  // through the quota rescue so a store full of re-fetchable
  // caches cannot silently drop the floor (the Item 1 defect
  // family).
  void setItemWithQuotaRescue(VIEW_COUNT_PINS_KEY, JSON.stringify(snapshot)).catch(
    () => undefined,
  );
}

// SW v119 (Item 2): synchronous pin seed on web. The async
// AsyncStorage load below lands AFTER the first cards paint, so
// a first paint could still undercut the floor and flip when the
// load (or a revalidation) landed — the v117 re-check's mid-load
// flip. On web the storage IS localStorage, which is synchronous:
// seed the map at module init so the floor exists from the very
// first frame. The async load still runs and merges (native has
// no synchronous store; there the load-completion notification
// below repaints whatever painted early).
try {
  const ls = (globalThis as { localStorage?: Storage }).localStorage;
  if (ls) {
    const raw = ls.getItem(VIEW_COUNT_PINS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [id, value] of Object.entries(parsed)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          viewCountPins.set(id, value);
        }
      }
    }
  }
} catch {
  // No synchronous store (native, node harness): the async load
  // below is the only seed, exactly as before.
}

function loadViewCountPins(): void {
  if (viewCountPinsLoadStarted) return;
  viewCountPinsLoadStarted = true;
  void AsyncStorage.getItem(VIEW_COUNT_PINS_KEY)
    .then((raw) => {
      if (!raw) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      const raised: string[] = [];
      const merged: string[] = [];
      for (const [id, value] of Object.entries(parsed)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
        merged.push(id);
        const prev = viewCountPins.get(id) ?? 0;
        if (value > prev) viewCountPins.set(id, value);
        // Re-apply to any funnel copy seeded before the load
        // landed: raise it to the pin and repaint its cards.
        const hit = metadataCache.get(id);
        if (hit && hit.meta.viewCount != null && hit.meta.viewCount < value) {
          metadataCache.set(id, {
            meta: { ...hit.meta, viewCount: value },
            fetchedAt: hit.fetchedAt,
          });
          raised.push(id);
        }
      }
      // SW v119 (Item 2): notify EVERY merged pin id, not only
      // the funnel-raised ones. A card whose first paint came
      // from its own snapshot while the funnel held no copy (and
      // the pin load had not landed) had no repaint trigger when
      // the floor arrived — it kept the stale figure until an
      // unrelated refresh, which is why one surface could sit a
      // full step below another that had already converged. The
      // builders re-read the pin at paint time, so notifying the
      // id is enough to converge the card.
      notifyMetadataUpdated([...new Set([...raised, ...merged])]);
    })
    .catch(() => undefined);
}

// Kick the pin load at module init: the module is imported at
// app startup, so the pins are in memory long before any card
// can paint — a reload then applies the floor from its very
// first seed, not a tick later.
loadViewCountPins();

/**
 * The durable view-count floor for a video (SW v117, Item 3):
 * the highest recorded viewCount this device has EVER served
 * for it, or null when never served. Card builders floor their
 * displayed count with this at PAINT time — the funnel pinning
 * above only governs copies that pass through the funnel, but a
 * card's first paint can come from its own uploads-cache /
 * search-cache snapshot while the funnel holds no copy yet, and
 * those snapshots alternate between loads (the API's statistics
 * pipeline serves older figures from later requests), which is
 * how the v116 re-check still watched an SGPC card cycle
 * 6.13 ↔ 6.18 lakh and a small card flip 402 → 582 mid-load.
 * Flooring at the display choke point makes the highest served
 * figure win on every surface, every load.
 */
export function pinnedViewCount(youtubeVideoId: string): number | null {
  loadViewCountPins();
  const value = viewCountPins.get(youtubeVideoId);
  if (value == null) return null;
  // SW v119 (Item 2): LRU touch — a video whose floor is being
  // READ (a card is painting it right now) is by definition in
  // the working set; move it to the newest position so the
  // cap's oldest-first eviction can never drop a displayed
  // video's floor mid-session.
  if (viewCountPins.keys().next().value !== youtubeVideoId) {
    viewCountPins.delete(youtubeVideoId);
    viewCountPins.set(youtubeVideoId, value);
  }
  return value;
}

/** Seed/refresh the shared cache with metadata obtained elsewhere. */
export function noteVideosMetadata(metas: YouTubeVideoMetadata[]): void {
  noteVideosMetadataAt(metas, Date.now());
}

/**
 * Seed the shared cache with metadata whose REAL fetch moment is
 * known (SW v111, #41/#45): a disk-cache hit (channelCache live
 * lists) re-enters the funnel with its true age, so the funnel's
 * TTL gates judge it exactly as if the fetch had happened in this
 * process — a 10-second-old disk copy is a current live count, an
 * 8-minute-old one is stale and reads as absent. Stamping `now`
 * for an old copy would resurrect the stale-paint bug v110 fixed.
 */
export function noteVideosMetadataAt(metas: YouTubeVideoMetadata[], fetchedAt: number): void {
  if (metas.length === 0) return;
  loadViewCountPins();
  const updated: string[] = [];
  for (const meta of metas) {
    // SW v116 (#7 remainder): learn the durable pin from EVERY
    // snapshot the app sees, BEFORE the displacement rule below
    // can drop the seed. The v115 order consulted the pin only
    // for seeds that DISPLACED the funnel entry — an older-fetched
    // snapshot carrying a HIGHER figure (a disk page written
    // before the API's statistics pipeline lagged) was skipped by
    // the age rule before the pin ever learned its figure, so
    // whether a load ended on the higher or lower figure depended
    // on which cache served first: the re-check's reload
    // alternation (78.9K ↔ 79K) exactly. A figure the API once
    // reported is a figure the app may floor at forever — counts
    // only grow — regardless of the seed's fetch stamp.
    if (meta.viewCount != null) {
      const pin = viewCountPins.get(meta.youtubeVideoId) ?? 0;
      if (meta.viewCount > pin) {
        viewCountPins.set(meta.youtubeVideoId, meta.viewCount);
        persistViewCountPins();
      }
    }
    // Never let an older seed displace a fresher funnel entry.
    const existing = metadataCache.get(meta.youtubeVideoId);
    if (existing && existing.fetchedAt >= fetchedAt) {
      // The seed is dropped, but the pin it raised (or an earlier
      // one) may sit above the held copy's figure — raise the
      // held copy in place so the dropped seed still converges
      // every surface on the highest figure ever seen.
      const pin = viewCountPins.get(meta.youtubeVideoId) ?? null;
      if (
        pin != null &&
        existing.meta.viewCount != null &&
        existing.meta.viewCount < pin
      ) {
        metadataCache.set(meta.youtubeVideoId, {
          meta: { ...existing.meta, viewCount: pin },
          fetchedAt: existing.fetchedAt,
        });
        updated.push(meta.youtubeVideoId);
      }
      continue;
    }
    // SW v115 (#7): the DURABLE pin joins the v114 funnel pin —
    // the highest figure ever served for this video, in this
    // process or any previous one (persisted), is the floor.
    const durablePin = viewCountPins.get(meta.youtubeVideoId) ?? null;
    const pinRaised =
      durablePin != null && meta.viewCount != null && meta.viewCount < durablePin
        ? { ...meta, viewCount: durablePin }
        : meta;
    // COUNT MONOTONICITY (SW v114, TV-test re-check): a recorded
    // view count only ever grows on YouTube, but the API's own
    // statistics pipeline serves older snapshots from later
    // requests — a background refresh stamped "now" could carry a
    // SMALLER figure than the copy already served (the re-check
    // watched a Nanded card go 71.9K → 68.9K → 73.7K across Home
    // refreshes). The fetchedAt stamp is the local fetch moment,
    // not the data's vintage, so the age rule above cannot catch
    // it. Rule: within this cache's life, a video's viewCount
    // never moves backwards — the incoming copy lands whole
    // (title, live state, duration, and concurrentViewers, which
    // legitimately falls and is EXEMPT), but its viewCount is
    // pinned to the highest figure the funnel has ever held.
    const pinned =
      existing &&
      existing.meta.viewCount != null &&
      pinRaised.viewCount != null &&
      pinRaised.viewCount < existing.meta.viewCount
        ? { ...pinRaised, viewCount: existing.meta.viewCount }
        : pinRaised;
    // DESCRIPTION PRESERVATION (SW v129, egress cut 3): the
    // catalogue's LIST legs (uploads pages, live discovery,
    // search recall) no longer select the description column, so
    // their entries arrive with an empty description. A video's
    // description never legitimately becomes empty, so — exactly
    // like the view-count pin above — an empty incoming
    // description never erases a known one; the detail legs
    // (metas-by-ids, the API) still refresh it whenever they
    // serve a fresher copy.
    const carried =
      existing && !pinned.description && existing.meta.description
        ? { ...pinned, description: existing.meta.description }
        : pinned;
    // Delete-then-set keeps Map iteration order = insertion order,
    // so the eviction below really drops the OLDEST entry.
    metadataCache.delete(meta.youtubeVideoId);
    metadataCache.set(meta.youtubeVideoId, { meta: carried, fetchedAt });
    updated.push(meta.youtubeVideoId);
  }
  while (metadataCache.size > META_CACHE_MAX_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest === undefined) break;
    metadataCache.delete(oldest);
  }
  notifyMetadataUpdated(updated);
}

/**
 * DB-FIRST METADATA (SW v127, Phase 2 held piece): ask the
 * server catalogue mirror (lib/catalogueDb) for these ids
 * before any YouTube API call is spent. The mirror is refreshed
 * server-side on a fixed cadence, so an id it can answer costs
 * ZERO shared API quota no matter how many users ask. Returns
 * null when the mirror has no usable answer at all (tables
 * absent/empty, query failed — the sync is not live yet), in
 * which case the caller runs the API path for every id, exactly
 * as before this leg existed. Ids the mirror holds but judges
 * stale (isCatalogueEntryUsable) are likewise left to the API.
 * Served copies pass through the funnel first (seeded at the
 * row's TRUE fetch age), so the figure a caller receives is the
 * funnel's one freshness base, never a divergent DB snapshot.
 */
async function fetchCatalogueMetasForFunnel(
  youtubeVideoIds: string[],
  options?: { full?: boolean },
): Promise<Map<string, YouTubeVideoMetadata> | null> {
  let entries: Map<string, CatalogueMetaEntry> | null;
  try {
    // SW v151 (egress fix 2): the batch funnel leg reads the
    // LIST columns (no description — no list surface renders
    // one, and the merge rule in noteVideosMetadataAt never
    // lets the resulting empty description erase a known one).
    // Only the single-video caller below passes full: Watch's
    // description box reads this path, so its ONE id keeps the
    // full columns and its real description.
    entries = await fetchCatalogueMetasByIds(
      youtubeVideoIds,
      options?.full ? { columns: 'full' } : undefined,
    );
  } catch {
    return null;
  }
  if (!entries) return null;
  const now = Date.now();
  const out = new Map<string, YouTubeVideoMetadata>();
  for (const [id, entry] of entries) {
    if (!isCatalogueEntryUsable(entry, now)) continue;
    noteVideosMetadataAt([entry.meta], entry.fetchedAtMs);
    out.set(id, peekCachedMetadata(id)?.meta ?? entry.meta);
  }
  return out;
}

/**
 * Fetch metadata for one video. Returns null when the API reports no such
 * video (invalid / private / deleted) — callers must treat that as a
 * validation failure, not substitute placeholder data.
 */
export async function fetchVideoMetadata(
  youtubeVideoId: string,
  fetchImpl: typeof fetch = fetch,
  options?: { bypassCache?: boolean },
): Promise<YouTubeVideoMetadata | null> {
  if (!options?.bypassCache) {
    const cached = freshCachedMetadata(youtubeVideoId);
    if (cached) return cached;
    // SW v127: DB-first (see fetchCatalogueMetasForFunnel). A
    // bypassCache caller demands a real API answer and skips
    // this leg along with the funnel read.
    // SW v151: full columns for this one id — this is Watch's
    // single-video path and its description box reads the
    // result (see fetchCatalogueMetasForFunnel).
    const dbMetas = await fetchCatalogueMetasForFunnel([youtubeVideoId], { full: true });
    const dbMeta = dbMetas?.get(youtubeVideoId);
    if (dbMeta) return dbMeta;
  }
  const data = await apiGet<VideosListResponse>(
    `videos?part=${VIDEO_PARTS}&id=${encodeURIComponent(youtubeVideoId)}`,
    fetchImpl,
  );
  const item = data.items?.[0];
  const meta = item ? toVideoMetadata(item) : null;
  if (meta) noteVideosMetadata([meta]);
  return meta;
}

/** Batch metadata fetch (one API call for up to 50 ids). Missing ids are omitted. */
export async function fetchVideosMetadata(
  youtubeVideoIds: string[],
  fetchImpl: typeof fetch = fetch,
  options?: { bypassCache?: boolean },
): Promise<YouTubeVideoMetadata[]> {
  if (youtubeVideoIds.length === 0) return [];
  const byId = new Map<string, YouTubeVideoMetadata>();
  const toFetch: string[] = [];
  for (const id of youtubeVideoIds) {
    // SW v115: bypassCache skips the funnel READ (the result
    // still seeds the funnel) — the live-state contradiction
    // refetch below and the surfaces' live-count refreshes use
    // it when a funnel copy is known to contradict ground truth
    // (a copy fetched before a broadcast went live carries the
    // 5-minute recorded TTL and would otherwise be served as
    // "fresh" long after the stream started).
    const cached = options?.bypassCache ? null : freshCachedMetadata(id);
    if (cached) byId.set(id, cached);
    else toFetch.push(id);
  }
  // SW v127: DB-first — ids the server catalogue mirror can
  // answer never reach the YouTube API; ids it cannot (absent,
  // stale, or the mirror not live yet) fall through to the API
  // chunks below, exactly as before. bypassCache skips the DB
  // leg too (see fetchVideoMetadata).
  let apiIds = toFetch;
  if (!options?.bypassCache && toFetch.length > 0) {
    const dbMetas = await fetchCatalogueMetasForFunnel(toFetch);
    if (dbMetas && dbMetas.size > 0) {
      for (const [id, meta] of dbMetas) byId.set(id, meta);
      apiIds = toFetch.filter((id) => !dbMetas.has(id));
    }
  }
  const fetched: YouTubeVideoMetadata[] = [];
  for (let i = 0; i < apiIds.length; i += 50) {
    const chunk = apiIds.slice(i, i + 50);
    const data = await apiGet<VideosListResponse>(
      `videos?part=${VIDEO_PARTS}&id=${chunk.map(encodeURIComponent).join(',')}`,
      fetchImpl,
    );
    for (const item of data.items ?? []) fetched.push(toVideoMetadata(item));
  }
  if (fetched.length > 0) noteVideosMetadata(fetched);
  for (const meta of fetched) byId.set(meta.youtubeVideoId, meta);
  // Preserve the caller's ordering (the API does not guarantee it).
  return youtubeVideoIds.map((id) => byId.get(id)).filter((v): v is YouTubeVideoMetadata => Boolean(v));
}

/** Validate an admin-pasted URL/id: parse it, then confirm via the API. */
export async function validateVideoUrlOrId(
  input: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeVideoMetadata | null> {
  const id = parseYouTubeVideoId(input);
  if (!id) return null;
  // A validation must hit the API for real — never answer from cache.
  return fetchVideoMetadata(id, fetchImpl, { bypassCache: true });
}

// ── Channel ──────────────────────────────────────────────────────────

export interface YouTubeChannelInfo {
  channelId: string;
  title: string;
  handle: string | null; // e.g. "@bhaigursharansinghjiofficial"
  description: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  subscriberCount: number | null; // null when the channel hides it
  videoCount: number | null;
  viewCount: number | null;
  uploadsPlaylistId: string | null;
  /** Channel creation date (About tab "Joined …"). Absent from
      cache entries saved before this field existed. */
  publishedAt: string | null;
  /** ISO country code the channel declares (About tab location).
      Absent from cache entries saved before this field existed. */
  country: string | null;
}

interface ChannelsListResponse {
  items?: {
    id: string;
    snippet: {
      title: string;
      description: string;
      customUrl?: string;
      publishedAt: string;
      country?: string;
      thumbnails: ThumbnailSet;
    };
    statistics: {
      subscriberCount?: string;
      hiddenSubscriberCount?: boolean;
      videoCount?: string;
      viewCount?: string;
    };
    contentDetails: { relatedPlaylists: { uploads?: string } };
    brandingSettings?: { image?: { bannerExternalUrl?: string; bannerMobileImageUrl?: string } };
  }[];
}

/**
 * Banner display URL (round-2 letterbox fix, verified live against
 * the official channel's real banner on 2026-11-26):
 * bannerExternalUrl serves the full 2560x1440 TV banner, whose actual
 * artwork is only a thin centre band — the rest is background pattern,
 * so rendering it directly leaves big empty bands above/below the art
 * (screenshot cur-3). The API no longer returns bannerMobileImageUrl,
 * but the yt3.googleusercontent.com URL accepts YouTube's own banner
 * crop parameters: appending
 * "=w1546-fcrop64=1,00005a57ffffa5a8-k-c0xffffffff-no-nd-rj" returns
 * the 1546x256 centre crop containing ONLY the artwork band (the same
 * crop YouTube serves for channel banners). Non-googleusercontent
 * URLs and URLs that already carry parameters pass through unchanged.
 */
export function bannerDisplayUrl(raw: string | null): string | null {
  if (!raw) return null;
  if (!raw.includes('googleusercontent.com') || raw.includes('=')) return raw;
  return `${raw}=w1546-fcrop64=1,00005a57ffffa5a8-k-c0xffffffff-no-nd-rj`;
}

/**
 * SW v138: channel avatars arrive from the API at s800
 * (~130 KB each) but the largest slot that ever renders one is
 * the 88 px channel block — 264 device px at DPR 3. Rewriting
 * the ggpht size token to s288 keeps every render pixel-crisp
 * while cutting each avatar to ~15 KB (measured 2026-12-04: a
 * cold Home load pulled 4 × s800 = 529 KB of avatars alone).
 * Only the exact `=s800` token is rewritten; any other shape is
 * returned untouched.
 */
export function avatarDisplayUrl(raw: string | null): string | null {
  if (!raw) return null;
  return raw.replace('=s800-c', '=s288-c');
}

function toChannelInfo(item: NonNullable<ChannelsListResponse['items']>[number]): YouTubeChannelInfo {
  const stats = item.statistics;
  return {
    channelId: item.id,
    title: item.snippet.title,
    handle: item.snippet.customUrl ?? null,
    description: item.snippet.description,
    avatarUrl: avatarDisplayUrl(bestThumbnail(item.snippet.thumbnails)),
    bannerUrl: bannerDisplayUrl(
      item.brandingSettings?.image?.bannerMobileImageUrl ??
        item.brandingSettings?.image?.bannerExternalUrl ??
        null,
    ),
    subscriberCount:
      stats.hiddenSubscriberCount || stats.subscriberCount == null
        ? null
        : Number(stats.subscriberCount),
    videoCount: stats.videoCount == null ? null : Number(stats.videoCount),
    viewCount: stats.viewCount == null ? null : Number(stats.viewCount),
    uploadsPlaylistId: item.contentDetails.relatedPlaylists.uploads ?? null,
    publishedAt: item.snippet.publishedAt ?? null,
    country: item.snippet.country ?? null,
  };
}

const CHANNEL_PARTS = 'snippet,statistics,contentDetails,brandingSettings';

/** Resolve a channel by its @handle (e.g. the official channel). */
export async function fetchChannelByHandle(
  handle: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeChannelInfo | null> {
  const data = await apiGet<ChannelsListResponse>(
    `channels?part=${CHANNEL_PARTS}&forHandle=${encodeURIComponent(handle)}`,
    fetchImpl,
  );
  const item = data.items?.[0];
  return item ? toChannelInfo(item) : null;
}

/** Fetch a channel by its UC… id. */
export async function fetchChannelById(
  channelId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeChannelInfo | null> {
  const data = await apiGet<ChannelsListResponse>(
    `channels?part=${CHANNEL_PARTS}&id=${encodeURIComponent(channelId)}`,
    fetchImpl,
  );
  const item = data.items?.[0];
  return item ? toChannelInfo(item) : null;
}

/** Fetch several channels in ONE channels.list call (1 unit per 50 ids). */
export async function fetchChannelsByIds(
  channelIds: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeChannelInfo[]> {
  if (channelIds.length === 0) return [];
  const out: YouTubeChannelInfo[] = [];
  for (let i = 0; i < channelIds.length; i += 50) {
    const chunk = channelIds.slice(i, i + 50);
    const data = await apiGet<ChannelsListResponse>(
      `channels?part=${CHANNEL_PARTS}&id=${chunk.map(encodeURIComponent).join(',')}`,
      fetchImpl,
    );
    for (const item of data.items ?? []) out.push(toChannelInfo(item));
  }
  const byId = new Map(out.map((c) => [c.channelId, c]));
  return channelIds.map((id) => byId.get(id)).filter((c): c is YouTubeChannelInfo => Boolean(c));
}

/** Legacy username lookup (channels without a @handle). May return null. */
export async function fetchChannelByUsername(
  username: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeChannelInfo | null> {
  const data = await apiGet<ChannelsListResponse>(
    `channels?part=${CHANNEL_PARTS}&forUsername=${encodeURIComponent(username)}`,
    fetchImpl,
  );
  const item = data.items?.[0];
  return item ? toChannelInfo(item) : null;
}

// ── Admin channel input parsing ──────────────────────────────────────

export type ChannelInputRef =
  | { kind: 'id'; value: string }
  | { kind: 'handle'; value: string }
  | { kind: 'username'; value: string };

/**
 * Parse what an admin pasted into the Channels panel: a UC… channel id,
 * an @handle (with or without the @), or a youtube.com URL —
 * /channel/UC…, /@handle, /c/<name> or /user/<name>. Returns null when
 * the input is none of those (the panel then says so, honestly).
 */
export function parseChannelInput(input: string): ChannelInputRef | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^UC[A-Za-z0-9_-]{22}$/.test(trimmed)) return { kind: 'id', value: trimmed };
  if (/^@[A-Za-z0-9._-]{3,30}$/.test(trimmed)) return { kind: 'handle', value: trimmed };
  const urlMatch = trimmed.match(
    /(?:youtube\.com|www\.youtube\.com|m\.youtube\.com)\/(?:channel\/(UC[A-Za-z0-9_-]{22})|(@[A-Za-z0-9._-]{3,30})|c\/([A-Za-z0-9._-]{1,60})|user\/([A-Za-z0-9._-]{1,60}))/i,
  );
  if (urlMatch) {
    if (urlMatch[1]) return { kind: 'id', value: urlMatch[1] };
    if (urlMatch[2]) return { kind: 'handle', value: urlMatch[2] };
    return { kind: 'username', value: urlMatch[3] ?? urlMatch[4] };
  }
  // A bare handle typed without the @ (letters/dots/underscores only).
  if (/^[A-Za-z0-9._-]{3,30}$/.test(trimmed)) return { kind: 'handle', value: `@${trimmed}` };
  return null;
}

/**
 * Resolve an admin's channel input to REAL API data via channels.list.
 * A /c/<name> or /user/<name> input first tries forUsername; when that
 * legacy lookup finds nothing it falls back to treating the name as a
 * handle. Returns null when YouTube reports no such channel.
 */
export async function resolveChannelInput(
  input: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeChannelInfo | null> {
  const ref = parseChannelInput(input);
  if (!ref) return null;
  if (ref.kind === 'id') return fetchChannelById(ref.value, fetchImpl);
  if (ref.kind === 'handle') return fetchChannelByHandle(ref.value, fetchImpl);
  const byUsername = await fetchChannelByUsername(ref.value, fetchImpl).catch(() => null);
  if (byUsername) return byUsername;
  return fetchChannelByHandle(`@${ref.value}`, fetchImpl).catch(() => null);
}

// ── Uploads + search ─────────────────────────────────────────────────

interface PlaylistItemsResponse {
  nextPageToken?: string;
  items?: {
    snippet: { resourceId: { videoId: string } };
  }[];
}

export interface ChannelUploadsPage {
  videos: YouTubeVideoMetadata[];
  nextPageToken: string | null;
}

/** One page of a channel's uploads (newest first), with full metadata. */
export async function fetchChannelUploads(
  uploadsPlaylistId: string,
  pageToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ChannelUploadsPage> {
  const tokenPart = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
  const data = await apiGet<PlaylistItemsResponse>(
    `playlistItems?part=snippet&maxResults=25&playlistId=${encodeURIComponent(uploadsPlaylistId)}${tokenPart}`,
    fetchImpl,
  );
  const ids = (data.items ?? []).map((i) => i.snippet.resourceId.videoId);
  const videos = await fetchVideosMetadata(ids, fetchImpl);
  return { videos, nextPageToken: data.nextPageToken ?? null };
}

interface SearchListResponse {
  items?: {
    id: { videoId?: string };
  }[];
}

async function searchVideoIds(params: string, fetchImpl: typeof fetch): Promise<string[]> {
  const data = await apiGet<SearchListResponse>(
    `search?part=snippet&type=video&maxResults=25&${params}`,
    fetchImpl,
  );
  return (data.items ?? []).map((i) => i.id.videoId).filter((v): v is string => Boolean(v));
}

export interface ChannelSearchPage {
  videos: YouTubeVideoMetadata[];
  nextPageToken: string | null;
}

interface SearchPageResponse {
  items?: { id: { videoId?: string } }[];
  nextPageToken?: string;
}

/**
 * One page of search WITHIN one channel, with the continuation
 * token (searchChannelVideos below hides it). Powers the Home
 * topic chips: YouTube's own index finds a topic across the
 * channel's whole history in ONE search call, where scanning the
 * uploads playlist page-by-page needed ~57 pages / 114 calls /
 * ~24 s for a sparse topic like Simran (measured headlessly,
 * 27 Nov 2026). search.list draws on its own 100/day bucket
 * (post-June-2026 quota rules) — callers cache page 1 and page
 * deliberately, never per keystroke.
 */
export async function searchChannelVideoPage(
  channelId: string,
  query: string,
  pageToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ChannelSearchPage> {
  const tokenPart = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
  const data = await apiGet<SearchPageResponse>(
    `search?part=snippet&type=video&maxResults=25&channelId=${encodeURIComponent(channelId)}&q=${encodeURIComponent(query)}&order=relevance${tokenPart}`,
    fetchImpl,
  );
  const ids = (data.items ?? []).map((i) => i.id.videoId).filter((v): v is string => Boolean(v));
  const videos = await fetchVideosMetadata(ids, fetchImpl);
  return { videos, nextPageToken: data.nextPageToken ?? null };
}

/** Search WITHIN one channel (the official channel), API relevance order. */
export async function searchChannelVideos(
  channelId: string,
  query: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeVideoMetadata[]> {
  const ids = await searchVideoIds(
    `channelId=${encodeURIComponent(channelId)}&q=${encodeURIComponent(query)}&order=relevance`,
    fetchImpl,
  );
  return fetchVideosMetadata(ids, fetchImpl);
}

/**
 * A channel's genuinely live-now and scheduled-upcoming broadcasts, as
 * reported by YouTube itself (eventType search). This describes real
 * YouTube broadcasts of the channel — it is NOT this app's Samagam
 * session state, which uses its own UPCOMING / NOW PLAYING / COMPLETED
 * labels.
 */
export async function fetchChannelLiveAndUpcoming(
  channelId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YouTubeVideoMetadata[]> {
  // SW v116 (Item 2): live discovery runs TWO legs in parallel.
  // The search.list leg (below) is precise, but search.list has
  // its OWN 100-queries/day bucket PER PROJECT, shared by every
  // user of the shipped keys — measured live on 2026-11-30 ~23:00
  // IST: all four pool projects returned HTTP 429, so the search
  // leg rejected wholesale and live discovery produced NOTHING
  // for any channel whose stream was not already sitting in an
  // uploads page as state 'live' (only the 24/7 SGPC Audio stream
  // qualified — the one card that ever showed a number). The new
  // UPLOADS leg costs only general-bucket units (playlistItems +
  // videos.list): a channel's live/upcoming streams are its most
  // recent uploads, and the first uploads page enriched through
  // the funnel carries their true state AND concurrentViewers.
  // When search is exhausted the uploads leg alone answers; when
  // both run, their results union.
  // SW v117 (Item 2): the uploads leg scans TWO pages (50
  // uploads). A long-running stream on a prolific channel —
  // SGPC's audio stream is the standing example — falls off the
  // first page within a day of uploads, and with the search leg
  // quota-dead the leg then reported the channel as not live at
  // all. Two pages cost one extra playlistItems + one batched
  // videos.list (general bucket) per discovery, and discovery
  // itself is cached/revalidated, not per-render.
  const uploadsPlaylistId = `UU${channelId.slice(2)}`;
  const uploadsLeg = (async (): Promise<YouTubeVideoMetadata[]> => {
    const first = await fetchChannelUploads(uploadsPlaylistId, undefined, fetchImpl);
    let videos = first.videos;
    if (first.nextPageToken) {
      const second = await fetchChannelUploads(
        uploadsPlaylistId,
        first.nextPageToken,
        fetchImpl,
      ).catch(() => null);
      if (second) videos = [...videos, ...second.videos];
    }
    return videos.filter((v) => v.liveBroadcastContent !== 'none');
  })().catch(() => [] as YouTubeVideoMetadata[]);
  let liveIds: string[];
  let upcomingIds: string[];
  try {
    [liveIds, upcomingIds] = await Promise.all([
      searchVideoIds(`channelId=${encodeURIComponent(channelId)}&eventType=live`, fetchImpl),
      searchVideoIds(`channelId=${encodeURIComponent(channelId)}&eventType=upcoming`, fetchImpl),
    ]);
  } catch (searchError) {
    const uploadsMetas = await uploadsLeg;
    if (uploadsMetas.length > 0) return uploadsMetas;
    throw searchError;
  }
  const ids = [...liveIds, ...upcomingIds.filter((id) => !liveIds.includes(id))];
  const metas = await fetchVideosMetadata(ids, fetchImpl);
  // SW v115 (#41/45 — the Subscriptions split): search.list
  // membership is GROUND TRUTH for broadcast state — an id the
  // eventType=live search just returned IS live. But the
  // enrichment above can serve a funnel copy fetched BEFORE the
  // broadcast started (state 'none', concurrentViewers null),
  // which the funnel trusts for the 5-minute recorded TTL. The
  // poisoned result then flowed into getLiveCached's 10-minute
  // disk cache, and surfaces keyed on the meta's own state
  // (Subscriptions' live map) never included the id at all — the
  // channel's live card sat on bare "Live now" forever while a
  // channel whose funnel copy happened to be genuine showed its
  // number from t=0. Any id whose served meta CONTRADICTS its
  // search membership (or is missing) is refetched with the
  // funnel read bypassed — one batched videos.list call, no
  // extra search.list — and the refetched copy wins.
  const liveSet = new Set(liveIds);
  const upcomingSet = new Set(upcomingIds);
  const byId = new Map(metas.map((m) => [m.youtubeVideoId, m]));
  const contradicted = ids.filter((id) => {
    const meta = byId.get(id);
    if (!meta) return true;
    if (liveSet.has(id)) {
      return meta.liveBroadcastContent !== 'live' || meta.concurrentViewers == null;
    }
    if (upcomingSet.has(id)) {
      return meta.liveBroadcastContent === 'none';
    }
    return false;
  });
  let resolved: YouTubeVideoMetadata[];
  if (contradicted.length === 0) {
    resolved = metas;
  } else {
    const refetched = await fetchVideosMetadata(contradicted, fetchImpl, {
      bypassCache: true,
    }).catch(() => [] as YouTubeVideoMetadata[]);
    if (refetched.length === 0) {
      resolved = metas;
    } else {
      const freshById = new Map(refetched.map((m) => [m.youtubeVideoId, m]));
      resolved = ids
        .map((id) => freshById.get(id) ?? byId.get(id))
        .filter((v): v is YouTubeVideoMetadata => Boolean(v));
    }
  }
  // SW v116 (Item 2): union the uploads leg in. Its copies come
  // from a just-fetched uploads page, so for a stream the search
  // enrichment served stale ('none', or live without a count) the
  // uploads copy is the fresher truth and wins; a search copy
  // that already carries the live state and count is kept.
  const uploadsMetas = await uploadsLeg;
  if (uploadsMetas.length === 0) return resolved;
  const merged = new Map(resolved.map((m) => [m.youtubeVideoId, m]));
  for (const m of uploadsMetas) {
    const cur = merged.get(m.youtubeVideoId);
    if (
      !cur ||
      (cur.liveBroadcastContent === 'none' && m.liveBroadcastContent !== 'none') ||
      (m.liveBroadcastContent === 'live' &&
        m.concurrentViewers != null &&
        cur.concurrentViewers == null)
    ) {
      merged.set(m.youtubeVideoId, m);
    }
  }
  return [...merged.values()];
}

/**
 * Shorts exclusion heuristic — the SAME rule the search stream uses
 * (src/features/search/youtubeSearch.ts): the Data API has no isShort
 * flag, so a video counts as a Short when its title/description carries
 * "#shorts" or its real duration is 60 seconds or less. The user has
 * banned Shorts from the app entirely, so Subscriptions and Channel
 * uploads filter with this too, not just Search.
 */
export function isShortVideo(meta: YouTubeVideoMetadata): boolean {
  // A live/upcoming broadcast is never a Short (audit fix, 28 Nov
  // 2026): the #shorts tag check used to run FIRST, so a live stream
  // whose description merely contained '#shorts' (channels stuff
  // descriptions with hashtags) was served in the Shorts tab — the
  // audit sweep found a full morning kirtan live stream there. The
  // live check now gates everything.
  if (meta.liveBroadcastContent !== 'none') return false;
  // A KNOWN duration decides: a 3-hour video tagged #shorts is a
  // mis-tagged long video, not a Short.
  if (meta.durationSeconds !== null) {
    return meta.durationSeconds > 0 && meta.durationSeconds <= 60;
  }
  // Duration unknown: fall back to the tag.
  if (meta.title.toLowerCase().includes('#shorts')) return true;
  if (meta.description.toLowerCase().includes('#shorts')) return true;
  return false;
}
