#!/usr/bin/env node
/**
 * SW v155 — SessionWatch → hosted-asset merge pins.
 * The decision (user, 9 Dec 2026): wire sessions to the hosted
 * copy. If a READY hosted asset exists for the session's video
 * row, the session plays the hosted copy (HostedPlayer — the only
 * path with background play, drift-policy catch-up and exact
 * resume); otherwise the session falls back to the YouTube embed
 * exactly as before. Plain Watch keeps the embed ALWAYS.
 *
 * Part A pins the merge's source contract in SessionWatchScreen:
 * the asset read (ready-only, failure → embed), the isHosted
 * computation, the open-effect gates (kind is mount-frozen, so
 * the open must WAIT for the read), both item constructions
 * deriving kind from isHosted, the v154 flip surviving untouched
 * and kind-agnostic, and WatchScreen never consulting the asset.
 * Part B runs the decision table the screen computes (a mirror
 * of the exact expressions) over the meaningful cases.
 *
 * Run:  node scripts/verify-v155-flows.mjs   (exit 1 on any FAIL)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); ok ? pass++ : fail++; };

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

// ── Part A: source contract ─────────────────────────────────────
const screen = read('src/screens/sessions/SessionWatchScreen.tsx');
check('screen imports fetchHostedAsset from features/hosted',
  screen.includes("import { fetchHostedAsset } from '../../features/hosted';"));
const mergeStart = screen.indexOf('SessionWatch → hosted-asset merge (SW v155');
check('merge block present', mergeStart >= 0);
const merge = screen.slice(mergeStart, screen.indexOf('const isHosted', mergeStart));
check('asset read runs fetchHostedAsset for the video row', merge.includes('fetchHostedAsset(videoRowId)'));
check('only a READY asset counts', merge.includes("asset?.status === 'ready'"));
check('a failed asset read resolves to the embed (ready: false in catch)',
  merge.includes('setHostedAssetState({ videoId: videoRowId, ready: false })'));
check('asset state is keyed by video row id (no cross-video leak)',
  merge.includes('hostedAssetState?.videoId === videoRowId'));
check('pending = youtube-source video whose read has not landed',
  merge.includes("videoSource !== 'hosted'") && merge.includes('hostedAssetState?.videoId !== videoRowId'));
check('isHosted = source hosted OR ready asset',
  screen.includes("const isHosted = videoSource === 'hosted' || hostedAssetReady;"));

const openStart = screen.indexOf('Catalogue #31: a FRESH open of a completed session waits');
check('main open effect found', openStart >= 0);
const openSlice = screen.slice(screen.lastIndexOf('useEffect(() => {', openStart), screen.indexOf('resumeState]);', openStart));
check('main open effect waits for the asset read', openSlice.includes('if (hostedAssetPending) return;'));
check('main open effect deps carry hostedAssetPending', openSlice.includes('hostedAssetPending, status, joinReady'));
const kindCount = (screen.match(/kind: isHosted \? 'hosted' : 'youtube'/g) || []).length;
check('both item constructions derive kind from isHosted (open + dock)', kindCount === 2);
const dockStart = screen.indexOf('if (!session || !video) return;');
const dockSlice = screen.slice(dockStart, screen.indexOf('sessionPaused]);', dockStart));
check('dock hand-back also waits for the asset read', dockSlice.includes('if (hostedAssetPending) return;'));

// v154 flip preserved and kind-agnostic (it patches the held item
// whatever its kind — hosted items ride the same epoch patch).
const flipStart = screen.indexOf('Live → completed while watching');
const flipEnd = screen.indexOf('}, [status, itemKey, sessionId, durationSeconds]);', flipStart);
const flip = screen.slice(flipStart, flipEnd);
check('v154 flip intact (hands atSeconds, never 0)',
  flip.includes('startSeconds: atSeconds') && !flip.includes('startSeconds: 0'));
check('v154 flip is kind-agnostic (no isHosted branch inside)', !flip.includes('isHosted'));

// Plain Watch keeps the YouTube embed always: it never consults
// the hosted-asset read.
const watch = read('src/screens/watch/WatchScreen.tsx');
check('plain Watch never consults fetchHostedAsset', !watch.includes('fetchHostedAsset'));

// SW version agreement (standing convention).
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('SW version agreement: buildInfo == sw.js (v155)',
  buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v155'") && sw.includes("CACHE_VERSION = 'haftawari-shell-v155'"));

// ── Part B: the decision table (mirror of the screen's logic) ──
function decide({ source, assetState, videoId }) {
  const hostedAssetReady = !!videoId && assetState?.videoId === videoId && assetState.ready;
  const pending = !!videoId && source !== 'hosted' && assetState?.videoId !== videoId;
  const isHosted = source === 'hosted' || hostedAssetReady;
  return pending ? 'wait' : isHosted ? 'hosted' : 'youtube';
}
const V = 'row-1';
check('hosted-source video → hosted (asset irrelevant)', decide({ source: 'hosted', assetState: null, videoId: V }) === 'hosted');
check('youtube video + READY asset → hosted', decide({ source: 'youtube', assetState: { videoId: V, ready: true }, videoId: V }) === 'hosted');
check('youtube video + asset still processing → youtube embed', decide({ source: 'youtube', assetState: { videoId: V, ready: false }, videoId: V }) === 'youtube');
check('youtube video + no asset row → youtube embed', decide({ source: 'youtube', assetState: { videoId: V, ready: false }, videoId: V }) === 'youtube');
check('youtube video + read in flight → open waits', decide({ source: 'youtube', assetState: null, videoId: V }) === 'wait');
check('asset state for a DIFFERENT video → open waits (no leak)', decide({ source: 'youtube', assetState: { videoId: 'row-2', ready: true }, videoId: V }) === 'wait');
check('hosted-source video never waits on the read', decide({ source: 'hosted', assetState: null, videoId: V }) === 'hosted');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
