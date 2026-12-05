/**
 * AmbientBackdrop — NATIVE (SW v142; falloff + lightness
 * rebuilt SW v144) — the glow layer itself.
 *
 * The user's chosen direction after rejecting v139 (invisible)
 * and v140 (a flat colour field — "sohna nhi a"): a TRUE
 * BLURRED GLOW whose source is the card's own thumbnail image.
 * This component fills the card's glow box (FeedCard grows it
 * past the THUMBNAIL on every side — AMBIENT_GLOW_HALO_PX)
 * and paints:
 *
 *  1. THE GLOW IMAGE — the thumbnail again, filling the
 *     halo box exactly (SW v148: the thumbnail's box grown by
 *     AMBIENT_GLOW_HALO_PX on EVERY side, above and below
 *     alike), blurred at AMBIENT_GLOW_BLUR_PX (expo-image
 *     blurRadius — a load-time, cached transform, not a
 *     per-frame filter). The aura around the thumbnail is the
 *     image's blurred interior: saturated, true-coloured
 *     (blue glows blue, gold glows gold). It renders at
 *     AMBIENT_GLOW_NATIVE_OPACITY over the page ground — the
 *     lightness bound, so the halo reads light and airy,
 *     never the dark shadow the user rejected in v142. The
 *     displayed thumbnail is a different element entirely
 *     and stays pixel-identical — this copy is decoration
 *     behind it.
 *  2. THE SEPARABLE EDGE FADES — two ground-colour gradient
 *     overlays, one horizontal and one vertical, sampled from
 *     AMBIENT_GLOW_EDGE_STOPS. Each paints ground at alpha 1
 *     at its pair of box edges, falling along a smoothstep to
 *     0 at its run's end; painted in sequence they multiply,
 *     so the glow's visibility is the product of the two
 *     axes' factors — the same profile the web backdrop bakes
 *     into its asset's pixels. SW v148: every run is the
 *     halo's own width, so the falloff is the same distance
 *     from the thumbnail in all four directions — strongest
 *     hugging the thumbnail, dissolved at the halo's edge,
 *     with no slope break and no boundary for any scroll
 *     position to expose. (The v142–v144 card-size frame was
 *     rejected by the user on 5 Dec 2026: its visible strips
 *     read as a straight bar and the glow never truly
 *     surrounded the thumbnail.)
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
  AMBIENT_GLOW_BLUR_PX,
  AMBIENT_GLOW_EDGE_STOPS,
  AMBIENT_GLOW_HALO_PX,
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
  /** How far the glow box extends past the thumbnail's
   *  sides (0 on full-bleed phone cards, AMBIENT_GLOW_HALO_PX
   *  on grids) — the horizontal fade runs derive from it. */
  sideBleed: number;
  /** The card thumbnail's measured height (px). */
  thumbHeight: number;
  /** The glow box's full size (the thumbnail's box + the
   *  halo on every side), measured by FeedCard — SW v148:
   *  the glow image fills exactly this box and the vertical
   *  fade runs are the halo's height within it. */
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
  boxWidth,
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
  // SW v148 halo runs: the side bleed horizontally, the halo
  // vertically — the same distance from the thumbnail on
  // every side, exactly like the web bake.
  const runXPct = boxWidth > 0 ? Math.min(45, (sideBleed / boxWidth) * 100) : 0;
  const runYPct =
    boxHeight > 0 ? Math.min(45, (AMBIENT_GLOW_HALO_PX / boxHeight) * 100) : 20;
  const xStops = axisStops(runXPct, runXPct);
  const yStops = axisStops(runYPct, runYPct);
  // The fallback blob centres on the thumbnail (SW v148).
  const blobCentrePct =
    boxHeight > 0 ? ((AMBIENT_GLOW_HALO_PX + thumbHeight / 2) / boxHeight) * 100 : 50;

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
            <RadialGradient id={`ab${uid}`} cx="50%" cy={`${blobCentrePct}%`} rx="95%" ry="62%">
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
            // SW v148: the glow image fills the halo box
            // exactly — the thumbnail's box + the halo on
            // every side — and the gradient overlays shape
            // its falloff from the thumbnail outward.
            position: 'absolute',
            left: 0,
            right: 0,
            top: 0,
            height: boxHeight > 0 ? boxHeight : thumbHeight + AMBIENT_GLOW_HALO_PX * 2,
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
