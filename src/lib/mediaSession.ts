/**
 * Media Session for HOSTED playback (F-19 runtime, SW v124).
 *
 * Native variant: a no-op. On native, expo-video's own
 * `showNowPlayingNotification` + `staysActiveInBackground`
 * player flags (set in HostedPlayer) drive the system
 * now-playing surface once the expo-video config-plugin props
 * land in app.json; there is no JS Media Session API to feed.
 * The web variant (mediaSession.web.ts) publishes real
 * metadata + transport handlers to `navigator.mediaSession`.
 *
 * Hosted content only — the YouTube embed's background
 * behaviour is governed by YouTube's policies and is never
 * touched by this app.
 */
export interface HostedMediaSessionActions {
  play?: () => void;
  pause?: () => void;
}

export function publishHostedMediaSession(
  _metadata: { title: string } | null,
  _actions?: HostedMediaSessionActions,
): void {
  // No-op on native (see the header).
}
