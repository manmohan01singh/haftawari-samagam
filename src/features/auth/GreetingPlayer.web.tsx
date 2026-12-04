import React, { useEffect, useRef, useState } from 'react';
import { greetingAssetUrl } from '../../config/greeting';
import type { GreetingPlayerProps } from './greetingPlayerTypes';

/**
 * Sign-in greeting player — WEB (SW v141).
 *
 * Two routes, chosen by capability:
 *
 *  ALPHA (primary — Chrome/Edge/Firefox, desktop + Android):
 *  the VP9 WebM carries a real alpha channel, so a plain
 *  <video> composites the sevadar over the page behind. The
 *  clip was keyed OFFLINE from a difference matte against the
 *  clip's own static background plate (the source background
 *  never moves). SW v142 re-baked that matte — alpha eroded
 *  ~2 px and edge pixels despilled/decontaminated — after
 *  the user saw a green rim on his phone in v141.
 *
 *  CANVAS (iOS Safari — no alpha WebM in <video>): realtime
 *  keying of the badge-removed GREEN master MP4. This is NOT
 *  a chroma key: the shipped plate asset (greeting-bg.jpg) is
 *  the clip's exact static background, so each frame is
 *  difference-matted against the plate and the foreground
 *  colour is recovered with the same blend equation used
 *  offline — desaturated sky/cream clothing survives intact
 *  (a hue key eats exactly those colours; proven during the
 *  offline processing). Canvas is 540×960 (downscaled from
 *  720×1280); if the per-frame cost stays high it drops to
 *  450×800 rather than stutter. The video element itself stays
 *  off-screen and carries the audio.
 *
 * Audio: unmuted play is attempted first (the sign-in tap is
 * the user gesture); if the browser refuses, playback retries
 * muted rather than failing — the greeting never blocks.
 */

function isIOSLike(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS reports as macOS but has touch.
  return /Macintosh/i.test(ua) && typeof document !== 'undefined' && 'ontouchend' in document;
}

function isSafariLike(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Android/i.test(ua);
}

/** Attempt unmuted play; on refusal retry muted; on a second
 *  refusal give up via onFail. Shared by both routes. */
function playWithAudioFallback(video: HTMLVideoElement, onFail: () => void): void {
  video.muted = false;
  const attempt = video.play();
  if (attempt && typeof attempt.catch === 'function') {
    attempt.catch(() => {
      video.muted = true;
      video.play().catch(onFail);
    });
  }
}

const FULL_STYLE: React.CSSProperties = {
  position: 'absolute',
  top: 0,
  left: 0,
  width: '100%',
  height: '100%',
  objectFit: 'contain',
  // SW v143: bottom-anchor the contained frame — with plain
  // centred contain the 9:16 frame floated ~40 px above the
  // overlay region's bottom edge (the v142 overshoot); the
  // frame's bottom now IS the region's bottom edge, which the
  // overlay parks a few px above the nav bar's top line.
  objectPosition: '50% 100%',
  backgroundColor: 'transparent',
};

export function GreetingPlayer({ onEnded, onError, onPlaying }: GreetingPlayerProps) {
  const [mode, setMode] = useState<'alpha' | 'canvas'>(() =>
    isIOSLike() || isSafariLike() ? 'canvas' : 'alpha',
  );
  const cbRef = useRef({ onEnded, onError, onPlaying });
  useEffect(() => {
    cbRef.current = { onEnded, onError, onPlaying };
  });

  // ── Canvas keyer (iOS/Safari route) ────────────────────────
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    if (mode !== 'canvas') return undefined;
    let disposed = false;
    let raf = 0;
    const video = document.createElement('video');
    video.src = greetingAssetUrl('mp4');
    video.playsInline = true;
    video.preload = 'auto';
    // Same-origin (or the app's own canonical origin) — the
    // canvas must stay untainted to read pixels back.
    video.crossOrigin = 'anonymous';

    const plate = new Image();
    plate.crossOrigin = 'anonymous';
    plate.src = greetingAssetUrl('plate');

    let W = 540;
    let H = 960;
    let work: HTMLCanvasElement | null = null;
    let workCtx: CanvasRenderingContext2D | null = null;
    let plateData: Uint8ClampedArray | null = null;
    let outImage: ImageData | null = null;
    let costEma = 0;
    let frameCount = 0;
    let playingNotified = false;

    const setup = () => {
      if (disposed || !canvasRef.current) return;
      const canvas = canvasRef.current;
      canvas.width = W;
      canvas.height = H;
      work = document.createElement('canvas');
      work.width = W;
      work.height = H;
      workCtx = work.getContext('2d', { willReadFrequently: true });
      const plateCanvas = document.createElement('canvas');
      plateCanvas.width = W;
      plateCanvas.height = H;
      const pctx = plateCanvas.getContext('2d', { willReadFrequently: true });
      if (!workCtx || !pctx) {
        cbRef.current.onError();
        return;
      }
      pctx.drawImage(plate, 0, 0, W, H);
      plateData = pctx.getImageData(0, 0, W, H).data;
      outImage = workCtx.createImageData(W, H);
    };

    const tick = () => {
      if (disposed) return;
      raf = requestAnimationFrame(tick);
      const canvas = canvasRef.current;
      if (!canvas || !workCtx || !work || !plateData || !outImage) return;
      if (video.readyState < 2 || video.paused || video.ended) return;
      const t0 = performance.now();
      workCtx.drawImage(video, 0, 0, W, H);
      const frame = workCtx.getImageData(0, 0, W, H);
      const src = frame.data;
      const dst = outImage.data;
      const platePx = plateData;
      for (let i = 0; i < src.length; i += 4) {
        const dr = src[i] - platePx[i];
        const dg = src[i + 1] - platePx[i + 1];
        const db = src[i + 2] - platePx[i + 2];
        const d = Math.max(dr < 0 ? -dr : dr, dg < 0 ? -dg : dg, db < 0 ? -db : db);
        // SW v142 fringe fix (the user's phone verdict on
        // v141: a green line around the sevadar's edges). The
        // v141 ramp let a faint low-alpha rim survive, and
        // the un-blend coloured it green. Now: a slightly
        // higher floor, then a remap that zeroes the bottom
        // of the alpha ramp (the rim band — the runtime
        // equivalent of the offline matte's erosion), then
        // the same un-blend, then a despill on every
        // not-fully-opaque pixel (the sevadar wears no green,
        // so a recovered green above max(r, b) is plate
        // contamination by construction). The native
        // player's embedded keyer carries the identical math.
        let a = (d - 16) / 24;
        if (a <= 0) {
          dst[i + 3] = 0;
          continue;
        }
        if (a > 1) a = 1;
        a = a <= 0.22 ? 0 : (a - 0.22) / 0.78;
        if (a <= 0) {
          dst[i + 3] = 0;
          continue;
        }
        const inv = 1 - a;
        let r = (src[i] - inv * platePx[i]) / a;
        let g = (src[i + 1] - inv * platePx[i + 1]) / a;
        let b = (src[i + 2] - inv * platePx[i + 2]) / a;
        r = Math.min(255, Math.max(0, r));
        g = Math.min(255, Math.max(0, g));
        b = Math.min(255, Math.max(0, b));
        if (a < 1) {
          const gCap = Math.max(r, b) + 8;
          if (g > gCap) g = gCap;
        }
        dst[i] = r;
        dst[i + 1] = g;
        dst[i + 2] = b;
        dst[i + 3] = a * 255;
      }
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.putImageData(outImage, 0, 0);
      if (!playingNotified) {
        playingNotified = true;
        cbRef.current.onPlaying();
      }
      // Adaptive resolution: if keying a 540×960 frame stays
      // expensive, drop the internal canvas once rather than
      // dropping frames for the whole clip.
      const cost = performance.now() - t0;
      costEma = costEma === 0 ? cost : costEma * 0.9 + cost * 0.1;
      frameCount += 1;
      if (frameCount === 45 && costEma > 34 && W !== 450) {
        W = 450;
        H = 800;
        setup();
      }
    };

    const onVideoError = () => {
      if (!disposed) cbRef.current.onError();
    };
    const onEnded = () => {
      if (!disposed) cbRef.current.onEnded();
    };
    video.addEventListener('error', onVideoError);
    video.addEventListener('ended', onEnded);
    plate.addEventListener('load', () => {
      setup();
      playWithAudioFallback(video, onVideoError);
      raf = requestAnimationFrame(tick);
    });
    plate.addEventListener('error', onVideoError);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      video.removeEventListener('error', onVideoError);
      video.removeEventListener('ended', onEnded);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // Teardown best-effort only.
      }
    };
  }, [mode]);

  if (mode === 'canvas') {
    return React.createElement('canvas', {
      ref: canvasRef,
      'data-greeting-mode': 'canvas',
      style: FULL_STYLE,
    });
  }

  return React.createElement('video', {
    'data-greeting-mode': 'alpha',
    src: greetingAssetUrl('webm'),
    autoPlay: true,
    playsInline: true,
    preload: 'auto',
    style: FULL_STYLE,
    onPlaying: () => cbRef.current.onPlaying(),
    onEnded: () => cbRef.current.onEnded(),
    onError: () => {
      // WebM unsupported / failed — fall back to the canvas
      // keyer over the green master rather than failing.
      setMode('canvas');
    },
    ref: (el: HTMLVideoElement | null) => {
      if (el) playWithAudioFallback(el, () => cbRef.current.onError());
    },
  });
}
