/**
 * Live progress-line stability (player-system fix item D,
 * 30 Nov 2026 — user report: in a live session the red line/dot
 * "age pichhe age pichhe hundi rehndi hai", keeps jumping back
 * and forth).
 *
 * Why the line jittered: both live players drew the line as
 * reportedPosition / liveEdge from RAW reports. The reported
 * position regresses between polls (rounding, quality switches),
 * freezes during a stall or a viewer pause while the edge keeps
 * advancing (so the fraction drains backward the whole time),
 * and the edge itself steps when the server clock re-syncs. A
 * ratio of two noisy clocks is a jittery line.
 *
 * How YouTube's live bar reads instead (the user's reference):
 * a viewer a few seconds behind still sees a STEADY line at the
 * live edge with ● LIVE shown; the line never walks backward;
 * tapping LIVE jumps to the edge. The rendered position is a
 * smoothed, monotonic quantity — not the raw report.
 *
 * The rule implemented here (rendering ONLY — playback, drift
 * correction and seeking are untouched):
 * - The rendered fraction NEVER decreases within a session:
 *   render = max(floor, raw), and the floor then rises to the
 *   rendered value. A stall or pause freezes the line where it
 *   was (at the edge, for a viewer who was at the edge); the
 *   honest behind state is carried by the ● Live resync pill
 *   and the "N behind" text, which keep reading the RAW
 *   position — the line is steady, the numbers stay true.
 * - A deliberate viewer seek is the one legitimate way back:
 *   the seek handlers reset the floor to the committed target
 *   (liveLineSeekFloor), so a scrub back shows the line at the
 *   scrubbed position and monotonicity resumes from there.
 * - While the viewer is actively scrubbing, the line follows
 *   the finger exactly (raw), and the floor is left untouched.
 *
 * Pure module (no imports) so verify-live-line.mjs can exercise
 * it directly, like playerBridge.ts / playerOwnership.ts.
 */

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** The fraction the live line should DRAW this frame. */
export function liveLineRenderFraction(
  floor: number,
  raw: number,
  scrubbing: boolean,
): number {
  const rawClamped = clampFraction(raw);
  if (scrubbing) return rawClamped;
  return Math.max(clampFraction(floor), rawClamped);
}

/**
 * The floor to carry into the next frame: it rises to whatever
 * was rendered (never while scrubbing — a scrub is a preview,
 * its commit sets the floor explicitly).
 */
export function liveLineNextFloor(
  floor: number,
  raw: number,
  scrubbing: boolean,
): number {
  if (scrubbing) return clampFraction(floor);
  return liveLineRenderFraction(floor, raw, scrubbing);
}

/**
 * The floor after a deliberate seek commits: the line may sit
 * at the target the viewer chose (behind the edge included).
 * An unknown/zero edge reads as 0 rather than a fake full line.
 */
export function liveLineSeekFloor(targetSeconds: number, edgeSeconds: number): number {
  if (!Number.isFinite(edgeSeconds) || edgeSeconds <= 0) return 0;
  return clampFraction(targetSeconds / edgeSeconds);
}
