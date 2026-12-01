/**
 * Embed error policy + facade deadline (Phase 2 prep, F-15/F-16 —
 * Phase 2 playback-architecture research, 1 Dec 2026, §3.3/§8).
 *
 * Why this exists: a session embed can fail SILENTLY. The IFrame
 * API documents no "ready by T" guarantee and no error for a
 * blocked iframe_api script load — if the script never loads,
 * onYouTubeIframeAPIReady never fires and NO event of any kind
 * arrives. Wiring onError alone therefore cannot fix the infinite
 * spinner: the component also needs a deadline, and a per-code
 * policy for the errors that DO arrive:
 *
 *   101 / 150  Owner does not allow embedded playback (150 is
 *              "a 101 error in disguise"). Owner-only fix —
 *              terminal for that video: show a card with a
 *              Watch-on-YouTube link-out, NEVER retry.
 *   100        Video not found (removed / made private). Show an
 *              unavailable card and flag the video for catalogue
 *              prune on the next sync. Never retry.
 *   153        Request carried no Referer / API-client identity.
 *              An app-side config fault: log it, fix the
 *              Referer/origin, retry ONCE.
 *   2 / 5      Invalid parameter / HTML5 player error. Bounded:
 *              retry ONCE, then the fallback card.
 *   unknown    Anything else (including a non-numeric code):
 *              retry ONCE, then the fallback card — an unknown
 *              code is never a reason to loop.
 *
 * This module is the POLICY only: pure TypeScript, no imports,
 * no timers, no React/RN. The embed component owns the actual
 * deadline timer (armed at mount with FACADE_DEADLINE_MS) and
 * drives the state machine below with the events it observes;
 * verify-embed-errors.mjs exercises the mapping and the machine
 * directly, like liveLineStability.ts / verify-live-line.mjs.
 */

/**
 * How long the facade waits for the FIRST signal (onReady or
 * onError) before declaring the load dead. Tune 8–10 s per
 * report §8; 9 s is the midpoint. The no-event case is the
 * actual F-15 root cause, so this deadline — not onError — is
 * the primary spinner killer.
 */
export const FACADE_DEADLINE_MS = 9000;

/** Bounded retries for every retryable failure: exactly one. */
export const MAX_EMBED_RETRIES = 1;

/** What the UI should do with an IFrame onError code. */
export type EmbedErrorAction =
  | 'terminal-not-embeddable'
  | 'unavailable'
  | 'config-retry-once'
  | 'retry-once';

/** Map an IFrame onError code to its policy action. */
export function embedErrorAction(code: number): EmbedErrorAction {
  switch (code) {
    case 101:
    case 150:
      return 'terminal-not-embeddable';
    case 100:
      return 'unavailable';
    case 153:
      return 'config-retry-once';
    case 2:
    case 5:
      return 'retry-once';
    default:
      // Unknown / non-finite codes get the bounded default, never
      // a special case: one retry, then the fallback card.
      return 'retry-once';
  }
}

/** True when the action permits the single bounded retry. */
export function embedErrorAllowsRetry(action: EmbedErrorAction): boolean {
  return action === 'retry-once' || action === 'config-retry-once';
}

/** True when the surface should offer the Watch-on-YouTube link-out. */
export function embedErrorLinksOut(action: EmbedErrorAction): boolean {
  return action === 'terminal-not-embeddable';
}

/** True when the video should be flagged for catalogue prune. */
export function embedErrorFlagsPrune(action: EmbedErrorAction): boolean {
  return action === 'unavailable';
}

// ── Facade deadline state machine ────────────────────────────────────
//
// awaiting-ready ──ready──▶ ready            (absorbing for deadline)
// awaiting-ready ──error──▶ errored(code)
// awaiting-ready ──deadline──▶ deadline-expired   ← the F-15 path:
// retrying ──ready──▶ ready                       no event at all
// retrying ──error──▶ errored(code)
// retrying ──deadline──▶ deadline-expired
// errored / deadline-expired ──begin-retry──▶ retrying
//   (only when the failure's action allows a retry AND the retry
//    budget is unspent; otherwise ──▶ failed)
// ready / failed are terminal for every other event; a deadline
// that fires late (after ready/error) is ignored, never fatal.

export type EmbedFacadeState =
  | { kind: 'awaiting-ready' }
  | { kind: 'ready' }
  | { kind: 'errored'; code: number }
  | { kind: 'deadline-expired' }
  | { kind: 'retrying' }
  | { kind: 'failed'; reason: 'terminal-not-embeddable' | 'unavailable' | 'retries-exhausted' | 'deadline-retries-exhausted' };

export type EmbedFacadeEvent =
  | { type: 'ready' }
  | { type: 'error'; code: number }
  | { type: 'deadline' }
  | { type: 'begin-retry'; retriesUsed: number };

/** The state every freshly mounted embed facade starts in. */
export function initialEmbedFacadeState(): EmbedFacadeState {
  return { kind: 'awaiting-ready' };
}

/**
 * Whether begin-retry may leave this state: only from a failure
 * state, only when its action allows a retry (a deadline expiry
 * carries no code and is always retryable once — a blocked
 * script load may succeed on a fresh player), and only while
 * the retry budget lasts.
 */
export function embedFacadeCanRetry(state: EmbedFacadeState, retriesUsed: number): boolean {
  if (!Number.isFinite(retriesUsed) || retriesUsed >= MAX_EMBED_RETRIES) return false;
  if (state.kind === 'deadline-expired') return true;
  if (state.kind === 'errored') return embedErrorAllowsRetry(embedErrorAction(state.code));
  return false;
}

/** The failed state a non-retryable / budget-spent failure lands in. */
function failedStateFor(state: EmbedFacadeState): EmbedFacadeState {
  if (state.kind === 'deadline-expired') {
    return { kind: 'failed', reason: 'deadline-retries-exhausted' };
  }
  if (state.kind === 'errored') {
    const action = embedErrorAction(state.code);
    if (action === 'terminal-not-embeddable') return { kind: 'failed', reason: 'terminal-not-embeddable' };
    if (action === 'unavailable') return { kind: 'failed', reason: 'unavailable' };
  }
  return { kind: 'failed', reason: 'retries-exhausted' };
}

/** Pure transition: (state, event) → next state. Never mutates. */
export function embedFacadeTransition(
  state: EmbedFacadeState,
  event: EmbedFacadeEvent,
): EmbedFacadeState {
  switch (event.type) {
    case 'ready':
      // A ready signal settles the facade from any loading state;
      // once failed, a stray late ready does not resurrect it —
      // the component has already torn the player down.
      if (state.kind === 'awaiting-ready' || state.kind === 'retrying') {
        return { kind: 'ready' };
      }
      return state;
    case 'error':
      if (
        state.kind === 'awaiting-ready' ||
        state.kind === 'retrying' ||
        state.kind === 'ready'
      ) {
        return { kind: 'errored', code: event.code };
      }
      return state;
    case 'deadline':
      // The timer fired. Only a still-silent facade expires —
      // a late timer after ready/error changes nothing.
      if (state.kind === 'awaiting-ready' || state.kind === 'retrying') {
        return { kind: 'deadline-expired' };
      }
      return state;
    case 'begin-retry':
      if (state.kind === 'errored' || state.kind === 'deadline-expired') {
        return embedFacadeCanRetry(state, event.retriesUsed)
          ? { kind: 'retrying' }
          : failedStateFor(state);
      }
      return state;
    default:
      return state;
  }
}

/** Convenience wrappers so a component need not build event objects. */
export function embedFacadeOnReady(state: EmbedFacadeState): EmbedFacadeState {
  return embedFacadeTransition(state, { type: 'ready' });
}

export function embedFacadeOnError(state: EmbedFacadeState, code: number): EmbedFacadeState {
  return embedFacadeTransition(state, { type: 'error', code });
}

export function embedFacadeOnDeadline(state: EmbedFacadeState): EmbedFacadeState {
  return embedFacadeTransition(state, { type: 'deadline' });
}

export function embedFacadeBeginRetry(
  state: EmbedFacadeState,
  retriesUsed: number,
): EmbedFacadeState {
  return embedFacadeTransition(state, { type: 'begin-retry', retriesUsed });
}
