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
 * - the tint is a SOFT pastel of the thumbnail's own colours —
 *   never neon, never heavily saturated; the field's opacity is
 *   zoned (strong around the picture, faded behind the meta
 *   line) rather than uniformly low — SW v140, see
 *   AMBIENT_FIELD_PROFILE;
 * - text readability is untouched: the blended background behind
 *   the title/channel text stays light enough that the theme's
 *   near-black text keeps a high contrast ratio (asserted in
 *   scripts/verify-v135-flows.mjs for worst-case source colours).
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
 * This is the ONLY mapping the backdrop renders with.
 *
 * Strength (SW v139): the v135 tuning (mix 0.77, lightness floor
 * 0.88) composited to ΔE 1.0–2.4 against the plain surface —
 * below human perception in a scrolling feed, so the feature
 * read as absent on the user's phone (audit
 * ambient-not-showing-audit-2026-12-04.md). The v139 retune
 * (mix 0.48, floor 0.84) reached ΔE 6.0–7.0 behind the title —
 * measurable, but the user still could not see it at a glance
 * and asked for a different STYLE at best level.
 *
 * SW v140: the palette richens again — mix 0.30 toward white,
 * saturation cap 0.55, HSL lightness floor 0.80 — and the
 * rendering becomes one continuous colour FIELD (see
 * AMBIENT_FIELD_PROFILE below) instead of a faint body wash.
 * The WCAG luminance floor stays 0.68: deep hues are
 * luminance-poor at equal HSL lightness, and the floor is what
 * keeps the darkest realistic pastel (a navy frame) inside the
 * readability contract at the field's meta-band alphas. On the
 * audit's real thumbnails the composite at the title band's
 * median lands at ΔE 7.6–9.1 against the plain body, while the
 * contrast battery in scripts/verify-v135-flows.mjs still holds
 * title ≥ 7:1 and meta ≥ 4.5:1 on both light palettes, measured
 * at the profile's real alphas in the actual text bands.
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
 * The ambient colour FIELD profile (SW v140) — the alpha of the
 * card's pastel field at each fraction of the backdrop's bleed
 * box (0 = 6px above the thumbnail, 1 = 22px below the card's
 * bottom edge; the box spans crown strip, thumbnail, body and
 * the inter-card gap). ONE continuous gradient, YouTube
 * Ambient-Mode style: strong at the crown and around the
 * thumbnail, still strong across the title band, then a shaped
 * fall so the channel/meta band sits deep in the fade (the meta
 * line is the binding readability constraint — the cream theme's
 * #7C6C58 on a near-white ground), a slight re-gather at the
 * card's bottom edge, and a smooth tail through the gap to the
 * plain theme ground, where the next card's own crown takes
 * over. No stop pair is a hard edge: every transition is a
 * linear ramp, the steepest being the ~6px fall into the meta
 * band in the text-free margin between title and avatar row.
 *
 * Fractions are geometry-derived for the phone feed card
 * (thumbnail 16:9; body = 12 + title + 10 + 40 + 12): across
 * 360–412px widths and 1–2-line titles the thumbnail/body
 * boundary lands at 0.60–0.63, the title band inside
 * 0.63–0.78 and the meta band inside 0.77–0.91. The radial
 * richness layers in the backdrop close above 0.60, so behind
 * text the field is this profile alone and the contrast battery
 * (scripts/verify-v135-flows.mjs) can assert readability at the
 * profile's REAL alphas in each geometry's actual text bands.
 */
export const AMBIENT_FIELD_PROFILE: readonly (readonly [number, number])[] = [
  [0.0, 0.9],
  [0.1, 0.88],
  [0.4, 0.82],
  [0.598, 0.72],
  [0.633, 0.68],
  [0.66, 0.64],
  [0.7, 0.58],
  [0.74, 0.48],
  [0.755, 0.12],
  [0.83, 0.11],
  [0.9, 0.1],
  [0.937, 0.16],
  [0.97, 0.1],
  [1.0, 0.0],
];

/** The field's alpha at a bleed-box fraction (piecewise-linear). */
export function ambientFieldAlphaAt(fraction: number): number {
  const stops = AMBIENT_FIELD_PROFILE;
  if (fraction <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i += 1) {
    if (fraction <= stops[i][0]) {
      const [f0, a0] = stops[i - 1];
      const [f1, a1] = stops[i];
      return a0 + (a1 - a0) * ((fraction - f0) / (f1 - f0));
    }
  }
  return 0;
}

/**
 * The profile's peak alphas inside the reference text bands —
 * the title band tops out at 0.68 (at the 360px boundary stop)
 * and the meta band never exceeds 0.12 in any phone geometry.
 * Kept as named constants because the readability contract is
 * stated in their terms; the harness derives the same numbers
 * from AMBIENT_FIELD_PROFILE per geometry and asserts both.
 */
export const AMBIENT_TITLE_ZONE_MAX_ALPHA = 0.68;
export const AMBIENT_META_ZONE_MAX_ALPHA = 0.12;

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
