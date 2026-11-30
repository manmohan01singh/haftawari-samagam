/**
 * Roster continuity markers (SW v109).
 *
 * The session_participants roster row is the other half of the
 * watching-count story (presence is the live half): a signed-in
 * viewer auto-joins the roster when the session page opens, and
 * the page used to leave the roster the moment it unmounted —
 * which is exactly the moment the viewer docks the session into
 * the mini player. The "alive joined" count (rows in state
 * 'joined' with a fresh last_seen_at) then dropped a viewer who
 * was still watching, and only the page's 60 s heartbeat could
 * keep the row fresh, so a docked viewer aged out within minutes.
 *
 * These markers record, per session, that THIS client's roster
 * row is currently joined. SessionWatchScreen marks on join
 * (auto-join, the manual toggle, or a roster fetch that finds the
 * row already joined) and unmarks on a real leave. PlaybackHost
 * reads the marker while it holds the session item docked: it
 * keeps the heartbeat alive and leaves the roster only when the
 * item actually closes or is replaced — the count follows the
 * player, not the screen.
 *
 * In-memory only, by design: a fresh app load has joined nothing
 * yet, whatever a previous run left behind (the server-side
 * last_seen window expires stale rows on its own).
 */
const rosterJoinedSessions = new Set<string>();

export function markSessionRosterJoined(sessionId: string): void {
  rosterJoinedSessions.add(sessionId);
}

export function markSessionRosterLeft(sessionId: string): void {
  rosterJoinedSessions.delete(sessionId);
}

export function isSessionRosterJoined(sessionId: string): boolean {
  return rosterJoinedSessions.has(sessionId);
}
