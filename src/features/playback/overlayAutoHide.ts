/**
 * Auto-hide planning for the session live overlay's centre
 * play/pause button (PlaybackHost's SessionLiveOverlay) — pure
 * logic, no imports, so scripts/verify-overlay-autohide.mjs can
 * exercise the REAL decision the component's effect runs.
 *
 * The budget is 3 s of PLAYING time per showing, tracked as an
 * absolute deadline rather than a restarted timer:
 *
 * - The embed's reported state flaps 1↔3 (playing↔buffering) on a
 *   live stream. The first version armed a fresh 3 s setTimeout on
 *   every playing=true and cleared it on every playing=false, so
 *   on a flapping connection 3 s of CONTINUOUS play never
 *   accumulated and the overlay stayed over the picture
 *   indefinitely (the user's "black ptti" screenshot, 29 Nov 2026:
 *   overlay up mid-playback alongside the bar below).
 * - Here the deadline is set ONCE per showing and survives flaps:
 *   a pause/buffer clears the pending timer but not the deadline,
 *   and resuming re-arms only the time that is left — rapid flaps
 *   still hide after ~3 s of accumulated playing.
 * - A deadline that expired during a LONG pause is not honoured
 *   on resume: resuming is a user action, so it earns a fresh
 *   window (the button must not vanish the instant playback
 *   restarts after the viewer deliberately paused).
 * - While paused there is never a timer: the button stays — it is
 *   the way back in. While hidden the deadline is cleared, so the
 *   next showing starts a full fresh window.
 */
export const OVERLAY_AUTOHIDE_MS = 3000;

/**
 * Wide-screen budget (SW v131): on a TV-class screen (≥1024 px)
 * the viewer interacts by remote — summoning the controls,
 * reading them and aiming across a large picture takes longer
 * than a phone touch, and the TV Test catalogue measured the
 * 3 s phone budget stranding the remote viewer mid-aim. Wide
 * screens get a longer window; the phone budget is unchanged.
 * Independently of the budget, the overlay never auto-hides
 * while keyboard focus is inside the controls (the component
 * suspends the plan), so a focused control can never unmount
 * under the viewer's next keypress.
 */
export const OVERLAY_AUTOHIDE_WIDE_MS = 8000;

export interface OverlayHidePlan {
  /** The deadline to remember for the next plan (null = none). */
  deadline: number | null;
  /** Arm a timer for this many ms; null = no timer (stay). */
  delayMs: number | null;
}

export function planOverlayHide(args: {
  visible: boolean;
  playing: boolean;
  deadline: number | null;
  now: number;
  /** Per-showing budget; defaults to OVERLAY_AUTOHIDE_MS. */
  budgetMs?: number;
}): OverlayHidePlan {
  const { visible, playing, deadline, now } = args;
  const budget = args.budgetMs ?? OVERLAY_AUTOHIDE_MS;
  if (!visible) return { deadline: null, delayMs: null };
  if (!playing) return { deadline, delayMs: null };
  const effective =
    deadline == null || deadline <= now ? now + budget : deadline;
  return { deadline: effective, delayMs: effective - now };
}
