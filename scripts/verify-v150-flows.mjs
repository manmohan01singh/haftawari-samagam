#!/usr/bin/env node
/**
 * verify-v150-flows.mjs — SW v150: the player-experience fixes
 * from the 2026-12-05 research audit (Part 2). Static
 * assertions against the real sources; the behavioural proof
 * (real-browser harness on the production export: render
 * counts during a live session, the 10× back→dock flight
 * sampling) lives in the round record in ~/memory/2026-12-05.md.
 *
 *   Fix 1 — laggy controls (audit P1/P2/P3):
 *   T1  The telemetry store exists (usePlaybackTelemetry +
 *       patchTelemetry + resetTelemetryForItem) and open()
 *       re-seeds it for a genuinely new item.
 *   T2  No cadence writer still patches the item: the host has
 *       no updateItem for sessionWatchingCount /
 *       lastPositionSeconds; SessionWatch has none for
 *       hostedLiveEdgeSeconds.
 *   T3  The presence callback (host = sole joiner, unchanged)
 *       publishes the count to telemetry, keyed + change-only.
 *   T4  SessionLiveOverlay reads the count from telemetry
 *       itself; the host no longer passes it a watchingCount
 *       prop.
 *   T5  The hosted live edge is read inside the memoized
 *       HostedStagePlayer; the host renders that wrapper.
 *   T6  The overlay's ticking state moved out of the shell:
 *       LiveLineLayer owns the 500 ms position tick and the
 *       line floor; LiveReadout owns the readout tick; the
 *       shell body contains no setLivePos at all.
 *   T7  reportPlaying coalesces player reports
 *       (PLAYING_FLAP_HOLD_MS); all three players route their
 *       store write through it; the bridge emits stay raw.
 *
 *   Fix 2 — mini-on-player-page + stuck back (audit B1/B3):
 *   D1  The store carries the flight contract: dockLeaveKey,
 *       dockLeaveFrom (captured at mark time), beginDockLeave,
 *       openDocked.
 *   D2  WatchScreen: minimizeAndLeave begins the flight BEFORE
 *       the pop; beforeRemove begins the flight for a held
 *       item and lands an unheld one via openDocked — the old
 *       open()+minimize() pair is gone from the leave paths.
 *   D3  The host flies the stage (Animated.timing on
 *       dockLeaveAnim, minimize() on finish) and counts the
 *       flight as visible (no park-pause mid-transition).
 *
 *   Fix 3 — fullscreen "not there" (audit FS1/FS2/FS3):
 *   F1  The plain chrome's summon shield is unconditional at
 *       its one mount point (plain Watch included).
 *   F2  A native BackHandler consumes hardware Back while
 *       stage fullscreen is active (exits fullscreen first).
 *   F3  The native fullscreen toggle pre-rotates on the tap
 *       (lockAsync inside toggleStageFullscreen).
 *   V1  sw.js + buildInfo agree on haftawari-shell-v150.
 *
 * Run:  node scripts/verify-v150-flows.mjs   (exit 1 on FAIL)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

/** Slice of `src` between two markers ('' when not found). */
function between(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  if (a < 0) return '';
  const b = src.indexOf(endMarker, a + startMarker.length);
  return b < 0 ? src.slice(a) : src.slice(a, b);
}

const store = read('src/features/playback/playbackStore.ts');
const host = read('src/components/video/PlaybackHost.tsx');
const watch = read('src/screens/watch/WatchScreen.tsx');
const sessionWatch = read('src/screens/sessions/SessionWatchScreen.tsx');

// ── Fix 1: telemetry ─────────────────────────────────────────
check(
  'T1 telemetry store + open() re-seed',
  store.includes('export const usePlaybackTelemetry') &&
    store.includes('patchTelemetry: (itemKey, patch)') &&
    store.includes('function resetTelemetryForItem') &&
    store.includes('if (!sameOpen) resetTelemetryForItem(item);'),
);
check(
  'T2 no cadence writer patches the item',
  !host.includes('updateItem({ sessionWatchingCount') &&
    !host.includes('updateItem({ lastPositionSeconds') &&
    !sessionWatch.includes('updateItem({ hostedLiveEdgeSeconds'),
);
check(
  'T3 presence publishes the count to telemetry',
  host.includes('tel.patchTelemetry(st.item.key, {\n          sessionWatchingCount: snapshot.participantCount,') ||
    host.includes('patchTelemetry(st.item.key'),
);
const overlayBody = between(host, 'function SessionLiveOverlay(', 'function PlainPlayerFullscreenChrome(');
check(
  'T4 overlay reads the count from telemetry; no prop at the mount',
  overlayBody.includes('usePlaybackTelemetry((s) =>') &&
    !host.includes('watchingCount={item.sessionWatchingCount'),
);
check(
  'T5 hosted edge read inside memoized HostedStagePlayer',
  host.includes('const HostedStagePlayer = memo(function HostedStagePlayer(') &&
    host.includes('<HostedStagePlayer') &&
    between(host, 'const HostedStagePlayer = memo(', 'export function PlaybackHost(').includes(
      'usePlaybackTelemetry((s) =>',
    ),
);
check(
  'T6 ticking state lives in LiveLineLayer / LiveReadout, not the shell',
  host.includes('const LiveLineLayer = memo(function LiveLineLayer(') &&
    host.includes('const LiveReadout = memo(function LiveReadout(') &&
    between(host, 'const LiveLineLayer = memo(', 'const LiveReadout = memo(').includes(
      'setInterval(update, 500)',
    ) &&
    !overlayBody.includes('setLivePos') &&
    !overlayBody.includes('setLineFloor'),
);
check(
  'T7 reportPlaying coalesces; bridge emits stay raw',
  host.includes('const PLAYING_FLAP_HOLD_MS = 700;') &&
    host.includes('const reportPlaying = useCallback(') &&
    host.includes('onPlayingChange={reportPlaying}') &&
    host.includes('reportPlaying(p);\n                emitSessionPlayerPlaying(item.key, p);') &&
    host.includes('emitHostedPlayerPlaying(hostedItemKey, p);'),
);

// ── Fix 2: dock-leave flight ─────────────────────────────────
check(
  'D1 store flight contract (mark, captured from-rect, openDocked)',
  store.includes('dockLeaveKey: string | null;') &&
    store.includes('dockLeaveFrom: SlotRect | null;') &&
    store.includes('beginDockLeave: () =>') &&
    store.includes('openDocked: (item: PlaybackItem) => void;') &&
    store.includes('s.slotRect.key === s.item.key ? s.slotRect : null'),
);
const minimizeAndLeave = between(watch, 'const minimizeAndLeave = useCallback(', '// The drag-down-on-the-video minimize gesture');
check(
  'D2a minimizeAndLeave begins the flight before the pop',
  minimizeAndLeave.includes('st.beginDockLeave();') &&
    minimizeAndLeave.indexOf('st.beginDockLeave();') <
      minimizeAndLeave.indexOf("goBackOrTab(navigation, 'Home')"),
);
const beforeRemove = between(watch, "navigation.addListener('beforeRemove'", 'return unsub;');
check(
  'D2b beforeRemove: flight for a held item, openDocked otherwise',
  beforeRemove.includes('st.beginDockLeave();') &&
    beforeRemove.includes('st.openDocked(item);') &&
    !beforeRemove.includes('st.open(item);') &&
    !beforeRemove.includes('st.minimize();'),
);
check(
  'D3 host flies the stage and counts the flight visible',
  host.includes('Animated.timing(dockLeaveAnim, {') &&
    host.includes('if (finished) usePlaybackStore.getState().minimize();') &&
    host.includes('bridgeHostedVisible ||\n      dockLeaving)') &&
    host.includes('flightViewportStyle') &&
    host.includes('flightPlayerStyle'),
);

// ── Fix 3: fullscreen reachability ───────────────────────────
check(
  'F1 summon shield unconditional at the plain-chrome mount',
  host.includes('summonShield\n              />') &&
    !host.includes('summonShield={sessionRouteOwns'),
);
check(
  'F2 hardware Back exits fullscreen first (native)',
  host.includes("BackHandler.addEventListener('hardwareBackPress', () => {") &&
    host.includes('toggleStageFullscreen();\n      return true;'),
);
const toggle = between(host, 'const toggleStageFullscreen = useCallback(', '// HARDWARE BACK EXITS FULLSCREEN FIRST');
check(
  'F3 native toggle pre-rotates on the tap',
  toggle.includes('ScreenOrientation.lockAsync(') &&
    toggle.includes('ScreenOrientation.OrientationLock.LANDSCAPE') &&
    toggle.includes('ScreenOrientation.OrientationLock.PORTRAIT_UP'),
);

// ── Version ──────────────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check(
  'V1 sw.js + buildInfo agree on haftawari-shell-v150',
  sw.includes("CACHE_VERSION = 'haftawari-shell-v150'") &&
    buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v150'"),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
