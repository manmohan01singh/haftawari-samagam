/**
 * Supabase data access for the published video catalogue, watch history
 * and saved videos. Everything here reads/writes REAL rows only; RLS is
 * the enforcement (published videos are public-read, history/saves are
 * owner-only, video writes are admin-only).
 */
import { requireSupabase, supabase } from './supabase';
import { isUuid } from './uuid';
import {
  attachVideoThumbnails,
  fetchVideoThumbnails,
  VIDEO_LIST_COLUMNS,
} from './videoThumbnails';
import type { Category, Video, WatchHistoryEntry } from '../types/database';

/**
 * One page of the published catalogue, NEWEST FIRST (QA issue 68:
 * the old featured-first ordering floated a featured 30/11/20 video
 * above the current live/recent content; the Home feed must lead
 * with live/recent — live items are additionally floated to the top
 * by HomeScreen using real API live state).
 */
/**
 * SW v138: the page fetch is collapsed — in-flight dedupe plus a
 * 10 s memo per (limit, offset). Many components mount together
 * and each asked for the same first page (35 identical reads in
 * one measured Home load). Only the ROWS are memoised; the
 * thumbnail attach still runs per call against the shared store,
 * so a thumbnail set moments ago merges exactly as before. The
 * admin paths that change the library use adminService, not this
 * helper, so the memo can never hide an admin's own edit from
 * the admin screens.
 */
const publishedPageMemo = new Map<string, { at: number; rows: Video[] }>();
const publishedPageInflight = new Map<string, Promise<Video[]>>();
const PUBLISHED_PAGE_MEMO_MS = 10 * 1000;

async function fetchPublishedPageRows(limit: number, offset: number): Promise<Video[]> {
  const key = `${limit}|${offset}`;
  const memo = publishedPageMemo.get(key);
  if (memo && Date.now() - memo.at < PUBLISHED_PAGE_MEMO_MS) return memo.rows;
  const existing = publishedPageInflight.get(key);
  if (existing) return existing;
  const run = (async (): Promise<Video[]> => {
    const client = requireSupabase();
    const { data, error } = await client
      .from('videos')
      .select(VIDEO_LIST_COLUMNS)
      .eq('publish_state', 'published')
      .order('published_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Video[];
    publishedPageMemo.set(key, { at: Date.now(), rows });
    return rows;
  })();
  publishedPageInflight.set(key, run);
  try {
    return await run;
  } finally {
    publishedPageInflight.delete(key);
  }
}

export async function fetchPublishedVideos(limit = 25, offset = 0): Promise<Video[]> {
  // SW v129 (egress cut 4): list queries select VIDEO_LIST_COLUMNS
  // (no thumbnail_url / description) and merge thumbnails back
  // from the shared thumbnail store — identical rows to render,
  // a fraction of the bytes. Single-row fetches below keep '*'.
  // (Deterministic order — P10 leftover fix — lives in
  // fetchPublishedPageRows above: published_at + created_at + id
  // make every load identical, ties included.)
  const rows = await fetchPublishedPageRows(limit, offset);
  return (await attachVideoThumbnails(rows)) as Video[];
}

export async function fetchVideoByRowId(rowId: string): Promise<Video | null> {
  // A malformed id is not a row: return null (friendly "not found")
  // instead of letting PostgREST's raw uuid-syntax error reach the UI.
  if (!isUuid(rowId)) return null;
  const client = requireSupabase();
  const { data, error } = await client.from('videos').select('*').eq('id', rowId).maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Video | null) ?? null;
}

/** A published catalogue row by its YouTube id, if the app has one. */
export async function fetchVideoByYoutubeId(youtubeVideoId: string): Promise<Video | null> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('videos')
    .select('*')
    .eq('youtube_video_id', youtubeVideoId)
    .eq('publish_state', 'published')
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Video | null) ?? null;
}

/**
 * Published-row index: youtube_video_id → videos row id for every
 * published row (SW v137). Card menus on API-driven surfaces
 * (channel uploads, search, subscriptions, the Home uploads leg)
 * carry only a YouTube id, while saves/playlists are FKs to videos
 * rows — this index is how those menus learn whether a recording
 * is library-backed (and which row to target) without a query per
 * card. The published set is small (the admin-curated archive), so
 * one slim two-column fetch serves every surface. Cached for a
 * minute with in-flight dedupe (the v136 revalidation spirit: a
 * stale answer inside the window is acceptable for a menu target;
 * a row added a moment ago resolves on the next window).
 */
const ROW_INDEX_TTL_MS = 60_000;
let rowIndexCache: { fetchedAt: number; byYoutubeId: Map<string, string> } | null = null;
let rowIndexInFlight: Promise<Map<string, string>> | null = null;

export async function fetchPublishedRowIndex(): Promise<Map<string, string>> {
  if (rowIndexCache && Date.now() - rowIndexCache.fetchedAt < ROW_INDEX_TTL_MS) {
    return rowIndexCache.byYoutubeId;
  }
  if (rowIndexInFlight) return rowIndexInFlight;
  rowIndexInFlight = (async () => {
    try {
      const client = requireSupabase();
      const { data, error } = await client
        .from('videos')
        .select('id, youtube_video_id')
        .eq('publish_state', 'published')
        .not('youtube_video_id', 'is', null);
      if (error) throw new Error(error.message);
      const byYoutubeId = new Map<string, string>();
      for (const row of (data ?? []) as { id: string; youtube_video_id: string }[]) {
        byYoutubeId.set(row.youtube_video_id, row.id);
      }
      rowIndexCache = { fetchedAt: Date.now(), byYoutubeId };
      return byYoutubeId;
    } finally {
      rowIndexInFlight = null;
    }
  })();
  return rowIndexInFlight;
}

/** The published videos row id for a YouTube id, or null when the
 *  recording is not in the app's library (yet). Never throws — a
 *  failed index fetch answers null so a menu can degrade honestly. */
export async function resolvePublishedRowId(youtubeVideoId: string): Promise<string | null> {
  try {
    const index = await fetchPublishedRowIndex();
    return index.get(youtubeVideoId) ?? null;
  } catch {
    return null;
  }
}

/** Other published recordings for the watch page's Up Next list. */
export async function fetchUpNext(excludeRowId: string | null, limit = 15): Promise<Video[]> {
  const client = requireSupabase();
  let query = client
    .from('videos')
    .select(VIDEO_LIST_COLUMNS)
    .eq('publish_state', 'published')
    // Same deterministic ordering as fetchPublishedVideos (P10).
    .order('published_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (excludeRowId) query = query.neq('id', excludeRowId);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (await attachVideoThumbnails((data ?? []) as Video[])) as Video[];
}

export async function fetchCategories(): Promise<Category[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('categories')
    .select('*')
    .order('sort_order', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as Category[];
}

/** Local catalogue search (published rows whose title matches). */
export async function searchPublishedVideos(query: string, limit = 25): Promise<Video[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('videos')
    .select(VIDEO_LIST_COLUMNS)
    .eq('publish_state', 'published')
    .ilike('title', `%${query.replace(/[%_]/g, '')}%`)
    // Same deterministic ordering as fetchPublishedVideos (P10).
    .order('published_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (await attachVideoThumbnails((data ?? []) as Video[])) as Video[];
}

/**
 * Record (or refresh) a watch-history row for the signed-in user.
 * Position tracking inside the official embed is not exposed to the
 * host app, so the stored position stays 0 — the row records THAT the
 * recording was opened and when, which is all the history UI claims.
 */
export async function recordWatchHistory(
  userId: string,
  videoRowId: string,
  channelTitle?: string | null,
): Promise<void> {
  const client = requireSupabase();
  // SW v115 (history convergence): a re-record must not ZERO the
  // stored position — the account twin of the device-local wipe
  // (recordLocalWatch). The gate's record can land AFTER the
  // position writers have already stored a place (they are
  // update-only and tick from the same 5 s mark); zeroing it
  // split the surfaces exactly as the local wipe did. The
  // existing row's position is read first and carried into the
  // upsert; a first-ever record still starts at 0.
  let preservedPosition = 0;
  try {
    const { data } = await client
      .from('watch_history')
      .select('last_position_seconds')
      .eq('user_id', userId)
      .eq('video_id', videoRowId)
      .maybeSingle();
    const existing = data as { last_position_seconds?: number } | null;
    if (existing && typeof existing.last_position_seconds === 'number') {
      preservedPosition = existing.last_position_seconds;
    }
  } catch {
    // A failed pre-read must not block the record itself.
  }
  const base = {
    user_id: userId,
    video_id: videoRowId,
    last_position_seconds: preservedPosition,
    watched_at: new Date().toISOString(),
  };
  // channel_title exists only after migration 0007 is applied; if
  // the column is not there yet, fall back to the plain upsert so
  // history recording never breaks before the migration lands.
  if (channelTitle) {
    const { error } = await client
      .from('watch_history')
      .upsert({ ...base, channel_title: channelTitle }, { onConflict: 'user_id,video_id' });
    if (!error) return;
  }
  const { error } = await client
    .from('watch_history')
    .upsert(base, { onConflict: 'user_id,video_id' });
  if (error) throw new Error(error.message);
}

/**
 * Update ONLY the resume position of an existing history row
 * (SW v109, catalogue #53). recordWatchHistory above writes the
 * row with position 0 — its comment predates the persistent
 * player: PlaybackHost's players DO report real positions now,
 * and the host writes them here while playback runs, so History
 * cards can show the progress bar + "Left at m:ss" the library UI
 * already renders from last_position_seconds. Update-only: a
 * position write never creates a row (the 5 s history gate owns
 * creation) and never touches watched_at (re-stamping on every
 * tick would keep re-ordering History mid-watch).
 */
export async function updateWatchHistoryPosition(
  userId: string,
  videoId: string,
  positionSeconds: number,
): Promise<void> {
  const client = requireSupabase();
  const { error } = await client
    .from('watch_history')
    .update({ last_position_seconds: positionSeconds })
    .eq('user_id', userId)
    .eq('video_id', videoId);
  if (error) throw new Error(error.message);
}

/**
 * Ensure an account history row EXISTS for a watch, carrying its
 * position (SW v115, history convergence — the account twin of
 * ensureLocalWatch). PlaybackHost's exit flushes call this for
 * any item with ≥5 s of observed position: when the record
 * gate's write was the link that failed, the update-only writers
 * no-oped forever and the watch existed only in the rail's
 * docked-item synthesis. An existing row takes the position
 * only (its watched_at is the same viewing's, untouched); a
 * missing row is inserted with the position and a fresh
 * watched_at.
 */
export async function ensureWatchHistory(
  userId: string,
  videoRowId: string,
  channelTitle: string | null,
  positionSeconds: number,
): Promise<void> {
  const client = requireSupabase();
  const { data } = await client
    .from('watch_history')
    .select('last_position_seconds')
    .eq('user_id', userId)
    .eq('video_id', videoRowId)
    .maybeSingle();
  if (data) {
    await updateWatchHistoryPosition(userId, videoRowId, positionSeconds);
    return;
  }
  const base = {
    user_id: userId,
    video_id: videoRowId,
    last_position_seconds: positionSeconds,
    watched_at: new Date().toISOString(),
  };
  if (channelTitle) {
    const { error } = await client
      .from('watch_history')
      .upsert({ ...base, channel_title: channelTitle }, { onConflict: 'user_id,video_id' });
    if (!error) return;
  }
  const { error } = await client
    .from('watch_history')
    .upsert(base, { onConflict: 'user_id,video_id' });
  if (error) throw new Error(error.message);
}

export interface HistoryItem {
  entry: WatchHistoryEntry;
  video: Video;
}

export async function fetchWatchHistory(userId: string, limit = 50): Promise<HistoryItem[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('watch_history')
    .select(`*, video:videos(${VIDEO_LIST_COLUMNS})`)
    .eq('user_id', userId)
    .order('watched_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as (WatchHistoryEntry & { video: Video | null })[];
  const thumbs = await fetchVideoThumbnails(
    rows.map((r) => r.video?.id).filter((id): id is string => Boolean(id)),
  );
  return rows
    .filter((r): r is WatchHistoryEntry & { video: Video } => Boolean(r.video))
    .map((r) => ({
      entry: r,
      video: { ...r.video, thumbnail_url: thumbs.get(r.video.id) ?? null },
    }));
}

// ── Saved videos (the bookmark action; owner-only via RLS) ───────────

export async function fetchSavedVideoIds(userId: string): Promise<Set<string>> {
  const client = requireSupabase();
  const { data, error } = await client.from('saved_videos').select('video_id').eq('user_id', userId);
  if (error) throw new Error(error.message);
  return new Set((data ?? []).map((r) => (r as { video_id: string }).video_id));
}

export async function fetchSavedVideos(userId: string, limit = 50): Promise<Video[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('saved_videos')
    .select(`saved_at, video:videos(${VIDEO_LIST_COLUMNS})`)
    .eq('user_id', userId)
    .order('saved_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as { video: Video | null }[];
  const videos = rows.map((r) => r.video).filter((v): v is Video => Boolean(v));
  return (await attachVideoThumbnails(videos)) as Video[];
}

export async function setVideoSaved(userId: string, videoRowId: string, saved: boolean): Promise<void> {
  const client = requireSupabase();
  if (saved) {
    const { error } = await client
      .from('saved_videos')
      .upsert({ user_id: userId, video_id: videoRowId }, { onConflict: 'user_id,video_id' });
    if (error) throw new Error(error.message);
  } else {
    const { error } = await client
      .from('saved_videos')
      .delete()
      .eq('user_id', userId)
      .eq('video_id', videoRowId);
    if (error) throw new Error(error.message);
  }
}

/** True when Supabase is configured (screens use this for empty states). */
export function videosBackendReady(): boolean {
  return supabase !== null;
}
