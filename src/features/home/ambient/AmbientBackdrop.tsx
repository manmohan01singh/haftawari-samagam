/**
 * AmbientBackdrop (SW v135) — the tint layer itself.
 *
 * Layered gradients (react-native-svg, identical on web and
 * native) built from the card thumbnail's own colours after the
 * light-mode pastel mapping, in two zones:
 *
 * - The GLOW zone, behind the thumbnail: a primary radial wash
 *   from the top centre, the frame's average tone from the
 *   top-left, and a softer primary echo from the right. Each
 *   fades to fully transparent well before the card body, which
 *   is what gives the large-radius-blur feel without any filter
 *   — the colour is present around the picture and simply gone
 *   at the section's edges, so neighbouring cards' atmospheres
 *   meet without a visible seam and scrolling never jumps.
 * - The BODY wash, behind the title/channel text: a vertical
 *   gradient of the primary pastel capped at 0.20 alpha. The
 *   user's spec asks for the tint behind the title AND for text
 *   readability to be untouched; the cap is how both hold — the
 *   contrast budget is asserted in
 *   scripts/verify-v135-flows.mjs (AMBIENT_TEXT_ZONE_MAX_ALPHA).
 *
 * The layer is purely decorative: pointerEvents="none", painted
 * behind the card content, faded in over ~450ms once extraction
 * lands. It never touches the thumbnail (which paints above it,
 * opaque and unmodified).
 */
import React, { useEffect, useId, useState } from 'react';
import { Animated, StyleSheet } from 'react-native';
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from 'react-native-svg';

import { rgbCss, toPastel, type AmbientTint } from './ambientMath';

export function AmbientBackdrop({ tint }: { tint: AmbientTint }) {
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const animation = Animated.timing(opacity, {
      toValue: 1,
      duration: 450,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [opacity]);

  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, '');
  const primary = rgbCss(toPastel(tint.primary));
  const secondary = rgbCss(toPastel(tint.secondary));

  return (
    <Animated.View pointerEvents="none" style={[styles.fill, { opacity }]}>
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          <RadialGradient id={`ap${uid}`} cx="50%" cy="20%" rx="95%" ry="60%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.55} />
            <Stop offset="55%" stopColor={primary} stopOpacity={0.22} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`as${uid}`} cx="8%" cy="0%" rx="80%" ry="55%">
            <Stop offset="0%" stopColor={secondary} stopOpacity={0.4} />
            <Stop offset="100%" stopColor={secondary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`ae${uid}`} cx="92%" cy="14%" rx="75%" ry="52%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.28} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
          <LinearGradient id={`ab${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0} />
            <Stop offset="58%" stopColor={primary} stopOpacity={0} />
            <Stop offset="78%" stopColor={primary} stopOpacity={0.13} />
            <Stop offset="92%" stopColor={primary} stopOpacity={0.2} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0.12} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ap${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#as${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ae${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ab${uid})`} />
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill },
});
