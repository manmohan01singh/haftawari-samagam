#!/usr/bin/env node
/**
 * verify-v112-flows.mjs — SW v112's three live-failed mechanisms,
 * exercised against the REAL modules (transpiled with the
 * project's TypeScript; react-native / AsyncStorage stubbed, the
 * verify-presence-ownership harness pattern):
 *
 * 1. Experiment B — features/playback/openVideo.ts driving the
 *    real playbackStore: a tap on the currently-DOCKED video (the
 *    Library shelf/rail flow that v111's HistoryScreen-only fix
 *    never reached) must EXPAND the mini — navigate with the
 *    param form that produced the docked item's key, expandKey
 *    set — while a different video keeps the plain fresh open,
 *    and a docked session returns to SessionWatch.
 * 2. Catalogue #31 — features/sessions/sessionProgress.ts: the
 *    write → close → fresh-read chain and the resume gate.
 * 3. Catalogue #12/#41 — the lib/youtube metadata funnel:
 *    peek returns the newest copy at any age, fresh enforces the
 *    TTLs, an older seed never displaces a fresher copy, and
 *    subscribers hear exactly the ids that changed.
 *
 * Run: node scripts/verify-v112-flows.mjs (exit 1 on any FAIL)
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

// ── Stubs ────────────────────────────────────────────────────────────
const storageData = new Map();
const asyncStorageStub = {
  getItem: async (k) => (storageData.has(k) ? storageData.get(k) : null),
  setItem: async (k, v) => void storageData.set(k, v),
  removeItem: async (k) => void storageData.delete(k),
};
const rnStub = { Platform: { OS: 'web' } };
const zustandModule = require('zustand');
// SW v114: openVideo now imports lib/videos (the catalogue-row
// bridge); the harness loads it against a stubbed Supabase whose
// row lookups find nothing (the bridge falls through to the plain
// navigation these scenarios assert).
function makeChain() {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: null, error: null }),
  };
  return chain;
}
const fakeSupabaseClient = { from: () => makeChain() };
const supabaseStub = {
  supabase: fakeSupabaseClient,
  requireSupabase: () => fakeSupabaseClient,
  isSupabaseConfigured: () => true,
};
let videosModule = null;

// SW v127: lib/youtube.ts (and channelCache / youtubeSearch) now
// import lib/catalogueDb for the DB-first catalogue leg. This
// harness predates it: stub the module with its "mirror cannot
// answer" shape (every helper returns null), which is exactly
// the behaviour these flows were verified against.
const catalogueDbStub = {
  CATALOGUE_META_MAX_AGE_MS: 6 * 60 * 60 * 1000,
  CATALOGUE_LIVE_META_MAX_AGE_MS: 30 * 60 * 1000,
  CATALOGUE_LIVE_AUTHORITY_MS: 20 * 60 * 1000,
  CATALOGUE_UPLOADS_FRESH_MS: 6 * 60 * 60 * 1000,
  catalogueReady: async () => false,
  fetchCatalogueChannels: async () => null,
  fetchCatalogueMetasByIds: async () => null,
  fetchCatalogueUploadsPage: async () => null,
  fetchCatalogueLiveEntries: async () => null,
  queryCatalogueTitleMatches: async () => null,
  fetchCatalogueChannelRecents: async () => null,
  fetchCatalogueChannelTitles: async () => null,
  catalogueChannelTitle: async () => '',
  isCatalogueEntryUsable: () => false,
};
// SW v129: lib/videos + sessionService import the thumbnail
// store (lib/videoThumbnails). These flow tests do not exercise
// it; the passthrough stub keeps the loaded modules' shapes
// intact (attach = identity merge, fetch = empty map).
const videoThumbnailsStub = {
  VIDEO_LIST_COLUMNS:
    'id,youtube_video_id,source,title,category_id,duration_seconds,channel_id,channel_title,publish_state,is_featured,published_at,created_by,created_at,updated_at',
  fetchVideoThumbnails: async () => new Map(),
  attachVideoThumbnails: async (rows) =>
    rows.map((r) => ({ ...r, thumbnail_url: r.thumbnail_url ?? null })),
  primeVideoThumbnail: () => undefined,
  dropVideoThumbnail: () => undefined,
};
const origLoad = Module._load;
let quotaPruneModule = null;
Module._load = function (request, ...rest) {
  if (/(^|\/)catalogueDb$/.test(request)) return catalogueDbStub;
  if (/(^|\/)videoThumbnails$/.test(request)) return videoThumbnailsStub;
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (quotaPruneModule && /(^|\/)quotaPrune$/.test(request)) return quotaPruneModule;
  if (request === 'zustand') return zustandModule;
  if (request === './supabase') return supabaseStub;
  if (videosModule && /(^|\/)lib\/videos$/.test(request)) return videosModule;
  return origLoad.call(this, request, ...rest);
};
globalThis.window = {
  localStorage: {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => void storageData.set(k, String(v)),
    removeItem: (k) => void storageData.delete(k),
  },
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v112-'));
function loadTs(relPath, outName) {
  const source = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const p = path.join(outDir, outName);
  fs.writeFileSync(p, outputText);
  return require(p);
}
loadTs('src/features/playback/playerOwnership.ts', 'playerOwnership.js');
loadTs('src/lib/format.ts', 'format.js');
loadTs('src/lib/youtubeKeys.ts', 'youtubeKeys.js');
loadTs('src/lib/uuid.ts', 'uuid.js');
videosModule = loadTs('src/lib/videos.ts', 'videos.js');
const store = loadTs('src/features/playback/playbackStore.ts', 'playbackStore.js');
const openVideo = loadTs('src/features/playback/openVideo.ts', 'openVideo.js');
const progress = loadTs('src/features/sessions/sessionProgress.ts', 'sessionProgress.js');
quotaPruneModule = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
const yt = loadTs('src/lib/youtube.ts', 'youtube.js');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name} → ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`,
  );
}

// ── 1. Experiment B: the dock-aware open helper ─────────────────────
const { usePlaybackStore } = store;
const YT = 'dQw4w9WgXcQ';
const ROW = 'row-uuid-123';
const dockedItem = {
  key: YT, // opened from Home by youtubeVideoId — the key IS the id form
  kind: 'youtube',
  youtubeVideoId: YT,
  videoRowId: ROW,
  title: 'Zira video',
  channelLine: 'SGPC',
  thumbnailUrl: null,
};
usePlaybackStore.getState().open(dockedItem);
usePlaybackStore.getState().minimize();
check('setup: mini docked', usePlaybackStore.getState().mode, 'mini');

const navCalls = [];
const nav = (route, params) => navCalls.push([route, params]);
// The Library History shelf tap: it knows BOTH ids (row + youtube).
openVideo.openVideoWithDockAwareness(nav, { videoRowId: ROW, youtubeVideoId: YT });
check('Exp B: helper navigates to Watch', navCalls[0]?.[0], 'Watch');
check(
  'Exp B: params keep the docked key form (youtubeVideoId)',
  navCalls[0]?.[1]?.youtubeVideoId,
  YT,
);
check('Exp B: no row-id param (would freeze row:<id>)', navCalls[0]?.[1]?.videoRowId, undefined);
check('Exp B: expandKey set — a true expand', usePlaybackStore.getState().expandKey, YT);
// The Watch focus hand-off opens with the same key: same item.
usePlaybackStore.getState().open({ ...dockedItem, key: YT });
check('Exp B: hand-off open is the SAME item', usePlaybackStore.getState().expandKey, YT);

// A different video keeps the plain fresh-open navigation.
usePlaybackStore.getState().close();
navCalls.length = 0;
openVideo.openVideoWithDockAwareness(nav, { videoRowId: 'other-row', youtubeVideoId: 'otherYtId9' });
check('Exp B: other video navigates plainly by row id', navCalls[0]?.[1]?.videoRowId, 'other-row');
check('Exp B: other video sets no expandKey', usePlaybackStore.getState().expandKey, null);

// A docked SESSION item returns to its SessionWatch surface.
const sessionItem = {
  ...dockedItem,
  key: 'session-item-key',
  sessionId: 'sess-1',
  sessionLive: false,
};
usePlaybackStore.getState().open(sessionItem);
usePlaybackStore.getState().minimize();
navCalls.length = 0;
openVideo.openVideoWithDockAwareness(nav, { videoRowId: ROW, youtubeVideoId: YT });
check('Exp B: docked session returns to SessionWatch', navCalls[0]?.[0], 'SessionWatch');
check('Exp B: session route carries the session id', navCalls[0]?.[1]?.sessionId, 'sess-1');
usePlaybackStore.getState().close();

// ── 2. #31: session progress write → read → gate ────────────────────
const SID = 'session-diwan-3011';
await progress.writeSessionProgress(SID, 45);
const read = await progress.readSessionProgress(SID);
check('#31: written 45 s reads back', read?.seconds, 45);
check('#31: gate accepts 45 s of 7975 s', progress.isResumableSessionPosition(read?.seconds, 7975), true);
check('#31: gate rejects the first 10 s', progress.isResumableSessionPosition(5, 7975), false);
check('#31: gate rejects the last 10 s', progress.isResumableSessionPosition(7970, 7975), false);
check('#31: gate accepts with unknown duration', progress.isResumableSessionPosition(45, null), true);
await progress.writeSessionProgress(SID, 0);
check('#31: a 0 write never clobbers the record', (await progress.readSessionProgress(SID))?.seconds, 45);

// ── 3. #12/#41: the metadata funnel ─────────────────────────────────
const meta = (id, views, live = 'none', viewers = null) => ({
  youtubeVideoId: id,
  title: 't',
  channelId: 'c',
  channelTitle: 'ct',
  thumbnailUrl: null,
  publishedAt: '2026-01-01T00:00:00Z',
  durationSeconds: 100,
  viewCount: views,
  likeCount: null,
  liveBroadcastContent: live,
  concurrentViewers: viewers,
  description: '',
});
const now = Date.now();
yt.noteVideosMetadataAt([meta('vidA', 1000)], now - 10 * 60 * 1000);
check('#12: peek returns the newest copy at ANY age', yt.peekCachedMetadata('vidA')?.meta.viewCount, 1000);
check('#12: fresh reads null past the recorded TTL', yt.freshCachedMetadata('vidA'), null);
yt.noteVideosMetadataAt([meta('vidA', 2000)], now);
check('#12: a fresher seed replaces the copy', yt.peekCachedMetadata('vidA')?.meta.viewCount, 2000);
check('#12: fresh serves the in-TTL copy', yt.freshCachedMetadata('vidA')?.viewCount, 2000);
yt.noteVideosMetadataAt([meta('vidA', 500)], now - 60 * 1000);
check('#12: an older seed never displaces the fresher copy', yt.peekCachedMetadata('vidA')?.meta.viewCount, 2000);

const heard = [];
const unsubscribe = yt.subscribeToMetadataUpdates((ids) => heard.push(...ids));
yt.noteVideosMetadataAt([meta('vidB', 42)], Date.now());
check('#41: subscribers hear the updated id', heard.join(','), 'vidB');
yt.noteVideosMetadataAt([meta('vidB', 1)], Date.now() - 60 * 1000);
check('#41: a displaced (older) seed notifies nobody', heard.length, 1);
unsubscribe();
yt.noteVideosMetadataAt([meta('vidC', 7)], Date.now());
check('#41: unsubscribe stops the notifications', heard.length, 1);

// Live TTL discipline: a live copy older than 25 s must not paint.
yt.noteVideosMetadataAt([meta('vidL', null, 'live', 9000)], Date.now() - 30 * 1000);
check('#41: live copy past 25 s reads fresh=null (no stale count paints)', yt.freshCachedMetadata('vidL'), null);
check('#41: …but peek still holds it for the refresh trigger', yt.peekCachedMetadata('vidL')?.meta.concurrentViewers, 9000);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
