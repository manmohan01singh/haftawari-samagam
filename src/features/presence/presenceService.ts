import type { RealtimeChannel } from '@supabase/supabase-js';
import { requireSupabase } from '../../lib/supabase';
import type { PresenceMember, PresenceSnapshot } from './types';

/**
 * Presence service — Supabase Realtime Presence on the SHARED topic
 * `session-presence:<sessionId>`.
 *
 * The participant count shown in the UI is exactly the number of
 * tracked presence entries. Presence entries expire automatically when
 * a client disconnects (Realtime removes them), and the app also calls
 * `leavePresence` on a clean exit. Reconnection = re-track + re-sync.
 *
 * ── Why a registry (the two bugs this shape avoids) ────────────────
 *
 * Bug 1 — the count that never moved (measured 29 Nov 2026): the
 * previous implementation opened the channel with
 * `uniqueTopic('session-presence:<id>')` — a topic unique to every
 * join — so each viewer's presence channel contained only themselves
 * and `presenceState()` could never include another viewer. A 7-client
 * experiment proved it: five app-faithful clients each saw exactly 1
 * member. Presence only syncs between clients on the IDENTICAL topic,
 * so the topic here is the plain shared string, like the fixed
 * 'profile-updates' rendezvous in avatar/profileBroadcast.
 *
 * Bug 2 — audit P0, 28 Nov 2026 (why uniqueTopic was introduced): with
 * a fixed topic, `supabase.channel()` returns the previous
 * still-registered channel on a quick leave-and-return or a
 * guest→member identity swap, and calling `.on('presence', …)` on an
 * already-subscribed channel throws 'cannot add callbacks after
 * subscribe()' into the screen. The registry below makes that
 * unreachable:
 *
 *   - Exactly ONE channel per session per app instance. The presence
 *     callbacks are attached exactly once, at creation (before
 *     subscribe), and fan out to a set of subscriber callbacks —
 *     joining surfaces never call `.on()` themselves.
 *   - Every create/teardown for a session is serialised on a
 *     per-session promise queue, and a replacement channel is created
 *     only after the previous one has been fully removed
 *     (untrack + removeChannel awaited inside the queue), so
 *     `supabase.channel(topic)` can never hand back a live channel.
 *   - A join whose presence key differs from the live channel's key
 *     (guest→member swap) tears the old channel down first, inside
 *     the same queue, then creates a fresh one keyed to the new
 *     identity. A channel is never reused across identities.
 *   - Subscribers are added/removed synchronously in
 *     join/leavePresence, while the last-leave teardown runs as a
 *     queued step that re-checks the subscriber count when it
 *     executes. A cleanup→effect re-join in the same commit
 *     (displayName resolving late, StrictMode remounts) therefore
 *     re-registers before the teardown step runs and the channel —
 *     and its tracked entry — survives untouched; the join step then
 *     only re-tracks the refreshed payload.
 */

/** Opaque token for one join; hand it back to `leavePresence`. */
export interface PresenceHandle {
  readonly sessionId: string;
}

interface Subscriber {
  onSync: (snapshot: PresenceSnapshot) => void;
}

interface SessionEntry {
  sessionId: string;
  /** Presence key (userId) the live channel was created with. */
  key: string | null;
  /** Latest payload to track under `key`. */
  me: PresenceMember | null;
  channel: RealtimeChannel | null;
  subscribed: boolean;
  subscribers: Set<Subscriber>;
  /** Serialises every channel create/teardown for this session. */
  queue: Promise<void>;
}

interface JoinRecord {
  entry: SessionEntry;
  subscriber: Subscriber;
}

const registry = new Map<string, SessionEntry>();
const joins = new WeakMap<PresenceHandle, JoinRecord>();

function topicFor(sessionId: string): string {
  return `session-presence:${sessionId}`;
}

function enqueue(entry: SessionEntry, step: () => Promise<void>): void {
  // A failed step must never poison the chain: later joins/leaves for
  // this session still get to run.
  entry.queue = entry.queue.then(step).catch(() => undefined);
}

function emit(entry: SessionEntry): void {
  const channel = entry.channel;
  if (!channel) return;
  const state = channel.presenceState<PresenceMember>();
  const members = Object.values(state).flat();
  const snapshot: PresenceSnapshot = {
    sessionId: entry.sessionId,
    participantCount: members.length,
    members,
  };
  for (const subscriber of Array.from(entry.subscribers)) {
    try {
      subscriber.onSync(snapshot);
    } catch {
      // One surface's failure must not starve the others
      // (profileBroadcast discipline).
    }
  }
}

async function teardownChannel(entry: SessionEntry): Promise<void> {
  const channel = entry.channel;
  entry.channel = null;
  entry.subscribed = false;
  if (!channel) return;
  // Teardown-safe (mirrors sessionService.unsubscribe): every step is
  // best-effort so a slow untrack can never strand the channel in the
  // client registry to poison the next join.
  try {
    await channel.untrack();
  } catch {
    // Best-effort — removal below still runs.
  }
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

function createChannel(entry: SessionEntry, me: PresenceMember): void {
  const supabase = requireSupabase();
  // Callbacks are attached exactly once, here, before subscribe() —
  // the only place `.on()` is ever called on a presence channel.
  const channel = supabase.channel(topicFor(entry.sessionId), {
    config: { presence: { key: me.userId } },
  });
  entry.channel = channel;
  entry.key = me.userId;
  entry.me = me;
  entry.subscribed = false;
  channel
    .on('presence', { event: 'sync' }, () => emit(entry))
    .on('presence', { event: 'join' }, () => emit(entry))
    .on('presence', { event: 'leave' }, () => emit(entry))
    .subscribe(async (status) => {
      // A superseded channel (identity swap removed it) must not
      // touch the entry's state for its replacement.
      if (entry.channel !== channel) return;
      if (status === 'SUBSCRIBED') {
        entry.subscribed = true;
        // Track the LATEST payload: a displayName that resolved while
        // the join was in flight is picked up here, and a Realtime
        // rejoin after a socket drop re-tracks automatically.
        if (entry.me) {
          try {
            await channel.track(entry.me);
          } catch {
            // Best-effort — the next presence sync re-emits anyway.
          }
        }
        emit(entry);
      } else if (
        status === 'CLOSED' ||
        status === 'CHANNEL_ERROR' ||
        status === 'TIMED_OUT'
      ) {
        entry.subscribed = false;
      }
    });
}

/**
 * Queued join step: make the entry's channel match `me`.
 * Same identity → reuse (payload refresh only). Different identity →
 * full teardown first, then a fresh channel. No channel → create.
 */
async function ensureChannel(entry: SessionEntry, me: PresenceMember): Promise<void> {
  if (entry.channel && entry.key === me.userId) {
    const nameChanged = entry.me?.displayName !== me.displayName;
    entry.me = me;
    if (entry.subscribed && nameChanged) {
      try {
        await entry.channel.track(me);
      } catch {
        // Best-effort — presence converges on the next sync.
      }
    }
    // A late-joining surface gets the current count immediately
    // instead of waiting for the next presence event.
    emit(entry);
    return;
  }
  if (entry.channel) {
    await teardownChannel(entry);
  }
  createChannel(entry, me);
}

/**
 * Queued last-leave step. Re-checks the subscriber count when it
 * executes: a re-join that landed while this step waited its turn
 * (same-commit cleanup→effect, StrictMode remount) keeps the channel
 * alive, and the join's own ensure step refreshes key/payload.
 */
async function teardownIfIdle(entry: SessionEntry): Promise<void> {
  if (entry.subscribers.size > 0) return;
  await teardownChannel(entry);
  // A join that arrived mid-teardown re-registered on this entry; its
  // ensure step is queued behind this one and will recreate the
  // channel — the entry must stay registered for it.
  if (entry.subscribers.size > 0) return;
  entry.key = null;
  entry.me = null;
  if (registry.get(entry.sessionId) === entry) {
    registry.delete(entry.sessionId);
  }
}

export function joinPresence(
  sessionId: string,
  me: PresenceMember,
  onSync: (snapshot: PresenceSnapshot) => void,
): PresenceHandle {
  let entry = registry.get(sessionId);
  if (!entry) {
    entry = {
      sessionId,
      key: null,
      me: null,
      channel: null,
      subscribed: false,
      subscribers: new Set(),
      queue: Promise.resolve(),
    };
    registry.set(sessionId, entry);
  }
  const subscriber: Subscriber = { onSync };
  // Added synchronously, before any queued step can run: a pending
  // last-leave teardown for this session sees the new subscriber when
  // it executes and stands down.
  entry.subscribers.add(subscriber);
  const handle: PresenceHandle = { sessionId };
  joins.set(handle, { entry, subscriber });
  const joinedEntry = entry;
  enqueue(joinedEntry, () => ensureChannel(joinedEntry, me));
  return handle;
}

export async function leavePresence(handle: PresenceHandle): Promise<void> {
  const record = joins.get(handle);
  // Idempotent: an effect cleanup and the pagehide handler can both
  // fire for the same join; the second call is a no-op.
  if (!record) return;
  joins.delete(handle);
  const { entry, subscriber } = record;
  entry.subscribers.delete(subscriber);
  if (entry.subscribers.size > 0) return;
  enqueue(entry, () => teardownIfIdle(entry));
  await entry.queue;
}
