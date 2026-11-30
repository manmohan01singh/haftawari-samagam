import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { isSupabaseConfigured } from '../../lib/supabase';
import { useAuth } from '../auth/AuthContext';
import { extractMetadataProfile } from '../auth/profileSync';
import type { ChatMessage } from '../../types/database';
import * as chatService from './chatService';
import type { ChatAuthor, ChatMessageWithAuthor } from './types';
import { subscribeAvatarChanges } from '../avatar/profileBroadcast';
import { profileAvatarId } from '../../config/avatars';

/** The signed-in user as chat needs them. */
export interface ChatUser {
  id: string;
  displayName: string | null;
  /**
   * The user's OWN real profile photo (profiles.avatar_url, i.e. the
   * synced Google DP) when known. Only ever populated for the
   * signed-in user themselves — other participants' rows carry no
   * avatar data (session_participant_names returns names only), so
   * their rows keep the coloured-initial treatment.
   */
  avatarUrl?: string | null;
  /** From profiles.role when known; admins may read chat without joining. */
  isAdmin: boolean;
}

export interface UseSessionChatOptions {
  /**
   * Real participant count supplied by the host (e.g. the session's
   * Realtime Presence snapshot). Takes precedence over the table count.
   * Leave undefined to let the hook derive it — the derived count is
   * only shown when the caller may read the roster under RLS (joined
   * participant or admin); otherwise the count stays `null` (hidden),
   * never guessed.
   */
  participantCount?: number;
  /**
   * Signed-in user supplied by the host (e.g. from the app AuthContext).
   * `undefined` = the hook resolves auth itself from Supabase;
   * `null` = definitely signed out.
   */
  currentUser?: ChatUser | null;
  /**
   * Whether the user has joined the session. `undefined` = the hook
   * checks `session_participants` for the signed-in user.
   */
  hasJoined?: boolean;
  /**
   * Extra author names the host knows out-of-band — e.g. the Presence
   * roster, where members broadcast their own display name. Profile
   * reads win; this map fills the gaps.
   */
  authorNames?: Record<string, string | null>;
  /** History page size (default 50). */
  pageSize?: number;
}

export interface UseSessionChatResult {
  /** False when Supabase env vars are missing — chat cannot run. */
  configured: boolean;
  authLoading: boolean;
  user: ChatUser | null;
  /** null while unknown/checking. Admins count as able to read chat. */
  hasJoined: boolean | null;
  /** Real count, or null when not knowable — UI must hide it then. */
  participantCount: number | null;
  messages: ChatMessageWithAuthor[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  loadMore: () => void;
  listError: string | null;
  sending: boolean;
  sendError: string | null;
  /**
   * Optimistic send (Phase 2): the message appears in the list
   * immediately as a 'pending' row; resolves true when it was
   * stored. On failure the row stays, marked 'failed', and
   * retrySend can resend it — the draft is never the only copy.
   */
  send: (body: string) => Promise<boolean>;
  /** Resend one failed optimistic row by its (temporary) id. */
  retrySend: (messageId: string) => Promise<boolean>;
  /**
   * Delete one of the user's OWN stored messages (optimistic; the
   * row is restored and `deleteError` set when the delete fails).
   */
  deleteMessage: (messageId: string) => Promise<boolean>;
  /**
   * Admin only: remove ANY member's message via the moderation
   * path (is_removed). Same optimistic/restore contract as
   * deleteMessage; a no-op for non-admins.
   */
  adminRemoveMessage: (messageId: string) => Promise<boolean>;
  /** Why the last own-message delete failed, or null. */
  deleteError: string | null;
}

const DEFAULT_PAGE_SIZE = 50;
/**
 * In-memory history window (scale pass, 29 Nov 2026): the newest
 * 400 messages are kept loaded during a live; older ones page back
 * in via loadMore (see the trim in mergeMessage). 400 ≈ 8 pages —
 * far beyond what a viewer scrolls mid-samagam, small enough that
 * a multi-hour chat can never grow the list without bound.
 */
const HISTORY_WINDOW = 400;

function sortMessages(list: ChatMessage[]): ChatMessage[] {
  return list.slice().sort((a, b) => {
    const byTime = a.created_at.localeCompare(b.created_at);
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
}

/**
 * Resolve the signed-in chat user. Used by SessionChat when the host
 * passes no `currentUser`, by ChatPreviewCard on its own, and by the
 * Watch/Shorts comment sheets (via the host screens).
 *
 * SINGLE SOURCE OF TRUTH (bug fix, 29 Nov 2026): the identity is
 * derived from the app AuthContext — the same `profiles` row (merged
 * with the auth-metadata first-seed) that Settings, Account, Edit
 * Profile, the header and the bottom nav read. This hook previously
 * kept its OWN one-shot fetch of the row, so after the user edited
 * their name in Edit Profile, Settings showed the new name while
 * comments and chat kept posting under the old one ("Helo") until a
 * full app restart: Edit Profile's save refreshes AuthContext, and
 * nothing else was listening. Deriving from the context makes a name
 * edit land in chat/comment identity immediately, with no restart
 * and no second fetch. When `externalUser` is provided (including
 * `null`) it is used verbatim and no lookup happens.
 */
export function useCurrentChatUser(externalUser?: ChatUser | null): {
  user: ChatUser | null;
  authLoading: boolean;
} {
  const { user: authUser, profile, loading } = useAuth();
  if (externalUser !== undefined) {
    return { user: externalUser ?? null, authLoading: false };
  }
  if (!isSupabaseConfigured) {
    return { user: null, authLoading: false };
  }
  // Pre-migration-0004 the row has no avatar_url; the Google DP still
  // reaches the user's own chat rows via auth metadata. The context
  // profile already merges that in — this is only the fallback for
  // the brief window where the row has not loaded yet.
  const metaAvatar = authUser ? extractMetadataProfile(authUser).avatarUrl : null;
  const user: ChatUser | null = authUser
    ? {
        id: authUser.id,
        displayName: profile?.display_name ?? null,
        avatarUrl: profile?.avatar_url ?? metaAvatar,
        isAdmin: profile?.role === 'admin',
      }
    : null;
  return { user, authLoading: loading };
}

interface KeyedHistory {
  key: string;
  messages: ChatMessage[];
  hasMore: boolean;
}

export function useSessionChat(
  sessionId: string,
  options: UseSessionChatOptions = {},
): UseSessionChatResult {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const { user, authLoading } = useCurrentChatUser(options.currentUser);

  const [fetchedJoined, setFetchedJoined] = useState<{
    key: string;
    value: boolean;
  } | null>(null);
  const [fetchedCount, setFetchedCount] = useState<{
    sessionId: string;
    value: number | null;
  } | null>(null);
  const [history, setHistory] = useState<KeyedHistory>({
    key: '',
    messages: [],
    hasMore: false,
  });
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(
    null,
  );
  const [authors, setAuthors] = useState<Record<string, chatService.AuthorInfo>>({});
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const authorsRef = useRef(authors);
  useEffect(() => {
    authorsRef.current = authors;
  }, [authors]);
  const authorNamesRef = useRef(options.authorNames);
  useEffect(() => {
    authorNamesRef.current = options.authorNames;
  }, [options.authorNames]);

  // ── Join state: host prop > admin > signed-out > fetched row ──────
  const joinKey = user ? `${sessionId}:${user.id}` : null;
  const hasJoined: boolean | null =
    options.hasJoined ??
    (authLoading
      ? null
      : !user
        ? false
        : user.isAdmin
          ? true
          : fetchedJoined && joinKey && fetchedJoined.key === joinKey
            ? fetchedJoined.value
            : null);

  useEffect(() => {
    if (options.hasJoined !== undefined || !isSupabaseConfigured) return;
    if (authLoading || !user || user.isAdmin || !joinKey) return;
    let active = true;
    chatService
      .fetchHasJoined(sessionId, user.id)
      .then((joined) => {
        if (active) setFetchedJoined({ key: joinKey, value: joined });
      })
      .catch(() => {
        if (active) setFetchedJoined({ key: joinKey, value: false });
      });
    return () => {
      active = false;
    };
  }, [options.hasJoined, sessionId, user, authLoading, joinKey]);

  const canRead = Boolean(user) && hasJoined === true;

  // History is keyed by (session, readability): a stale key means "not
  // loaded for this context yet", which drives both the list contents
  // and the loading flag without synchronous setState in effects.
  const loadKey = `${sessionId}:${canRead ? 'in' : 'out'}`;
  const loadKeyRef = useRef(loadKey);
  useEffect(() => {
    loadKeyRef.current = loadKey;
  }, [loadKey]);
  const historyRef = useRef(history);
  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  const rawMessages = useMemo(
    () => (history.key === loadKey ? history.messages : []),
    [history, loadKey],
  );
  const hasMore = history.key === loadKey ? history.hasMore : false;
  const listError =
    errorState && errorState.key === loadKey ? errorState.message : null;
  const loading = canRead && history.key !== loadKey && listError === null;

  /** Merge one stored row into the list (insert, echo, or update). */
  const mergeMessage = useCallback((incoming: ChatMessage) => {
    setHistory((prev) => {
      if (prev.key !== loadKeyRef.current) return prev;
      if (incoming.is_removed) {
        return { ...prev, messages: prev.messages.filter((m) => m.id !== incoming.id) };
      }
      const index = prev.messages.findIndex((m) => m.id === incoming.id);
      if (index >= 0) {
        const next = prev.messages.slice();
        next[index] = incoming;
        return { ...prev, messages: next };
      }
      const merged = sortMessages([...prev.messages, incoming]);
      // SCALE WINDOW (29 Nov 2026): a long live must not grow this
      // list without bound — keep the newest HISTORY_WINDOW
      // messages. The trim is paging-safe: loadMore walks backwards
      // from the oldest LOADED message, so the dropped rows are
      // exactly what "load older" re-fetches first, and hasMore is
      // forced true whenever anything was dropped (they exist).
      if (merged.length > HISTORY_WINDOW) {
        return {
          ...prev,
          messages: merged.slice(merged.length - HISTORY_WINDOW),
          hasMore: true,
        };
      }
      return { ...prev, messages: merged };
    });
  }, []);

  /** Resolve and cache author names for any not-yet-known user ids. */
  const resolveAuthors = useCallback(
    async (userIds: string[]) => {
      const missing = userIds.filter(
        (id) => !(id in authorsRef.current) && !(id in (authorNamesRef.current ?? {})),
      );
      if (missing.length === 0) return;
      try {
        // Preferred source: the session_participant_names RPC
        // (migration 0002) — it can name every participant of this
        // session, which plain profile reads cannot (RLS limits
        // members to their own row). When the RPC is unavailable or
        // leaves ids unanswered, fall back to the direct profile read
        // for the remainder (own row + anything admins may read).
        let found: Record<string, chatService.AuthorInfo> = {};
        try {
          found = await chatService.fetchParticipantNames(sessionId, missing);
        } catch {
          found = {};
        }
        const unanswered = missing.filter((id) => !(id in found));
        if (unanswered.length > 0) {
          const fallback = await chatService.fetchAuthors(unanswered).catch(() => ({}));
          found = { ...fallback, ...found };
        }
        setAuthors((prev) => {
          const next = { ...prev };
          for (const id of missing) {
            // Only cache ids a query actually answered for; the rest
            // stay unknown (and are retried if the caller gains access).
            if (id in found) next[id] = found[id];
          }
          return next;
        });
      } catch {
        // Name resolution is best-effort: messages still render with the
        // neutral fallback label. Never fabricate a name on failure.
      }
    },
    [sessionId],
  );

  // ── Participant count from the roster (only when readable) ───────
  useEffect(() => {
    if (options.participantCount !== undefined || !canRead) return;
    let active = true;
    chatService
      .fetchJoinedParticipantCount(sessionId)
      .then((count) => {
        if (active) setFetchedCount({ sessionId, value: count });
      })
      .catch(() => {
        if (active) setFetchedCount({ sessionId, value: null });
      });
    return () => {
      active = false;
    };
  }, [options.participantCount, sessionId, canRead]);

  const tableCount =
    fetchedCount && fetchedCount.sessionId === sessionId ? fetchedCount.value : null;

  // ── Initial history load ───────────────────────────────────────────
  useEffect(() => {
    if (!isSupabaseConfigured || !canRead) return;
    let active = true;
    chatService
      .listMessagesPage(sessionId, { limit: pageSize })
      .then((page) => {
        if (!active) return;
        setHistory({ key: loadKey, messages: page.messages, hasMore: page.hasMore });
        setErrorState((prev) => (prev && prev.key === loadKey ? null : prev));
        void resolveAuthors(page.messages.map((m) => m.user_id));
      })
      .catch(() => {
        if (!active) return;
        setHistory({ key: loadKey, messages: [], hasMore: false });
        setErrorState({
          key: loadKey,
          message: 'Messages could not be loaded. Please try again.',
        });
      });
    return () => {
      active = false;
    };
  }, [sessionId, canRead, pageSize, resolveAuthors, loadKey]);

  // ── Realtime: inserts + moderation updates ────────────────────────
  useEffect(() => {
    if (!isSupabaseConfigured || !canRead) return;
    let channel: RealtimeChannel | null = null;
    try {
      let firstSubscribe = true;
      channel = chatService.subscribeToChatEvents(sessionId, {
        onInsert: (message) => {
          mergeMessage(message);
          void resolveAuthors([message.user_id]);
        },
        onUpdate: (message) => {
          mergeMessage(message);
        },
        onDelete: (messageId) => {
          setHistory((prev) => ({
            ...prev,
            messages: prev.messages.filter((m) => m.id !== messageId),
          }));
        },
        // GAP RECOVERY (deep-research finding, 28 Nov 2026):
        // Realtime does not replay messages missed while the socket
        // was down — a 30s disconnect silently loses chat. On every
        // RE-subscribe, refetch the latest page and merge it in
        // (mergeMessage dedupes by id). The first subscribe is
        // covered by the initial history load above.
        onSubscribed: () => {
          if (firstSubscribe) {
            firstSubscribe = false;
            return;
          }
          chatService
            .listMessagesPage(sessionId, { limit: pageSize })
            .then((page) => {
              for (const message of page.messages) mergeMessage(message);
              void resolveAuthors(page.messages.map((m) => m.user_id));
            })
            .catch(() => undefined);
        },
      });
    } catch {
      // Subscription failure leaves history + remount reload working;
      // the chat simply is not live until the next mount.
      channel = null;
    }
    return () => {
      if (channel) void chatService.unsubscribeChat(channel);
    };
  }, [sessionId, canRead, mergeMessage, resolveAuthors, pageSize]);

  // ── DP changes: patch known authors in place (Phase 2) ──────────
  // A participant who changes their avatar pick mid-session is
  // re-rendered on every already-loaded message from them — the
  // authors map is the single attachment point for every row, so
  // patching it moves the whole list with no refetch. Only KNOWN
  // authors are patched: an unknown id must stay absent from the
  // map so resolveAuthors still fetches its real name/avatar when
  // its first message renders. A null avatarUrl in the event means
  // "no photo change" — the known photo stands.
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    return subscribeAvatarChanges((change) => {
      setAuthors((prev) => {
        const info = prev[change.userId];
        if (!info) return prev;
        // Admin-exclusivity guard: a live pick change to the
        // admin-only avatar only lands for an admin author.
        const nextAvatarId = profileAvatarId(change.avatarId, info.isAdmin);
        if (info.avatarId === nextAvatarId && change.avatarUrl === null) return prev;
        return {
          ...prev,
          [change.userId]: {
            ...info,
            avatarId: nextAvatarId,
            avatarUrl: change.avatarUrl ?? info.avatarUrl,
          },
        };
      });
    });
  }, []);

  // ── Pagination: walk backwards from the oldest loaded message ────
  const loadMore = useCallback(() => {
    const current = historyRef.current;
    if (!canRead || loadingMore || current.key !== loadKeyRef.current) return;
    if (!current.hasMore || current.messages.length === 0) return;
    const oldest = current.messages[0];
    const keyAtStart = current.key;
    setLoadingMore(true);
    chatService
      .listMessagesPage(sessionId, {
        limit: pageSize,
        beforeCreatedAt: oldest.created_at,
        beforeId: oldest.id,
      })
      .then((page) => {
        setHistory((prev) => {
          if (prev.key !== keyAtStart) return prev;
          const known = new Set(prev.messages.map((m) => m.id));
          const fresh = page.messages.filter((m) => !known.has(m.id));
          return {
            ...prev,
            messages: sortMessages([...fresh, ...prev.messages]),
            hasMore: page.hasMore,
          };
        });
        void resolveAuthors(page.messages.map((m) => m.user_id));
      })
      .catch(() => {
        setErrorState({
          key: keyAtStart,
          message: 'Older messages could not be loaded. Please try again.',
        });
      })
      .finally(() => setLoadingMore(false));
  }, [canRead, loadingMore, sessionId, pageSize, resolveAuthors]);

  // ── Send (optimistic, Phase 2) ─────────────────────────────────────
  // The row appears the moment Send is tapped — a slow network must
  // never make the sangat wonder whether their message went. The
  // temp row carries a 'pending' delivery flag; the stored row
  // replaces it on success (the Realtime echo merges by real id, so
  // whichever arrives first, there is exactly one copy); on failure
  // the row stays as 'failed' with tap-to-retry.
  const [deliveryById, setDeliveryById] = useState<
    Record<string, 'pending' | 'failed'>
  >({});
  const tempCounterRef = useRef(0);
  const inFlightRef = useRef(0);

  const removeMessage = useCallback((id: string) => {
    setHistory((prev) => ({
      ...prev,
      messages: prev.messages.filter((m) => m.id !== id),
    }));
  }, []);

  const setDelivery = useCallback((id: string, state: 'pending' | 'failed' | null) => {
    setDeliveryById((prev) => {
      if (state === null) {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: state };
    });
  }, []);

  const deliver = useCallback(
    async (tempId: string, body: string): Promise<boolean> => {
      if (!user) return false;
      inFlightRef.current += 1;
      setSending(inFlightRef.current > 0);
      try {
        const stored = await chatService.sendMessageReturning(sessionId, user.id, body);
        removeMessage(tempId);
        setDelivery(tempId, null);
        mergeMessage(stored);
        return true;
      } catch {
        setDelivery(tempId, 'failed');
        setSendError('A message could not be sent — tap it in the list to retry.');
        return false;
      } finally {
        inFlightRef.current -= 1;
        setSending(inFlightRef.current > 0);
      }
    },
    [user, sessionId, mergeMessage, removeMessage, setDelivery],
  );

  const send = useCallback(
    async (body: string): Promise<boolean> => {
      if (!user || hasJoined !== true) return false;
      const trimmed = body.trim();
      if (!trimmed) return false;
      setSendError(null);
      tempCounterRef.current += 1;
      const tempId = `pending:${Date.now()}:${tempCounterRef.current}`;
      const temp: ChatMessage = {
        id: tempId,
        session_id: sessionId,
        user_id: user.id,
        body: trimmed,
        is_removed: false,
        created_at: new Date().toISOString(),
      };
      setDelivery(tempId, 'pending');
      mergeMessage(temp);
      return deliver(tempId, trimmed);
    },
    [user, hasJoined, sessionId, mergeMessage, deliver, setDelivery],
  );

  const retrySend = useCallback(
    async (messageId: string): Promise<boolean> => {
      if (!user || hasJoined !== true) return false;
      const temp = historyRef.current.messages.find((m) => m.id === messageId);
      if (!temp) return false;
      setSendError(null);
      setDelivery(messageId, 'pending');
      return deliver(messageId, temp.body);
    },
    [user, hasJoined, deliver, setDelivery],
  );

  // ── Delete own message (bug fix, 29 Nov 2026) ────────────────────
  // Session chat had NO delete path at all in the UI, and chat_messages
  // had no own-row DELETE policy until migration 0009. Optimistic
  // remove; on failure the row is restored AND the reason is surfaced
  // (deleteError) — never a silent restore.
  const deleteMessage = useCallback(
    async (messageId: string): Promise<boolean> => {
      if (!user) return false;
      const existing = historyRef.current.messages.find((m) => m.id === messageId);
      if (!existing || existing.user_id !== user.id) return false;
      // Optimistic temp rows (pending:/failed delivery) exist only
      // on this device — nothing was ever stored, so "deleting" one
      // is a purely local removal. Sending a temp id to the server
      // delete would guaranteed-match zero rows and surface the
      // misleading different-account error (the row components
      // already gate the affordance off for these rows; this guard
      // makes the hook itself honour the same contract).
      if (messageId.startsWith('pending:') || deliveryById[messageId]) {
        removeMessage(messageId);
        setDelivery(messageId, null);
        return true;
      }
      setDeleteError(null);
      removeMessage(messageId);
      try {
        await chatService.deleteOwnMessage(messageId);
        return true;
      } catch (e) {
        mergeMessage(existing);
        setDeleteError(
          e instanceof Error && e.message
            ? e.message
            : 'Your message could not be deleted. Please try again.',
        );
        return false;
      }
    },
    [user, removeMessage, mergeMessage, deliveryById, setDelivery],
  );

  // ── Admin remove (user order, 29 Nov 2026) ─────────────────────
  // An admin can remove ANYONE's message in context — wired to the
  // existing moderation path (chatService.removeMessage →
  // is_removed = true, allowed by 0001's chat_admin_update policy).
  // Optimistic drop; the realtime UPDATE echo (is_removed) removes
  // it on every other client through the subscription handler.
  // Failure restores the row and surfaces the reason, same
  // contract as deleteMessage.
  const adminRemoveMessage = useCallback(
    async (messageId: string): Promise<boolean> => {
      if (!user?.isAdmin) return false;
      const existing = historyRef.current.messages.find((m) => m.id === messageId);
      if (!existing || existing.user_id === user.id) return false;
      setDeleteError(null);
      removeMessage(messageId);
      try {
        await chatService.removeMessage(messageId);
        return true;
      } catch (e) {
        mergeMessage(existing);
        setDeleteError(
          e instanceof Error && e.message
            ? e.message
            : 'That message could not be removed. Please try again.',
        );
        return false;
      }
    },
    [user, removeMessage, mergeMessage],
  );

  // ── Attach authors (profile read > host map > own name > unknown) ─
  const messages = useMemo<ChatMessageWithAuthor[]>(
    () =>
      rawMessages.map((message) => {
        const info = authors[message.user_id];
        const isOwn = Boolean(user) && message.user_id === user?.id;
        const author: ChatAuthor = {
          userId: message.user_id,
          displayName:
            info?.displayName ??
            options.authorNames?.[message.user_id] ??
            (isOwn ? (user?.displayName ?? null) : null),
          // Another member's built-in pick / photo (migration 0009):
          // their rows now render the avatar THEY chose, not only on
          // their own device. The viewer's own row is rendered from
          // the device pick by the host, as before.
          avatarId: info?.avatarId ?? null,
          avatarUrl: info?.avatarUrl ?? (isOwn ? (user?.avatarUrl ?? null) : null),
          // Admin flag (user order, 29 Nov 2026): from the author
          // payload (migration 0011), or — for the viewer's own
          // rows — from their own profile role, which the hook
          // already resolved. Drives the Admin badge + tint.
          isAdmin: info?.isAdmin ?? (isOwn ? (user?.isAdmin ?? false) : false),
        };
        const delivery = deliveryById[message.id];
        return delivery ? { ...message, author, delivery } : { ...message, author };
      }),
    [rawMessages, authors, options.authorNames, user, deliveryById],
  );

  return {
    configured: isSupabaseConfigured,
    authLoading,
    user,
    hasJoined,
    participantCount: options.participantCount ?? tableCount,
    messages,
    loading,
    loadingMore,
    hasMore,
    loadMore,
    listError,
    sending,
    sendError,
    send,
    retrySend,
    deleteMessage,
    adminRemoveMessage,
    deleteError,
  };
}
