#!/usr/bin/env node
/**
 * verify-v134-flows.mjs — the deepest fullscreen fix (the
 * user's third device strike: APK v15, 2026-12-03).
 *
 * THE DEFECT (device ground truth, pixel-measured from the
 * user's screenshot ~/workspace/user/files/216960_0_45a5.jpg,
 * 2048×931 landscape window): the picture box is 930×524 px
 * at left 199 px, top ~0 — as fractions of the window, width
 * 45.4% (EXACTLY the portrait window width, 1080/2376), height
 * = portrait width × 9/16, left 9.7% (EXACTLY fullscreenFit's
 * left for the landscape window: (W − H·16/9)/2 / W = 9.6%).
 * The frame is COMPLETE, not cropped. So on his phone: the
 * RN stage's origin follows the fullscreen fit, but the
 * wrapper page inside the WebView keeps its FIRST-layout size
 * (the portrait stage size at mount) — and SW v130's in-page
 * explicit sizing, the only bridge to that layer, did not
 * change the painted result (had it landed inside the stale
 * page it would have shown a cropped slice of a larger frame,
 * not a complete small frame). v128 (orientation) and v130
 * (in-page push) both patched around the resize dependency;
 * v134 removes the dependency: a native fullscreen embed is
 * REMOUNTED into a box already at the fit, so its page's
 * first layout IS the fullscreen size.
 *
 * What is asserted here:
 *   P1  The pure presentation derivation
 *       (src/features/playback/nativeFsMount.ts, transpiled
 *       and driven for real): web is ALWAYS 'stage' (the web
 *       build is byte-identical to v133); native without
 *       fullscreen is 'stage'; native fullscreen in a
 *       portrait window is 'stage' (the rotation gap — a
 *       mount born there would be born portrait-sized);
 *       native fullscreen once the window is landscape is
 *       'fs'; his phone's exact metrics (412×915 → 915×412)
 *       walk the full engage → rotate → exit sequence;
 *       a landscape-native window (TV 1920×1080) flips
 *       immediately.
 *   P2  The pure resume derivation: live never resumes at a
 *       stored position; the mirror wins over the fallback;
 *       ≤1 s is not a position; nulls fall through.
 *   P3  Host wiring (source shape): the plain player and the
 *       session embed key apart ONLY in the fs presentation
 *       (stage keys byte-identical to v133); both take the
 *       explicit fsFit frame only in fs; the plain player's
 *       onTimeUpdate feeds the keyed position mirror; both
 *       ready handlers carry the flip hand-off branch
 *       (mirror seek + play-state re-assert, record consumed,
 *       key-guarded); the flip-recording effect only fires
 *       for the same item.
 *   P4  Players (source shape): both native players accept
 *       frameSize and take the explicit wrap box from it;
 *       both wrapper pages report their own resizes
 *       ('fsresize') and both components answer by
 *       re-applying the standing fullscreen box; the web
 *       players accept frameSize as a documented no-op;
 *       the v130 push, the v128 dock scale and the
 *       orientation lock are untouched.
 *   P5  sw.js + buildInfo in lockstep at v134.
 *
 * The native rotation itself can only be proven on the
 * user's phone (APK v16 parakh) — no cloud substitute
 * exists. Web fullscreen is proven separately in a real
 * browser against the production export.
 *
 * Run:  node scripts/verify-v134-flows.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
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
// P1/P2 — the pure derivations, driven for real.
// ----------------------------------------------------------------
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v134-'));
function loadPure(rel, name) {
  const { outputText } = ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const p = path.join(outDir, name);
  fs.writeFileSync(p, outputText);
  return require(p);
}
const { fsPresentation, fsResumeSeconds } = loadPure(
  'src/features/playback/nativeFsMount.ts',
  'nativeFsMount.cjs',
);
const { fullscreenFit } = loadPure('src/features/playback/fullscreenFit.ts', 'fullscreenFit.cjs');

// The screenshot's own arithmetic (2048×931 delivery of a
// 2376×1080 window): picture 930×524 at left 199.
{
  const fit = fullscreenFit(2376, 1080);
  check(
    'P1 screenshot geometry: fsFit left fraction ≈ the picture offset (199/2048)',
    Math.abs(fit.left / 2376 - 199 / 2048) < 0.005,
    `fit.left fraction ${(fit.left / 2376).toFixed(3)} vs picture ${(199 / 2048).toFixed(3)}`,
  );
  check(
    'P1 screenshot geometry: portrait width fraction ≈ the picture width (930/2048)',
    Math.abs(1080 / 2376 - 930 / 2048) < 0.005,
    `portrait fraction ${(1080 / 2376).toFixed(3)} vs picture ${(930 / 2048).toFixed(3)}`,
  );
  check(
    'P1 screenshot geometry: picture height = portrait width × 9/16',
    Math.abs((1080 * 9) / 16 / (2376 * (931 / 2048)) - 524 / 931) < 0.01,
    'the stale size is the portrait stage size, in the fit position',
  );
}

const presCases = [
  // [args, expected, label]
  [{ isWeb: true, nativeFs: true, windowWidth: 915, windowHeight: 412 }, 'stage', 'web fullscreen stays stage'],
  [{ isWeb: true, nativeFs: false, windowWidth: 412, windowHeight: 915 }, 'stage', 'web portrait stage'],
  [{ isWeb: false, nativeFs: false, windowWidth: 915, windowHeight: 412 }, 'stage', 'native landscape, no fullscreen'],
  [{ isWeb: false, nativeFs: true, windowWidth: 412, windowHeight: 915 }, 'stage', 'native fs engaged, window still portrait (rotation gap)'],
  [{ isWeb: false, nativeFs: true, windowWidth: 915, windowHeight: 412 }, 'fs', 'native fs, window rotated to landscape'],
  [{ isWeb: false, nativeFs: true, windowWidth: 1920, windowHeight: 1080 }, 'fs', 'TV: landscape-native window flips immediately'],
  [{ isWeb: false, nativeFs: true, windowWidth: 412, windowHeight: 412 }, 'stage', 'square window never flips (no false remount)'],
];
for (const [args, expected, label] of presCases) {
  check(`P1 presentation: ${label}`, fsPresentation(args) === expected, `got ${fsPresentation(args)}`);
}
// His phone's full sequence: open (portrait) → tap fs (still
// portrait) → rotation lands → exit (still landscape) →
// portrait returns. The mount must flip exactly twice.
{
  const seq = [
    { isWeb: false, nativeFs: false, windowWidth: 412, windowHeight: 915 },
    { isWeb: false, nativeFs: true, windowWidth: 412, windowHeight: 915 },
    { isWeb: false, nativeFs: true, windowWidth: 915, windowHeight: 412 },
    { isWeb: false, nativeFs: true, windowWidth: 915, windowHeight: 412 },
    { isWeb: false, nativeFs: false, windowWidth: 915, windowHeight: 412 },
    { isWeb: false, nativeFs: false, windowWidth: 412, windowHeight: 915 },
  ].map(fsPresentation);
  check(
    'P1 his phone sequence flips exactly twice (rotate-in, exit)',
    JSON.stringify(seq) === JSON.stringify(['stage', 'stage', 'fs', 'fs', 'stage', 'stage']),
    seq.join(' → '),
  );
}

const resumeCases = [
  [{ live: true, mirrored: 500, fallback: 100 }, null, 'live never resumes at a stored position'],
  [{ live: false, mirrored: 83.7, fallback: 100 }, 83, 'mirror wins, floored'],
  [{ live: false, mirrored: null, fallback: 120.9 }, 120, 'fallback when no mirror'],
  [{ live: false, mirrored: 0.5, fallback: 0 }, null, '≤1s is not a position'],
  [{ live: false, mirrored: null, fallback: null }, null, 'nothing to resume'],
  [{ live: false, mirrored: NaN, fallback: 42 }, 42, 'NaN mirror falls through'],
];
for (const [args, expected, label] of resumeCases) {
  check(`P2 resume: ${label}`, fsResumeSeconds(args) === expected, `got ${fsResumeSeconds(args)}`);
}

// ----------------------------------------------------------------
// P3 — host wiring (source shape).
// ----------------------------------------------------------------
const host = read('src/components/video/PlaybackHost.tsx');
check(
  'P3 plain player keys apart only in fs (stage key byte-identical to v133)',
  host.includes("key={presentation === 'fs' ? `${item.key}:fs` : item.key}"),
);
check(
  'P3 session embed keys apart only in fs (stage key byte-identical to v133)',
  host.includes("${presentation === 'fs' ? ':fs' : ''}"),
);
check(
  'P3 both host players take the explicit fsFit frame only in fs',
  (host.match(/frameSize=\{presentation === 'fs' \? \{ w: fsFitW, h: fsFitH \} : null\}/g) ?? []).length === 2,
);
check(
  'P3 presentation derives from the pure module with nativeFs + window dims',
  host.includes('fsPresentation({') && host.includes('nativeFs,') && host.includes('windowWidth,') && host.includes('windowHeight,'),
);
check(
  'P3 plain onTimeUpdate feeds the keyed position mirror',
  host.includes('plainTimeRef.current = { key: item.key, seconds };'),
);
check(
  'P3 flip-recording effect is same-item only',
  host.includes('prevItemKeyRef.current === key') && host.includes('flipMountRef.current = { key, to: presentation };'),
);
check(
  'P3 plain ready handler carries the flip hand-off (mirror seek + play-state + consume + return)',
  host.includes('flipMountRef.current.key === item.key') &&
    host.includes('plainTimeRef.current?.key === item.key') &&
    host.includes('if (st.playing) ytRef.current?.play();'),
);
check(
  'P3 session ready handler carries the flip hand-off (mirror seek + play-state + consume)',
  host.includes('mirrored: sessionTimeRef.current,') &&
    host.includes('if (st.playing) sessionEmbedRef.current?.play();'),
);
check(
  'P3 fs plain mount autoplay inherits the live play state',
  host.includes("presentation === 'fs'\n                  ? playing"),
);

// ----------------------------------------------------------------
// P4 — players (source shape).
// ----------------------------------------------------------------
const plain = read('src/components/video/YouTubePlayer.tsx');
const embed = read('src/features/sessions/components/YouTubeEmbed.tsx');
const plainWeb = read('src/components/video/YouTubePlayer.web.tsx');
const embedWeb = read('src/features/sessions/components/YouTubeEmbed.web.tsx');
check('P4 native plain player accepts frameSize and sizes its wrap from it',
  plain.includes('frameSize?: { w: number; h: number } | null;') && plain.includes('width: frameSize.w'));
check('P4 native session embed accepts frameSize and sizes its wrap from it',
  embed.includes('frameSize?: { w: number; h: number } | null;') && embed.includes('width: frameSize.w'));
check("P4 plain wrapper page reports resizes ('fsresize') and the component re-applies box + dock",
  plain.includes("postMessage('fsresize')") && plain.includes("raw === 'fsresize'"));
check("P4 session page reports resizes ('fsresize') and the component re-applies the box",
  embed.includes('post("fsresize")') && embed.includes("msg === 'fsresize'"));
check('P4 web players accept frameSize as a documented no-op',
  plainWeb.includes('frameSize?: { w: number; h: number } | null;') && embedWeb.includes('frameSize?: { w: number; h: number } | null;'));
check('P4 v130 push intact (setFullscreenBox on both native handles + host effect)',
  plain.includes('setFullscreenBox: (box: { w: number; h: number } | null) => {') &&
    embed.includes('setFullscreenBox: (box: { w: number; h: number } | null) => {') &&
    host.includes('sessionEmbedRef.current?.setFullscreenBox?.(box)'));
check('P4 v128 dock scale intact (flag on, transform-only script)',
  plain.includes('const MINI_DOCK_SCALE_INJECTION_ENABLED = true;') && plain.includes("f.style.transform='scale("));
check('P4 orientation lock intact (derived nativeFs drives lockAsync)',
  host.includes('ScreenOrientation.OrientationLock.LANDSCAPE') && host.includes('ScreenOrientation.OrientationLock.PORTRAIT_UP'));

// ----------------------------------------------------------------
// P5 — version lockstep.
// ----------------------------------------------------------------
check('P5 sw.js at v134', read('public/sw.js').includes("const CACHE_VERSION = 'haftawari-shell-v134';"));
check('P5 buildInfo at v134', read('src/config/buildInfo.ts').includes("export const WEB_BUILD_VERSION = 'haftawari-shell-v134';"));

console.log(`\nverify-v134-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
