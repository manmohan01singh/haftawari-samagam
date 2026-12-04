/**
 * Ambient homepage background (SW v135, user spec 3 Dec 2026):
 * the pure colour math behind the per-card thumbnail tint.
 *
 * Everything here is platform-free and side-effect-free so the
 * verify harness can drive it for real: pixel aggregation
 * (dominant colours out of a downscaled thumbnail sample), the
 * pastel mapping used in light mode, and the luminance/contrast
 * helpers that keep the tint provably behind readable text.
 *
 * The rules the math must hold (the user's locked spec):
 * - since SW v142 the glow itself is the card's own THUMBNAIL
 *   IMAGE, blurred and enlarged behind the card (see
 *   AMBIENT_GLOW_* below) — colours stay true because the
 *   source is the image. The v135–v140 rounds painted this
 *   file's pastel as a wash, then as a flat FIELD; the user
 *   rejected both (invisible, then "sohna nhi a") and chose
 *   the true-glow direction himself. The pastel survives as
 *   the FALLBACK blob colour for when an image cannot
 *   load/blur — soft radial, never a rectangle;
 * - text readability is untouched: behind the title/channel
 *   text the card body sits at AMBIENT_BODY_SURFACE_ALPHA of
 *   the theme surface over the glow, a bound chosen so even
 *   a pure-black glow pixel keeps the theme's text contrast
 *   (asserted in scripts/verify-v135-flows.mjs for the
 *   worst-case battery on both light palettes).
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface AmbientTint {
  /** The thumbnail's character colour (saturation-led). */
  primary: Rgb;
  /** The thumbnail's overall average tone. */
  secondary: Rgb;
}

function clamp255(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** HSV saturation + value of one pixel, each in [0,1]. */
function pixelSatValue(r: number, g: number, b: number): { s: number; v: number } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max / 255;
  const s = max === 0 ? 0 : (max - min) / max;
  return { s, v };
}

/**
 * Aggregate a downscaled RGBA pixel buffer (stride 4, as produced
 * by canvas getImageData or a JPEG decode) into the card's two
 * ambient colours.
 *
 * - `secondary` is the plain average tone of the whole frame.
 * - `primary` is the dominant HUE family's average colour: pixels
 *   vote into 36 hue buckets weighted by saturation (grey pixels
 *   barely vote, vivid pixels lead), and the winning bucket's own
 *   average RGB becomes the character colour. When the frame is
 *   essentially monochrome (no bucket earns a real share), the
 *   saturation-weighted average stands in, so a grey thumbnail
 *   still yields an honest neutral tint.
 *
 * Near-transparent pixels (alpha < 125) are ignored. Returns null
 * when there is nothing usable to sample.
 */
export function analysePixels(data: ArrayLike<number>, pixelCount: number): AmbientTint | null {
  if (pixelCount <= 0 || data.length < pixelCount * 4) return null;

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let used = 0;

  let wSumR = 0;
  let wSumG = 0;
  let wSumB = 0;
  let wTotal = 0;

  const BUCKETS = 36;
  const bucketWeight = new Float64Array(BUCKETS);
  const bucketR = new Float64Array(BUCKETS);
  const bucketG = new Float64Array(BUCKETS);
  const bucketB = new Float64Array(BUCKETS);

  for (let i = 0; i < pixelCount; i += 1) {
    const o = i * 4;
    const a = data[o + 3];
    if (a < 125) continue;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    used += 1;
    sumR += r;
    sumG += g;
    sumB += b;

    const { s, v } = pixelSatValue(r, g, b);
    // Saturation-led weight, slightly favouring mid-bright pixels:
    // deep shadows and blown highlights carry little colour truth.
    const w = s * (0.35 + 0.65 * (1 - Math.abs(v - 0.55)));
    if (w > 0.001) {
      wTotal += w;
      wSumR += r * w;
      wSumG += g * w;
      wSumB += b * w;
      // Hue bucket (degrees → 36 buckets of 10°).
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      if (d > 0) {
        let h: number;
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
        const bucket = Math.min(BUCKETS - 1, Math.floor(h / (360 / BUCKETS)));
        bucketWeight[bucket] += w;
        bucketR[bucket] += r * w;
        bucketG[bucket] += g * w;
        bucketB[bucket] += b * w;
      }
    }
  }

  if (used === 0) return null;
  const secondary: Rgb = {
    r: clamp255(sumR / used),
    g: clamp255(sumG / used),
    b: clamp255(sumB / used),
  };

  // Winning hue family (bucket + its two neighbours, circular).
  let best = -1;
  let bestWeight = 0;
  for (let bIdx = 0; bIdx < BUCKETS; bIdx += 1) {
    const w =
      bucketWeight[bIdx] +
      bucketWeight[(bIdx + 1) % BUCKETS] +
      bucketWeight[(bIdx + BUCKETS - 1) % BUCKETS];
    if (w > bestWeight) {
      bestWeight = w;
      best = bIdx;
    }
  }

  let primary: Rgb | null = null;
  // The family must hold a real share of the colour mass —
  // otherwise the frame is monochrome and the family average
  // would be noise dressed as a colour.
  if (best >= 0 && wTotal > 0 && bestWeight / wTotal >= 0.18) {
    const idxs = [best, (best + 1) % BUCKETS, (best + BUCKETS - 1) % BUCKETS];
    let wr = 0;
    let wg = 0;
    let wb = 0;
    let tw = 0;
    for (const ix of idxs) {
      wr += bucketR[ix];
      wg += bucketG[ix];
      wb += bucketB[ix];
      tw += bucketWeight[ix];
    }
    if (tw > 0) {
      primary = { r: clamp255(wr / tw), g: clamp255(wg / tw), b: clamp255(wb / tw) };
    }
  }
  if (!primary) {
    primary =
      wTotal > 0.001
        ? { r: clamp255(wSumR / wTotal), g: clamp255(wSumG / wTotal), b: clamp255(wSumB / wTotal) }
        : secondary;
  }

  return { primary, secondary };
}

/**
 * The light-mode pastel mapping: mix the colour toward white,
 * then cap saturation and floor the lightness in HSL so even a
 * pure-red thumbnail lands as a soft blush, never a neon wash.
 *
 * History: v135 rendered this pastel as a zoned wash (mix 0.77,
 * lightness floor 0.88) that composited to ΔE 1.0–2.4 against
 * the plain surface — below human perception, so the feature
 * read as absent on the user's phone (audit
 * ambient-not-showing-audit-2026-12-04.md). v139 richened it
 * (mix 0.48, floor 0.84, ΔE 6.0–7.0) — still too faint for the
 * user. v140 richened it again (mix 0.30, saturation cap 0.55,
 * HSL floor 0.80, WCAG luminance floor 0.68) and painted it as
 * a flat colour FIELD — rejected as a look. SW v142 keeps the
 * v140 tuning but demotes the pastel to the FALLBACK blob (the
 * glow proper is the thumbnail image itself, unmapped); the
 * luminance floor still matters there: it is what keeps the
 * blob's colour light enough to sit behind the calmed body
 * without ever troubling text contrast.
 */
export function toPastel(rgb: Rgb): Rgb {
  const MIX = 0.3;
  let r = rgb.r + (255 - rgb.r) * MIX;
  let g = rgb.g + (255 - rgb.g) * MIX;
  let b = rgb.b + (255 - rgb.b) * MIX;

  // RGB → HSL for the saturation cap / lightness floor.
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const sCapped = Math.min(s, 0.55);
  const lFloored = Math.max(l, 0.8);

  // HSL → RGB.
  const c = (1 - Math.abs(2 * lFloored - 1)) * sCapped;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lFloored - c / 2;
  let rr = 0;
  let gg = 0;
  let bb = 0;
  if (h < 60) [rr, gg, bb] = [c, x, 0];
  else if (h < 120) [rr, gg, bb] = [x, c, 0];
  else if (h < 180) [rr, gg, bb] = [0, c, x];
  else if (h < 240) [rr, gg, bb] = [0, x, c];
  else if (h < 300) [rr, gg, bb] = [x, 0, c];
  else [rr, gg, bb] = [c, 0, x];
  r = (rr + m) * 255;
  g = (gg + m) * 255;
  b = (bb + m) * 255;
  let out: Rgb = { r: clamp255(r), g: clamp255(g), b: clamp255(b) };

  // Luminance floor (SW v139, kept v140): mix toward white
  // until the pastel's WCAG relative luminance reaches 0.68.
  // HSL lightness alone lets a deep navy pastel sit at
  // luminance ~0.55, which is what would break the cream
  // theme's meta-text contrast at the field's meta-band
  // alphas; warm pastels are already above the floor and pass
  // through untouched.
  for (let i = 0; i < 12 && relativeLuminance(out) < 0.68; i += 1) {
    out = {
      r: clamp255(out.r + (255 - out.r) * 0.08),
      g: clamp255(out.g + (255 - out.g) * 0.08),
      b: clamp255(out.b + (255 - out.b) * 0.08),
    };
  }
  return out;
}

/** `rgb(r, g, b)` CSS/RN colour string for a tint colour. */
export function rgbCss(rgb: Rgb): string {
  return `rgb(${clamp255(rgb.r)}, ${clamp255(rgb.g)}, ${clamp255(rgb.b)})`;
}

/** WCAG relative luminance of an sRGB colour. */
export function relativeLuminance(rgb: Rgb): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b);
}

/** WCAG contrast ratio between two colours (1..21). */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Alpha-blend `fg` at `alpha` over an opaque `bg`. */
export function blendOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return {
    r: clamp255(fg.r * alpha + bg.r * (1 - alpha)),
    g: clamp255(fg.g * alpha + bg.g * (1 - alpha)),
    b: clamp255(fg.b * alpha + bg.b * (1 - alpha)),
  };
}

/**
 * The ambient GLOW architecture (SW v142) — the constants both
 * platform backdrops (AmbientBackdrop.tsx native,
 * AmbientBackdrop.web.tsx) build from, so the verify harness
 * asserts what is actually painted.
 *
 * Geometry: the glow box wraps the card with a bleed on every
 * side (AMBIENT_GLOW_BLEED) so the halo lives in the crown
 * strip above the thumbnail, in the gap below the card, and —
 * on multi-column grids, where a card is not full-bleed — in
 * the side gutters. Inside the box, the glow IMAGE frame is
 * the thumbnail's own frame grown by AMBIENT_GLOW_EXPAND on
 * every side and blurred at AMBIENT_GLOW_BLUR_PX: the blur's
 * own edge falloff therefore happens far outside the visible
 * aura, and what shows around the card is the image's blurred
 * interior — saturated, true-coloured, edgeless.
 *
 * Shaping: the page ground is a FLAT colour on both light
 * themes, so four ground-coloured fade overlays (one per box
 * edge, AMBIENT_GLOW_FADES) painted over the glow are
 * indistinguishable from a mask — the glow reaches full
 * ground exactly at the box's top edge and gutters, and
 * settles part-way across the bottom tail, where the next
 * card's own crown glow paints over the rest (list order is
 * paint order, so hand-over between neighbours is clean and
 * no seam can form). No rectangle, no cutoff, anywhere.
 */
export const AMBIENT_GLOW_BLEED = { top: 18, bottom: 30, side: 12 } as const;

/** The glow image's frame grows past the thumbnail by this
 *  many px on every side (relative to the card). */
export const AMBIENT_GLOW_EXPAND = 80;

/** Blur radius of the glow image (≈ px at phone width; the
 *  web build uses the same number as its CSS blur). */
export const AMBIENT_GLOW_BLUR_PX = 48;

/** Saturation / brightness lift on the web glow image (the
 *  native blur keeps the image as-is; both stay true to the
 *  thumbnail's colours — this only counters the slight
 *  dulling a heavy blur gives dark frames). */
export const AMBIENT_GLOW_WEB_FILTER = `blur(${AMBIENT_GLOW_BLUR_PX}px) saturate(1.45) brightness(1.06)`;

/**
 * The body calm: with the glow on, the card body paints the
 * theme surface at this alpha over the glow. 0.96 is the
 * contrast-law bound — a pure-black glow pixel behind the
 * body still leaves the cream theme's meta text (#7C6C58) at
 * ≥ 4.5:1 and its title at ≥ 7:1, while the 4% of glow that
 * does come through keeps the text zone part of the aura
 * rather than a pasted-on white slab. Harness-proven.
 */
export const AMBIENT_BODY_SURFACE_ALPHA = 0.96;

/**
 * The ground-fade overlays, one per glow-box edge. `start` /
 * `end` are fractions of the box's height (top/bottom) or
 * width (side); `from` / `to` are the page-ground alpha at
 * those fractions. The bottom fade deliberately ends at 0.55,
 * not 1: the tail's last stretch runs under the next card,
 * whose own crown glow covers the hand-over — fading it to
 * full ground first would double-fade the seam zone.
 */
export const AMBIENT_GLOW_FADES = {
  top: { start: 0, end: 0.075, from: 1, to: 0 },
  bottom: { start: 0.88, end: 1, from: 0, to: 0.55 },
  side: { start: 0, end: 0.09, from: 1, to: 0 },
} as const;

export type AmbientGlowEdge = keyof typeof AMBIENT_GLOW_FADES;

/**
 * Page-ground alpha of an edge's fade overlay at a glow-box
 * fraction (piecewise-linear over the edge's strip; 0 outside
 * it on the card side, `from` at the box edge). For the bottom
 * edge the fraction is measured from the box top like the
 * others; its strip is [start, 1].
 */
export function glowGroundAlphaAt(edge: AmbientGlowEdge, fraction: number): number {
  const f = AMBIENT_GLOW_FADES[edge];
  if (edge === 'bottom') {
    if (fraction <= f.start) return f.from;
    if (fraction >= f.end) return f.to;
    return f.from + (f.to - f.from) * ((fraction - f.start) / (f.end - f.start));
  }
  if (fraction <= f.start) return f.from;
  if (fraction >= f.end) return f.to;
  return f.from + (f.to - f.from) * ((fraction - f.start) / (f.end - f.start));
}

/** `#RRGGBB` + alpha → `rgba(r, g, b, a)`; non-hex input is
 *  returned unchanged (callers pass theme tokens, all hex). */
export function withAlpha(hex: string, alpha: number): string {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Smallest thumbnail variant to sample for a YouTube image URL:
 * extraction only needs a handful of pixels, so an i.ytimg.com
 * URL is rewritten to its mqdefault (320×180) form — the same
 * picture, a fraction of the bytes. Any other URL (custom
 * thumbnails, data URIs, other hosts) passes through unchanged.
 */
export function extractionUrlFor(url: string): string {
  const m = url.match(/^(https:\/\/i\.ytimg\.com\/vi\/[^/]+\/)[^/]+(\.(?:jpg|jpeg|png|webp))(?:\?.*)?$/i);
  if (!m) return url;
  return `${m[1]}mqdefault${m[2]}`;
}
