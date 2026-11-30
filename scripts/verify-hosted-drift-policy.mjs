#!/usr/bin/env node
/**
 * verify-hosted-drift-policy.mjs — exercises the hosted-session
 * drift policy (src/features/sessions/hostedDriftPolicy.ts), the
 * pure decision the SessionWatchScreen hosted drift effect runs
 * every 2 s. The module is pure TS (no imports), so this script
 * transpiles just that file with the project's own TypeScript and
 * drives it in plain Node — the same pattern as
 * verify-overlay-autohide.mjs.
 *
 * The driver mirrors the screen faithfully: a check every 2 s;
 * `advancing` = the reported position moved since the last check;
 * a 'seek' decision moves the simulated player to the seek target
 * (and it then needs one check to rebuffer — position frozen —
 * before it advances again); a 'set-rate' decision changes how
 * fast the simulated position advances.
 *
 * Cases: the 30 Nov 2026 field failure first — a network stall
 * (position frozen while the wall-clock target advances) must
 * produce ZERO seeks and ZERO rate changes across a whole minute
 * (the old rule seeked every ~4 s, discarding the buffer each
 * time). Then: healthy sync does nothing; a moderate gap closes
 * by rate nudge and the nudge lifts inside the deadband; a large
 * sustained gap earns exactly ONE seek (cooldown blocks the
 * next); past-the-edge snaps back; a paused player is never
 * corrected.
 *
 * Run:  node scripts/verify-hosted-drift-policy.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-drift-'));
const source = fs.readFileSync(
  path.join(repoRoot, 'src', 'features', 'sessions', 'hostedDriftPolicy.ts'),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'hostedDriftPolicy.cjs');
fs.writeFileSync(modulePath, outputText);
const { decideHostedDrift, initialHostedDriftState } = require(modulePath);

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

/**
 * Simulated viewer. tick(advanceSeconds) moves the wall clock 2 s;
 * the position advances by `advanceSeconds * rate` unless frozen
 * (stall) or rebuffering after a seek. Returns the decisions the
 * policy issued at this check.
 */
function makeViewer({ startAt = 100 } = {}) {
  const v = {
    nowMs: 0,
    target: startAt,
    position: startAt,
    rate: 1,
    playing: true,
    frozen: false,
    rebufferChecks: 0,
    state: { ...initialHostedDriftState },
    lastReported: null,
    seeks: [],
    rateChanges: [],
  };
  v.tick = () => {
    v.nowMs += 2000;
    v.target += 2;
    if (v.rebufferChecks > 0) {
      v.rebufferChecks -= 1;
    } else if (!v.frozen && v.playing) {
      v.position += 2 * v.rate;
    }
    const reported = v.position;
    const advancing = v.lastReported != null && reported > v.lastReported + 0.02;
    const d = decideHostedDrift({
      targetSeconds: v.target,
      reportedSeconds: reported,
      advancing,
      playerPlaying: v.playing,
      nowMs: v.nowMs,
      state: v.state,
    });
    v.state = d.state;
    if (d.action === 'seek') {
      v.seeks.push({ to: d.toSeconds, targetAtSeek: v.target });
      v.position = d.toSeconds;
      v.rebufferChecks = 1; // a seek costs a rebuffer check
      v.rate = 1; // caller restores 1.0 with every seek
    } else if (d.action === 'set-rate') {
      v.rateChanges.push(d.rate);
      v.rate = d.rate;
    }
    v.lastReported = reported;
    return d;
  };
  return v;
}

// One warm-up tick in sync, so `advancing` is meaningful from the
// scenario's first real check (the screen likewise needs a first
// position report before it can judge motion).
function prime(v) {
  v.tick();
}

// ── 1. THE FIELD FAILURE: a 60 s network stall mid-session ──────
// Position frozen at 100 while the target runs to 160. The old
// rule seeked ~every 4 s. The policy must not seek or nudge at
// all — and when the network recovers, playback resumes from the
// frozen position and the gap is worked off by rate, not a seek.
{
  const v = makeViewer();
  prime(v);
  v.frozen = true;
  for (let i = 0; i < 30; i++) v.tick(); // 60 s of stall
  check('stall: no seeks during a 60s freeze', v.seeks.length, 0);
  check('stall: no rate changes during a 60s freeze', v.rateChanges.length, 0);
  // Network recovers: the viewer is 60 s behind and playing again.
  // First advancing check = strike 1; second = the one allowed
  // seek (large sustained gap) — landing at target − 3.
  v.frozen = false;
  v.tick();
  v.tick();
  check('recovery: exactly one seek after sustained large gap', v.seeks.length, 1);
  check('recovery: seek lands 3s behind the edge', v.seeks[0]?.to, (v.seeks[0]?.targetAtSeek ?? 3) - 3);
}

// ── 2. Healthy sync: nothing happens ────────────────────────────
{
  const v = makeViewer();
  for (let i = 0; i < 15; i++) v.tick();
  check('sync: no seeks', v.seeks.length, 0);
  check('sync: no rate changes', v.rateChanges.length, 0);
}

// ── 3. Moderate gap closes by rate, nudge lifts at the deadband ─
{
  const v = makeViewer();
  v.position -= 6; // 6 s behind (a brief stall already over)
  v.lastReported = v.position; // reports continue from the new position
  let first = null;
  for (let i = 0; i < 40 && v.target - v.position > 2; i++) {
    const d = v.tick();
    if (first == null && d.action !== 'none') first = d;
  }
  check('moderate gap: first action is the gentle nudge', first?.action, 'set-rate');
  check('moderate gap: gentle rate is 1.06', first?.rate, 1.06);
  check('moderate gap: no seek was needed', v.seeks.length, 0);
  // Keep ticking until the nudge lifts (gap ≤ 2 s → restore 1.0).
  for (let i = 0; i < 40 && v.rate !== 1; i++) v.tick();
  check('moderate gap: nudge lifts back to 1.0', v.rate, 1);
}

// ── 4. Bigger moderate gap uses the strong nudge ────────────────
{
  const v = makeViewer();
  prime(v);
  v.position -= 15;
  v.lastReported = v.position;
  const d = v.tick();
  check('15s gap: strong nudge 1.12', d.action === 'set-rate' ? d.rate : null, 1.12);
}

// ── 5. Cooldown: a second large gap inside 30 s earns no seek ───
{
  const v = makeViewer();
  prime(v);
  v.position -= 40;
  v.lastReported = v.position;
  v.tick(); // strike 1
  v.tick(); // strike 2 → seek 1
  check('large gap: first seek fired', v.seeks.length, 1);
  v.position -= 40; // falls far behind again immediately
  v.lastReported = v.position;
  for (let i = 0; i < 6; i++) v.tick(); // 12 s < 30 s cooldown
  check('cooldown: no second seek within 30s', v.seeks.length, 1);
}

// ── 6. Past the edge snaps back ─────────────────────────────────
{
  const v = makeViewer();
  prime(v);
  v.position += 5; // 5 s into the unplayed future
  const d = v.tick();
  check('ahead: seek back to the target', d.action === 'seek' ? d.toSeconds : null, v.target);
}

// ── 7. A paused player is never corrected ───────────────────────
{
  const v = makeViewer();
  v.playing = false;
  v.position -= 50;
  for (let i = 0; i < 10; i++) v.tick();
  check('paused: no seeks', v.seeks.length, 0);
  check('paused: no rate changes', v.rateChanges.length, 0);
}

// ── 8. No position report yet: nothing ──────────────────────────
{
  const d = decideHostedDrift({
    targetSeconds: 500,
    reportedSeconds: null,
    advancing: false,
    playerPlaying: true,
    nowMs: 0,
    state: { ...initialHostedDriftState },
  });
  check('no report: none', d.action, 'none');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
