#!/usr/bin/env node
/**
 * verify-v113-flows.mjs — SW v113's new mechanisms, exercised
 * against the REAL modules (transpiled with the project's
 * TypeScript; react-native / AsyncStorage stubbed, the
 * verify-v112-flows harness pattern):
 *
 * 1. #53c — features/playback/openVideo.ts: a device-local
 *    history target carrying the `hosted:<rowId>` storage
 *    sentinel in its youtubeVideoId field must NEVER navigate
 *    with that sentinel as a YouTube id — the rowId alone
 *    carries the hosted video's identity. With the hosted item
 *    itself docked, the tap still expands the one player.
 * 2. #53c — features/library/localHistory.ts: a hosted entry
 *    records, dedupes and reads back under its sentinel key,
 *    coexists with YouTube entries, and takes a position +
 *    duration from updateLocalWatchProgress (the hosted
 *    position writer's update path).
 * 3. #31 regression — features/sessions/sessionProgress.ts:
 *    write → read → resume gate, unchanged by v113.
 *
 * Run: node scripts/verify-v113-flows.mjs (exit 1 on any FAIL)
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
const reactModule = require('react');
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
let ytModule = null;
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
  if (request === 'react') return reactModule;
  if (request === './supabase') return supabaseStub;
  if (ytModule && /(^|\/)lib\/youtube$/.test(request)) return ytModule;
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

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v113-'));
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
quotaPruneModule = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
ytModule = loadTs('src/lib/youtube.ts', 'youtube.js');
videosModule = loadTs('src/lib/videos.ts', 'videos.js');
const store = loadTs('src/features/playback/playbackStore.ts', 'playbackStore.js');
const openVideo = loadTs('src/features/playback/openVideo.ts', 'openVideo.js');
const progress = loadTs('src/features/sessions/sessionProgress.ts', 'sessionProgress.js');
loadTs('src/features/library/historyJournal.ts', 'historyJournal.js');
const localHistory = loadTs('src/features/library/localHistory.ts', 'localHistory.js');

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

// ── 1. #53c: the hosted sentinel never reaches Watch as an id ─────
const { usePlaybackStore } = store;
const HOSTED_ROW = 'c3928a57-212d-4e5e-bb8c-4653469fd9ab';
const SENTINEL = `hosted:${HOSTED_ROW}`;
const navCalls = [];
const nav = (route, params) => navCalls.push([route, params]);

openVideo.openVideoWithDockAwareness(nav, { videoRowId: HOSTED_ROW, youtubeVideoId: SENTINEL });
check('#53c: hosted history tap navigates to Watch', navCalls[0]?.[0], 'Watch');
check('#53c: navigation carries the row id', navCalls[0]?.[1]?.videoRowId, HOSTED_ROW);
check('#53c: NO sentinel passed as youtubeVideoId', navCalls[0]?.[1]?.youtubeVideoId, undefined);

// With the hosted item itself docked, the same tap expands it.
usePlaybackStore.getState().open({
  key: `row:${HOSTED_ROW}`,
  kind: 'hosted',
  youtubeVideoId: null,
  videoRowId: HOSTED_ROW,
  title: 'Karta Ghar Aya',
  channelLine: 'Uploaded by Admin',
  thumbnailUrl: null,
});
usePlaybackStore.getState().minimize();
navCalls.length = 0;
openVideo.openVideoWithDockAwareness(nav, { videoRowId: HOSTED_ROW, youtubeVideoId: SENTINEL });
check('#53c: docked hosted tap expands (mode full)', usePlaybackStore.getState().mode, 'full');
check('#53c: docked hosted tap navigates to Watch', navCalls[0]?.[0], 'Watch');
check(
  '#53c: docked params keep the row key form',
  navCalls[0]?.[1]?.videoRowId,
  HOSTED_ROW,
);
usePlaybackStore.getState().close();

// ── 2. #53c: local history records hosted entries ─────────────────
await localHistory.recordLocalWatch({
  youtubeVideoId: SENTINEL,
  videoRowId: HOSTED_ROW,
  channelTitle: 'Uploaded by Admin',
  title: 'Karta Ghar Aya',
  thumbnailUrl: null,
  durationSeconds: null,
});
await localHistory.recordLocalWatch({
  youtubeVideoId: 'sWn0FomiyeI',
  videoRowId: 'd82f7f0a-af58-455b-9965-e8a2953840b7',
  channelTitle: 'Bhai Gursharan Singh Ji',
  title: 'Live Evening Diwan',
  thumbnailUrl: null,
  durationSeconds: null,
});
let entries = await localHistory.fetchLocalHistory();
check('#53c: hosted + youtube entries coexist', entries.length, 2);
const hostedEntry = entries.find((e) => e.youtubeVideoId === SENTINEL);
check('#53c: hosted entry keeps its row id', hostedEntry?.videoRowId, HOSTED_ROW);
await localHistory.updateLocalWatchProgress(SENTINEL, 187, 309);
entries = await localHistory.fetchLocalHistory();
const after = entries.find((e) => e.youtubeVideoId === SENTINEL);
check('#53c: hosted position landed', after?.lastPositionSeconds, 187);
check('#53c: hosted duration landed', after?.durationSeconds, 309);
// Re-watch restamps instead of duplicating.
await localHistory.recordLocalWatch({
  youtubeVideoId: SENTINEL,
  videoRowId: HOSTED_ROW,
  channelTitle: 'Uploaded by Admin',
  title: 'Karta Ghar Aya',
  thumbnailUrl: null,
  durationSeconds: null,
});
entries = await localHistory.fetchLocalHistory();
check('#53c: re-watch keeps ONE hosted entry', entries.filter((e) => e.youtubeVideoId === SENTINEL).length, 1);
check('#53c: re-watched hosted entry is first', entries[0]?.youtubeVideoId, SENTINEL);

// ── 3. #31 regression: session progress chain ─────────────────────
await progress.writeSessionProgress('sess-1', 199);
const read = await progress.readSessionProgress('sess-1');
check('#31: stored position reads back', read?.seconds, 199);
check('#31: gate accepts 199 of 7470', progress.isResumableSessionPosition(read?.seconds, 7470), true);
check('#31: gate rejects a near-end position', progress.isResumableSessionPosition(7465, 7470), false);
await progress.writeSessionProgress('sess-1', 0);
const afterZero = await progress.readSessionProgress('sess-1');
check('#31: a zero write never clobbers the record', afterZero?.seconds, 199);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
