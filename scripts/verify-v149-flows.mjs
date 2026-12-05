#!/usr/bin/env node
/**
 * verify-v149-flows.mjs — SW v149: sign-in greeting reverts to
 * the v1 video (user's order, 5 Dec 2026) + the APK no-play
 * fix. Static assertions against the real sources; the
 * behavioural proof (the exact keyer page exercised in real
 * Chromium with the restored v1 media — streamed routes play,
 * the file:// route under default origin rules posts 'error'
 * instantly, the full cycle posts playing → ended) lives in
 * the round record in ~/memory/2026-12-05.md.
 *
 *   G1  Greeting assets are byte-identical to the v1 set as
 *       shipped in the v143/v144 era: git blob hashes equal
 *       the b1d837db tree (the v142 re-bake — erode+despill,
 *       clean edges), sizes match.
 *   G2  The native device cache uses a fresh generation dir
 *       (greeting-v3/): devices holding v2 files under
 *       greeting-v2/ (or the original bake under greeting/)
 *       can never serve a stale clip against the v1 names.
 *   G3  GreetingPlayer treats the cache as an attempt: a
 *       route state exists, failAttempt switches cache →
 *       stream before any onError, the start watchdog budgets
 *       exist, the WebView is keyed by route (remount per
 *       attempt), and page/WebView errors go to failAttempt,
 *       not straight to onError.
 *   G4  The keyer page itself is untouched: the v142 fringe
 *       math (floor (d - 16) / 24, the 0.22 rim remap) is
 *       still in buildHtml — the fix is routing, not keying.
 *   G5  Overlay contract unchanged: store-armed only, the
 *       16 s safety timeout, tap-to-dismiss Pressable.
 *   V1  sw.js + buildInfo agree on haftawari-shell-v149.
 *
 * Run:  node scripts/verify-v149-flows.mjs   (exit 1 on FAIL)
 */

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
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

function gitBlobHash(buf) {
  const head = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([head, buf])).digest('hex');
}

// ── G1: asset provenance ─────────────────────────────────────
const EXPECTED = {
  'public/greeting/greeting-bg.jpg': { blob: 'a60c2cdf8f981e9f22a3644e84f34219cb313ab0', size: 6241 },
  'public/greeting/signin-greeting.mp4': { blob: '407ed784c8f7c1f5145feb04bd479b2bbfc293ca', size: 3388802 },
  'public/greeting/signin-greeting.webm': { blob: '03b1b5463037a081a3e827749392a70169002dd5', size: 2530559 },
};
for (const [file, exp] of Object.entries(EXPECTED)) {
  const buf = fs.readFileSync(path.join(root, file));
  check(
    `G1 ${path.basename(file)} is the v144-tree v1 asset`,
    buf.length === exp.size && gitBlobHash(buf) === exp.blob,
    `${buf.length} B, blob ${gitBlobHash(buf).slice(0, 8)}`,
  );
}

// ── G2: cache generation ─────────────────────────────────────
const cache = read('src/features/auth/greetingCache.ts');
check('G2 cache dir is the v149 generation', /const CACHE_DIR = .*greeting-v3\//.test(cache));
check('G2 CACHE_DIR does not point at a stale generation', !/const CACHE_DIR = .*greeting-v[12]\//.test(cache));

// ── G3: player fallback structure ────────────────────────────
const player = read('src/features/auth/GreetingPlayer.tsx');
check('G3 route state exists', player.includes("useState<GreetingRoute | null>(null)"));
check(
  'G3 failAttempt falls back cache → stream',
  player.includes("if (route === 'cache')") && player.includes("setRoute('stream')"),
);
check(
  'G3 start watchdog budgets exist',
  player.includes('CACHE_START_BUDGET_MS = 5000') && player.includes('STREAM_START_BUDGET_MS = 10000'),
);
check('G3 WebView remounts per attempt', player.includes('key={route}'));
check(
  'G3 page/WebView errors go to failAttempt',
  player.includes("else if (type === 'error') failAttempt();") && player.includes('onError={failAttempt}'),
);
check(
  'G3 only a stream failure reaches onError',
  (player.match(/cbRef\.current\.onError\(\)/g) || []).length === 1,
);

// ── G4: keyer page untouched ─────────────────────────────────
check(
  'G4 v142 fringe math intact in buildHtml',
  player.includes('var a = (d - 16) / 24;') && player.includes('a <= 0.22 ? 0 : (a - 0.22) / 0.78'),
);

// ── G5: overlay contract ─────────────────────────────────────
const overlay = read('src/features/auth/SignInGreetingOverlay.tsx');
check(
  'G5 overlay contract (store-armed, safety timeout, tap dismiss)',
  overlay.includes('SAFETY_TIMEOUT_MS = 16000') &&
    overlay.includes('useGreetingStore') &&
    overlay.includes('onPress={dismiss}'),
);

// ── V1: version pins ─────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check(
  'V1 sw.js + buildInfo agree on haftawari-shell-v149',
  sw.includes("CACHE_VERSION = 'haftawari-shell-v149'") &&
    buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v149'"),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
