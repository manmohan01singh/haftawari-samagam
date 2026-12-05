#!/usr/bin/env node
/**
 * verify-player-ownership.mjs — exercises the two pure modules
 * behind the single-instance player invariant (player-system
 * fix, 30 Nov 2026):
 *
 * 1. playerOwnership.ts — the ownership registry semantics:
 *    at most one owner per item key; a claim displaces and
 *    reports the displaced owner; only the holder can release;
 *    keys are independent.
 * 2. playerBridge.ts (hosted side) — the wire SessionWatch now
 *    uses to drive PlaybackHost's ONE hosted instance: handle
 *    register/get/unregister, ready + playing replayed to late
 *    subscribers and forgotten on unregister, per-key time and
 *    user-seek fan-out, and independence from the session-embed
 *    side under the SAME key (a video can be a YouTube session
 *    item and a hosted session item in different sessions).
 *
 * The dock → rescue → hand-back sequence is then simulated end
 * to end against the registry, the way PlaybackHost, WatchScreen
 * and SessionWatch actually drive it.
 *
 * Both modules are pure TS (no imports), transpiled with the
 * project's own TypeScript — the verify-player-bridge.mjs
 * pattern. Run: node scripts/verify-player-ownership.mjs
 * (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-ownership-'));
function loadPure(relPath, outName) {
  const source = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const modulePath = path.join(outDir, outName);
  fs.writeFileSync(modulePath, outputText);
  return require(modulePath);
}
const ownership = loadPure('src/features/playback/playerOwnership.ts', 'playerOwnership.cjs');
const bridge = loadPure('src/features/playback/playerBridge.ts', 'playerBridge.cjs');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// ── Ownership: claim / displace / release ─────────────────────────
let owners = {};
check('unclaimed key has no owner', ownership.ownerOf(owners, 'k1'), null);
let r = ownership.claimOwnership(owners, 'k1', 'host');
owners = r.owners;
check('free claim displaces nobody', r.displaced, null);
check('host owns k1 after claim', ownership.ownerOf(owners, 'k1'), 'host');
check('isOwner(host) true', ownership.isOwner(owners, 'k1', 'host'), true);
check('isOwner(watch-rescue) false', ownership.isOwner(owners, 'k1', 'watch-rescue'), false);
r = ownership.claimOwnership(owners, 'k1', 'host');
owners = r.owners;
check('re-claim by the holder is idempotent', r.displaced, null);
r = ownership.claimOwnership(owners, 'k1', 'watch-rescue');
owners = r.owners;
check('rescue claim displaces the host', r.displaced, 'host');
check('rescue owns k1 after the claim', ownership.ownerOf(owners, 'k1'), 'watch-rescue');
owners = ownership.releaseOwnership(owners, 'k1', 'host');
check('release by a non-holder is a no-op', ownership.ownerOf(owners, 'k1'), 'watch-rescue');
owners = ownership.releaseOwnership(owners, 'k1', 'watch-rescue');
check('release by the holder clears the claim', ownership.ownerOf(owners, 'k1'), null);
r = ownership.claimOwnership(owners, 'k2', 'shorts');
owners = r.owners;
check('claims are per-key independent', ownership.ownerOf(owners, 'k1'), null);
check('second key claimed independently', ownership.ownerOf(owners, 'k2'), 'shorts');

// ── The dock → rescue → hand-back sequence, as the app drives it ──
let seq = {};
seq = ownership.claimOwnership(seq, 'vid', 'host').owners; // host opens the item
seq = ownership.claimOwnership(seq, 'vid', 'watch-rescue').owners; // rescue takes over
check('during rescue the host is NOT the owner', ownership.isOwner(seq, 'vid', 'host'), false);
seq = ownership.releaseOwnership(seq, 'vid', 'watch-rescue'); // rescue unmounts
check('after hand-back the key is unclaimed', ownership.ownerOf(seq, 'vid'), null);
seq = ownership.claimOwnership(seq, 'vid', 'host').owners; // host re-claims
check('after hand-back the host owns again', ownership.ownerOf(seq, 'vid'), 'host');
seq = ownership.claimOwnership(seq, 'vid', 'watch-session').owners; // session watch over it
check('a session watch displaces the host', ownership.ownerOf(seq, 'vid'), 'watch-session');
seq = ownership.releaseOwnership(seq, 'vid', 'watch-session');
seq = ownership.claimOwnership(seq, 'vid', 'host').owners;
check('host owns again after the session watch leaves', ownership.ownerOf(seq, 'vid'), 'host');

// ── Hosted bridge: handle lifecycle ───────────────────────────────
const KEY = 'hosted-video-1';
check('no hosted handle before register', bridge.getHostedPlayer(KEY), null);
const calls = [];
const handle = {
  play: () => calls.push('play'),
  pause: () => calls.push('pause'),
  seekTo: (s) => calls.push(`seek:${s}`),
  setRate: (rate) => calls.push(`rate:${rate}`),
  getCurrentTime: () => 77,
};
bridge.registerHostedPlayer(KEY, handle);
check('hosted handle returned after register', bridge.getHostedPlayer(KEY) === handle, true);
bridge.getHostedPlayer(KEY).seekTo(120);
bridge.getHostedPlayer(KEY).setRate(1.12);
check('seek + rate reach the hosted instance', calls.join(','), 'seek:120,rate:1.12');
check('hosted getCurrentTime reaches the instance', bridge.getHostedPlayer(KEY).getCurrentTime(), 77);

// ── Hosted bridge: ready / playing catch-up ───────────────────────
let readyHits = 0;
bridge.emitHostedPlayerReady(KEY);
bridge.onHostedPlayerReady(KEY, () => {
  readyHits += 1;
});
check('late hosted ready subscriber caught up at once', readyHits, 1);
let playingSeen = null;
bridge.emitHostedPlayerPlaying(KEY, true);
bridge.onHostedPlayerPlaying(KEY, (p) => {
  playingSeen = p;
});
check('late hosted playing subscriber caught up at once', playingSeen, true);

// ── Hosted bridge: time + user-seek fan-out is per-key ────────────
const times = [];
const otherTimes = [];
const offTime = bridge.onHostedPlayerTime(KEY, (s) => times.push(s));
bridge.onHostedPlayerTime('other-hosted', (s) => otherTimes.push(s));
bridge.emitHostedPlayerTime(KEY, 33.5);
check('hosted time reaches the key listener', times.join(','), '33.5');
check('hosted time does not leak to other keys', otherTimes.length, 0);
offTime();
bridge.emitHostedPlayerTime(KEY, 40);
check('hosted time stops after unsubscribe', times.join(','), '33.5');
const seeks = [];
bridge.onHostedUserSeek(KEY, (s) => seeks.push(s));
bridge.emitHostedUserSeek(KEY, 200);
check('hosted user-seek fans out', seeks.join(','), '200');

// ── Hosted bridge: unregister forgets instance AND reports ────────
bridge.unregisterHostedPlayer(KEY);
check('no hosted handle after unregister', bridge.getHostedPlayer(KEY), null);
let readyHits2 = 0;
bridge.onHostedPlayerReady(KEY, () => {
  readyHits2 += 1;
});
check('hosted ready is NOT replayed after unregister', readyHits2, 0);
let playingSeen2 = null;
bridge.onHostedPlayerPlaying(KEY, (p) => {
  playingSeen2 = p;
});
check('hosted playing is NOT replayed after unregister', playingSeen2, null);

// ── The two bridge sides are independent under the same key ───────
const SHARED = 'same-video-id';
bridge.registerSessionPlayer(SHARED, {
  play: () => {},
  pause: () => {},
  seekTo: () => {},
  getCurrentTime: () => null,
});
check('session register does not create a hosted handle', bridge.getHostedPlayer(SHARED), null);
bridge.registerHostedPlayer(SHARED, handle);
check('hosted register keeps the session handle', bridge.getSessionPlayer(SHARED) !== null, true);
bridge.unregisterHostedPlayer(SHARED);
check('hosted unregister leaves the session handle', bridge.getSessionPlayer(SHARED) !== null, true);
bridge.unregisterSessionPlayer(SHARED);

// ── Static checks: the by-construction half of the invariant ─────
// The runtime semantics above are only half the guarantee — the
// other half is that no screen can mount a second player for a
// session item at all. These source checks fail the build if a
// future change re-introduces an in-screen session player.
const sessionWatchSrc = fs.readFileSync(
  path.join(repoRoot, 'src', 'screens', 'sessions', 'SessionWatchScreen.tsx'),
  'utf8',
);
check(
  'SessionWatch mounts NO in-screen HostedPlayer',
  sessionWatchSrc.includes('<HostedPlayer') || sessionWatchSrc.includes("video/HostedPlayer'"),
  false,
);
check(
  'SessionWatch drives the hosted instance via the bridge',
  sessionWatchSrc.includes('onHostedPlayerTime') && sessionWatchSrc.includes('getHostedPlayer'),
  true,
);
check(
  'SessionWatch never registers a player itself',
  sessionWatchSrc.includes('registerHostedPlayer') || sessionWatchSrc.includes('registerSessionPlayer'),
  false,
);
const hostSrc = fs.readFileSync(
  path.join(repoRoot, 'src', 'components', 'video', 'PlaybackHost.tsx'),
  'utf8',
);
check(
  'PlaybackHost registers the hosted instance in the bridge',
  hostSrc.includes('registerHostedPlayer'),
  true,
);
check(
  'PlaybackHost claims ownership as host (never displacing)',
  hostSrc.includes("claimOwnership(itemKeyForOwnership, 'host')"),
  true,
);
check(
  'a mini never renders on the session surface for its own session',
  hostSrc.includes('!barHidden && !sessionRouteOwns'),
  true,
);
// SW v107 fullscreen + dock wiring: the live overlay's
// fullscreen control exists on native too (the host carries an
// app-level fullscreen state there), a rejected web
// requestFullscreen falls back to the embed instead of being
// swallowed, the wide full-frame dock cannot be defeated by a
// narrow window snapshot when the stage itself measured wide,
// and a stale watch-session claim is released on the session
// surface so it can never leave a dead black stage.
check(
  'SW v107: native fullscreen toggles the host app-level state',
  hostSrc.includes('setNativeFsKey((cur) =>'),
  true,
);
check(
  'SW v107: fullscreen geometry/overlay consume the unified stageFsActive',
  hostSrc.includes('const stageFsActive = stageFs || nativeFs') &&
    hostSrc.includes('isFullscreen={stageFsActive}'),
  true,
);
// SW v128 (player fix round, defect 1) supersedes the v107
// expectation below: the toggle's fallback is no longer the
// embed's own fullscreen — that leg could strand the viewer in
// a bare-iframe top layer where no app chrome (including the
// Exit chip) can paint. The chain is now viewport → the host's
// app-level state, and the embed leg must be UNREACHABLE from
// the stage toggle (it survives only behind the player bridge
// for the session surface's own caller, outside the toggle).
const toggleStart = hostSrc.indexOf('const toggleStageFullscreen');
const toggleBody =
  toggleStart >= 0
    ? hostSrc.slice(toggleStart, hostSrc.indexOf('}, [webFsKey, nativeFsKey])', toggleStart))
    : '';
check(
  'SW v128: a rejected requestFullscreen falls back to the app-level state, never the embed',
  toggleBody.includes('requestFullscreen().catch(() => {') &&
    toggleBody.includes('setWebFsKey(itemKey)') &&
    !toggleBody.includes('sessionEmbedRef.current?.goFullscreen'),
  true,
);
check(
  'SW v107: wide full-frame mini also accepts a wide captured stage',
  hostSrc.includes('windowWidth >= 1024 || stageW >= 1024'),
  true,
);
check(
  'SW v107: stale watch-session claims are released on the session surface',
  hostSrc.includes("itemOwner === 'watch-session'") &&
    hostSrc.includes("releaseOwnership(item.key, 'watch-session')"),
  true,
);
check(
  'SW v107: the wide session sheet suppresses the duplicate chat strip while the rail is up',
  sessionWatchSrc.includes('wideSession && chatOpen ? null'),
  true,
);
// SW v110 wiring. Item 1: the PLAIN YouTube players (Watch page,
// completed-session replay) gain an app-level fullscreen chrome
// that drives the host's ONE toggle — the v109 fallback chain and
// fsFit geometry are inherited, never re-implemented — gated off
// exactly where the live overlay already carries its own control
// and where the instance is a suppressed rescue standby; the
// persistent Exit chip exists on both overlays (two render
// sites). Item 2: the shared card builder paints a live
// "watching" count ONLY from the caller's fresh live override —
// the feed item's own cache-vintage concurrentViewers can never
// flash as the count again.
check(
  'SW v110: the plain-player fullscreen chrome exists in PlaybackHost',
  hostSrc.includes('function PlainPlayerFullscreenChrome') &&
    hostSrc.includes('<PlainPlayerFullscreenChrome'),
  true,
);
check(
  'SW v110: the plain chrome is gated off the live-overlay case and the suppressed standby',
  hostSrc.includes('!(sessionRouteOwns && item.sessionLive)') &&
    hostSrc.includes('!suppressed &&'),
  true,
);
check(
  'SW v110: the plain chrome drives the shared stage fullscreen toggle + state',
  hostSrc.includes('onFullscreen={toggleStageFullscreen}') &&
    hostSrc.includes('isFullscreen={stageFsActive}'),
  true,
);
check(
  'SW v110: the persistent Exit chip renders on both overlays (live + plain)',
  (hostSrc.match(/accessibilityLabel="Exit full screen"/g) ?? []).length >= 2,
  true,
);
const cardDataSrc = fs.readFileSync(
  path.join(repoRoot, 'src', 'components', 'video', 'cardData.ts'),
  'utf8',
);
check(
  'SW v111: the card live count comes from the fresh live override or the shared funnel fresh copy',
  cardDataSrc.includes('overrides?.liveMeta?.concurrentViewers') &&
    cardDataSrc.includes('freshCachedMetadata(meta.youtubeVideoId)?.concurrentViewers'),
  true,
);
check(
  'SW v110: the stale item-meta watching fallback is gone from the card builder',
  !cardDataSrc.includes('?? meta.concurrentViewers'),
  true,
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
