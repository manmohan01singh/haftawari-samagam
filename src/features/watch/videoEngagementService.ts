import { isSupabaseConfigured, requireSupabase } from '../../lib/supabase';
import { avatarById } from '../../config/avatars';
import { uniqueTopic } from '../sessions/sessionService';
import type { VideoComment } from '../../types/database';

/**
 * Comments + likes for RECORDED videos (Phase 13) — the data layer
 * behind the Watch page's Comments section and Like button.
 *
 * Backend: supabase/migrations/0005_video_comments.sql (tables
 * video_comments / video_likes, keyed by youtube_video_id — see the
 * migration header for why). Everything here reads/writes REAL rows
 * only; counts are computed from the tables, never stored.
 *
 * Until migration 0005 is applied the tables do not exist and every
 * call fails with a missing-table error; `isEngagementUnavailable`
 * recognises exactly that failure so the UI can show its clear
 * "not available yet" state instead of a generic error (the same
 * degrade-gracefully pattern as the channels migration).
 */

/** PostgREST / Postgres codes for "this relation does not exist". */
const MISSING_RELATION_CODES = new Set(['42P01', 'PGRST205', 'PGRST202']);

export function isEngagementUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && MISSING_RELATION_CODES.has(e.code)) return true;
  const message = typeof e.message === 'string' ? e.message : '';
  return (
    /video_comments|video_likes|video_comment_authors/.test(message) &&
    /does not exist|not found|schema cache/i.test(message)
  );
}

/**
 * What other clients may know about a comment's author. displayName
 * has come from the `video_comment_authors` RPC since 0005;
 * avatarId / avatarUrl join it with migration 0009 (the author's
 * built-in pick and their real photo), so another member's client
 * can render the author's chosen avatar — before 0009 the RPC
 * simply does not return those keys and both read as null.
 */
export interface CommentAuthorInfo {
  displayName: string | null;
  /** Built-in avatar registry id (validated), or null for no pick. */
  avatarId: string | null;
  /** Real profile photo URL, or null. */
  avatarUrl: string | null;
  /**
   * The author is an admin (profiles.role = 'admin'), carried by
   * the same RPC with migration 0011 — before 0011 the key does
   * not exist and this reads false (fail-soft: no highlight/pin).
   * Drives the Admin badge + pinned-at-top presentation the user
   * ordered (29 Nov 2026).
   */
  isAdmin: boolean;
}

export interface VideoCommentWithAuthor extends VideoComment {
  author: CommentAuthorInfo;
}

export interface CommentsPage {
  comments: VideoCommentWithAuthor[];
  /** Real total of non-removed comments on the video. */
  totalCount: number;
  hasMore: boolean;
}

const PAGE_SIZE = 30;

/**
 * Author display names for a video's commenters via the
 * `video_comment_authors` RPC (migration 0005). profiles RLS lets a
 * member read only their OWN row, so names must come from the
 * SECURITY DEFINER function, which returns names ONLY for users who
 * commented on this video. A failed RPC (e.g. function missing)
 * degrades to "name unknown" for everyone except the caller, whose
 * own profile row is always readable — callers pass their own name
 * in via `ownName`.
 */
export async function fetchCommentAuthors(
  youtubeVideoId: string,
): Promise<Record<string, CommentAuthorInfo>> {
  const supabase = requireSupabase();
  const { data, error } = await supabase.rpc('video_comment_authors', {
    p_youtube_video_id: youtubeVideoId,
  });
  if (error) throw error;
  const map: Record<string, CommentAuthorInfo> = {};
  for (const row of (data ?? []) as {
    user_id: string;
    display_name: string | null;
    avatar_id?: string | null;
    avatar_url?: string | null;
    is_admin?: boolean | null;
  }[]) {
    map[row.user_id] = {
      displayName: row.display_name,
      avatarId: avatarById(row.avatar_id) ? (row.avatar_id as string) : null,
      avatarUrl: row.avatar_url ?? null,
      isAdmin: row.is_admin === true,
    };
  }
  return map;
}

function withAuthors(
  rows: VideoComment[],
  authors: Record<string, CommentAuthorInfo>,
  ownUserId: string | null,
  ownName: string | null,
): VideoCommentWithAuthor[] {
  return rows.map((row) => {
    const known = authors[row.user_id];
    return {
      ...row,
      author: {
        displayName:
          row.user_id === ownUserId
            ? (ownName ?? known?.displayName ?? null)
            : (known?.displayName ?? null),
        avatarId: known?.avatarId ?? null,
        avatarUrl: known?.avatarUrl ?? null,
        isAdmin: known?.isAdmin ?? false,
      },
    };
  });
}

/**
 * One page of a video's comments, NEWEST FIRST (YouTube's comments
 * order), plus the real total count. `beforeCreatedAt` pages older
 * comments. Removed comments are excluded by RLS + the explicit
 * filter; the count query applies the same filter, so the number
 * shown is always the number listable.
 */
export async function fetchVideoComments(
  youtubeVideoId: string,
  options: {
    beforeCreatedAt?: string;
    beforeId?: string;
    ownUserId?: string | null;
    ownName?: string | null;
  } = {},
): Promise<CommentsPage> {
  const supabase = requireSupabase();
  let query = supabase
    .from('video_comments')
    .select('*')
    .eq('youtube_video_id', youtubeVideoId)
    .eq('is_removed', false)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(PAGE_SIZE);
  if (options.beforeCreatedAt) {
    // (created_at, id) pair cursor — see chatService (audit P2).
    query = options.beforeId
      ? query.or(
          `created_at.lt.${options.beforeCreatedAt},and(created_at.eq.${options.beforeCreatedAt},id.lt.${options.beforeId})`,
        )
      : query.lt('created_at', options.beforeCreatedAt);
  }
  const [page, countResult, authors] = await Promise.all([
    query,
    supabase
      .from('video_comments')
      .select('*', { count: 'exact', head: true })
      .eq('youtube_video_id', youtubeVideoId)
      .eq('is_removed', false),
    // Author names are best-effort decoration on the real rows: an
    // RPC failure must not take the comments themselves down.
    fetchCommentAuthors(youtubeVideoId).catch(() => ({}) as Record<string, CommentAuthorInfo>),
  ]);
  if (page.error) throw page.error;
  if (countResult.error) throw countResult.error;
  const rows = (page.data ?? []) as VideoComment[];
  return {
    comments: withAuthors(rows, authors, options.ownUserId ?? null, options.ownName ?? null),
    totalCount: countResult.count ?? 0,
    hasMore: rows.length === PAGE_SIZE,
  };
}

/** Post a comment as the signed-in user; returns the stored row. */
export async function postVideoComment(
  userId: string,
  youtubeVideoId: string,
  videoRowId: string | null,
  body: string,
): Promise<VideoComment> {
  const trimmed = body.trim();
  if (!trimmed) throw new Error('Comment must not be empty.');
  if (trimmed.length > 1000) throw new Error('Comment is too long (max 1000 characters).');
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('video_comments')
    .insert({
      youtube_video_id: youtubeVideoId,
      video_id: videoRowId,
      user_id: userId,
      body: trimmed,
    })
    .select('*')
    .single();
  if (error) throw error;
  return data as VideoComment;
}

/**
 * Delete one's own comment (RLS also allows admins).
 *
 * CONFIRMATION CONTRACT (deepest fix, 29 Nov 2026): the previous
 * version confirmed the delete by counting the rows in the DELETE's
 * return=representation response (`.select('id')`). Phone evidence
 * proved that channel lies: the owner's just-posted comments WERE
 * deleted server-side (verified absent from the table minutes
 * later) while the representation came back EMPTY — so the app
 * reported failure and restored rows that were actually gone. The
 * reliable source of truth for "is it deleted" is the row's
 * EXISTENCE, checked with a plain select after the delete (select
 * is the channel every fetch in this app already proves): row gone
 * (or never existed) → success; row still there → the delete
 * genuinely did not take (RLS filtered it, e.g. the comment belongs
 * to a different signed-in account) → a clear error, never a silent
 * no-op and never a ghost restore.
 */
export async function deleteVideoComment(commentId: string): Promise<void> {
  const supabase = requireSupabase();
  const { error } = await supabase.from('video_comments').delete().eq('id', commentId);
  if (error) throw error;
  const { data: remaining, error: checkError } = await supabase
    .from('video_comments')
    .select('id')
    .eq('id', commentId)
    .maybeSingle();
  if (checkError) throw checkError;
  if (remaining) {
    throw new Error(
      'That comment could not be deleted. It may have been posted from a different signed-in account.',
    );
  }
}

// ── Realtime ─────────────────────────────────────────────────────────

export interface VideoCommentSubscriptionHandlers {
  /** A new comment row landed (any author, including this device). */
  onInsert?: (comment: VideoComment) => void;
  /** A comment row changed — e.g. an admin set is_removed. */
  onUpdate?: (comment: VideoComment) => void;
  /** A comment row was deleted; only the id is carried. */
  onDelete?: (commentId: string) => void;
  /**
   * Fires when the channel reaches SUBSCRIBED after having been
   * subscribed before (socket reconnect / channel rejoin) — the
   * gap-recovery hook. The FIRST subscribe does not fire it: the
   * caller's initial load already covers that window.
   */
  onResubscribed?: () => void;
}

/**
 * Subscribe to comment changes for the open video (bug fix,
 * 29 Nov 2026: Watch comments only ever arrived on fetch/refresh —
 * the client had NO subscription, and until migration 0009 the
 * table was not even in the realtime publication). Merging is the
 * caller's job (dedupe on id against optimistic rows).
 *
 * Before 0009 is applied the channel still subscribes cleanly and
 * simply never receives events — no error, comments keep working
 * exactly as they did on fetch. Returns an unsubscribe function.
 */
export function subscribeToVideoComments(
  youtubeVideoId: string,
  handlers: VideoCommentSubscriptionHandlers,
): () => void {
  if (!isSupabaseConfigured) return () => undefined;
  const supabase = requireSupabase();
  const channel = supabase.channel(uniqueTopic(`video-comments:${youtubeVideoId}`));
  if (handlers.onInsert) {
    channel.on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'video_comments',
        filter: `youtube_video_id=eq.${youtubeVideoId}`,
      },
      (payload) => handlers.onInsert?.(payload.new as VideoComment),
    );
  }
  if (handlers.onUpdate) {
    channel.on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'video_comments',
        filter: `youtube_video_id=eq.${youtubeVideoId}`,
      },
      (payload) => handlers.onUpdate?.(payload.new as VideoComment),
    );
  }
  if (handlers.onDelete) {
    channel.on(
      'postgres_changes',
      {
        event: 'DELETE',
        schema: 'public',
        table: 'video_comments',
        filter: `youtube_video_id=eq.${youtubeVideoId}`,
      },
      (payload) => {
        const id = (payload.old as Partial<VideoComment> | null)?.id;
        if (id) handlers.onDelete?.(id);
      },
    );
  }
  // Gap recovery (Phase 2): Realtime does not replay events missed
  // while the socket was down, and a PWA tab can stay foregrounded
  // through a network blip — without this, comments missed mid-watch
  // only ever arrived on a foreground refetch or remount. Track the
  // first SUBSCRIBED so only RE-subscriptions report (the session
  // chat's onSubscribed contract).
  let hasSubscribed = false;
  void channel.subscribe((status) => {
    if (status !== 'SUBSCRIBED') return;
    if (hasSubscribed) handlers.onResubscribed?.();
    hasSubscribed = true;
  });
  return () => {
    // Teardown-safe, mirroring chatService.unsubscribeChat (audit P1).
    void (async () => {
      try {
        await supabase.removeChannel(channel);
      } catch {
        // Best-effort — the fallback below still runs.
      }
      try {
        if (supabase.getChannels().includes(channel)) {
          channel.teardown();
        }
      } catch {
        // Cleanup fallback only — never break unmount.
      }
    })();
  };
}

// ── Likes ────────────────────────────────────────────────────────────

export interface VideoLikeState {
  /** Real number of like rows for the video. */
  count: number;
  /** Whether the given user has a like row (false when signed out). */
  likedByMe: boolean;
}

export async function fetchVideoLikeState(
  youtubeVideoId: string,
  userId: string | null,
): Promise<VideoLikeState> {
  const supabase = requireSupabase();
  const [countResult, mineResult] = await Promise.all([
    supabase
      .from('video_likes')
      .select('*', { count: 'exact', head: true })
      .eq('youtube_video_id', youtubeVideoId),
    userId
      ? supabase
          .from('video_likes')
          .select('youtube_video_id')
          .eq('youtube_video_id', youtubeVideoId)
          .eq('user_id', userId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (countResult.error) throw countResult.error;
  if (mineResult.error) throw mineResult.error;
  return { count: countResult.count ?? 0, likedByMe: Boolean(mineResult.data) };
}

/** Create or remove the caller's like row. */
export async function setVideoLiked(
  userId: string,
  youtubeVideoId: string,
  videoRowId: string | null,
  liked: boolean,
): Promise<void> {
  const supabase = requireSupabase();
  if (liked) {
    const { error } = await supabase.from('video_likes').upsert(
      { youtube_video_id: youtubeVideoId, video_id: videoRowId, user_id: userId },
      { onConflict: 'youtube_video_id,user_id' },
    );
    if (error) throw error;
  } else {
    const { error } = await supabase
      .from('video_likes')
      .delete()
      .eq('youtube_video_id', youtubeVideoId)
      .eq('user_id', userId);
    if (error) throw error;
  }
}
