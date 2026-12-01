/**
 * Media Session for HOSTED playback — web variant (F-19
 * runtime, SW v124). Publishes the hosted video's title to
 * `navigator.mediaSession` so the OS/browser media controls
 * (lock screen, media keys, browser's media hub) name what is
 * playing and can pause/resume it, mirroring what the native
 * now-playing notification does in the APK. Passing null
 * clears the session (player unmounted / source gone).
 *
 * Hosted content only — YouTube embed playback is never wired
 * into this (its background behaviour is YouTube-policy
 * territory; see the Phase 2 research, §III.I.9).
 */
export interface HostedMediaSessionActions {
  play?: () => void;
  pause?: () => void;
}

export function publishHostedMediaSession(
  metadata: { title: string } | null,
  actions?: HostedMediaSessionActions,
): void {
  try {
    if (!('mediaSession' in navigator)) return;
    if (!metadata) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.setActionHandler('play', null);
      navigator.mediaSession.setActionHandler('pause', null);
      return;
    }
    navigator.mediaSession.metadata = new MediaMetadata({ title: metadata.title });
    navigator.mediaSession.setActionHandler('play', actions?.play ?? null);
    navigator.mediaSession.setActionHandler('pause', actions?.pause ?? null);
  } catch {
    // Media Session is a progressive enhancement — a browser
    // without it (or with a partial implementation) must never
    // break playback.
  }
}
