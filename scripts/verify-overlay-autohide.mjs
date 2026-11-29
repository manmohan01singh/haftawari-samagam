#!/usr/bin/env node
/**
 * verify-overlay-autohide.mjs — exercises the session live
 * overlay's auto-hide planning (src/features/playback/
 * overlayAutoHide.ts), the pure decision PlaybackHost's
 * SessionLiveOverlay effect runs. The module is pure TS (no
 * imports), so this script transpiles just that file with the
 * project's own TypeScript and runs assertions in plain Node —
 * the same pattern as verify-player-bridge.mjs.
 *
 * The driver below mirrors the component effect faithfully:
 * state = { visible, playing, deadline, timerArmedUntil }; every
 * visible/playing change re-plans (the old timer is cleared, the
 * plan's deadline is remembered, a new timer is armed for
 * delayMs); when the clock reaches an armed timer while still
 * visible, the overlay hides and the deadline clears.
 *
 * Cases: continuous play hides at 3 s; rapid playing↔buffering
 * flaps still hide after ~3 s of ACCUMULATED playing (the
 * "black ptti" screenshot defect — the old restart-a-timer logic
 * never accumulated 3 s of continuous play on a flapping live
 * stream, so the overlay stayed up indefinitely); paused never
 * hides; a deadline that expired during a long pause earns a
 * fresh window on resume; hide clears the deadline so the next
 * showing starts full.
 *
 * Run:  node scripts/verify-overlay-autohide.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-autohide-'));
const source = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'playback', 'overlayAutoHide.ts'),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'overlayAutoHide.cjs');
fs.writeFileSync(modulePath, outputText);
const { planOverlayHide, OVERLAY_AUTOHIDE_MS } = require(modulePath);

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// ── Driver: a faithful mirror of the component effect ────────────
function makeOverlay() {
  return { visible: true, playing: false, deadline: null, timerArmedUntil: null, now: 0 };
}
function replan(o) {
  const plan = planOverlayHide({
    visible: o.visible,
    playing: o.playing,
    deadline: o.deadline,
    now: o.now,
  });
  o.deadline = plan.deadline;
  o.timerArmedUntil = plan.delayMs == null ? null : o.now + plan.delayMs;
}
function advance(o, ms) {
  const target = o.now + ms;
  if (o.timerArmedUntil != null && o.timerArmedUntil <= target) {
    // The timer fires: hide, clear the deadline, re-plan (which,
    // hidden, keeps the deadline cleared and arms nothing).
    o.now = o.timerArmedUntil;
    o.visible = false;
    o.deadline = null;
    o.timerArmedUntil = null;
    replan(o);
  }
  o.now = target;
}
function setPlaying(o, p) {
  o.playing = p;
  replan(o);
}
function tap(o) {
  o.visible = !o.visible;
  replan(o);
}

// ── Budget constant ────────────────────────────────────────────────
check('auto-hide budget is 3 s', OVERLAY_AUTOHIDE_MS, 3000);

// ── A: continuous play hides at exactly 3 s ───────────────────────
{
  const o = makeOverlay();
  setPlaying(o, true);
  check('A: timer armed at 3000', o.timerArmedUntil, 3000);
  advance(o, 2999);
  check('A: still visible at 2999 ms', o.visible, true);
  advance(o, 1);
  check('A: hidden at 3000 ms of play', o.visible, false);
  check('A: deadline cleared on hide', o.deadline, null);
}

// ── B: rapid flapping still hides on accumulated playing time ────
{
  const o = makeOverlay();
  setPlaying(o, true); // t=0, deadline 3000
  advance(o, 800);
  setPlaying(o, false); // buffering flap at 800
  check('B: flap clears the timer, keeps the deadline', `${o.timerArmedUntil}/${o.deadline}`, 'null/3000');
  advance(o, 400);
  setPlaying(o, true); // resume at 1200
  check('B: resume re-arms only the remaining 1800 ms', o.timerArmedUntil, 3000);
  advance(o, 800);
  setPlaying(o, false); // flap at 2000
  advance(o, 400);
  setPlaying(o, true); // resume at 2400
  check('B: second resume re-arms the remaining 600 ms', o.timerArmedUntil, 3000);
  advance(o, 599);
  check('B: still visible at 2999 ms accumulated', o.visible, true);
  advance(o, 1);
  check('B: hidden at 3000 ms accumulated playing', o.visible, false);
}

// ── C: paused never hides ──────────────────────────────────────────
{
  const o = makeOverlay();
  replan(o); // shown while paused (e.g. opened paused)
  check('C: no timer while paused', o.timerArmedUntil, null);
  advance(o, 60000);
  check('C: still visible after 60 s paused', o.visible, true);
}

// ── D: a deadline expired during a long pause earns a fresh window ─
{
  const o = makeOverlay();
  setPlaying(o, true); // t=0, deadline 3000
  advance(o, 1000);
  setPlaying(o, false); // long pause at 1000
  advance(o, 10000); // t=11000, deadline long past
  check('D: still visible after the long pause', o.visible, true);
  setPlaying(o, true); // resume at 11000
  check('D: resume earns a fresh 3 s window', o.timerArmedUntil, 14000);
  advance(o, 3000);
  check('D: hidden 3 s after resume', o.visible, false);
}

// ── E: tap-hide then tap-show starts a full fresh window ──────────
{
  const o = makeOverlay();
  setPlaying(o, true);
  advance(o, 1000);
  tap(o); // hide at 1000
  check('E: tap hides immediately', o.visible, false);
  check('E: tap-hide clears the deadline', o.deadline, null);
  advance(o, 5000);
  tap(o); // show again at 6000, still playing
  check('E: re-show arms a full fresh window', o.timerArmedUntil, 9000);
  advance(o, 3000);
  check('E: hidden after the fresh window', o.visible, false);
}

// ── F: mid-window pause keeps the overlay until play resumes ──────
{
  const o = makeOverlay();
  setPlaying(o, true);
  advance(o, 2500);
  setPlaying(o, false); // user pauses at 2500 (500 ms of budget left)
  advance(o, 30000);
  check('F: pause holds the overlay indefinitely', o.visible, true);
  setPlaying(o, true); // resume long after the deadline passed
  check('F: resume after expiry earns a fresh window, not an instant hide', o.timerArmedUntil, o.now + 3000);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
