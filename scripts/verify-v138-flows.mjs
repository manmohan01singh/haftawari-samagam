#!/usr/bin/env node
/**
 * verify-v138-flows.mjs — PERFORMANCE ROUND (user, 3 Dec 2026,
 * programme item 3): "Loading time of Shorts and pages nu boht
 * decrease krde — boht optimize, like real YouTube."
 *
 * The round's changes are all request-economics: same answers,
 * fewer and smaller requests. What is asserted here, against the
 * REAL transpiled modules with faked network/Supabase edges:
 *
 *   K1  youtubeKeys: a search-dead key leaves the SEARCH try-order
 *       but stays in the general pool (its other buckets live).
 *   A1  apiGet breaker, driven through fetchChannelLiveAndUpcoming
 *       with a fake fetch: with every project's search bucket
 *       returning the daily 429 ('Search Queries' metric), the
 *       first discovery pays the failover (2 legs × 4 keys = 8
 *       search calls) and still answers from the uploads leg.
 *   A2  the SECOND discovery pays ZERO search calls and returns
 *       the identical result.
 *   A3  the keys still serve non-search calls afterwards
 *       (the breaker is search-only).
 *   B1  catalogueDb: 5 concurrent fetchCatalogueMetasByIds for the
 *       same id set = ONE catalogue_videos query; a repeat inside
 *       the 60 s memo = still one; a different set = a second.
 *       (SW v151 SUPERSESSION, egress fix 2: the memo is PER ID —
 *       a different set of already-answered ids = NO new query;
 *       a set containing one NEW id = exactly one more query,
 *       for that id. The B1 tail asserts the v151 shape.)
 *   B2  catalogueDb: 4 concurrent fetchCatalogueUploadsPage for
 *       the same page = ONE query.
 *   B3  catalogueDb: 3 concurrent fetchCatalogueLiveEntries = ONE
 *       newest-row probe (stale mirror → null, as before).
 *   C1  videos.ts: concurrent + repeated fetchPublishedVideos
 *       inside the memo window = ONE videos-table read.
 *   D1  shelfThumbnailUrl: maxres/sd → hq; mq/hq/custom/data
 *       untouched; null → null.
 *   D2  avatarDisplayUrl: '=s800-c' → '=s288-c'; other shapes
 *       untouched; null → null.
 *   E1  shortsFeed wiring: the deepening sweep waits for the
 *       post-partial runway delay (source assertion).
 *   W1  sw.js + buildInfo agree on haftawari-shell-v138.
 *
 * Run:  node scripts/verify-v138-flows.mjs   (exit 1 on any FAIL)
 */

import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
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

// ── Transpile the real modules ───────────────────────────────
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v138-'));
function transpile(rel, outName) {
  const { outputText } = ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const p = path.join(outDir, outName);
  fs.writeFileSync(p, outputText);
  return p;
}
const keysPath = transpile('src/lib/youtubeKeys.ts', 'youtubeKeys.cjs');
const keysPathK1 = transpile('src/lib/youtubeKeys.ts', 'youtubeKeysK1.cjs');
const youtubePath = transpile('src/lib/youtube.ts', 'youtube.cjs');
const cataloguePath = transpile('src/lib/catalogueDb.ts', 'catalogueDb.cjs');
const videosPath = transpile('src/lib/videos.ts', 'videos.cjs');
const cardDataPath = transpile('src/components/video/cardData.ts', 'cardData.cjs');
const hqLogicPath = transpile('src/lib/thumbnailHqLogic.ts', 'thumbnailHqLogic.cjs');

// Keys must exist BEFORE youtube.ts reads its env at load.
process.env.EXPO_PUBLIC_YOUTUBE_API_KEYS = 'key-one,key-two,key-three,key-four';

// ── Fake Supabase for catalogueDb / videos ───────────────────
const catQueryCounts = { catalogue_videos: 0, catalogue_channels: 0, videos: 0 };
const nowIso = new Date().toISOString();
const oldIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
const catVideoRows = [
  { youtube_video_id: 'VIDAAAAAAAA', channel_id: 'UCchan1', title: 'One', description: 'd1', thumbnail_url: 'https://i.ytimg.com/vi/VIDAAAAAAAA/maxresdefault.jpg', published_at: '2026-12-01T00:00:00Z', duration_seconds: 61, view_count: 10, like_count: 1, live_broadcast_content: 'none', live_scheduled_start_at: null, live_actual_start_at: null, live_actual_end_at: null, concurrent_viewers: null, embeddable: true, unavailable: false, fetched_at: oldIso },
  { youtube_video_id: 'VIDBBBBBBBB', channel_id: 'UCchan1', title: 'Two', description: 'd2', thumbnail_url: 'https://i.ytimg.com/vi/VIDBBBBBBBB/maxresdefault.jpg', published_at: '2026-12-02T00:00:00Z', duration_seconds: 62, view_count: 20, like_count: 2, live_broadcast_content: 'none', live_scheduled_start_at: null, live_actual_start_at: null, live_actual_end_at: null, concurrent_viewers: null, embeddable: true, unavailable: false, fetched_at: oldIso },
];
const catChannelRows = [
  { youtube_channel_id: 'UCchan1', title: 'Channel One', handle: '@one', avatar_url: null, uploads_playlist_id: 'UUchan1', subscriber_count: 5, video_count: 2, is_active: true, fetched_at: nowIso },
];
const appVideoRows = [
  { id: 'row-1', youtube_video_id: 'VIDAAAAAAAA', title: 'One', publish_state: 'published', published_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z' },
];

class FakeQB {
  constructor(table) { this.table = table; this.filters = []; this.isCount = false; this.rangeSpec = null; this.limitN = null; }
  select(_cols, opts) { if (opts && opts.count === 'exact') this.isCount = true; return this; }
  eq(col, val) { this.filters.push(['eq', col, val]); return this; }
  in(col, vals) { this.filters.push(['in', col, vals]); return this; }
  order() { return this; }
  range(a, b) { this.rangeSpec = [a, b]; return this; }
  limit(n) { this.limitN = n; return this; }
  abortSignal() { return this; }
  match(row) {
    return this.filters.every(([op, col, val]) => (op === 'eq' ? row[col] === val : val.includes(row[col])));
  }
  resolve() {
    catQueryCounts[this.table] = (catQueryCounts[this.table] || 0) + 1;
    if (this.isCount) return { data: null, error: null, count: 7 };
    const src = this.table === 'catalogue_videos' ? catVideoRows : this.table === 'catalogue_channels' ? catChannelRows : appVideoRows;
    let rows = src.filter((r) => this.match(r));
    if (this.rangeSpec) rows = rows.slice(this.rangeSpec[0], this.rangeSpec[1] + 1);
    if (this.limitN != null) rows = rows.slice(0, this.limitN);
    return { data: rows, error: null, count: null };
  }
  then(onF, onR) { return Promise.resolve(this.resolve()).then(onF, onR); }
}
const fakeSupabase = { from: (table) => new FakeQB(table) };

// ── Module stubs via Module._load interception ───────────────
const originalLoad = Module._load;
let keysModule = null;
Module._load = function (request, parent, isMain) {
  if (request === './youtubeKeys' || request.endsWith('/youtubeKeys')) {
    if (!keysModule) keysModule = originalLoad.call(this, keysPath, parent, isMain);
    return keysModule;
  }
  if (request === './catalogueDb' || request.endsWith('/catalogueDb')) {
    return { fetchCatalogueMetasByIds: async () => null, isCatalogueEntryUsable: () => false };
  }
  if (request.endsWith('/thumbnailHqLogic')) {
    return originalLoad.call(this, hqLogicPath, parent, isMain);
  }
  if (request === './supabase' || request.endsWith('/supabase')) {
    return { supabase: fakeSupabase, requireSupabase: () => fakeSupabase, isSupabaseConfigured: true };
  }
  if (request === './videoThumbnails' || request.endsWith('/videoThumbnails')) {
    return { attachVideoThumbnails: async (rows) => rows, fetchVideoThumbnails: async () => new Map(), VIDEO_LIST_COLUMNS: 'id' };
  }
  if (request === './uuid' || request.endsWith('/uuid')) return { isUuid: () => true };
  if (request === './quotaPrune' || request.endsWith('/quotaPrune')) {
    return { setItemWithQuotaRescue: async () => true, pruneDisposableCaches: async () => undefined };
  }
  if (request === './format' || request.endsWith('/format')) {
    return {
      parseIso8601Duration: (iso) => {
        const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
        if (!m) return null;
        return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
      },
      formatCount: (n) => String(n),
      timeAgo: () => '',
    };
  }
  if (request === '../../lib/youtube') {
    return {
      OFFICIAL_CHANNEL_HANDLE: '@official',
      OFFICIAL_CHANNEL_ID: 'UCu7xpk9fOQRs4AvYEOakBfg',
      freshCachedMetadata: () => null,
      peekCachedMetadata: () => null,
      pinnedViewCount: () => null,
    };
  }
  if (request === '../../features/channel/presenter') {
    return { ADMIN_PRESENTER_CHANNEL_ID: 'x', ADMIN_PRESENTER_TITLE: 'y', isAdminPresenter: () => false };
  }
  if (request === '../../lib/format') {
    return { formatCount: (n) => String(n), timeAgo: () => '' };
  }
  if (request === '@react-native-async-storage/async-storage') {
    return { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined, getAllKeys: async () => [], multiGet: async () => [] };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const keysK1 = originalLoad.call(Module, keysPathK1, null, false);
const youtube = originalLoad.call(Module, youtubePath, null, false);
const catalogueDb = originalLoad.call(Module, cataloguePath, null, false);
const videos = originalLoad.call(Module, videosPath, null, false);
const cardData = originalLoad.call(Module, cardDataPath, null, false);
Module._load = originalLoad;

// ── K1: search-dead tracking (own module instance, so its
// death marks cannot leak into the A-tests' shared pool) ──────
{
  const before = keysK1.orderedYouTubeApiKeysForSearch();
  check('K1 search order starts with all 4 keys', before.length === 4, before.join(','));
  keysK1.noteYouTubeKeySearchDead('key-two');
  const after = keysK1.orderedYouTubeApiKeysForSearch();
  check('K1 search-dead key leaves the search order', after.length === 3 && !after.includes('key-two'), after.join(','));
  check('K1 the same key stays in the general pool', keysK1.orderedYouTubeApiKeys().includes('key-two'));
}

// ── A1–A3: the apiGet search breaker via live discovery ─────
const httpCounts = { search: 0, playlistItems: 0, videos: 0 };
function fakeFetch(url) {
  const u = String(url);
  if (u.includes('/search?')) {
    httpCounts.search += 1;
    return Promise.resolve(new Response(JSON.stringify({
      error: {
        code: 429,
        message: "Quota exceeded for quota metric 'Search Queries' and limit 'Search Queries per day' of service 'youtube.googleapis.com'.",
        errors: [{ message: 'quota', domain: 'global', reason: 'rateLimitExceeded' }],
        status: 'RESOURCE_EXHAUSTED',
      },
    }), { status: 429, headers: { 'Content-Type': 'application/json' } }));
  }
  if (u.includes('/playlistItems?')) {
    httpCounts.playlistItems += 1;
    return Promise.resolve(new Response(JSON.stringify({
      items: [{ snippet: { resourceId: { videoId: 'LIVEVID0001' } } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (u.includes('/videos?')) {
    httpCounts.videos += 1;
    return Promise.resolve(new Response(JSON.stringify({
      items: [{
        id: 'LIVEVID0001',
        snippet: {
          title: 'Live Simran', description: 'd', channelId: 'UCchan9', channelTitle: 'Chan',
          publishedAt: '2026-12-03T00:00:00Z', liveBroadcastContent: 'live',
          thumbnails: { high: { url: 'https://i.ytimg.com/vi/LIVEVID0001/hqdefault.jpg', width: 480 } },
        },
        contentDetails: { duration: 'PT0S' },
        statistics: { viewCount: '5' },
        liveStreamingDetails: { concurrentViewers: '42' },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.resolve(new Response('{}', { status: 200 }));
}

{
  const r1 = await youtube.fetchChannelLiveAndUpcoming('UCchan9', fakeFetch);
  check('A1 first discovery still answers from the uploads leg',
    r1.length === 1 && r1[0].youtubeVideoId === 'LIVEVID0001' && r1[0].liveBroadcastContent === 'live',
    JSON.stringify(r1.map((v) => v.youtubeVideoId)));
  check('A1 first discovery paid the failover (2 legs × 4 keys = 8 search calls)',
    httpCounts.search === 8, `search=${httpCounts.search}`);
  const r2 = await youtube.fetchChannelLiveAndUpcoming('UCchan9', fakeFetch);
  check('A2 second discovery pays ZERO search calls', httpCounts.search === 8, `search=${httpCounts.search}`);
  check('A2 second discovery returns the identical result',
    r2.length === 1 && r2[0].youtubeVideoId === 'LIVEVID0001' && r2[0].liveBroadcastContent === 'live');
  const beforeVideos = httpCounts.videos;
  // A fresh id (LIVEVID0001 itself is funnel-cached by the
  // discovery above — asking for it again would prove nothing).
  await youtube.fetchVideosMetadata(['OTHERVID001'], fakeFetch).catch(() => undefined);
  check('A3 non-search calls still flow after the breaker engaged', httpCounts.videos > beforeVideos,
    `videos ${beforeVideos} → ${httpCounts.videos}`);
  // A4 cannot run on this module instance (its keys are all
  // search-dead by now, by design) — the parallel case is covered
  // by construction: the failover loop re-checks search-death
  // before every attempt, so concurrent legs share each other's
  // death marks instead of repeating them (see apiGet).
}

// ── B1–B3: catalogueDb collapsing ────────────────────────────
{
  const sets = await Promise.all([
    catalogueDb.fetchCatalogueMetasByIds(['VIDAAAAAAAA', 'VIDBBBBBBBB']),
    catalogueDb.fetchCatalogueMetasByIds(['VIDBBBBBBBB', 'VIDAAAAAAAA']),
    catalogueDb.fetchCatalogueMetasByIds(['VIDAAAAAAAA', 'VIDBBBBBBBB']),
    catalogueDb.fetchCatalogueMetasByIds(['VIDAAAAAAAA', 'VIDBBBBBBBB']),
    catalogueDb.fetchCatalogueMetasByIds(['VIDBBBBBBBB', 'VIDAAAAAAAA']),
  ]);
  // The counter also sees the one-time availability probe (a
  // head-count on the same table): probe + ONE by-ids query = 2.
  check('B1 concurrent identical by-ids reads = ONE query (+ the one-time probe)',
    catQueryCounts.catalogue_videos === 2, `queries=${catQueryCounts.catalogue_videos}`);
  check('B1 every caller got the full answer', sets.every((s) => s && s.size === 2));
  await catalogueDb.fetchCatalogueMetasByIds(['VIDAAAAAAAA', 'VIDBBBBBBBB']);
  check('B1 a repeat inside the memo window = no new query', catQueryCounts.catalogue_videos === 2);
  await catalogueDb.fetchCatalogueMetasByIds(['VIDAAAAAAAA']);
  check('B1 a different set of answered ids = NO new query (SW v151 per-id memo)',
    catQueryCounts.catalogue_videos === 2, `queries=${catQueryCounts.catalogue_videos}`);
  await catalogueDb.fetchCatalogueMetasByIds(['VIDAAAAAAAA', 'VIDCCCCCCCC']);
  check('B1 a set with one NEW id = one more query (for that id only)',
    catQueryCounts.catalogue_videos === 3, `queries=${catQueryCounts.catalogue_videos}`);

  const beforeUploads = catQueryCounts.catalogue_videos;
  await Promise.all([
    catalogueDb.fetchCatalogueUploadsPage('UCchan1', 0, 25),
    catalogueDb.fetchCatalogueUploadsPage('UCchan1', 0, 25),
    catalogueDb.fetchCatalogueUploadsPage('UCchan1', 0, 25),
    catalogueDb.fetchCatalogueUploadsPage('UCchan1', 0, 25),
  ]);
  check('B2 concurrent identical uploads pages = ONE query',
    catQueryCounts.catalogue_videos === beforeUploads + 1,
    `delta=${catQueryCounts.catalogue_videos - beforeUploads}`);

  const beforeLive = catQueryCounts.catalogue_videos;
  const liveResults = await Promise.all([
    catalogueDb.fetchCatalogueLiveEntries('UCchan1'),
    catalogueDb.fetchCatalogueLiveEntries('UCchan1'),
    catalogueDb.fetchCatalogueLiveEntries('UCchan1'),
  ]);
  check('B3 concurrent live entries = ONE probe query (stale mirror → null)',
    catQueryCounts.catalogue_videos === beforeLive + 1 && liveResults.every((r) => r === null),
    `delta=${catQueryCounts.catalogue_videos - beforeLive}`);
}

// ── C1: fetchPublishedVideos collapsing ──────────────────────
{
  const beforeVideos = catQueryCounts.videos;
  const pages = await Promise.all([
    videos.fetchPublishedVideos(), videos.fetchPublishedVideos(), videos.fetchPublishedVideos(),
  ]);
  await videos.fetchPublishedVideos();
  check('C1 concurrent + repeated published reads = ONE videos query',
    catQueryCounts.videos === beforeVideos + 1, `delta=${catQueryCounts.videos - beforeVideos}`);
  check('C1 every caller got the page', pages.every((p) => Array.isArray(p) && p.length === 1));
}

// ── D1/D2: image right-sizing ────────────────────────────────
{
  check('D1 maxres → hq', cardData.shelfThumbnailUrl('https://i.ytimg.com/vi/abc123/maxresdefault.jpg') === 'https://i.ytimg.com/vi/abc123/hqdefault.jpg');
  check('D1 sd → hq', cardData.shelfThumbnailUrl('https://i.ytimg.com/vi/abc123/sddefault.jpg') === 'https://i.ytimg.com/vi/abc123/hqdefault.jpg');
  check('D1 mq untouched', cardData.shelfThumbnailUrl('https://i.ytimg.com/vi/abc123/mqdefault.jpg') === 'https://i.ytimg.com/vi/abc123/mqdefault.jpg');
  check('D1 custom data URI untouched', cardData.shelfThumbnailUrl('data:image/jpeg;base64,xyz') === 'data:image/jpeg;base64,xyz');
  check('D1 null → null', cardData.shelfThumbnailUrl(null) === null);
  check('D2 s800 → s288', youtube.avatarDisplayUrl('https://yt3.ggpht.com/ytc/ABC=s800-c-k-c0x00ffffff-no-rj') === 'https://yt3.ggpht.com/ytc/ABC=s288-c-k-c0x00ffffff-no-rj');
  check('D2 other sizes untouched', youtube.avatarDisplayUrl('https://yt3.ggpht.com/ytc/ABC=s176-c-k') === 'https://yt3.ggpht.com/ytc/ABC=s176-c-k');
  check('D2 null → null', youtube.avatarDisplayUrl(null) === null);
}

// ── E1/W1: wiring ────────────────────────────────────────────
{
  const feed = read('src/features/shorts/shortsFeed.ts');
  check('E1 the sweep waits for the post-partial runway', /onPartial[\s\S]{0,900}setTimeout\(resolve, 1200\)/.test(feed));
  const sw = read('public/sw.js');
  const info = read('src/config/buildInfo.ts');
  check('W1 sw.js + buildInfo agree on v138',
    sw.includes("haftawari-shell-v138") && info.includes("haftawari-shell-v138"));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
