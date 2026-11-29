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
  /**
   * Live-overlay transport (live-controls redesign v2, 29 Nov
   * 2026): the YouTube-live-style overlay's volume cluster and
   * settings sheet drive the SAME single instance through these
   * — all are documented IFrame API functions on the wrapper.
   * Optional so a registration that predates them simply leaves
   * the overlay's volume/quality controls unrendered rather than
   * promising control it cannot deliver.
   */
  setVolume?: (volume: number) => void;
  mute?: () => void;
  unMute?: () => void;
  setPlaybackQuality?: (quality: string) => void;
}

/**
 * The embed's volume state, as REPORTED by the player wrapper
 * (never guessed by the bridge): volume 0–100 plus the mute flag.
 * Reports arrive only when the wrapper can honestly read them
 * back — until the first report, subscribers hear nothing and
 * the overlay drives its icon/slider from its last command.
 */
export interface SessionVolumeState {
  volume: number;
  muted: boolean;
}

/**
 * The embed's quality state, as REPORTED by the wrapper: the
 * current playback quality (an IFrame API level string, e.g.
 * 'hd720', or null when unreported) and the levels the player
 * says are available for this video (same vocabulary; empty
 * until reported). The settings sheet offers ONLY these levels
 * plus 'default' (Auto — a real setPlaybackQuality command).
 */
export interface SessionQualityState {
  current: string | null;
  levels: string[];
}

interface BridgeEntry {
  handle: SessionPlayerHandle | null;
  ready: boolean;
  playing: boolean | null;
  volumeState: SessionVolumeState | null;
  qualityState: SessionQualityState | null;
  timeListeners: Set<(seconds: number) => void>;
  readyListeners: Set<() => void>;
  playingListeners: Set<(playing: boolean) => void>;
  userSeekListeners: Set<(seconds: number) => void>;
  resyncListeners: Set<() => void>;
  volumeListeners: Set<(state: SessionVolumeState) => void>;
  qualityListeners: Set<(state: SessionQualityState) => void>;
}

const entries = new Map<string, BridgeEntry>();

function entryFor(key: string): BridgeEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      handle: null,
      ready: false,
      playing: null,
      volumeState: null,
      qualityState: null,
      timeListeners: new Set(),
      readyListeners: new Set(),
      playingListeners: new Set(),
      userSeekListeners: new Set(),
      resyncListeners: new Set(),
      volumeListeners: new Set(),
      qualityListeners: new Set(),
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
  entry.volumeState = null;
  entry.qualityState = null;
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

/**
 * Live-controls redesign (29 Nov 2026): the live transport —
 * including the edge-capped scrub — moved INTO PlaybackHost's
 * on-picture overlay, but the session LOGIC it feeds (the
 * intentionally-behind flag that gates drift correction, the
 * position ref the edge lock reads, the forced resync with its
 * remount-if-far path) still lives in SessionWatch. These two
 * events are the wire back: a committed overlay scrub, and the
 * LIVE pill's resync request. Both are fire-and-forget; with no
 * screen subscribed (a docked session has no overlay anyway)
 * they are no-ops.
 */

/** PlaybackHost overlay: the viewer committed a scrub to this
 *  position (already clamped to the live edge by the overlay). */
export function emitSessionUserSeek(key: string, seconds: number): void {
  const entry = entries.get(key);
  if (!entry) return;
  for (const fn of entry.userSeekListeners) fn(seconds);
}

/** SessionWatch: hear committed overlay scrubs. */
export function onSessionUserSeek(
  key: string,
  fn: (seconds: number) => void,
): () => void {
  const entry = entryFor(key);
  entry.userSeekListeners.add(fn);
  return () => {
    entry.userSeekListeners.delete(fn);
  };
}

/** PlaybackHost overlay: the viewer tapped the LIVE pill while
 *  behind — resync to the live edge. */
export function emitSessionResyncRequest(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  for (const fn of entry.resyncListeners) fn();
}

/** SessionWatch: hear LIVE-pill resync requests. */
export function onSessionResyncRequest(key: string, fn: () => void): () => void {
  const entry = entryFor(key);
  entry.resyncListeners.add(fn);
  return () => {
    entry.resyncListeners.delete(fn);
  };
}

/**
 * Volume / quality reports (live-controls redesign v2): the
 * wrapper inside PlaybackHost reads the embed's real state back
 * and forwards it here; the overlay subscribes. Like ready and
 * playing, the last-known state is replayed to a subscriber at
 * subscribe time (the overlay mounts after the instance), and
 * unregister forgets it — a dead epoch's reports must not catch
 * up the remounted instance's overlay.
 */

/** PlaybackHost: the instance reported its volume state. */
export function emitSessionVolumeState(key: string, state: SessionVolumeState): void {
  const entry = entryFor(key);
  entry.volumeState = state;
  for (const fn of entry.volumeListeners) fn(state);
}

/** Live overlay: hear volume states — fires at once with the
 *  last known state if the instance already reported one. */
export function onSessionVolumeState(
  key: string,
  fn: (state: SessionVolumeState) => void,
): () => void {
  const entry = entryFor(key);
  entry.volumeListeners.add(fn);
  if (entry.volumeState != null) fn(entry.volumeState);
  return () => {
    entry.volumeListeners.delete(fn);
  };
}

/** PlaybackHost: the instance reported its quality state. */
export function emitSessionQualityState(key: string, state: SessionQualityState): void {
  const entry = entryFor(key);
  entry.qualityState = state;
  for (const fn of entry.qualityListeners) fn(state);
}

/** Live overlay: hear quality states — fires at once with the
 *  last known state if the instance already reported one. */
export function onSessionQualityState(
  key: string,
  fn: (state: SessionQualityState) => void,
): () => void {
  const entry = entryFor(key);
  entry.qualityListeners.add(fn);
  if (entry.qualityState != null) fn(entry.qualityState);
  return () => {
    entry.qualityListeners.delete(fn);
  };
}
