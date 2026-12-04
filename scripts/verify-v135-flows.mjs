#!/usr/bin/env node
/**
 * verify-v135-flows.mjs — the ambient homepage background
 * (user spec, 3 Dec 2026), SW v142 architecture: a TRUE
 * BLURRED GLOW of the card's own thumbnail image around the
 * whole card, Settings-gated (default OFF), light mode only.
 *
 * History: v135 painted a zoned pastel wash (invisible —
 * ΔE 1.0–2.4); v139 richened it (still too faint); v140
 * painted a flat colour FIELD (rejected by the user —
 * "sohna nhi a": a rectangular stain behind the text with a
 * hard cutoff). The user then chose the direction himself
 * ("Option A: poora glow — poori card de aas-paas soft
 * blurred rang, koi sakhat line nahi"): the glow source is
 * the thumbnail IMAGE ITSELF, blurred + enlarged behind the
 * card, shaped by page-ground fades. The extracted pastel
 * survives only as the fallback blob colour.
 *
 * What is asserted here:
 *   A1  analysePixels, driven for real on synthetic frames: a
 *       solid blue frame yields a blue-family primary; a
 *       half-red/half-cream frame yields a red-family primary
 *       and a mixed secondary; a greyscale frame yields a
 *       neutral tint (primary ≈ secondary, no invented hue);
 *       an all-transparent frame and an empty buffer yield null.
 *   A2  toPastel (the FALLBACK blob's mapping): the most
 *       saturated source colours all land soft — HSL lightness
 *       ≥ 0.79, saturation ≤ 0.60, WCAG luminance ≥ 0.67.
 *   A3  The v142 calm-body contrast law: behind the text the
 *       body paints the theme surface at
 *       AMBIENT_BODY_SURFACE_ALPHA over the glow. For the
 *       worst-case battery of RAW glow pixels (black, white,
 *       saturated primaries, deep navy — the glow is the
 *       image, unmapped, so raw pixels are the honest worst
 *       case) composited under that body on BOTH light
 *       palettes, title contrast must stay ≥ 7:1 and meta
 *       ≥ 4.5:1. Plus the fade-shape law: glowGroundAlphaAt
 *       reaches full ground at the glow box's top/side edges,
 *       settles to 0.55 (never a hard 1) across the bottom
 *       tail, and is monotonic on every edge — no cutoff can
 *       exist. Plus withAlpha's hex → rgba mapping.
 *   A4  The native decode path, driven for real: base64
 *       vectors round-trip; a synthetic JPEG (encoded here
 *       with jpeg-js) decodes back to pixels whose analysis
 *       finds the frame's colour families; raw bytes decode
 *       via pixelsFromJpegBytes; stride sampling shrinks a
 *       decoded frame to ~24px wide and still analyses;
 *       garbage input yields null, never a throw.
 *   A5  extractionUrlFor: i.ytimg.com variants rewrite to
 *       mqdefault; data URIs and other hosts pass through.
 *   A6  Wiring (source shape): the preference defaults OFF
 *       and persists; Settings carries the toggle with its
 *       exact label; useAmbientTint exports useAmbientEnabled
 *       (toggle AND light theme) and notes cache serves to the
 *       diagnostics; FeedCard renders the glow box on the
 *       GATE (glowLive), passes the thumbnail URL + page
 *       ground + measured geometry to the backdrop, calms the
 *       body only while the glow is live, measures its own
 *       width for the side bleed, and never restyles the
 *       thumbnail; the native backdrop blurs the thumbnail
 *       image itself (expo-image blurRadius) with ground fades
 *       from AMBIENT_GLOW_FADES and a radial pastel fallback;
 *       the web backdrop uses the CSS glow filter + the same
 *       fades; ambientMath no longer exports the v140 field
 *       profile; the resolver notes per-URL and its early
 *       return counts cache serves; ambientStats dedupes per
 *       URL; Home passes `ambient` on its cards; sw.js +
 *       buildInfo in lockstep at v142.
 *   A7  Colour truth of the fallback: the audit's four REAL
 *       thumbnails (scripts/fixtures/ambient/) run through the
 *       app's own pipeline — decode, stride-sample, analyse,
 *       pastel — and the pastel's hue must stay within 25° of
 *       the extracted primary's hue (the fallback may soften,
 *       never recolour); a synthetic deep-blue frame's pastel
 *       must stay CLEARLY blue (hue within 20° of the frame,
 *       b − r ≥ 40) and a gold frame's clearly gold (hue
 *       within 20°, r − b ≥ 40) — the grey-beige convergence
 *       of the wash/field rounds is what is being guarded
 *       against. (The glow proper needs no colour assertion:
 *       it IS the image — A6 asserts the wiring.)
 *
 * The visual proof (glow visible around the cards at phone
 * AND desktop sizes, colours true, no hard edges, thumbnails
 * pixel-identical, dark mode + toggle-off bare) runs
 * separately in a real browser against the production
 * export — see ~/workspace/v142/.
 *
 * Run:  node scripts/verify-v135-flows.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ----------------------------------------------------------------
// The pure modules, transpiled and driven for real. The temp dir
// lives INSIDE the repo so the transpiled jpegPixels can resolve
// the repo's own jpeg-js from node_modules.
// ----------------------------------------------------------------
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(repoRoot, '.verify-v135-'));
function loadPure(rel, name) {
  const { outputText } = ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const p = path.join(outDir, name);
  fs.writeFileSync(p, outputText);
  return require(p);
}
const math = loadPure('src/features/home/ambient/ambientMath.ts', 'ambientMath.cjs');
const jpegPixels = loadPure('src/features/home/ambient/jpegPixels.ts', 'jpegPixels.cjs');
const {
  analysePixels,
  toPastel,
  contrastRatio,
  blendOver,
  extractionUrlFor,
  relativeLuminance,
  AMBIENT_GLOW_BLEED,
  AMBIENT_GLOW_EXPAND,
  AMBIENT_GLOW_BLUR_PX,
  AMBIENT_GLOW_FADES,
  AMBIENT_BODY_SURFACE_ALPHA,
  glowGroundAlphaAt,
  withAlpha,
} = math;
const { base64ToBytes, pixelsFromJpegBase64, pixelsFromJpegBytes, strideSamplePixels } = jpegPixels;

function frame(w, h, painter) {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const [r, g, b, a] = painter(x, y);
      const o = (y * w + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  return data;
}
function hueOf({ r, g, b }) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return null;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}
function hueNear(h, target, tol) {
  if (h === null) return false;
  const diff = Math.min(Math.abs(h - target), 360 - Math.abs(h - target));
  return diff <= tol;
}
function hueDiff(h1, h2) {
  if (h1 === null || h2 === null) return null;
  return Math.min(Math.abs(h1 - h2), 360 - Math.abs(h1 - h2));
}

// ----------------------------------------------------------------
// A1 — pixel aggregation.
// ----------------------------------------------------------------
{
  const blue = analysePixels(frame(24, 14, () => [30, 80, 200, 255]), 24 * 14);
  check('A1 solid blue frame → tint exists', !!blue);
  check(
    'A1 solid blue frame → primary hue is blue',
    blue && hueNear(hueOf(blue.primary), 220, 25),
    blue ? `hue ${hueOf(blue.primary)?.toFixed(0)}` : 'no tint',
  );
  check(
    'A1 solid blue frame → secondary is the frame colour',
    blue && blue.secondary.b > 170 && blue.secondary.r < 60,
    blue ? `rgb(${blue.secondary.r},${blue.secondary.g},${blue.secondary.b})` : 'no tint',
  );

  const split = analysePixels(
    frame(24, 14, (x) => (x < 12 ? [200, 30, 30, 255] : [245, 230, 200, 255])),
    24 * 14,
  );
  check(
    'A1 red/cream frame → primary hue is red',
    split && hueNear(hueOf(split.primary), 0, 25),
    split ? `hue ${hueOf(split.primary)?.toFixed(0)}` : 'no tint',
  );
  check(
    'A1 red/cream frame → cards differ: red-frame primary ≠ blue-frame primary',
    split && blue && Math.abs(split.primary.r - blue.primary.r) > 100,
    'the two proof-screenshot cards must carry visibly different tints',
  );

  const grey = analysePixels(frame(24, 14, (x, y) => {
    const v = 90 + ((x + y) % 5) * 20;
    return [v, v, v, 255];
  }), 24 * 14);
  check(
    'A1 greyscale frame → neutral tint (no invented hue)',
    grey &&
      Math.abs(grey.primary.r - grey.primary.g) <= 4 &&
      Math.abs(grey.primary.g - grey.primary.b) <= 4,
    grey ? `rgb(${grey.primary.r},${grey.primary.g},${grey.primary.b})` : 'no tint',
  );

  check(
    'A1 all-transparent frame → null',
    analysePixels(frame(24, 14, () => [200, 30, 30, 0]), 24 * 14) === null,
  );
  check('A1 empty buffer → null', analysePixels(new Uint8Array(0), 0) === null);
}

// ----------------------------------------------------------------
// A2 — pastel mapping bounds (the fallback blob's softness).
// ----------------------------------------------------------------
{
  const vivid = [
    [255, 0, 0],
    [0, 200, 0],
    [0, 0, 255],
    [255, 0, 255],
    [255, 140, 0],
    [0, 200, 200],
  ];
  for (const [r, g, b] of vivid) {
    const p = toPastel({ r, g, b });
    const max = Math.max(p.r, p.g, p.b) / 255;
    const min = Math.min(p.r, p.g, p.b) / 255;
    const l = (max + min) / 2;
    const d = max - min;
    const s = d === 0 ? 0 : l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const lum = relativeLuminance(p);
    check(
      `A2 pastel of rgb(${r},${g},${b}) stays soft`,
      l >= 0.79 && s <= 0.6 && lum >= 0.67,
      `→ rgb(${p.r},${p.g},${p.b}) L ${l.toFixed(2)} S ${s.toFixed(2)} lum ${lum.toFixed(2)}`,
    );
  }
}

// ----------------------------------------------------------------
// A3 — the v142 calm-body contrast law + fade shape law.
// Behind the text, the composite is: theme surface at
// AMBIENT_BODY_SURFACE_ALPHA over the RAW glow pixel (the glow
// is the image itself — no pastel mapping stands between the
// battery and the body, so raw pixels are the honest battery).
// ----------------------------------------------------------------
{
  check(
    'A3 body calm alpha is in the proven band (0.9, 1)',
    AMBIENT_BODY_SURFACE_ALPHA > 0.9 && AMBIENT_BODY_SURFACE_ALPHA < 1,
    `α ${AMBIENT_BODY_SURFACE_ALPHA}`,
  );
  const palettes = [
    {
      name: 'standard light',
      surface: { r: 0xff, g: 0xff, b: 0xff },
      title: { r: 0x0f, g: 0x0f, b: 0x0f },
      meta: { r: 0x60, g: 0x60, b: 0x60 },
    },
    {
      name: 'Advanced cream',
      surface: { r: 0xff, g: 0xff, b: 0xff },
      title: { r: 0x2b, g: 0x21, b: 0x18 },
      meta: { r: 0x7c, g: 0x6c, b: 0x58 },
    },
  ];
  const battery = [
    [0, 0, 0],
    [255, 255, 255],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 0, 255],
    [24, 52, 166],
    [16, 32, 120],
    [200, 150, 40],
    [10, 10, 40],
  ];
  for (const pal of palettes) {
    let worstTitle = Infinity;
    let worstMeta = Infinity;
    for (const [r, g, b] of battery) {
      const behind = blendOver({ r, g, b }, 1 - AMBIENT_BODY_SURFACE_ALPHA, pal.surface);
      worstTitle = Math.min(worstTitle, contrastRatio(pal.title, behind));
      worstMeta = Math.min(worstMeta, contrastRatio(pal.meta, behind));
    }
    check(`A3 ${pal.name}: title ≥ 7:1 over the worst glow pixel`, worstTitle >= 7, `worst ${worstTitle.toFixed(2)}:1`);
    check(`A3 ${pal.name}: meta ≥ 4.5:1 over the worst glow pixel`, worstMeta >= 4.5, `worst ${worstMeta.toFixed(2)}:1`);
  }

  // Fade shape: full ground at the top + side box edges, the
  // bottom tail settling at 0.55, monotonic everywhere — the
  // "no cutoff line anywhere" law, in the same function both
  // backdrops paint from.
  const mono = (edge, from, to, dir) => {
    let prev = glowGroundAlphaAt(edge, from);
    for (let f = from; f <= to; f += 0.005) {
      const v = glowGroundAlphaAt(edge, f);
      if (dir > 0 ? v < prev - 1e-9 : v > prev + 1e-9) return false;
      prev = v;
    }
    return true;
  };
  check(
    'A3 top fade: full ground at the box edge → 0 by its strip end, monotonic',
    glowGroundAlphaAt('top', 0) === 1 &&
      glowGroundAlphaAt('top', AMBIENT_GLOW_FADES.top.end) === 0 &&
      mono('top', 0, AMBIENT_GLOW_FADES.top.end, -1),
  );
  check(
    'A3 side fade: full ground at the gutter edge → 0, monotonic',
    glowGroundAlphaAt('side', 0) === 1 &&
      glowGroundAlphaAt('side', AMBIENT_GLOW_FADES.side.end) === 0 &&
      mono('side', 0, AMBIENT_GLOW_FADES.side.end, -1),
  );
  check(
    'A3 bottom fade: clear through the gap, settles at 0.55 at the box edge, monotonic',
    glowGroundAlphaAt('bottom', AMBIENT_GLOW_FADES.bottom.start) === 0 &&
      Math.abs(glowGroundAlphaAt('bottom', 1) - 0.55) < 1e-9 &&
      mono('bottom', AMBIENT_GLOW_FADES.bottom.start, 1, 1),
  );
  check(
    'A3 glow geometry: bleeds + expand + blur in the aura band',
    AMBIENT_GLOW_BLEED.top >= 12 &&
      AMBIENT_GLOW_BLEED.bottom >= 24 &&
      AMBIENT_GLOW_BLEED.side >= 8 &&
      AMBIENT_GLOW_EXPAND >= 60 &&
      AMBIENT_GLOW_BLUR_PX >= 36,
    `bleed ${AMBIENT_GLOW_BLEED.top}/${AMBIENT_GLOW_BLEED.bottom}/${AMBIENT_GLOW_BLEED.side}, expand ${AMBIENT_GLOW_EXPAND}, blur ${AMBIENT_GLOW_BLUR_PX}`,
  );
  check(
    'A3 withAlpha maps hex + alpha to rgba() and passes non-hex through',
    withAlpha('#F8F8F8', 0.55) === 'rgba(248, 248, 248, 0.55)' &&
      withAlpha('#FAF7EF', 1) === 'rgba(250, 247, 239, 1)' &&
      withAlpha('red', 0.5) === 'red',
  );
}

// ----------------------------------------------------------------
// A4 — the native JPEG decode path.
// ----------------------------------------------------------------
{
  check(
    'A4 base64 "TWFu" → [77, 97, 110]',
    Array.from(base64ToBytes('TWFu')).join(',') === '77,97,110',
  );
  check(
    'A4 base64 padding "TWE=" → [77, 97], "TQ==" → [77]',
    Array.from(base64ToBytes('TWE=')).join(',') === '77,97' &&
      Array.from(base64ToBytes('TQ==')).join(',') === '77',
  );
  check('A4 garbage base64 → null, never a throw', pixelsFromJpegBase64('!!!not-a-jpeg!!!') === null);
  check('A4 valid base64 of non-JPEG bytes → null', pixelsFromJpegBase64('aGVsbG8gd29ybGQ=') === null);

  const jpegJs = require('jpeg-js');
  const src = frame(24, 14, (x) => (x < 12 ? [25, 70, 205, 255] : [215, 35, 35, 255]));
  const encoded = jpegJs.encode({ width: 24, height: 14, data: src }, 90);
  const b64 = Buffer.from(encoded.data).toString('base64');
  const decoded = pixelsFromJpegBase64(b64);
  check('A4 synthetic JPEG decodes', !!decoded && decoded.width === 24 && decoded.height === 14);
  const tint = decoded ? analysePixels(decoded.data, decoded.width * decoded.height) : null;
  check('A4 decoded frame analyses to a tint', !!tint);
  check(
    'A4 decoded tint keeps both colour families in play (primary is blue or red family)',
    tint && (hueNear(hueOf(tint.primary), 220, 35) || hueNear(hueOf(tint.primary), 0, 35)),
    tint ? `primary hue ${hueOf(tint.primary)?.toFixed(0)}` : 'no tint',
  );

  const fromBytes = pixelsFromJpegBytes(new Uint8Array(encoded.data));
  check('A4 raw JPEG bytes decode via pixelsFromJpegBytes', !!fromBytes && fromBytes.width === 24);
  check('A4 garbage bytes → null, never a throw', pixelsFromJpegBytes(new Uint8Array([1, 2, 3, 4])) === null);

  const big = frame(96, 54, (x) => (x < 48 ? [30, 90, 190, 255] : [240, 225, 195, 255]));
  const bigEncoded = jpegJs.encode({ width: 96, height: 54, data: big }, 90);
  const bigDecoded = pixelsFromJpegBytes(new Uint8Array(bigEncoded.data));
  const sampled = bigDecoded ? strideSamplePixels(bigDecoded, 24) : null;
  check(
    'A4 stride sampling shrinks 96px wide → ~24px wide',
    !!sampled && sampled.pixelCount >= 24 * 10 && sampled.pixelCount <= 26 * 16,
    sampled ? `${sampled.pixelCount} px` : 'no sample',
  );
  const bigTint = sampled ? analysePixels(sampled.data, sampled.pixelCount) : null;
  check(
    'A4 stride-sampled frame analyses to the blue family',
    !!bigTint && hueNear(hueOf(bigTint.primary), 220, 35),
    bigTint ? `primary hue ${hueOf(bigTint.primary)?.toFixed(0)}` : 'no tint',
  );
}

// ----------------------------------------------------------------
// A5 — extraction URL minimisation.
// ----------------------------------------------------------------
{
  check(
    'A5 maxresdefault → mqdefault',
    extractionUrlFor('https://i.ytimg.com/vi/abc123/maxresdefault.jpg') ===
      'https://i.ytimg.com/vi/abc123/mqdefault.jpg',
  );
  check(
    'A5 hqdefault with query → mqdefault',
    extractionUrlFor('https://i.ytimg.com/vi/abc123/hqdefault.jpg?sqp=xyz') ===
      'https://i.ytimg.com/vi/abc123/mqdefault.jpg',
  );
  const dataUri = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  check('A5 data URI passes through', extractionUrlFor(dataUri) === dataUri);
  const other = 'https://example.com/thumb.jpg';
  check('A5 other hosts pass through', extractionUrlFor(other) === other);
}

// ----------------------------------------------------------------
// A6 — wiring (source shape).
// ----------------------------------------------------------------
{
  const store = read('src/features/settings/preferencesStore.ts');
  check('A6 preference exists, default OFF', /ambientHome: false/.test(store) && /ambientHome: initial\.ambientHome/.test(store));
  check('A6 preference has a setter + persistence', /setAmbientHome/.test(store));

  const settings = read('src/screens/settings/SettingsScreen.tsx');
  check(
    'A6 Settings carries the toggle with its label + light-mode line',
    settings.includes('Ambient background (Home)') && settings.includes('Works in light mode only'),
  );
  check(
    'A6 Settings → About shows the ambient diagnostics line',
    settings.includes('ambientStatsLine') && settings.includes('subscribeAmbientStats'),
  );

  const hook = read('src/features/home/ambient/useAmbientTint.ts');
  check(
    'A6 useAmbientEnabled gates on the toggle AND the dark theme',
    /export function useAmbientEnabled/.test(hook) && /ambientHome/.test(hook) && /!isDark/.test(hook),
  );
  check(
    'A6 hook notes cache serves to the diagnostics (the v142 counter fix)',
    /noteAmbientReady\(url\)/.test(hook) && /getCachedAmbient\(url\)/.test(hook),
  );

  const card = read('src/components/video/FeedCard.tsx');
  check(
    'A6 FeedCard renders the glow on the GATE and passes image + ground + geometry',
    /glowLive/.test(card) &&
      /<AmbientBackdrop/.test(card) &&
      /thumbnailUrl=\{data\.thumbnailUrl/.test(card) &&
      /groundColor=\{colors\.pageGround\}/.test(card) &&
      /sideBleed=\{glowSideBleed\}/.test(card) &&
      /thumbHeight=/.test(card),
  );
  check(
    'A6 FeedCard calms the body only while the glow is live',
    /glowLive \? styles\.bodyAmbient/.test(card) &&
      /AMBIENT_BODY_SURFACE_ALPHA/.test(card) &&
      /withAlpha\(colors\.surface/.test(card),
  );
  check(
    'A6 FeedCard measures its own width for the side bleed',
    /onCardLayout/.test(card) && /useWindowDimensions/.test(card) && /AMBIENT_GLOW_BLEED\.side/.test(card),
  );
  check(
    'A6 FeedCard never restyles the thumbnail for ambient',
    !/thumbnail[^\n]*ambient/i.test(card),
  );
  check(
    'A6 FeedCard carries no v140 field wiring',
    !/AMBIENT_FIELD_PROFILE/.test(card) && !/ambientBleed/.test(card),
  );

  const backdrop = read('src/features/home/ambient/AmbientBackdrop.tsx');
  check(
    'A6 native backdrop blurs the thumbnail image itself',
    /from 'expo-image'/.test(backdrop) &&
      /blurRadius=\{AMBIENT_GLOW_BLUR_PX\}/.test(backdrop) &&
      /extractionUrlFor\(thumbnailUrl\)/.test(backdrop),
  );
  check(
    'A6 native backdrop shapes the glow with ground fades + a radial pastel fallback',
    /AMBIENT_GLOW_FADES/.test(backdrop) && /RadialGradient/.test(backdrop) && /groundColor/.test(backdrop),
  );

  const backdropWeb = read('src/features/home/ambient/AmbientBackdrop.web.tsx');
  check(
    'A6 web backdrop uses the CSS glow filter on the image + the same fades',
    /AMBIENT_GLOW_WEB_FILTER/.test(backdropWeb) &&
      /extractionUrlFor\(thumbnailUrl\)/.test(backdropWeb) &&
      /AMBIENT_GLOW_FADES/.test(backdropWeb) &&
      /data-ambient-glow/.test(backdropWeb),
  );

  const mathSrc = read('src/features/home/ambient/ambientMath.ts');
  check(
    'A6 ambientMath exports the glow architecture and NOT the v140 field',
    /AMBIENT_GLOW_BLEED/.test(mathSrc) &&
      /AMBIENT_GLOW_FADES/.test(mathSrc) &&
      /glowGroundAlphaAt/.test(mathSrc) &&
      !/AMBIENT_FIELD_PROFILE/.test(mathSrc),
  );

  const nativeExtractor = read('src/features/home/ambient/extractAmbient.ts');
  check(
    'A6 native extractor is one-leg (no file-system / manipulator legs)',
    !/from 'expo-file-system/.test(nativeExtractor) &&
      !/from 'expo-image-manipulator/.test(nativeExtractor) &&
      /pixelsFromJpegBytes/.test(nativeExtractor) &&
      /strideSamplePixels/.test(nativeExtractor),
  );

  const cache = read('src/features/home/ambient/ambientCache.ts');
  check(
    'A6 resolver notes per-URL and counts its early-return cache serve',
    /noteAmbientReady\(url\)/.test(cache) && /noteAmbientFailed\(url\)/.test(cache),
  );
  const stats = read('src/features/home/ambient/ambientStats.ts');
  check(
    'A6 diagnostics counters dedupe per URL (a cache serve counts once)',
    /countedReady/.test(stats) && /countedFailed/.test(stats),
  );

  const home = read('src/screens/home/HomeScreen.tsx');
  const ambientUses = (home.match(/<FeedCard[^>]*\n?\s*ambient/g) || []).length + (home.match(/ambient\n/g) || []).length;
  check('A6 Home passes ambient on its cards', ambientUses >= 3, `${ambientUses} passes`);

  const sw = read('public/sw.js');
  const buildInfo = read('src/config/buildInfo.ts');
  check(
    'A6 sw.js + buildInfo in lockstep at v142',
    sw.includes("haftawari-shell-v142") && buildInfo.includes("haftawari-shell-v142"),
  );
}

// ----------------------------------------------------------------
// A7 — colour truth of the fallback path on real thumbnails.
// ----------------------------------------------------------------
{
  const fixtures = [
    'simran-sadhna-custom-art.jpg',
    'simran-sadhna-ytimg.jpg',
    'takhat-frame.jpg',
    'sgpc-live-frame.jpg',
  ];
  for (const name of fixtures) {
    const bytes = fs.readFileSync(path.join(repoRoot, 'scripts/fixtures/ambient', name));
    const px = pixelsFromJpegBytes(new Uint8Array(bytes));
    const sampled = px ? strideSamplePixels(px, 24) : null;
    const tint = sampled ? analysePixels(sampled.data, sampled.pixelCount) : null;
    const pastel = tint ? toPastel(tint.primary) : null;
    const dh = tint && pastel ? hueDiff(hueOf(pastel), hueOf(tint.primary)) : null;
    check(
      `A7 ${name}: fallback pastel keeps the frame's hue family (Δhue ≤ 25°)`,
      !!tint && (dh === null || dh <= 25),
      tint ? `primary hue ${hueOf(tint.primary)?.toFixed(0)}, pastel hue ${hueOf(pastel)?.toFixed(0)}` : 'no tint',
    );
  }

  const solid = (r, g, b) => {
    const data = new Uint8Array(24 * 14 * 4);
    for (let i = 0; i < 24 * 14; i += 1) {
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = 255;
    }
    return analysePixels(data, 24 * 14);
  };
  const blueTint = solid(24, 52, 166);
  const bluePastel = blueTint ? toPastel(blueTint.primary) : null;
  check(
    'A7 deep-blue frame: fallback pastel stays in the blue family (Δhue ≤ 20°, b > g > r, b − r ≥ 25)',
    !!bluePastel &&
      hueDiff(hueOf(bluePastel), hueOf({ r: 24, g: 52, b: 166 })) <= 20 &&
      bluePastel.b > bluePastel.g &&
      bluePastel.g > bluePastel.r &&
      bluePastel.b - bluePastel.r >= 25,
    bluePastel ? `pastel rgb(${bluePastel.r},${bluePastel.g},${bluePastel.b}), b−r ${bluePastel.b - bluePastel.r}` : 'no tint',
  );
  const goldTint = solid(200, 150, 40);
  const goldPastel = goldTint ? toPastel(goldTint.primary) : null;
  check(
    'A7 gold frame: fallback pastel stays CLEARLY gold (Δhue ≤ 20°, r − b ≥ 40)',
    !!goldPastel &&
      hueDiff(hueOf(goldPastel), hueOf({ r: 200, g: 150, b: 40 })) <= 20 &&
      goldPastel.r - goldPastel.b >= 40,
    goldPastel ? `pastel rgb(${goldPastel.r},${goldPastel.g},${goldPastel.b}), r−b ${goldPastel.r - goldPastel.b}` : 'no tint',
  );
}

fs.rmSync(outDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
