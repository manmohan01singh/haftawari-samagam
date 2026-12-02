#!/usr/bin/env node
/**
 * verify-v115-flows.mjs — SW v115's mechanisms, exercised against
 * the REAL modules (the verify-v112/v113/v114 harness pattern:
 * transpiled with the project's TypeScript; react-native /
 * AsyncStorage / Supabase stubbed; the YouTube API is a stubbed
 * fetch — ZERO live calls, and search.list is never touched for
 * real):
 *
 * 1. #7 durable view-count pins (lib/youtube.ts): a pin grown in
 *    one "app run" is persisted to AsyncStorage; a fresh module
 *    instance (a reload) floors a lower incoming figure at the
 *    pin from its first seed, and growth still lands.
 * 2. #41/45 live contradiction (lib/youtube.ts
 *    fetchChannelLiveAndUpcoming): search.list membership says
 *    LIVE, the funnel holds a pre-live 'none' copy — the result
 *    must be the bypass-refetched live meta with its watching
 *    number, and the funnel must hold the corrected copy after.
 * 3. History convergence (features/library/localHistory.ts):
 *    a re-record preserves the stored position/duration;
 *    ensureLocalWatch creates a missing record WITH its
 *    position and updates an existing one without restamping.
 * 4. Search live results (features/search/youtubeSearch.ts):
 *    a live broadcast whose videos.list duration is PT0S
 *    survives the uploads-scan leg AND the global leg as a live
 *    result (pre-v115 both dropped it as a "Short"); a genuine
 *    45 s 'none' video is still filtered as a Short.
 *
 * Run: node scripts/verify-v115-flows.mjs (exit 1 on any FAIL)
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

let ytModule = null;
let ytKeysModule = null;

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
const libVideosStubV115 = {
  fetchVideoByRowId: async () => null,
  recordWatchHistory: async () => undefined,
  ensureWatchHistory: async () => undefined,
  updateWatchHistoryPosition: async () => undefined,
};
Module._load = function (request, ...rest) {
  if (/(^|\/)catalogueDb$/.test(request)) return catalogueDbStub;
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (quotaPruneModule && /(^|\/)quotaPrune$/.test(request)) return quotaPruneModule;
  if (request === 'zustand') return zustandModule;
  if (request === 'react') return reactModule;
  if (ytModule && /(^|\/)lib\/youtube$/.test(request)) return ytModule;
  if (ytKeysModule && /(^|\/)lib\/youtubeKeys$/.test(request)) return ytKeysModule;
  if (/(^|\/)channels\/channelCache$/.test(request)) return channelCacheStub;
  if (/(^|\/)lib\/videos$/.test(request)) return libVideosStubV115;
  return origLoad.call(this, request, ...rest);
};
globalThis.window = {
  localStorage: {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => void storageData.set(k, String(v)),
    removeItem: (k) => void storageData.delete(k),
  },
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v115-'));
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
loadTs('src/lib/format.ts', 'format.js');
ytKeysModule = loadTs('src/lib/youtubeKeys.ts', 'youtubeKeys.js');
loadTs('src/lib/uuid.ts', 'uuid.js');
quotaPruneModule = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
ytModule = loadTs('src/lib/youtube.ts', 'youtube.js');
loadTs('src/features/library/historyJournal.ts', 'historyJournal.js');
const localHistory = loadTs('src/features/library/localHistory.ts', 'localHistory.js');
loadTs('src/features/search/normalize.ts', 'normalize.js');
loadTs('src/features/search/fuzzy.ts', 'fuzzy.js');
loadTs('src/features/search/youtubeError.ts', 'youtubeError.js');
loadTs('src/features/search/config.ts', 'config.js');
const youtubeSearch = loadTs('src/features/search/youtubeSearch.ts', 'youtubeSearch.js');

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
const settle = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

function meta(overrides) {
  return {
    youtubeVideoId: 'nandedVid01',
    title: 'Nanded Kirtan',
    description: '',
    channelId: 'chan',
    channelTitle: 'Chan',
    publishedAt: '2026-11-01T00:00:00Z',
    durationIso8601: 'PT10M',
    durationSeconds: 600,
    thumbnailUrl: null,
    liveBroadcastContent: 'none',
    viewCount: null,
    likeCount: null,
    concurrentViewers: null,
    ...overrides,
  };
}

// ── 1. #7: durable view-count pins across a reload ──────────────
{
  await settle(); // module-init pin load (empty storage)
  ytModule.noteVideosMetadata([meta({ viewCount: 77600 })]);
  check('pins: first serve lands in the funnel', ytModule.peekCachedMetadata('nandedVid01')?.meta.viewCount, 77600);
  const persisted = JSON.parse(storageData.get('hs.viewCountPins.v1') ?? '{}');
  check('pins: highest served figure is persisted', persisted['nandedVid01'], 77600);

  // Reload: a SECOND instance of the same module, loaded only
  // now (after the first run persisted its pin) = a fresh app
  // run: empty in-memory funnel, same persisted storage, its
  // pin load running at ITS module init.
  const ytReloaded = loadTs('src/lib/youtube.ts', 'youtubeReloaded.js');
  await settle();
  ytReloaded.noteVideosMetadataAt([meta({ viewCount: 77100 })], Date.now());
  check(
    'pins: a reload cannot serve a lower figure than a previous load',
    ytReloaded.peekCachedMetadata('nandedVid01')?.meta.viewCount,
    77600,
  );
  // Growth still lands — and raises the durable pin.
  ytReloaded.noteVideosMetadataAt([meta({ viewCount: 78200 })], Date.now() + 1000);
  check('pins: genuine growth lands after reload', ytReloaded.peekCachedMetadata('nandedVid01')?.meta.viewCount, 78200);
  const persisted2 = JSON.parse(storageData.get('hs.viewCountPins.v1') ?? '{}');
  check('pins: growth raises the persisted pin', persisted2['nandedVid01'], 78200);
  // concurrentViewers is exempt: a live count may fall freely.
  ytReloaded.noteVideosMetadataAt(
    [meta({ viewCount: 78200, liveBroadcastContent: 'live', concurrentViewers: 100 })],
    Date.now() + 2000,
  );
  ytReloaded.noteVideosMetadataAt(
    [meta({ viewCount: 78200, liveBroadcastContent: 'live', concurrentViewers: 40 })],
    Date.now() + 3000,
  );
  check(
    'pins: watching count may fall (exempt)',
    ytReloaded.peekCachedMetadata('nandedVid01')?.meta.concurrentViewers,
    40,
  );
}

// ── 2. #41/45: live contradiction refetch ───────────────────────
{
  const LIVE_ID = 'liveVid0115';
  // Poison the funnel: a copy fetched before the broadcast went
  // live — state 'none', no viewers, stamped NOW (fresh for the
  // 5-minute recorded TTL).
  ytModule.noteVideosMetadataAt(
    [meta({ youtubeVideoId: LIVE_ID, liveBroadcastContent: 'none', concurrentViewers: null })],
    Date.now(),
  );
  let videosCalls = 0;
  const stubFetch = async (url) => {
    const u = String(url);
    if (u.includes('search?')) {
      const isLive = u.includes('eventType=live');
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: isLive ? [{ id: { videoId: LIVE_ID } }] : [] }),
        text: async () => '',
      };
    }
    if (u.includes('videos?')) {
      videosCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: LIVE_ID,
              snippet: {
                title: 'Sukhmani Sahib Live',
                description: '',
                channelId: 'chan',
                channelTitle: 'Chan',
                publishedAt: '2026-11-30T00:00:00Z',
                liveBroadcastContent: 'live',
                thumbnails: {},
              },
              contentDetails: { duration: 'PT0S' },
              statistics: { viewCount: '1200', likeCount: '10' },
              liveStreamingDetails: { concurrentViewers: '949' },
            },
          ],
        }),
        text: async () => '',
      };
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const results = await ytModule.fetchChannelLiveAndUpcoming('chanX', stubFetch);
  check('live contradiction: one result', results.length, 1);
  check('live contradiction: state corrected to live', results[0]?.liveBroadcastContent, 'live');
  check('live contradiction: watching number lands', results[0]?.concurrentViewers, 949);
  check(
    'live contradiction: exactly one videos.list call (the bypass refetch)',
    videosCalls,
    1,
  );
  check(
    'live contradiction: funnel now holds the corrected copy',
    ytModule.freshCachedMetadata(LIVE_ID)?.concurrentViewers,
    949,
  );
}

// ── 3. History convergence: the real local store ────────────────
{
  storageData.delete('hs.localHistory.v1');
  const ROW = 'row-tera-115';
  const KEY = `hosted:${ROW}`;
  await localHistory.recordLocalWatch({
    youtubeVideoId: KEY,
    videoRowId: ROW,
    channelTitle: 'Uploaded by Admin',
    title: 'Tera Eko Naam',
    thumbnailUrl: null,
    durationSeconds: null,
  });
  await localHistory.updateLocalWatchProgress(KEY, 65, 309);
  // A re-record (fresh viewing of the same recording) must not
  // wipe the stored position/duration.
  await localHistory.recordLocalWatch({
    youtubeVideoId: KEY,
    videoRowId: ROW,
    channelTitle: 'Uploaded by Admin',
    title: 'Tera Eko Naam',
    thumbnailUrl: null,
    durationSeconds: null,
  });
  let entries = await localHistory.fetchLocalHistory();
  let tera = entries.find((e) => e.youtubeVideoId === KEY);
  check('convergence: re-record preserves position', tera?.lastPositionSeconds, 65);
  check('convergence: re-record preserves duration', tera?.durationSeconds, 309);

  // ensureLocalWatch on an EXISTING entry: position updates,
  // watchedAt (the viewing's stamp) does not move.
  const stampBefore = tera?.watchedAt;
  await new Promise((r) => setTimeout(r, 5));
  await localHistory.ensureLocalWatch({
    youtubeVideoId: KEY,
    videoRowId: ROW,
    channelTitle: 'Uploaded by Admin',
    title: 'Tera Eko Naam',
    thumbnailUrl: null,
    durationSeconds: 309,
    lastPositionSeconds: 75,
  });
  entries = await localHistory.fetchLocalHistory();
  tera = entries.find((e) => e.youtubeVideoId === KEY);
  check('convergence: ensure updates the position', tera?.lastPositionSeconds, 75);
  check('convergence: ensure does not restamp the viewing', tera?.watchedAt, stampBefore);

  // ensureLocalWatch on a MISSING entry (the gate write that
  // never landed): the record is created WITH its position, so
  // shelf, /history and the rail — all reading this one store —
  // agree from the same record.
  const KEY2 = 'diwanYtId115';
  await localHistory.ensureLocalWatch({
    youtubeVideoId: KEY2,
    videoRowId: 'row-diwan-115',
    channelTitle: 'Amritvela Trust Live',
    title: 'Evening Diwan',
    thumbnailUrl: null,
    durationSeconds: 7470,
    lastPositionSeconds: 209,
  });
  entries = await localHistory.fetchLocalHistory();
  const diwan = entries.find((e) => e.youtubeVideoId === KEY2);
  check('convergence: ensure creates the missing record', diwan != null, true);
  check('convergence: created record carries its position', diwan?.lastPositionSeconds, 209);
  check('convergence: created record carries its duration', diwan?.durationSeconds, 7470);
}

// ── 4. Search: live broadcasts survive the legs ─────────────────
{
  storageData.clear();
  const LIVE_ID = 'sukhmaniLiv';
  const SHORT_ID = 'shortVid115';
  const stubFetch = async (url) => {
    const u = String(url);
    const json = (body) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => '',
    });
    if (u.includes('playlistItems?')) {
      return json({
        items: [
          {
            snippet: {
              title: 'Sukhmani Sahib Live',
              description: '',
              publishedAt: '2026-11-30T10:00:00Z',
              resourceId: { videoId: LIVE_ID },
              thumbnails: {},
            },
          },
          {
            snippet: {
              title: 'Sukhmani Sahib Path',
              description: '',
              publishedAt: '2026-11-29T10:00:00Z',
              resourceId: { videoId: SHORT_ID },
              thumbnails: {},
            },
          },
        ],
      });
    }
    if (u.includes('search?')) {
      return json({
        items: [
          {
            id: { videoId: LIVE_ID },
            snippet: {
              title: 'Sukhmani Sahib Live',
              description: '',
              channelId: 'chanSukhmani',
              channelTitle: 'Chan',
              publishedAt: '2026-11-30T10:00:00Z',
              liveBroadcastContent: 'live',
              thumbnails: {},
            },
          },
        ],
      });
    }
    if (u.includes('videos?')) {
      const ids = new URL(u).searchParams.get('id')?.split(',') ?? [];
      return json({
        items: ids.map((id) =>
          id === LIVE_ID
            ? {
                id,
                snippet: { liveBroadcastContent: 'live' },
                contentDetails: { duration: 'PT0S' },
                statistics: { viewCount: '5000' },
              }
            : {
                id,
                snippet: { liveBroadcastContent: 'none' },
                contentDetails: { duration: 'PT45S' },
                statistics: { viewCount: '100' },
              },
        ),
      });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stubFetch;
  try {
    // Uploads-scan leg (the engine's per-channel primary).
    const scan = await youtubeSearch.searchUploadsFallbackFor('chanSukhmani', 'Sukhmani');
    const scanLive = scan.find((r) => r.youtubeVideoId === LIVE_ID);
    check('search: live broadcast survives the uploads-scan leg', scanLive != null, true);
    check('search: scan-leg live state is live', scanLive?.liveBroadcastContent, 'live');
    check('search: scan-leg live duration is honestly unknown', scanLive?.durationSeconds, null);
    check(
      'search: a genuine 45 s video is still filtered as a Short',
      scan.some((r) => r.youtubeVideoId === SHORT_ID),
      false,
    );
    // Global leg (search.list filtered to registry channels).
    const global = await youtubeSearch.searchYouTubeGlobalFiltered('Sukhmani', ['chanSukhmani']);
    const globalLive = global.find((r) => r.youtubeVideoId === LIVE_ID);
    check('search: live broadcast survives the global leg', globalLive != null, true);
    check('search: global-leg live state is live', globalLive?.liveBroadcastContent, 'live');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log(`\nverify-v115-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
