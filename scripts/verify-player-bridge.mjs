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
 * listeners and stop after unsubscribe.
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
