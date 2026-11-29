import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import { avatarById } from '../../config/avatars';
import { useAvatarStore } from './avatarStore';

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

function normalise(value: string | null | undefined): string | null {
  return avatarById(value) ? (value as string) : null;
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
      if (!error) return;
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
): void {
  // Pre-0009 the key does not exist on the row: server sync is
  // unavailable and the local store stands alone.
  if (avatarId === undefined) return;
  const serverValue = normalise(avatarId);
  const freshSession = sessionUserId !== userId;
  sessionUserId = userId;
  const localPick = useAvatarStore.getState().avatarId;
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
    if (localPick !== serverValue) {
      useAvatarStore.getState().setAvatarId(serverValue);
    }
    return;
  }
  if (serverValue !== serverKnown) {
    // The pick changed elsewhere (another device) — adopt it.
    serverKnown = serverValue;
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
