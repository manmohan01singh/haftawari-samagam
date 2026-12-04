/**
 * AmbientBackdrop — WEB (SW v142) — the glow layer itself.
 *
 * The same architecture as the native backdrop (see
 * AmbientBackdrop.tsx): the card's own thumbnail image,
 * enlarged and heavily blurred BEHIND the card inside the
 * glow box, shaped by page-ground fade overlays so no edge or
 * cutoff exists anywhere. On web the glow is a plain <img>
 * with a CSS filter (blur + a mild saturation/brightness lift
 * — AMBIENT_GLOW_WEB_FILTER), which the GPU composites
 * cheaply; the fades are CSS linear-gradient strips built
 * from the same AMBIENT_GLOW_FADES data the native SVG uses
 * and the harness asserts.
 *
 * FALLBACK: if the image fails, the extracted pastel paints
 * a soft radial-gradient blob; no tint either → no glow.
 * Never a hard-edged rectangle (v140's failure).
 */
import React, { useState } from 'react';

import {
  AMBIENT_GLOW_BLEED,
  AMBIENT_GLOW_EXPAND,
  AMBIENT_GLOW_FADES,
  AMBIENT_GLOW_WEB_FILTER,
  extractionUrlFor,
  toPastel,
  withAlpha,
  type AmbientTint,
} from './ambientMath';

export interface AmbientBackdropProps {
  tint: AmbientTint | null;
  thumbnailUrl: string;
  groundColor: string;
  sideBleed: number;
  thumbHeight: number;
}

export function AmbientBackdrop({
  tint,
  thumbnailUrl,
  groundColor,
  sideBleed,
  thumbHeight,
}: AmbientBackdropProps) {
  const [imgState, setImgState] = useState<{ url: string; ready: boolean; failed: boolean }>({
    url: thumbnailUrl,
    ready: false,
    failed: false,
  });
  const imgReady = imgState.url === thumbnailUrl && imgState.ready;
  const imgFailed = imgState.url === thumbnailUrl && imgState.failed;
  const showGlow = (imgReady && !imgFailed) || (imgFailed && !!tint);

  if (thumbHeight <= 0) return null;

  const fades = AMBIENT_GLOW_FADES;
  const ground = (alpha: number) => withAlpha(groundColor, alpha);
  const pastel = tint ? toPastel(tint.primary) : null;
  const pastelRgba = (alpha: number) =>
    pastel ? `rgba(${pastel.r}, ${pastel.g}, ${pastel.b}, ${alpha})` : 'rgba(0, 0, 0, 0)';

  const containerStyle: React.CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'hidden',
    opacity: showGlow ? 1 : 0,
    transition: 'opacity 450ms ease',
    pointerEvents: 'none',
  };

  const children: React.ReactNode[] = [];
  if (imgFailed && pastel) {
    children.push(
      React.createElement('div', {
        key: 'blob',
        style: {
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: `radial-gradient(ellipse 95% 62% at 50% 24%, ${pastelRgba(0.55)} 0%, ${pastelRgba(0.2)} 55%, ${pastelRgba(0)} 100%)`,
        } as React.CSSProperties,
      }),
    );
  } else {
    children.push(
      React.createElement('img', {
        key: 'glow',
        'data-ambient-glow-img': '1',
        src: extractionUrlFor(thumbnailUrl),
        alt: '',
        draggable: false,
        onLoad: () => setImgState({ url: thumbnailUrl, ready: true, failed: false }),
        onError: () => setImgState({ url: thumbnailUrl, ready: false, failed: true }),
        style: {
          position: 'absolute',
          left: sideBleed - AMBIENT_GLOW_EXPAND,
          right: sideBleed - AMBIENT_GLOW_EXPAND,
          top: AMBIENT_GLOW_BLEED.top - AMBIENT_GLOW_EXPAND,
          height: thumbHeight + AMBIENT_GLOW_EXPAND * 2,
          objectFit: 'cover',
          filter: AMBIENT_GLOW_WEB_FILTER,
          pointerEvents: 'none',
          userSelect: 'none',
        } as React.CSSProperties,
      }),
    );
  }

  const fadeBase: React.CSSProperties = { position: 'absolute', pointerEvents: 'none' };
  children.push(
    React.createElement('div', {
      key: 'fade-top',
      style: {
        ...fadeBase,
        top: 0,
        left: 0,
        right: 0,
        height: `${fades.top.end * 100}%`,
        background: `linear-gradient(to bottom, ${ground(fades.top.from)}, ${ground(fades.top.to)})`,
      } as React.CSSProperties,
    }),
    React.createElement('div', {
      key: 'fade-bottom',
      style: {
        ...fadeBase,
        top: `${fades.bottom.start * 100}%`,
        left: 0,
        right: 0,
        bottom: 0,
        background: `linear-gradient(to bottom, ${ground(fades.bottom.from)}, ${ground(fades.bottom.to)})`,
      } as React.CSSProperties,
    }),
  );
  if (sideBleed > 0) {
    children.push(
      React.createElement('div', {
        key: 'fade-left',
        style: {
          ...fadeBase,
          top: 0,
          bottom: 0,
          left: 0,
          width: `${fades.side.end * 100}%`,
          background: `linear-gradient(to right, ${ground(fades.side.from)}, ${ground(fades.side.to)})`,
        } as React.CSSProperties,
      }),
      React.createElement('div', {
        key: 'fade-right',
        style: {
          ...fadeBase,
          top: 0,
          bottom: 0,
          right: 0,
          width: `${fades.side.end * 100}%`,
          background: `linear-gradient(to left, ${ground(fades.side.from)}, ${ground(fades.side.to)})`,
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
