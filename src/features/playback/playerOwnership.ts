/**
 * Playback ownership registry — the single-instance invariant
 * (player-system fix, 30 Nov 2026).
 *
 * THE INVARIANT: for any PlaybackItem key, AT MOST ONE mounted
 * player may be audible/visible at a time — the OWNER. Every
 * surface that mounts a player for an item either IS the owner
 * or is a parked, paused standby. Before this module the rule
 * lived as folklore across four surfaces (the host's park-pause,
 * a bare `suppressedKey` flag for the Watch rescue, a watchKind
 * flag for session watches) — and the hosted SessionWatch player
 * had NO owner at all, which is how a hosted LIVE session ended
 * up playing full-screen AND in the floating mini at once (the
 * user's screenshot: two players, two red progress lines, one
 * item). Ownership is now one explicit, testable fact:
 *
 * - 'host'          — PlaybackHost's root instance (the normal
 *                     owner for plain Watch items and, since this
 *                     fix, for ALL SessionWatch items, hosted
 *                     included).
 * - 'watch-rescue'  — WatchScreen's in-screen rescue player,
 *                     mounted when the host has not covered the
 *                     slot in time. Claiming displaces the host
 *                     to standby; releasing hands back (position
 *                     travels via the store's rescuePosition).
 * - 'watch-session' — WatchScreen's in-screen session player
 *                     (Watch route WITH a sessionId: presence,
 *                     chat and group sync belong to that screen,
 *                     so its player stays in-screen by design).
 * - 'shorts'        — the active Short's player.
 *
 * A claim by a different owner DISPLACES the current one: the
 * displaced mount must go parked + paused (PlaybackHost enforces
 * that for its own instance; a displaced rescue/session/shorts
 * player is unmounted by its screen's own lifecycle, which is
 * what triggered the claim's hand-back in the first place).
 * Release only works for the current holder — a stale surface
 * unmounting late can never steal or clear another owner's claim.
 *
 * Pure module (no imports) so verify-player-ownership.mjs can
 * exercise it directly, like playerBridge.ts.
 */

export type PlayerOwnerId = 'host' | 'watch-rescue' | 'watch-session' | 'shorts';

export type PlayerOwnershipMap = Readonly<Record<string, PlayerOwnerId>>;

/** Who currently owns this item key, or null when unclaimed. */
export function ownerOf(owners: PlayerOwnershipMap, key: string): PlayerOwnerId | null {
  return owners[key] ?? null;
}

/** True when `owner` holds the claim for `key`. */
export function isOwner(owners: PlayerOwnershipMap, key: string, owner: PlayerOwnerId): boolean {
  return owners[key] === owner;
}

/**
 * Claim ownership of `key` for `owner`. Returns the next map and
 * the displaced previous owner (null when the claim was free or
 * already held by the same owner). Claiming is idempotent for
 * the current holder.
 */
export function claimOwnership(
  owners: PlayerOwnershipMap,
  key: string,
  owner: PlayerOwnerId,
): { owners: Record<string, PlayerOwnerId>; displaced: PlayerOwnerId | null } {
  const current = owners[key] ?? null;
  if (current === owner) return { owners: { ...owners }, displaced: null };
  return { owners: { ...owners, [key]: owner }, displaced: current };
}

/**
 * Release `owner`'s claim on `key`. A non-holder's release is a
 * no-op — unmount order between screens is not guaranteed, and a
 * late cleanup must never clear the live owner's claim.
 */
export function releaseOwnership(
  owners: PlayerOwnershipMap,
  key: string,
  owner: PlayerOwnerId,
): Record<string, PlayerOwnerId> {
  if (owners[key] !== owner) return { ...owners };
  const next = { ...owners };
  delete next[key];
  return next;
}
