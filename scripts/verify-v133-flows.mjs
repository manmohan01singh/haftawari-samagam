#!/usr/bin/env node
/**
 * verify-v133-flows.mjs — BACKDATED LIVE (user, 3 Dec 2026).
 *
 * The need, in the user's words: it is 4:14; the samagam should
 * have started live at 4:00; he has NOT gone live yet; he wants
 * to go live NOW with the session counting from 4:00, so every
 * viewer is at the elapsed position (14 min in), all together.
 * The sync engine already supported it (position = serverNow −
 * scheduled_start_at); every create form blocked it with "Start
 * must be in the future".
 *
 * What is asserted here:
 *   R1–R8  The shared rule (src/features/admin/sessionStartRule.ts,
 *          transpiled and driven for real): a past start is
 *          allowed iff the end (start + real length, or the end
 *          override) is still ahead; an already-finished window
 *          is rejected with the one shared error copy; a future
 *          start is untouched; an unknown end never rejects (the
 *          service's known-end gate resolves it); elapsed seconds
 *          are reported for the LIVE-now preview copy.
 *   W1     No "must be in the future" rejection remains anywhere
 *          in src, and every create path judges the start through
 *          the shared rule (Sessions form validation + create
 *          guard, Videos schedule sheet, Videos make-live,
 *          wizard schedule + live, Hosted schedule).
 *   W2     goLiveNow takes the optional started-at and uses it
 *          as the session start (default = now, unchanged);
 *          both Go LIVE flows pass their "Samagam started at"
 *          choice through, and both render the field with the
 *          shared DateTimeField.
 *   W3     The schedule "Starts" fields no longer pass a
 *          minimumDate that would block picking a past time.
 *   V1     sw.js + buildInfo in lockstep at v133.
 *
 * The behaviour itself is proven in a real browser (admin UI
 * creates a backdated session; a fresh guest lands at the
 * elapsed position) — this harness pins the rule + wiring so it
 * cannot silently regress.
 *
 * Run:  node scripts/verify-v133-flows.mjs   (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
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

// ── Load the real rule module ────────────────────────────────
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v133-'));
const source = read('src/features/admin/sessionStartRule.ts');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const modulePath = path.join(outDir, 'sessionStartRule.cjs');
fs.writeFileSync(modulePath, outputText);
const { sessionStartVerdict, START_ALREADY_FINISHED_ERROR } = require(modulePath);

const NOW = Date.parse('2026-12-03T04:14:00+05:30');
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;

// R1: future start — untouched, not live, no elapsed.
{
  const v = sessionStartVerdict(iso(NOW + 60 * MIN), iso(NOW + 180 * MIN), NOW);
  check('R1 future start allowed, not liveNow', v.problem === null && v.liveNow === false && v.elapsedSeconds === 0);
}
// R2: the user's exact case — start 14 min ago, 2 h recording →
// LIVE now at ~14 min in.
{
  const v = sessionStartVerdict(iso(NOW - 14 * MIN), iso(NOW - 14 * MIN + 120 * MIN), NOW);
  check('R2 backdated start within the window is LIVE now', v.problem === null && v.liveNow === true);
  check('R2 elapsed reported as 14 min', v.elapsedSeconds === 14 * 60, `got ${v.elapsedSeconds}`);
}
// R3: start so old the recording would be over → the shared error.
{
  const v = sessionStartVerdict(iso(NOW - 300 * MIN), iso(NOW - 300 * MIN + 120 * MIN), NOW);
  check('R3 already-finished start rejected', v.problem === START_ALREADY_FINISHED_ERROR && v.liveNow === false);
}
// R4: end override governs — start past, override end past → reject.
{
  const v = sessionStartVerdict(iso(NOW - 10 * MIN), iso(NOW - 1 * MIN), NOW);
  check('R4 past end override rejected', v.problem === START_ALREADY_FINISHED_ERROR);
}
// R5: end override in the future rescues a start whose natural
// end would already have passed.
{
  const v = sessionStartVerdict(iso(NOW - 300 * MIN), iso(NOW + 30 * MIN), NOW);
  check('R5 future end override allows the backdate', v.problem === null && v.liveNow === true);
}
// R6: unknown end (length not yet known on the form) never
// rejects — createSession's known-end gate resolves the real end.
{
  const v = sessionStartVerdict(iso(NOW - 14 * MIN), null, NOW);
  check('R6 unknown end + past start allowed as liveNow', v.problem === null && v.liveNow === true);
}
// R7: boundary — end exactly now counts as finished.
{
  const v = sessionStartVerdict(iso(NOW - 120 * MIN), iso(NOW), NOW);
  check('R7 end == now is already finished', v.problem === START_ALREADY_FINISHED_ERROR);
}
// R8: start exactly now is liveNow with zero elapsed.
{
  const v = sessionStartVerdict(iso(NOW), iso(NOW + 60 * MIN), NOW);
  check('R8 start == now is liveNow, elapsed 0', v.problem === null && v.liveNow === true && v.elapsedSeconds === 0);
}
check(
  'R9 error copy is the agreed sentence',
  START_ALREADY_FINISHED_ERROR ===
    'That start has already finished — the video would be over by now. Pick a later start.',
);

// ── Wiring ───────────────────────────────────────────────────
const sessionsScreen = read('src/features/admin/screens/AdminSessionsScreen.tsx');
const videosScreen = read('src/features/admin/screens/AdminVideosScreen.tsx');
const wizard = read('src/features/admin/screens/AdminAddVideoScreen.tsx');
const hosted = read('src/features/admin/screens/AdminHostedScreen.tsx');
const adminService = read('src/features/admin/adminService.ts');

const allSrc = [sessionsScreen, videosScreen, wizard, hosted, adminService].join('\n');
check('W1 no future-only rejection remains', !allSrc.includes('must be in the future'));
check(
  'W1 every create path uses the shared rule',
  sessionsScreen.includes('sessionStartVerdict') &&
    videosScreen.includes('sessionStartVerdict') &&
    wizard.includes('sessionStartVerdict') &&
    hosted.includes('sessionStartVerdict'),
);
check(
  'W1 Sessions form validation + create guard both judge by the rule',
  (sessionsScreen.match(/sessionStartVerdict\(/g) ?? []).length >= 2,
);
check(
  'W2 goLiveNow accepts an optional started-at',
  adminService.includes('startedAtIso?: string | null') &&
    adminService.includes('const startIso = startedAtIso ?? new Date().toISOString();'),
);
check(
  'W2 Videos make-live passes its started-at choice through',
  videosScreen.includes('startedAtIso ?? null') && videosScreen.includes('label="Samagam started at"'),
);
check(
  'W2 wizard live passes its started-at choice through',
  wizard.includes('liveStartedAtIso,') && wizard.includes('label="Samagam started at"'),
);
check(
  'W2 both started-at fields use the shared DateTimeField',
  videosScreen.includes('<DateTimeField') && wizard.includes('<DateTimeField'),
);

// W3: no schedule/live DateTimeField still pins minimumDate to now.
// (The Sessions "Ends" override field never had one; template
// time fields are mode 'time' and unaffected.)
for (const [name, src] of [
  ['AdminSessionsScreen', sessionsScreen],
  ['AdminVideosScreen', videosScreen],
  ['AdminAddVideoScreen', wizard],
  ['AdminHostedScreen', hosted],
]) {
  check(`W3 ${name} has no minimumDate={new Date()} left`, !src.includes('minimumDate={new Date()}'));
}

// ── V1: version lockstep ─────────────────────────────────────
check('V1 sw.js at v133', read('public/sw.js').includes('haftawari-shell-v133'));
check('V1 buildInfo at v133', read('src/config/buildInfo.ts').includes('haftawari-shell-v133'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
