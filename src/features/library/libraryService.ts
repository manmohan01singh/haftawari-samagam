/**
 * Library data access — watch history, saved videos and playlists.
 *
 * Every function runs against the LIVE Supabase backend with the anon
 * key; Row Level Security is the enforcement (history/saves are
 * owner-only, playlist writes are owner-or-admin). Playlists are
 * additionally OWNER-ONLY at this layer (user rule, 29 Nov 2026):
 * the app never lists or opens another user's playlist, even though
 * the playlists_select RLS policy still lets anyone read a public
 * one — tightening that policy needs a migration, flagged to the
 * user, not yet applied. No function invents or seeds data.
 */
import { requireSupabase } from '../../lib/supabase';
import { isUuid } from '../../lib/uuid';
import {
  attachVideoThumbnails,
  fetchVideoThumbnails,
  VIDEO_LIST_COLUMNS,
} from '../../lib/videoThumbnails';
import { fetchVideosMetadata } from '../../lib/youtube';
import type { Playlist, Profile, Video, VideoLike } from '../../types/database';
import type {
  HistoryItem,
  LikedItem,
  PlaylistDetail,
  PlaylistDetailItem,
  PlaylistMembership,
  PlaylistSummary,
  SavedItem,
} from './types';

// ── Profile ──────────────────────────────────────────────────────────

export async function fetchProfile(userId: string): Promise<Profile | null> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Profile | null) ?? null;
}

// ── Watch history ────────────────────────────────────────────────────

/**
 * SW v129 (egress cut 4): list embeds of `videos` select
 * VIDEO_LIST_COLUMNS — no thumbnail_url, no description — and the
 * thumbnails merge back from the shared thumbnail store, so rows
 * render identically without the data URIs riding every payload.
 */
async function mergeVideoThumbnails<T extends { video: Video | null }>(rows: T[]): Promise<T[]> {
  const ids = rows
    .map((r) => r.video?.id)
    .filter((id): id is string => Boolean(id));
  if (ids.length === 0) return rows;
  const thumbs = await fetchVideoThumbnails(ids);
  return rows.map((r) =>
    r.video
      ? { ...r, video: { ...r.video, thumbnail_url: thumbs.get(r.video.id) ?? null } }
      : r,
  );
}

export async function fetchHistory(userId: string, limit = 100): Promise<HistoryItem[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('watch_history')
    .select(`*, video:videos(${VIDEO_LIST_COLUMNS})`)
    .eq('user_id', userId)
    .order('watched_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as (HistoryItem['entry'] & { video: Video | null })[];
  const merged = await mergeVideoThumbnails(rows);
  return merged
    .filter((r): r is HistoryItem['entry'] & { video: Video } => Boolean(r.video))
    .map((r) => ({ entry: r, video: r.video }));
}

/**
 * Merge device-local history entries into the signed-in account's
 * watch_history (sign-in merge). Only entries that carry a catalogue
 * row id can merge — watch_history.video_id is a FK to videos(id), so
 * live/API watches with no catalogue row can never be written there
 * and must stay device-local. The caller passes only entries whose
 * video is NOT already in the account history, so the upsert never
 * demotes a newer server watched_at with an older local one.
 * watched_at is preserved from the local entry (when it was watched,
 * not when it merged).
 */
export async function mergeLocalHistoryEntries(
  userId: string,
  entries: { videoRowId: string; watchedAt: string; lastPositionSeconds?: number | null }[],
): Promise<void> {
  if (entries.length === 0) return;
  const client = requireSupabase();
  // SW v115: the merged row carries the device-local entry's
  // real position — hard-coding 0 here threw away the "Left at"
  // place the moment a guest's history merged into the account.
  const rows = entries.map((e) => ({
    user_id: userId,
    video_id: e.videoRowId,
    last_position_seconds: Math.max(0, Math.floor(e.lastPositionSeconds ?? 0)),
    watched_at: e.watchedAt,
  }));
  const { error } = await client
    .from('watch_history')
    .upsert(rows, { onConflict: 'user_id,video_id' });
  if (error) throw new Error(error.message);
}

/** Remove ONE history entry (the user's own row; RLS enforces ownership). */
export async function removeHistoryEntry(userId: string, videoId: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client
    .from('watch_history')
    .delete()
    .eq('user_id', userId)
    .eq('video_id', videoId);
  if (error) throw new Error(error.message);
}

/** Remove ALL of the user's history entries. */
export async function clearHistory(userId: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client.from('watch_history').delete().eq('user_id', userId);
  if (error) throw new Error(error.message);
}

// ── Saved videos ─────────────────────────────────────────────────────

/** Fetch caps behind the Library counts: a loaded list that reaches
 *  its cap is displayed as "N+" (user, 29 Nov 2026 — an exact-looking
 *  capped number is a wrong number; "50+ vi chalega"). */
export const SAVED_FETCH_LIMIT = 100;
export const LIKED_FETCH_LIMIT = 50;

export async function fetchSavedItems(userId: string, limit = SAVED_FETCH_LIMIT): Promise<SavedItem[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('saved_videos')
    .select(`*, video:videos(${VIDEO_LIST_COLUMNS})`)
    .eq('user_id', userId)
    .order('saved_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as (SavedItem['entry'] & { video: Video | null })[];
  const merged = await mergeVideoThumbnails(rows);
  return merged
    .filter((r): r is SavedItem['entry'] & { video: Video } => Boolean(r.video))
    .map((r) => ({ entry: r, video: r.video }));
}

/**
 * The user's liked recordings, most recent first (fault 28 — the
 * Library had no way back to anything you liked). Likes are keyed
 * by YouTube id or `hosted:<videos row id>`; display data resolves
 * from the catalogue row when one exists, otherwise from one
 * batched YouTube metadata call. Likes that resolve to nothing
 * (deleted recording) are skipped, never faked.
 */
export async function fetchLikedItems(userId: string, limit = LIKED_FETCH_LIMIT): Promise<LikedItem[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('video_likes')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const likes = (data ?? []) as VideoLike[];
  if (likes.length === 0) return [];

  const ytIds = [
    ...new Set(likes.map((l) => l.youtube_video_id).filter((k) => !k.startsWith('hosted:'))),
  ];
  const rowIds = [
    ...new Set(
      likes
        .map((l) => l.video_id ?? (l.youtube_video_id.startsWith('hosted:') ? l.youtube_video_id.slice(7) : null))
        .filter((v): v is string => Boolean(v)),
    ),
  ];
  const rowByYt = new Map<string, Video>();
  const rowById = new Map<string, Video>();
  const absorb = (rows: Video[]) => {
    for (const v of rows) {
      rowById.set(v.id, v);
      if (v.youtube_video_id) rowByYt.set(v.youtube_video_id, v);
    }
  };
  if (ytIds.length > 0) {
    // SW v129: slim list columns + thumbnail-store merge (only
    // hosted rows read thumbnail_url here, but the merge keeps
    // every row whole for the shared absorb path).
    const { data: rows } = await client.from('videos').select(VIDEO_LIST_COLUMNS).in('youtube_video_id', ytIds);
    absorb((await attachVideoThumbnails((rows ?? []) as Video[])) as Video[]);
  }
  if (rowIds.length > 0) {
    const { data: rows } = await client.from('videos').select(VIDEO_LIST_COLUMNS).in('id', rowIds);
    absorb((await attachVideoThumbnails((rows ?? []) as Video[])) as Video[]);
  }
  const metaById = new Map<string, { title: string; thumbnailUrl: string | null; channelTitle: string }>();
  const missing = ytIds.filter((id) => !rowByYt.has(id));
  if (missing.length > 0) {
    try {
      const metas = await fetchVideosMetadata(missing);
      for (const m of metas) {
        metaById.set(m.youtubeVideoId, {
          title: m.title,
          thumbnailUrl: m.thumbnailUrl,
          channelTitle: m.channelTitle,
        });
      }
    } catch {
      // Quota/network: unresolved likes are skipped below.
    }
  }

  const out: LikedItem[] = [];
  for (const like of likes) {
    const key = like.youtube_video_id;
    const hosted = key.startsWith('hosted:');
    const rowId = like.video_id ?? (hosted ? key.slice(7) : null);
    const row = (rowId ? rowById.get(rowId) : undefined) ?? (!hosted ? rowByYt.get(key) : undefined);
    if (row) {
      out.push({
        key,
        likedAt: like.created_at,
        youtubeVideoId: row.youtube_video_id,
        videoRowId: hosted ? row.id : null,
        title: row.title,
        // Same list-thumbnail rule as the cards: mqdefault derived
        // from the YouTube id when there is one, else the stored URL.
        thumbnailUrl: row.youtube_video_id
          ? `https://i.ytimg.com/vi/${row.youtube_video_id}/mqdefault.jpg`
          : row.thumbnail_url,
        channelTitle: null,
      });
      continue;
    }
    if (!hosted) {
      const meta = metaById.get(key);
      if (meta) {
        out.push({
          key,
          likedAt: like.created_at,
          youtubeVideoId: key,
          videoRowId: null,
          title: meta.title,
          thumbnailUrl: meta.thumbnailUrl,
          channelTitle: meta.channelTitle,
        });
      }
    }
  }
  return out;
}

/** Unsave a recording (deletes the user's own saved_videos row). */
export async function removeSavedVideo(userId: string, videoId: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client
    .from('saved_videos')
    .delete()
    .eq('user_id', userId)
    .eq('video_id', videoId);
  if (error) throw new Error(error.message);
}

// ── Playlists ────────────────────────────────────────────────────────

/**
 * Playlists for the library: ONLY the signed-in user's own, newest
 * first (user rule, 29 Nov 2026 — "bilkul nahi": a playlist must
 * never be listed to any other user, whatever its Public/Private
 * flag says; the flag records only the owner's sharing intent).
 * Guests get an empty list. Aggregates (item count, cover
 * thumbnail) are computed from real playlist_items rows.
 */
export async function fetchPlaylistSummaries(userId: string | null): Promise<PlaylistSummary[]> {
  if (!userId) return [];
  const client = requireSupabase();
  const { data, error } = await client
    .from('playlists')
    .select('*')
    .eq('created_by', userId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);

  const playlists = (data ?? []) as Playlist[];
  if (playlists.length === 0) return [];

  const ids = playlists.map((p) => p.id);
  const { data: itemRows, error: itemsError } = await client
    .from('playlist_items')
    // SW v129: no thumbnail embed — a cover is the FIRST item's
    // video, resolved through the thumbnail store below (the old
    // embed dragged every item's data URI into this one payload).
    .select('playlist_id, position, video_id')
    .in('playlist_id', ids)
    .order('position', { ascending: true });
  if (itemsError) throw new Error(itemsError.message);

  const counts = new Map<string, number>();
  const coverVideoIds = new Map<string, string>();
  const rows = (itemRows ?? []) as unknown as {
    playlist_id: string;
    video_id: string;
  }[];
  for (const row of rows) {
    counts.set(row.playlist_id, (counts.get(row.playlist_id) ?? 0) + 1);
    if (!coverVideoIds.has(row.playlist_id)) {
      coverVideoIds.set(row.playlist_id, row.video_id);
    }
  }
  const coverThumbs = await fetchVideoThumbnails([...coverVideoIds.values()]);
  const covers = new Map<string, string | null>();
  for (const [playlistId, videoId] of coverVideoIds) {
    covers.set(playlistId, coverThumbs.get(videoId) ?? null);
  }

  return playlists.map((playlist) => ({
    playlist,
    itemCount: counts.get(playlist.id) ?? 0,
    coverThumbnailUrl: covers.get(playlist.id) ?? null,
    isOwn: userId !== null && playlist.created_by === userId,
  }));
}

/** Create a playlist owned by the user (RLS requires created_by = caller). */
export async function createPlaylist(
  userId: string,
  title: string,
  isPublic: boolean,
): Promise<Playlist> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('playlists')
    .insert({ title: title.trim(), is_public: isPublic, created_by: userId })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data as Playlist;
}

/**
 * Delete a playlist the user owns (RLS: creator-or-admin write policy;
 * playlist_items rows cascade with the playlist). Used by the
 * playlist row's ⋮ menu — without it that menu had no real action.
 */
export async function deletePlaylist(playlistId: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client.from('playlists').delete().eq('id', playlistId);
  if (error) throw new Error(error.message);
}

export async function fetchPlaylistDetail(
  playlistId: string,
  userId: string | null,
): Promise<PlaylistDetail | null> {
  // A malformed id is not a playlist: return null (friendly "not found")
  // instead of letting PostgREST's raw uuid-syntax error reach the UI.
  if (!isUuid(playlistId)) return null;
  const client = requireSupabase();
  const { data: playlist, error } = await client
    .from('playlists')
    .select('*')
    .eq('id', playlistId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!playlist) return null;
  // Owner-only (user rule, 29 Nov 2026): a playlist that belongs to
  // someone else is "not found" for this viewer — even via a shared
  // link, and even when its flag says Public.
  if (!userId || (playlist as Playlist).created_by !== userId) return null;

  const { data: itemData, error: itemsError } = await client
    .from('playlist_items')
    .select(`*, video:videos(${VIDEO_LIST_COLUMNS})`)
    .eq('playlist_id', playlistId)
    .order('position', { ascending: true });
  if (itemsError) throw new Error(itemsError.message);
  const rows = (itemData ?? []) as unknown as (PlaylistDetailItem['item'] & {
    video: Video | null;
  })[];
  const merged = await mergeVideoThumbnails(rows);
  const items = merged
    .filter((r): r is PlaylistDetailItem['item'] & { video: Video } => Boolean(r.video))
    .map((r) => ({ item: r, video: r.video }));
  return { playlist: playlist as Playlist, items };
}

/** Remove one item from a playlist (owner-or-admin via RLS). */
export async function removePlaylistItem(playlistId: string, videoId: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client
    .from('playlist_items')
    .delete()
    .eq('playlist_id', playlistId)
    .eq('video_id', videoId);
  if (error) throw new Error(error.message);
}

/** The exact message thrown when the video is already a member —
 *  the save sheet matches on it to heal its checkbox instead of
 *  surfacing an error for what is really a successful end state. */
export const PLAYLIST_ALREADY_MEMBER_MESSAGE = 'This recording is already in that playlist.';

/**
 * Append a video to a playlist at the next free position. Throws
 * PLAYLIST_ALREADY_MEMBER_MESSAGE when the video is already in the
 * playlist (the (playlist_id, video_id) primary key rejects the
 * insert).
 *
 * SW v137 (race hardening): two adds landing together — two devices,
 * or a double-toggle racing a create — can read the SAME max
 * position and collide on the (playlist_id, position) unique key.
 * That collision is NOT "already a member": the insert is retried
 * against a fresh max (bounded), so a parallel add of a DIFFERENT
 * video can never be misreported as a duplicate membership. The two
 * 23505s are told apart by the constraint columns PostgREST names in
 * `details` ("Key (playlist_id, position)=…" vs
 * "Key (playlist_id, video_id)=…").
 */
export async function addVideoToPlaylist(playlistId: string, videoId: string): Promise<void> {
  const client = requireSupabase();
  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { data: last, error: posError } = await client
      .from('playlist_items')
      .select('position')
      .eq('playlist_id', playlistId)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (posError) throw new Error(posError.message);
    const nextPosition = ((last as { position: number } | null)?.position ?? -1) + 1;
    const { error } = await client
      .from('playlist_items')
      .insert({ playlist_id: playlistId, video_id: videoId, position: nextPosition });
    if (!error) return;
    if (error.code === '23505') {
      const details = `${error.details ?? ''} ${error.message ?? ''}`;
      if (details.includes('position') && !details.includes('video_id')) {
        // Position collision with a parallel add — retry on a fresh max.
        continue;
      }
      throw new Error(PLAYLIST_ALREADY_MEMBER_MESSAGE);
    }
    throw new Error(error.message);
  }
  throw new Error('Could not add the recording — please try again.');
}

/**
 * The user's OWN playlists annotated with whether `videoId` is already
 * in each — drives the add-to-playlist sheet's checkmarks.
 */
export async function fetchPlaylistsForVideo(
  userId: string,
  videoId: string,
): Promise<PlaylistMembership[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('playlists')
    .select('*')
    .eq('created_by', userId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  const own = (data ?? []) as Playlist[];
  if (own.length === 0) return [];

  const { data: itemRows, error: itemsError } = await client
    .from('playlist_items')
    .select('playlist_id, video_id')
    .in(
      'playlist_id',
      own.map((p) => p.id),
    );
  if (itemsError) throw new Error(itemsError.message);
  const rows = (itemRows ?? []) as { playlist_id: string; video_id: string }[];
  const counts = new Map<string, number>();
  const contains = new Set<string>();
  for (const row of rows) {
    counts.set(row.playlist_id, (counts.get(row.playlist_id) ?? 0) + 1);
    if (row.video_id === videoId) contains.add(row.playlist_id);
  }
  return own.map((playlist) => ({
    playlist,
    itemCount: counts.get(playlist.id) ?? 0,
    containsVideo: contains.has(playlist.id),
  }));
}
