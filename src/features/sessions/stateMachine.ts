import type { SessionStatus } from '../../types/database';

/**
 * Session state machine (pure functions — unit-testable, no I/O).
 *
 *   upcoming ──(start time reached)──▶ now_playing ──(end reached)──▶ completed
 *      │                                  │
 *      └──────────(admin cancels)─────────┴──▶ cancelled
 *
 * Status is SERVER-AUTHORITATIVE: the stored status is changed by the
 * admin / a scheduled job, and clients additionally derive the effective
 * status from the server clock so every device agrees. Clients never
 * invent a transition locally.
 */

const TRANSITIONS: Record<SessionStatus, SessionStatus[]> = {
  upcoming: ['now_playing', 'cancelled'],
  now_playing: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function canTransition(from: SessionStatus, to: SessionStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: SessionStatus, to: SessionStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid session transition: ${from} -> ${to}`);
  }
}

/**
 * Admin live control for a HOSTED session (Phase 6 §C, migration
 * 0015): the three control columns of the session row, camel-cased.
 * Written only by the `session_control` RPC server-side; clients only
 * ever READ them (they arrive on the session row over realtime).
 */
export interface SessionControl {
  /** Non-null ⇔ the broadcast is currently held at the frozen offset. */
  pausedAt: string | null;
  /** Total seconds of all CLOSED pauses. */
  accumulatedPauseSeconds: number;
  /** Cumulative admin seek shift in seconds (+ forward / − back). */
  seekOffsetSeconds: number;
}

/**
 * The control carried by a session row, or null when control has
 * never touched it (all fields absent / null / zero — the state of
 * every row before migration 0015, and of every session an admin has
 * never paused or seeked). Returning null for the untouched case
 * keeps every pre-0015 derivation bit-identical.
 */
export function sessionControlOf(session: {
  paused_at?: string | null;
  accumulated_pause_seconds?: number | null;
  seek_offset_seconds?: number | null;
}): SessionControl | null {
  const pausedAt = session.paused_at ?? null;
  const accumulatedPauseSeconds = session.accumulated_pause_seconds ?? 0;
  const seekOffsetSeconds = session.seek_offset_seconds ?? 0;
  if (pausedAt == null && accumulatedPauseSeconds === 0 && seekOffsetSeconds === 0) {
    return null;
  }
  return { pausedAt, accumulatedPauseSeconds, seekOffsetSeconds };
}

/** Total milliseconds the broadcast has been held: closed pauses + the open one. */
export function totalPauseMs(control: SessionControl, nowMs: number): number {
  const openMs = control.pausedAt
    ? Math.max(0, nowMs - Date.parse(control.pausedAt))
    : 0;
  return control.accumulatedPauseSeconds * 1000 + openMs;
}

/** True while an admin pause is open on this session. */
export function isControlPaused(control: SessionControl | null | undefined): boolean {
  return control != null && control.pausedAt != null;
}

/**
 * Effective status from the server clock. `nowMs` MUST come from a
 * server-synced clock (see sessionService.getServerNow) so all
 * participants derive the same status.
 *
 * SQL MIRROR (keep in sync, same commit): migration 0013's
 * `effective_session_status` mirrors this rule WITHOUT control;
 * migration 0015's pause-aware overload adds exactly the control
 * terms below.
 */
export function deriveStatus(args: {
  storedStatus: SessionStatus;
  scheduledStartAt: string;
  scheduledEndAt: string | null;
  durationSeconds: number | null;
  nowMs: number;
  /**
   * Admin live control — HOSTED sessions only; embed (YouTube-source)
   * callers must never pass it, so their derivation is unchanged.
   */
  control?: SessionControl | null;
}): SessionStatus {
  const { storedStatus, scheduledStartAt, scheduledEndAt, durationSeconds, nowMs } = args;
  if (storedStatus === 'cancelled' || storedStatus === 'completed') return storedStatus;
  const startMs = Date.parse(scheduledStartAt);
  if (nowMs < startMs) return 'upcoming';
  // Effective end: the scheduled window end AND the recording's own end
  // both bound the session. A recording shorter than its scheduled
  // window is FINISHED at its own end (the synced offset clamps there —
  // deriveOffsetSeconds), so the session honestly flips to COMPLETED
  // then instead of claiming NOW PLAYING over a player stuck at the
  // end of the video until the window closes.
  const windowEndMs = scheduledEndAt ? Date.parse(scheduledEndAt) : null;
  const recordingEndMs = durationSeconds != null ? startMs + durationSeconds * 1000 : null;
  // Hard cap (deep-research session-completion model, 27 Nov 2026):
  // when NEITHER a window end nor a recording duration is known
  // (legacy rows, unprobed hosted files), the session must still end
  // — a NOW PLAYING that never finishes is worse than a generous
  // bound. 4h exceeds every real samagam in the catalogue (~3h max);
  // admin flows now always set a duration or a window end, so the
  // cap is only a backstop for legacy data.
  const HARD_CAP_MS = 4 * 60 * 60 * 1000;
  const endMs =
    windowEndMs != null && recordingEndMs != null
      ? Math.min(windowEndMs, recordingEndMs)
      : (windowEndMs ?? recordingEndMs ?? startMs + HARD_CAP_MS);
  // Admin pause control (Phase 6 §C): every pause pushes the
  // effective end later by exactly the time the broadcast was held,
  // so a session paused across its nominal end does NOT flip to
  // COMPLETED underneath the sangat — it completes that much real
  // playback time after resume. While a pause is open, the shift
  // grows at the same rate as nowMs, so the completed branch cannot
  // fire mid-pause either: the status stays 'now_playing' and
  // "paused" rides beside it as a derived flag (isControlPaused),
  // never as a new status value.
  const pauseShiftMs = args.control ? totalPauseMs(args.control, nowMs) : 0;
  if (nowMs >= endMs + pauseShiftMs) return 'completed';
  return 'now_playing';
}

/**
 * The effective end instant (epoch ms) deriveStatus flips at:
 * min(window end, start + duration) — the hard cap when neither is
 * known — plus the hosted control pause shift. Factored out of
 * deriveStatus (catalogue #9, SW v111) so the "just ended" surfaces
 * measure from EXACTLY the instant the status flipped, never from a
 * second, drifting copy of the end rule. Additive only: the status
 * enum and deriveStatus' semantics are unchanged (the verify script
 * still passes untouched).
 */
export function deriveEffectiveEndMs(args: {
  scheduledStartAt: string;
  scheduledEndAt: string | null;
  durationSeconds: number | null;
  nowMs: number;
  control?: SessionControl | null;
}): number {
  const startMs = Date.parse(args.scheduledStartAt);
  const windowEndMs = args.scheduledEndAt ? Date.parse(args.scheduledEndAt) : null;
  const recordingEndMs =
    args.durationSeconds != null ? startMs + args.durationSeconds * 1000 : null;
  // Same hard cap as deriveStatus (see its comment): a legacy row
  // with neither a window end nor a duration still ends.
  const HARD_CAP_MS = 4 * 60 * 60 * 1000;
  const endMs =
    windowEndMs != null && recordingEndMs != null
      ? Math.min(windowEndMs, recordingEndMs)
      : (windowEndMs ?? recordingEndMs ?? startMs + HARD_CAP_MS);
  const pauseShiftMs = args.control ? totalPauseMs(args.control, args.nowMs) : 0;
  return endMs + pauseShiftMs;
}

/** How long after its effective end a completed session still
 *  reads as "just ended" (catalogue #9: the flip to COMPLETED
 *  minutes after a session was live must not be silent). */
export const JUST_ENDED_WINDOW_MS = 30 * 60 * 1000;

/**
 * "Just ended" (catalogue #9, SW v111): the session's EFFECTIVE
 * status is completed and its effective end fell within the last
 * 30 minutes. Derived, never stored — no status enum change, so
 * grouping, presence and the verify script are untouched; surfaces
 * (badge, card, lists) layer the label on top of 'completed'.
 */
export function isJustEnded(args: {
  storedStatus: SessionStatus;
  scheduledStartAt: string;
  scheduledEndAt: string | null;
  durationSeconds: number | null;
  nowMs: number;
  control?: SessionControl | null;
}): boolean {
  if (deriveStatus(args) !== 'completed') return false;
  const endMs = deriveEffectiveEndMs(args);
  const sinceEndMs = args.nowMs - endMs;
  return sinceEndMs >= 0 && sinceEndMs < JUST_ENDED_WINDOW_MS;
}

/** Playback offset (seconds) every participant should be at, right now. */
export function deriveOffsetSeconds(args: {
  scheduledStartAt: string;
  durationSeconds: number | null;
  nowMs: number;
  /**
   * Admin live control — HOSTED sessions only (see deriveStatus).
   * Pauses subtract held time from the wall clock (while a pause is
   * open the result is constant — the frozen frame position), and
   * the admin seek shift moves the group position for everyone.
   */
  control?: SessionControl | null;
}): number {
  const startMs = Date.parse(args.scheduledStartAt);
  const pauseMs = args.control ? totalPauseMs(args.control, args.nowMs) : 0;
  const seekShiftSeconds = args.control?.seekOffsetSeconds ?? 0;
  const raw = Math.floor((args.nowMs - startMs - pauseMs) / 1000) + seekShiftSeconds;
  const atLeastZero = Math.max(0, raw);
  return args.durationSeconds != null
    ? Math.min(atLeastZero, args.durationSeconds)
    : atLeastZero;
}
