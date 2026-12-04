#!/usr/bin/env node
/**
 * verify-v135-flows.mjs — the ambient homepage background
 * (user spec, 3 Dec 2026): a per-card pastel tint extracted
 * from the card's own thumbnail, Settings-gated (default OFF),
 * light mode only.
 *
 * What is asserted here:
 *   A1  analysePixels, driven for real on synthetic frames: a
 *       solid blue frame yields a blue-family primary; a
 *       half-red/half-cream frame yields a red-family primary
 *       and a mixed secondary; a greyscale frame yields a
 *       neutral tint (primary ≈ secondary, no invented hue);
 *       an all-transparent frame and an empty buffer yield null.
 *   A2  toPastel: the most saturated source colours (pure red /
 *       green / blue / magenta) all land with HSL lightness
 *       ≥ 0.79, saturation ≤ 0.60 and WCAG relative luminance
 *       ≥ 0.67 — a rich but soft pastel, never neon (SW v140
 *       retune: mix 0.30, saturation cap 0.55, HSL lightness
 *       floor 0.80, luminance floor 0.68; the final saturation
 *       is measured AFTER the luminance lift, whose mix toward
 *       white can re-raise HSL saturation at high lightness —
 *       the luminance floor is the binding softness guard).
 *   A3  Readability budget, measured with the REAL field
 *       profile (SW v140): for four phone geometries (412/360px
 *       × 1/2-line titles) the title and meta band fractions are
 *       derived from the card's actual layout constants, the
 *       profile's peak alpha inside each band is sampled from
 *       AMBIENT_FIELD_PROFILE itself, and for the worst-case
 *       colours the pastel blended over each light theme's page
 *       ground at those alphas must keep WCAG contrast ≥ 7 for
 *       the title text (#0F0F0F standard / #2A2019 cream) and
 *       ≥ 4.5 for the channel/meta text (#606060 / #7C6C58).
 *       The exported zone caps must equal the profile's derived
 *       band maxima (0.68 title / 0.12 meta).
 *   A4  The native decode path, driven for real: base64 vectors
 *       round-trip; a synthetic JPEG (encoded here with
 *       jpeg-js) decodes back to pixels whose analysis finds
 *       the frame's colour families; raw bytes decode via
 *       pixelsFromJpegBytes; stride sampling shrinks a decoded
 *       frame to ~24px wide and still analyses; garbage input
 *       yields null, never a throw.
 *   A5  extractionUrlFor: i.ytimg.com variants rewrite to
 *       mqdefault; data URIs and other hosts pass through.
 *   A6  Wiring (source shape): the preference defaults OFF and
 *       persists; Settings carries the toggle with its exact
 *       label; useAmbientTint gates on the toggle AND the dark
 *       theme; FeedCard renders the backdrop only with a tint
 *       and makes the body transparent only then (toggle OFF =
 *       the v134 tree); Home passes `ambient` on its cards;
 *       sw.js + buildInfo in lockstep at v140. SW v140 wiring:
 *       ONE continuous field — the backdrop's linear gradient
 *       is built from AMBIENT_FIELD_PROFILE and the separate
 *       body-wash component is gone; the native extractor no
 *       longer touches expo-file-system or expo-image-manipulator;
 *       the resolver feeds the ambient diagnostics counters and
 *       Settings → About shows them.
 *   A7  Visibility floor (SW v140): the audit's four REAL
 *       thumbnails (scripts/fixtures/ambient/) run through the
 *       app's own pipeline — decode, stride-sample, analyse,
 *       pastel — and the composite at the title band's MEDIAN
 *       profile alpha (412px 2-line geometry) over the plain
 *       white body must land at ΔE ≥ 7 (CIE76), with the hero
 *       art and the SGPC frame at ≥ 8; a synthetic deep-blue
 *       frame (the SGPC live graphic's family) must reach
 *       ΔE ≥ 8.5 with a clearly blue composite (b − r ≥ 12),
 *       and its crown composite in the inter-card gap must
 *       reach ΔE ≥ 10 against the page ground. The v135 build
 *       measured ΔE 1.0–2.4 here and v139 6.0–7.0 — both read
 *       as absent or a whisper on the user's phone.
 *
 * The visual proof (two differently-tinted cards, thumbnails
 * pixel-identical, dark mode bare, toggle-off identical) runs
 * separately in a real browser against the production export —
 * see ~/workspace/v135/.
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
  AMBIENT_FIELD_PROFILE,
  ambientFieldAlphaAt,
  AMBIENT_TITLE_ZONE_MAX_ALPHA,
  AMBIENT_META_ZONE_MAX_ALPHA,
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
// A2 — pastel mapping bounds (SW v140 tuning).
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
// A3 — readability budget with the REAL field profile (SW v140).
// The blend surface is each theme's page ground — that is what
// actually sits behind the card (the body gives up its opaque
// surface when a tint is live). Band fractions are derived
// from the card's real layout constants (bleed −6/+22 around
// thumbnail 16:9 + body 12 + title + 10 + 40 + 12) for four
// phone geometries, and the alphas asserted against are the
// profile's own peak inside each geometry's actual bands —
// not a flat zone assumption.
// ----------------------------------------------------------------
const GEOMETRY = (width, titleLines) => {
  const thumb = (width * 9) / 16;
  const body = 12 + titleLines * 22 + 10 + 40 + 12;
  const bleed = 6 + thumb + body + 22;
  const y = (px) => (6 + px) / bleed;
  return {
    name: `${width}px/${titleLines}-line`,
    titleBand: [y(thumb + 12), y(thumb + 12 + titleLines * 22)],
    metaBand: [y(thumb + 12 + titleLines * 22 + 10), y(thumb + 12 + titleLines * 22 + 10 + 40)],
  };
};
const GEOMETRIES = [GEOMETRY(412, 2), GEOMETRY(412, 1), GEOMETRY(360, 2), GEOMETRY(360, 1)];
const bandPeak = ([a, b]) => {
  let m = 0;
  for (let f = a; f <= b; f += 0.001) m = Math.max(m, ambientFieldAlphaAt(f));
  return m;
};
{
  // The exported zone caps must be the profile's derived maxima.
  const derivedTitle = Math.max(...GEOMETRIES.map((g) => bandPeak(g.titleBand)));
  const derivedMeta = Math.max(...GEOMETRIES.map((g) => bandPeak(g.metaBand)));
  check(
    'A3 zone caps equal the profile-derived band maxima',
    Math.abs(derivedTitle - AMBIENT_TITLE_ZONE_MAX_ALPHA) < 0.011 &&
      Math.abs(derivedMeta - AMBIENT_META_ZONE_MAX_ALPHA) < 0.011,
    `derived title ${derivedTitle.toFixed(2)} / meta ${derivedMeta.toFixed(2)}`,
  );
  check(
    'A3 profile shape: crown strong, meta deep in the fade, tail ends at 0',
    ambientFieldAlphaAt(0) >= 0.85 &&
      ambientFieldAlphaAt(0.633) >= 0.6 &&
      AMBIENT_META_ZONE_MAX_ALPHA <= 0.13 &&
      ambientFieldAlphaAt(1) === 0,
    `crown ${ambientFieldAlphaAt(0).toFixed(2)}, boundary ${ambientFieldAlphaAt(0.633).toFixed(2)}`,
  );

  const surfaces = [
    { name: 'standard light', surface: { r: 0xf8, g: 0xf8, b: 0xf8 }, title: { r: 0x0f, g: 0x0f, b: 0x0f }, meta: { r: 0x60, g: 0x60, b: 0x60 } },
    { name: 'cream', surface: { r: 0xfa, g: 0xf7, b: 0xef }, title: { r: 0x2a, g: 0x20, b: 0x19 }, meta: { r: 0x7c, g: 0x6c, b: 0x58 } },
    { name: 'plain white', surface: { r: 255, g: 255, b: 255 }, title: { r: 0x0f, g: 0x0f, b: 0x0f }, meta: { r: 0x60, g: 0x60, b: 0x60 } },
  ];
  const vivid = [
    [255, 0, 0],
    [0, 0, 255],
    [255, 0, 255],
    [20, 20, 200],
    [16, 32, 120],
    [24, 52, 166],
    [200, 120, 0],
    [0, 150, 60],
    [120, 10, 10],
  ];
  for (const geo of GEOMETRIES) {
    const aTitle = bandPeak(geo.titleBand);
    const aMeta = bandPeak(geo.metaBand);
    for (const themeCase of surfaces) {
      let worstTitle = Infinity;
      let worstMeta = Infinity;
      for (const [r, g, b] of vivid) {
        const pastel = toPastel({ r, g, b });
        worstTitle = Math.min(worstTitle, contrastRatio(themeCase.title, blendOver(pastel, aTitle, themeCase.surface)));
        worstMeta = Math.min(worstMeta, contrastRatio(themeCase.meta, blendOver(pastel, aMeta, themeCase.surface)));
      }
      check(
        `A3 ${geo.name} ${themeCase.name}: title ≥ 7 at band peak α ${aTitle.toFixed(2)}`,
        worstTitle >= 7,
        `worst ${worstTitle.toFixed(2)}:1`,
      );
      check(
        `A3 ${geo.name} ${themeCase.name}: meta ≥ 4.5 at band peak α ${aMeta.toFixed(2)}`,
        worstMeta >= 4.5,
        `worst ${worstMeta.toFixed(2)}:1`,
      );
    }
  }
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

  // SW v139: the native extractor's direct-bytes path — decode
  // the raw bytes (no base64 round-trip, no manipulator) and
  // stride-sample the full-size frame down before analysing.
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

  const hook = read('src/features/home/ambient/useAmbientTint.ts');
  check(
    'A6 hook gates on the toggle AND the dark theme',
    /ambientHome/.test(hook) && /isDark/.test(hook) && /!isDark/.test(hook),
  );

  const card = read('src/components/video/FeedCard.tsx');
  check(
    'A6 FeedCard renders the backdrop only with a tint; body transparent only then',
    /ambientTint \? \(/.test(card) && /bodyAmbient/.test(card) && /useAmbientTint\(ambient && !isUpNext/.test(card),
  );
  check(
    'A6 FeedCard renders NO separate body wash (the v140 field is one layer)',
    !/AmbientBodyWash/.test(card),
  );
  check(
    'A6 FeedCard never restyles the thumbnail for ambient',
    !/thumbnail[^\n]*ambient/i.test(card),
  );

  const backdrop = read('src/features/home/ambient/AmbientBackdrop.tsx');
  check(
    'A6 backdrop is ONE field built from AMBIENT_FIELD_PROFILE (no body-wash component)',
    /AMBIENT_FIELD_PROFILE\.map/.test(backdrop) && /LinearGradient/.test(backdrop) && !/AmbientBodyWash/.test(backdrop),
  );
  check(
    'A6 field profile is a single ramp: crown → fade → gap tail at 0',
    AMBIENT_FIELD_PROFILE[0][1] >= 0.85 &&
      AMBIENT_FIELD_PROFILE[AMBIENT_FIELD_PROFILE.length - 1][1] === 0 &&
      AMBIENT_FIELD_PROFILE.every(([f], i, arr) => i === 0 || f > arr[i - 1][0]),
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
    'A6 resolver feeds the ambient diagnostics counters',
    /noteAmbientReady/.test(cache) && /noteAmbientFailed/.test(cache),
  );
  check(
    'A6 Settings → About shows the ambient diagnostics line',
    settings.includes('ambientStatsLine') && settings.includes('subscribeAmbientStats'),
  );

  const home = read('src/screens/home/HomeScreen.tsx');
  const ambientUses = (home.match(/<FeedCard[^>]*\n?\s*ambient/g) || []).length + (home.match(/ambient\n/g) || []).length;
  check('A6 Home passes ambient on its cards', ambientUses >= 3, `${ambientUses} passes`);

  const sw = read('public/sw.js');
  const buildInfo = read('src/config/buildInfo.ts');
  check(
    'A6 sw.js + buildInfo in lockstep at v140',
    sw.includes("haftawari-shell-v140") && buildInfo.includes("haftawari-shell-v140"),
  );
}

// ----------------------------------------------------------------
// A7 — visibility floor on the audit's real thumbnails.
// The fixtures are the exact files the 2026-12-04 audit sampled
// (the hero's custom art + three ytimg frames from the user's
// Home). Pipeline identical to the app: decode → stride-sample
// to ~24px → analyse → pastel → blend at the title zone's peak
// alpha over the plain white surface → CIE76 ΔE vs that surface.
// ----------------------------------------------------------------
{
  function labOf({ r, g, b }) {
    const f = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const R = f(r);
    const G = f(g);
    const B = f(b);
    let X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    let Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    let Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const t = (u) => (u > 0.008856 ? Math.cbrt(u) : 7.787 * u + 16 / 116);
    X = t(X);
    Y = t(Y);
    Z = t(Z);
    return { L: 116 * Y - 16, a: 500 * (X - Y), b: 200 * (Y - Z) };
  }
  function deltaE(c1, c2) {
    const l1 = labOf(c1);
    const l2 = labOf(c2);
    return Math.sqrt((l1.L - l2.L) ** 2 + (l1.a - l2.a) ** 2 + (l1.b - l2.b) ** 2);
  }
  const WHITE = { r: 255, g: 255, b: 255 };
  const GROUND = { r: 0xf8, g: 0xf8, b: 0xf8 };
  // The title band's MEDIAN profile alpha in the reference
  // geometry (412px, 2-line title) — the alpha the band's
  // middle row actually carries, which is what screenshot
  // sampling of the band sees.
  const geo412 = GEOMETRY(412, 2);
  const titleMedianAlpha = ambientFieldAlphaAt((geo412.titleBand[0] + geo412.titleBand[1]) / 2);
  const fixtures = [
    ['simran-sadhna-custom-art.jpg', 8],
    ['simran-sadhna-ytimg.jpg', 7],
    ['takhat-frame.jpg', 7],
    ['sgpc-live-frame.jpg', 8],
  ];
  for (const [name, floor] of fixtures) {
    const bytes = fs.readFileSync(path.join(repoRoot, 'scripts/fixtures/ambient', name));
    const px = pixelsFromJpegBytes(new Uint8Array(bytes));
    const sampled = px ? strideSamplePixels(px, 24) : null;
    const tint = sampled ? analysePixels(sampled.data, sampled.pixelCount) : null;
    const dE = tint
      ? deltaE(blendOver(toPastel(tint.primary), titleMedianAlpha, WHITE), WHITE)
      : 0;
    check(
      `A7 ${name}: title-band composite is eye-visible (ΔE ≥ ${floor})`,
      !!tint && dE >= floor,
      tint ? `ΔE ${dE.toFixed(1)} at α ${titleMedianAlpha.toFixed(2)}` : 'no tint',
    );
  }

  // The acid test: a deep-blue frame in the SGPC live graphic's
  // family must read CLEARLY blue on its title band, and its
  // crown must tint the inter-card gap against the page ground.
  const blueFrame = new Uint8Array(24 * 14 * 4);
  for (let i = 0; i < 24 * 14; i += 1) {
    blueFrame[i * 4] = 24;
    blueFrame[i * 4 + 1] = 52;
    blueFrame[i * 4 + 2] = 166;
    blueFrame[i * 4 + 3] = 255;
  }
  const blueTint = analysePixels(blueFrame, 24 * 14);
  const bluePastel = blueTint ? toPastel(blueTint.primary) : null;
  const blueComp = bluePastel ? blendOver(bluePastel, titleMedianAlpha, WHITE) : null;
  check(
    'A7 deep-blue frame: title band clearly blue (ΔE ≥ 8.5, b − r ≥ 12)',
    !!blueComp && deltaE(blueComp, WHITE) >= 8.5 && blueComp.b - blueComp.r >= 12,
    blueComp ? `ΔE ${deltaE(blueComp, WHITE).toFixed(1)}, b−r ${blueComp.b - blueComp.r}` : 'no tint',
  );
  const crownComp = bluePastel ? blendOver(bluePastel, ambientFieldAlphaAt(0.003), GROUND) : null;
  check(
    'A7 deep-blue frame: crown tints the inter-card gap (ΔE ≥ 10 vs ground)',
    !!crownComp && deltaE(crownComp, GROUND) >= 10,
    crownComp ? `ΔE ${deltaE(crownComp, GROUND).toFixed(1)} at α ${ambientFieldAlphaAt(0.003).toFixed(2)}` : 'no tint',
  );
}

fs.rmSync(outDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
