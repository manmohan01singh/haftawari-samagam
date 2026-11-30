import type { RealtimeChannel } from '@supabase/supabase-js';
import { requireSupabase } from '../../lib/supabase';
import { profileAvatarId } from '../../config/avatars';
import { uniqueTopic } from '../sessions/sessionService';
import type { ChatMessage, Profile } from '../../types/database';

/**
 * What other clients may know about a chat author: the real display
 * name, their built-in avatar pick (profiles.avatar_id, migration
 * 0009 — validated against the registry) and their real photo
 * (profiles.avatar_url). Fields the backend cannot supply yet
 * (pre-0009) read as null, never as a guess.
 */
export interface AuthorInfo {
  displayName: string | null;
  avatarId: string | null;
  avatarUrl: string | null;
  /**
   * The author is an admin (migration 0011 widens the author RPCs
   * with is_admin). Pre-0011 the key is absent and this reads
   * false — fail-soft, no highlight is ever guessed.
   */
  isAdmin: boolean;
}

function toAuthorInfo(row: {
  display_name: string | null;
  avatar_id?: string | null;
  avatar_url?: string | null;
  is_admin?: boolean | null;
  role?: string | null;
}): AuthorInfo {
  // RPC rows (0011) carry is_admin; direct profile rows (readable
  // by admins / for oneself) carry the role itself. Either is
  // proof; absence of both is "not known to be admin" → false.
  const isAdmin = row.is_admin === true || row.role === 'admin';
  return {
    displayName: row.display_name,
    // Admin-exclusivity guard: the admin-only avatar id on a
    // non-admin profile reads as "no pick" (see config/avatars).
    avatarId: profileAvatarId(row.avatar_id, isAdmin),
    avatarUrl: row.avatar_url ?? null,
    isAdmin,
  };
}

/**
 * Session chat service — interfaces wired to Supabase.
 * Phase 1: queries + Realtime subscription are real; rate limiting /
 * spam protection are enforced server-side in a later phase (documented
 * in docs/ARCHITECTURE.md). Messages are always real user messages —
 * nothing is seeded or fabricated.
 */

export async function listMessages(
  sessionId: string,
  limit = 100,
): Promise<ChatMessage[]> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('chat_messages')
    .select('*')
    .eq('session_id', sessionId)
    .eq('is_removed', false)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as ChatMessage[];
}

export async function sendMessage(
  sessionId: string,
  userId: string,
  body: string,
): Promise<void> {
  const supabase = requireSupabase();
  const trimmed = body.trim();
  if (!trimmed) throw new Error('Message body must not be empty.');
  const { error } = await supabase
    .from('chat_messages')
    .insert({ session_id: sessionId, user_id: userId, body: trimmed });
  if (error) throw error;
}

/** Admin-only (RLS enforces the role); removes a message from view. */
export async function removeMessage(messageId: string): Promise<void> {
  const supabase = requireSupabase();
  const { error } = await supabase
    .from('chat_messages')
    .update({ is_removed: true })
    .eq('id', messageId);
  if (error) throw error;
}

/**
 * Delete the caller's OWN message (hard delete). The own-row DELETE
 * policy arrives with migration 0009 — 0001 gave chat_messages no
 * delete policy at all, so before 0009 this delete is filtered by
 * RLS to zero rows.
 *
 * Confirmation follows the shared contract (deepest fix, 29 Nov
 * 2026 — see deleteVideoComment): the DELETE's representation
 * response proved unreliable (rows deleted server-side read back
 * as zero), so success is judged by the row's EXISTENCE on a plain
 * select afterwards: gone → deleted; still there → a clear error
 * instead of letting the UI believe the delete worked.
 */
export async function deleteOwnMessage(messageId: string): Promise<void> {
  const supabase = requireSupabase();
  const { error } = await supabase.from('chat_messages').delete().eq('id', messageId);
  if (error) throw error;
  const { data: remaining, error: checkError } = await supabase
    .from('chat_messages')
    .select('id')
    .eq('id', messageId)
    .maybeSingle();
  if (checkError) throw checkError;
  if (remaining) {
    throw new Error(
      'That message could not be deleted. It may have been sent from a different signed-in account.',
    );
  }
}

export interface ListMessagesPageOptions {
  /** Page size (default 50). */
  limit?: number;
  /** Cursor: only messages strictly older than this ISO timestamp. */
  beforeCreatedAt?: string;
    beforeId?: string;
}

export interface ListMessagesPage {
  /** Messages in ascending chronological order (oldest first). */
  messages: ChatMessage[];
  /** True when a full page came back, i.e. older messages may exist. */
  hasMore: boolean;
}

/**
 * One page of chat history, newest page first by default. Pass the
 * oldest loaded message's `created_at` as `beforeCreatedAt` to walk
 * backwards (scroll-up pagination). Removed messages are excluded —
 * members never see them (RLS enforces the same rule server-side).
 */
export async function listMessagesPage(
  sessionId: string,
  options: ListMessagesPageOptions = {},
): Promise<ListMessagesPage> {
  const supabase = requireSupabase();
  const limit = options.limit ?? 50;
  let query = supabase
    .from('chat_messages')
    .select('*')
    .eq('session_id', sessionId)
    .eq('is_removed', false)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (options.beforeCreatedAt) {
    // Page on the (created_at, id) PAIR (audit P2, 28 Nov 2026): a
    // bare created_at cursor silently skips every message sharing
    // the boundary row's exact timestamp — in a busy live chat,
    // several messages land in the same instant and a slice of
    // history became unreachable by scrolling.
    query = options.beforeId
      ? query.or(
          `created_at.lt.${options.beforeCreatedAt},and(created_at.eq.${options.beforeCreatedAt},id.lt.${options.beforeId})`,
        )
      : query.lt('created_at', options.beforeCreatedAt);
  }
  const { data, error } = await query;
  if (error) throw error;
  const rows = ((data ?? []) as ChatMessage[]).slice().reverse();
  return { messages: rows, hasMore: rows.length === limit };
}

/**
 * Send a message and return the stored row (real id + server
 * timestamp), so the UI can merge it immediately and de-duplicate the
 * Realtime echo by id. RLS rejects the insert unless the caller is a
 * joined participant of the session posting as themselves.
 */
export async function sendMessageReturning(
  sessionId: string,
  userId: string,
  body: string,
): Promise<ChatMessage> {
  const supabase = requireSupabase();
  const trimmed = body.trim();
  if (!trimmed) throw new Error('Message body must not be empty.');
  if (trimmed.length > 1000) throw new Error('Message is too long (max 1000 characters).');
  const { data, error } = await supabase
    .from('chat_messages')
    .insert({ session_id: sessionId, user_id: userId, body: trimmed })
    .select('*')
    .single();
  if (error) throw error;
  return data as ChatMessage;
}

/**
 * Resolve author info for a set of author ids from `profiles`.
 * Returns a map containing ONLY the rows the caller may read: RLS
 * limits members to their own profile (admins read all), so ids absent
 * from the map are genuinely unknowable to this caller — callers must
 * treat them as "author unknown", never guess. Before migration 0009
 * the avatar_id column does not exist; the select then fails and is
 * retried without it (names + photo still resolve).
 */
export async function fetchAuthors(
  userIds: string[],
): Promise<Record<string, AuthorInfo>> {
  const unique = Array.from(new Set(userIds)).filter(Boolean);
  if (unique.length === 0) return {};
  const supabase = requireSupabase();
  type ProfileRow = Pick<Profile, 'id' | 'display_name' | 'avatar_url' | 'avatar_id' | 'role'>;
  let rows: ProfileRow[];
  const full = await supabase
    .from('profiles')
    .select('id, display_name, avatar_url, avatar_id, role')
    .in('id', unique);
  if (full.error) {
    const fallback = await supabase
      .from('profiles')
      .select('id, display_name, avatar_url')
      .in('id', unique);
    if (fallback.error) throw fallback.error;
    rows = (fallback.data ?? []) as ProfileRow[];
  } else {
    rows = (full.data ?? []) as ProfileRow[];
  }
  const map: Record<string, AuthorInfo> = {};
  for (const row of rows) {
    map[row.id] = toAuthorInfo(row);
  }
  return map;
}

/**
 * Display names of a session's participants via the
 * `session_participant_names` RPC (migration 0002). The function is
 * SECURITY DEFINER and returns names ONLY for participants of the
 * session, and only when the caller is a participant or an admin —
 * precisely the set of chat authors a reader may legitimately label.
 * Throws when the RPC is unavailable (e.g. migration not applied yet)
 * so callers can fall back to `fetchAuthors`.
 */
export async function fetchParticipantNames(
  sessionId: string,
  userIds: string[],
): Promise<Record<string, AuthorInfo>> {
  const wanted = new Set(Array.from(new Set(userIds)).filter(Boolean));
  if (wanted.size === 0) return {};
  const supabase = requireSupabase();
  const { data, error } = await supabase.rpc('session_participant_names', {
    p_session_id: sessionId,
  });
  if (error) throw error;
  const map: Record<string, AuthorInfo> = {};
  for (const row of (data ?? []) as {
    user_id: string;
    display_name: string | null;
    avatar_id?: string | null;
    avatar_url?: string | null;
    is_admin?: boolean | null;
  }[]) {
    if (wanted.has(row.user_id)) map[row.user_id] = toAuthorInfo(row);
  }
  return map;
}

/** The caller's own profile row (always readable under RLS), or null. */
export async function fetchOwnProfile(userId: string): Promise<Profile | null> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  return (data as Profile | null) ?? null;
}

/**
 * Whether `userId` currently has a `joined` participant row for the
 * session. A user can always read their own participant row under RLS,
 * so this is reliable for the caller themselves.
 */
export async function fetchHasJoined(sessionId: string, userId: string): Promise<boolean> {
  const supabase = requireSupabase();
  const { data, error } = await supabase
    .from('session_participants')
    .select('state')
    .eq('session_id', sessionId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data?.state === 'joined';
}

/**
 * REAL joined-participant count from `session_participants`.
 * Only meaningful when the caller is themselves a participant or an
 * admin — the roster is readable to them under RLS. For anyone else
 * RLS hides the roster and this count would be wrong, so callers must
 * gate on `fetchHasJoined` / admin role and otherwise show no count.
 */
export async function fetchJoinedParticipantCount(sessionId: string): Promise<number> {
  const supabase = requireSupabase();
  const { count, error } = await supabase
    .from('session_participants')
    .select('*', { count: 'exact', head: true })
    .eq('session_id', sessionId)
    .eq('state', 'joined');
  if (error) throw error;
  return count ?? 0;
}

export interface ChatSubscriptionHandlers {
  onInsert?: (message: ChatMessage) => void;
  /** Fires on updates — e.g. an admin setting `is_removed`. */
  onUpdate?: (message: ChatMessage) => void;
  /** Fires on deletes (own-message delete, 0009) with the row id. */
  onDelete?: (messageId: string) => void;
  /** Fires on EVERY (re)subscription — the gap-recovery hook. */
  onSubscribed?: () => void;
}

/**
 * Subscribe to inserts AND updates on a session's chat. The update
 * stream is how a moderation removal reaches already-open chats; note
 * Supabase Realtime applies RLS to change events, so a member may not
 * receive the update for a row that just became invisible to them —
 * the list also self-heals on the next history fetch.
 */
export function subscribeToChatEvents(
  sessionId: string,
  handlers: ChatSubscriptionHandlers,
): RealtimeChannel {
  const supabase = requireSupabase();
  const channel = supabase.channel(uniqueTopic(`chat:${sessionId}`));
  if (handlers.onInsert) {
    channel.on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'chat_messages',
        filter: `session_id=eq.${sessionId}`,
      },
      (payload) => handlers.onInsert?.(payload.new as ChatMessage),
    );
  }
  if (handlers.onUpdate) {
    channel.on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'chat_messages',
        filter: `session_id=eq.${sessionId}`,
      },
      (payload) => handlers.onUpdate?.(payload.new as ChatMessage),
    );
  }
  if (handlers.onDelete) {
    channel.on(
      'postgres_changes',
      {
        event: 'DELETE',
        schema: 'public',
        table: 'chat_messages',
        filter: `session_id=eq.${sessionId}`,
      },
      (payload) => {
        const id = (payload.old as Partial<ChatMessage> | null)?.id;
        if (id) handlers.onDelete?.(id);
      },
    );
  }
  return channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') handlers.onSubscribed?.();
  });
}

/** Remove a channel created by subscribeToChat / subscribeToChatEvents. */
export async function unsubscribeChat(channel: RealtimeChannel): Promise<void> {
  // Teardown-safe, mirroring sessionService.unsubscribe (audit P1,
  // 28 Nov 2026): a bare removeChannel whose async unsubscribe has
  // not resolved leaves the channel registered, and the next visit's
  // subscribe then throws or silently never goes live.
  const supabase = requireSupabase();
  try {
    await supabase.removeChannel(channel);
  } catch {
    // Best-effort — the teardown fallback below still runs.
  }
  try {
    if (supabase.getChannels().includes(channel)) {
      channel.teardown();
    }
  } catch {
    // Cleanup fallback only — never break unmount.
  }
}

export function subscribeToChat(
  sessionId: string,
  onMessage: (message: ChatMessage) => void,
): RealtimeChannel {
  const supabase = requireSupabase();
  return supabase
    .channel(uniqueTopic(`chat:${sessionId}`))
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'chat_messages',
        filter: `session_id=eq.${sessionId}`,
      },
      (payload) => onMessage(payload.new as ChatMessage),
    )
    .subscribe();
}
