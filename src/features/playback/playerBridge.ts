/**
 * Session player bridge (seamless-player fix, 29 Nov 2026).
 *
 * The ONE player instance for a Samagam session now lives in the
 * root PlaybackHost (see PlaybackHost's session branch), so that
 * docking/expanding a session is a geometry change of a single
 * element — never a hand-off between two players. SessionWatch
 * still owns the session LOGIC (join gate, drift correction,
 * live-edge lock, the live bar), so it needs a way to drive that
 * instance and to hear its reports. This module is that wire:
 *
 * - PlaybackHost registers the live handle for the session item's
 *   key when its embed mounts, and unregisters on unmount.
 * - The host forwards the embed's reports (ready / time / playing)
 *   through the emit functions; the ready and playing reports are
 *   ALSO kept as last-known values, so a SessionWatch that mounts
 *   AFTER the player (returning from the dock — the instance never
 *   unmounted, so its onReady will not fire again) is caught up
 *   synchronously at subscribe time instead of waiting forever
 *   for an event that already happened.
 *
 * Keys are PlaybackItem keys (the YouTube video id for session
 * items). Everything is best-effort: a missing handle reads as
 * "no player mounted", exactly like a null ref did when the
 * screen owned the embed itself.
 */

export interface SessionPlayerHandle {
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => void;
  /** Web only (fullscreen the embed element); absent on native. */
  goFullscreen?: () => void;
  /** Last position the embed itself reported, or null. */
  getCurrentTime: () => number | null;
}

interface BridgeEntry {
  handle: SessionPlayerHandle | null;
  ready: boolean;
  playing: boolean | null;
  timeListeners: Set<(seconds: number) => void>;
  readyListeners: Set<() => void>;
  playingListeners: Set<(playing: boolean) => void>;
}

const entries = new Map<string, BridgeEntry>();

function entryFor(key: string): BridgeEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      handle: null,
      ready: false,
      playing: null,
      timeListeners: new Set(),
      readyListeners: new Set(),
      playingListeners: new Set(),
    };
    entries.set(key, entry);
  }
  return entry;
}

/** PlaybackHost: a session player instance mounted for this key. */
export function registerSessionPlayer(key: string, handle: SessionPlayerHandle): void {
  entryFor(key).handle = handle;
}

/** PlaybackHost: the instance for this key unmounted (or is about
 *  to remount under a new presentation epoch) — its ready/playing
 *  reports belong to the dead instance and must not catch up a
 *  future subscriber. */
export function unregisterSessionPlayer(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  entry.handle = null;
  entry.ready = false;
  entry.playing = null;
}

/** SessionWatch: the live handle for this key, or null. */
export function getSessionPlayer(key: string): SessionPlayerHandle | null {
  return entries.get(key)?.handle ?? null;
}

/** PlaybackHost: the instance reported ready. */
export function emitSessionPlayerReady(key: string): void {
  const entry = entryFor(key);
  entry.ready = true;
  for (const fn of entry.readyListeners) fn();
}

/** PlaybackHost: the instance reported a position. */
export function emitSessionPlayerTime(key: string, seconds: number): void {
  const entry = entries.get(key);
  if (!entry) return;
  for (const fn of entry.timeListeners) fn(seconds);
}

/** PlaybackHost: the instance reported a transport state. */
export function emitSessionPlayerPlaying(key: string, playing: boolean): void {
  const entry = entryFor(key);
  entry.playing = playing;
  for (const fn of entry.playingListeners) fn(playing);
}

/** SessionWatch: hear position reports for this key. */
export function onSessionPlayerTime(
  key: string,
  fn: (seconds: number) => void,
): () => void {
  const entry = entryFor(key);
  entry.timeListeners.add(fn);
  return () => {
    entry.timeListeners.delete(fn);
  };
}

/** SessionWatch: hear the ready report — fires at once if the
 *  instance already reported ready (dock return). */
export function onSessionPlayerReady(key: string, fn: () => void): () => void {
  const entry = entryFor(key);
  entry.readyListeners.add(fn);
  if (entry.ready) fn();
  return () => {
    entry.readyListeners.delete(fn);
  };
}

/** SessionWatch: hear transport states — fires at once with the
 *  last known state if the instance already reported one. */
export function onSessionPlayerPlaying(
  key: string,
  fn: (playing: boolean) => void,
): () => void {
  const entry = entryFor(key);
  entry.playingListeners.add(fn);
  if (entry.playing != null) fn(entry.playing);
  return () => {
    entry.playingListeners.delete(fn);
  };
}
