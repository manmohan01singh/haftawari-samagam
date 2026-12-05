/**
 * SW v128 verification — the player fix round (from the deep
 * research report of 2026-12-02, hidden_files/
 * player-fix-round-research-2026-12-02.md).
 *
 * What is asserted here (source-shape + state-derivation
 * mirrors, the house style; the REAL behaviour proof is the
 * CDP browser run and, for the native legs, the user's phone):
 *
 *   D1  The stage fullscreen chain is exactly two legs —
 *       viewport requestFullscreen, then the host's app-level
 *       webFsKey state on rejection. The embed wrap/iframe leg
 *       is UNREACHABLE from toggleStageFullscreen (it survives
 *       only in YouTubeEmbed.web's handle + the bridge). Exit
 *       paths (real fullscreen, then app-level state) precede
 *       the engage in the toggle body.
 *   D1b PlainPlayerFullscreenChrome's row is lifted 48px off
 *       the bottom edge — our disc can no longer paint over the
 *       embed's own fullscreen glyph / control bar.
 *   D1c HostedPlayer: the web toggle falls back to a local
 *       app-level state (never enterFullscreen on web), the
 *       chrome consumes the unified fsActive, and a pointer-
 *       move keep-alive inside the wrap pokes the chrome.
 *   D2  Orientation: expo-screen-orientation is a dependency,
 *       app.json stays "portrait", and the lock is driven by an
 *       effect keyed on the DERIVED nativeFs state (LANDSCAPE
 *       in, PORTRAIT_UP out) — the derivation's truth table is
 *       mirrored below: dock / item-change / close all restore
 *       portrait, so a stranded sideways lock is impossible.
 *       Hosted's VideoView carries fullscreenOptions landscape.
 *   D3b Hosted mini fit is pinned to 'contain' ahead of the
 *       videoScale preference; the preference still governs the
 *       full surface.
 *   D3a Native mini full-frame: the scale injection lives in
 *       ONE named function + flag in YouTubePlayer.tsx, the
 *       host drives it through the handle on native only, the
 *       web player's setDocked is a no-op, the phone-web centre
 *       slice math is untouched, and the scale arithmetic maps
 *       a phone stage exactly onto the mini window.
 *
 * Run: node scripts/verify-v128-flows.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

const host = read('src/components/video/PlaybackHost.tsx');
const hosted = read('src/components/video/HostedPlayer.tsx');
const ytNative = read('src/components/video/YouTubePlayer.tsx');
const ytWeb = read('src/components/video/YouTubePlayer.web.tsx');
const embedWeb = read('src/features/sessions/components/YouTubeEmbed.web.tsx');

// ── D1: the two-leg stage chain ──────────────────────────────
const toggleStart = host.indexOf('const toggleStageFullscreen');
const toggleBody =
  toggleStart >= 0
    ? host.slice(toggleStart, host.indexOf('}, [webFsKey, nativeFsKey])', toggleStart))
    : '';
check('D1: stage toggle found', toggleBody.length > 0);
check(
  'D1: toggle requests fullscreen on the stage viewport',
  toggleBody.includes('el.requestFullscreen()') &&
    toggleBody.includes('stageViewportRef.current'),
);
check(
  'D1: rejection engages the app-level state immediately (no timer, no embed leg)',
  toggleBody.includes('requestFullscreen().catch(() => {') &&
    toggleBody.includes('if (itemKey != null) setWebFsKey(itemKey);') &&
    !toggleBody.includes('setTimeout'),
);
check(
  'D1: the embed wrap/iframe leg is unreachable from the stage toggle',
  !toggleBody.includes('sessionEmbedRef.current?.goFullscreen') &&
    !toggleBody.includes('?.goFullscreen?.()'),
);
check(
  'D1: exit paths precede the engage (real fullscreen, then app-level state)',
  toggleBody.indexOf('doc?.fullscreenElement') >= 0 &&
    toggleBody.indexOf('doc?.fullscreenElement') <
      toggleBody.indexOf('requestFullscreen().catch') &&
    toggleBody.indexOf('if (webFsKey != null)') <
      toggleBody.indexOf('requestFullscreen().catch'),
);
check(
  'D1: the embed handle still defines goFullscreen for its non-toggle callers',
  embedWeb.includes('goFullscreen: () => {'),
);

// ── D1b: plain chrome lifted off the embed's control bar ────
const plainStart = host.indexOf('const stylesPlainFs');
const plainBlock =
  plainStart >= 0 ? host.slice(plainStart, host.indexOf('});', plainStart)) : '';
check(
  'D1b: plain fullscreen row sits 48px above the bottom edge',
  plainBlock.includes('bottom: 48') && !plainBlock.includes('bottom: 0,'),
);

// ── D1c: hosted two-leg fallback + pointer keep-alive ───────
const hToggleStart = hosted.indexOf('const toggleFullscreen');
const hToggleBody =
  hToggleStart >= 0
    ? hosted.slice(hToggleStart, hosted.indexOf('}, [appFs]);', hToggleStart))
    : '';
check('D1c: hosted toggle found', hToggleBody.length > 0);
check(
  'D1c: hosted web rejection falls back to the app-level state',
  hToggleBody.includes('.catch(() => setAppFs(true))'),
);
check(
  'D1c: hosted web no-API path also lands in the app-level state',
  hToggleBody.includes('setAppFs(true);'),
);
check(
  'D1c: enterFullscreen is native-only (downstream of the whole web branch)',
  hToggleBody.indexOf('enterFullscreen') >
    hToggleBody.lastIndexOf('setAppFs(true)'),
);
check(
  'D1c: chrome consumes the unified fsActive (wrap geometry + glyph)',
  hosted.includes('fsActive && styles.wrapFullscreen') &&
    hosted.includes("fsActive ? 'fullscreen-exit' : 'fullscreen'"),
);
check(
  'D1c: pointer-move inside the wrap pokes the chrome (TV remote keep-alive)',
  hosted.includes("doc.addEventListener('mousemove', onMove)") &&
    hosted.includes("doc.addEventListener('pointermove', onMove)") &&
    hosted.includes('if (wrap.contains(e.target)) pokeControls();'),
);

// ── D2: orientation wiring ───────────────────────────────────
check(
  'D2: expo-screen-orientation installed and imported by the host',
  read('package.json').includes('"expo-screen-orientation"') &&
    host.includes("import * as ScreenOrientation from 'expo-screen-orientation';"),
);
check(
  'D2: app.json orientation stays portrait (runtime lock is fullscreen-scoped)',
  JSON.parse(read('app.json')).expo.orientation === 'portrait',
);
check(
  'D2: the lock effect is keyed on the derived nativeFs state',
  host.includes('}, [nativeFs]);') &&
    host.includes('ScreenOrientation.OrientationLock.LANDSCAPE') &&
    host.includes('ScreenOrientation.OrientationLock.PORTRAIT_UP'),
);
check(
  'D2: nativeFs derivation is item-keyed + full-mode (unchanged formula)',
  host.includes(
    "nativeFsKey != null && item != null && item.key === nativeFsKey && mode === 'full'",
  ),
);
// Truth-table mirror of the derivation + lock choice: every
// exit from fullscreen must map back to PORTRAIT_UP.
const deriveNativeFs = (key, item, mode) =>
  key != null && item != null && item.key === key && mode === 'full';
const lockFor = (fs) => (fs ? 'LANDSCAPE' : 'PORTRAIT_UP');
const itemA = { key: 'a' };
check(
  'D2: truth table — engage locks landscape; dock/item-change/close restore portrait',
  lockFor(deriveNativeFs('a', itemA, 'full')) === 'LANDSCAPE' &&
    lockFor(deriveNativeFs('a', itemA, 'mini')) === 'PORTRAIT_UP' &&
    lockFor(deriveNativeFs('a', { key: 'b' }, 'full')) === 'PORTRAIT_UP' &&
    lockFor(deriveNativeFs('a', null, 'full')) === 'PORTRAIT_UP' &&
    lockFor(deriveNativeFs(null, itemA, 'full')) === 'PORTRAIT_UP',
);
check(
  'D2: hosted VideoView opens its native fullscreen in landscape',
  hosted.includes("fullscreenOptions={{ enable: true, orientation: 'landscape' }}"),
);

// ── D3b: hosted mini fit pin ─────────────────────────────────
check(
  'D3b: mini fit pinned to contain ahead of the videoScale preference',
  hosted.includes("const contentFit = mini ? 'contain' : videoScale === 'fill' ? 'cover' : 'contain';"),
);

// ── D3a: native mini full-frame scale injection ─────────────
check(
  'D3a: injection isolated in one named function + revert flag (native player)',
  ytNative.includes('const MINI_DOCK_SCALE_INJECTION_ENABLED = true;') &&
    ytNative.includes('function miniDockScaleScript(docked: boolean, scale: number)') &&
    ytNative.includes("f.style.transform='scale(${s})'"),
);
check(
  'D3a: dock state re-applied after a WebView reload (onLoadEnd)',
  ytNative.includes('miniDockScaleScript(dockStateRef.current.docked, dockStateRef.current.scale)'),
);
check(
  'D3a: the web player setDocked is a deliberate no-op',
  ytWeb.includes('setDocked: () => undefined,'),
);
const dockFxStart = host.indexOf('NATIVE MINI FULL-FRAME (SW v128');
const dockFxBlock =
  dockFxStart >= 0 ? host.slice(dockFxStart, host.indexOf(']);', dockFxStart)) : '';
check(
  'D3a: host drives the handle on native only, with the stage→window scale',
  dockFxBlock.includes("if (Platform.OS === 'web') return;") &&
    dockFxBlock.includes('MINI_BOX_WIDTH / stageW') &&
    dockFxBlock.includes('ytRef.current?.setDocked(docked, scale);'),
);
check(
  'D3a: phone-web centre slice math untouched',
  host.includes('(MINI_BOX_WIDTH - stageW) / 2') &&
    host.includes('(MINI_BOX_VIDEO_HEIGHT - stageH) / 2'),
);
// Arithmetic mirror: a 412-wide phone stage (stageH = 412·9/16)
// scaled by MINI_BOX_WIDTH/stageW lands exactly on the mini
// window (200 × 112.5).
const MINI_BOX_WIDTH = 200;
const MINI_BOX_VIDEO_HEIGHT = MINI_BOX_WIDTH / (16 / 9);
const stageW = 412;
const stageH = (stageW * 9) / 16;
const scale = MINI_BOX_WIDTH / stageW;
check(
  'D3a: scale arithmetic maps the frozen stage exactly onto the mini window',
  Math.abs(stageW * scale - MINI_BOX_WIDTH) < 0.01 &&
    Math.abs(stageH * scale - MINI_BOX_VIDEO_HEIGHT) < 0.01,
  `scale=${scale.toFixed(4)}`,
);

check(
  'sw.js and buildInfo in lockstep at v128',
  read('public/sw.js').includes('haftawari-shell-v128') &&
    read('src/config/buildInfo.ts').includes('haftawari-shell-v128'),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
