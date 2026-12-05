/**
 * AmbientBackdrop — WEB (SW v142; rebuilt SW v144) — the glow
 * layer itself.
 *
 * SW v144 REBUILD, on the user's v142 verdict (the glow read
 * as a DARK SHADOW with a strict strip line at its edge) and
 * the v144 scroll profile. The measured ladder (identical
 * throttled scripted scrolls, long tasks / total):
 *   v142 live CSS-filter glow layer .... 30 / 2,765 ms
 *   pre-blurred asset + CSS mask ....... 17 / 1,296 ms
 *   pre-blurred asset, mask removed ....  0 / 0 ms
 *   glow display:none (floor) ..........  1 / 64 ms
 * So the painted layer is now a PLAIN <img> — no filter, no
 * mask — whose texture is the PRE-RENDERED glow asset
 * (glowImage.web.ts): the thumbnail baked once per URL +
 * geometry into a small data URL, already blurred, already
 * lifted and washed toward white (a LIGHT, airy halo that
 * cannot read as a dark shadow), and already dissolved at
 * every edge — the separable smoothstep fades are blended
 * into the asset's pixels toward the page ground, reaching
 * exactly zero visibility at the glow box's edges (where the
 * asset's pixels are the ground colour itself), so no strip,
 * cut line or seam exists for any scroll position or
 * neighbour to expose. The asset is OPAQUE on purpose: the
 * profile showed the bars' backdrop-filter re-rendering
 * expensively against big ALPHA layers, while an opaque
 * texture takes the compositor's fast path everywhere.
 *
 * GEOMETRY (SW v148): the glow frame IS the glow box — the
 * thumbnail's own box grown by AMBIENT_GLOW_HALO_PX on every
 * side (above AND below the thumbnail alike). The baked
 * fades run over the halo's width, anchored at the frame's
 * edges, so the aura is strongest hugging the thumbnail and
 * dissolves to exactly the ground colour at the halo's edge
 * in every direction — no card-size rectangle, no straight
 * bar, no cut line. (The v142–v144 frame — grown past the
 * thumbnail at the top/sides and stretched over the whole
 * card — was rejected by the user on 5 Dec 2026: its visible
 * strips read as a straight bar and the glow never truly
 * surrounded the thumbnail.)
 *
 * FALLBACK: if the asset cannot be baked (a host whose pixels
 * a canvas may not read), the extracted pastel paints a soft
 * radial blob (its own gradient reaches zero at its edges);
 * no tint either → no glow. Never a hard-edged rectangle.
 */
import React, { useEffect, useState } from 'react';

import {
  AMBIENT_GLOW_HALO_PX,
  toPastel,
  type AmbientTint,
} from './ambientMath';
import { resolveGlowImage, whenScrollQuiet, type GlowBakeGeometry } from './glowImage';

export interface AmbientBackdropProps {
  tint: AmbientTint | null;
  thumbnailUrl: string;
  groundColor: string;
  sideBleed: number;
  thumbHeight: number;
  /** The glow box's full size (the thumbnail's box + the
   *  halo on every side), measured by FeedCard — SW v148:
   *  the glow frame IS this box. */
  boxWidth: number;
  boxHeight: number;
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
  // SW v148: the glow frame IS the glow box — the thumbnail's
  // box grown by the halo on every side. The baked fades run
  // over the halo's width on each axis (the side bleed
  // horizontally, the halo vertically), anchored at the
  // frame's own edges.
  const frameW = boxWidth;
  const frameH = boxHeight;
  const geomKey = `${Math.round(frameW)}x${Math.round(frameH)}|${sideBleed}|${groundColor}`;

  // The baked asset, keyed by URL + geometry (a recycled cell
  // must never paint another card's halo).
  const [assetResult, setAssetResult] = useState<{
    key: string;
    src: string | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const geom: GlowBakeGeometry = {
      frameW,
      frameH,
      groundColor,
      runX: sideBleed,
      runTop: AMBIENT_GLOW_HALO_PX,
      runBottom: AMBIENT_GLOW_HALO_PX,
    };
    void resolveGlowImage(thumbnailUrl, geom)
      .then(async (src) => {
        // Hold the paint-in until scrolling is quiet, so a
        // glow layer never first-paints inside a scroll frame
        // either (SW v144 — the bake gate's other half).
        if (src) await whenScrollQuiet();
        return src;
      })
      .then((src) => {
        if (!cancelled) setAssetResult({ key: `${thumbnailUrl}|${geomKey}`, src });
      });
    return () => {
      cancelled = true;
    };
  }, [thumbnailUrl, frameW, frameH, sideBleed, groundColor, geomKey]);

  if (thumbHeight <= 0 || boxWidth <= 0 || boxHeight <= 0) return null;

  const assetSrc =
    assetResult && assetResult.key === `${thumbnailUrl}|${geomKey}` ? assetResult.src : undefined;
  const assetReady = typeof assetSrc === 'string';
  const assetFailed = assetSrc === null;
  const showGlow = assetReady || (assetFailed && !!tint);

  const containerStyle: React.CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'hidden',
    opacity: showGlow ? 1 : 0,
    // NO fade-in transition (SW v144): the v142-era 450 ms
    // opacity fade was the glow's last scroll cost — during
    // any real scroll a mounting card is always mid-fade, and
    // the animating layer kept the bars' backdrop-filter (and
    // the scroll compositing generally) on the expensive path
    // (ablation: transition killed → 0 long tasks; with it,
    // up to 36 / 2,667 ms, run-dependent). The halo is light
    // and soft; it simply appears when its asset is ready.
    pointerEvents: 'none',
  };

  const pastel = tint ? toPastel(tint.primary) : null;
  const pastelRgba = (alpha: number) =>
    pastel ? `rgba(${pastel.r}, ${pastel.g}, ${pastel.b}, ${alpha})` : 'rgba(0, 0, 0, 0)';

  const children: React.ReactNode[] = [];
  if (assetReady) {
    children.push(
      React.createElement('img', {
        key: 'glow-asset',
        'data-ambient-glow-img': '1',
        src: assetSrc,
        alt: '',
        draggable: false,
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: frameW,
          height: frameH,
          pointerEvents: 'none',
          userSelect: 'none',
        } as React.CSSProperties,
      }),
    );
  } else if (assetFailed && pastel) {
    // The fallback blob centres on the THUMBNAIL (SW v148:
    // the halo's heart), not on a fixed 24% line of the old
    // card-size frame.
    const centrePct =
      boxHeight > 0 ? Math.round(((AMBIENT_GLOW_HALO_PX + thumbHeight / 2) / boxHeight) * 100) : 50;
    children.push(
      React.createElement('div', {
        key: 'blob',
        style: {
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: `radial-gradient(ellipse 95% 62% at 50% ${centrePct}%, ${pastelRgba(0.55)} 0%, ${pastelRgba(0.2)} 55%, ${pastelRgba(0)} 100%)`,
        } as React.CSSProperties,
      }),
    );
  }

  return React.createElement(
    'div',
    { 'data-ambient-glow': '1', style: containerStyle },
    children,
  );
}
