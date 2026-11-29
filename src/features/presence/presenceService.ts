import type { RealtimeChannel } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';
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
 *
 * ── Observers (live-card counts) ───────────────────────────────────
 *
 * `observePresence` registers a subscriber on the SAME registry
 * channel WITHOUT tracking: a Home / Sessions-list card can show the
 * real "X watching" for a live session without counting itself. An
 * observer never touches `entry.me`, so it can never inflate the
 * count. If the observer is first, it creates the channel untracked —
 * keyed by the caller's key hint when one is given (a signed-in
 * viewer passes their own userId: the very key their later
 * joinPresence will use, so opening the session reuses the channel
 * and only adds tracking). Without a hint the channel is created
 * under a throwaway `observer-…` key; a later join with a real
 * identity key takes the registry's normal key-mismatch path
 * (teardown, then a fresh channel) — an observer-created channel can
 * never poison a join.
 *
 * A joined leave while observers remain must still UNTRACK: the
 * viewer who went back to Home is no longer watching, and leaving
 * their entry in the count would be a fabricated viewer. The queued
 * settle step (`settleAfterJoinLeave`) removes the tracked entry but
 * keeps the channel alive for the observers; full teardown still
 * waits for the last subscriber of either kind.
 *
 * ── Freshness: away = not watching (29 Nov 2026) ──────────────────
 *
 * Graceful leaves and socket-kill vanishes already propagate in
 * ~1–2.5 s. The one slow path was a client that goes SILENT without
 * closing its socket — phone PWA backgrounded/frozen, screen locked,
 * network silently dropped: its entry then survived until the
 * server's heartbeat timeout, so other viewers kept seeing a stale
 * "5 watching" long after someone had stopped watching. The app now
 * speaks for itself: when the page/app goes away (web:
 * `visibilitychange` → hidden, plus `pagehide` as the reliable close
 * signal; native: AppState leaving 'active'), every tracked join is
 * promptly untracked — best-effort, through the same per-session
 * queue — so the count drops for everyone else within ~2.5 s. With
 * the user's Route 1 the embed pauses when the app is left anyway,
 * so "hidden = not watching" matches reality. When the app returns
 * (`visibilitychange` → visible / `pageshow` / AppState 'active'),
 * each join that was auto-untracked re-tracks its LATEST payload
 * (`entry.me`, refreshed by any join that landed meanwhile) and
 * every entry re-emits its current state, so observer cards refresh
 * immediately instead of waiting for the next sync event.
 *
 * Discipline: the lifecycle listeners are registered ONCE (lazily,
 * on the first join/observe), never per join. The away/return steps
 * re-check everything at execution time — the app may have returned
 * already (away step stands down), gone away again (return step
 * stands down), or the join may have really left meanwhile (its
 * subscriber is gone and its settle step cleared `entry.me`), in
 * which case the pending re-track is a no-op: a dead handle is never
 * resurrected. While away, the subscribe callback and the payload-
 * refresh path refuse to track, so a socket that reconnects in the
 * background cannot silently resurrect the count either; they mark
 * the entry as owing a re-track instead.
 */

/** Opaque token for one join; hand it back to `leavePresence`. */
export interface PresenceHandle {
  readonly sessionId: string;
}

interface Subscriber {
  onSync: (snapshot: PresenceSnapshot) => void;
  /**
   * The userId this subscriber JOINED (tracked) with, or null for an
   * observer. Observers receive snapshots but are never tracked, so
   * they never appear in the count they display.
   */
  joinedKey: string | null;
}

interface SessionEntry {
  sessionId: string;
  /** Presence key (userId) the live channel was created with. */
  key: string | null;
  /** Latest payload to track under `key`. */
  me: PresenceMember | null;
  channel: RealtimeChannel | null;
  subscribed: boolean;
  /**
   * True when this entry's tracked join was auto-untracked because
   * the app went away and owes a re-track on return. Cleared by the
   * return step (which re-checks the join is still alive before
   * tracking) and by channel teardown (a fresh channel's subscribe
   * callback re-tracks `me` itself when the app is visible, or
   * re-marks this flag when it is not).
   */
  awayUntracked: boolean;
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

/**
 * True while the page/app is away (hidden / backgrounded / closing).
 * Set synchronously by the lifecycle handlers so the subscribe
 * callback and the payload-refresh path — which can fire at any
 * moment, e.g. a socket reconnecting in the background — know not to
 * track until the app returns.
 */
let appAway = false;

/** Lifecycle listeners are registered once, on first use. */
let lifecycleHooksRegistered = false;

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
  // Nothing is owed to a channel that no longer exists: if a fresh
  // channel is created for this entry, its subscribe callback
  // re-tracks `me` when the app is visible (or re-marks the flag
  // when it is not).
  entry.awayUntracked = false;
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

function createChannel(entry: SessionEntry, key: string): void {
  const supabase = requireSupabase();
  // Callbacks are attached exactly once, here, before subscribe() —
  // the only place `.on()` is ever called on a presence channel.
  // The tracked payload is NOT set here: join steps assign
  // `entry.me` before creating, observer steps leave it null so the
  // subscribe callback below tracks nothing for them.
  const channel = supabase.channel(topicFor(entry.sessionId), {
    config: { presence: { key } },
  });
  entry.channel = channel;
  entry.key = key;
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
        // rejoin after a socket drop re-tracks automatically. While
        // the app is AWAY, tracking is refused — a socket that
        // reconnects in the background must not resurrect a viewer
        // who is not watching; the entry is marked as owing a
        // re-track, which the return step performs.
        if (entry.me) {
          if (appAway) {
            entry.awayUntracked = true;
          } else {
            try {
              await channel.track(entry.me);
            } catch {
              // Best-effort — the next presence sync re-emits anyway.
            }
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
    if (appAway) {
      // A join landing (or refreshing its payload) while the app is
      // away must not put the viewer back in the count: the latest
      // payload is stored above and the return step re-tracks it.
      entry.awayUntracked = true;
    } else if (entry.subscribed && nameChanged) {
      try {
        await entry.channel.track(me);
      } catch {
        // Best-effort — presence converges on the next sync.
      }
    }
    // A late-joining surface gets the current count immediately
    // instead of waiting for the next presence event — but only
    // once the channel has actually synced; before SUBSCRIBED the
    // local state is empty and emitting it would flash a false 0
    // (the SUBSCRIBED callback emits the real state when it lands).
    if (entry.subscribed) emit(entry);
    return;
  }
  if (entry.channel) {
    await teardownChannel(entry);
  }
  // Assign the payload BEFORE creation so a fast SUBSCRIBED callback
  // tracks this identity, never a stale one.
  entry.me = me;
  createChannel(entry, me.userId);
}

/**
 * Queued observe step: make sure a channel exists for the observers
 * WITHOUT tracking anyone. An existing channel (joined or observed)
 * is reused as-is — its key is irrelevant to a subscriber that never
 * tracks. A fresh channel is created under `keyHint` when given (the
 * local viewer's own userId, so their later join reuses this very
 * channel and only adds tracking), else under a throwaway
 * `observer-…` key that a later real join replaces through the
 * normal key-mismatch teardown in `ensureChannel`.
 */
async function ensureObservedChannel(
  entry: SessionEntry,
  keyHint: string | null,
): Promise<void> {
  if (entry.channel) {
    // A late observer on a live channel gets the current count
    // immediately instead of waiting for the next presence event.
    // While the channel is still connecting, the SUBSCRIBED callback
    // emits — never report a not-yet-synced state as "0 watching".
    if (entry.subscribed) emit(entry);
    return;
  }
  createChannel(
    entry,
    keyHint ?? `observer-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`,
  );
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

/**
 * Queued settle step for a JOINED leave. Runs after the subscriber
 * has been removed synchronously; decides by the state at execution
 * time:
 *
 *   - A same-identity join re-registered meanwhile (same-commit
 *     cleanup→effect, StrictMode): stand down — its ensure step
 *     refreshes the tracked payload.
 *   - The tracked entry was this identity's and no joined subscriber
 *     for it remains: clear it and untrack, even when observers keep
 *     the channel alive. A viewer who left the session page must not
 *     linger in the count the cards display.
 *   - Finally, the ordinary idle teardown: if NO subscribers of any
 *     kind remain, the channel is removed as before.
 */
async function settleAfterJoinLeave(entry: SessionEntry, key: string): Promise<void> {
  for (const subscriber of entry.subscribers) {
    if (subscriber.joinedKey === key) return;
  }
  if (entry.me?.userId === key) {
    entry.me = null;
    if (entry.channel && entry.subscribers.size > 0) {
      try {
        await entry.channel.untrack();
      } catch {
        // Best-effort — presence expiry on disconnect is the backstop,
        // and the leave sync re-emits the corrected count regardless.
      }
    }
  }
  await teardownIfIdle(entry);
}

/** True while a JOINED subscriber for `key` is registered on the entry. */
function hasJoinedSubscriber(entry: SessionEntry, key: string): boolean {
  for (const subscriber of entry.subscribers) {
    if (subscriber.joinedKey === key) return true;
  }
  return false;
}

/**
 * Queued away step: untrack this entry's join because the app went
 * away. Re-checks at execution time:
 *
 *   - The app already returned (a return step is queued behind this
 *     one and will refresh state): stand down — the viewer never
 *     stopped watching.
 *   - No tracked payload, or the join really left meanwhile (its
 *     settle step owns the untrack): nothing is owed a re-track.
 *
 * The untrack itself is best-effort and fire-and-forget in spirit:
 * it rides the per-session queue, which is idle in the common case,
 * so the leave reaches the server immediately and every other
 * viewer's count drops within ~2.5 s.
 */
async function applyAway(entry: SessionEntry): Promise<void> {
  if (!appAway) return;
  const me = entry.me;
  if (!me) return;
  if (!hasJoinedSubscriber(entry, me.userId)) return;
  entry.awayUntracked = true;
  if (entry.channel && entry.subscribed) {
    try {
      await entry.channel.untrack();
    } catch {
      // Best-effort — presence expiry on disconnect is the backstop,
      // and the return step's re-track converges the count anyway.
    }
  }
}

/**
 * Queued return step: the app is visible again.
 *
 *   - The app went away AGAIN before this step ran: stand down —
 *     the newer away step queued behind owns the untrack, and the
 *     re-track debt stays marked for the next return.
 *   - Re-track ONLY what the away step (or an away-time join /
 *     resubscribe) marked as owed, and only if the join is still
 *     alive: a real `leavePresence` while away removed the
 *     subscriber synchronously and its settle step cleared
 *     `entry.me`, so a dead handle makes this a no-op. The payload
 *     tracked is `entry.me` — the LATEST one.
 *   - If the channel is not currently subscribed (socket still
 *     reconnecting), the subscribe callback re-tracks `entry.me`
 *     itself now that `appAway` is false.
 *   - Finally, re-emit the channel's current state so observers
 *     (live-card counts) refresh immediately instead of waiting for
 *     the next presence sync event.
 */
async function applyReturn(entry: SessionEntry): Promise<void> {
  if (appAway) return;
  if (entry.awayUntracked) {
    entry.awayUntracked = false;
    const me = entry.me;
    if (me && entry.channel && entry.subscribed && hasJoinedSubscriber(entry, me.userId)) {
      try {
        await entry.channel.track(me);
      } catch {
        // Best-effort — the next presence sync re-emits anyway.
      }
    }
  }
  if (entry.channel && entry.subscribed) emit(entry);
}

function onAppAway(): void {
  if (appAway) return;
  appAway = true;
  for (const entry of Array.from(registry.values())) {
    enqueue(entry, () => applyAway(entry));
  }
}

function onAppReturn(): void {
  if (!appAway) return;
  appAway = false;
  for (const entry of Array.from(registry.values())) {
    enqueue(entry, () => applyReturn(entry));
  }
}

/**
 * Register the app-lifecycle listeners exactly ONCE (lazily, on the
 * first join/observe — never per join). Web: `visibilitychange` for
 * backgrounding/foregrounding and `pagehide`/`pageshow` for the
 * close/restore signals (pagehide is the reliable close signal;
 * SessionWatchScreen already relies on it for its own leave). A
 * frozen page restored from the back/forward cache fires both
 * `pageshow` and `visibilitychange` → visible; `onAppReturn` is
 * idempotent, so the double signal is harmless. Native mirrors the
 * codebase's existing AppState pattern (AuthContext, useServerClock):
 * leaving 'active' is away, 'active' is return.
 */
function ensureLifecycleHooks(): void {
  if (lifecycleHooksRegistered) return;
  lifecycleHooksRegistered = true;
  if (Platform.OS === 'web') {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        const hidden =
          typeof document.visibilityState === 'string'
            ? document.visibilityState === 'hidden'
            : document.hidden;
        if (hidden) {
          onAppAway();
        } else {
          onAppReturn();
        }
      });
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => onAppAway());
      window.addEventListener('pageshow', () => onAppReturn());
    }
    return;
  }
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      onAppReturn();
    } else {
      onAppAway();
    }
  });
}

function getOrCreateEntry(sessionId: string): SessionEntry {
  let entry = registry.get(sessionId);
  if (!entry) {
    entry = {
      sessionId,
      key: null,
      me: null,
      channel: null,
      subscribed: false,
      awayUntracked: false,
      subscribers: new Set(),
      queue: Promise.resolve(),
    };
    registry.set(sessionId, entry);
  }
  return entry;
}

export function joinPresence(
  sessionId: string,
  me: PresenceMember,
  onSync: (snapshot: PresenceSnapshot) => void,
): PresenceHandle {
  ensureLifecycleHooks();
  const entry = getOrCreateEntry(sessionId);
  const subscriber: Subscriber = { onSync, joinedKey: me.userId };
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

/**
 * Observe a session's REAL watching count WITHOUT joining it: the
 * subscriber receives the flattened presence count on every
 * sync/join/leave but is never tracked, so a card displaying the
 * count never inflates it. Hand the returned handle to
 * `leavePresence` to stop observing.
 *
 * `keyHint` — pass the local viewer's own userId when known (a
 * signed-in member). It is used ONLY as the channel's presence key
 * if this observer has to create the channel, so a later
 * `joinPresence` by the same viewer reuses the channel and merely
 * starts tracking. It never causes anything to be tracked by itself.
 */
export function observePresence(
  sessionId: string,
  onCount: (participantCount: number) => void,
  keyHint?: string | null,
): PresenceHandle {
  ensureLifecycleHooks();
  const entry = getOrCreateEntry(sessionId);
  const subscriber: Subscriber = {
    onSync: (snapshot) => onCount(snapshot.participantCount),
    joinedKey: null,
  };
  // Synchronous registration, exactly like a join: a pending
  // last-leave teardown sees this observer and stands down.
  entry.subscribers.add(subscriber);
  const handle: PresenceHandle = { sessionId };
  joins.set(handle, { entry, subscriber });
  const observedEntry = entry;
  enqueue(observedEntry, () => ensureObservedChannel(observedEntry, keyHint ?? null));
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
  if (subscriber.joinedKey != null) {
    // A JOINED leave must release the tracked entry even when
    // observers keep the channel alive — see settleAfterJoinLeave.
    // The step re-checks at execution time, so a same-commit re-join
    // (which re-registers synchronously before queued steps run) is
    // never untracked by mistake.
    const key = subscriber.joinedKey;
    enqueue(entry, () => settleAfterJoinLeave(entry, key));
    await entry.queue;
    return;
  }
  // Observer leave: only the last-subscriber teardown applies.
  if (entry.subscribers.size > 0) return;
  enqueue(entry, () => teardownIfIdle(entry));
  await entry.queue;
}
