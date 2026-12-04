/**
 * AmbientBackdrop — NATIVE (SW v142; falloff + lightness
 * rebuilt SW v144) — the glow layer itself.
 *
 * The user's chosen direction after rejecting v139 (invisible)
 * and v140 (a flat colour field — "sohna nhi a"): a TRUE
 * BLURRED GLOW whose source is the card's own thumbnail image.
 * This component fills the card's glow box (FeedCard bleeds it
 * past the card on every side — AMBIENT_GLOW_BLEED) and paints:
 *
 *  1. THE GLOW IMAGE — the thumbnail again, in a frame grown
 *     AMBIENT_GLOW_EXPAND past the thumbnail at the top and
 *     sides and reaching all the way DOWN to the glow box's
 *     bottom edge, blurred at AMBIENT_GLOW_BLUR_PX (expo-image
 *     blurRadius — a load-time, cached transform, not a
 *     per-frame filter). The blur's own edge falloff lands far
 *     outside the box, so the aura around the card is the
 *     image's blurred interior: saturated, true-coloured
 *     (blue glows blue, gold glows gold). It renders at
 *     AMBIENT_GLOW_NATIVE_OPACITY over the page ground — the
 *     SW v144 lightness bound, so the halo reads light and
 *     airy, never the dark shadow the user rejected in v142.
 *     The displayed thumbnail is a different element entirely
 *     and stays pixel-identical — this copy is decoration
 *     behind it.
 *  2. THE SEPARABLE EDGE FADES (SW v144) — two ground-colour
 *     gradient overlays, one horizontal and one vertical,
 *     sampled from AMBIENT_GLOW_EDGE_STOPS. Each paints ground
 *     at alpha 1 at its pair of box edges, falling along a
 *     smoothstep to 0 at its run's end; painted in sequence
 *     they multiply, so the glow's visibility is the product
 *     of the two axes' factors — the same profile the web
 *     backdrop bakes into its asset's alpha. The v142 shaping
 *     (four linear strips, the bottom one stopping at 0.55
 *     ground on the theory that the next card's crown would
 *     cover the hand-over) left a strict strip line wherever
 *     the neighbour did not cover; a fade that reaches FULL
 *     ground at its own box's edges, with no slope break, has
 *     no boundary for any scroll position to expose.
 *
 * FALLBACK: if the image cannot load/blur, the extracted
 * pastel (AmbientTint) paints a soft radial blob on the same
 * geometry; if there is no tint either, nothing paints. Never
 * a hard-edged rectangle (that was v140's failure).
 *
 * The layer is purely decorative: pointerEvents="none",
 * clipped to the glow box, faded in over ~450ms once its
 * source is ready. The image is the small mqdefault variant
 * (extractionUrlFor — the same URL extraction already fetches,
 * so the disk cache is shared), one static layer per card.
 */
import React, { useEffect, useId, useState } from 'react';
import { Animated, StyleSheet } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from 'react-native-svg';

import {
  AMBIENT_GLOW_BLEED,
  AMBIENT_GLOW_BLUR_PX,
  AMBIENT_GLOW_EDGE_RUN_BOTTOM_FRACTION,
  AMBIENT_GLOW_EDGE_RUN_TOP_PX,
  AMBIENT_GLOW_EDGE_RUN_X_FRACTION,
  AMBIENT_GLOW_EDGE_STOPS,
  AMBIENT_GLOW_EXPAND,
  AMBIENT_GLOW_NATIVE_OPACITY,
  extractionUrlFor,
  rgbCss,
  toPastel,
  type AmbientTint,
} from './ambientMath';

export interface AmbientBackdropProps {
  /** The extracted pastel — the FALLBACK glow colour, and
   *  null until extraction lands (the glow image does not
   *  wait for it). */
  tint: AmbientTint | null;
  thumbnailUrl: string;
  /** The theme's flat page ground — the fade overlays' colour. */
  groundColor: string;
  /** How far the glow box extends past the card's sides
   *  (0 on full-bleed phone cards, AMBIENT_GLOW_BLEED.side on
   *  grids) — the glow image's frame is anchored to the
   *  thumbnail, whose inset inside the box is this value. */
  sideBleed: number;
  /** The card thumbnail's measured height (px). */
  thumbHeight: number;
  /** The glow box's full size (card + bleeds), measured by
   *  FeedCard — the vertical fade runs derive from it. */
  boxWidth: number;
  boxHeight: number;
}

/** Gradient stops for one axis of the separable fade, as
 *  offset % / ground alpha pairs across the whole box: full
 *  ground at both edges, sampled smoothstep falls across the
 *  two runs, clear through the interior. */
function axisStops(runStartPct: number, runEndPct: number): { offset: number; ground: number }[] {
  const stops: { offset: number; ground: number }[] = [];
  // The near run: the table's last stop already lands at
  // exactly runStartPct with ground 0 (the run's interior
  // end), and the far loop below lands its ground-0 stop at
  // exactly 100 − runEndPct — no filler stops are needed, and
  // adding them would only duplicate React keys.
  for (const s of AMBIENT_GLOW_EDGE_STOPS) {
    stops.push({ offset: s.offset * runStartPct, ground: s.ground });
  }
  // The far run, mirrored: run-fraction 0 sits AT the far
  // edge (offset 100, full ground), fraction 1 at the run's
  // interior end (offset 100 − runEndPct, clear).
  for (const s of AMBIENT_GLOW_EDGE_STOPS) {
    stops.push({ offset: 100 - s.offset * runEndPct, ground: s.ground });
  }
  return stops.sort((a, b) => a.offset - b.offset);
}

export function AmbientBackdrop({
  tint,
  thumbnailUrl,
  groundColor,
  sideBleed,
  thumbHeight,
  boxWidth: _boxWidth,
  boxHeight,
}: AmbientBackdropProps) {
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, '');

  // Image outcome, keyed by URL (a recycled cell must never
  // inherit another card's load state).
  const [imgState, setImgState] = useState<{ url: string; ready: boolean; failed: boolean }>({
    url: thumbnailUrl,
    ready: false,
    failed: false,
  });
  const imgReady = imgState.url === thumbnailUrl && imgState.ready;
  const imgFailed = imgState.url === thumbnailUrl && imgState.failed;
  const showGlow = (imgReady && !imgFailed) || (imgFailed && !!tint);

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

  if (thumbHeight <= 0) return null;

  const pastel = tint ? rgbCss(toPastel(tint.primary)) : null;
  const runXPct = AMBIENT_GLOW_EDGE_RUN_X_FRACTION * 100;
  const topRunPct =
    boxHeight > 0 ? Math.min(45, (AMBIENT_GLOW_EDGE_RUN_TOP_PX / boxHeight) * 100) : 20;
  const bottomRunPct = AMBIENT_GLOW_EDGE_RUN_BOTTOM_FRACTION * 100;
  const xStops = axisStops(runXPct, runXPct);
  const yStops = axisStops(topRunPct, bottomRunPct);

  return (
    <Animated.View pointerEvents="none" style={[styles.fill, { opacity }]}>
      {imgFailed && pastel ? (
        <Svg
          width="100%"
          height="100%"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={styles.layer}
        >
          <Defs>
            <RadialGradient id={`ab${uid}`} cx="50%" cy="24%" rx="95%" ry="62%">
              <Stop offset="0%" stopColor={pastel} stopOpacity={0.55} />
              <Stop offset="55%" stopColor={pastel} stopOpacity={0.2} />
              <Stop offset="100%" stopColor={pastel} stopOpacity={0} />
            </RadialGradient>
          </Defs>
          <Rect x="0" y="0" width="100" height="100" fill={`url(#ab${uid})`} />
        </Svg>
      ) : (
        <ExpoImage
          recyclingKey={thumbnailUrl}
          source={{ uri: extractionUrlFor(thumbnailUrl) }}
          style={{
            position: 'absolute',
            left: sideBleed - AMBIENT_GLOW_EXPAND,
            right: sideBleed - AMBIENT_GLOW_EXPAND,
            top: AMBIENT_GLOW_BLEED.top - AMBIENT_GLOW_EXPAND,
            height:
              boxHeight > 0
                ? boxHeight - AMBIENT_GLOW_BLEED.top + AMBIENT_GLOW_EXPAND
                : thumbHeight + AMBIENT_GLOW_EXPAND * 2,
            opacity: AMBIENT_GLOW_NATIVE_OPACITY,
          }}
          contentFit="cover"
          cachePolicy="memory-disk"
          blurRadius={AMBIENT_GLOW_BLUR_PX}
          onLoad={() => setImgState({ url: thumbnailUrl, ready: true, failed: false })}
          onError={() => setImgState({ url: thumbnailUrl, ready: false, failed: true })}
          pointerEvents="none"
        />
      )}
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        style={styles.layer}
      >
        <Defs>
          <LinearGradient id={`ax${uid}`} x1="0" y1="0" x2="1" y2="0">
            {xStops.map((s) => (
              <Stop
                key={`x${s.offset}`}
                offset={`${s.offset}%`}
                stopColor={groundColor}
                stopOpacity={s.ground}
              />
            ))}
          </LinearGradient>
          <LinearGradient id={`ay${uid}`} x1="0" y1="0" x2="0" y2="1">
            {yStops.map((s) => (
              <Stop
                key={`y${s.offset}`}
                offset={`${s.offset}%`}
                stopColor={groundColor}
                stopOpacity={s.ground}
              />
            ))}
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ax${uid})`} />
        <Rect x="0" y="0" width="100" height="100" fill={`url(#ay${uid})`} />
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill, overflow: 'hidden' },
  layer: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
});
