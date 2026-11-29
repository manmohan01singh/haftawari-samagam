/**
 * Live chat for YouTube LIVE broadcasts on the Watch page (fault
 * 42): session chat is scoped to the app's own Samagam Sessions,
 * so a channel's live broadcast gets this video-keyed chat instead
 * (migration 0008, table video_chat_messages).
 *
 * Graceful degradation: until 0008 is applied the table does not
 * exist and every call here fails with a missing-table error —
 * callers treat that as "chat not set up yet" and render nothing.
 * No message is ever fabricated; an empty chat is an empty chat.
 */
import { isSupabaseConfigured, requireSupabase } from '../../lib/supabase';
import { avatarById } from '../../config/avatars';
import { uniqueTopic } from '../sessions/sessionService';

export interface VideoChatMessage {
  id: string;
  userId: string;
  authorName: string | null;
  /** Author's built-in avatar pick (migration 0009), or null. */
  authorAvatarId: string | null;
  /** Author's real profile photo URL, or null. */
  authorAvatarUrl: string | null;
  /**
   * Author is an admin (migration 0011 widens video_chat_authors
   * with is_admin; absent before that → false, fail-soft).
   */
  authorIsAdmin: boolean;
  body: string;
  createdAt: string;
}

/** True when the failure is the not-yet-applied migration. */
export function isVideoChatUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /video_chat_messages/.test(message) && /(does not exist|not found|schema cache)/i.test(message);
}

interface RawRow {
  id: string;
  youtube_video_id: string;
  user_id: string;
  body: string;
  created_at: string;
}

interface AuthorInfo {
  displayName: string | null;
  avatarId: string | null;
  avatarUrl: string | null;
  isAdmin: boolean;
}

/**
 * Author resolution for live-chat rows. Preferred source is the
 * `video_chat_authors` RPC (migration 0009): profiles RLS lets a
 * member read only their OWN row, so before the RPC existed other
 * authors' names were mostly unknowable here. The RPC returns name
 * + built-in pick + photo ONLY for users who posted on this
 * broadcast. When the RPC is unavailable (pre-0009) the direct
 * profiles read remains as the fallback, with the avatar_id-less
 * select retried if the column itself is what failed.
 */
async function fetchAuthors(
  youtubeVideoId: string,
  userIds: string[],
): Promise<Map<string, AuthorInfo>> {
  const client = requireSupabase();
  const map = new Map<string, AuthorInfo>();
  const wanted = new Set(userIds);
  if (wanted.size === 0) return map;
  const { data: rpcData, error: rpcError } = await client.rpc('video_chat_authors', {
    p_youtube_video_id: youtubeVideoId,
  });
  if (!rpcError && rpcData) {
    for (const row of rpcData as {
      user_id: string;
      display_name: string | null;
      avatar_id?: string | null;
      avatar_url?: string | null;
      is_admin?: boolean | null;
    }[]) {
      if (!wanted.has(row.user_id)) continue;
      map.set(row.user_id, {
        displayName: row.display_name,
        avatarId: avatarById(row.avatar_id) ? (row.avatar_id as string) : null,
        avatarUrl: row.avatar_url ?? null,
        isAdmin: row.is_admin === true,
      });
    }
    return map;
  }
  type ProfileRow = {
    id: string;
    display_name: string | null;
    avatar_url?: string | null;
    avatar_id?: string | null;
    role?: string | null;
  };
  let profileRows: ProfileRow[] = [];
  const full = await client
    .from('profiles')
    .select('id, display_name, avatar_url, avatar_id, role')
    .in('id', [...wanted]);
  if (full.error) {
    const fallback = await client
      .from('profiles')
      .select('id, display_name, avatar_url')
      .in('id', [...wanted]);
    profileRows = (fallback.data ?? []) as ProfileRow[];
  } else {
    profileRows = (full.data ?? []) as ProfileRow[];
  }
  for (const row of profileRows) {
    map.set(row.id, {
      displayName: row.display_name,
      avatarId: avatarById(row.avatar_id) ? (row.avatar_id as string) : null,
      avatarUrl: row.avatar_url ?? null,
      isAdmin: row.role === 'admin',
    });
  }
  return map;
}

async function withAuthors(rows: RawRow[]): Promise<VideoChatMessage[]> {
  if (rows.length === 0) return [];
  const authors = await fetchAuthors(
    rows[0].youtube_video_id,
    rows.map((r) => r.user_id),
  ).catch(() => new Map<string, AuthorInfo>());
  return rows.map((r) => {
    const author = authors.get(r.user_id);
    return {
      id: r.id,
      userId: r.user_id,
      authorName: author?.displayName ?? null,
      authorAvatarId: author?.avatarId ?? null,
      authorAvatarUrl: author?.avatarUrl ?? null,
      authorIsAdmin: author?.isAdmin ?? false,
      body: r.body,
      createdAt: r.created_at,
    };
  });
}

/**
 * The most recent messages for one broadcast, oldest first. The
 * fetch orders by the (created_at, id) pair descending and the
 * in-memory reverse restores ascending pair order — without the id
 * tiebreak, messages posted within the same second came back in
 * arbitrary relative order and the reversal baked that shuffle in
 * as "chronological" (Phase 1 audit §3.3).
 */
export async function fetchVideoChatMessages(
  youtubeVideoId: string,
  limit = 100,
): Promise<VideoChatMessage[]> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('video_chat_messages')
    .select('id, youtube_video_id, user_id, body, created_at')
    .eq('youtube_video_id', youtubeVideoId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const rows = ((data ?? []) as RawRow[]).slice().reverse();
  return withAuthors(rows);
}

export async function postVideoChatMessage(
  youtubeVideoId: string,
  userId: string,
  body: string,
): Promise<VideoChatMessage> {
  const client = requireSupabase();
  const { data, error } = await client
    .from('video_chat_messages')
    .insert({ youtube_video_id: youtubeVideoId, user_id: userId, body })
    .select('id, youtube_video_id, user_id, body, created_at')
    .single();
  if (error) throw new Error(error.message);
  const [withAuthor] = await withAuthors([data as RawRow]);
  return withAuthor;
}

/**
 * Delete the caller's OWN live-chat message (the own-row DELETE
 * policy exists since 0008). Confirmation follows the shared
 * contract (deepest fix, 29 Nov 2026 — see deleteVideoComment):
 * the DELETE's representation response proved unreliable (rows
 * deleted server-side read back as zero), so success is judged by
 * the row's EXISTENCE on a plain select afterwards: gone →
 * deleted; still there → a clear error, never a silent no-op.
 */
export async function deleteVideoChatMessage(messageId: string): Promise<void> {
  const client = requireSupabase();
  const { error } = await client.from('video_chat_messages').delete().eq('id', messageId);
  if (error) throw new Error(error.message);
  const { data: remaining, error: checkError } = await client
    .from('video_chat_messages')
    .select('id')
    .eq('id', messageId)
    .maybeSingle();
  if (checkError) throw new Error(checkError.message);
  if (remaining) {
    throw new Error(
      'That message could not be deleted. It may have been sent from a different signed-in account.',
    );
  }
}

/**
 * Subscribe to new messages for one broadcast. Returns an
 * unsubscribe function. Uses a unique channel topic (the codebase
 * rule: a fixed topic reused across remounts throws once
 * subscribe() has run) and re-fetches on every (re)SUBSCRIBED so
 * messages missed during a reconnect gap are recovered.
 *
 * Deepest-audit fix (29 Nov 2026): INSERT events now deliver the
 * inserted message itself (author resolved with one profiles
 * read) via `onInsert`, so the card APPENDS one row instead of
 * re-fetching all 100 messages on every incoming message.
 * `onResubscribed` keeps the full-refetch gap recovery.
 */
export function subscribeVideoChat(
  youtubeVideoId: string,
  handlers: {
    onInsert: (message: VideoChatMessage) => void;
    onDelete?: (messageId: string) => void;
    onResubscribed: () => void;
  },
): () => void {
  if (!isSupabaseConfigured) return () => undefined;
  const client = requireSupabase();
  const channel = client.channel(uniqueTopic(`video-chat:${youtubeVideoId}`));
  channel.on(
    'postgres_changes',
    {
      event: 'INSERT',
      schema: 'public',
      table: 'video_chat_messages',
      filter: `youtube_video_id=eq.${youtubeVideoId}`,
    },
    (payload) => {
      const row = payload.new as RawRow;
      // The realtime payload carries no youtube_video_id filter
      // column copy beyond the row itself; stamp it so author
      // resolution keys the RPC correctly.
      void withAuthors([{ ...row, youtube_video_id: youtubeVideoId }]).then(([message]) => {
        if (message) handlers.onInsert(message);
      });
    },
  );
  if (handlers.onDelete) {
    channel.on(
      'postgres_changes',
      {
        event: 'DELETE',
        schema: 'public',
        table: 'video_chat_messages',
        filter: `youtube_video_id=eq.${youtubeVideoId}`,
      },
      (payload) => {
        const id = (payload.old as Partial<RawRow> | null)?.id;
        if (id) handlers.onDelete?.(id);
      },
    );
  }
  channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') handlers.onResubscribed();
  });
  return () => {
    void client.removeChannel(channel);
  };
}
