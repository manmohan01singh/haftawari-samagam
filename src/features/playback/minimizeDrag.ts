/* eslint-disable react-hooks/refs --
 * This module is the classic stable-instance pattern (same as
 * SwipeableRow): the PanResponder is created once in useMemo and
 * its handlers touch the handlers ref / gesture bookkeeping ONLY
 * inside gesture callbacks, never during render. The
 * react-hooks/refs rule cannot prove that, so it is disabled for
 * this file only. */
import { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, PanResponder } from 'react-native';

/**
 * Drag-down-to-minimize gesture (user order, 29 Nov 2026 — "video
 * te swipe/drag DOWN karan te ohda MINI PLAYER ban jave, bilkul
 * YouTube wang").
 *
 * One shared drag value drives every surface that can start the
 * gesture, so the finger, the in-screen slot and the root
 * PlaybackHost's player all move as one body:
 *
 * - Watch (plain): the visible player lives in PlaybackHost, so the
 *   host owns the responder and applies the transform to its
 *   full-slot player; the Watch screen applies the SAME transform
 *   to its measured slot so the poster / rescue player underneath
 *   travels with it instead of being left behind.
 * - Watch (session variant) and SessionWatch: the player is
 *   in-screen, so the screen owns the responder + transform.
 *
 * Platform physics, honestly faced:
 * - Native: the responder sits on an ANCESTOR of the player and
 *   claims only unambiguous downward drags in the move-CAPTURE
 *   phase. Taps are never claimed, so the player's own controls
 *   (WebView embed included) keep every tap.
 * - Web: events over an iframe never reach the page's responder
 *   system at all, so an ancestor can hear nothing. The web
 *   surfaces therefore render a capture layer over the player —
 *   full width, but only the top zone: the embed's own bottom
 *   control strip (seek bar, play/pause, fullscreen) stays
 *   directly tappable. The layer claims from touch-start; a tap
 *   (no real travel) is handed to the owner's own play/pause
 *   toggle, which is what a tap on that zone does in the embed.
 *   While a drag is active the owner sets the player surface
 *   pointerEvents="none" so the iframe cannot swallow the move.
 *
 * The value is JS-driven (useNativeDriver: false) like the dock's
 * own drag in PlaybackHost: one small view, transforms only, and
 * the same value feeds several consumers.
 */

/** Downward travel (px) that commits the minimize on release. */
export const MINIMIZE_DRAG_THRESHOLD = 120;
/** A shorter drag still commits when it ends in a fast downward flick. */
const MINIMIZE_FLICK_TRAVEL = 40;
const MINIMIZE_FLICK_VELOCITY = 0.5;
/** How far the outro animation carries the player before hand-off. */
const MINIMIZE_OUTRO_TRAVEL = 340;

export const minimizeDragY = new Animated.Value(0);

/** translateY for the dragging player: upward travel clamps to 0. */
export const minimizeDragTranslateY = minimizeDragY.interpolate({
  inputRange: [0, 10000],
  outputRange: [0, 10000],
  extrapolateLeft: 'clamp',
  extrapolateRight: 'extend',
});

/** The player shrinks toward mini size as the drag deepens. */
export const minimizeDragScale = minimizeDragY.interpolate({
  inputRange: [0, 300],
  outputRange: [1, 0.7],
  extrapolate: 'clamp',
});

export interface MinimizeDragHandlers {
  /**
   * The gesture was claimed and is moving. Owners set their player
   * surface pointerEvents="none" here so the embed cannot swallow
   * the rest of the drag.
   */
  onDragStart?: () => void;
  /** The gesture ended (released or terminated), whatever happened. */
  onDragEnd?: () => void;
  /**
   * The drag committed and the outro animation has finished with
   * the shared value already reset to 0 — perform the minimize
   * hand-off (store minimize + leave) now.
   */
  onMinimize: () => void;
  /**
   * Capture-layer (web) only: a tap — touch with no real travel —
   * on the covered zone. Owners toggle play/pause, which is what
   * a tap there does inside the embed.
   */
  onTap?: () => void;
}

function isDownDrag(dx: number, dy: number): boolean {
  return dy > 10 && dy > Math.abs(dx) * 1.5;
}

function springDragBack(): void {
  Animated.spring(minimizeDragY, {
    toValue: 0,
    useNativeDriver: false,
    friction: 8,
    tension: 60,
  }).start();
}

/**
 * Build the PanResponder for one gesture owner. The responder is
 * created once (useMemo) and reads the CURRENT handlers from a
 * ref at event time — the same callbacks-ref pattern the players
 * in this repo use — so owners pass plain inline handlers and
 * never rebuild the responder, and this repo's hooks lint stays
 * happy (no ref-reading function is passed into a plain function
 * during render).
 *
 * `claimOnStart` is the web capture layer: it must take the touch
 * at start (there is no ancestor to hear a move over an iframe),
 * and taps are then recognised at release. Native owners leave it
 * off and claim in the move-capture phase only, so taps fall
 * through to the player untouched.
 */
export function useMinimizeDragResponder(
  handlers: MinimizeDragHandlers,
  options?: { claimOnStart?: boolean },
) {
  const claimOnStart = options?.claimOnStart ?? false;
  // Latest handlers, kept in a ref (updated in an effect, the
  // pattern this repo's hooks lint accepts) so the responder
  // itself is created exactly once and never goes stale.
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });
  // Per-gesture bookkeeping (grant timestamp, whether the release
  // already committed to the minimize outro). The timestamps come
  // from the gesture events themselves, never a wall clock read.
  const gestureRef = useRef({ grantStamp: 0, committed: false });
  return useMemo(() => {
    const gesture = gestureRef.current;
    return PanResponder.create({
      onStartShouldSetPanResponder: claimOnStart ? () => true : undefined,
      onMoveShouldSetPanResponder: claimOnStart ? () => true : undefined,
      onMoveShouldSetPanResponderCapture: claimOnStart
        ? undefined
        : (_e, g) => isDownDrag(g.dx, g.dy),
      onPanResponderGrant: (e) => {
        gesture.grantStamp = e.nativeEvent.timestamp;
        gesture.committed = false;
        handlersRef.current.onDragStart?.();
      },
      onPanResponderMove: Animated.event([null, { dy: minimizeDragY }], {
        useNativeDriver: false,
      }),
      onPanResponderRelease: (e, g) => {
        const handlers = handlersRef.current;
        handlers.onDragEnd?.();
        // A tap on the web capture layer: no real travel, quickly
        // released — hand it to the owner's play/pause toggle.
        if (
          handlers.onTap &&
          Math.abs(g.dy) + Math.abs(g.dx) < 10 &&
          e.nativeEvent.timestamp - gesture.grantStamp < 400
        ) {
          minimizeDragY.setValue(0);
          handlers.onTap();
          return;
        }
        if (
          g.dy > MINIMIZE_DRAG_THRESHOLD ||
          (g.dy > MINIMIZE_FLICK_TRAVEL && g.vy > MINIMIZE_FLICK_VELOCITY)
        ) {
          gesture.committed = true;
          Animated.timing(minimizeDragY, {
            toValue: MINIMIZE_OUTRO_TRAVEL,
            duration: 170,
            easing: Easing.out(Easing.quad),
            useNativeDriver: false,
          }).start(() => {
            // Reset BEFORE the hand-off: the dock has its own
            // geometry and never reads this value, so the mode flip
            // shows no leftover transform.
            minimizeDragY.setValue(0);
            handlersRef.current.onMinimize();
          });
          return;
        }
        springDragBack();
      },
      onPanResponderTerminate: () => {
        handlersRef.current.onDragEnd?.();
        if (!gesture.committed) springDragBack();
      },
      // Once claimed, the drag is ours — a scroll view or the sheet
      // must not steal it mid-flight.
      onPanResponderTerminationRequest: () => false,
    });
  }, [claimOnStart]);
}
