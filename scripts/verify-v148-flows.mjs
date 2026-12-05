#!/usr/bin/env node
/**
 * verify-v148-flows.mjs — SW v148, the "no problem left" round
 * (user report, 5 Dec 2026). Static + pure-logic assertions
 * against the real sources; the behavioural proofs (header
 * cycles, scroll profile, Shorts no-repeat) live in the
 * real-browser acceptance run recorded in ~/workspace/v148.
 *
 *   H1  Header is an ABSOLUTE OVERLAY: HomeScreen renders the
 *       header block in a position:absolute overlay style and
 *       NO in-flow clip/slide pair remains.
 *   H2  The header animation is transform-only on the NATIVE
 *       driver, with a single owned handle stopped before
 *       every restart and a completion re-pin.
 *   H3  Direction detection accumulates (hysteresis): hide at
 *       >= 28 px sustained down (past block height + 36), show
 *       at <= -10 px sustained up; y <= 48 always shows;
 *       scroll-end restore wired on all three Home lists.
 *   H4  The three Home lists carry paddingTop = headerBlockH
 *       (the overlay's compensation) and the feed list sets
 *       removeClippedSubviews={false} (glow overflow rule).
 *   H5  headerBlockH measurements below 40 px are rejected
 *       (a clipped measurement can never shrink the geometry).
 *   A1  ambientMath: AMBIENT_GLOW_HALO_PX = 72; the edge-stop
 *       profile still reaches ground 1 at offset 0 and 0 at
 *       offset 1, monotonically (pure-logic drive).
 *   A2  FeedCard's glow box hugs the thumbnail: top -HALO,
 *       height thumb + 2*HALO, boxHeight thumb + 2*HALO.
 *   A3  Web bake: gradients anchored at the frame edges
 *       (createLinearGradient(0, 0, runX / (0, 0, 0, runTop),
 *       right/bottom at W/H) and no leftX/topY geometry left.
 *   A4  Native backdrop: glow image fills the halo box
 *       (left/right/top 0, height boxHeight) and its fade
 *       runs derive from the halo/side bleed.
 *   S1  watchedShorts cap is 2000 (the no-repeat memory must
 *       cover the deepened pool).
 *   S2  shortsFeed exports the deep pager fetchMoreShorts,
 *       walking fetchChannelUploads continuation tokens with
 *       id + hard-title exclusion.
 *   S3  ShortsScreen: no cycle loop remains (no MAX_CYCLES /
 *       setCycles), items are keyed by the video's own id,
 *       the ordered pool EXCLUDES watched ids, onEndReached
 *       drives the deep pager.
 *   S4  Shorts parity: ShortMeta renders the Subscribe pill
 *       (useChannelFollow) and the top bar carries the
 *       Shorts wordmark + a Search action.
 *   V1  sw.js + buildInfo agree on haftawari-shell-v148.
 *
 * SW v152 SUPERSESSION NOTE: the ambient checks A1–A4
 * describe the v148 halo mechanism, which the user rejected
 * on his phone and SW v152 replaced with the confined
 * colour-field design (verify-v152-flows.mjs carries the
 * live contract); V1's version pin is likewise superseded.
 * The header checks H1–H5 and Shorts checks S1–S4 remain
 * live descriptions of the current app.
 * * Run:  node scripts/verify-v148-flows.mjs   (exit 1 on FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const require = createRequire(path.join(root, 'package.json'));

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

function loadPure(rel, outName) {
  const ts = require('typescript');
  const src = read(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const p = path.join('/tmp', outName);
  fs.writeFileSync(p, out);
  return require(p);
}

// ── Header ────────────────────────────────────────────────────
const home = read('src/screens/home/HomeScreen.tsx');
check('H1 header overlay, no in-flow clip',
  home.includes("headerOverlay: {") &&
  home.includes("position: 'absolute'") &&
  !home.includes('headerClipStyle') &&
  !home.includes('headerSlideStyle'));
check('H2 native-driver transform + owned animation handle',
  home.includes('useNativeDriver: true') &&
  home.includes('headerAnimHandleRef.current?.stop()') &&
  home.includes('if (finished) headerAnim.setValue(headerHidden ? 1 : 0)'));
check('H3 hysteresis thresholds + scroll-end restore',
  home.includes('headerAccumRef.current >= 28 && y > headerBlockH + 36') &&
  home.includes('headerAccumRef.current <= -10') &&
  home.includes('if (y <= 48)') &&
  (home.match(/onMomentumScrollEnd={handleFeedScrollEndForHeader}/g) || []).length >= 3);
check('H4 lists padded + feed clipping off',
  (home.match(/paddingTop: headerBlockH/g) || []).length >= 3 &&
  home.includes('removeClippedSubviews={false}'));
check('H5 implausible header measurements rejected',
  home.includes('if (h < 40 || h > 320) return;'));

// ── Ambient ───────────────────────────────────────────────────
const math = loadPure('src/features/home/ambient/ambientMath.ts', 'ambientMath-v148.cjs');
check('A1 halo constant + edge profile',
  math.AMBIENT_GLOW_HALO_PX === 72 &&
  math.glowEdgeGroundAt(0) === 1 &&
  math.glowEdgeGroundAt(1) === 0 &&
  math.glowEdgeGroundAt(0.25) > math.glowEdgeGroundAt(0.5) &&
  math.glowEdgeGroundAt(0.5) > math.glowEdgeGroundAt(0.75),
  `ground(0.5)=${math.glowEdgeGroundAt(0.5)}`);
const feedCard = read('src/components/video/FeedCard.tsx');
check('A2 FeedCard glow box hugs the thumbnail',
  feedCard.includes('top: -AMBIENT_GLOW_HALO_PX') &&
  feedCard.includes('height: glowThumbHeight + AMBIENT_GLOW_HALO_PX * 2') &&
  feedCard.includes('boxHeight={glowThumbHeight + AMBIENT_GLOW_HALO_PX * 2}'));
const bake = read('src/features/home/ambient/glowImage.web.ts');
check('A3 web bake edge-anchored, no box-in-frame geometry',
  bake.includes('createLinearGradient(0, 0, runX, 0)') &&
  bake.includes('createLinearGradient(0, 0, 0, runTop)') &&
  bake.includes('createLinearGradient(W, 0, W - runX, 0)') &&
  !bake.includes('g.leftX') && !bake.includes('g.topY'));
const backdropNative = read('src/features/home/ambient/AmbientBackdrop.tsx');
check('A4 native glow fills the halo box, halo runs',
  backdropNative.includes('AMBIENT_GLOW_HALO_PX / boxHeight') &&
  backdropNative.includes('height: boxHeight > 0 ? boxHeight') &&
  !backdropNative.includes('AMBIENT_GLOW_EXPAND'));

// ── Shorts ────────────────────────────────────────────────────
const watched = read('src/features/shorts/watchedShorts.ts');
check('S1 watched memory cap 2000', watched.includes('MAX_WATCHED_SHORTS = 2000'));
const feed = read('src/features/shorts/shortsFeed.ts');
check('S2 deep pager walks API tokens with exclusion',
  feed.includes('export async function fetchMoreShorts') &&
  feed.includes('fetchChannelUploads(') &&
  feed.includes('excludeIds.has(id)') &&
  feed.includes('excludeTitles.has(t)'));
const shorts = read('src/screens/shorts/ShortsScreen.tsx');
check('S3 no loop; unseen-only; pager on end-reached',
  !shorts.includes('MAX_CYCLES') && !shorts.includes('setCycles') &&
  shorts.includes('return pool.filter((it) => !snap.has(it.meta.youtubeVideoId))') &&
  shorts.includes('onEndReached={handleEndReached}') &&
  shorts.includes('key: item.meta.youtubeVideoId'));
check('S4 parity: Subscribe pill + Shorts top bar',
  shorts.includes('useChannelFollow(item.channelId)') &&
  shorts.includes('styles.subscribePill') &&
  shorts.includes("openRoot('Search')") &&
  shorts.includes('topBarTitle'));

// ── Version ───────────────────────────────────────────────────
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check('V1 version lockstep v148',
  sw.includes("CACHE_VERSION = 'haftawari-shell-v148'") &&
  buildInfo.includes("WEB_BUILD_VERSION = 'haftawari-shell-v148'"));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
