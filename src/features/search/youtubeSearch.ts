/**
 * YouTube Data API v3 leg of search — every active panel channel
 * (the engine fans out per channel; the single-channel helpers keep
 * the official channel as their default for back-compat).
 *
 * QUOTA (see docs/SEARCH.md): search.list costs 100 units per call — by
 * far the most expensive call we make. It is therefore:
 *   - cached per normalized query (10 minutes in memory, 6 hours in
 *     AsyncStorage — search results for a fixed query change slowly,
 *     and every repeat call burns the separate 'Search Queries'
 *     rate-limit metric as well as 100 units);
 *   - only fired by searchAll() on an explicit search, never per keystroke
 *     (suggestions are local + cached titles only);
 *   - de-duplicated while in flight;
 *   - retried exactly once on transient failures (network, timeout,
 *     5xx, and 429 rateLimitExceeded — probing on 2026-11-27 showed
 *     search.list 429s in bursts and recovers within about a minute,
 *     while the 1-unit endpoints stay healthy).
 * channels.list and videos.list cost 1 unit each; playlistItems.list
 * costs 1 unit per page. Those are cached for hours / a day.
 *
 * ERRORS are classified (youtubeError.ts) — never collapsed into one
 * generic failure. When search.list fails, a degraded fallback fuzzy-
 * matches the query over the channel's latest uploads (playlistItems,
 * 1 unit/page) so real channel results can still appear.
 *
 * Shorts exclusion: the Data API exposes no "isShort" flag. We drop any
 * result whose title/description carries "#shorts" or whose real
 * duration (videos.list) is 60 seconds or less. This is a heuristic and
 * is documented as such in docs/SEARCH.md.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { isYouTubeConfigured } from '../../lib/youtube';
import { fetchCatalogueChannelTitles } from '../../lib/catalogueDb';
import { enforceCacheCaps } from '../../lib/quotaPrune';
import {
  noteYouTubeKeyQuotaDead,
  noteYouTubeKeyWorked,
  orderedYouTubeApiKeys,
} from '../../lib/youtubeKeys';
import { OFFICIAL_CHANNEL, uploadsPlaylistId } from './config';
import { getUploadsPageCached } from '../channels/channelCache';
import { DEFAULT_THRESHOLD, rankByTitle, scoreTitle } from './fuzzy';
import { tokenize } from './normalize';
import type { ChannelResult, VideoResult } from './types';
import {
  YouTubeApiError,
  classifyFetchFailure,
  parseYouTubeErrorBody,
  timeoutError,
} from './youtubeError';

const API_BASE = 'https://www.googleapis.com/youtube/v3';
const SEARCH_MEM_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CHANNEL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const TITLES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOADS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// SW v115: :v2: — pre-v115 cached result sets were produced by
// legs that dropped live broadcasts entirely (see the Shorts
// filter note in searchChannelUncached); a cached "Sukhmani"
// set with the live stream filtered out would otherwise be
// re-served for the full 6 h TTL. The bump orphans them.
const SEARCH_CACHE_PREFIX = '@haftawari/yt-search:v2:';
const CHANNEL_CACHE_KEY = '@haftawari/yt-channel:v1';
const TITLES_CACHE_KEY = '@haftawari/yt-titles:v1';
const UPLOADS_CACHE_KEY = '@haftawari/yt-uploads:v1';
const REQUEST_TIMEOUT_MS = 10 * 1000;

function requireKeys(): string[] {
  const keys = orderedYouTubeApiKeys();
  if (keys.length === 0) {
    throw new YouTubeApiError({
      errorClass: 'config',
      retryable: false,
      message: 'YouTube Data API is not configured.',
    });
  }
  return keys;
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * One API GET with a 10s timeout and classified failures. The caller's
 * AbortSignal still wins (thrown as AbortError so the engine can tell
 * "superseded" apart from "failed"); our own timeout surfaces as the
 * retryable 'timeout' class. Error bodies are parsed for the API's
 * machine-readable reason — the status alone is never the whole story.
 */
async function apiGetWithKey<T>(path: string, key: string, signal?: AbortSignal): Promise<T> {
  const separator = path.includes('?') ? '&' : '?';
  const url = `${API_BASE}/${path}${separator}key=${encodeURIComponent(key)}`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw abortError();
    }
    signal.addEventListener?.('abort', onCallerAbort);
  }
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw parseYouTubeErrorBody(response.status, bodyText);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof YouTubeApiError) throw error;
    if (timedOut) throw timeoutError();
    if (signal?.aborted) throw abortError();
    throw classifyFetchFailure(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onCallerAbort);
  }
}

/**
 * Key-pool wrapper: try each configured key in order. A quota failure
 * marks that key dead and moves to the next one (the search bucket is
 * per-project too, so a second project restores search as well). Any
 * other failure surfaces immediately — the retry policy for transient
 * classes lives in withRetry, one layer up.
 */
async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const keys = requireKeys();
  let lastError: unknown = null;
  for (const key of keys) {
    try {
      const result = await apiGetWithKey<T>(path, key, signal);
      noteYouTubeKeyWorked(key);
      return result;
    } catch (error) {
      // Quota AND per-key config/referrer failures move to the next
      // key (audit P1, 28 Nov 2026): a key that is invalid or whose
      // project never enabled the API is just as dead as a quota-
      // exhausted one — surfacing it immediately poisoned the whole
      // pool whenever such a key sat ahead of the working key.
      if (
        error instanceof YouTubeApiError &&
        (error.errorClass === 'quota' ||
          error.errorClass === 'config' ||
          error.errorClass === 'referrer')
      ) {
        noteYouTubeKeyQuotaDead(key);
        lastError = error;
        continue;
      }
      // Transient classes (APK v3 item 6, user report 30 Nov 2026):
      // a rate-limit BURST, a network drop, a timeout or a 5xx on
      // ONE key used to throw immediately — withRetry then retried
      // the SAME first key, so the user's first search died with
      // the "YouTube limit may be reached" screen while three other
      // projects' buckets sat idle (Retry a second later worked).
      // Retryable errors now fail over to the next key too, WITHOUT
      // marking this key dead (a burst is per-minute, not per-day).
      // Only when the whole pool is exhausted does the last error
      // surface, and withRetry still gets its one pool-wide retry.
      if (error instanceof YouTubeApiError && error.retryable) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener?.('abort', onAbort);
  });
}

/**
 * Exactly ONE automatic retry, and only for transient classes
 * (network, timeout, 5xx, 429 rateLimitExceeded). Quota, referrer and
 * config failures are never retried — repeating them only burns quota
 * or hammers a hard limit. The rate-limit pause is longer: probing
 * showed bursts of search.list calls 429 within seconds and recover
 * in about a minute, so an 800ms retry would usually still be inside
 * the burst window.
 */
async function withRetry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof YouTubeApiError && error.retryable) {
      console.warn(
        `[search] YouTube leg failed (${error.errorClass}${error.reason ? `/${error.reason}` : ''}, HTTP ${error.status ?? '—'}); retrying once.`,
      );
      await delay(error.errorClass === 'rateLimit' ? 1500 : 800, signal);
      return run();
    }
    throw error;
  }
}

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
    // Cache is best-effort; a full/blocked store must not fail a search.
  }
}

/** Parse an ISO-8601 duration ("PT2H5M27S") to seconds. */
export function parseIso8601Duration(iso: string): number | null {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!match) return null;
  const [, h, m, s] = match;
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

// ── Official channel card ────────────────────────────────────────────

interface ChannelsResponse {
  items?: {
    id: string;
    snippet: {
      title: string;
      customUrl?: string;
      thumbnails: Record<string, { url: string } | undefined>;
    };
    statistics: { subscriberCount?: string; videoCount?: string };
  }[];
}

/** A panel channel's identity for matching (table-driven, migration 0003). */
export interface ChannelIdentity {
  id: string;
  title: string;
  handle: string;
  aliases: readonly string[];
}

/**
 * Decide — locally, at zero quota cost — whether the query names a
 * channel (full name, alias, handle, or acronym like "bgsj").
 */
export function matchChannel(
  queryText: string,
  channel: ChannelIdentity,
): { score: number; kind: ChannelResult['matchKind']; viaName: boolean } | null {
  // The channel card needs a stronger signal than a video result:
  // a stray word like "singh" must not summon it.
  const bestOf = (candidates: readonly string[]) => {
    let best: { score: number; kind: ChannelResult['matchKind'] } | null = null;
    for (const candidate of candidates) {
      const { score, kind } = scoreTitle(queryText, candidate);
      if (score >= 0.7 && (!best || score > best.score)) best = { score, kind };
    }
    return best;
  };
  // A channel's own NAME outranks another channel's alias (user,
  // 28 Nov 2026): "amritvela" is a programme alias of the official
  // channel, but the card for that search must be the channel
  // actually NAMED Amritvela. `viaName` tells the engine's card
  // selection to prefer this match over ANY alias match, whatever
  // the raw scores say (an exact alias scores 1.0; a longer real
  // name scores a hair less — the name still wins).
  const byName = bestOf([channel.title, channel.handle.replace(/^@/, '')]);
  if (byName) return { ...byName, viaName: true };
  const byAlias = bestOf(channel.aliases);
  return byAlias ? { ...byAlias, viaName: false } : null;
}

/** Back-compat wrapper: match against the original official channel. */
export function matchOfficialChannel(queryText: string): { score: number; kind: ChannelResult['matchKind'] } | null {
  return matchChannel(queryText, OFFICIAL_CHANNEL);
}

/** Live channel data for ANY panel channel's card (channels.list = 1 unit, cached 6h per channel). */
export async function fetchChannelCard(channelId: string, signal?: AbortSignal): Promise<ChannelResult | null> {
  if (!isYouTubeConfigured) return null;
  const cacheKey = channelId === OFFICIAL_CHANNEL.id ? CHANNEL_CACHE_KEY : `${CHANNEL_CACHE_KEY}:${channelId}`;
  const cached = await readCache<ChannelResult>(cacheKey, CHANNEL_CACHE_TTL_MS);
  if (cached) return cached;

  const data = await apiGet<ChannelsResponse>(
    `channels?part=snippet,statistics&id=${encodeURIComponent(channelId)}`,
    signal,
  );
  const item = data.items?.[0];
  if (!item) return null;
  const thumbs = item.snippet.thumbnails;
  const channel: ChannelResult = {
    kind: 'channel',
    channelId: item.id,
    title: item.snippet.title,
    handle: item.snippet.customUrl ?? '',
    avatarUrl: (thumbs.high ?? thumbs.medium ?? thumbs.default)?.url ?? null,
    subscriberCount: item.statistics.subscriberCount ? Number(item.statistics.subscriberCount) : null,
    videoCount: item.statistics.videoCount ? Number(item.statistics.videoCount) : null,
    matchKind: 'exact',
    score: 1,
  };
  await writeCache(cacheKey, channel);
  return channel;
}

/** Back-compat wrapper for the original official channel. */
export async function fetchOfficialChannel(signal?: AbortSignal): Promise<ChannelResult | null> {
  const channel = await fetchChannelCard(OFFICIAL_CHANNEL.id, signal);
  return channel ? { ...channel, handle: channel.handle || OFFICIAL_CHANNEL.handle } : null;
}

// ── Channel-scoped video search ──────────────────────────────────────

interface SearchResponse {
  items?: {
    id: { videoId: string };
    snippet: {
      title: string;
      description: string;
      channelId: string;
      channelTitle: string;
      publishedAt: string;
      liveBroadcastContent: 'none' | 'live' | 'upcoming';
      thumbnails: Record<string, { url: string } | undefined>;
    };
  }[];
}

interface VideosDetailsResponse {
  items?: { id: string; contentDetails: { duration: string } }[];
}

const inFlight = new Map<string, Promise<VideoResult[]>>();
const memCache = new Map<string, { fetchedAt: number; value: VideoResult[] }>();

async function searchChannelUncached(channelId: string, queryText: string, signal?: AbortSignal): Promise<VideoResult[]> {
  const params = new URLSearchParams({
    part: 'snippet',
    channelId,
    q: queryText,
    type: 'video',
    maxResults: '25',
    order: 'relevance',
  });
  const data = await apiGet<SearchResponse>(`search?${params.toString()}`, signal);
  const items = data.items ?? [];
  if (items.length === 0) return [];

  // One videos.list call (1 unit) for real durations → Shorts filter.
  const ids = items.map((item) => item.id.videoId).join(',');
  const details = await apiGet<VideosDetailsResponse>(
    `videos?part=contentDetails&id=${encodeURIComponent(ids)}`,
    signal,
  );
  const durations = new Map<string, number | null>(
    (details.items ?? []).map((item) => [item.id, parseIso8601Duration(item.contentDetails.duration)]),
  );

  const results: VideoResult[] = [];
  for (const item of items) {
    const durationSeconds = durations.get(item.id.videoId) ?? null;
    const taggedShort =
      item.snippet.title.toLowerCase().includes('#shorts') ||
      item.snippet.description.toLowerCase().includes('#shorts');
    // SW v115 (search live results): a live/upcoming broadcast
    // is NEVER a Short — the same rule isShortVideo applies in
    // lib/youtube. This leg (and its three siblings below)
    // applied the duration filter ungated: a live stream's
    // videos.list duration is PT0S, which parses to 0, so EVERY
    // live result was discarded as a "Short" and search lost its
    // live entries (and its Live filter chip, which hides at
    // zero count) entirely. Broadcast state gates the filter
    // now, and a live result's duration is honestly unknown.
    const broadcast = item.snippet.liveBroadcastContent;
    if (
      broadcast === 'none' &&
      (taggedShort || (durationSeconds !== null && durationSeconds <= 60))
    ) {
      continue; // no Shorts, ever
    }
    const thumbs = item.snippet.thumbnails;
    const { score, kind } = scoreTitle(queryText, item.snippet.title);
    results.push({
      kind: 'video',
      source: 'youtube',
      videoRowId: null,
      youtubeVideoId: item.id.videoId,
      title: item.snippet.title,
      thumbnailUrl: (thumbs.high ?? thumbs.medium ?? thumbs.default)?.url ?? null,
      durationSeconds: broadcast === 'live' ? null : durationSeconds,
      publishedAt: item.snippet.publishedAt,
      liveBroadcastContent: broadcast,
      channelId: item.snippet.channelId,
      channelTitle: item.snippet.channelTitle,
      score,
      matchKind: kind,
    });
  }
  return results;
}

/**
 * Channel-scoped search with caching + in-flight de-duping, for ANY
 * panel channel. Failures are NEVER cached (a cached 429 would poison
 * the query for hours) and surface as classified YouTubeApiErrors.
 */
export async function searchChannelVideosFor(channelId: string, queryText: string, signal?: AbortSignal): Promise<VideoResult[]> {
  if (!isYouTubeConfigured) return [];
  const cacheKey = `${SEARCH_CACHE_PREFIX}${channelId}:${queryText.trim().toLowerCase()}`;
  const mem = memCache.get(cacheKey);
  if (mem && Date.now() - mem.fetchedAt < SEARCH_MEM_CACHE_TTL_MS) return mem.value;
  const cached = await readCache<VideoResult[]>(cacheKey, SEARCH_CACHE_TTL_MS);
  if (cached) {
    memCache.set(cacheKey, { fetchedAt: Date.now(), value: cached });
    return cached;
  }

  const existing = inFlight.get(cacheKey);
  if (existing) return existing;

  // The shared fetch runs WITHOUT any one caller's signal (audit
  // P2, 28 Nov 2026): previously the first caller's abort (a screen
  // unmounting, a superseded search) failed every other waiter on
  // the same cache key. apiGet's own 10 s timeout still bounds it.
  void signal;
  const promise = withRetry(() => searchChannelUncached(channelId, queryText, undefined), undefined)
    .then(async (results) => {
      memCache.set(cacheKey, { fetchedAt: Date.now(), value: results });
      await writeCache(cacheKey, results);
      return results;
    })
    .finally(() => inFlight.delete(cacheKey));
  inFlight.set(cacheKey, promise);
  return promise;
}

/** Back-compat wrapper scoped to the original official channel. */
export async function searchChannelVideos(queryText: string, signal?: AbortSignal): Promise<VideoResult[]> {
  return searchChannelVideosFor(OFFICIAL_CHANNEL.id, queryText, signal);
}

// ── Degraded fallback: fuzzy-match the channel's latest uploads ─────

interface UploadItem {
  videoId: string;
  title: string;
  description: string;
  publishedAt: string;
  thumbnailUrl: string | null;
}

interface PlaylistSnippetResponse {
  nextPageToken?: string;
  items?: {
    snippet: {
      title: string;
      description: string;
      publishedAt: string;
      resourceId: { videoId: string };
      thumbnails: Record<string, { url: string } | undefined>;
    };
  }[];
}

interface VideosFullDetailsResponse {
  items?: {
    id: string;
    snippet: { liveBroadcastContent: 'none' | 'live' | 'upcoming' };
    contentDetails: { duration: string };
    statistics?: { viewCount?: string };
  }[];
}

/**
 * One channel's latest ~500 uploads (10 playlistItems pages = 10
 * units), cached 6h per channel. Deepened from ~200 (user report,
 * 28 Nov 2026) so a shabad from a few months back is still findable;
 * the 6h cache makes the extra units a one-off per channel per
 * cache window, not a per-search cost. This is the search engine's
 * raw material: real API data, newest first — NOT a query-matched
 * set on its own.
 */
const uploadsInFlight = new Map<string, Promise<UploadItem[]>>();

async function fetchRecentUploadsFor(channelId: string, signal?: AbortSignal): Promise<UploadItem[]> {
  const cacheKey =
    channelId === OFFICIAL_CHANNEL.id ? UPLOADS_CACHE_KEY : `${UPLOADS_CACHE_KEY}:${channelId}`;
  const cached = await readCache<UploadItem[]>(cacheKey, UPLOADS_CACHE_TTL_MS);
  if (cached) return cached;

  // In-flight dedup (audit P1, 28 Nov 2026): the scan leg and the
  // channel-recent leg can both need this fetch on a cold cache and
  // previously each paid the full 10 playlistItems units. The shared
  // fetch also runs WITHOUT any one caller's AbortSignal — a screen
  // unmounting must not abort the fetch another screen is waiting
  // on (apiGet's own timeout still bounds it).
  void signal;
  const existing = uploadsInFlight.get(cacheKey);
  if (existing) return existing;
  const promise = (async (): Promise<UploadItem[]> => {
    const playlistId = uploadsPlaylistId(channelId);
    const uploads: UploadItem[] = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const tokenPart = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const data = await apiGet<PlaylistSnippetResponse>(
        `playlistItems?part=snippet&playlistId=${playlistId}&maxResults=50${tokenPart}`,
      );
      for (const item of data.items ?? []) {
        const thumbs = item.snippet.thumbnails;
        uploads.push({
          videoId: item.snippet.resourceId.videoId,
          title: item.snippet.title,
          description: item.snippet.description,
          publishedAt: item.snippet.publishedAt,
          thumbnailUrl: (thumbs.high ?? thumbs.medium ?? thumbs.default)?.url ?? null,
        });
      }
      pageToken = data.nextPageToken ?? '';
      if (!pageToken) break;
    }
    await writeCache(cacheKey, uploads);
    return uploads;
  })().finally(() => uploadsInFlight.delete(cacheKey));
  uploadsInFlight.set(cacheKey, promise);
  return promise;
}

/**
 * The channels leg of search (user, 28 Nov 2026 — search runs ONLY
 * over the app's added channels): fuzzy-match the query over the
 * channel's latest ~200 uploads with the engine's OWN scorer and
 * threshold (rankByTitle / DEFAULT_THRESHOLD), then enrich the
 * matches with one videos.list call (durations → Shorts filter,
 * real live state). This used to be only the degraded fallback for
 * the search.list leg; it is now the primary route — no search.list
 * quota is spent at all, and results can only ever come from the
 * app's own channels.
 */
export async function searchUploadsFallbackFor(
  channelId: string,
  queryText: string,
  signal?: AbortSignal,
  channelTerms?: ReadonlySet<string>,
): Promise<VideoResult[]> {
  let uploads: UploadItem[];
  let fetchError: unknown = null;
  try {
    uploads = await fetchRecentUploadsFor(channelId, signal);
  } catch (e) {
    fetchError = e;
    // Cache rescue (fix round 6, #37): the deep uploads fetch
    // dying (quota/network) used to zero this channel's whole leg,
    // collapsing search to the local archive. The app's SWR
    // uploads cache (kept warm by Home/Channel) holds the first
    // page — fuzzy-match over those titles instead of nothing.
    try {
      const page = await getUploadsPageCached(uploadsPlaylistId(channelId));
      uploads = page.videos.map((v) => ({
        videoId: v.youtubeVideoId,
        title: v.title,
        description: '',
        publishedAt: v.publishedAt,
        thumbnailUrl: v.thumbnailUrl,
      }));
    } catch {
      uploads = [];
    }
  }
  // Failure honesty (APK v3 item 6): if the fetch failed AND the
  // cache rescue produced nothing, this leg FAILED — it did not
  // "find no matches". Returning [] here recorded the leg as ok in
  // the engine, so a dead scan silently read as an empty result and
  // the all-failed signal could never fire. Rethrow the classified
  // fetch error so the engine/screen can say so truthfully. (A
  // rescue WITH data still returns results — degraded, not failed.)
  if (fetchError && uploads.length === 0) throw fetchError;
  let ranked = rankByTitle(queryText, uploads, (upload) => upload.title, DEFAULT_THRESHOLD);
  // Channel-intent words ("...Amritvela trust") name the channel the
  // user wants, not words in the video's title. When the caller passes
  // this channel's own name/alias tokens, ALSO rank with those words
  // stripped from the query and keep each video's better score — a
  // title is no longer punished for lacking the channel's name.
  if (channelTerms && channelTerms.size > 0) {
    const stripped = tokenize(queryText).filter((token) => !channelTerms.has(token));
    if (stripped.length >= 2 && stripped.length < tokenize(queryText).length) {
      const strippedRanked = rankByTitle(
        stripped.join(' '),
        uploads,
        (upload) => upload.title,
        DEFAULT_THRESHOLD,
      );
      const byId = new Map(ranked.map((entry) => [entry.item.videoId, entry]));
      for (const entry of strippedRanked) {
        const existing = byId.get(entry.item.videoId);
        if (!existing || entry.score > existing.score) byId.set(entry.item.videoId, entry);
      }
      ranked = [...byId.values()].sort((a, b) => b.score - a.score);
    }
  }
  if (ranked.length === 0) return [];

  const top = ranked.slice(0, 25);
  // SW v116 (Item 4): a channel's CURRENT broadcast can rank below
  // the fuzzy top-25 — dozens of same-titled recordings outscore
  // the one live stream (proven with the real leg: query "SGPC
  // LIVE" returned 25 results, zero live, while the live SGPC
  // Audio stream sat at position 2 of the uploads page). The scan
  // is recency-ordered, so the newest uploads are where a live or
  // upcoming broadcast lives: enrich a slice of them in the SAME
  // videos.list call, and any that both fuzzy-matched the query
  // (present in `ranked`) and enrich as live/upcoming are admitted
  // past the cut below. Relevance is unchanged — a broadcast that
  // does not match the query still never appears.
  const topIds = new Set(top.map(({ item }) => item.videoId));
  const rankedById = new Map(ranked.map((entry) => [entry.item.videoId, entry]));
  const liveCandidates = uploads
    .slice(0, 15)
    .filter((u) => !topIds.has(u.videoId) && rankedById.has(u.videoId));
  const ids = [...top.map(({ item }) => item.videoId), ...liveCandidates.map((u) => u.videoId)].join(',');
  // The enrichment call is NOT fatal (fix round 5, #37): the
  // uploads themselves ride the 6h cache, so under total quota
  // death the titles are already in hand — losing every result
  // because the durations call failed reduced search to the Dec
  // 2020 local archive alone. Without details, matches return
  // with unknown durations (the #shorts tag still filters) and
  // no live flag — degraded data, honestly labelled by the
  // screen's banner logic, beats no data.
  const details = await apiGet<VideosFullDetailsResponse>(
    `videos?part=contentDetails,snippet,statistics&id=${encodeURIComponent(ids)}`,
    signal,
  ).catch(() => null);
  const byId = new Map((details?.items ?? []).map((item) => [item.id, item]));

  const results: VideoResult[] = [];
  for (const { item, score, kind } of top) {
    const detail = byId.get(item.videoId);
    const durationSeconds = detail ? parseIso8601Duration(detail.contentDetails.duration) : null;
    const taggedShort =
      item.title.toLowerCase().includes('#shorts') || item.description.toLowerCase().includes('#shorts');
    // SW v115: broadcast state gates the Shorts filter (see
    // searchChannelUncached) — a live stream's PT0S duration
    // used to discard it here too.
    const broadcast = detail?.snippet.liveBroadcastContent ?? 'none';
    if (
      broadcast === 'none' &&
      (taggedShort || (durationSeconds !== null && durationSeconds <= 60))
    ) {
      continue; // no Shorts, ever
    }
    results.push({
      kind: 'video',
      source: 'youtube',
      videoRowId: null,
      youtubeVideoId: item.videoId,
      title: item.title,
      thumbnailUrl: item.thumbnailUrl,
      durationSeconds: broadcast === 'live' ? null : durationSeconds,
      publishedAt: item.publishedAt,
      liveBroadcastContent: broadcast,
      viewCount:
        detail?.statistics?.viewCount != null ? Number(detail.statistics.viewCount) : null,
      score,
      matchKind: kind,
    });
  }
  // SW v116 (Item 4): admit the live candidates the fuzzy cut
  // dropped — same result shape, their own ranked score.
  for (const candidate of liveCandidates) {
    const detail = byId.get(candidate.videoId);
    const broadcast = detail?.snippet.liveBroadcastContent ?? 'none';
    if (broadcast === 'none') continue;
    const entry = rankedById.get(candidate.videoId);
    if (!entry) continue;
    const durationSeconds = detail ? parseIso8601Duration(detail.contentDetails.duration) : null;
    results.push({
      kind: 'video',
      source: 'youtube',
      videoRowId: null,
      youtubeVideoId: candidate.videoId,
      title: candidate.title,
      thumbnailUrl: candidate.thumbnailUrl,
      durationSeconds: broadcast === 'live' ? null : durationSeconds,
      publishedAt: candidate.publishedAt,
      liveBroadcastContent: broadcast,
      viewCount:
        detail?.statistics?.viewCount != null ? Number(detail.statistics.viewCount) : null,
      score: entry.score,
      matchKind: entry.kind,
    });
  }
  return results;
}

/**
 * A channel's most recent uploads as plain results (no query
 * filter) — merged in when the query NAMES the channel (YouTube
 * shows the channel's videos under its card for a channel search).
 * Same enrichment and Shorts filter as the query leg.
 */
export async function fetchChannelRecentResults(
  channelId: string,
  limit = 10,
  signal?: AbortSignal,
): Promise<VideoResult[]> {
  const uploads = await fetchRecentUploadsFor(channelId, signal);
  const top = uploads.slice(0, limit);
  if (top.length === 0) return [];
  const ids = top.map((u) => u.videoId).join(',');
  const details = await apiGet<VideosFullDetailsResponse>(
    `videos?part=contentDetails,snippet&id=${encodeURIComponent(ids)}`,
    signal,
  );
  const byId = new Map((details.items ?? []).map((item) => [item.id, item]));
  const results: VideoResult[] = [];
  for (const item of top) {
    const detail = byId.get(item.videoId);
    const durationSeconds = detail ? parseIso8601Duration(detail.contentDetails.duration) : null;
    const taggedShort =
      item.title.toLowerCase().includes('#shorts') || item.description.toLowerCase().includes('#shorts');
    // SW v115: broadcast state gates the Shorts filter (see
    // searchChannelUncached).
    const broadcast = detail?.snippet.liveBroadcastContent ?? 'none';
    if (
      broadcast === 'none' &&
      (taggedShort || (durationSeconds !== null && durationSeconds <= 60))
    ) {
      continue;
    }
    results.push({
      kind: 'video',
      source: 'youtube',
      videoRowId: null,
      youtubeVideoId: item.videoId,
      title: item.title,
      thumbnailUrl: item.thumbnailUrl,
      durationSeconds: broadcast === 'live' ? null : durationSeconds,
      publishedAt: item.publishedAt,
      liveBroadcastContent: broadcast,
      score: 0.5,
      matchKind: 'fuzzy',
    });
  }
  return results;
}

/**
 * GLOBAL YouTube search, filtered to the app's channels (user's
 * explicit instruction, 28 Nov 2026: "YouTube te search kar, te
 * jede jede channel appa add kite hoye ne unna nu filter karke
 * present kar de"). ONE search.list call per query — YouTube's own
 * index, so a video is findable no matter how old it is (the
 * uploads scan only sees the latest ~500 per channel). Results keep
 * YouTube's relevance order (score decays gently by rank) and are
 * enriched with one videos.list call (duration -> Shorts filter,
 * real live state). Cached like the channel search (10 min memory,
 * 6h storage); failures are never cached. Costs search.list quota
 * (its own daily bucket, per project — the key pool spreads it);
 * when that bucket is gone the engine degrades to the uploads scan.
 */
export async function searchYouTubeGlobalFiltered(
  queryText: string,
  allowedChannelIds: readonly string[],
  signal?: AbortSignal,
): Promise<VideoResult[]> {
  if (!isYouTubeConfigured || allowedChannelIds.length === 0) return [];
  const cacheKey = `${SEARCH_CACHE_PREFIX}global:${queryText.trim().toLowerCase()}`;
  const mem = memCache.get(cacheKey);
  if (mem && Date.now() - mem.fetchedAt < SEARCH_MEM_CACHE_TTL_MS) return mem.value;
  const cached = await readCache<VideoResult[]>(cacheKey, SEARCH_CACHE_TTL_MS);
  if (cached) {
    memCache.set(cacheKey, { fetchedAt: Date.now(), value: cached });
    return cached;
  }
  const existing = inFlight.get(cacheKey);
  if (existing) return existing;

  const allowed = new Set(allowedChannelIds);
  // Shared fetch without a caller signal — see searchChannelVideosFor.
  void signal;
  const promise = withRetry(async () => {
    const params = new URLSearchParams({
      part: 'snippet',
      q: queryText,
      type: 'video',
      maxResults: '50',
      order: 'relevance',
    });
    const data = await apiGet<SearchResponse>(`search?${params.toString()}`, undefined);
    const items = (data.items ?? []).filter((item) => allowed.has(item.snippet.channelId));
    if (items.length === 0) return [] as VideoResult[];

    const ids = items.map((item) => item.id.videoId).join(',');
    const details = await apiGet<VideosFullDetailsResponse>(
      `videos?part=contentDetails,snippet&id=${encodeURIComponent(ids)}`,
      undefined,
    );
    const byId = new Map((details.items ?? []).map((item) => [item.id, item]));

    const results: VideoResult[] = [];
    items.forEach((item, index) => {
      const detail = byId.get(item.id.videoId);
      const durationSeconds = detail ? parseIso8601Duration(detail.contentDetails.duration) : null;
      const taggedShort =
        item.snippet.title.toLowerCase().includes('#shorts') ||
        item.snippet.description.toLowerCase().includes('#shorts');
      // SW v115: broadcast state gates the Shorts filter (see
      // searchChannelUncached) — this is the PRIMARY leg, so its
      // ungated PT0S filter was the main live-result drop.
      const broadcast =
        detail?.snippet.liveBroadcastContent ?? item.snippet.liveBroadcastContent;
      if (
        broadcast === 'none' &&
        (taggedShort || (durationSeconds !== null && durationSeconds <= 60))
      ) {
        return;
      }
      const thumbs = item.snippet.thumbnails;
      results.push({
        kind: 'video',
        source: 'youtube',
        videoRowId: null,
        youtubeVideoId: item.id.videoId,
        title: item.snippet.title,
        thumbnailUrl: (thumbs.high ?? thumbs.medium ?? thumbs.default)?.url ?? null,
        durationSeconds: broadcast === 'live' ? null : durationSeconds,
        publishedAt: item.snippet.publishedAt,
        liveBroadcastContent: broadcast,
        channelId: item.snippet.channelId,
        channelTitle: item.snippet.channelTitle,
        // YouTube's relevance order IS the ranking: start just under
        // an exact-phrase match and decay gently by position.
        score: Math.max(0.9, 0.99 - index * 0.004),
        matchKind: 'phrase',
      });
    });
    return results;
  }, signal)
    .then(async (results) => {
      memCache.set(cacheKey, { fetchedAt: Date.now(), value: results });
      await writeCache(cacheKey, results);
      return results;
    })
    .finally(() => inFlight.delete(cacheKey));
  inFlight.set(cacheKey, promise);
  return promise;
}

/** Back-compat wrapper: the uploads fallback for the official channel. */
export async function searchUploadsFallback(
  queryText: string,
  signal?: AbortSignal,
): Promise<VideoResult[]> {
  return searchUploadsFallbackFor(OFFICIAL_CHANNEL.id, queryText, signal);
}

/** Outcome of the channel video leg: results, or a classified failure. */
export interface YoutubeLegOutcome {
  videos: VideoResult[];
  /** Classified search.list failure, when the leg failed. */
  error: YouTubeApiError | null;
  /** True when `videos` came from the latest-uploads fallback. */
  usedFallback: boolean;
}

/**
 * The channel video leg as the engine consumes it: search.list first
 * (cached, de-duped, one retry on transient failure); on ANY failure,
 * the latest-uploads fuzzy fallback. Throws only on abort — every
 * other failure is reported in the outcome so the screen can show the
 * classified cause instead of a generic banner.
 */
export async function searchChannelVideosWithFallback(
  queryText: string,
  signal?: AbortSignal,
): Promise<YoutubeLegOutcome> {
  if (!isYouTubeConfigured) {
    return {
      videos: [],
      error: new YouTubeApiError({
        errorClass: 'config',
        retryable: false,
        message: 'YouTube Data API is not configured.',
      }),
      usedFallback: false,
    };
  }
  try {
    const videos = await searchChannelVideos(queryText, signal);
    return { videos, error: null, usedFallback: false };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const classified =
      error instanceof YouTubeApiError
        ? error
        : new YouTubeApiError({
            errorClass: 'unknown',
            retryable: false,
            message: error instanceof Error ? error.message : String(error),
          });
    console.warn(
      `[search] Channel search leg failed (${classified.errorClass}${classified.reason ? `/${classified.reason}` : ''}, HTTP ${classified.status ?? '—'}): ${classified.message}`,
    );
    try {
      const fallbackVideos = await searchUploadsFallback(queryText, signal);
      if (fallbackVideos.length > 0) {
        return { videos: fallbackVideos, error: classified, usedFallback: true };
      }
    } catch (fallbackError) {
      if (fallbackError instanceof Error && fallbackError.name === 'AbortError') throw fallbackError;
      console.warn('[search] Uploads fallback also failed; continuing with the archive only.');
    }
    return { videos: [], error: classified, usedFallback: false };
  }
}

// ── Channel titles for suggestions ───────────────────────────────────

interface PlaylistItemsResponse {
  items?: { snippet: { title: string } }[];
}

/**
 * Recent upload titles of ANY panel channel (uploads playlist,
 * playlistItems.list = 1 unit per page), cached 24h. Feeds suggestions
 * only — titles are real API data, never invented.
 */
export async function fetchChannelTitlesFor(channelId: string, signal?: AbortSignal): Promise<string[]> {
  if (!isYouTubeConfigured) return [];
  const cacheKey = channelId === OFFICIAL_CHANNEL.id ? TITLES_CACHE_KEY : `${TITLES_CACHE_KEY}:${channelId}`;
  const cached = await readCache<string[]>(cacheKey, TITLES_CACHE_TTL_MS);
  if (cached) return cached;

  // SW v127: DB-first — when the server catalogue mirror holds
  // this channel, its recent titles serve suggestions and the
  // typo-correction vocabulary at zero API cost (same 24h cache,
  // same #shorts exclusion). The mirror cannot answer → the
  // playlistItems fetch below runs, unchanged.
  const dbTitles = await fetchCatalogueChannelTitles(channelId, 50).catch(() => null);
  if (dbTitles && dbTitles.length > 0) {
    const titles = dbTitles.filter((title) => !title.toLowerCase().includes('#shorts'));
    await writeCache(cacheKey, titles);
    return titles;
  }

  const playlistId = uploadsPlaylistId(channelId);
  const data = await apiGet<PlaylistItemsResponse>(
    `playlistItems?part=snippet&playlistId=${playlistId}&maxResults=50`,
    signal,
  );
  const titles = (data.items ?? [])
    .map((item) => item.snippet.title)
    .filter((title) => !title.toLowerCase().includes('#shorts'));
  await writeCache(cacheKey, titles);
  return titles;
}

/** Back-compat wrapper for the original official channel. */
export async function fetchChannelTitles(signal?: AbortSignal): Promise<string[]> {
  return fetchChannelTitlesFor(OFFICIAL_CHANNEL.id, signal);
}
