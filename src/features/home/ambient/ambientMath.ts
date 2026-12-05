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
 * - SW v144: the v142 glow still read as a DARK SHADOW with a
 *   strict strip line at its boundary, and its live CSS-filter
 *   layers were the Home feed's dominant scroll cost (ablation
 *   profile: 30 long tasks / 2,765 ms with the glow, 1 / 64 ms
 *   without). The glow is now LIGHTENED (a white wash baked
 *   into the web pre-render, AMBIENT_GLOW_WASH_ALPHA; a ground-
 *   ward opacity on native) so it can only ever read as a soft
 *   light halo, and its falloff is a pair of separable
 *   smoothstep edge fades (AMBIENT_GLOW_EDGE_STOPS) that reach
 *   zero at every edge of the glow box — no partial bottom
 *   fade, no slope-break ramp, no boundary a scroll position
 *   can expose. On web the fades are baked into the asset's
 *   pixels as blends toward the page ground (a CSS mask over
 *   the layer, and an alpha-textured layer under the bars'
 *   backdrop-filter, both measured as expensive as the filter
 *   was — the shipped asset is opaque and unmasked); on
 *   native the same profile is painted as two ground-colour
 *   gradient overlays, whose composite multiplies out to the
 *   same product;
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
 * The ambient GLOW architecture (SW v142; falloff + lightness
 * rebuilt SW v144) — the constants both platform backdrops
 * (AmbientBackdrop.tsx native, AmbientBackdrop.web.tsx) build
 * from, so the verify harness asserts what is actually
 * painted.
 *
 * Geometry (SW v148, superseding the v142–v144 card frame):
 * the glow box is the THUMBNAIL's box grown by
 * AMBIENT_GLOW_HALO_PX on every side, and the glow image
 * fills exactly that box, blurred at AMBIENT_GLOW_BLUR_PX.
 * What shows around the thumbnail is the image's blurred
 * interior — saturated, true-coloured — shaped by the
 * distance falloff below: full strength at the thumbnail's
 * edges, zero at the halo's edge, in every direction.
 *
 * Shaping (SW v144): separable smoothstep edge fades. The
 * glow's visibility is the PRODUCT of a horizontal factor and
 * a vertical factor; each factor is 1 through the interior
 * and falls along a smoothstep (zero slope at both ends — no
 * Mach band) to EXACTLY 0 at its pair of glow-box edges. The
 * v142 shaping — four linear ground-fade strips, the bottom
 * one deliberately ending at 0.55 ground on the theory that
 * the next card's crown would cover the hand-over — left a
 * strict strip line wherever the neighbour did not cover (a
 * non-glow element, an unloaded glow, the shelf), and its
 * linear ramps put a slope break mid-fade that the eye reads
 * as a cut edge. A fade that reaches zero at its own box's
 * edges, with no slope break anywhere, has no boundary for
 * any scroll position to expose, whether or not a neighbour
 * glows.
 *
 * Lightness (SW v144): the wash/opacity below bounds how dark
 * the glow can ever get — its darkest pixel is the thumbnail
 * mixed 40% toward white (web bake) — so over the light
 * grounds it reads as a soft light halo, never the dark
 * shadow the user rejected in v142.
 */
/**
 * SW v148 HALO GEOMETRY (user spec, 5 Dec 2026 — v144's
 * card-size frame is REJECTED): the glow HUGS THE THUMBNAIL.
 * The glow box is the thumbnail's own box grown by exactly
 * this many px on every side — above, below and (on grids)
 * sideways — and the glow's visibility is at full strength at
 * the thumbnail's edges, falling along the smoothstep profile
 * (AMBIENT_GLOW_EDGE_STOPS) to EXACTLY zero at the halo's
 * outer edge. Strongest nearest the thumbnail, dissolving
 * with distance in every direction: that is the whole shape.
 * There is no card-size rectangle any more — v144's frame
 * stretched the blurred thumbnail over the whole card, so the
 * visible crown/gap strips read as a uniform straight BAR of
 * colour, cut at the card's edges; and its glow effectively
 * stopped at the card's bottom edge instead of surrounding
 * the thumbnail. 72 px is the reach at which the falloff
 * reads as an aura, not a frame, at phone widths.
 */
export const AMBIENT_GLOW_HALO_PX = 72;

/** LEGACY (SW v142–v144 geometry, superseded by the v148
 *  halo above): the old glow box bled past the whole CARD.
 *  Kept exported for the older verify suites' archaeology;
 *  nothing in the app paints from these any more. */
export const AMBIENT_GLOW_BLEED = { top: 24, bottom: 40, side: 16 } as const;

/** LEGACY (SW v142–v144): the old frame grew past the
 *  thumbnail by this on the top/sides and ran to the box's
 *  bottom. Superseded by AMBIENT_GLOW_HALO_PX (SW v148). */
export const AMBIENT_GLOW_EXPAND = 80;

/** Blur radius of the glow image (≈ px at phone width; the
 *  web build uses the same number as its CSS blur). */
export const AMBIENT_GLOW_BLUR_PX = 48;

/** (SW v144 removed the web glow's live CSS filter constant:
 *  a full-size filtered layer per card was the Home feed's
 *  dominant scroll cost, and even a CSS mask over the layer
 *  re-rastered on scroll — the web glow is now a pre-rendered
 *  asset with its blur AND its edge fades baked in; see
 *  glowImage.web.ts. The native blur keeps AMBIENT_GLOW_BLUR_PX
 *  as a load-time transform.) */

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
 * The edge-fade profile (SW v144): ONE fade run, shared by
 * all four glow-box edges and both platforms. `offset` is
 * the fraction along a run — 0 at the box edge, 1 where the
 * fade completes into the interior — and `ground` is the
 * ground/erase alpha there: 1 at the edge (the glow is fully
 * dissolved), falling along a sampled smoothstep (zero slope
 * at both ends, so neither the edge nor the completion point
 * can Mach-band into a visible line) to 0 at the run's end.
 * The glow's visibility near an edge is 1 − ground; with one
 * run per axis, total visibility is the product of the two
 * axes' factors. Both backdrops build from this one table
 * (web: baked into the asset's pixels as ground-colour
 * gradients; native: two ground-colour gradient overlays),
 * so what the harness asserts here is what both paint.
 */
export const AMBIENT_GLOW_EDGE_STOPS = [
  { offset: 0, ground: 1 },
  { offset: 0.2, ground: 0.896 },
  { offset: 0.4, ground: 0.648 },
  { offset: 0.6, ground: 0.352 },
  { offset: 0.8, ground: 0.104 },
  { offset: 1, ground: 0 },
] as const;

/** Ground/erase alpha at a fade-run fraction (piecewise-
 *  linear over AMBIENT_GLOW_EDGE_STOPS; clamped outside). */
export function glowEdgeGroundAt(fraction: number): number {
  const stops = AMBIENT_GLOW_EDGE_STOPS;
  if (fraction <= stops[0].offset) return stops[0].ground;
  for (let i = 1; i < stops.length; i += 1) {
    if (fraction <= stops[i].offset) {
      const a = stops[i - 1];
      const b = stops[i];
      const t = (fraction - a.offset) / (b.offset - a.offset);
      return a.ground + (b.ground - a.ground) * t;
    }
  }
  return stops[stops.length - 1].ground;
}

/**
 * The fade runs (SW v148): every run is the halo itself —
 * AMBIENT_GLOW_HALO_PX. On each axis the visibility factor is
 * 1 at the thumbnail's edge and falls along
 * AMBIENT_GLOW_EDGE_STOPS to exactly 0 at the halo's outer
 * edge, the same distance in all four directions, so the
 * aura's falloff is uniform around the thumbnail and no
 * direction can show a longer tail or a straighter cut than
 * another. (The v142–v144 per-axis runs below — a short top,
 * a long bottom tail through the card body — were part of
 * the rejected card-frame design and are kept only as
 * archaeology for the older suites.)
 */
export const AMBIENT_GLOW_EDGE_RUN_X_FRACTION = 0.22;
export const AMBIENT_GLOW_EDGE_RUN_TOP_PX = 96;
export const AMBIENT_GLOW_EDGE_RUN_BOTTOM_FRACTION = 0.36;

/**
 * The lightness bound (SW v144): the web glow asset is baked
 * with this much WHITE mixed over the blurred thumbnail, and
 * the native glow image renders at AMBIENT_GLOW_NATIVE_OPACITY
 * over the page ground — two forms of the same bound. Either
 * way the glow's darkest possible pixel sits far above the
 * mid-tones, so on the light grounds the aura reads as a soft
 * light halo, never a dark shadow.
 */
export const AMBIENT_GLOW_WASH_ALPHA = 0.4;
export const AMBIENT_GLOW_NATIVE_OPACITY = 0.65;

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
