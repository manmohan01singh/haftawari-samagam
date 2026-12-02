#!/usr/bin/env node
/**
 * verify-v130-flows.mjs — the native fullscreen geometry fix
 * (the user's APK v13 phone proof, 2026-12-02).
 *
 * The defect (device ground truth): in APK v13 the user tapped
 * fullscreen; the v128 orientation lock rotated the activity to
 * landscape and the host's stage rendered at the landscape fit,
 * but the PICTURE stayed at its portrait-era size in the
 * stage's top-left (screenshot measured: picture ≈ the frozen
 * stage size at the landscape-centred stage offset). The stale
 * layer is inside the WebView: on the phone's engine the
 * wrapper page keeps the layout size it first laid out at (the
 * frozen stage size at mount) when its RN box resizes — the
 * behaviour the constant-stage design and the v128 dock scale
 * have always worked around — so the iframe (100%×100% of that
 * page) never follows the stage.
 *
 * What is asserted here:
 *   G1  The pure fit (src/features/playback/fullscreenFit.ts,
 *       transpiled and driven for real, the drift-policy
 *       pattern) reproduces the v106 inline arithmetic EXACTLY
 *       across a dimensions sweep — the extraction changed no
 *       number.
 *   G2  The phone cases: portrait 412×915 → the portrait fit;
 *       landscape 915×412 → the full-bleed landscape fit
 *       (height-filling, centred); and the REGRESSION sequence
 *       — engage in portrait, rotate while engaged — yields
 *       the landscape fit from the SAME pure function of the
 *       CURRENT window (nothing captured at engage).
 *   G3  Host wiring (source shape): the stage style consumes
 *       the helper's fit (left/top/w/h), no inline copy of the
 *       arithmetic survives in PlaybackHost, and a native-only
 *       effect pushes {fsFitW, fsFitH} to the ACTIVE player's
 *       setFullscreenBox while nativeFs holds — session items
 *       to the session embed, plain items to the plain player —
 *       clearing both when it ends; its deps carry nativeFs +
 *       fsFitW + fsFitH, so a rotation re-fires it.
 *   G4  Players (source shape): both native players expose
 *       setFullscreenBox; their in-page scripts size the iframe
 *       AND html + body (the clip boxes) and clear on null; the
 *       box is ref-kept and re-applied after a page rebuild
 *       (onLoadEnd / the ready message); an unchanged box does
 *       not re-inject; the web plain player is a documented
 *       no-op and the web session embed does not implement it.
 *   G5  Guardrails: the orientation lock effect and the native
 *       toggle are byte-identical in shape to v128 (lock keyed
 *       on the derived nativeFs; the toggle only flips the
 *       key); the v128 dock scale is untouched (flag still on,
 *       script still transform-only).
 *   G6  sw.js + buildInfo in lockstep at v130.
 *
 * The native rotation itself can only be proven on the user's
 * phone (APK v14 parakh) — no cloud substitute exists.
 *
 * Run:  node scripts/verify-v130-flows.mjs   (exit 1 on any FAIL)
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
// G1/G2 — the pure fit, driven for real.
// ----------------------------------------------------------------
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v130-'));
const source = read('src/features/playback/fullscreenFit.ts');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'fullscreenFit.cjs');
fs.writeFileSync(modulePath, outputText);
const { fullscreenFit } = require(modulePath);

// The v106 inline arithmetic, reimplemented independently —
// the extraction must reproduce it number for number.
function v106Fit(winW, winH) {
  const w = Math.min(winW, Math.floor((winH * 16) / 9));
  const h = Math.floor((w * 9) / 16);
  return {
    w,
    h,
    left: Math.round((winW - w) / 2),
    top: Math.round((winH - h) / 2),
  };
}
const sweep = [
  [412, 915], [915, 412], [432, 960], [960, 432], [1920, 1080], [1080, 1920],
  [1280, 720], [800, 480], [360, 740], [740, 360], [1024, 768], [768, 1024],
  [200, 400], [1, 1], [0, 0], [3440, 1440],
];
let sweepOk = true;
for (const [w, h] of sweep) {
  const a = fullscreenFit(w, h);
  const b = v106Fit(w, h);
  if (a.w !== b.w || a.h !== b.h || a.left !== b.left || a.top !== b.top) {
    sweepOk = false;
    console.log(`  mismatch at ${w}×${h}: helper ${JSON.stringify(a)} vs v106 ${JSON.stringify(b)}`);
  }
  if (![a.w, a.h, a.left, a.top].every(Number.isFinite)) sweepOk = false;
}
check('G1 fit == v106 arithmetic across the sweep', sweepOk, `${sweep.length} dimension pairs`);

const portrait = fullscreenFit(412, 915);
check(
  'G2 portrait phone fit',
  portrait.w === 412 && portrait.h === 231 && portrait.left === 0 && portrait.top === 342,
  JSON.stringify(portrait),
);
const landscape = fullscreenFit(915, 412);
check(
  'G2 landscape phone fit is full-bleed (fills height, centred)',
  landscape.w === 732 &&
    landscape.h === 411 &&
    landscape.left === 92 &&
    landscape.top === 1 &&
    landscape.w + 2 * landscape.left >= 915 - 1 &&
    landscape.h + 2 * landscape.top >= 412 - 1,
  JSON.stringify(landscape),
);
// The regression sequence from the screenshot: engage in
// portrait (fit A), rotate while engaged (fit B) — B must be
// the landscape fit of the CURRENT window, not A's numbers.
const engaged = fullscreenFit(412, 915);
const rotated = fullscreenFit(915, 412);
check(
  'G2 dims change while fs active → new fit (the screenshot regression)',
  engaged.w === 412 && rotated.w === 732 && rotated.h > engaged.h && rotated.left > 0,
  `engaged ${engaged.w}×${engaged.h} → rotated ${rotated.w}×${rotated.h}@${rotated.left},${rotated.top}`,
);
const tv = fullscreenFit(1920, 1080);
check('G2 TV fit is the exact screen', tv.w === 1920 && tv.h === 1080 && tv.left === 0 && tv.top === 0);

// ----------------------------------------------------------------
// G3 — host wiring.
// ----------------------------------------------------------------
const host = read('src/components/video/PlaybackHost.tsx');
check(
  'G3 host imports the pure fit',
  host.includes("import { fullscreenFit } from '../../features/playback/fullscreenFit';"),
);
check(
  'G3 no inline copy of the fit arithmetic survives in the host',
  !host.includes('Math.floor((windowHeight * 16) / 9)'),
);
check(
  'G3 stage style consumes the helper fit',
  host.includes('left: fsFit.left') && host.includes('top: fsFit.top') &&
    host.includes('const fsFit = fullscreenFit(windowWidth, windowHeight);'),
);
const fsBoxEffect = host.slice(host.indexOf('FULLSCREEN BOX INTO THE NATIVE PLAYERS'));
check('G3 fs-box effect present', fsBoxEffect.length > 0);
check(
  'G3 fs-box effect is native-only and driven by the derived state + live fit',
  fsBoxEffect.includes("if (Platform.OS === 'web') return;") &&
    fsBoxEffect.includes('nativeFs && item?.kind === ') &&
    fsBoxEffect.includes('{ w: fsFitW, h: fsFitH }') &&
    fsBoxEffect.includes('}, [nativeFs, fsFitW, fsFitH, item?.kind, item?.key, item?.sessionId]);'),
);
check(
  'G3 fs-box routes session items to the embed, plain to the player, clears both otherwise',
  fsBoxEffect.includes('sessionEmbedRef.current?.setFullscreenBox?.(box)') &&
    fsBoxEffect.includes('ytRef.current?.setFullscreenBox?.(box)') &&
    fsBoxEffect.includes('sessionEmbedRef.current?.setFullscreenBox?.(null)') &&
    fsBoxEffect.includes('ytRef.current?.setFullscreenBox?.(null)'),
);

// ----------------------------------------------------------------
// G4 — players.
// ----------------------------------------------------------------
const plain = read('src/components/video/YouTubePlayer.tsx');
check(
  'G4 plain player handle declares setFullscreenBox',
  plain.includes('setFullscreenBox: (box: { w: number; h: number } | null) => void;'),
);
check(
  'G4 plain player script sizes iframe + html + body, clears on null',
  plain.includes('function fullscreenBoxScript(') &&
    plain.includes("d.querySelector(\\'iframe\\')") &&
    plain.includes('d.documentElement.style.width') &&
    plain.includes('d.body.style.width') &&
    plain.includes("f.style.width=''"),
);
check(
  'G4 plain player ref-keeps the box, re-applies on load end, skips unchanged',
  plain.includes('const fsBoxRef = useRef<{ w: number; h: number } | null>(null);') &&
    plain.includes('applyFullscreenBox();') &&
    plain.includes('if (!same) applyFullscreenBox();'),
);
const embed = read('src/features/sessions/components/YouTubeEmbed.tsx');
check(
  'G4 session embed handle declares OPTIONAL setFullscreenBox',
  embed.includes('setFullscreenBox?: (box: { w: number; h: number } | null) => void;'),
);
check(
  'G4 session embed script sizes #player + iframe + html + body, clears on null',
  embed.includes('function fullscreenBoxScript(') &&
    embed.includes("d.querySelector('#player')") &&
    embed.includes("d.querySelector('iframe')") &&
    embed.includes("e.style.width=\\'\\';"),
);
check(
  'G4 session embed re-applies the box on the ready message after a rebuild',
  embed.includes('if (fsBoxRef.current != null) applyFullscreenBox();'),
);
const plainWeb = read('src/components/video/YouTubePlayer.web.tsx');
check(
  'G4 web plain player setFullscreenBox is a no-op',
  plainWeb.includes('setFullscreenBox: () => undefined,'),
);
const embedWeb = read('src/features/sessions/components/YouTubeEmbed.web.tsx');
check(
  'G4 web session embed does not implement the optional box',
  !embedWeb.includes('setFullscreenBox'),
);

// ----------------------------------------------------------------
// G5 — guardrails.
// ----------------------------------------------------------------
check(
  'G5 orientation lock still keyed on the derived nativeFs (v128 shape)',
  host.includes('nativeFs\n        ? ScreenOrientation.OrientationLock.LANDSCAPE') &&
    host.includes('ScreenOrientation.OrientationLock.PORTRAIT_UP') &&
    host.includes('}, [nativeFs]);'),
);
check(
  'G5 native toggle still only flips the item key',
  host.includes('setNativeFsKey((cur) => (key != null && cur === key ? null : key));'),
);
check(
  'G5 dock scale untouched (flag on, transform-only script)',
  plain.includes('const MINI_DOCK_SCALE_INJECTION_ENABLED = true;') &&
    plain.includes("f.style.transform='scale(${s})'") &&
    !plain.slice(plain.indexOf('function fullscreenBoxScript'), plain.indexOf('function fullscreenBoxScript') + 1600).includes('transform'),
);

// ----------------------------------------------------------------
// G6 — lockstep.
// ----------------------------------------------------------------
check(
  'G6 sw.js and buildInfo in lockstep at v130',
  read('public/sw.js').includes('haftawari-shell-v130') &&
    read('src/config/buildInfo.ts').includes('haftawari-shell-v130'),
);

console.log(`\nverify-v130-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
