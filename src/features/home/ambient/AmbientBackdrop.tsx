/**
 * AmbientBackdrop + AmbientBodyWash (SW v135, retuned SW v139) —
 * the tint layer itself.
 *
 * Layered gradients (react-native-svg, identical on web and
 * native) built from the card thumbnail's own colours after the
 * light-mode pastel mapping, in three zones:
 *
 * - The GLOW zone, behind the thumbnail (AmbientBackdrop): a
 *   primary radial wash from the top centre, the frame's average
 *   tone from the top-left, and a softer primary echo from the
 *   right. Their ellipses are shaped to CLOSE before the
 *   thumbnail/body boundary (~63% of the bleed box), so they
 *   contribute alpha 0 behind the text — the colour is present
 *   around the picture and simply gone at the section's edges,
 *   so neighbouring cards' atmospheres meet without a visible
 *   seam and scrolling never jumps.
 * - The HALO zone, in the page-ground gap around the card
 *   (AmbientBackdrop): two edge radials concentrated in the
 *   bleed strips above and below the card — the only place a
 *   halo can physically show on a full-bleed card, since the
 *   thumbnail itself is opaque. The bottom halo's fade reaches
 *   0 above the card's last text line, so it never stacks onto
 *   the text zone.
 * - The BODY wash, behind the title/channel text
 *   (AmbientBodyWash, rendered inside the card body so its
 *   gradient is anchored at the thumbnail/body boundary by
 *   construction): peaks at 0.42 in the title band and falls to
 *   ≤ 0.16 by the channel/meta band. The caps are the
 *   readability contract — asserted in
 *   scripts/verify-v135-flows.mjs (AMBIENT_TITLE_ZONE_MAX_ALPHA
 *   / AMBIENT_META_ZONE_MAX_ALPHA).
 *
 * SW v139 retune: the v135 strength composited to ΔE 1.0–2.4
 * against the plain surface — machine-detectable, eye-invisible
 * (audit ambient-not-showing-audit-2026-12-04.md). The pastel
 * mapping (ambientMath) and these alphas were strengthened
 * together to land at ΔE ≈ 6–7 behind the title on the audit's
 * real thumbnails, inside the same contrast contract.
 *
 * The layers are purely decorative: pointerEvents="none",
 * painted behind the card content, faded in over ~450ms once
 * extraction lands. They never touch the thumbnail (which paints
 * above them, opaque and unmodified).
 */
import React, { useEffect, useId, useState } from 'react';
import { Animated, StyleSheet } from 'react-native';
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from 'react-native-svg';

import { rgbCss, toPastel, type AmbientTint } from './ambientMath';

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
          <RadialGradient id={`ap${uid}`} cx="50%" cy="16%" rx="95%" ry="46%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.55} />
            <Stop offset="55%" stopColor={primary} stopOpacity={0.22} />
            <Stop offset="88%" stopColor={primary} stopOpacity={0} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`as${uid}`} cx="8%" cy="0%" rx="80%" ry="42%">
            <Stop offset="0%" stopColor={secondary} stopOpacity={0.4} />
            <Stop offset="100%" stopColor={secondary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`ae${uid}`} cx="92%" cy="12%" rx="75%" ry="44%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.28} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`aht${uid}`} cx="50%" cy="0%" rx="95%" ry="12%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.65} />
            <Stop offset="45%" stopColor={primary} stopOpacity={0.15} />
            <Stop offset="75%" stopColor={primary} stopOpacity={0} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`ahb${uid}`} cx="50%" cy="100%" rx="95%" ry="16%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.7} />
            <Stop offset="30%" stopColor={primary} stopOpacity={0.25} />
            <Stop offset="50%" stopColor={primary} stopOpacity={0} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ap${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#as${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ae${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#aht${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ahb${uid})`} />
      </Svg>
    </Animated.View>
  );
}

/**
 * The body wash: a vertical gradient of the primary pastel
 * rendered INSIDE the card body (absolute fill, behind the
 * text), so its stops are body-relative — 0.42 at the title
 * band, ≤ 0.16 from the channel/meta band down.
 */
export function AmbientBodyWash({ tint }: { tint: AmbientTint }) {
  const opacity = useFadeIn();
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, '');
  const primary = rgbCss(toPastel(tint.primary));

  return (
    <Animated.View pointerEvents="none" style={[styles.fill, { opacity }]}>
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          <LinearGradient id={`abw${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0%" stopColor={primary} stopOpacity={0.3} />
            <Stop offset="18%" stopColor={primary} stopOpacity={0.42} />
            <Stop offset="38%" stopColor={primary} stopOpacity={0.3} />
            <Stop offset="50%" stopColor={primary} stopOpacity={0.16} />
            <Stop offset="100%" stopColor={primary} stopOpacity={0.08} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill={`url(#abw${uid})`} />
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill },
});
