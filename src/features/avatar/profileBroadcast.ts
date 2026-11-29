import type { RealtimeChannel } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import { avatarById } from '../../config/avatars';

/**
 * Live DP-change broadcast (Phase 2 realtime repair, 29 Nov 2026).
 *
 * The Phase 1 audit's profile finding: `profiles` is NOT in the
 * realtime publication and no client subscribes to profile changes,
 * so when member A changed their built-in avatar pick, member B's
 * already-loaded comment/chat lists kept rendering A's OLD avatar
 * until some refetch happened to fire. The pick itself reached the
 * server fine (avatarProfileSync → profiles.avatar_id); only the
 * invalidation signal was missing.
 *
 * This module is that signal: one shared Supabase BROADCAST channel
 * carrying a tiny "user X's avatar is now Y" event. Broadcast (not
 * Postgres Changes) because the event is ephemeral UI invalidation
 * — nothing needs persisting, and profiles stays out of the
 * publication.
 *
 * TOPIC — deliberately NOT uniqueTopic(): uniqueTopic appends a
 * per-client counter so two clients can never collide on a
 * postgres_changes/presence channel name. A broadcast rendezvous
 * needs the OPPOSITE: every client must join the IDENTICAL topic
 * or nobody hears anybody. The topic is therefore the fixed string
 * 'profile-updates'.
 *
 * The channel is created lazily on first use (send or subscribe)
 * and lives for the app session: senders (the avatar sync) must be
 * able to publish even when no receiving surface is mounted on
 * their own device, and receivers come and go. Sends made before
 * the join completes are queued and flushed on SUBSCRIBED.
 * Broadcast does not echo to the sender (supabase-js default), so a
 * device never re-patches its own lists for its own change — its
 * store already renders the pick.
 *
 * Payload contract: `avatarUrl: null` means "this event carries no
 * photo change" (a pick change never touches the member's Google
 * photo — see avatarProfileSync). Receivers therefore patch the
 * pick always, and the photo only from a non-null value; a non-null
 * pick shadows the photo in rendering precedence anyway, so no
 * surface can lose a photo it was showing.
 */
export interface AvatarChange {
  userId: string;
  /** Built-in registry id (validated), or null for "pick cleared". */
  avatarId: string | null;
  /** New photo URL, or null for "no photo change in this event". */
  avatarUrl: string | null;
}

const TOPIC = 'profile-updates';
const EVENT = 'avatar_changed';

type Handler = (change: AvatarChange) => void;

let channel: RealtimeChannel | null = null;
let joined = false;
let queued: AvatarChange[] = [];
const handlers = new Set<Handler>();

function normalisePayload(payload: unknown): AvatarChange | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { userId?: unknown; avatarId?: unknown; avatarUrl?: unknown };
  if (typeof p.userId !== 'string' || p.userId.length === 0) return null;
  const rawId = typeof p.avatarId === 'string' ? p.avatarId : null;
  return {
    userId: p.userId,
    avatarId: avatarById(rawId) ? rawId : null,
    avatarUrl: typeof p.avatarUrl === 'string' ? p.avatarUrl : null,
  };
}

function ensureChannel(): RealtimeChannel | null {
  if (!isSupabaseConfigured || !supabase) return null;
  if (channel) return channel;
  channel = supabase.channel(TOPIC);
  channel.on('broadcast', { event: EVENT }, ({ payload }) => {
    const change = normalisePayload(payload);
    if (!change) return;
    for (const handler of Array.from(handlers)) {
      try {
        handler(change);
      } catch {
        // One surface's patch failure must not starve the others.
      }
    }
  });
  void channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') {
      joined = true;
      const flush = queued;
      queued = [];
      for (const change of flush) sendNow(change);
    } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') {
      joined = false;
    }
  });
  return channel;
}

function sendNow(change: AvatarChange): void {
  if (!channel) return;
  void channel
    .send({ type: 'broadcast', event: EVENT, payload: change })
    .catch(() => undefined);
}

/**
 * Announce that `userId`'s avatar is now (`avatarId`, `avatarUrl`).
 * Called by avatarProfileSync after a pick push to profiles has
 * SUCCEEDED — never optimistically, so receivers never patch to a
 * value the server does not hold. Fire-and-forget: a lost broadcast
 * only means other devices converge on their next refetch, exactly
 * the pre-Phase-2 behaviour.
 */
export function broadcastAvatarChange(
  userId: string,
  avatarId: string | null,
  avatarUrl: string | null,
): void {
  const change: AvatarChange = {
    userId,
    avatarId: avatarById(avatarId) ? avatarId : null,
    avatarUrl: avatarUrl ?? null,
  };
  if (!ensureChannel()) return;
  if (joined) {
    sendNow(change);
  } else {
    queued.push(change);
  }
}

/**
 * Subscribe to other members' avatar changes. Returns an
 * unsubscribe function that removes only this handler; the shared
 * channel itself stays up for the app session (see header).
 */
export function subscribeAvatarChanges(handler: Handler): () => void {
  handlers.add(handler);
  ensureChannel();
  return () => {
    handlers.delete(handler);
  };
}
