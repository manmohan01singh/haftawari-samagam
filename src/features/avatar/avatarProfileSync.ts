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
 *    sign-in / account switch) the profile value wins — that is what
 *    hydrates a brand-new device. Later loads only adopt the server
 *    value when it CHANGED since the last known one (another device
 *    changed the pick), never clobbering a local change whose push
 *    is still the latest word.
 *  * Every local change (picker choose/clear) is pushed to the
 *    profile row. The push is fire-and-forget: the local store has
 *    already rendered the change, and a failed push leaves the
 *    device value standing (the next fresh sign-in re-reads the
 *    server truth).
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

function normalise(value: string | null | undefined): string | null {
  return avatarById(value) ? (value as string) : null;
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
  if (freshSession) {
    // Profile wins for a fresh device/session.
    serverKnown = serverValue;
    if (useAvatarStore.getState().avatarId !== serverValue) {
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
  const userId = sessionUserId;
  const previousKnown = serverKnown;
  serverKnown = next; // optimistic: a racing profile reload must not clobber
  void supabase
    .from('profiles')
    .update({ avatar_id: next })
    .eq('id', userId)
    .then(({ error }) => {
      if (!error) return;
      if (/avatar_id/.test(error.message) && /does not exist|schema cache|column/i.test(error.message)) {
        // Migration 0009 not applied yet: stay silent, stop retrying.
        columnUnsupported = true;
        return;
      }
      // Transient failure: restore the last known server value so a
      // later profile load does not mistake the stale server value
      // for an external change and clobber this device's pick.
      if (sessionUserId === userId) serverKnown = previousKnown;
    });
});
