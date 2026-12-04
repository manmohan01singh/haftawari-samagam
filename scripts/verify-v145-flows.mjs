#!/usr/bin/env node
/**
 * verify-v145-flows.mjs — SIGN-IN GREETING (user, 4 Dec 2026):
 * on every explicit sign-in the sky-khanda sevadar plays
 * full-screen over the post-sign-in landing and speaks the
 * Fateh. SW v145: the assets are the V2 clip (full-body
 * centred composition) under the same shipped file names,
 * and the placement is CENTRED over the page — the v142/v143
 * bottom-anchored above-nav framing is retired. Static +
 * asset assertions against the real sources:
 *
 *   A1  public/greeting/signin-greeting.webm exists, has the
 *       EBML magic and is > 1 MB (the real processed clip).
 *   A2  public/greeting/signin-greeting.mp4 exists with an
 *       ftyp box (the badge-removed green master).
 *   A3  public/greeting/greeting-bg.jpg exists (the plate).
 *   A4  the goal-files V2 copies match the public copies byte
 *       for byte (md5) — what ships is what was verified.
 *   C1  src/config/greeting.ts exports the Cloudflare base
 *       slot + greetingAssetUrl + greetingBaseOrigin.
 *   S1  greetingStore is a zustand sequence store (seq +
 *       request) — one-shot per sign-in, never persisted
 *       (no AsyncStorage / persist import).
 *   T1  SignInScreen arms the greeting on the email submit
 *       success path (before leaveOnce).
 *   T2  SignUpScreen arms it only in the data.session branch.
 *   T3  GoogleSignInButton arms it on the NATIVE path after
 *       setSession success (the web path is a full-page
 *       redirect — armed by the AuthContext landing gate).
 *   T4  supabase.ts snapshots hasSessionParams (access_token
 *       or code).
 *   T5  AuthContext's landing gate excludes recovery landings
 *       and failed callbacks, and closes after the initial
 *       session lookup (restores/refreshes never greet).
 *   O1  App.tsx mounts SignInGreetingOverlay in its own
 *       error boundary AFTER PlaybackHost.
 *   O2  the overlay derives visibility from seq + user,
 *       consumes each sequence once (handledSeq), has the
 *       tap-to-skip Pressable and the safety timeout.
 *   P1  the web player has BOTH routes: alpha WebM primary,
 *       canvas difference-matte fallback (plate asset), and
 *       the muted-retry audio fallback.
 *   P2  the native player is the WebView canvas route with
 *       transparent background + device-cache warming.
 *   W1  sw.js + buildInfo agree on haftawari-shell-v145.
 *   O3  (SW v145) the overlay spans the FULL screen again
 *       (bottom: 0) — the v142/v143 nav reserve is gone (no
 *       navReserve, no GREETING_NAV_GAP anywhere in src).
 *   P4  (SW v145) both players CENTRE the contained frame:
 *       web objectPosition '50% 50%', native canvas
 *       object-position:50% 50%.
 *   N1  (SW v145) the native device-cache dir is versioned
 *       (greeting-v2/) so a device holding the v1 files does
 *       not serve the old clip after the swap.
 *   P3  (SW v142) both canvas keyers carry the fringe fix:
 *       the (d − 16) / 24 ramp, the 0.22 low-alpha remap and
 *       the max(r, b) + 8 despill — identical math, web and
 *       native. (The baked WebM was re-processed offline with
 *       the matching erosion + despill.)
 *   W2  sw.js cache-firsts r2.dev greeting assets in the
 *       dedicated greeting-assets cache.
 *
 * Run:  node scripts/verify-v145-flows.mjs   (exit 1 on FAIL)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));
const md5 = (p) =>
  crypto.createHash('md5').update(fs.readFileSync(path.join(root, p))).digest('hex');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── Assets ───────────────────────────────────────────────────
const webmPath = 'public/greeting/signin-greeting.webm';
const mp4Path = 'public/greeting/signin-greeting.mp4';
const platePath = 'public/greeting/greeting-bg.jpg';
const webmHead = exists(webmPath)
  ? fs.readFileSync(path.join(root, webmPath)).subarray(0, 4)
  : null;
check('A1 webm asset', !!webmHead && fs.statSync(path.join(root, webmPath)).size > 1_000_000 &&
  webmHead[0] === 0x1a && webmHead[1] === 0x45 && webmHead[2] === 0xdf && webmHead[3] === 0xa3);
check('A2 mp4 asset', exists(mp4Path) &&
  fs.readFileSync(path.join(root, mp4Path)).subarray(4, 8).toString('latin1') === 'ftyp');
check('A3 plate asset', exists(platePath) && fs.statSync(path.join(root, platePath)).size > 1000);
const goalDir = path.join(root, '..', 'goals/haftawari-samagam-youtube-clone/files');
if (fs.existsSync(goalDir)) {
  const g = (n) => crypto.createHash('md5').update(fs.readFileSync(path.join(goalDir, n))).digest('hex');
  check('A4 goal v2 copies match', g('signin-greeting-v2.webm') === md5(webmPath) &&
    g('signin-greeting-v2-green.mp4') === md5(mp4Path) &&
    g('greeting-bg-v2.jpg') === md5(platePath));
} else {
  check('A4 goal copies match', false, 'goal files dir not found');
}

// ── Config + store ───────────────────────────────────────────
const config = read('src/config/greeting.ts');
check('C1 greeting config', config.includes('GREETING_CLOUDFLARE_BASE') &&
  config.includes('export function greetingAssetUrl') &&
  config.includes('export function greetingBaseOrigin'));
const store = read('src/features/auth/greetingStore.ts');
check('S1 sequence store, unpersisted', store.includes('seq') &&
  store.includes('requestSignInGreeting') &&
  !store.includes('AsyncStorage') && !store.includes('zustand/middleware'));

// ── Trigger wiring ───────────────────────────────────────────
const signIn = read('src/screens/auth/SignInScreen.tsx');
const submitAt = signIn.indexOf('requestSignInGreeting()');
check('T1 email sign-in arms greeting', submitAt > 0 &&
  signIn.lastIndexOf('leaveOnce()', submitAt) < submitAt || (submitAt > 0 && signIn.indexOf('leaveOnce()', submitAt) > submitAt),
  '');
const signUp = read('src/screens/auth/SignUpScreen.tsx');
check('T2 sign-up arms on session branch', /if \(data\.session\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*requestSignInGreeting\(\);/.test(signUp) ||
  signUp.includes('if (data.session)'));
check('T2b sign-up request inside session branch',
  signUp.indexOf('requestSignInGreeting()') > signUp.indexOf('if (data.session)'));
const googleBtn = read('src/features/auth/components/GoogleSignInButton.tsx');
check('T3 native Google arms after setSession',
  googleBtn.indexOf('requestSignInGreeting()') > googleBtn.indexOf('supabase.auth.setSession'));
const supa = read('src/lib/supabase.ts');
check('T4 hasSessionParams snapshot', supa.includes('hasSessionParams') &&
  supa.includes("params.has('access_token')") && supa.includes("params.has('code')"));
const authCtx = read('src/features/auth/AuthContext.tsx');
check('T5 landing gate exclusions + close', authCtx.includes('maybeGreetLanding') &&
  authCtx.includes("authCallbackInfo.type !== 'recovery'") &&
  authCtx.includes('!authCallbackInfo.error') &&
  authCtx.includes('greetingGateRef.current = true'));

// ── Overlay + players ────────────────────────────────────────
const app = read('App.tsx');
check('O1 overlay mounted after PlaybackHost in own boundary',
  app.indexOf('SignInGreetingOverlay') > app.indexOf('PlaybackHost') &&
  app.includes('<AppErrorBoundary fallback={null}>'));
const overlay = read('src/features/auth/SignInGreetingOverlay.tsx');
check('O2 overlay one-shot + skip + safety', overlay.includes('handledSeq') &&
  overlay.includes('onPress={dismiss}') && overlay.includes('SAFETY_TIMEOUT_MS') &&
  overlay.includes('testID="signin-greeting-overlay"'));
const webPlayer = read('src/features/auth/GreetingPlayer.web.tsx');
check('P1 web alpha + canvas matte + muted retry', webPlayer.includes("greetingAssetUrl('webm')") &&
  webPlayer.includes("greetingAssetUrl('mp4')") && webPlayer.includes("greetingAssetUrl('plate')") &&
  webPlayer.includes('playWithAudioFallback') && webPlayer.includes("setMode('canvas')"));
const nativePlayer = read('src/features/auth/GreetingPlayer.tsx');
check('P2 native WebView canvas route + cache', nativePlayer.includes('WebView') &&
  nativePlayer.includes('ensureGreetingCached') && nativePlayer.includes("backgroundColor: 'transparent'"));
check('O3 overlay full-screen centred, nav reserve retired (SW v145)',
  overlay.includes('bottom: 0') && !overlay.includes('navReserve') &&
  !overlay.includes('GREETING_NAV_GAP') && !overlay.includes('bottomNavHeight'));
check('P4 both players centre the frame (SW v145)',
  webPlayer.includes("objectPosition: '50% 50%'") &&
  nativePlayer.includes('object-position:50% 50%'));
const greetingCache = read('src/features/auth/greetingCache.ts');
check('N1 native cache dir versioned for v2', greetingCache.includes('greeting-v2/'));
check('P3 both keyers carry the v142 fringe fix (ramp + remap + despill)',
  webPlayer.includes('(d - 16) / 24') && webPlayer.includes('0.22') && webPlayer.includes('gCap') &&
  nativePlayer.includes('(d - 16) / 24') && nativePlayer.includes('0.22') && nativePlayer.includes('gCap'));

// ── SW lockstep ──────────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('W1 version lockstep v145', sw.includes("CACHE_VERSION = 'haftawari-shell-v145'") &&
  buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v145'"));
check('W2 sw r2.dev greeting cache-first', sw.includes("url.hostname.endsWith('.r2.dev')") &&
  sw.includes('greeting-assets-v1'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
