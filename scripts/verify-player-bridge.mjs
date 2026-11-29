#!/usr/bin/env node
/**
 * verify-player-bridge.mjs — exercises the session player bridge
 * (src/features/playback/playerBridge.ts), the wire between
 * PlaybackHost (owner of the ONE session player instance) and
 * SessionWatchScreen (its driver) since the seamless-player fix.
 *
 * The bridge is pure TS (no imports), so this script transpiles
 * just that file with the project's own TypeScript and runs
 * assertions in plain Node — the same pattern as
 * verify-session-state-machine.mjs.
 *
 * Cases: handle register/get/unregister; ready + playing are
 * replayed to late subscribers (the dock-return catch-up) and
 * forgotten on unregister (an epoch remount's dead instance must
 * not catch anyone up); time reports fan out only to the key's
 * listeners and stop after unsubscribe. The second half exercises
 * the transition-recovery state machine (transitionRecovery.ts):
 * arm only when playing at the transition, replay then muted
 * escalation, deliberate-pause disarm, window expiry.
 *
 * Run:  node scripts/verify-player-bridge.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-bridge-'));
const source = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'playback', 'playerBridge.ts'),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'playerBridge.cjs');
fs.writeFileSync(modulePath, outputText);
const bridge = require(modulePath);

// The transition-recovery state machine (transitionRecovery.ts)
// is pure like the bridge — transpile and exercise it here too.
const recoverySource = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'playback', 'transitionRecovery.ts'),
  'utf8',
);
const { outputText: recoveryOutput } = ts.transpileModule(recoverySource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const recoveryPath = path.join(outDir, 'transitionRecovery.cjs');
fs.writeFileSync(recoveryPath, recoveryOutput);
const recovery = require(recoveryPath);

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// ── Handle lifecycle ──────────────────────────────────────────────
const KEY = 'video-abc';
check('no handle before register', bridge.getSessionPlayer(KEY), null);
const calls = [];
const handle = {
  play: () => calls.push('play'),
  pause: () => calls.push('pause'),
  seekTo: (s) => calls.push(`seek:${s}`),
  getCurrentTime: () => 42,
};
bridge.registerSessionPlayer(KEY, handle);
check('handle returned after register', bridge.getSessionPlayer(KEY) === handle, true);
bridge.getSessionPlayer(KEY).seekTo(95);
check('seek reaches the instance', calls.join(','), 'seek:95');
check('getCurrentTime reaches the instance', bridge.getSessionPlayer(KEY).getCurrentTime(), 42);

// ── Ready / playing catch-up for late subscribers ─────────────────
let readyHits = 0;
bridge.emitSessionPlayerReady(KEY);
const offReady = bridge.onSessionPlayerReady(KEY, () => {
  readyHits += 1;
});
check('late ready subscriber caught up at once', readyHits, 1);
let playingSeen = null;
bridge.emitSessionPlayerPlaying(KEY, true);
const offPlaying = bridge.onSessionPlayerPlaying(KEY, (p) => {
  playingSeen = p;
});
check('late playing subscriber caught up at once', playingSeen, true);
offReady();
offPlaying();

// ── Time fan-out is per-key and stops after unsubscribe ───────────
const timesA = [];
const timesB = [];
const offTimeA = bridge.onSessionPlayerTime(KEY, (s) => timesA.push(s));
bridge.onSessionPlayerTime('other-key', (s) => timesB.push(s));
bridge.emitSessionPlayerTime(KEY, 12.5);
check('time reaches the key listener', timesA.join(','), '12.5');
check('time does not leak to other keys', timesB.length, 0);
offTimeA();
bridge.emitSessionPlayerTime(KEY, 20);
check('time stops after unsubscribe', timesA.join(','), '12.5');

// ── Unregister forgets the instance AND its reports ───────────────
bridge.unregisterSessionPlayer(KEY);
check('no handle after unregister', bridge.getSessionPlayer(KEY), null);
let readyHits2 = 0;
bridge.onSessionPlayerReady(KEY, () => {
  readyHits2 += 1;
});
check('ready is NOT replayed after unregister', readyHits2, 0);
let playingSeen2 = null;
bridge.onSessionPlayerPlaying(KEY, (p) => {
  playingSeen2 = p;
});
check('playing is NOT replayed after unregister', playingSeen2, null);

// ── Volume / quality reports (live-controls redesign v2) ──────────
// The overlay's volume cluster and settings sheet read the
// embed's own read-back over the bridge: reports fan out per
// key, a late subscriber is caught up with the last-known state
// at once, and unregister forgets them (a dead epoch's volume
// must not describe the remounted instance).
const VK = 'video-volume';
let volSeen = null;
const offVol = bridge.onSessionVolumeState(VK, (s) => {
  volSeen = s;
});
check('no volume replayed before any report', volSeen, null);
bridge.emitSessionVolumeState(VK, { volume: 35, muted: false });
check('volume report reaches the listener', volSeen && volSeen.volume, 35);
let volLate = null;
bridge.onSessionVolumeState(VK, (s) => {
  volLate = s;
});
check('late volume subscriber caught up at once', volLate && volLate.muted, false);
offVol();
bridge.emitSessionVolumeState(VK, { volume: 0, muted: true });
check('volume stops after unsubscribe', volSeen && volSeen.volume, 35);
let volOther = null;
bridge.onSessionVolumeState('other-key', (s) => {
  volOther = s;
});
check('volume does not leak to other keys', volOther, null);
let qualSeen = null;
bridge.onSessionQualityState(VK, (s) => {
  qualSeen = s;
});
check('no quality replayed before any report', qualSeen, null);
bridge.emitSessionQualityState(VK, { current: 'hd720', levels: ['hd720', 'large'] });
check('quality report reaches the listener', qualSeen && qualSeen.current, 'hd720');
check('quality levels ride the same report', qualSeen && qualSeen.levels.join(','), 'hd720,large');
bridge.unregisterSessionPlayer(VK);
let volAfter = 'unset';
bridge.onSessionVolumeState(VK, (s) => {
  volAfter = s;
});
check('volume is NOT replayed after unregister', volAfter, 'unset');
let qualAfter = 'unset';
bridge.onSessionQualityState(VK, (s) => {
  qualAfter = s;
});
check('quality is NOT replayed after unregister', qualAfter, 'unset');

// ── Transition recovery ───────────────────────────────────────────
// A dock/expand arms recovery only when the video was playing as
// the transition began; a self-pause inside the window is answered
// with a replay, the second check escalates to the muted pattern
// (plain player only), a deliberate pause disarms it forever, and
// the window closes for good.
const RK = 'video-recovery';
check(
  'no arm when the video was paused at the transition',
  recovery.armTransitionRecovery(RK, false, 1000),
  null,
);
const rec = recovery.armTransitionRecovery(RK, true, 1000);
check('armed when playing at the transition', rec !== null && rec.key === RK, true);
check(
  'first check replays a self-paused embed',
  recovery.nextRecoveryAction(rec, {
    currentKey: RK,
    reportedPlaying: false,
    now: 1450,
    mutedEscalation: true,
  }),
  'play',
);
check(
  'second check escalates to the muted pattern (plain player)',
  recovery.nextRecoveryAction(rec, {
    currentKey: RK,
    reportedPlaying: false,
    now: 2400,
    mutedEscalation: true,
  }),
  'play-muted',
);
const recSession = recovery.armTransitionRecovery(RK, true, 1000);
recovery.nextRecoveryAction(recSession, {
  currentKey: RK,
  reportedPlaying: false,
  now: 1450,
  mutedEscalation: false,
});
check(
  'second check stays a plain replay without setMuted (session embed)',
  recovery.nextRecoveryAction(recSession, {
    currentKey: RK,
    reportedPlaying: false,
    now: 2400,
    mutedEscalation: false,
  }),
  'play',
);
const recPlaying = recovery.armTransitionRecovery(RK, true, 1000);
check(
  'no action while the embed reports playing',
  recovery.nextRecoveryAction(recPlaying, {
    currentKey: RK,
    reportedPlaying: true,
    now: 1450,
    mutedEscalation: true,
  }),
  'none',
);
check(
  'a check for a different item does nothing',
  recovery.nextRecoveryAction(recPlaying, {
    currentKey: 'other-video',
    reportedPlaying: false,
    now: 1450,
    mutedEscalation: true,
  }),
  'none',
);
const recPaused = recovery.armTransitionRecovery(RK, true, 1000);
recovery.noteRecoveryPauseCommand(recPaused, 1200);
check(
  'a deliberate pause after the transition disarms recovery',
  recovery.nextRecoveryAction(recPaused, {
    currentKey: RK,
    reportedPlaying: false,
    now: 1450,
    mutedEscalation: true,
  }),
  'none',
);
const recExpired = recovery.armTransitionRecovery(RK, true, 1000);
check(
  'no action after the recovery window closes',
  recovery.nextRecoveryAction(recExpired, {
    currentKey: RK,
    reportedPlaying: false,
    now: 1000 + recovery.RECOVERY_WINDOW_MS + 1,
    mutedEscalation: true,
  }),
  'none',
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
