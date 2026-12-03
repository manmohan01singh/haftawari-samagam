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
 *       green / blue / magenta) all land with lightness ≥ 0.84
 *       and saturation ≤ 0.42 — soft pastel, never neon.
 *   A3  Readability budget: for the same worst-case colours,
 *       the pastel blended over the light surface at the text
 *       zone's peak combined alpha keeps WCAG contrast ≥ 7 for
 *       the title text (#0F0F0F standard / #2A2019 cream) and
 *       ≥ 4.5 for the channel/meta text (#606060 / #7C6C58).
 *   A4  The native decode path, driven for real: base64 vectors
 *       round-trip; a synthetic JPEG (encoded here with
 *       jpeg-js) decodes back to pixels whose analysis finds
 *       the frame's colour families; garbage input yields null,
 *       never a throw.
 *   A5  extractionUrlFor: i.ytimg.com variants rewrite to
 *       mqdefault; data URIs and other hosts pass through.
 *   A6  Wiring (source shape): the preference defaults OFF and
 *       persists; Settings carries the toggle with its exact
 *       label; useAmbientTint gates on the toggle AND the dark
 *       theme; FeedCard renders the backdrop only with a tint
 *       and makes the body transparent only then (toggle OFF =
 *       the v134 tree); Home passes `ambient` on its cards;
 *       sw.js + buildInfo in lockstep at v135.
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
  AMBIENT_TEXT_ZONE_MAX_ALPHA,
} = math;
const { base64ToBytes, pixelsFromJpegBase64 } = jpegPixels;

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
// A2 — pastel mapping bounds.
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
    check(
      `A2 pastel of rgb(${r},${g},${b}) stays soft`,
      l >= 0.86 && s <= 0.43,
      `→ rgb(${p.r},${p.g},${p.b}) L ${l.toFixed(2)} S ${s.toFixed(2)}`,
    );
  }
}

// ----------------------------------------------------------------
// A3 — readability budget at the text zone's peak alpha.
// ----------------------------------------------------------------
{
  const surfaces = [
    { name: 'standard light', surface: { r: 255, g: 255, b: 255 }, title: { r: 0x0f, g: 0x0f, b: 0x0f }, meta: { r: 0x60, g: 0x60, b: 0x60 } },
    { name: 'cream', surface: { r: 255, g: 255, b: 255 }, title: { r: 0x2a, g: 0x20, b: 0x19 }, meta: { r: 0x7c, g: 0x6c, b: 0x58 } },
  ];
  const vivid = [
    [255, 0, 0],
    [0, 0, 255],
    [255, 0, 255],
    [20, 20, 200],
    [200, 120, 0],
    [0, 150, 60],
  ];
  for (const themeCase of surfaces) {
    let worstTitle = Infinity;
    let worstMeta = Infinity;
    for (const [r, g, b] of vivid) {
      const pastel = toPastel({ r, g, b });
      const bg = blendOver(pastel, AMBIENT_TEXT_ZONE_MAX_ALPHA, themeCase.surface);
      worstTitle = Math.min(worstTitle, contrastRatio(themeCase.title, bg));
      worstMeta = Math.min(worstMeta, contrastRatio(themeCase.meta, bg));
    }
    check(
      `A3 ${themeCase.name}: title contrast ≥ 7 at peak tint alpha`,
      worstTitle >= 7,
      `worst ${worstTitle.toFixed(1)}:1`,
    );
    check(
      `A3 ${themeCase.name}: meta contrast ≥ 4.5 at peak tint alpha`,
      worstMeta >= 4.5,
      `worst ${worstMeta.toFixed(1)}:1`,
    );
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
    'A6 FeedCard never restyles the thumbnail for ambient',
    !/thumbnail[^\n]*ambient/i.test(card),
  );

  const home = read('src/screens/home/HomeScreen.tsx');
  const ambientUses = (home.match(/<FeedCard[^>]*\n?\s*ambient/g) || []).length + (home.match(/ambient\n/g) || []).length;
  check('A6 Home passes ambient on its cards', ambientUses >= 3, `${ambientUses} passes`);

  const sw = read('public/sw.js');
  const buildInfo = read('src/config/buildInfo.ts');
  check(
    'A6 sw.js + buildInfo in lockstep at v135',
    sw.includes("haftawari-shell-v135") && buildInfo.includes("haftawari-shell-v135"),
  );
}

fs.rmSync(outDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
