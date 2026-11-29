import type { ChatMessage } from '../../types/database';

export type { ChatMessage };

/** Client-side draft before it is sent (no id / timestamp yet). */
export interface ChatMessageDraft {
  sessionId: string;
  body: string;
}

/** Moderation actions an admin may take on a message (server-enforced). */
export type ChatModerationAction = 'remove' | 'restore';

/**
 * A chat author as the UI is allowed to know them.
 *
 * `displayName` is the member's REAL profile display name when it could
 * be resolved — from the caller's own profile, from an admin-visible
 * profiles read, or from a name map the host screen supplies (e.g. the
 * session's Realtime Presence roster, where members broadcast their own
 * name). It is `null` when the name is not knowable: the `profiles` RLS
 * policy lets a member read only their own row, so other members' names
 * are not fetchable from the database by design. The UI falls back to a
 * neutral label in that case — it never invents a name or handle.
 */
export interface ChatAuthor {
  userId: string;
  displayName: string | null;
  /**
   * The author's built-in avatar pick (profiles.avatar_id, migration
   * 0009), resolved through the same author payload as the name
   * (session_participant_names). Null when the author picked none —
   * or before 0009 is applied, when the field simply does not exist
   * yet. When set, other members' clients render the pick for this
   * author, not just the author's own device.
   */
  avatarId?: string | null;
  /**
   * The author's real profile photo (profiles.avatar_url) when the
   * payload could resolve it. Shown only when the author has no
   * built-in pick — photo-first behaviour is otherwise unchanged.
   */
  avatarUrl?: string | null;
  /**
   * The author is an admin (migration 0011 widens the author RPCs
   * with is_admin; the viewer's own flag comes from their profile
   * role). Drives the Admin badge + tinted row. Absent/false =
   * not known to be an admin — never guessed.
   */
  isAdmin?: boolean;
}

/** A chat message together with its (possibly unresolved) author. */
export interface ChatMessageWithAuthor extends ChatMessage {
  author: ChatAuthor;
  /**
   * Client-side delivery state for the sender's own optimistic rows
   * (Phase 2): 'pending' renders dimmed while the insert is in
   * flight, 'failed' stays in the list with a tap-to-retry
   * affordance. Absent/'sent' = a stored server row.
   */
  delivery?: 'sent' | 'pending' | 'failed';
}
