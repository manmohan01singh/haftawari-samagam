/**
 * AmbientBackdrop — NATIVE (SW v142) — the glow layer itself.
 *
 * The user's chosen direction after rejecting v139 (invisible)
 * and v140 (a flat colour field — "sohna nhi a"): a TRUE
 * BLURRED GLOW whose source is the card's own thumbnail image.
 * This component fills the card's glow box (FeedCard bleeds it
 * past the card on every side — AMBIENT_GLOW_BLEED) and paints:
 *
 *  1. THE GLOW IMAGE — the thumbnail again, in a frame grown
 *     AMBIENT_GLOW_EXPAND past the thumbnail on every side,
 *     blurred at AMBIENT_GLOW_BLUR_PX (expo-image blurRadius).
 *     The blur's own edge falloff lands far outside the box,
 *     so the aura around the card is the image's blurred
 *     interior: saturated, true-coloured (blue glows blue,
 *     gold glows gold), with no edge of its own. The displayed
 *     thumbnail is a different element entirely and stays
 *     pixel-identical — this copy is decoration behind it.
 *  2. THE GROUND FADES — four page-ground gradient overlays
 *     (AMBIENT_GLOW_FADES) that bring the glow to full ground
 *     exactly at the box's top/side edges and settle it across
 *     the bottom tail, where the next card's crown takes over.
 *     The ground is a flat colour, so an overlay is
 *     indistinguishable from a mask — no rectangle, no cutoff.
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
  AMBIENT_GLOW_EXPAND,
  AMBIENT_GLOW_FADES,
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
}

export function AmbientBackdrop({
  tint,
  thumbnailUrl,
  groundColor,
  sideBleed,
  thumbHeight,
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

  const fades = AMBIENT_GLOW_FADES;
  const pastel = tint ? rgbCss(toPastel(tint.primary)) : null;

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
            height: thumbHeight + AMBIENT_GLOW_EXPAND * 2,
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
          <LinearGradient id={`at${uid}`} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={groundColor} stopOpacity={fades.top.from} />
            <Stop offset="1" stopColor={groundColor} stopOpacity={fades.top.to} />
          </LinearGradient>
          <LinearGradient id={`abm${uid}`} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={groundColor} stopOpacity={fades.bottom.from} />
            <Stop offset="1" stopColor={groundColor} stopOpacity={fades.bottom.to} />
          </LinearGradient>
          <LinearGradient id={`al${uid}`} x1="0" y1="0" x2="1" y2="0">
            <Stop offset="0" stopColor={groundColor} stopOpacity={fades.side.from} />
            <Stop offset="1" stopColor={groundColor} stopOpacity={fades.side.to} />
          </LinearGradient>
          <LinearGradient id={`ar${uid}`} x1="0" y1="0" x2="1" y2="0">
            <Stop offset="0" stopColor={groundColor} stopOpacity={fades.side.to} />
            <Stop offset="1" stopColor={groundColor} stopOpacity={fades.side.from} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height={fades.top.end * 100} fill={`url(#at${uid})`} />
        <Rect
          x="0"
          y={fades.bottom.start * 100}
          width="100"
          height={(1 - fades.bottom.start) * 100}
          fill={`url(#abm${uid})`}
        />
        {sideBleed > 0 ? (
          <>
            <Rect x="0" y="0" width={fades.side.end * 100} height="100" fill={`url(#al${uid})`} />
            <Rect
              x={(1 - fades.side.end) * 100}
              y="0"
              width={fades.side.end * 100}
              height="100"
              fill={`url(#ar${uid})`}
            />
          </>
        ) : null}
      </Svg>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill, overflow: 'hidden' },
  layer: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
});
