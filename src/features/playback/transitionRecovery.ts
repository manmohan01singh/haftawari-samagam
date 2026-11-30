/**
 * Transition recovery (mini-player phone-stall fix, 29 Nov 2026).
 *
 * Docking (video → mini) and expanding (mini → video) are pure
 * geometry changes of the ONE player instance in PlaybackHost —
 * but on the user's Android phone the YouTube embed still paused
 * itself across those transitions (see the PlaybackHost header:
 * the v83 transform-scaled dock put the player's RENDERED size
 * under YouTube's minimum viewport on the mobile player stack).
 * Worse, nothing ever resumed it: the store's `playing` flag is
 * the embed's last REPORT, so a self-pause at a transition was
 * adopted as the truth and sat there until the next user tap.
 *
 * This module is the decision half of the safety net, kept pure
 * (timestamps injected) so scripts/verify-player-bridge.mjs can
 * exercise it next to the bridge cases:
 *
 * - A transition (full ↔ mini, either direction) ARMS recovery
 *   only when the video was playing at the moment the transition
 *   began. A video the user had already paused never arms, so a
 *   deliberate pause can never be overridden.
 * - While armed, checks run (the host schedules them at
 *   RECOVERY_CHECK_DELAYS_MS after the transition — three since
 *   SW v108, the last at 2400 ms for slow-device late stalls).
 *   A check acts
 *   only if the embed reports NOT playing, the item is still the
 *   armed one, the window has not expired, and NO host pause
 *   command has been stamped at or after the arm instant — every
 *   pause the app itself issues (dock bar, park-pause, bar-hidden
 *   enforcement, rescue suppression, the session overlay) stamps
 *   one, so a deliberate pause after the transition always wins
 *   over a pending recovery.
 * - The first acting check re-issues a plain play. Later acting
 *   checks escalate — for the plain Watch player only — to the muted
 *   pattern the codebase already uses for Shorts autoplay (mute,
 *   play, unmute once playing reports back): on Android Chrome a
 *   bare programmatic play() with sound can be refused outside a
 *   gesture chain, while a muted play is allowed, and the embed
 *   was already gesture-activated by the user's original tap.
 * - After the window, recovery gives up for good: the player is
 *   left exactly as it reports itself, with a truthful icon. It
 *   never loops, and it never fights the user.
 */

export const RECOVERY_WINDOW_MS = 2800;
// SW v108: a third, late check at 2400 ms. The expand bridge
// drops at ~1.6 s; on a slow device (the TV class) the embed's
// transition self-pause can land after the 1400 ms check yet
// inside the window — previously nothing was scheduled to catch
// it, and the park-pause (whose deadline now sits beyond the
// window) no longer covers it either. 2400 ms is still inside
// the 2800 ms window, so the decision rules below are unchanged:
// a late acting check escalates like the second (checksActed
// >= 1 → 'play-muted' where available).
export const RECOVERY_CHECK_DELAYS_MS: readonly number[] = [450, 1400, 2400];

export interface TransitionRecovery {
  /** PlaybackItem key the recovery was armed for. */
  key: string;
  /** When the transition began (injected clock). */
  armedAt: number;
  /** Instant of the latest host-issued pause command, or null. */
  pauseCommandAt: number | null;
  /** How many scheduled checks have already acted. */
  checksActed: number;
}

/**
 * Arm a recovery for a dock/expand transition. Returns null when
 * the video was not playing as the transition began — recovery
 * exists to restore interrupted playback, never to start
 * playback the viewer did not already have.
 */
export function armTransitionRecovery(
  key: string,
  intentPlaying: boolean,
  now: number,
): TransitionRecovery | null {
  if (!intentPlaying) return null;
  return { key, armedAt: now, pauseCommandAt: null, checksActed: 0 };
}

/** Stamp a host-issued pause command on an armed recovery. */
export function noteRecoveryPauseCommand(
  recovery: TransitionRecovery | null,
  now: number,
): void {
  if (recovery) recovery.pauseCommandAt = now;
}

export type RecoveryAction = 'none' | 'play' | 'play-muted';

export interface RecoveryCheckInput {
  /** The item on screen now (null when the player closed). */
  currentKey: string | null;
  /** The embed's last reported transport state. */
  reportedPlaying: boolean;
  /** Injected clock. */
  now: number;
  /**
   * Whether the muted escalation is available for this item
   * (the plain Watch player — the only handle with setMuted;
   * session embeds and hosted players get plain replays).
   */
  mutedEscalation: boolean;
}

/**
 * Decide what a scheduled check should do. Pure: the host passes
 * the world in and executes the answer. Acting consumes the
 * check (checksActed advances) so the scheduled checks map
 * to: first → 'play', later → 'play-muted' when available.
 */
export function nextRecoveryAction(
  recovery: TransitionRecovery | null,
  input: RecoveryCheckInput,
): RecoveryAction {
  if (!recovery) return 'none';
  if (input.currentKey !== recovery.key) return 'none';
  if (input.now - recovery.armedAt > RECOVERY_WINDOW_MS) return 'none';
  // A pause the app itself issued at or after the transition is
  // deliberate — it disarms recovery outright, forever.
  if (recovery.pauseCommandAt != null && recovery.pauseCommandAt >= recovery.armedAt) {
    return 'none';
  }
  if (input.reportedPlaying) return 'none';
  const action: RecoveryAction =
    recovery.checksActed >= 1 && input.mutedEscalation ? 'play-muted' : 'play';
  recovery.checksActed += 1;
  return action;
}
