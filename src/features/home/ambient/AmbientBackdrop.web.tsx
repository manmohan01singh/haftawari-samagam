/**
 * AmbientBackdrop — WEB (SW v142; pre-render discipline
 * SW v144; source + geometry rebuilt SW v152) — the glow
 * layer itself.
 *
 * The painted layer is a PLAIN <img> — no filter, no mask —
 * whose texture is the PRE-RENDERED glow asset
 * (glowImage.web.ts): the thumbnail's colour FIELD (a 10×6
 * dominant-colour grid, never the picture) baked once per
 * URL + geometry, already softened, already dissolved at
 * every edge toward the page ground. The v144 ablation
 * ladder is why: live CSS-filter glow 30 long tasks /
 * 2,765 ms; pre-blurred asset + mask 17 / 1,296 ms; the
 * plain opaque asset 0 / 0 ms.
 *
 * GEOMETRY (SW v152, "feed cinematics" — user-approved
 * Variant A): the glow frame is the thumbnail's box grown
 * by the bleeds ONLY — 26 px above, 14 px below with a hard
 * zero, 20 px into grid gutters (0 on full-bleed cards).
 * The baked fades run over the bleeds, anchored at the
 * thumbnail's edges, peaking at 0.50 composite strength —
 * so the aura hugs the image and is gone before any text:
 * above, it dissolves inside the previous card's bottom
 * padding; below, inside this card's own top padding,
 * behind a fully opaque body. (The v142–v144 card frame and
 * the v148 72 px halo both painted into the text zone and
 * were rejected; the research + spec live in
 * hidden_files/research-2026-12-05-ambient-and-player.md.)
 *
 * FALLBACK: if the asset cannot be baked (no field — the
 * sample read failed), the field colour (or the tint's
 * field-mapped colour) paints a soft radial blob whose own
 * gradient reaches zero at its edges; neither → no glow.
 * Never a hard-edged rectangle.
 */
import React, { useEffect, useState } from 'react';

import {
  AMBIENT_BLEED_BOTTOM_PX,
  AMBIENT_BLEED_TOP_PX,
  fieldColourFor,
  type AmbientField,
  type AmbientTint,
  type Rgb,
} from './ambientMath';
import { resolveGlowImage, whenScrollQuiet, type GlowBakeGeometry } from './glowImage';

export interface AmbientBackdropProps {
  /** The extracted tint — now only the FALLBACK colour
   *  source, and null until extraction lands. */
  tint: AmbientTint | null;
  /** The colour field (SW v152) — the fallback blob's colour
   *  when the bake itself is unavailable. */
  field: AmbientField | null;
  thumbnailUrl: string;
  groundColor: string;
  /** Side bleed into grid gutters (0 on full-bleed cards). */
  sideBleed: number;
  thumbHeight: number;
  /** The glow box's full size (the thumbnail's box + the
   *  bleeds), measured by FeedCard — SW v152: the glow frame
   *  IS this box. */
  boxWidth: number;
  boxHeight: number;
}

export function AmbientBackdrop({
  tint,
  field,
  thumbnailUrl,
  groundColor,
  sideBleed,
  thumbHeight,
  boxWidth,
  boxHeight,
}: AmbientBackdropProps) {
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
      bleedX: sideBleed,
      bleedTop: AMBIENT_BLEED_TOP_PX,
      bleedBottom: AMBIENT_BLEED_BOTTOM_PX,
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
  const fallbackColour: Rgb | null = field
    ? field.average
    : tint
      ? fieldColourFor(tint.primary)
      : null;
  const showGlow = assetReady || (assetFailed && !!fallbackColour);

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

  const colourRgba = (alpha: number) =>
    fallbackColour
      ? `rgba(${fallbackColour.r}, ${fallbackColour.g}, ${fallbackColour.b}, ${alpha})`
      : 'rgba(0, 0, 0, 0)';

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
  } else if (assetFailed && fallbackColour) {
    // The fallback blob centres on the THUMBNAIL (the
    // field's heart), inside the same bleed-confined box.
    const centrePct =
      boxHeight > 0
        ? Math.round(((AMBIENT_BLEED_TOP_PX + thumbHeight / 2) / boxHeight) * 100)
        : 50;
    children.push(
      React.createElement('div', {
        key: 'blob',
        style: {
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: `radial-gradient(ellipse 95% 62% at 50% ${centrePct}%, ${colourRgba(0.55)} 0%, ${colourRgba(0.2)} 55%, ${colourRgba(0)} 100%)`,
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
