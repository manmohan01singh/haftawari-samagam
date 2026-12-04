#!/usr/bin/env node
/**
 * verify-v117-flows.mjs — SW v117's mechanisms, exercised against
 * the REAL modules (the verify-v112…v116 harness pattern:
 * transpiled with the project's TypeScript; react-native /
 * AsyncStorage / Supabase-backed lib/videos stubbed; the YouTube
 * API is a stubbed fetch — ZERO live calls).
 *
 * SUPPORTING EVIDENCE ONLY: per the v117 method change, the gate
 * for Items 1–4 is the real-browser run against the real app;
 * this harness pins the module-level contracts the fixes rely on.
 *
 * 1. Item 1 — record-on-open (features/playback/historyWrite.ts):
 *    the exact call PlaybackHost's new open effect makes —
 *    recordHistoryForItem with NO gate tick and NO position —
 *    creates the record immediately on a cold GUEST store for a
 *    plain item, a hosted item and a completed-session item;
 *    a re-open restamps in place (one entry). Plus source checks
 *    that the effect and the rescue player's history feed are
 *    wired in PlaybackHost.tsx / WatchScreen.tsx.
 * 2. Item 2 — live stale-while-revalidate (features/channels/
 *    channelCache.ts + lib/youtube.ts): a 5-minute-old disk copy
 *    saying "not live" is SERVED instantly, kicks a background
 *    re-discovery (search.list 429 — the uploads leg answers),
 *    notifies subscribers when the live set changes, and the
 *    next read serves the live items; a 30-second-old copy kicks
 *    nothing. The two-page uploads leg finds a stream that sits
 *    on uploads page 2 only.
 * 3. Item 3 — display pin floor (lib/youtube.ts pinnedViewCount
 *    + components/video/cardData.ts): after a module reload
 *    (empty funnel, pins restored from storage), a card whose
 *    own snapshot carries the LOWER figure paints the pinned
 *    higher figure — apiCardData and supabaseCardData both; an
 *    unpinned video paints its own figure unchanged.
 *
 * Run: node scripts/verify-v117-flows.mjs (exit 1 on any FAIL)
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
process.env.EXPO_PUBLIC_YOUTUBE_API_KEYS = 'harness-key';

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
const accountCalls = [];
const libVideosStub = {
  ensureWatchHistory: async (userId, videoRowId, channelTitle, positionSeconds) => {
    accountCalls.push(['ensure', userId, videoRowId, positionSeconds]);
  },
  recordWatchHistory: async (userId, videoRowId) => {
    accountCalls.push(['record', userId, videoRowId]);
  },
  updateWatchHistoryPosition: async (userId, videoRowId, positionSeconds) => {
    accountCalls.push(['update', userId, videoRowId, positionSeconds]);
  },
};
const presenterStub = {
  ADMIN_PRESENTER_CHANNEL_ID: 'admin',
  ADMIN_PRESENTER_TITLE: 'Uploaded by Admin',
  isAdminPresenter: (id) => id === 'admin',
};

let ytModule = null;
let ytKeysModule = null;
let localHistoryModule = null;
let historyJournalModule = null;
let formatModule = null;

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
const origLoad = Module._load;
let quotaPruneModule = null;
let hqLogicModule = null;
Module._load = function (request, ...rest) {
  if (/(^|\/)catalogueDb$/.test(request)) return catalogueDbStub;
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (quotaPruneModule && /(^|\/)quotaPrune$/.test(request)) return quotaPruneModule;
  if (hqLogicModule && /(^|\/)lib\/thumbnailHqLogic$/.test(request)) return hqLogicModule;
  if (request === 'zustand') return zustandModule;
  if (request === 'react') return reactModule;
  if (formatModule && /(^|\/)lib\/format$/.test(request)) return formatModule;
  if (ytModule && /(^|\/)lib\/youtube$/.test(request)) return ytModule;
  if (ytKeysModule && /(^|\/)lib\/youtubeKeys$/.test(request)) return ytKeysModule;
  if (localHistoryModule && /(^|\/)library\/localHistory$/.test(request)) return localHistoryModule;
  if (historyJournalModule && /historyJournal$/.test(request)) return historyJournalModule;
  if (/(^|\/)lib\/videos$/.test(request)) return libVideosStub;
  if (/(^|\/)channel\/presenter$/.test(request)) return presenterStub;
  return origLoad.call(this, request, ...rest);
};
globalThis.window = {
  localStorage: {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => void storageData.set(k, String(v)),
    removeItem: (k) => void storageData.delete(k),
  },
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v117-'));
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
formatModule = loadTs('src/lib/format.ts', 'format.js');
ytKeysModule = loadTs('src/lib/youtubeKeys.ts', 'youtubeKeys.js');
loadTs('src/lib/uuid.ts', 'uuid.js');
quotaPruneModule = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
ytModule = loadTs('src/lib/youtube.ts', 'youtube.js');
historyJournalModule = loadTs('src/features/library/historyJournal.ts', 'historyJournal.js');
localHistoryModule = loadTs('src/features/library/localHistory.ts', 'localHistory.js');
const historyWrite = loadTs('src/features/playback/historyWrite.ts', 'historyWrite.js');
// SW v146: cardData imports the pure HQ logic module.
hqLogicModule = loadTs('src/lib/thumbnailHqLogic.ts', 'thumbnailHqLogic.js');
const cardData = loadTs('src/components/video/cardData.ts', 'cardData.js');
const channelCache = loadTs('src/features/channels/channelCache.ts', 'channelCache.js');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ═══ 1. Item 1 — record-on-open creates immediately ═══════════════
{
  await localHistoryModule.clearLocalHistory();
  const plainItem = {
    key: 'VHoEai6ZsaI',
    kind: 'youtube',
    youtubeVideoId: 'VHoEai6ZsaI',
    videoRowId: 'row-rehras',
    title: 'Shri Rehras Saheb Ji Path',
    channelLine: 'Amritvela Trust',
    thumbnailUrl: 'https://example.com/rehras.jpg',
  };
  // The open effect's exact call: no gate, no position, guest.
  await historyWrite.recordHistoryForItem(plainItem, null);
  let entries = await localHistoryModule.fetchLocalHistory();
  check('1 plain open records immediately (guest)', entries.map((e) => e.youtubeVideoId), ['VHoEai6ZsaI']);
  check('1 plain open entry carries the title snapshot', entries[0]?.title, 'Shri Rehras Saheb Ji Path');

  const hostedItem = {
    key: 'row:row-tera',
    kind: 'hosted',
    youtubeVideoId: null,
    videoRowId: 'row-tera',
    title: 'Tera Eko Naam Manjithda',
    channelLine: 'Amritvela Trust',
    thumbnailUrl: 'https://example.com/tera.jpg',
    sessionDurationSeconds: 309,
  };
  await historyWrite.recordHistoryForItem(hostedItem, null);
  entries = await localHistoryModule.fetchLocalHistory();
  check('1 hosted open records under its row key', entries.some((e) => e.youtubeVideoId === 'hosted:row-tera'), true);

  const sessionItem = {
    key: 'sess-1:row:row-diwan',
    kind: 'youtube',
    youtubeVideoId: '_pctYRh-4pU',
    videoRowId: 'row-diwan',
    title: 'Evening Diwan',
    channelLine: 'Amritvela Trust',
    thumbnailUrl: 'https://example.com/diwan.jpg',
    sessionId: 'sess-1',
    sessionLive: false,
    sessionDurationSeconds: 3600,
  };
  await historyWrite.recordHistoryForItem(sessionItem, null);
  entries = await localHistoryModule.fetchLocalHistory();
  check('1 completed-session open records its recording', entries.some((e) => e.youtubeVideoId === '_pctYRh-4pU'), true);

  // Re-open restamps in place — still exactly one entry per video.
  await historyWrite.recordHistoryForItem(plainItem, null);
  entries = await localHistoryModule.fetchLocalHistory();
  check('1 re-open keeps one entry per video', entries.filter((e) => e.youtubeVideoId === 'VHoEai6ZsaI').length, 1);
  check('1 total entries after three opens', entries.length, 3);

  // Source wiring (supporting): the host effect + the rescue feed.
  const hostSrc = fs.readFileSync(path.join(repoRoot, 'src/components/video/PlaybackHost.tsx'), 'utf8');
  check('1 PlaybackHost has the record-on-open effect', /openRecordedKeyRef/.test(hostSrc) && /mode !== 'full'/.test(hostSrc), true);
  const watchSrc = fs.readFileSync(path.join(repoRoot, 'src/screens/watch/WatchScreen.tsx'), 'utf8');
  check('1 rescue player feeds history from its own time reports', /onTimeUpdate/.test(watchSrc) && /writeHistoryProgressForItem/.test(watchSrc), true);
}

// ═══ 2. Item 2 — live SWR + two-page uploads leg ══════════════════
const LIVE_ID = 'liveStream01';
const VOD_ID = 'vodVideo0001';
function videoItem(id, { state = 'none', viewers = null, duration = 'PT1H0M0S', views = '1000' } = {}) {
  return {
    id,
    snippet: {
      title: `Video ${id}`,
      description: '',
      channelId: 'UCfixturechan',
      channelTitle: 'Fixture',
      publishedAt: '2026-11-30T00:00:00Z',
      thumbnails: { high: { url: `https://example.com/${id}.jpg` } },
    },
    contentDetails: { duration },
    statistics: { viewCount: views, likeCount: '10' },
    liveStreamingDetails: {
      ...(state !== 'none' ? { actualStartTime: '2026-11-30T00:00:00Z' } : {}),
      ...(viewers != null ? { concurrentViewers: String(viewers) } : {}),
    },
    // fetchVideosMetadata derives state from snippet.liveBroadcastContent
    // in some paths and liveStreamingDetails in others — carry both.
    ...(state !== 'none' ? {} : {}),
  };
}
// The API reports broadcast state on the snippet in videos.list.
function videoItemWithState(id, opts) {
  const item = videoItem(id, opts);
  item.snippet.liveBroadcastContent = opts.state ?? 'none';
  return item;
}
const okJson = (data) => ({
  ok: true,
  status: 200,
  json: async () => data,
  text: async () => JSON.stringify(data),
});
const quotaJson = {
  ok: false,
  status: 429,
  json: async () => ({}),
  text: async () => '{"error":{"errors":[{"reason":"quotaExceeded"}]}}',
};
let discoveryFetches = 0;
globalThis.fetch = async (url) => {
  if (url.includes('/search?')) return quotaJson;
  if (url.includes('/playlistItems?')) {
    discoveryFetches += 1;
    if (url.includes('pageToken=PAGE2')) {
      // The live stream sits on uploads page 2 ONLY.
      return okJson({ items: [{ snippet: { resourceId: { videoId: LIVE_ID } } }] });
    }
    return okJson({
      items: [{ snippet: { resourceId: { videoId: VOD_ID } } }],
      nextPageToken: 'PAGE2',
    });
  }
  if (url.includes('/videos?')) {
    const idParam = decodeURIComponent(url.split('id=')[1].split('&')[0]);
    const ids = idParam.split(',');
    return okJson({
      items: ids.map((id) =>
        id === LIVE_ID
          ? videoItemWithState(id, { state: 'live', viewers: 648, duration: 'PT0S' })
          : videoItemWithState(id, {}),
      ),
    });
  }
  throw new Error(`unexpected fetch ${url}`);
};
{
  const CHAN = 'UCfixturechan';
  const key = `@haftawari/channels:v1:live:v2:${CHAN}`;
  // A 5-minute-old disk copy claiming "not live" (written before
  // the stream started) — inside the 10-min TTL, past the 60 s
  // revalidate window.
  storageData.set(key, JSON.stringify({ fetchedAt: Date.now() - 5 * 60_000, value: [] }));
  let notified = null;
  const unsub = channelCache.subscribeToLiveUpdates(CHAN, (items) => {
    notified = items;
  });
  const served = await channelCache.getLiveCached(CHAN);
  check('2 stale copy is served instantly', served, []);
  for (let i = 0; i < 40 && notified == null; i += 1) await sleep(50);
  check('2 background revalidation notifies on live-set change', Array.isArray(notified), true);
  check('2 notified items carry the page-2 live stream', notified?.map((m) => m.youtubeVideoId), [LIVE_ID]);
  check('2 notified live stream carries its number', notified?.[0]?.concurrentViewers, 648);
  const reread = await channelCache.getLiveCached(CHAN);
  check('2 next read serves the live items', reread.map((m) => m.youtubeVideoId), [LIVE_ID]);
  check('2 funnel holds the live copy', ytModule.freshCachedMetadata(LIVE_ID)?.concurrentViewers, 648);
  unsub();

  // Control: a 30-second-old copy kicks NO revalidation.
  const CHAN2 = 'UCfreshchan00';
  const key2 = `@haftawari/channels:v1:live:v2:${CHAN2}`;
  storageData.set(key2, JSON.stringify({ fetchedAt: Date.now() - 30_000, value: [] }));
  const before = discoveryFetches;
  await channelCache.getLiveCached(CHAN2);
  await sleep(300);
  check('2 fresh copy kicks no revalidation', discoveryFetches, before);
}

// ═══ 3. Item 3 — display pin floor ════════════════════════════════
function meta(id, viewCount) {
  return {
    youtubeVideoId: id,
    title: `Video ${id}`,
    description: '',
    channelId: 'UCfixturechan',
    channelTitle: 'Fixture',
    publishedAt: '2026-11-01T00:00:00Z',
    durationIso8601: 'PT1H',
    durationSeconds: 3600,
    thumbnailUrl: null,
    liveBroadcastContent: 'none',
    viewCount,
    likeCount: null,
    concurrentViewers: null,
  };
}
{
  ytModule.noteVideosMetadataAt([meta('sgpcVideo01', 618000)], Date.now());
  check('3 pin learned from the seed', ytModule.pinnedViewCount('sgpcVideo01'), 618000);
  // Reload: fresh module, empty funnel, pins restored from storage.
  const ytReloaded = loadTs('src/lib/youtube.ts', 'youtube-reloaded.js');
  ytModule = ytReloaded;
  await sleep(20); // pin load lands
  check('3 pin survives the reload', ytReloaded.pinnedViewCount('sgpcVideo01'), 618000);
  check('3 funnel is empty after reload (floor is the only source)', ytReloaded.peekCachedMetadata('sgpcVideo01'), null);
  const cardDataReloaded = loadTs('src/components/video/cardData.ts', 'cardData-reloaded.js');
  const apiData = cardDataReloaded.apiCardData(meta('sgpcVideo01', 613000), null);
  check('3 apiCardData paints the pinned figure, not the lower snapshot', apiData.metaLine.includes('6.18 lakh'), true);
  const sbData = cardDataReloaded.supabaseCardData(
    {
      id: 'row-sgpc',
      youtube_video_id: 'sgpcVideo01',
      title: 'SGPC video',
      thumbnail_url: null,
      duration_seconds: 3600,
      channel_id: 'UCfixturechan',
      published_at: '2026-11-01T00:00:00Z',
      created_at: '2026-11-01T00:00:00Z',
    },
    null,
    null,
    613000,
  );
  check('3 supabaseCardData paints the pinned figure', sbData.metaLine.includes('6.18 lakh views'), true);
  const control = cardDataReloaded.apiCardData(meta('unpinnedVid0', 402), null);
  check('3 unpinned video paints its own figure', control.metaLine.includes('402 views'), true);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
