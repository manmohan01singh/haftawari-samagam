#!/usr/bin/env node
/**
 * verify-v116-flows.mjs — SW v116's mechanisms, exercised against
 * the REAL modules (the verify-v112…v115 harness pattern:
 * transpiled with the project's TypeScript; react-native /
 * AsyncStorage / Supabase-backed lib/videos stubbed; the YouTube
 * API is a stubbed fetch — ZERO live calls):
 *
 * 1. Item 1 — history CREATE (features/playback/historyGate.ts +
 *    historyWrite.ts + library/localHistory.ts): the host's call
 *    sequence driven against a COLD store as a GUEST —
 *    (a) the event-driven gate feed (advancing player time
 *        reports through historyGateTick → recordHistoryForItem)
 *        creates the record for a hosted item and a plain item;
 *    (b) the position writer's ensure (writeHistoryProgressForItem)
 *        creates a first-time record WITH position when the gate
 *        never fired — the v115 live failure shape;
 *    (c) below-threshold and live-session writes create nothing;
 *    (d) writer + gate together keep ONE entry, position latest.
 * 2. Item 2 — live discovery (lib/youtube.ts
 *    fetchChannelLiveAndUpcoming): with search.list answering
 *    429 quota (the measured 2026-11-30 ~23:00 IST condition on
 *    all four pool projects), the uploads leg alone returns the
 *    channel's live stream WITH its watching number; the funnel
 *    holds it after; and cardData renders a stale-'none' item as
 *    LIVE with that number (the Subs/Home card failure).
 * 3. Item 3 — count pins (lib/youtube.ts noteVideosMetadataAt):
 *    an older-fetched HIGHER snapshot dropped by the displacement
 *    rule still raises the durable pin and the held funnel copy,
 *    in both seed orders; the pin survives a module reload.
 * 4. Item 4 — search uploads leg (features/search/
 *    youtubeSearch.ts searchUploadsFallbackFor): a live stream
 *    whose long title ranks it below the fuzzy top-25 (30
 *    short-titled VODs outscore it — the real SGPC shape) is
 *    enriched via the recent-uploads candidates and returned as
 *    a live result; a genuine Short still filters out.
 *
 * Run: node scripts/verify-v116-flows.mjs (exit 1 on any FAIL)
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
const channelCacheStub = {
  getUploadsPageCached: async () => ({ videos: [], nextPageToken: null }),
};
// lib/videos (Supabase account history): call-recording fakes —
// the guest flows under test never call it; the signed-in shape
// is asserted through the recorded calls in 1(d).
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
// features/channel/presenter: only the sentinel helpers cardData
// consumes (presenter logic itself is not under test here).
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
  if (/(^|\/)channels\/channelCache$/.test(request)) return channelCacheStub;
  return origLoad.call(this, request, ...rest);
};
globalThis.window = {
  localStorage: {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => void storageData.set(k, String(v)),
    removeItem: (k) => void storageData.delete(k),
  },
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v116-'));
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
const historyGate = loadTs('src/features/playback/historyGate.ts', 'historyGate.js');
const historyWrite = loadTs('src/features/playback/historyWrite.ts', 'historyWrite.js');
// SW v146: cardData imports the pure HQ logic module.
hqLogicModule = loadTs('src/lib/thumbnailHqLogic.ts', 'thumbnailHqLogic.js');
const cardData = loadTs('src/components/video/cardData.ts', 'cardData.js');
loadTs('src/features/search/normalize.ts', 'normalize.js');
loadTs('src/features/search/fuzzy.ts', 'fuzzy.js');
loadTs('src/features/search/youtubeError.ts', 'youtubeError.js');
loadTs('src/features/search/config.ts', 'config.js');
const youtubeSearch = loadTs('src/features/search/youtubeSearch.ts', 'youtubeSearch.js');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}

// ═══ 1. Item 1 — history CREATE ═══════════════════════════════════
// The gate-feed driver mirrors PlaybackHost.noteHistoryTime
// line-for-line: consecutive player time reports, `advanced`
// when the position moved > 0.25 s, the shared gate tick, and
// recordHistoryForItem on the tick's record signal.
function makeGateFeed(userId) {
  const gate = historyGate.createHistoryGateState();
  let observed = null;
  return {
    async feed(item, seconds, nowMs) {
      const advanced = observed != null && observed.key === item.key && seconds > observed.seconds + 0.25;
      observed = { key: item.key, seconds };
      const { record } = historyGate.historyGateTick(
        gate,
        { key: item.key, active: advanced },
        nowMs,
      );
      if (record) await historyWrite.recordHistoryForItem(item, userId);
    },
  };
}

const hostedItem = {
  key: 'row:row-terra',
  kind: 'hosted',
  youtubeVideoId: null,
  videoRowId: 'row-terra',
  title: 'Tera Eko Naam Manjithda',
  channelLine: 'Amritvela Trust',
  thumbnailUrl: 'https://example.com/terra.jpg',
  sessionDurationSeconds: 309,
};
const plainItem = {
  key: 'babaVideo01',
  kind: 'youtube',
  youtubeVideoId: 'babaVideo01',
  videoRowId: 'row-baba',
  title: 'Baba Budha Ji Katha',
  channelLine: 'Sakhiyan',
  thumbnailUrl: 'https://example.com/baba.jpg',
};

// 1(a) hosted, guest, event feed only (the timer-starved shape:
// no interval ever runs — only player reports drive the gate).
{
  await localHistoryModule.clearLocalHistory();
  const feed = makeGateFeed(null);
  let now = 1_000_000;
  for (let s = 1; s <= 8; s += 1) {
    now += 1000;
    await feed.feed(hostedItem, s, now);
  }
  const entries = await localHistoryModule.fetchLocalHistory();
  check('1a hosted: gate feed creates the record', entries.length, 1);
  check('1a hosted: keyed by the hosted sentinel', entries[0]?.youtubeVideoId, 'hosted:row-terra');
  check('1a hosted: row id rides the entry', entries[0]?.videoRowId, 'row-terra');
  // Continue Watching qualification (LibraryScreen's rule):
  // >10 s in and >15 s from the end, position + duration known.
  await historyWrite.writeHistoryProgressForItem(hostedItem, 57, null, 309);
  const after = await localHistoryModule.fetchLocalHistory();
  check('1a hosted: still ONE entry after the writer ticks', after.length, 1);
  check('1a hosted: writer position landed', after[0]?.lastPositionSeconds, 57);
  check('1a hosted: duration landed', after[0]?.durationSeconds, 309);
  const qualifies =
    (after[0]?.lastPositionSeconds ?? 0) > 10 &&
    (after[0]?.lastPositionSeconds ?? 0) < (after[0]?.durationSeconds ?? 0) - 15;
  check('1a hosted: qualifies for Continue Watching', qualifies, true);
}

// 1(b) plain, guest, WRITER ONLY on a cold store (gate starved):
// the writer's own ticks must create the record.
{
  await localHistoryModule.clearLocalHistory();
  await historyWrite.writeHistoryProgressForItem(plainItem, 39, null, 3600);
  const entries = await localHistoryModule.fetchLocalHistory();
  check('1b plain: writer ensure creates on a cold store', entries.length, 1);
  check('1b plain: keyed by the YouTube id', entries[0]?.youtubeVideoId, 'babaVideo01');
  check('1b plain: position written at create', entries[0]?.lastPositionSeconds, 39);
  await historyWrite.writeHistoryProgressForItem(plainItem, 133, null, 3600);
  const after = await localHistoryModule.fetchLocalHistory();
  check('1b plain: later ticks update the same entry', [after.length, after[0]?.lastPositionSeconds], [1, 133]);
}

// 1(c) guards: below-threshold and live-session writes create nothing.
{
  await localHistoryModule.clearLocalHistory();
  await historyWrite.writeHistoryProgressForItem(plainItem, 3, null, 3600);
  check('1c below threshold creates nothing', (await localHistoryModule.fetchLocalHistory()).length, 0);
  const liveSessionItem = { ...plainItem, key: 'sess-live', sessionId: 'sess-1', sessionLive: true };
  await historyWrite.writeHistoryProgressForItem(liveSessionItem, 600, null, 3600);
  check('1c live session creates nothing', (await localHistoryModule.fetchLocalHistory()).length, 0);
}

// 1(d) signed-in: the account store is ensured alongside.
{
  accountCalls.length = 0;
  await historyWrite.writeHistoryProgressForItem(plainItem, 42, 'user-1', 3600);
  check(
    '1d account ensure fires for a signed-in watch',
    accountCalls.filter((c) => c[0] === 'ensure'),
    [['ensure', 'user-1', 'row-baba', 42]],
  );
}

// ═══ 2. Item 2 — live discovery without search.list ═══════════════
const LIVE_ID = 'sgpcAudio01'; // 11-char-shaped fixture id
const VOD_ID = 'sgpcVod0001';
function videoItem(id, { state = 'none', viewers = null, views = '1000', duration = 'PT1H0M0S' } = {}) {
  return {
    id,
    snippet: {
      title: `Video ${id}`,
      description: '',
      channelId: 'UCfixturechan',
      channelTitle: 'Fixture Channel',
      publishedAt: '2026-11-30T10:00:00Z',
      liveBroadcastContent: state,
      thumbnails: { high: { url: `https://example.com/${id}.jpg` } },
    },
    contentDetails: { duration },
    statistics: { viewCount: views, likeCount: '10' },
    ...(viewers != null ? { liveStreamingDetails: { concurrentViewers: String(viewers) } } : {}),
  };
}
const okJson = (data) => ({
  ok: true,
  status: 200,
  json: async () => data,
  text: async () => JSON.stringify(data),
});
// search.list: 429 quota body (apiGet fails over the single
// harness key and throws) — the measured live condition.
const quotaFetch = async (url) => {
  if (url.includes('/search?')) {
    return {
      ok: false,
      status: 429,
      json: async () => ({}),
      text: async () => '{"error":{"errors":[{"reason":"quotaExceeded"}]}}',
    };
  }
  if (url.includes('/playlistItems?')) {
    return okJson({
      items: [LIVE_ID, VOD_ID].map((videoId) => ({ snippet: { resourceId: { videoId } } })),
    });
  }
  if (url.includes('/videos?')) {
    return okJson({ items: [videoItem(LIVE_ID, { state: 'live', viewers: 579, duration: 'PT0S' }), videoItem(VOD_ID)] });
  }
  throw new Error(`unexpected fetch ${url}`);
};
{
  const found = await ytModule.fetchChannelLiveAndUpcoming('UCfixturechan', quotaFetch);
  const live = found.find((m) => m.youtubeVideoId === LIVE_ID);
  check('2 uploads leg returns the live stream despite search 429', live?.liveBroadcastContent, 'live');
  check('2 uploads leg carries the watching number', live?.concurrentViewers, 579);
  check('2 funnel holds the live copy after discovery', ytModule.freshCachedMetadata(LIVE_ID)?.concurrentViewers, 579);
  // Card level: a stale uploads item (state 'none', VOD stats)
  // for the same id must render as LIVE with the funnel's number.
  const staleItem = {
    youtubeVideoId: LIVE_ID,
    title: 'Official SGPC LIVE (Audio)',
    description: '',
    channelId: 'UCfixturechan',
    channelTitle: 'SGPC',
    publishedAt: '2026-11-28T10:00:00Z',
    durationIso8601: 'PT0S',
    durationSeconds: 0,
    thumbnailUrl: 'https://example.com/x.jpg',
    liveBroadcastContent: 'none',
    viewCount: 7405,
    likeCount: null,
    concurrentViewers: null,
  };
  const data = cardData.apiCardData(staleItem, null);
  check('2 stale item renders LIVE via the funnel', data.broadcastState, 'live');
  check('2 stale item shows the watching number', data.metaLine, '579 watching');
}

// ═══ 3. Item 3 — pin learns from displacement-skipped seeds ═══════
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
  const T_OLD = 1_700_000_000_000;
  const T_NEW = T_OLD + 60_000;
  // Order A: newer-fetch lower figure first, older-fetch HIGHER
  // figure second (dropped by the age rule pre-fix).
  ytModule.noteVideosMetadataAt([meta('nandedVideo', 78900)], T_NEW);
  ytModule.noteVideosMetadataAt([meta('nandedVideo', 79231)], T_OLD);
  check('3 pin learns the skipped higher figure (order A)', ytModule.peekCachedMetadata('nandedVideo')?.meta.viewCount, 79231);
  // Order B: higher first, lower-newer second (floored at seed).
  ytModule.noteVideosMetadataAt([meta('dsgmcVideo0', 16100)], T_OLD);
  ytModule.noteVideosMetadataAt([meta('dsgmcVideo0', 15600)], T_NEW);
  check('3 lower newer seed floored by the pin (order B)', ytModule.peekCachedMetadata('dsgmcVideo0')?.meta.viewCount, 16100);
  // Durable: the persisted pin map holds both maxima.
  const rawPins = storageData.get('hs.viewCountPins.v1');
  const pins = rawPins ? JSON.parse(rawPins) : {};
  check('3 pins persisted', [pins.nandedVideo, pins.dsgmcVideo0], [79231, 16100]);
  // Reload: a fresh module instance over the same storage floors
  // a lower first seed at the persisted pin.
  const ytReloaded = loadTs('src/lib/youtube.ts', 'youtube-reloaded.js');
  ytModule = ytReloaded;
  await new Promise((r) => setTimeout(r, 10)); // pin load lands
  ytReloaded.noteVideosMetadataAt([meta('nandedVideo', 78000)], T_NEW + 120_000);
  check('3 pin survives a reload', ytReloaded.peekCachedMetadata('nandedVideo')?.meta.viewCount, 79231);
}

// ═══ 4. Item 4 — search uploads leg admits the live stream ════════
{
  const LIVE = 'sgpcLive001';
  const uploadsItems = [];
  // The live stream is the NEWEST upload (position 1) with a long
  // title; 30 short-titled VODs outscore it for "SGPC LIVE".
  uploadsItems.push({
    snippet: {
      resourceId: { videoId: LIVE },
      title: 'Official SGPC LIVE (Audio) | Sri Darbar Sahib Amritsar | 24x7 Gurbani Kirtan Stream',
      description: '',
      publishedAt: '2026-11-30T00:00:00Z',
      thumbnails: { high: { url: 'https://example.com/live.jpg' } },
    },
  });
  for (let i = 0; i < 30; i += 1) {
    uploadsItems.push({
      snippet: {
        resourceId: { videoId: `vod${String(i).padStart(7, '0')}` },
        title: 'SGPC LIVE',
        description: '',
        publishedAt: '2026-11-29T00:00:00Z',
        thumbnails: { high: { url: 'https://example.com/v.jpg' } },
      },
    });
  }
  uploadsItems.push({
    snippet: {
      resourceId: { videoId: 'short000001' },
      title: 'SGPC LIVE short clip #shorts',
      description: '',
      publishedAt: '2026-11-29T00:00:00Z',
      thumbnails: { high: { url: 'https://example.com/s.jpg' } },
    },
  });
  globalThis.fetch = async (url) => {
    if (url.includes('/playlistItems?')) return okJson({ items: uploadsItems });
    if (url.includes('/videos?')) {
      const idParam = decodeURIComponent(url.split('id=')[1].split('&')[0]);
      const ids = idParam.split(',');
      return okJson({
        items: ids.map((id) =>
          id === LIVE
            ? videoItem(id, { state: 'live', viewers: 432, duration: 'PT0S' })
            : id === 'short000001'
              ? videoItem(id, { duration: 'PT45S' })
              : videoItem(id, { duration: 'PT1H0M0S' }),
        ),
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const results = await youtubeSearch.searchUploadsFallbackFor('UCYn6UEtQ771a_OWSiNBoG8w', 'SGPC LIVE');
  const liveResult = results.find((r) => r.youtubeVideoId === LIVE);
  check('4 live stream survives the fuzzy cut', liveResult?.liveBroadcastContent, 'live');
  check('4 live result carries no duration (never a Short)', liveResult?.durationSeconds, null);
  check('4 genuine Short still filtered', results.some((r) => r.youtubeVideoId === 'short000001'), false);
  check('4 ranked VODs still returned', results.filter((r) => r.liveBroadcastContent === 'none').length >= 20, true);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
