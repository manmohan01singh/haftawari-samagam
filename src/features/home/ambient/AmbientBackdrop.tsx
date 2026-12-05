/**
 * AmbientBackdrop — NATIVE (SW v152) — the glow layer itself.
 *
 * SW v152 "feed cinematics" (user-approved Variant A): the
 * glow's source is the thumbnail's colour FIELD, and on
 * native it paints as the field's AVERAGE colour shaped by
 * the shared falloff — a static colour layer plus two
 * ground-colour gradient overlays (horizontal + vertical)
 * whose stops come from ambientMath's fieldBoxStops. The
 * overlays paint ground at alpha 1 at the frame's edges,
 * falling along the smoothstep runs to their thumbnail-edge
 * values (0 on the horizontal axis, 1 − PEAK on the
 * vertical), so painted in sequence they multiply to
 * exactly AMBIENT_FIELD_PEAK · visX · visY — peak 0.50 at
 * the thumbnail's edge, exactly the ground at every outer
 * edge, the same composite the web bake produces from the
 * full 60-cell field.
 *
 * What is GONE, and why:
 * - The blurred thumbnail IMAGE (v142–v148): its surviving
 *   shapes read as dirt, and at 0.65 opacity over the
 *   previous card it was the v148 paint-over defect. A
 *   colour field has no shapes and nothing to smear.
 * - Any live transform: no blurRadius, no filter — the
 *   layer is two static gradients over a flat colour,
 *   painted once. The scroll-stability discipline is
 *   structural now, not a budget.
 *
 * GEOMETRY: the glow box is the thumbnail's box grown by
 * the bleeds only — 26 px above, 14 px below (hard zero),
 * the side bleed into grid gutters (0 on full-bleed cards,
 * where no horizontal overlay paints at all). The body's
 * fully opaque surface + the confined box make it
 * geometrically impossible for this layer to reach a glyph
 * — including the PREVIOUS card's meta row, which the
 * v148 halo (72 px, image at 0.65) painted over.
 *
 * FALLBACK: no field yet → the tint's field-mapped colour
 * (fieldColourFor of the extracted primary) paints the same
 * shape; neither → nothing paints. Never a hard-edged
 * rectangle.
 *
 * The layer is purely decorative: pointerEvents="none",
 * clipped to the glow box, faded in over ~450ms once its
 * colour is ready (a native-driver opacity on a static
 * layer — the web fade ban was about CSS transitions
 * re-rastering under backdrop-filter, a web-only cost).
 */
import React, { useEffect, useId, useState } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import {
  AMBIENT_BLEED_BOTTOM_PX,
  AMBIENT_BLEED_TOP_PX,
  fieldBoxStops,
  fieldColourFor,
  rgbCss,
  type AmbientField,
  type AmbientTint,
} from './ambientMath';

export interface AmbientBackdropProps {
  /** The extracted tint — the FALLBACK colour source, and
   *  null until extraction lands. */
  tint: AmbientTint | null;
  /** The colour field (SW v152) — its average is the glow's
   *  colour on native. */
  field: AmbientField | null;
  thumbnailUrl: string;
  /** The theme's flat page ground — the fade overlays' colour. */
  groundColor: string;
  /** Side bleed into grid gutters (0 on full-bleed cards —
   *  no horizontal fade paints). */
  sideBleed: number;
  /** The card thumbnail's measured height (px). */
  thumbHeight: number;
  /** The glow box's full size (the thumbnail's box + the
   *  bleeds), measured by FeedCard. */
  boxWidth: number;
  boxHeight: number;
}

export function AmbientBackdrop({
  tint,
  field,
  groundColor,
  sideBleed,
  thumbHeight,
  boxWidth,
  boxHeight,
}: AmbientBackdropProps) {
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, '');

  const colour = field ? field.average : tint ? fieldColourFor(tint.primary) : null;
  const showGlow = !!colour;

  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!showGlow) return undefined;
    const animation = Animated.timing(opacity, {
      toValue: 1,
      duration: 450,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [opacity, showGlow]);

  if (thumbHeight <= 0 || boxWidth <= 0 || boxHeight <= 0 || !colour) return null;

  // SW v152 box stops: the horizontal axis is the plain
  // visibility (no peak factor), the vertical carries the
  // peak — the pair multiplies to PEAK · visX · visY.
  const xStops = fieldBoxStops(sideBleed, sideBleed, boxWidth, false);
  const yStops = fieldBoxStops(AMBIENT_BLEED_TOP_PX, AMBIENT_BLEED_BOTTOM_PX, boxHeight, true);

  return (
    <Animated.View pointerEvents="none" style={[styles.fill, { opacity }]}>
      <View style={[styles.layer, { backgroundColor: rgbCss(colour) }]} />
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        style={styles.layer}
      >
        <Defs>
          <LinearGradient id={`ax${uid}`} x1="0" y1="0" x2="1" y2="0">
            {xStops.map((s, i) => (
              <Stop
                key={`x${i}`}
                offset={`${s.offset * 100}%`}
                stopColor={groundColor}
                stopOpacity={s.ground}
              />
            ))}
          </LinearGradient>
          <LinearGradient id={`ay${uid}`} x1="0" y1="0" x2="0" y2="1">
            {yStops.map((s, i) => (
              <Stop
                key={`y${i}`}
                offset={`${s.offset * 100}%`}
                stopColor={groundColor}
                stopOpacity={s.ground}
              />
            ))}
          </LinearGradient>
        </Defs>
        {sideBleed > 0 ? <Rect x="0" y="0" width="100" height="100" fill={`url(#ax${uid})`} /> : null}
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ay${uid})`} />
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill, overflow: 'hidden' },
  layer: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
});
