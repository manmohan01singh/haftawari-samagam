import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { layout } from '../../theme';
import { useAuth } from './AuthContext';
import { useGreetingStore } from './greetingStore';
import { GreetingPlayer } from './GreetingPlayer';

/**
 * Sign-in greeting overlay (user, 4 Dec 2026, SW v141): on
 * every explicit sign-in the sky-khanda sevadar plays
 * FULL-SCREEN over the app — "pishli profile page othe hi
 * rvega, age eh avega full animated" — the post-sign-in landing
 * stays mounted behind, the surroundings are transparent, and
 * the clip's own audio speaks the Fateh.
 *
 * Behaviour contract:
 *  - Shows only when greetingStore.seq has bumped (explicit
 *    sign-in ONLY — see greetingStore for the four arm points)
 *    AND a user is actually signed in. Each sequence is handled
 *    exactly once, so it plays once per sign-in event.
 *  - Fades in only when the player reports it is really
 *    playing — a slow first fetch never flashes an empty
 *    full-screen layer, and if playback never starts the
 *    safety timeout dismisses silently.
 *  - Tap anywhere skips immediately. The clip ending (it ends
 *    on an empty frame by design) fades the overlay out over
 *    the page behind. Any load/play failure dismisses
 *    silently — the greeting NEVER blocks or delays sign-in
 *    or navigation, which has already happened underneath.
 *  - No Settings toggle (the user asked for it on every
 *    sign-in, no toggle requested).
 *  - Standalone: it does not touch PlaybackHost, the mini
 *    player, presence, ambient or playlists.
 *  - Bottom edge (SW v142, the user's device verdict on
 *    v141): the video region ENDS exactly at the TOP of the
 *    bottom navigation bar — the root's bottom inset is the
 *    bar's own height (layout.bottomNavHeight, labels
 *    included, plus the same floored safe-area inset
 *    BottomNav applies), so the sevadar never runs down over
 *    the nav and the bar stays fully visible below the
 *    video's bottom line. Width stays full-bleed; the player
 *    contains the 720×1280 clip inside the reduced height
 *    with its proportions untouched.
 *  - Bottom edge, corrected (SW v143, the user's verdict on
 *    v142): v142 OVERSHOT — the region ended at the nav line
 *    but the clip is contain-fitted and CENTRED inside it,
 *    so the frame (and the sevadar) floated ~40 px above the
 *    line. Now the players bottom-anchor the frame
 *    (object-position 50% 100%) and the region ends a small
 *    GREETING_NAV_GAP above the nav's top line: the video's
 *    own bottom edge sits just above the bar, a few px of
 *    clearance only, and the sevadar stands right at the
 *    nav line instead of floating.
 */
/** SW v143: the few-px clearance between the video's bottom
 *  edge and the nav bar's top line — the smallest margin that
 *  keeps the bar fully clear (user: "just above, a small gap
 *  only"). */
const GREETING_NAV_GAP = 4;
const FADE_MS = 260;
const SAFETY_TIMEOUT_MS = 16000;

export function SignInGreetingOverlay() {
  const seq = useGreetingStore((s) => s.seq);
  const { user } = useAuth();
  const insets = useSafeAreaInsets();
  // The exact height BottomNav occupies: its content height
  // plus the same floored bottom inset the bar applies to
  // itself (BottomNav.tsx: Math.max(insets.bottom, 12)).
  const navReserve = layout.bottomNavHeight + Math.max(insets.bottom, 12) + GREETING_NAV_GAP;
  const [opacity] = useState(() => new Animated.Value(0));
  // The sequence currently on screen (0 = nothing showing) and
  // the last sequence fully handled. Visibility is DERIVED at
  // render from these + the store sequence — no effect-driven
  // state, so a re-render can never double-play or skip one.
  const [renderSeq, setRenderSeq] = useState(0);
  const [handledSeq, setHandledSeq] = useState(0);
  const dismissingRef = useRef(false);

  // A fresh sign-in sequence (with a signed-in user) goes on
  // screen: adjust state during render, the React-endorsed
  // pattern for deriving from a changing external value.
  if (user && seq > handledSeq && renderSeq !== seq) {
    setRenderSeq(seq);
  }
  const showing = renderSeq > 0;

  const dismiss = useCallback(() => {
    if (dismissingRef.current) return;
    dismissingRef.current = true;
    Animated.timing(opacity, {
      toValue: 0,
      duration: FADE_MS,
      useNativeDriver: true,
    }).start(() => {
      setHandledSeq(renderSeq);
      setRenderSeq(0);
    });
  }, [opacity, renderSeq]);

  const handlePlaying = useCallback(() => {
    Animated.timing(opacity, {
      toValue: 1,
      duration: FADE_MS,
      useNativeDriver: true,
    }).start();
  }, [opacity]);

  // Each new showing starts transparent (fade-in happens on
  // the player's playing signal, not before).
  useEffect(() => {
    if (renderSeq > 0) {
      dismissingRef.current = false;
      opacity.setValue(0);
    }
  }, [renderSeq, opacity]);

  // Safety net: a stuck load must never leave a full-screen
  // layer over the app. The clip is ~10 s; 16 s covers a slow
  // first fetch plus the full play.
  useEffect(() => {
    if (!showing) return undefined;
    const timer = setTimeout(dismiss, SAFETY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [showing, dismiss]);

  if (!showing) return null;

  return (
    <Animated.View
      style={[styles.root, { opacity, bottom: navReserve }]}
      testID="signin-greeting-overlay"
      accessibilityLabel="Sign-in greeting"
    >
      <Pressable
        style={styles.fill}
        onPress={dismiss}
        accessibilityRole="button"
        accessibilityLabel="Skip greeting"
      >
        <View style={styles.fill} pointerEvents="none">
          <GreetingPlayer onEnded={dismiss} onError={dismiss} onPlaying={handlePlaying} />
        </View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    // `bottom` is set inline to the bottom-nav reserve plus
    // the v143 few-px gap — see navReserve in the component.
    zIndex: 9999,
    elevation: 9999,
    backgroundColor: 'transparent',
  },
  fill: { flex: 1, backgroundColor: 'transparent' },
});
