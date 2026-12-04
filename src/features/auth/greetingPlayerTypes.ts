/**
 * Shared props for the platform greeting players
 * (GreetingPlayer.web.tsx / GreetingPlayer.tsx). The player is
 * presentational only: it plays the greeting once and reports
 * how it ended. ALL policy — when to show, tap-to-skip, fade,
 * safety timeout, never blocking sign-in — lives in
 * SignInGreetingOverlay.
 */
export interface GreetingPlayerProps {
  /** The clip played to its end (it ends on an empty frame). */
  onEnded: () => void;
  /** The clip could not load/play — the overlay dismisses
   *  silently; the greeting must never block sign-in. */
  onError: () => void;
  /** The clip is actually playing (first frame moving) — the
   *  overlay fades in only now, so a slow first fetch never
   *  flashes an empty full-screen layer over the app. */
  onPlaying: () => void;
}
