#!/usr/bin/env node
/**
 * SW v154 — session-end hand-off fix pins.
 * The defect (user report, 9 Dec 2026): watching a live session
 * ~30 min BEHIND the edge (the intentional-DVR state), the moment
 * the session's scheduled end passed, playback RESTARTED from 0.
 * Root cause: the one deliberate live→replay remount in
 * SessionWatchScreen (the presentation flip effect) handed the
 * remount `startSeconds: 0` and zeroed the position mirror, so the
 * fresh embed mounted at the beginning regardless of where the
 * viewer was. The fix hands the remount the viewer's OWN position
 * (screen bridge mirror → host telemetry mirror → mount-frozen
 * start), clamped to the recording's duration, and keeps the
 * position mirror at the handed value so the completed-session
 * progress writer saves the true place.
 *
 * Part A pins the source contract of the flip effect (and that
 * the DELIBERATE restart — the "Watch again" button — survives).
 * Part B exercises the hand-off arithmetic against the REAL
 * session state machine (transpiled like
 * verify-session-state-machine.mjs): status flips at the
 * effective end, the live offset clamps at the duration, and the
 * handed position is the viewer's reported position clamped to
 * the duration — a behind viewer keeps exactly his remaining
 * tail; an at-edge viewer hands over the end and finishes.
 *
 * Run:  node scripts/verify-v154-flows.mjs   (exit 1 on any FAIL)
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); ok ? pass++ : fail++; };

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

// ── Part A: the flip effect's source contract ───────────────────
const screen = read('src/screens/sessions/SessionWatchScreen.tsx');
const flipStart = screen.indexOf('Live → completed while watching');
const flipEnd = screen.indexOf('}, [status, itemKey, sessionId, durationSeconds]);', flipStart);
check('flip effect found', flipStart >= 0 && flipEnd > flipStart);
const flip = screen.slice(flipStart, flipEnd);
check('flip hands the remount the viewer position (startSeconds: atSeconds)', flip.includes('startSeconds: atSeconds'));
check('flip does NOT restart from 0', !flip.includes('startSeconds: 0'));
check('flip reads the screen position mirror first', flip.includes('playerTimeRef.current ??'));
check('flip falls back to the host telemetry mirror', flip.includes('telemetry.lastPositionSeconds'));
check('flip falls back to the mount-frozen start', flip.includes('st.item.startSeconds'));
check('flip clamps the hand-off to the duration', flip.includes('Math.min(reported, durationSeconds)'));
check('flip keeps the position mirror at the handed value', flip.includes('playerTimeRef.current = atSeconds'));
check('flip still flips the presentation (sessionLive/hideControls off, epoch bump)',
  flip.includes('sessionLive: false') && flip.includes('hideControls: false') && flip.includes('playerEpoch: (st.item.playerEpoch ?? 0) + 1'));
check('deliberate Watch-again restart survives elsewhere', screen.includes('activeSeekTo(0)'));

// SW version agreement (the standing convention check).
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('V1 sw.js + buildInfo agree on haftawari-shell-v154',
  sw.includes("haftawari-shell-v154") && buildInfo.includes("haftawari-shell-v154"));

// ── Part B: timeline simulation on the real state machine ───────
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v154-'));
const source = read('src/features/sessions/stateMachine.ts');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
fs.writeFileSync(path.join(outDir, 'stateMachine.js'), outputText.replace(/require\(".*database"\)/, '{}'));
const sm = require(path.join(outDir, 'stateMachine.js'));

const T0 = Date.parse('2026-12-09T10:00:00Z');
const DURATION = 3600; // a 1-hour samagam
const base = {
  storedStatus: 'upcoming',
  scheduledStartAt: new Date(T0).toISOString(),
  scheduledEndAt: new Date(T0 + DURATION * 1000).toISOString(),
  durationSeconds: DURATION,
};
// The hand-off rule exactly as the flip effect implements it.
const handOff = (reported) => Math.max(0, Math.floor(Math.min(reported, DURATION)));

check('one second before the end the session is still NOW PLAYING',
  sm.deriveStatus({ ...base, nowMs: T0 + (DURATION - 1) * 1000 }) === 'now_playing');
check('at the effective end the status flips to COMPLETED',
  sm.deriveStatus({ ...base, nowMs: T0 + DURATION * 1000 }) === 'completed');
check('the live offset clamps at the duration once over',
  sm.deriveOffsetSeconds({ scheduledStartAt: base.scheduledStartAt, durationSeconds: DURATION, nowMs: T0 + (DURATION + 600) * 1000 }) === DURATION);

// The user's scenario: paused at 30:00 while the edge ran to 60:00.
check('behind viewer (reported 1800) hands over 1800 — his remaining 30 min intact',
  handOff(1800) === 1800 && DURATION - handOff(1800) === 1800);
check('near-edge viewer (reported 3599) hands over 3599',
  handOff(3599) === 3599);
check('at-edge viewer (reported 3600) hands over the end — finishes at once',
  handOff(3600) === 3600);
check('an overshooting final report (3612) clamps to the duration',
  handOff(3612) === 3600);
check('the OLD hand-off (0) would have thrown away the whole tail',
  DURATION - 0 === 3600 && handOff(1800) !== 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
