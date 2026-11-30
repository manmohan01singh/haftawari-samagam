/**
 * Hosted-session drift policy (pure — the decision core the
 * SessionWatchScreen hosted drift effect runs; verified by
 * scripts/verify-hosted-drift-policy.mjs).
 *
 * WHY THIS EXISTS (field report, 30 Nov 2026 — "Karta ghar aya"
 * hosted live): the old rule checked every 2 s and hard-seeked to
 * the wall-clock position whenever the player was > 1.5 s off, with
 * NO view of whether the player was actually playing or stalled
 * waiting for the network. A hosted file is ONE fixed-bitrate MP4
 * (no adaptive ladder like the YouTube embed), so on a dipping
 * connection the player stalls, its position freezes, the derived
 * target keeps advancing — and the corrector read the stall as
 * drift and seeked. Every seek threw away the buffered media and
 * restarted loading at the live edge, which stalled again, which
 * drifted again: ruk-ruk playback that "reloads again and again"
 * and keeps falling behind. The YouTube path never suffered this:
 * looser tolerance, an ABR embed that steps quality down instead
 * of stalling, and a behind-live latch.
 *
 * THE POLICY — smooth above all (a hosted live may sit a few
 * seconds behind the edge, exactly like YouTube live on a slow
 * network; repeated hard seeks are the failure, not behindness):
 *
 *   - A stall is not drift. While the player is not playing or its
 *     position is not advancing, NEVER seek and never strike —
 *     let the buffer refill and playback resume where it stopped.
 *   - Small behind (≤ 2 s): nothing. It is clock/report noise.
 *   - Moderate behind (2–20 s) while healthily playing: catch up
 *     by RATE, not by seek — 1.06× (≤ 8 s behind) or 1.12×. The
 *     buffer is untouched, nothing reloads, and the nudge is
 *     removed the moment the viewer is back inside the deadband.
 *     (expo-video pitch-corrects rate changes, and at these rates
 *     the shift is inaudible under kirtan.)
 *   - Large behind (> 20 s): one seek, only after the drift is
 *     SUSTAINED across two checks while advancing, and at most
 *     one per 30 s. The seek lands a cushion behind the edge
 *     (target − 3 s) so the player keeps headroom instead of
 *     sitting exactly on the edge it cannot sustain.
 *   - Ahead of the edge (> 2 s past it) is impossible in a real
 *     live player: seek straight back to the target.
 *
 * The caller owns the state object between checks (a ref) and
 * applies the decision: 'set-rate' → player.setRate(rate);
 * 'seek' → seek + ALWAYS restore rate 1.0 alongside it.
 */

export interface HostedDriftState {
  /** Consecutive large-behind checks (advancing + playing). */
  strikes: number;
  /** Epoch ms of the last policy seek, for the cooldown. */
  lastSeekAtMs: number | null;
  /** Catch-up rate currently applied (1 = none). */
  nudgedRate: number;
}

export const initialHostedDriftState: HostedDriftState = {
  strikes: 0,
  lastSeekAtMs: null,
  nudgedRate: 1,
};

export interface HostedDriftInput {
  /** The session's derived live position (seconds). */
  targetSeconds: number;
  /** The player's last reported position (seconds), null if none yet. */
  reportedSeconds: number | null;
  /** The reported position moved since the previous check. */
  advancing: boolean;
  /** The player reports itself playing (not paused, not held). */
  playerPlaying: boolean;
  nowMs: number;
  state: HostedDriftState;
}

export type HostedDriftDecision =
  | { action: 'none'; state: HostedDriftState }
  | { action: 'set-rate'; rate: number; state: HostedDriftState }
  | { action: 'seek'; toSeconds: number; state: HostedDriftState };

/** Behind within this many seconds is noise — do nothing. */
export const HOSTED_SYNC_DEADBAND_SECONDS = 2;
/** Past-the-edge overshoot tolerated before snapping back. */
export const HOSTED_AHEAD_TOLERANCE_SECONDS = 2;
/** Behind up to this is recovered by rate, never by seek. */
export const HOSTED_NUDGE_MAX_BEHIND_SECONDS = 20;
/** Rate nudges: gentle for a small gap, stronger for a bigger one. */
export const HOSTED_NUDGE_RATE_GENTLE = 1.06;
export const HOSTED_NUDGE_RATE_STRONG = 1.12;
export const HOSTED_NUDGE_GENTLE_MAX_BEHIND_SECONDS = 8;
/** A seek needs the large drift sustained across this many checks. */
export const HOSTED_SEEK_STRIKES = 2;
/** …and at most one policy seek per this window. */
export const HOSTED_SEEK_COOLDOWN_MS = 30_000;
/** Policy seeks land this far behind the edge (buffer cushion). */
export const HOSTED_SEEK_EDGE_CUSHION_SECONDS = 3;

export function decideHostedDrift(input: HostedDriftInput): HostedDriftDecision {
  const { targetSeconds, reportedSeconds, advancing, playerPlaying, nowMs } = input;
  const state = input.state;

  if (reportedSeconds == null) return { action: 'none', state };

  // A stall is not drift: position frozen (buffering) or transport
  // not playing (paused / held) — never seek, never strike. The
  // buffer refills and playback resumes from where it stopped;
  // the checks below judge drift only on a moving player.
  if (!playerPlaying || !advancing) {
    return state.strikes === 0
      ? { action: 'none', state }
      : { action: 'none', state: { ...state, strikes: 0 } };
  }

  const behind = targetSeconds - reportedSeconds;

  // Ahead of the live edge: impossible position — snap back at
  // once (the caller restores rate 1.0 with every seek).
  if (behind < -HOSTED_AHEAD_TOLERANCE_SECONDS) {
    return {
      action: 'seek',
      toSeconds: Math.max(0, targetSeconds),
      state: { strikes: 0, lastSeekAtMs: nowMs, nudgedRate: 1 },
    };
  }

  // Inside the deadband: synced. Lift any catch-up nudge.
  if (behind <= HOSTED_SYNC_DEADBAND_SECONDS) {
    if (state.nudgedRate !== 1) {
      return {
        action: 'set-rate',
        rate: 1,
        state: { ...state, strikes: 0, nudgedRate: 1 },
      };
    }
    return state.strikes === 0
      ? { action: 'none', state }
      : { action: 'none', state: { ...state, strikes: 0 } };
  }

  // Moderate behind: catch up by rate — the buffer stays intact,
  // nothing reloads, and the gap closes in tens of seconds.
  if (behind <= HOSTED_NUDGE_MAX_BEHIND_SECONDS) {
    const rate =
      behind <= HOSTED_NUDGE_GENTLE_MAX_BEHIND_SECONDS
        ? HOSTED_NUDGE_RATE_GENTLE
        : HOSTED_NUDGE_RATE_STRONG;
    if (state.nudgedRate !== rate) {
      return {
        action: 'set-rate',
        rate,
        state: { ...state, strikes: 0, nudgedRate: rate },
      };
    }
    return state.strikes === 0
      ? { action: 'none', state }
      : { action: 'none', state: { ...state, strikes: 0 } };
  }

  // Large behind: a seek is warranted only when the drift is
  // sustained (two advancing checks) and the cooldown has passed.
  const strikes = state.strikes + 1;
  const cooldownOk =
    state.lastSeekAtMs == null || nowMs - state.lastSeekAtMs >= HOSTED_SEEK_COOLDOWN_MS;
  if (strikes >= HOSTED_SEEK_STRIKES && cooldownOk) {
    return {
      action: 'seek',
      toSeconds: Math.max(0, targetSeconds - HOSTED_SEEK_EDGE_CUSHION_SECONDS),
      state: { strikes: 0, lastSeekAtMs: nowMs, nudgedRate: 1 },
    };
  }
  return { action: 'none', state: { ...state, strikes } };
}
