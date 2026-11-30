/**
 * History record gate (SW v114, TV-test re-check #53c).
 *
 * The decision "has this viewing earned a history entry yet" used
 * to live inside a PlaybackHost effect keyed on [item, playing,
 * user]: 5 s of accumulated playing time, accumulated by an
 * interval the effect owned. Every dependency change — an item
 * republish, a playing flicker, an auth object identity change —
 * tore the interval down, and for HOSTED items the chain never
 * completed at all in the live flow: a guest watched a hosted
 * samagam for ~55 s (surface + mini, with a seek) and it landed
 * NOWHERE — no History shelf entry, no Continue Watching, no
 * /history row — while the module-level pieces (the local store,
 * the sentinel keying) all tested fine in isolation. The gate's
 * inputs were the fragile part, not its arithmetic.
 *
 * The gate is now a pure accumulator (this module) driven by a
 * single always-on interval in PlaybackHost that reads the store
 * and the players' own time mirrors each tick: an item is
 * "active" when its reported position ADVANCED since the last
 * tick (ground truth — a player whose position moves is playing,
 * whatever any flag says) or the store's playing flag is set.
 * The accumulator itself is deliberately dumb and total:
 *
 *  - time accrues only while the observed item is active;
 *  - at 5 s of accrued active time for one continuous viewing
 *    (one item key), it reports `record: true` exactly once;
 *  - a different item key (or no item) starts a fresh viewing:
 *    accrual and the recorded flag reset, so a re-watch of the
 *    same video after another video (or a close) earns a fresh
 *    record — the re-watch restamp rule the host's old markers
 *    implemented with refs.
 *
 * The caller owns the actual writes (recordLocalWatch /
 * recordWatchHistory) and the per-item snapshots they need; this
 * module owns only the timing decision, so the exact live flows
 * can be driven against it in the verify harness.
 */

export interface HistoryGateState {
  /** Item key the current accrual belongs to (null = no item). */
  key: string | null;
  /** Active milliseconds accrued for the current viewing. */
  accumulatedMs: number;
  /** The record has already been reported for this viewing. */
  recorded: boolean;
  /** Wall-clock of the previous tick (delta source). */
  lastTickMs: number | null;
}

export function createHistoryGateState(): HistoryGateState {
  return { key: null, accumulatedMs: 0, recorded: false, lastTickMs: null };
}

/** Active time a viewing must accrue before it earns a record. */
export const HISTORY_GATE_THRESHOLD_MS = 5000;

/**
 * One gate tick. `active` is the caller's per-tick observation
 * (position advanced, or the player reports playing). Returns
 * `record: true` on the single tick where the threshold is
 * crossed for this viewing. Deltas are clamped to [0, 2 s]: a
 * throttled timer (background tab, busy TV) must not mint minutes
 * of "watching" from one late tick.
 */
export function historyGateTick(
  state: HistoryGateState,
  observation: { key: string | null; active: boolean },
  nowMs: number,
): { record: boolean } {
  const { key, active } = observation;
  if (key !== state.key) {
    state.key = key;
    state.accumulatedMs = 0;
    state.recorded = false;
    state.lastTickMs = nowMs;
    return { record: false };
  }
  const delta =
    state.lastTickMs == null
      ? 0
      : Math.min(2000, Math.max(0, nowMs - state.lastTickMs));
  state.lastTickMs = nowMs;
  if (key == null || !active || state.recorded) return { record: false };
  state.accumulatedMs += delta;
  if (state.accumulatedMs >= HISTORY_GATE_THRESHOLD_MS) {
    state.recorded = true;
    return { record: true };
  }
  return { record: false };
}
