import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { isSupabaseConfigured } from '../../lib/supabase';
import type { VideoComment } from '../../types/database';
import {
  deleteVideoComment,
  fetchCommentAuthors,
  fetchVideoComments,
  fetchVideoLikeState,
  isEngagementUnavailable,
  postVideoComment,
  setVideoLiked,
  subscribeToVideoComments,
  type CommentAuthorInfo,
  type VideoCommentWithAuthor,
} from './videoEngagementService';
import {
  subscribeAvatarChanges,
  type AvatarChange,
} from '../avatar/profileBroadcast';
import { profileAvatarId } from '../../config/avatars';

export type EngagementStatus = 'loading' | 'ready' | 'unavailable' | 'error';
export type ToggleLikeOutcome = 'ok' | 'unavailable' | 'failed';

export interface EngagementUser {
  id: string;
  displayName: string | null;
}

interface CommentsData {
  status: EngagementStatus;
  comments: VideoCommentWithAuthor[];
  count: number | null;
  hasMore: boolean;
}

interface LikeData {
  status: EngagementStatus;
  count: number;
  likedByMe: boolean;
}

/** Rejection used when the backend is not configured at all. */
const UNAVAILABLE_SENTINEL = new Error('engagement backend unavailable');

/**
 * In-memory comments window (scale pass, 29 Nov 2026): at most the
 * newest 300 comments are held while watching; older ones page
 * back in via the tail cursor (see useVideoEngagement). 300 = ten
 * fetch pages — far beyond mid-watch scrolling, small enough that
 * a busy video's live comment stream cannot grow memory unbounded.
 */
const COMMENTS_WINDOW = 300;

/**
 * Last-known like state per load key, MODULE-level (fix round 5,
 * fault 53): Shorts mount the engagement hook only while a short
 * is active, so every swipe back remounted it into 'loading' and
 * the count flickered "1" → blank → "1". A remount now starts
 * from the cached value and revalidates in the background; the
 * cache only ever holds values the backend actually returned.
 */
const likeStateCache = new Map<string, LikeData>();

function statusForFailure(reason: unknown): EngagementStatus {
  return reason === UNAVAILABLE_SENTINEL || isEngagementUnavailable(reason)
    ? 'unavailable'
    : 'error';
}

/**
 * Comments + like state for ONE recorded video (Watch page, Phase 13).
 *
 * State is stored KEYED by (youtubeVideoId, userId) and the visible
 * values are derived from whether the stored entry matches the
 * current key — the same pattern as WatchScreen's resolved-watch
 * state and useSessionChat's keyed history — so switching videos
 * shows 'loading' without any synchronous setState in an effect.
 *
 * Both halves degrade independently to 'unavailable' when migration
 * 0005 has not been applied yet (missing-table error) or Supabase is
 * not configured — the UI then shows its clear "not available yet"
 * state and never invents a count. Any other failure is 'error'
 * (comments) / a rolled-back toggle (likes).
 *
 * Hosted-only videos (user, 28 Nov 2026 — "everything should work"):
 * a hosted recording has no YouTube id, so it keys its engagement by
 * `hosted:<videos row id>` instead. The 0005 tables' key column is
 * an opaque text key — counts, RLS and the authors RPC behave
 * identically — so hosted Watch pages get real comments and likes
 * with no schema change.
 */
export function useVideoEngagement(
  youtubeVideoId: string | null,
  videoRowId: string | null,
  user: EngagementUser | null,
) {
  const userId = user?.id ?? null;
  const userName = user?.displayName ?? null;
  /** The engagement key: the YouTube id, or `hosted:<row id>` for a
   *  hosted-only recording; null when the watch resolved to neither. */
  const engagementKey =
    youtubeVideoId ?? (videoRowId ? `hosted:${videoRowId}` : null);
  const loadKey = `${engagementKey ?? ''}|${userId ?? ''}`;

  const [commentsEntry, setCommentsEntry] = useState<{ key: string; data: CommentsData } | null>(
    null,
  );
  const [likeEntry, setLikeEntry] = useState<{ key: string; data: LikeData } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Author payloads seen so far (from fetches), keyed by user id —
  // realtime-inserted comments resolve their author from here, and
  // an unknown author triggers one authors-RPC refresh.
  const authorsRef = useRef<Record<string, CommentAuthorInfo>>({});
  // Paging frontier for "load older" (scale pass, 29 Nov 2026):
  // the (created_at, id) cursor of the oldest comment the server
  // has handed us. Tracked in a ref — not read off the rendered
  // list — because the rendered list is window-trimmed (below) and
  // its last element is no longer the frontier once realtime
  // inserts have pushed the frontier rows out of the window.
  const tailCursorRef = useRef<{ createdAt: string; id: string } | null>(null);
  const loadKeyRef = useRef(loadKey);
  useEffect(() => {
    loadKeyRef.current = loadKey;
  }, [loadKey]);
  const userIdRef = useRef(userId);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);
  const userNameRef = useRef(userName);
  useEffect(() => {
    userNameRef.current = userName;
  }, [userName]);
  // Guards a double-tap racing its own optimistic update.
  const likeBusyRef = useRef(false);

  const commentsData: CommentsData = useMemo(
    () =>
      commentsEntry?.key === loadKey
        ? commentsEntry.data
        : { status: 'loading', comments: [], count: null, hasMore: false },
    [commentsEntry, loadKey],
  );
  const likeData: LikeData = useMemo(
    () =>
      likeEntry?.key === loadKey
        ? likeEntry.data
        : (likeStateCache.get(loadKey) ?? { status: 'loading', count: 0, likedByMe: false }),
    [likeEntry, loadKey],
  );

  // ── Load comments + likes for the current video ────────────────────
  // Every setState sits behind the awaited allSettled: an
  // unconfigured backend rejects through the same path as a
  // missing-table error (both mean 'unavailable'), so the effect
  // below never calls setState synchronously.
  const load = useCallback(async () => {
    const fetchComments = async (): Promise<CommentsData> => {
      if (!engagementKey || !isSupabaseConfigured) throw UNAVAILABLE_SENTINEL;
      const page = await fetchVideoComments(engagementKey, {
        ownUserId: userId,
        ownName: userName,
      });
      const frontier = page.comments[page.comments.length - 1];
      tailCursorRef.current = frontier
        ? { createdAt: frontier.created_at, id: frontier.id }
        : null;
      for (const comment of page.comments) {
        authorsRef.current[comment.user_id] = comment.author;
      }
      return {
        status: 'ready',
        comments: page.comments,
        count: page.totalCount,
        hasMore: page.hasMore,
      };
    };
    const fetchLikes = async (): Promise<LikeData> => {
      if (!engagementKey || !isSupabaseConfigured) throw UNAVAILABLE_SENTINEL;
      const state = await fetchVideoLikeState(engagementKey, userId);
      return { status: 'ready', count: state.count, likedByMe: state.likedByMe };
    };
    const [commentsResult, likesResult] = await Promise.allSettled([
      fetchComments(),
      fetchLikes(),
    ]);
    if (commentsResult.status === 'fulfilled') {
      setCommentsEntry({ key: loadKey, data: commentsResult.value });
    } else {
      setCommentsEntry({
        key: loadKey,
        data: {
          status: statusForFailure(commentsResult.reason),
          comments: [],
          count: null,
          hasMore: false,
        },
      });
    }
    if (likesResult.status === 'fulfilled') {
      likeStateCache.set(loadKey, likesResult.value);
      setLikeEntry({ key: loadKey, data: likesResult.value });
    } else {
      setLikeEntry({
        key: loadKey,
        data: { status: statusForFailure(likesResult.reason), count: 0, likedByMe: false },
      });
    }
  }, [engagementKey, userId, userName, loadKey]);

  useEffect(() => {
    // No cleanup needed: load() writes KEYED entries, so a stale
    // video's late result lands under its own key and is simply
    // never read (derived values only match the current key). The
    // microtask hop keeps every setState inside load()'s async
    // continuations rather than the effect body itself.
    void Promise.resolve().then(load);
  }, [load]);

  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  // ── Realtime: other devices' comments arrive live (bug fix) ──────
  // Until now Watch comments only ever arrived on fetch/refresh:
  // there was NO subscription here at all (and until migration 0009
  // the table was not in the realtime publication either). Inserts
  // merge by id — the sender's own optimistic row already carries
  // the real server id, so the echo dedupes against it. Updates
  // with is_removed (admin moderation) and deletes remove the row.
  // Before 0009 the subscription simply never fires; the foreground
  // refetch below is the safety net either way.
  useEffect(() => {
    if (!engagementKey || !isSupabaseConfigured) return;
    const refreshAuthors = () => {
      void fetchCommentAuthors(engagementKey)
        .then((map) => {
          authorsRef.current = { ...authorsRef.current, ...map };
          setCommentsEntry((prev) => {
            if (!prev || prev.key !== loadKeyRef.current) return prev;
            let changed = false;
            const comments = prev.data.comments.map((comment) => {
              const known = map[comment.user_id];
              if (!known) return comment;
              changed = true;
              return { ...comment, author: known };
            });
            return changed ? { key: prev.key, data: { ...prev.data, comments } } : prev;
          });
        })
        .catch(() => undefined);
    };
    const mergeRemoteInsert = (row: VideoComment) => {
      if (row.is_removed) return;
      const key = loadKeyRef.current;
      let inserted = false;
      setCommentsEntry((prev) => {
        if (!prev || prev.key !== key || prev.data.status !== 'ready') return prev;
        if (prev.data.comments.some((c) => c.id === row.id)) return prev;
        inserted = true;
        const author: CommentAuthorInfo = authorsRef.current[row.user_id] ?? {
          displayName: row.user_id === userIdRef.current ? userNameRef.current : null,
          avatarId: null,
          avatarUrl: null,
          isAdmin: false,
        };
        // SCALE WINDOW: keep the newest COMMENTS_WINDOW comments in
        // memory during a long watch. The list is newest-first, so
        // the tail is trimmed; the dropped rows are exactly what
        // "load older" re-fetches from tailCursorRef, and hasMore
        // is forced true when anything was dropped.
        const merged = [{ ...row, author }, ...prev.data.comments];
        const trimmed = merged.length > COMMENTS_WINDOW;
        return {
          key,
          data: {
            ...prev.data,
            comments: trimmed ? merged.slice(0, COMMENTS_WINDOW) : merged,
            hasMore: trimmed ? true : prev.data.hasMore,
            count: prev.data.count == null ? prev.data.count : prev.data.count + 1,
          },
        };
      });
      if (inserted && !(row.user_id in authorsRef.current)) refreshAuthors();
    };
    const removeRemote = (commentId: string) => {
      const key = loadKeyRef.current;
      setCommentsEntry((prev) => {
        if (!prev || prev.key !== key) return prev;
        if (!prev.data.comments.some((c) => c.id === commentId)) return prev;
        return {
          key,
          data: {
            ...prev.data,
            comments: prev.data.comments.filter((c) => c.id !== commentId),
            count: prev.data.count == null ? prev.data.count : Math.max(0, prev.data.count - 1),
          },
        };
      });
    };
    // GAP REFETCH (Phase 2): on a RE-subscribe (socket reconnect),
    // refetch the newest page and merge it through the very same
    // id-deduped insert path — comments posted during the gap land,
    // comments already shown are skipped by id. The page is
    // newest-first and mergeRemoteInsert PREPENDS, so it is fed
    // oldest-first to leave the merged newcomers in list order.
    const gapRefetch = () => {
      void fetchVideoComments(engagementKey, {
        ownUserId: userIdRef.current,
        ownName: userNameRef.current,
      })
        .then((page) => {
          for (const comment of page.comments) {
            authorsRef.current[comment.user_id] = comment.author;
          }
          for (const comment of [...page.comments].reverse()) {
            mergeRemoteInsert(comment);
          }
        })
        .catch(() => undefined);
    };
    // DP CHANGES (Phase 2): a member who changes their avatar pick
    // is patched in place on this already-loaded list — their
    // comments keep their rows, only the author payload moves. The
    // authors cache moves too, so their next insert renders the
    // new pick immediately. A null avatarUrl in the event means
    // "no photo change" — the known photo stands.
    const patchAuthorAvatar = (change: AvatarChange) => {
      const known = authorsRef.current[change.userId];
      // Admin-exclusivity guard (see config/avatars): the
      // admin-only pick only lands for an admin author.
      const nextAvatarId = profileAvatarId(change.avatarId, known?.isAdmin ?? false);
      authorsRef.current[change.userId] = {
        displayName: known?.displayName ?? null,
        avatarId: nextAvatarId,
        avatarUrl: change.avatarUrl ?? known?.avatarUrl ?? null,
        isAdmin: known?.isAdmin ?? false,
      };
      const key = loadKeyRef.current;
      setCommentsEntry((prev) => {
        if (!prev || prev.key !== key) return prev;
        let changed = false;
        const comments = prev.data.comments.map((comment) => {
          if (comment.user_id !== change.userId) return comment;
          changed = true;
          return {
            ...comment,
            author: {
              ...comment.author,
              avatarId: nextAvatarId,
              avatarUrl: change.avatarUrl ?? comment.author.avatarUrl,
            },
          };
        });
        return changed ? { key, data: { ...prev.data, comments } } : prev;
      });
    };
    const unsubscribeComments = subscribeToVideoComments(engagementKey, {
      onInsert: mergeRemoteInsert,
      onUpdate: (row) => {
        if (row.is_removed) removeRemote(row.id);
      },
      onDelete: removeRemote,
      onResubscribed: gapRefetch,
    });
    const unsubscribeAvatar = subscribeAvatarChanges(patchAuthorAvatar);
    return () => {
      unsubscribeComments();
      unsubscribeAvatar();
    };
  }, [engagementKey]);

  // Safety net: returning to the app refetches, so anything the
  // socket missed (or everything, before migration 0009) lands.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void loadRef.current();
    });
    return () => sub.remove();
  }, []);

  /** Manual retry (comments error state): back to loading, then load. */
  const retryLoad = useCallback(() => {
    setCommentsEntry({ key: loadKey, data: { status: 'loading', comments: [], count: null, hasMore: false } });
    void load();
  }, [load, loadKey]);

  // ── Comments: page older, post, delete ─────────────────────────────
  const loadMoreComments = useCallback(async () => {
    if (!engagementKey || loadingMore || !commentsData.hasMore || commentsData.comments.length === 0) {
      return;
    }
    setLoadingMore(true);
    try {
      // Page from the tracked frontier, not the rendered list's
      // tail: after a window trim the rendered tail is NEWER than
      // the frontier, and paging from it would skip comments.
      const tail = commentsData.comments[commentsData.comments.length - 1];
      const page = await fetchVideoComments(engagementKey, {
        beforeCreatedAt: tailCursorRef.current?.createdAt ?? tail.created_at,
        beforeId: tailCursorRef.current?.id ?? tail.id,
        ownUserId: userId,
        ownName: userName,
      });
      const frontier = page.comments[page.comments.length - 1];
      if (frontier) {
        tailCursorRef.current = { createdAt: frontier.created_at, id: frontier.id };
      }
      for (const comment of page.comments) {
        authorsRef.current[comment.user_id] = comment.author;
      }
      setCommentsEntry((prev) => {
        if (prev?.key !== loadKey) return prev;
        const seen = new Set(prev.data.comments.map((c) => c.id));
        return {
          key: loadKey,
          data: {
            ...prev.data,
            comments: [...prev.data.comments, ...page.comments.filter((c) => !seen.has(c.id))],
            hasMore: page.hasMore,
          },
        };
      });
    } catch {
      // Keep what is loaded; the footer simply stops offering more.
      setCommentsEntry((prev) =>
        prev?.key === loadKey ? { key: loadKey, data: { ...prev.data, hasMore: false } } : prev,
      );
    } finally {
      setLoadingMore(false);
    }
  }, [engagementKey, loadingMore, commentsData, userId, userName, loadKey]);

  const postComment = useCallback(
    async (body: string): Promise<boolean> => {
      if (!engagementKey || !userId || posting) return false;
      setPosting(true);
      setPostError(null);
      try {
        const row = await postVideoComment(userId, engagementKey, videoRowId, body);
        setCommentsEntry((prev) =>
          prev?.key === loadKey
            ? {
                key: loadKey,
                data: {
                  ...prev.data,
                  comments: [
                    {
                      ...row,
                      author: { displayName: userName, avatarId: null, avatarUrl: null, isAdmin: false },
                    },
                    ...prev.data.comments,
                  ],
                  count: prev.data.count == null ? prev.data.count : prev.data.count + 1,
                },
              }
            : prev,
        );
        return true;
      } catch (e) {
        setPostError(
          isEngagementUnavailable(e)
            ? 'Comments are not available yet — nothing was posted.'
            : e instanceof Error
              ? e.message
              : 'Could not post your comment. Please try again.',
        );
        return false;
      } finally {
        setPosting(false);
      }
    },
    [engagementKey, userId, videoRowId, posting, userName, loadKey],
  );

  const deleteComment = useCallback(
    async (commentId: string): Promise<boolean> => {
      const existing = commentsData.comments.find((c) => c.id === commentId);
      if (!existing) return false;
      // Optimistic remove; restored in place on failure.
      const applyRemove = (remove: boolean) =>
        setCommentsEntry((prev) => {
          if (prev?.key !== loadKey) return prev;
          const has = prev.data.comments.some((c) => c.id === commentId);
          if (remove === has) return prev;
          const comments = remove
            ? prev.data.comments.filter((c) => c.id !== commentId)
            : [...prev.data.comments, existing].sort((a, b) => {
                // Newest-first, with the (created_at, id) pair
                // tiebreak the fetch itself uses.
                if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
                return a.id < b.id ? 1 : -1;
              });
          return {
            key: loadKey,
            data: {
              ...prev.data,
              comments,
              count:
                prev.data.count == null
                  ? prev.data.count
                  : Math.max(0, prev.data.count + (remove ? -1 : 1)),
            },
          };
        });
      applyRemove(true);
      setDeleteError(null);
      try {
        await deleteVideoComment(commentId);
        return true;
      } catch (e) {
        applyRemove(false);
        // Surface WHY (bug fix: the restore used to be silent, so a
        // delete that RLS filtered to zero rows looked like the app
        // ignoring the tap). The service throws a clear message for
        // the zero-row case; anything else gets the generic one.
        setDeleteError(
          e instanceof Error && e.message
            ? e.message
            : 'Your comment could not be deleted. Please try again.',
        );
        return false;
      }
    },
    [commentsData.comments, loadKey],
  );

  // ── Like toggle: optimistic, persisted, rolled back on failure ────
  const toggleLike = useCallback(async (): Promise<ToggleLikeOutcome> => {
    if (!engagementKey || !userId || likeBusyRef.current) return 'failed';
    if (likeData.status === 'unavailable') return 'unavailable';
    // Never toggle from a not-yet-loaded state (audit P2, 28 Nov
    // 2026): the optimistic apply() no-ops against the placeholder
    // entry, the DB write still lands, and the in-flight initial
    // fetch then resolves with pre-toggle state — the like visibly
    // vanished until reload even though the row existed.
    if (likeData.status !== 'ready') return 'failed';
    likeBusyRef.current = true;
    const next = !likeData.likedByMe;
    const apply = (liked: boolean, countDelta: number, status?: EngagementStatus) => {
      // Keep the module cache in step (fault 53): a remount must
      // show the toggled value, not the pre-toggle fetch.
      const cached = likeStateCache.get(loadKey);
      if (cached) {
        likeStateCache.set(loadKey, {
          status: status ?? cached.status,
          likedByMe: liked,
          count: Math.max(0, cached.count + countDelta),
        });
      }
      setLikeEntry((prev) =>
        prev?.key === loadKey
          ? {
              key: loadKey,
              data: {
                status: status ?? prev.data.status,
                likedByMe: liked,
                count: Math.max(0, prev.data.count + countDelta),
              },
            }
          : prev,
      );
    };
    apply(next, next ? 1 : -1);
    try {
      await setVideoLiked(userId, engagementKey, videoRowId, next);
      return 'ok';
    } catch (e) {
      apply(!next, next ? -1 : 1, isEngagementUnavailable(e) ? 'unavailable' : undefined);
      return isEngagementUnavailable(e) ? 'unavailable' : 'failed';
    } finally {
      likeBusyRef.current = false;
    }
  }, [engagementKey, userId, videoRowId, likeData, loadKey]);

  return {
    commentsStatus: commentsData.status,
    comments: commentsData.comments,
    commentCount: commentsData.count,
    commentsHasMore: commentsData.hasMore,
    loadingMore,
    loadMoreComments,
    posting,
    postError,
    postComment,
    deleteComment,
    deleteError,
    retryLoad,
    likeStatus: likeData.status,
    likeCount: likeData.count,
    likedByMe: likeData.likedByMe,
    toggleLike,
  };
}
