#!/usr/bin/env node
/**
 * verify-v152-flows.mjs — SW v152, ambient rebuilt to the
 * user-approved Variant A "feed cinematics" spec (research:
 * hidden_files/research-2026-12-05-ambient-and-player.md).
 * Static + pure-logic assertions against the real sources;
 * the visual proof (side-by-side vs the approved mocks) runs
 * in the real browser against the production export — see
 * ~/workspace/v152/.
 *
 *   F1  The spec constants: field grid 10×6, saturation cap
 *       0.60, lighten 0.42, peak 0.50, bleeds 26 / 14 / 20.
 *   F2  fieldColourFor, driven for real: hue preserved,
 *       saturation capped, lightened (blue stays CLEARLY
 *       blue, gold stays CLEARLY gold, black only lightens).
 *   F3  buildFieldGrid, driven for real: box averages keep
 *       the frame's colour families per cell; a pixel-scale
 *       checkerboard collapses to one flat colour (no image
 *       structure survives — L1); transparent/empty → null.
 *   F4  The falloff law: visibility 1 at the thumbnail's
 *       edge, EXACTLY 0 at each bleed's end, monotonic;
 *       ground stops compose to exactly PEAK at the edge
 *       and 0 at the outer edge.
 *   F5  The geometry law (the no-text-paint guarantee),
 *       arithmetic on the real tokens: the crown reaches
 *       26 − 16 = 10 px into the previous card — inside its
 *       12 px bottom padding, 2 px short of the meta row;
 *       below, visibility at the title's line (12 px) is
 *       ≤ 6% of peak and exactly 0 at 14 px; FeedCard's
 *       split body (transparent strip + FULLY OPAQUE
 *       content) is the structure that carries it.
 *   F6  Mechanism wiring (source shape): both extractors
 *       build the field from the shared sample; the cache
 *       resolves fields; the web bake consumes the field
 *       (no picture, no wash); the native backdrop paints
 *       the field average under fieldBoxStops — no
 *       expo-image, no blurRadius anywhere in it; Home's
 *       lists still run removeClippedSubviews={false}.
 *   V1  sw.js + buildInfo agree on haftawari-shell-v152.
 *
 * Run:  node scripts/verify-v152-flows.mjs   (exit 1 on FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const require = createRequire(path.join(root, 'package.json'));

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

function loadPure(rel, outName) {
  const ts = require('typescript');
  const src = read(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const p = path.join('/tmp', outName);
  fs.writeFileSync(p, out);
  return require(p);
}

const math = loadPure('src/features/home/ambient/ambientMath.ts', 'ambientMath-v152.cjs');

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
function satOf({ r, g, b }) {
  const max = Math.max(r, g, b);
  if (max === 0) return 0;
  return (max - Math.min(r, g, b)) / max;
}
function hueDiff(h1, h2) {
  if (h1 === null || h2 === null) return null;
  return Math.min(Math.abs(h1 - h2), 360 - Math.abs(h1 - h2));
}
function frame(w, h, painter) {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const [r, g, b, a] = painter(x, y);
      const o = (y * w + x) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
    }
  }
  return data;
}

// ── F1: the spec constants ──────────────────────────────────
check('F1 field constants are the approved Variant A spec',
  math.AMBIENT_FIELD_GRID_W === 10 &&
  math.AMBIENT_FIELD_GRID_H === 6 &&
  math.AMBIENT_FIELD_SATURATION_CAP === 0.6 &&
  math.AMBIENT_FIELD_LIGHTEN === 0.42 &&
  math.AMBIENT_FIELD_PEAK === 0.5 &&
  math.AMBIENT_BLEED_TOP_PX === 26 &&
  math.AMBIENT_BLEED_BOTTOM_PX === 14 &&
  math.AMBIENT_BLEED_SIDE_PX === 20);

// ── F2: fieldColourFor ──────────────────────────────────────
{
  const blue = math.fieldColourFor({ r: 0, g: 0, b: 255 });
  check('F2 pure blue → lightened, capped, still CLEARLY blue',
    blue.b === 255 && blue.b - blue.r >= 60 && Math.abs(satOf(blue) - 0.35) < 0.06 &&
    hueDiff(hueOf(blue), 240) <= 2,
    `rgb(${blue.r},${blue.g},${blue.b}) sat ${satOf(blue).toFixed(2)}`);
  const gold = math.fieldColourFor({ r: 200, g: 150, b: 40 });
  check('F2 gold → stays CLEARLY gold (hue kept, r − b ≥ 40)',
    gold.r - gold.b >= 40 && hueDiff(hueOf(gold), hueOf({ r: 200, g: 150, b: 40 })) <= 2,
    `rgb(${gold.r},${gold.g},${gold.b})`);
  const black = math.fieldColourFor({ r: 0, g: 0, b: 0 });
  check('F2 black → only lightens (neutral grey, no invented hue)',
    black.r === black.g && black.g === black.b && black.r >= 100 && black.r <= 115,
    `rgb(${black.r},${black.g},${black.b})`);
  const vivid = [[255, 0, 0], [0, 200, 0], [0, 0, 255], [255, 0, 255], [255, 140, 0], [0, 200, 200], [24, 52, 166]];
  let allCapped = true;
  let allHue = true;
  let allLight = true;
  for (const [r, g, b] of vivid) {
    const out = math.fieldColourFor({ r, g, b });
    if (satOf(out) > 0.6 + 1e-9) allCapped = false;
    const dh = hueDiff(hueOf(out), hueOf({ r, g, b }));
    if (dh !== null && dh > 2) allHue = false;
    if (math.relativeLuminance(out) < 0.3) allLight = false;
  }
  check('F2 vivid battery: saturation ≤ cap, hue preserved, luminance ≥ 0.30 (never a shadow — raw deep navy is 0.054, its field is 0.344)',
    allCapped && allHue && allLight);
}

// ── F3: buildFieldGrid ──────────────────────────────────────
{
  const split = math.buildFieldGrid(
    frame(40, 24, (x) => (x < 20 ? [30, 80, 200, 255] : [220, 170, 60, 255])),
    40, 24,
  );
  check('F3 split frame → 60 cells, left cells blue family, right cells gold family',
    !!split && split.cells.length === 60 &&
    split.cells[0].b > split.cells[0].r + 30 &&
    split.cells[9].r > split.cells[9].b + 30 &&
    split.average.r >= split.cells[0].r && split.average.r <= split.cells[9].r,
    split ? `cell0 rgb(${split.cells[0].r},${split.cells[0].g},${split.cells[0].b}), cell9 rgb(${split.cells[9].r},${split.cells[9].g},${split.cells[9].b})` : 'no field');
  const checker = math.buildFieldGrid(
    frame(40, 24, (x, y) => ((x + y) % 2 === 0 ? [10, 10, 10, 255] : [245, 245, 245, 255])),
    40, 24,
  );
  let spread = 0;
  if (checker) {
    for (const c of checker.cells) {
      spread = Math.max(spread, Math.abs(c.r - checker.average.r), Math.abs(c.g - checker.average.g), Math.abs(c.b - checker.average.b));
    }
  }
  check('F3 pixel checkerboard → one flat colour (max cell deviation ≤ 12 — no picture survives)',
    !!checker && spread <= 12, `spread ${spread}`);
  check('F3 all-transparent frame → null; empty buffer → null',
    math.buildFieldGrid(frame(10, 6, () => [200, 30, 30, 0]), 10, 6) === null &&
    math.buildFieldGrid(new Uint8Array(0), 0, 0) === null);
}

// ── F4: the falloff law ─────────────────────────────────────
{
  let mono = true;
  let prev = math.fieldFalloffAt(0, 26);
  for (let d = 0; d <= 26.001; d += 0.5) {
    const v = math.fieldFalloffAt(d, 26);
    if (v > prev + 1e-9) mono = false;
    prev = v;
  }
  check('F4 falloff: 1 at the edge, EXACTLY 0 at the run end and beyond, monotonic',
    math.fieldFalloffAt(0, 26) === 1 &&
    math.fieldFalloffAt(26, 26) === 0 &&
    math.fieldFalloffAt(40, 26) === 0 &&
    mono && Math.abs(math.smoothstep01(0.5) - 0.5) < 1e-9);
  const atEdge = (1 - math.fieldRunGroundAt(0, false)) * (1 - math.fieldRunGroundAt(0, true));
  const atEnd = (1 - math.fieldRunGroundAt(1, false)) * (1 - math.fieldRunGroundAt(1, true));
  check('F4 ground stops compose to exactly PEAK at the thumbnail edge, 0 at the outer edge',
    Math.abs(atEdge - math.AMBIENT_FIELD_PEAK) < 1e-9 && atEnd === 0,
    `edge ${atEdge}, end ${atEnd}`);
  const boxStops = math.fieldBoxStops(26, 14, 300, true);
  check('F4 box stops: full ground at both box edges, peak-axis plateau 1 − PEAK inside',
    boxStops[0].offset === 0 && boxStops[0].ground === 1 &&
    boxStops[boxStops.length - 1].offset === 1 && boxStops[boxStops.length - 1].ground === 1 &&
    boxStops.some((s) => Math.abs(s.ground - (1 - math.AMBIENT_FIELD_PEAK)) < 1e-9));
}

// ── F5: the geometry law ────────────────────────────────────
{
  const tokens = read('src/theme/tokens.ts');
  const md = Number(/md:\s*(\d+)/.exec(tokens)?.[1]);
  const lg = Number(/lg:\s*(\d+)/.exec(tokens)?.[1]);
  const crownReach = math.AMBIENT_BLEED_TOP_PX - lg;
  const belowAtTitle = math.fieldFalloffAt(md, math.AMBIENT_BLEED_BOTTOM_PX);
  check('F5 crown law: bleed − card gap reaches only inside the previous card\u2019s bottom padding',
    crownReach > 0 && crownReach < md,
    `reach ${crownReach}px into ${md}px of padding (gap ${lg}px) — the meta row is never reached`);
  check('F5 below law: visibility at the title line ≤ 6% of peak, hard zero at the bleed\u2019s end',
    belowAtTitle <= 0.06 && math.fieldFalloffAt(math.AMBIENT_BLEED_BOTTOM_PX, math.AMBIENT_BLEED_BOTTOM_PX) === 0,
    `visibility at ${md}px = ${belowAtTitle.toFixed(3)}`);
  const card = read('src/components/video/FeedCard.tsx');
  check('F5 FeedCard geometry: bleed box on the thumbnail, split body, opaque content',
    card.includes('top: -AMBIENT_BLEED_TOP_PX') &&
    card.includes('height: glowThumbHeight + AMBIENT_BLEED_TOP_PX + AMBIENT_BLEED_BOTTOM_PX') &&
    card.includes('boxHeight={glowThumbHeight + AMBIENT_BLEED_TOP_PX + AMBIENT_BLEED_BOTTOM_PX}') &&
    card.includes('AMBIENT_BLEED_SIDE_PX') &&
    card.includes('styles.bodyStrip') && card.includes('styles.bodyContent') &&
    /bodyContent:\s*{\s*backgroundColor: colors\.surface/.test(card) &&
    !card.includes('bodyAmbient') && !card.includes('AMBIENT_BODY_SURFACE_ALPHA'));
}

// ── F6: mechanism wiring ────────────────────────────────────
{
  const exWeb = read('src/features/home/ambient/extractAmbient.web.ts');
  const exNative = read('src/features/home/ambient/extractAmbient.ts');
  check('F6 both extractors build the field from the one shared sample',
    exWeb.includes('extractAmbientSample') && exWeb.includes('buildFieldGrid') &&
    exNative.includes('extractAmbientSample') && exNative.includes('buildFieldGrid'));
  const cache = read('src/features/home/ambient/ambientCache.ts');
  check('F6 the cache resolves + serves fields alongside tints',
    cache.includes('export function resolveAmbientField') &&
    cache.includes('export function getCachedAmbientField') &&
    cache.includes('extractAmbientSample'));
  const bake = read('src/features/home/ambient/glowImage.web.ts');
  check('F6 web bake consumes the FIELD (no picture load, no wash, opaque JPEG)',
    bake.includes('resolveAmbientField') && bake.includes('fieldRunStops') &&
    !bake.includes('loadImage') && !bake.includes('AMBIENT_GLOW_WASH_ALPHA') &&
    bake.includes("'image/jpeg'"));
  const backdropNative = read('src/features/home/ambient/AmbientBackdrop.tsx');
  check('F6 native backdrop: field average + box stops — no image, no blur anywhere',
    backdropNative.includes('fieldBoxStops') && backdropNative.includes('fieldColourFor') &&
    !/blurRadius\s*[=:]/.test(backdropNative) && !backdropNative.includes("from 'expo-image'"));
  const backdropWeb = read('src/features/home/ambient/AmbientBackdrop.web.tsx');
  check('F6 web backdrop: bake geometry is the bleeds, fallback colour is the field',
    backdropWeb.includes('bleedTop: AMBIENT_BLEED_TOP_PX') &&
    backdropWeb.includes('bleedBottom: AMBIENT_BLEED_BOTTOM_PX') &&
    backdropWeb.includes('fieldColourFor'));
  const home = read('src/screens/home/HomeScreen.tsx');
  check('F6 Home lists keep removeClippedSubviews OFF (the v148 stability rule)',
    (home.match(/removeClippedSubviews={false}/g) || []).length >= 3);
}

// ── Version ─────────────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('V1 version lockstep v152',
  sw.includes("CACHE_VERSION = 'haftawari-shell-v152'") &&
  buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v152'"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
