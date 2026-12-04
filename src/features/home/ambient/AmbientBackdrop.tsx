/**
 * AmbientBackdrop (SW v135; v140 style redesign) — the tint
 * layer itself.
 *
 * SW v140 replaces the v135/v139 zoned washes with ONE
 * continuous colour FIELD per card, YouTube Ambient-Mode
 * style: the card sits in a soft field of its own thumbnail's
 * pastel that is strong at the crown above the thumbnail,
 * stays strong around the picture and across the title band,
 * fades smoothly down through the body so the channel/meta
 * band sits deep in the fade, re-gathers slightly at the
 * card's bottom edge and tails off through the inter-card gap
 * to the plain theme ground — where the next card's crown
 * takes over. Scrolling, the fields hand over with no hard
 * edge anywhere.
 *
 * The field is a single vertical linear gradient whose stops
 * ARE AMBIENT_FIELD_PROFILE (ambientMath) — the same data the
 * verify harness asserts readability against, so what is
 * measured is what is painted. Three radial layers add colour
 * richness near the top (the frame's average tone from the
 * top-left, the primary from the top centre and the right);
 * their ellipses close above the thumbnail/body boundary
 * (~0.60 of the bleed box in every phone geometry), so behind
 * text the field is the profile alone.
 *
 * Why the redesign: v139's strength was still a whisper on the
 * user's phone (he rejected it twice — "eh shade boht ghat a,
 * eh dekhda nhi"). The palette richened (ambientMath.toPastel)
 * and the alpha moved from a faint body wash into this field
 * architecture; the readability contract is unchanged and is
 * asserted at the profile's real alphas in the actual title /
 * meta bands (scripts/verify-v135-flows.mjs).
 *
 * The layer is purely decorative: pointerEvents="none",
 * painted behind the card content (the thumbnail paints above
 * it, opaque and unmodified), faded in over ~450ms once
 * extraction lands. Gradients are static per card — no
 * per-frame work, no scroll cost beyond the one SVG.
 */
import React, { useEffect, useId, useState } from 'react';
import { Animated, StyleSheet } from 'react-native';
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from 'react-native-svg';

import { AMBIENT_FIELD_PROFILE, rgbCss, toPastel, type AmbientTint } from './ambientMath';

function useFadeIn(): Animated.Value {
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
  return opacity;
}

export function AmbientBackdrop({ tint }: { tint: AmbientTint }) {
  const opacity = useFadeIn();
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, '');
  const primary = rgbCss(toPastel(tint.primary));
  const secondary = rgbCss(toPastel(tint.secondary));

  return (
    <Animated.View pointerEvents="none" style={[styles.fill, { opacity }]}>
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          <LinearGradient id={`af${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
            {AMBIENT_FIELD_PROFILE.map(([fraction, alpha]) => (
              <Stop
                key={fraction}
                offset={`${(fraction * 100).toFixed(1)}%`}
                stopColor={primary}
                stopOpacity={alpha}
              />
            ))}
          </LinearGradient>
          <RadialGradient id={`ap${uid}`} cx="50%" cy="16%" rx="95%" ry="46%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.6} />
            <Stop offset="55%" stopColor={primary} stopOpacity={0.24} />
            <Stop offset="88%" stopColor={primary} stopOpacity={0} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`as${uid}`} cx="8%" cy="0%" rx="80%" ry="42%">
            <Stop offset="0%" stopColor={secondary} stopOpacity={0.45} />
            <Stop offset="100%" stopColor={secondary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`ae${uid}`} cx="92%" cy="12%" rx="75%" ry="44%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.3} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill={`url(#af${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ap${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#as${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ae${uid})`} />
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill },
});
