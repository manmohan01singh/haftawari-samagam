/**
 * sessionStartRule — the ONE rule every session create path uses
 * for a start time that is not in the future (BACKDATED LIVE,
 * user 3 Dec 2026).
 *
 * The user's morning pattern: the samagam should have started at
 * 4:00, it is now 4:14, he has not gone live yet — he goes live
 * NOW with the session counting from 4:00, so every viewer joins
 * at the elapsed position (14 min in), all together. The sync
 * engine already works exactly that way (position = serverNow −
 * scheduled_start_at; a session whose window contains now derives
 * LIVE at the elapsed position). What blocked him was the create
 * forms rejecting any past start with "Start must be in the
 * future".
 *
 * The rule: a past start is ALLOWED whenever the session would
 * still be running — start + the recording's real length (or the
 * admin's end override) is still ahead. Only a start whose end
 * has ALSO passed is rejected, because that session would be
 * over before it began.
 *
 * Pure and dependency-free so the verify harness can drive it
 * directly (scripts/verify-v133-flows.mjs).
 */

/** The rejection copy, identical on every create path. */
export const START_ALREADY_FINISHED_ERROR =
  'That start has already finished — the video would be over by now. Pick a later start.';

export interface SessionStartVerdict {
  /** Non-null when the start must be rejected (already finished). */
  problem: string | null;
  /**
   * True when the start is in the past but the session would
   * still be running: it goes LIVE immediately, playing at the
   * elapsed (live) position for every viewer.
   */
  liveNow: boolean;
  /** Whole seconds elapsed since the start (0 for a future start). */
  elapsedSeconds: number;
}

/**
 * Judge a candidate session window against "now".
 *
 * `endIso` is the end the create path will use: start + the
 * recording's real length, or the admin's override. It may be
 * null when the length is not known yet on the form — the
 * service's known-end gate resolves the real end at creation, so
 * an unknown end never rejects here; a KNOWN past end does.
 */
export function sessionStartVerdict(
  startIso: string,
  endIso: string | null,
  nowMs: number,
): SessionStartVerdict {
  const startMs = Date.parse(startIso);
  if (Number.isNaN(startMs) || startMs > nowMs) {
    return { problem: null, liveNow: false, elapsedSeconds: 0 };
  }
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const endMs = endIso ? Date.parse(endIso) : NaN;
  if (!Number.isNaN(endMs) && endMs <= nowMs) {
    return { problem: START_ALREADY_FINISHED_ERROR, liveNow: false, elapsedSeconds };
  }
  return { problem: null, liveNow: true, elapsedSeconds };
}
