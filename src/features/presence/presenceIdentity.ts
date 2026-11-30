/**
 * Shared guest presence identity (SW v108).
 *
 * A guest viewer tracks session presence under an ephemeral
 * per-visit id. The id used to be minted inside SessionWatchScreen
 * (a useState), which made it screen-private: no other surface
 * could ever join under the SAME key, so when the screen unmounted
 * (the viewer docked the session into the mini player) the join
 * died with it and the viewer vanished from the watching count
 * while still watching.
 *
 * The id now lives in this module singleton — one id per app
 * load, shared by every surface that tracks presence for the
 * signed-out viewer (SessionWatchScreen today, PlaybackHost's
 * dock-proof join since SW v108). Presence keys are the count's
 * identity (see presenceService): two surfaces tracking under
 * one key are ONE viewer, which is exactly the dock/expand
 * continuity the count needs. Members never use this — they
 * track under their real auth user id everywhere.
 */
let guestPresenceId: string | null = null;

export function getGuestPresenceId(): string {
  if (!guestPresenceId) {
    guestPresenceId = `guest-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  }
  return guestPresenceId;
}
