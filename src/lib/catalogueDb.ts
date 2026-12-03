/**
 * DB-first catalogue reads (SW v127 — the held Phase 2 piece).
 *
 * The server-side catalogue sync (migration 0020 V2 + the GitHub
 * Actions fetcher in scripts/catalogue-sync/) mirrors the 9
 * registry channels' YouTube catalogue into Supabase:
 * public.catalogue_channels / public.catalogue_videos, refreshed
 * on a fixed cadence (live sweep every 15 min, catalogue sweep
 * every 6 h) from ONE server-side API project. When that mirror
 * is populated, catalogue reads in the app come from these tables
 * (anon key, SELECT-only RLS) instead of every user's device
 * calling the YouTube Data API with the shared shipped keys.
 *
 * FALLBACK CONTRACT — the heart of this module: the sync is NOT
 * live yet (the migration paste + GitHub secrets are the user's
 * steps), so today these tables may not even EXIST. Every helper
 * here therefore returns null on ANY problem — relation missing
 * (PostgREST 404 / 42P01), empty tables, RLS denial, network
 * failure, timeout — and every caller treats null as "the DB has
 * no usable answer" and runs today's direct-API path wholesale
 * for that surface, exactly as before this module existed. No
 * helper ever throws, and no failure is ever user-visible.
 *
 * Freshness (each row carries the sync's own fetched_at stamp):
 *  - recorded metadata/uploads are usable for 6 h (the catalogue
 *    sweep cadence; page-1 rows are in fact re-stamped every
 *    15 min by the live sweep while the sync is alive);
 *  - a row claiming 'live' is trusted for 30 min (two missed
 *    live sweeps mean the claim is more likely a stream that
 *    ended than a stream still running);
 *  - live DISCOVERY is authoritative only while the channel's
 *    newest row is ≤ 20 min old (live sweep 15 min + slack) —
 *    including the authoritative EMPTY answer ("nothing live"),
 *    which is the common case and the biggest quota saving.
 */

import { supabase } from './supabase';
import type { YouTubeVideoMetadata } from './youtube';

// ── Row shapes — EXACTLY migration 0020's columns ────────────────

export interface CatalogueVideoRow {
  youtube_video_id: string;
  channel_id: string | null;
  title: string | null;
  description: string | null;
  thumbnail_url: string | null;
  published_at: string | null;
  duration_seconds: number | string | null;
  view_count: number | string | null;
  like_count: number | string | null;
  live_broadcast_content: string;
  live_scheduled_start_at: string | null;
  live_actual_start_at: string | null;
  live_actual_end_at: string | null;
  concurrent_viewers: number | string | null;
  embeddable: boolean | null;
  unavailable: boolean;
  fetched_at: string;
}

export interface CatalogueChannelRow {
  youtube_channel_id: string;
  title: string;
  handle: string | null;
  avatar_url: string | null;
  uploads_playlist_id: string | null;
  subscriber_count: number | string | null;
  video_count: number | string | null;
  is_active: boolean;
  fetched_at: string;
}

/** A catalogue row converted to the app's metadata shape, with
 *  the row's true fetch stamp kept alongside (callers seed the
 *  shared funnel at the true age, never at "now"). */
export interface CatalogueMetaEntry {
  meta: YouTubeVideoMetadata;
  fetchedAtMs: number;
}

const VIDEO_COLUMNS =
  'youtube_video_id,channel_id,title,description,thumbnail_url,published_at,' +
  'duration_seconds,view_count,like_count,live_broadcast_content,' +
  'live_scheduled_start_at,live_actual_start_at,live_actual_end_at,' +
  'concurrent_viewers,embeddable,unavailable,fetched_at';

/**
 * SW v129 (egress cut 3): the LIST legs (uploads pages, live
 * discovery, search recall, channel recents) select WITHOUT
 * `description` — a full video description is the catalogue's
 * fat column (~2 KB/row) and no list surface displays it.
 * Entries built from these legs carry `description: ''`; the
 * metadata funnel's merge rule (lib/youtube.ts) never lets an
 * empty description erase a known one, and the ONE leg that
 * feeds detail surfaces — fetchCatalogueMetasByIds (Watch /
 * metadata funnel) — keeps the full VIDEO_COLUMNS above.
 */
const VIDEO_LIST_COLUMNS =
  'youtube_video_id,channel_id,title,thumbnail_url,published_at,' +
  'duration_seconds,view_count,like_count,live_broadcast_content,' +
  'live_scheduled_start_at,live_actual_start_at,live_actual_end_at,' +
  'concurrent_viewers,embeddable,unavailable,fetched_at';

const QUERY_TIMEOUT_MS = 8_000;

/** Recorded catalogue data is usable for one catalogue-sweep
 *  cycle (6 h) past its fetch stamp. */
export const CATALOGUE_META_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** A 'live' claim is trusted for two live-sweep cycles. */
export const CATALOGUE_LIVE_META_MAX_AGE_MS = 30 * 60 * 1000;
/** Live discovery is authoritative while the channel's newest
 *  catalogue row is within one live sweep + slack. */
export const CATALOGUE_LIVE_AUTHORITY_MS = 20 * 60 * 1000;
/** An uploads page-1 answer is usable while the channel's rows
 *  are within one catalogue-sweep cycle. */
export const CATALOGUE_UPLOADS_FRESH_MS = 6 * 60 * 60 * 1000;

// ── Availability probe ───────────────────────────────────────────
// One cheap head-count query decides whether the mirror exists
// and holds anything at all. The verdict is cached (10 min when
// positive, 5 min when negative) so a missing table costs the app
// ONE failed PostgREST call per 5 minutes, never one per read —
// and so an app session that is already open picks the mirror up
// shortly after the sync's first run lands, with no restart.

const PROBE_OK_MS = 10 * 60 * 1000;
const PROBE_FAIL_MS = 5 * 60 * 1000;
let probe: { at: number; ready: boolean } | null = null;

function markUnavailable(): void {
  probe = { at: Date.now(), ready: false };
}

interface QueryResult<T> {
  data: T | null;
  error: unknown;
  count: number | null;
}

/** Run a PostgREST builder with a hard timeout; an error result
 *  (never a throw, never a hang) on timeout/abort, so a stalled
 *  PostgREST can never wedge a screen behind this module. The
 *  builder is typed as an opaque thenable: the app's Supabase
 *  client is deliberately untyped (row shapes live in this
 *  module), and the awaited response is normalized here. */
async function runQuery<T>(
  build: (signal: AbortSignal) => PromiseLike<unknown>,
  callerSignal?: AbortSignal,
): Promise<QueryResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUERY_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener?.('abort', onCallerAbort);
  }
  try {
    const res = (await build(controller.signal)) as {
      data: unknown;
      error: unknown;
      count?: number | null;
    };
    return {
      data: (res.data as T | null) ?? null,
      error: res.error ?? null,
      count: res.count ?? null,
    };
  } catch (error) {
    return { data: null, error, count: null };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener?.('abort', onCallerAbort);
  }
}

export async function catalogueReady(): Promise<boolean> {
  if (!supabase) return false;
  if (probe && Date.now() - probe.at < (probe.ready ? PROBE_OK_MS : PROBE_FAIL_MS)) {
    return probe.ready;
  }
  const { count, error } = await runQuery<unknown>((signal) =>
    supabase!
      .from('catalogue_videos')
      .select('youtube_video_id', { count: 'exact', head: true })
      .abortSignal(signal),
  );
  const ready = !error && (count ?? 0) > 0;
  probe = { at: Date.now(), ready };
  return ready;
}

// ── Conversion ───────────────────────────────────────────────────

function toNum(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Seconds → the ISO-8601 duration shape lib/format parses
 *  (round-trips through parseIso8601Duration exactly). */
function secondsToIso8601(totalSeconds: number | null): string {
  if (totalSeconds == null || totalSeconds <= 0) return 'PT0S';
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return (
    'PT' +
    (h > 0 ? `${h}H` : '') +
    (m > 0 ? `${m}M` : '') +
    (sec > 0 || (h === 0 && m === 0) ? `${sec}S` : '')
  );
}

function toEntry(row: CatalogueVideoRow, channelTitle: string): CatalogueMetaEntry | null {
  // A row the sync marked unavailable, or one without a title,
  // is not a servable card — treat it as absent so the caller
  // falls back to the API for that id.
  if (row.unavailable) return null;
  if (!row.title || row.title.trim().length === 0) return null;
  const broadcast =
    row.live_broadcast_content === 'live' || row.live_broadcast_content === 'upcoming'
      ? row.live_broadcast_content
      : 'none';
  const durationSeconds = toNum(row.duration_seconds);
  const fetchedAtMs = Date.parse(row.fetched_at);
  return {
    meta: {
      youtubeVideoId: row.youtube_video_id,
      title: row.title,
      description: row.description ?? '',
      channelId: row.channel_id ?? '',
      channelTitle,
      publishedAt: row.published_at ?? '',
      durationIso8601: secondsToIso8601(durationSeconds),
      durationSeconds,
      thumbnailUrl: row.thumbnail_url,
      liveBroadcastContent: broadcast,
      viewCount: toNum(row.view_count),
      likeCount: toNum(row.like_count),
      concurrentViewers: toNum(row.concurrent_viewers),
    },
    fetchedAtMs: Number.isNaN(fetchedAtMs) ? 0 : fetchedAtMs,
  };
}

/**
 * The usability rule for a single catalogue entry (metadata
 * funnel): recorded data within one catalogue cycle; a 'live'
 * claim only within two live-sweep cycles. Anything older is
 * NOT served from the DB — the caller asks the API instead.
 */
export function isCatalogueEntryUsable(entry: CatalogueMetaEntry, nowMs: number): boolean {
  const age = nowMs - entry.fetchedAtMs;
  if (age < 0) return true; // server stamp a breath ahead of the device clock: fresh
  if (age > CATALOGUE_META_MAX_AGE_MS) return false;
  if (entry.meta.liveBroadcastContent === 'live' && age > CATALOGUE_LIVE_META_MAX_AGE_MS) {
    return false;
  }
  return true;
}

// ── SW v138: in-flight request collapsing ────────────────────────
// Measured 2026-12-04: one cold Home load issued 261 Supabase
// requests — 83 catalogue uploads pages, 51 metas-by-ids batches,
// 20 catalogue_channels reads — because every surface that mounts
// in the same seconds asks the mirror the same questions
// concurrently, and only the RESULTS were cached, never the
// in-flight promises. dedupe() collapses concurrent identical
// reads into ONE PostgREST call; every caller still gets the
// same answer it would have fetched itself, so no freshness
// rule in this module changes — only the duplicate traffic goes.

const inflightReads = new Map<string, Promise<unknown>>();

function dedupe<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflightReads.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const p = run().finally(() => {
    inflightReads.delete(key);
  });
  inflightReads.set(key, p as Promise<unknown>);
  return p;
}

// ── Channels (tiny table — cached in memory for 10 min) ─────────

let channelsCache: { at: number; map: Map<string, CatalogueChannelRow> } | null = null;
const CHANNELS_CACHE_MS = 10 * 60 * 1000;

export async function fetchCatalogueChannels(): Promise<Map<string, CatalogueChannelRow> | null> {
  if (channelsCache && Date.now() - channelsCache.at < CHANNELS_CACHE_MS) {
    return channelsCache.map;
  }
  if (!supabase) return null;
  return dedupe('channels', async () => {
    const { data, error } = await runQuery<CatalogueChannelRow[]>((signal) =>
      supabase!
        .from('catalogue_channels')
        .select(
          'youtube_channel_id,title,handle,avatar_url,uploads_playlist_id,subscriber_count,video_count,is_active,fetched_at',
        )
        .abortSignal(signal),
    );
    if (error || !data) {
      markUnavailable();
      return null;
    }
    const map = new Map<string, CatalogueChannelRow>();
    for (const row of data as CatalogueChannelRow[]) map.set(row.youtube_channel_id, row);
    channelsCache = { at: Date.now(), map };
    return map;
  });
}

async function channelTitleFor(channelId: string | null): Promise<string> {
  if (!channelId) return '';
  const channels = await fetchCatalogueChannels().catch(() => null);
  return channels?.get(channelId)?.title ?? '';
}

async function entriesFromRows(rows: CatalogueVideoRow[]): Promise<CatalogueMetaEntry[]> {
  const channels = await fetchCatalogueChannels().catch(() => null);
  const out: CatalogueMetaEntry[] = [];
  for (const row of rows) {
    const entry = toEntry(row, channels?.get(row.channel_id ?? '')?.title ?? '');
    if (entry) out.push(entry);
  }
  return out;
}

// ── Metadata by ids (the funnel's DB leg) ────────────────────────

/**
 * Batch metadata from the mirror. Returns null when the DB has
 * no usable answer AT ALL (not ready / query failed) — the
 * caller then runs the API path for every id. A returned Map is
 * the DB's answer: ids present are served from it (subject to
 * isCatalogueEntryUsable), ids absent go to the API as today.
 */
/**
 * SW v138: the by-ids answer is memoised for 60 s per id SET.
 * This leg selects the FULL columns (descriptions included,
 * ~2 KB/row) and the metadata funnel asks for the same batches
 * again and again while surfaces mount (51 calls in one measured
 * Home load). 60 s is far inside every freshness rule the
 * entries feed (recorded data is usable for 6 h; a 'live' claim
 * for 30 min; the funnel re-checks isCatalogueEntryUsable per
 * entry on every serve, and its own live TTL is 25 s), so a
 * memoised answer can never outlive the rules that consume it.
 * Callers must not mutate the returned Map.
 */
const metasMemo = new Map<
  string,
  { at: number; value: Map<string, CatalogueMetaEntry> }
>();
const METAS_MEMO_MS = 60 * 1000;
const METAS_MEMO_MAX = 40;

export async function fetchCatalogueMetasByIds(
  youtubeVideoIds: string[],
): Promise<Map<string, CatalogueMetaEntry> | null> {
  if (youtubeVideoIds.length === 0) return new Map();
  if (!supabase) return null;
  const memoKey = [...new Set(youtubeVideoIds)].sort().join(',');
  const memo = metasMemo.get(memoKey);
  if (memo && Date.now() - memo.at < METAS_MEMO_MS) return memo.value;
  return dedupe(`metas:${memoKey}`, async () => {
    if (!(await catalogueReady())) return null;
    const { data, error } = await runQuery<CatalogueVideoRow[]>((signal) =>
      supabase!
        .from('catalogue_videos')
        .select(VIDEO_COLUMNS)
        .in('youtube_video_id', youtubeVideoIds)
        .abortSignal(signal),
    );
    if (error || !data) {
      markUnavailable();
      return null;
    }
    const entries = await entriesFromRows(data as CatalogueVideoRow[]);
    const out = new Map<string, CatalogueMetaEntry>();
    for (const entry of entries) out.set(entry.meta.youtubeVideoId, entry);
    if (metasMemo.size >= METAS_MEMO_MAX) metasMemo.clear();
    metasMemo.set(memoKey, { at: Date.now(), value: out });
    return out;
  });
}

// ── Uploads pages (channelCache's DB leg) ────────────────────────

export interface CatalogueUploadsPage {
  entries: CatalogueMetaEntry[];
  /** True when at least one more row exists past this page. */
  hasMore: boolean;
  /** Newest fetched_at among the rows this page was cut from —
   *  the caller's freshness evidence for page 1. */
  newestFetchedAtMs: number;
}

/**
 * One page of a channel's mirrored uploads, newest first. One
 * extra row is fetched past the page size purely to learn
 * whether a further page exists (the mirror has no continuation
 * tokens — pages are offsets, carried in the caller's token).
 * Returns null on any DB problem; an empty entries list is a
 * real answer ("the mirror holds nothing for this channel").
 */
export async function fetchCatalogueUploadsPage(
  channelId: string,
  offset: number,
  pageSize: number,
): Promise<CatalogueUploadsPage | null> {
  if (!supabase) return null;
  // SW v138: in-flight collapse only (no result memo — the SWR
  // uploads cache above this leg owns page freshness).
  return dedupe(`uploads:${channelId}:${offset}:${pageSize}`, async () => {
    if (!(await catalogueReady())) return null;
    const { data, error } = await runQuery<CatalogueVideoRow[]>((signal) =>
      supabase!
        .from('catalogue_videos')
        .select(VIDEO_LIST_COLUMNS)
        .eq('channel_id', channelId)
        .eq('unavailable', false)
        .order('published_at', { ascending: false, nullsFirst: false })
        .range(offset, offset + pageSize)
        .abortSignal(signal),
    );
    if (error || !data) {
      markUnavailable();
      return null;
    }
    const rows = data as CatalogueVideoRow[];
    let newestFetchedAtMs = 0;
    for (const row of rows) {
      const ms = Date.parse(row.fetched_at);
      if (!Number.isNaN(ms) && ms > newestFetchedAtMs) newestFetchedAtMs = ms;
    }
    const entries = (await entriesFromRows(rows)).slice(0, pageSize);
    return { entries, hasMore: rows.length > pageSize, newestFetchedAtMs };
  });
}

// ── Live discovery (channelCache's DB leg) ───────────────────────

/**
 * A channel's live-now + upcoming broadcasts AS THE MIRROR
 * REPORTS THEM — returned only when the mirror is AUTHORITATIVE
 * for this channel right now: it holds rows for the channel and
 * the newest was fetched within CATALOGUE_LIVE_AUTHORITY_MS.
 * The authoritative answer may be an EMPTY list (nothing live —
 * the common case, and the one that used to cost two search.list
 * calls per user). Null means "not authoritative": the caller
 * runs today's direct discovery wholesale.
 */
export async function fetchCatalogueLiveEntries(
  channelId: string,
): Promise<CatalogueMetaEntry[] | null> {
  if (!supabase) return null;
  // SW v138: in-flight collapse only — Home, Subscriptions and
  // the session surfaces routinely ask for the same channel's
  // live entries in the same tick.
  return dedupe(`live:${channelId}`, async () => {
    if (!(await catalogueReady())) return null;
    const newest = await runQuery<{ fetched_at: string }[]>((signal) =>
      supabase!
        .from('catalogue_videos')
        .select('fetched_at')
        .eq('channel_id', channelId)
        .order('fetched_at', { ascending: false })
        .limit(1)
        .abortSignal(signal),
    );
    if (newest.error) {
      markUnavailable();
      return null;
    }
    const newestRow = (newest.data ?? [])[0];
    if (!newestRow) return null; // the mirror holds nothing for this channel
    const newestMs = Date.parse(newestRow.fetched_at);
    if (Number.isNaN(newestMs) || Date.now() - newestMs > CATALOGUE_LIVE_AUTHORITY_MS) {
      return null; // mirror stale for this channel — not authoritative
    }
    const { data, error } = await runQuery<CatalogueVideoRow[]>((signal) =>
      supabase!
        .from('catalogue_videos')
        .select(VIDEO_LIST_COLUMNS)
        .eq('channel_id', channelId)
        .eq('unavailable', false)
        .in('live_broadcast_content', ['live', 'upcoming'])
        .order('published_at', { ascending: false, nullsFirst: false })
        .abortSignal(signal),
    );
    if (error || !data) {
      markUnavailable();
      return null;
    }
    return entriesFromRows(data as CatalogueVideoRow[]);
  });
}

// ── Search + recents + titles ────────────────────────────────────

/**
 * Title-match candidates for in-app search: rows of the given
 * channels whose title contains ANY of the query tokens
 * (case-insensitive), newest first. The caller ranks them with
 * the search engine's own scorer — this query is the recall
 * step, not the ranking. Tokens come from the search
 * normalizer (letters/numbers only); the strip below is
 * belt-and-braces so a token can never break the PostgREST
 * filter grammar. Returns null on any DB problem.
 */
export async function queryCatalogueTitleMatches(
  tokens: string[],
  channelIds: string[],
  limit: number,
  callerSignal?: AbortSignal,
): Promise<CatalogueMetaEntry[] | null> {
  if (channelIds.length === 0) return [];
  if (!supabase) return null;
  if (!(await catalogueReady())) return null;
  const safe = tokens
    .map((t) => t.replace(/[%_,()*\\]/g, ''))
    .filter((t) => t.length > 0);
  if (safe.length === 0) return [];
  const orFilter = safe.map((t) => `title.ilike.%${t}%`).join(',');
  const { data, error } = await runQuery<CatalogueVideoRow[]>(
    (signal) =>
      supabase!
        .from('catalogue_videos')
        .select(VIDEO_LIST_COLUMNS)
        .in('channel_id', channelIds)
        .eq('unavailable', false)
        .or(orFilter)
        .order('published_at', { ascending: false, nullsFirst: false })
        .limit(limit)
        .abortSignal(signal),
    callerSignal,
  );
  if (error || !data) {
    markUnavailable();
    return null;
  }
  return entriesFromRows(data as CatalogueVideoRow[]);
}

/** A channel's most recent mirrored uploads (search garnish +
 *  any "latest from this channel" surface). */
export async function fetchCatalogueChannelRecents(
  channelId: string,
  limit: number,
): Promise<CatalogueMetaEntry[] | null> {
  if (!supabase) return null;
  if (!(await catalogueReady())) return null;
  const { data, error } = await runQuery<CatalogueVideoRow[]>((signal) =>
    supabase!
      .from('catalogue_videos')
      .select(VIDEO_LIST_COLUMNS)
      .eq('channel_id', channelId)
      .eq('unavailable', false)
      .order('published_at', { ascending: false, nullsFirst: false })
      .limit(limit)
      .abortSignal(signal),
  );
  if (error || !data) {
    markUnavailable();
    return null;
  }
  return entriesFromRows(data as CatalogueVideoRow[]);
}

/** A channel's recent mirrored titles (search suggestions +
 *  typo-correction vocabulary). Null on any DB problem. */
export async function fetchCatalogueChannelTitles(
  channelId: string,
  limit: number,
): Promise<string[] | null> {
  if (!supabase) return null;
  if (!(await catalogueReady())) return null;
  const { data, error } = await runQuery<{ title: string | null }[]>((signal) =>
    supabase!
      .from('catalogue_videos')
      .select('title')
      .eq('channel_id', channelId)
      .eq('unavailable', false)
      .order('published_at', { ascending: false, nullsFirst: false })
      .limit(limit)
      .abortSignal(signal),
  );
  if (error || !data) {
    markUnavailable();
    return null;
  }
  return (data as { title: string | null }[])
    .map((r) => r.title)
    .filter((t): t is string => Boolean(t));
}

// Re-exported for callers that only need a channel title.
export { channelTitleFor as catalogueChannelTitle };
