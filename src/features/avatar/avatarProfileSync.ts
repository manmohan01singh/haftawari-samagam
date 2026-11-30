import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import { avatarById, profileAvatarId } from '../../config/avatars';
import { useAvatarStore } from './avatarStore';
import { broadcastAvatarChange } from './profileBroadcast';

/**
 * Server sync for the built-in avatar pick (user order, 29 Nov 2026 —
 * this OVERRIDES the original "device-local only, never touches
 * profiles" design: the user explicitly ordered that a member's pick
 * be visible to EVERYONE, and a device-local value can never reach
 * another member's client).
 *
 * The pick now lives in `profiles.avatar_id` (migration 0009 — a NEW
 * column, never avatar_url, so the member's real Google photo is
 * untouched). The device store (avatarStore) remains the render
 * cache every surface already reads; this module keeps the two in
 * step:
 *
 *  * AuthContext calls `syncAvatarPickWithProfile` with each loaded
 *    profile row. On a FRESH session for that user (first load after
 *    sign-in / account switch) a NON-NULL profile value wins — that
 *    is what hydrates a brand-new device. A NULL profile value never
 *    clobbers a local pick: if this device already holds a pick the
 *    profile has never heard of (picked before migration 0009
 *    landed, or a push that failed), the local pick is BACKFILLED —
 *    pushed up on load (deepest fix, 29 Nov 2026: the old contract
 *    pushed only on CHANGE and adopted null on load, so a pre-0009
 *    pick stayed device-only forever and every fetched comment row
 *    for that member — whose author payload reads the profile —
 *    rendered a plain initial on every device). Later loads only
 *    adopt the server value when it CHANGED since the last known
 *    one (another device changed the pick), never clobbering a
 *    local change whose push is still the latest word.
 *  * Every local change (picker choose/clear) is pushed to the
 *    profile row. The push is fire-and-forget: the local store has
 *    already rendered the change, and a failed push leaves the
 *    device value standing (the next profile load retries the
 *    backfill while the profile is still null).
 *
 * Graceful degradation BEFORE migration 0009 is applied: profile
 * rows have no avatar_id key at all, so the sync call is a no-op,
 * and a push that meets the missing-column error marks the column
 * unsupported and stops retrying for the app session. Nothing
 * crashes; the pick simply behaves as it did pre-0009 (this device
 * only) until the migration is pasted in.
 *
 * Phase 2 additions (29 Nov 2026): a successful push also (a)
 * records the value in the persisted lastSynced baseline and
 * (b) announces the change on the profileBroadcast channel so
 * other devices patch the author's avatar in place. The baseline
 * powers the reconcile in syncAvatarPickWithProfile: local pick ≠
 * baseline ≠ profile value means a change never landed — re-push
 * it on the next profile load (sign-in or foreground refresh)
 * instead of adopting the stale server value over it.
 */

let sessionUserId: string | null = null;
/** Last value the server is known to hold (normalised via the registry). */
let serverKnown: string | null = null;
let columnUnsupported = false;
/**
 * The user a load-time backfill was last attempted for in this
 * session. A later load may RETRY a failed backfill only for that
 * same user — a pick left in the device store by a PREVIOUS
 * account (shared device) must never be written into a different
 * account's profile just because that account's row is null.
 */
let backfillUserId: string | null = null;

/**
 * Last avatar value this device KNOWS the server holds for a user —
 * recorded on every successful push and every server adoption, and
 * PERSISTED (Phase 2 retry fix). The in-memory `serverKnown` dies
 * with the page; before this record existed, a pick change whose
 * push failed transiently while the profile already held an older
 * pick had NO retry: the next fresh sign-in adopted the stale
 * server value and silently reverted the user's pick (Phase 1
 * profiles audit, RISK 2). The reconcile in
 * syncAvatarPickWithProfile compares local pick / this record /
 * profile value on every profile load (sign-in AND the foreground
 * refresh AuthContext now runs) and re-pushes a local change that
 * never landed. Keyed by user id: another account's record is
 * never evidence about this account. Cleared on sign-out together
 * with the device store, so a signed-out device carries no pick
 * state into the next account at all.
 */
const LAST_SYNCED_KEY = 'hs.profile.avatar.synced.v1';

interface LastSynced {
  userId: string;
  avatarId: string | null;
}

function parseLastSynced(raw: string | null): LastSynced | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { userId?: unknown; avatarId?: unknown };
    if (typeof parsed.userId !== 'string' || !parsed.userId) return null;
    const rawId = typeof parsed.avatarId === 'string' ? parsed.avatarId : null;
    return {
      userId: parsed.userId,
      avatarId: avatarById(rawId) ? rawId : null,
    };
  } catch {
    return null;
  }
}

/** Synchronous first read on web (AsyncStorage there IS localStorage
 *  under the same key — the avatarStore pattern), so the reconcile
 *  can run on the very first profile load of a PWA cold start. */
function initialLastSyncedFromWeb(): LastSynced | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return parseLastSynced(window.localStorage.getItem(LAST_SYNCED_KEY));
  } catch {
    return null;
  }
}

let lastSynced: LastSynced | null = initialLastSyncedFromWeb();

// Native hydration: fill only if the web read found nothing and no
// push/adoption has recorded a fresher value meanwhile.
void AsyncStorage.getItem(LAST_SYNCED_KEY)
  .then((raw) => {
    if (!lastSynced) lastSynced = parseLastSynced(raw);
  })
  .catch(() => undefined);

function recordLastSynced(userId: string, avatarId: string | null): void {
  lastSynced = { userId, avatarId };
  void AsyncStorage.setItem(LAST_SYNCED_KEY, JSON.stringify(lastSynced)).catch(
    () => undefined,
  );
}

function clearLastSynced(): void {
  lastSynced = null;
  void AsyncStorage.removeItem(LAST_SYNCED_KEY).catch(() => undefined);
}

/**
 * Push one pick value to the profile row (shared by the store
 * listener and the load-time backfill). `serverKnown` is set
 * optimistically BEFORE the write so a racing profile reload does
 * not mistake the stale server value for an external change; a
 * transient failure restores the previous known value, and the
 * missing-column failure (pre-0009) marks the column unsupported
 * for the rest of the session instead of retrying every change.
 */
function pushPick(userId: string, next: string | null): void {
  if (columnUnsupported || !isSupabaseConfigured || !supabase) return;
  const previousKnown = serverKnown;
  serverKnown = next;
  void supabase
    .from('profiles')
    .update({ avatar_id: next })
    .eq('id', userId)
    .then(({ error }) => {
      if (!error) {
        // The server now holds this value: record it as synced
        // (the Phase 2 reconcile's baseline) and announce it so
        // other devices patch the author's avatar in place on
        // their already-loaded lists (profileBroadcast). The
        // photo is untouched by a pick change, so the broadcast
        // carries "no photo change" (null).
        recordLastSynced(userId, next);
        broadcastAvatarChange(userId, next, null);
        return;
      }
      if (/avatar_id/.test(error.message) && /does not exist|schema cache|column/i.test(error.message)) {
        columnUnsupported = true;
        return;
      }
      if (sessionUserId === userId) serverKnown = previousKnown;
    });
}

/** Called by AuthContext whenever the signed-in profile row loads. */
export function syncAvatarPickWithProfile(
  userId: string,
  avatarId: string | null | undefined,
  isAdmin = false,
): void {
  // Pre-0009 the key does not exist on the row: server sync is
  // unavailable and the local store stands alone.
  if (avatarId === undefined) return;
  // Admin-exclusivity guard (user order, 30 Nov 2026): the
  // admin-only pick is never ADOPTED into a non-admin's device
  // store from their profile row — it reads as "no pick" here,
  // exactly as every render surface reads it for them.
  const serverValue = profileAvatarId(avatarId, isAdmin);
  const freshSession = sessionUserId !== userId;
  sessionUserId = userId;
  const localPick = useAvatarStore.getState().avatarId;
  if (
    lastSynced &&
    lastSynced.userId === userId &&
    localPick !== lastSynced.avatarId &&
    localPick !== serverValue
  ) {
    // RE-PUSH (Phase 2): this device changed its pick, the push
    // failed transiently (lastSynced still holds the older value),
    // and the profile still holds something else. The local change
    // is the user's latest word — push it again instead of letting
    // the branches below adopt the stale server value and silently
    // revert the pick. Runs on every profile load, which includes
    // the foreground refresh, so a failure heals without a restart.
    // (If local == lastSynced and the profile differs, the profile
    // changed on ANOTHER device and wins — the adopt branches.)
    pushPick(userId, localPick);
    return;
  }
  if (
    serverValue === null &&
    serverKnown === null &&
    localPick !== null &&
    (freshSession || backfillUserId === userId)
  ) {
    // BACKFILL: the profile has never heard of this device's pick
    // (picked pre-0009, or an earlier push failed). Push it up —
    // the local value already renders everywhere on this device,
    // and only the profile copy lets OTHER devices render it.
    // Fires on the fresh load; a later load retries it only for
    // the same user (backfillUserId) after a transient failure
    // restored serverKnown to null — never for a different
    // account that merely inherited the device store.
    backfillUserId = userId;
    pushPick(userId, localPick);
    return;
  }
  if (freshSession) {
    // Profile wins for a fresh device/session (non-null here: the
    // null case was handled by the backfill branch above).
    serverKnown = serverValue;
    recordLastSynced(userId, serverValue);
    if (localPick !== serverValue) {
      useAvatarStore.getState().setAvatarId(serverValue);
    }
    return;
  }
  if (serverValue !== serverKnown) {
    // The pick changed elsewhere (another device) — adopt it.
    serverKnown = serverValue;
    recordLastSynced(userId, serverValue);
    if (useAvatarStore.getState().avatarId !== serverValue) {
      useAvatarStore.getState().setAvatarId(serverValue);
    }
  }
}

/** Called on sign-out so the next sign-in counts as a fresh session. */
export function resetAvatarPickSync(): void {
  sessionUserId = null;
  serverKnown = null;
  backfillUserId = null;
  // The synced-record goes too (Phase 2): AuthContext clears the
  // device store on sign-out, so no pick state of the old account
  // may survive — a stale record could otherwise make the next
  // sign-in "reconcile" the cleared store back over the profile.
  clearLastSynced();
  // A new session gets a fresh chance at the column too: if the
  // migration landed after an earlier session marked it missing,
  // the next sign-in must retry (and the backfill then heals the
  // profile) instead of staying silent forever.
  columnUnsupported = false;
}

// Push every local change to the profile row. The store listener
// fires for server-adopted changes too; those are recognised by
// `next === serverKnown` (the sync above sets serverKnown BEFORE it
// writes the store) and skipped, so adoption never echoes back.
useAvatarStore.subscribe((state, prev) => {
  if (state.avatarId === prev.avatarId) return;
  const next = state.avatarId;
  if (!sessionUserId || columnUnsupported || !isSupabaseConfigured || !supabase) return;
  if (next === serverKnown) return;
  pushPick(sessionUserId, next);
});
