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
 *
 * SUPERSEDED SW v152: the halo geometry was rejected on the
 * user's phone (the next card's glow painted over the
 * previous card's meta row). Kept exported for the older
 * verify suites' archaeology; nothing paints from it now —
 * the live geometry is AMBIENT_BLEED_* (the v152 section).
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
 * LEGACY (SW v142–v148): the body calm — the card body
 * painted the theme surface at this alpha over the glow.
 * SUPERSEDED SW v152: the body is FULLY OPAQUE and the glow
 * never reaches it (the v152 geometry law above); the
 * shield approach itself was the four-round failure. Kept
 * exported for the older suites' archaeology.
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

/**
 * SW v152 — "FEED CINEMATICS" (user-approved Variant A,
 * 5 Dec 2026; spec + mocks in
 * hidden_files/research-2026-12-05-ambient-and-player.md).
 *
 * The v148 halo is superseded. Four rounds (v135 wash, v140
 * field, v142/v144 image glow, v148 halo) all failed the
 * same way: colour painted INTO the text zone, then an
 * attempt to shield the text from it — worst of all v148,
 * whose 72 px halo let the NEXT card's glow box paint over
 * the PREVIOUS card's channel/views row on the native paint
 * order (the web acceptance probe checked stacking on the
 * wrong platform). The v152 law is L2 from the research:
 * the glow lives only where there is no text, and reaches
 * zero before any glyph — by GEOMETRY, not by shielding.
 *
 * SOURCE — a colour FIELD, never a picture (research L1):
 * the thumbnail is box-averaged into a 10×6 grid of dominant
 * colours (YouTube's cinematics recipe: a tiny colour grid,
 * ~110×75 for a full player; 10×6 is the recreation-proven
 * ratio for a card), each cell saturation-capped and
 * lightened toward white. No image structure — no faces, no
 * banner text, no dark shapes — can survive into the glow;
 * what surrounds the thumbnail is pure colour.
 *
 * GEOMETRY — the bleed is confined to text-free strips:
 * - above the thumbnail: 26 px. Cards sit 16 px apart
 *   (marginBottom spacing.lg), so the crown reaches
 *   26 − 16 = 10 px into the previous card's body — whose
 *   bottom padding is 12 px (spacing.md) and whose last
 *   glyph (the meta row) ends 12 px above the body bottom.
 *   The crown dissolves inside dead padding, 2 px short of
 *   any glyph, at ≤ ~16% of peak strength.
 * - below the thumbnail: 14 px with a HARD ZERO. The card
 *   body's own top padding is 12 px; the fade's visibility
 *   is ≤ ~6% of peak by 12 px and exactly 0 at 14 px, and
 *   the body below the padding strip is FULLY OPAQUE, so
 *   the tail is both dissolved and covered before the title.
 * - sides (grid/TV only): 20 px into the gutter, zero at
 *   its end; full-bleed phone cards bleed 0 (the halo runs
 *   off the screen edge, as the mock's does).
 * - peak composite strength at the thumbnail's edge: 0.50
 *   (Variant A, as mocked — variant B's 0.68 was offered
 *   and not chosen).
 *
 * The falloff per axis is a smoothstep (zero slope at both
 * ends — no Mach band, no slope break for a scroll position
 * to expose). The two axes compose multiplicatively: the
 * horizontal axis carries the plain visibility, the vertical
 * axis carries the peak factor, so at the thumbnail's edge
 * the composite is exactly AMBIENT_FIELD_PEAK and inside
 * the thumbnail's box (covered by the thumbnail itself) it
 * is uniformly the peak.
 */
export const AMBIENT_FIELD_GRID_W = 10;
export const AMBIENT_FIELD_GRID_H = 6;
/** HSV saturation cap for every field cell (research §3). */
export const AMBIENT_FIELD_SATURATION_CAP = 0.6;
/** Mix toward white applied to every field cell (0.42). */
export const AMBIENT_FIELD_LIGHTEN = 0.42;
/** Peak composite strength at the thumbnail's edge. */
export const AMBIENT_FIELD_PEAK = 0.5;
/** Bleed above the thumbnail (px) — see the geometry law. */
export const AMBIENT_BLEED_TOP_PX = 26;
/** Bleed below the thumbnail (px), hard zero at its end. */
export const AMBIENT_BLEED_BOTTOM_PX = 14;
/** Side bleed into grid gutters (px); 0 on full-bleed cards. */
export const AMBIENT_BLEED_SIDE_PX = 20;

export interface AmbientField {
  /** GRID_W × GRID_H field-mapped cell colours, row-major. */
  cells: Rgb[];
  /** Mean of the cells — the native backdrop's single colour
   *  (a phone-width native layer cannot economically paint a
   *  60-cell field; the average over the same falloff is the
   *  honest native form of the same field). */
  average: Rgb;
}

/** The classic smoothstep on [0,1]: zero slope at both ends. */
export function smoothstep01(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function rgbToHsv(rgb: Rgb): { h: number; s: number; v: number } {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToRgb(h: number, s: number, v: number): Rgb {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return { r: clamp255((r + m) * 255), g: clamp255((g + m) * 255), b: clamp255((b + m) * 255) };
}

/**
 * The field mapping for one colour: cap HSV saturation at
 * AMBIENT_FIELD_SATURATION_CAP (hue and value untouched, so
 * the colour stays TRUE — blue stays blue, gold stays gold),
 * then mix AMBIENT_FIELD_LIGHTEN toward white. The result is
 * a pastel whose darkest form is bounded: over the light
 * grounds it can only read as a soft light aura, never a
 * shadow (the user's standing rule since v142).
 */
export function fieldColourFor(rgb: Rgb): Rgb {
  const { h, s, v } = rgbToHsv(rgb);
  const capped = hsvToRgb(h, Math.min(s, AMBIENT_FIELD_SATURATION_CAP), v);
  return {
    r: clamp255(capped.r + (255 - capped.r) * AMBIENT_FIELD_LIGHTEN),
    g: clamp255(capped.g + (255 - capped.g) * AMBIENT_FIELD_LIGHTEN),
    b: clamp255(capped.b + (255 - capped.b) * AMBIENT_FIELD_LIGHTEN),
  };
}

/**
 * Box-average an RGBA pixel buffer into the 10×6 field grid
 * and map every cell through fieldColourFor. Near-transparent
 * pixels (alpha < 125) are ignored, as in analysePixels; a
 * cell with no usable pixel takes the frame's average colour;
 * a frame with no usable pixel at all yields null. This is
 * the ONLY source the v152 glow ever paints from — the
 * averaging is what destroys the image structure (L1).
 */
export function buildFieldGrid(
  data: ArrayLike<number>,
  width: number,
  height: number,
): AmbientField | null {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return null;
  const gw = AMBIENT_FIELD_GRID_W;
  const gh = AMBIENT_FIELD_GRID_H;
  const sums = new Float64Array(gw * gh * 3);
  const counts = new Float64Array(gw * gh);
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  let total = 0;
  for (let y = 0; y < height; y += 1) {
    const cy = Math.min(gh - 1, Math.floor((y * gh) / height));
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      if (data[o + 3] < 125) continue;
      const cx = Math.min(gw - 1, Math.floor((x * gw) / width));
      const ci = cy * gw + cx;
      sums[ci * 3] += data[o];
      sums[ci * 3 + 1] += data[o + 1];
      sums[ci * 3 + 2] += data[o + 2];
      counts[ci] += 1;
      totalR += data[o];
      totalG += data[o + 1];
      totalB += data[o + 2];
      total += 1;
    }
  }
  if (total === 0) return null;
  const frameAvg: Rgb = {
    r: clamp255(totalR / total),
    g: clamp255(totalG / total),
    b: clamp255(totalB / total),
  };
  const cells: Rgb[] = [];
  let accR = 0;
  let accG = 0;
  let accB = 0;
  for (let i = 0; i < gw * gh; i += 1) {
    const raw: Rgb =
      counts[i] > 0
        ? {
            r: clamp255(sums[i * 3] / counts[i]),
            g: clamp255(sums[i * 3 + 1] / counts[i]),
            b: clamp255(sums[i * 3 + 2] / counts[i]),
          }
        : frameAvg;
    const mapped = fieldColourFor(raw);
    cells.push(mapped);
    accR += mapped.r;
    accG += mapped.g;
    accB += mapped.b;
  }
  return {
    cells,
    average: {
      r: clamp255(accR / cells.length),
      g: clamp255(accG / cells.length),
      b: clamp255(accB / cells.length),
    },
  };
}

/**
 * The field's visibility at `distancePx` out from the
 * thumbnail's edge along a fade run of `runPx`: 1 at the
 * edge, falling along the smoothstep to EXACTLY 0 at the
 * run's end (and 0 everywhere beyond it).
 */
export function fieldFalloffAt(distancePx: number, runPx: number): number {
  if (runPx <= 0) return 0;
  if (distancePx <= 0) return 1;
  if (distancePx >= runPx) return 0;
  return 1 - smoothstep01(distancePx / runPx);
}

/**
 * Ground alpha to paint OVER the field at fade fraction t
 * (0 at the thumbnail's edge, 1 at the bleed's outer edge)
 * along one axis. The horizontal axis carries the plain
 * visibility (ground = the smoothstep itself: no ground at
 * the edge, full ground at the end); the vertical axis
 * carries the peak factor (ground = 1 − PEAK·visibility), so
 * the two axes' sequential ground paints compose to a field
 * strength of exactly AMBIENT_FIELD_PEAK · visX · visY —
 * the peak at the thumbnail's edge, zero at every outer
 * edge, the product the approved mock was composited with.
 */
export function fieldRunGroundAt(t: number, peakAxis: boolean): number {
  const s = smoothstep01(t);
  return peakAxis ? 1 - AMBIENT_FIELD_PEAK * (1 - s) : s;
}

/** Sample fractions shared by both platforms' fade stops. */
export const AMBIENT_FIELD_RUN_FRACTIONS = [0, 0.2, 0.4, 0.6, 0.8, 1] as const;

/** Gradient stops for one fade run, from the thumbnail's edge
 *  (offset 0) to the bleed's outer edge (offset 1). */
export function fieldRunStops(peakAxis: boolean): { offset: number; ground: number }[] {
  return AMBIENT_FIELD_RUN_FRACTIONS.map((t) => ({
    offset: t,
    ground: fieldRunGroundAt(t, peakAxis),
  }));
}

/**
 * Gradient stops across a WHOLE glow box for one axis (the
 * native backdrop's SVG overlays): offset is the fraction
 * across the box, ground the ground alpha to paint there.
 * The near run occupies runNearPx at the box's start, the
 * far run runFarPx at its end; between the runs the alpha
 * holds at its thumbnail-edge value (0 on the plain axis,
 * 1 − PEAK on the peak axis) — the plateau the thumbnail
 * itself covers. A zero run paints nothing (all-clear stops).
 */
export function fieldBoxStops(
  runNearPx: number,
  runFarPx: number,
  boxPx: number,
  peakAxis: boolean,
): { offset: number; ground: number }[] {
  if (boxPx <= 0) return [{ offset: 0, ground: 1 }, { offset: 1, ground: 1 }];
  if (runNearPx <= 0 && runFarPx <= 0) {
    return [
      { offset: 0, ground: 0 },
      { offset: 1, ground: 0 },
    ];
  }
  const nearFrac = Math.min(0.5, Math.max(0, runNearPx) / boxPx);
  const farFrac = Math.min(0.5, Math.max(0, runFarPx) / boxPx);
  const stops: { offset: number; ground: number }[] = [];
  // Near run: box offset 0 is the bleed's outer edge (t = 1,
  // full ground); offset nearFrac is the thumbnail's edge
  // (t = 0).
  for (const t of AMBIENT_FIELD_RUN_FRACTIONS) {
    stops.push({ offset: nearFrac * (1 - t), ground: fieldRunGroundAt(t, peakAxis) });
  }
  // Far run, mirrored: offset 1 − farFrac is the thumbnail's
  // far edge (t = 0); offset 1 is the outer edge (t = 1).
  for (const t of AMBIENT_FIELD_RUN_FRACTIONS) {
    stops.push({ offset: 1 - farFrac * (1 - t), ground: fieldRunGroundAt(t, peakAxis) });
  }
  return stops.sort((a, b) => a.offset - b.offset);
}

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
 * LEGACY lightness bounds (SW v144): the web glow asset was
 * baked with this much WHITE mixed over the blurred
 * thumbnail, and the native glow image rendered at
 * AMBIENT_GLOW_NATIVE_OPACITY over the page ground.
 * SUPERSEDED SW v152: the bound now lives in the field
 * mapping itself (AMBIENT_FIELD_SATURATION_CAP +
 * AMBIENT_FIELD_LIGHTEN in fieldColourFor). Kept exported
 * for the older suites' archaeology.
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
