/**
 * SW v127 flow verification — DB-first catalogue read-path
 * (Phase 2 held piece) with bulletproof fallback.
 *
 * The contract under test (lib/catalogueDb.ts + its callers in
 * lib/youtube.ts, features/channels/channelCache.ts and
 * features/search/dbSearch.ts):
 *
 *   A. Tables ABSENT (PostgREST errors — the sync is not live
 *      yet): every surface falls back to today's direct-API
 *      path wholesale — metadata, uploads pages, live
 *      discovery — and the DB search leg reports "cannot
 *      serve" (null) so the engine runs its old legs.
 *   B. Tables POPULATED + fresh: metadata, uploads pages and
 *      live discovery are served from the mirror with ZERO
 *      YouTube API calls; an authoritative-empty live answer
 *      (channel fresh, nothing live) also costs zero; DB
 *      search returns only covered-channel results (a foreign
 *      channel's row in the same table is never returned).
 *   C. Tables present but EMPTY: same fallback as A.
 *   D. A stale 'live' row (45 min old — past the 30-min live
 *      trust window) is NOT served from the mirror: the funnel
 *      asks the API for that id, while a fresh recorded row in
 *      the same batch still serves from the DB.
 *
 * The Supabase side is a programmable mini-PostgREST over
 * in-memory tables (it applies eq/in/or-ilike/order/limit/range
 * like the real thing, so the registry-only search proof is a
 * query proof, not a stub's promise). The YouTube API side is a
 * counting fetch stub. Run: node scripts/verify-v127-flows.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.EXPO_PUBLIC_YOUTUBE_API_KEYS = 'verify-key-1';

const repoRoot = process.env.REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');
const reactModule = require('react');

// ── AsyncStorage stub (clearable between scenarios) ──────────
const backing = new Map();
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: async (k, v) => void backing.set(k, String(v)),
    removeItem: async (k) => void backing.delete(k),
    getAllKeys: async () => [...backing.keys()],
    multiRemove: async (keys) => {
      for (const k of keys) backing.delete(k);
    },
  },
};
const rnStub = { Platform: { OS: 'web' } };

// ── Mini-PostgREST fake ──────────────────────────────────────
const fakeState = { mode: 'rows', tables: { catalogue_videos: [], catalogue_channels: [] } };

class FakeBuilder {
  constructor(table) {
    this.table = table;
    this.ops = [];
    this.selectOpts = null;
  }
  select(_cols, opts) {
    this.selectOpts = opts ?? null;
    return this;
  }
  eq(col, val) {
    this.ops.push(['eq', col, val]);
    return this;
  }
  in(col, vals) {
    this.ops.push(['in', col, vals]);
    return this;
  }
  or(str) {
    this.ops.push(['or', str]);
    return this;
  }
  order(col, opts) {
    this.ops.push(['order', col, opts]);
    return this;
  }
  limit(n) {
    this.ops.push(['limit', n]);
    return this;
  }
  range(a, b) {
    this.ops.push(['range', a, b]);
    return this;
  }
  abortSignal() {
    return this;
  }
  then(onFulfilled, onRejected) {
    return this.execute().then(onFulfilled, onRejected);
  }
  async execute() {
    if (fakeState.mode === 'missing') {
      return {
        data: null,
        error: { code: '42P01', message: `relation "public.${this.table}" does not exist` },
        count: null,
      };
    }
    let rows = [...(fakeState.tables[this.table] ?? [])];
    if (this.selectOpts?.head) return { data: null, error: null, count: rows.length };
    for (const [op, ...args] of this.ops) {
      if (op === 'eq') rows = rows.filter((r) => r[args[0]] === args[1]);
      else if (op === 'in') rows = rows.filter((r) => args[1].includes(r[args[0]]));
      else if (op === 'or') {
        const tokens = [...args[0].matchAll(/title\.ilike\.%([^%]+)%/g)].map((m) => m[1].toLowerCase());
        rows = rows.filter((r) => tokens.some((t) => (r.title ?? '').toLowerCase().includes(t)));
      } else if (op === 'order') {
        const [col, opts] = args;
        rows.sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          return opts?.ascending === false ? (av < bv ? 1 : av > bv ? -1 : 0) : av < bv ? -1 : av > bv ? 1 : 0;
        });
      } else if (op === 'limit') rows = rows.slice(0, args[0]);
      else if (op === 'range') rows = rows.slice(args[0], args[1] + 1);
    }
    return { data: rows, error: null, count: null };
  }
}

const supabaseFakeModule = {
  __esModule: true,
  supabase: { from: (table) => new FakeBuilder(table) },
  isSupabaseConfigured: true,
};

// ── Counting YouTube API fetch stub ──────────────────────────
let apiCalls = [];
const CHAN_A = 'UCu7xpk9fOQRs4AvYEOakBfg';
const CHAN_B = 'UCsWEj3uf31iAF_STEvO3A2A';
const FOREIGN = 'UCzzzzzzzzzzzzzzzzzzzzzz';
const UU_A = `UU${CHAN_A.slice(2)}`;

const apiVideoFixtures = new Map([
  ['apiVid00001', { title: 'API Only Katha One', channelId: CHAN_A, live: 'none', duration: 'PT1H0M0S', views: '111' }],
  ['apiVid00002', { title: 'API Only Katha Two', channelId: CHAN_A, live: 'none', duration: 'PT2H0M0S', views: '222' }],
  ['apiLive0001', { title: 'API Live Stream', channelId: CHAN_A, live: 'live', duration: 'PT0S', views: '333', concurrent: '55' }],
  ['dbLive00001', { title: 'Live Simran Sadhna Now (API truth)', channelId: CHAN_A, live: 'live', duration: 'PT0S', views: '444', concurrent: '99' }],
]);

function apiResponse(body) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  apiCalls.push(u.pathname + u.search);
  if (u.pathname.endsWith('/videos')) {
    const ids = (u.searchParams.get('id') ?? '').split(',').filter(Boolean);
    const items = ids
      .filter((id) => apiVideoFixtures.has(id))
      .map((id) => {
        const f = apiVideoFixtures.get(id);
        return {
          id,
          snippet: {
            title: f.title,
            description: '',
            channelId: f.channelId,
            channelTitle: 'API Channel Title',
            publishedAt: '2026-11-30T00:00:00Z',
            liveBroadcastContent: f.live,
            thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hq.jpg` } },
          },
          contentDetails: { duration: f.duration },
          statistics: { viewCount: f.views, likeCount: '7' },
          liveStreamingDetails: f.concurrent ? { concurrentViewers: f.concurrent } : undefined,
        };
      });
    return apiResponse({ items });
  }
  if (u.pathname.endsWith('/playlistItems')) {
    return apiResponse({
      items: [{ snippet: { resourceId: { videoId: 'apiVid00001' } } }],
    });
  }
  if (u.pathname.endsWith('/search')) {
    const eventType = u.searchParams.get('eventType');
    return apiResponse({
      items: eventType === 'live' ? [{ id: { videoId: 'apiLive0001' } }] : [],
    });
  }
  return apiResponse({});
};

// ── Module loading with stubs ────────────────────────────────
let formatModule = null;
let ytKeysModule = null;
let quotaPruneModule = null;
let catalogueDbModule = null;
let ytModule = null;
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (request === 'react') return reactModule;
  if (request === './supabase' && parent?.filename?.endsWith('catalogueDb.js')) return supabaseFakeModule;
  if (catalogueDbModule && /(^|\/)lib\/catalogueDb$/.test(request)) return catalogueDbModule;
  if (catalogueDbModule && request === './catalogueDb') return catalogueDbModule;
  if (ytModule && /(^|\/)lib\/youtube$/.test(request)) return ytModule;
  if (quotaPruneModule && /(^|\/)quotaPrune$/.test(request)) return quotaPruneModule;
  if (formatModule && /(^|\/)lib\/format$/.test(request)) return formatModule;
  if (ytKeysModule && /(^|\/)lib\/youtubeKeys$/.test(request)) return ytKeysModule;
  return origLoad.call(this, request, parent, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v127-'));
function loadTs(absPath, outName, fresh = false) {
  const p = path.join(outDir, outName);
  if (fresh) delete require.cache[p];
  const source = fs.readFileSync(absPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  fs.writeFileSync(p, outputText);
  return require(p);
}
const srcPath = (rel) => path.join(repoRoot, rel);

formatModule = loadTs(srcPath('src/lib/format.ts'), 'format.js');
ytKeysModule = loadTs(srcPath('src/lib/youtubeKeys.ts'), 'youtubeKeys.js');
quotaPruneModule = loadTs(srcPath('src/lib/quotaPrune.ts'), 'quotaPrune.js');
loadTs(srcPath('src/features/search/normalize.ts'), 'normalize.js');
loadTs(srcPath('src/features/search/fuzzy.ts'), 'fuzzy.js');

/** Fresh instances of the DB-path modules (probe caches, the
 *  metadata funnel and disk-cache dedupe maps are module state
 *  and must reset with each scenario, like a fresh app boot). */
function loadModules() {
  catalogueDbModule = loadTs(srcPath('src/lib/catalogueDb.ts'), 'catalogueDb.js', true);
  ytModule = loadTs(srcPath('src/lib/youtube.ts'), 'youtube.js', true);
  const channelCache = loadTs(srcPath('src/features/channels/channelCache.ts'), 'channelCache.js', true);
  const dbSearch = loadTs(srcPath('src/features/search/dbSearch.ts'), 'dbSearch.js', true);
  return { catalogueDb: catalogueDbModule, yt: ytModule, channelCache, dbSearch };
}

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) passed += 1;
  else failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ` — ${detail}`}`);
}
function reset() {
  backing.clear();
  apiCalls = [];
}

const nowIso = () => new Date().toISOString();
const isoMinutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

function videoRow(overrides) {
  return {
    youtube_video_id: 'dbX00000000',
    channel_id: CHAN_A,
    title: 'Untitled',
    description: '',
    thumbnail_url: 'https://i.ytimg.com/vi/x/hq.jpg',
    published_at: '2026-11-30T00:00:00Z',
    duration_seconds: 3600,
    view_count: 1000,
    like_count: 10,
    live_broadcast_content: 'none',
    live_scheduled_start_at: null,
    live_actual_start_at: null,
    live_actual_end_at: null,
    concurrent_viewers: null,
    embeddable: true,
    unavailable: false,
    fetched_at: nowIso(),
    ...overrides,
  };
}

function seedPopulated() {
  const videos = [];
  for (let i = 1; i <= 30; i += 1) {
    const n = String(i).padStart(2, '0');
    videos.push(
      videoRow({
        youtube_video_id: `dbA${String(i).padStart(8, '0')}`,
        title: `Simran Sadhna Session ${n}`,
        published_at: `2026-11-${String(31 - i).padStart(2, '0')}T00:00:00Z`,
        duration_seconds: 3600 + i,
        view_count: 1000 * i,
      }),
    );
  }
  videos.push(
    videoRow({
      youtube_video_id: 'dbLive00001',
      title: 'Live Simran Sadhna Now',
      published_at: '2026-12-01T00:00:00Z',
      duration_seconds: null,
      live_broadcast_content: 'live',
      concurrent_viewers: 321,
    }),
  );
  for (let i = 1; i <= 3; i += 1) {
    videos.push(
      videoRow({
        youtube_video_id: `dbB${String(i).padStart(8, '0')}`,
        channel_id: CHAN_B,
        title: `Amritvela Simran ${i}`,
        published_at: `2026-11-2${i}T00:00:00Z`,
      }),
    );
  }
  videos.push(
    videoRow({
      youtube_video_id: 'dbF00000001',
      channel_id: FOREIGN,
      title: 'Simran Foreign Upload',
    }),
  );
  fakeState.tables.catalogue_videos = videos;
  fakeState.tables.catalogue_channels = [
    {
      youtube_channel_id: CHAN_A,
      title: 'BHAI GURSHARAN SINGH JI (OFFICIAL CHANNEL)',
      handle: '@bhaigursharansinghjiofficial',
      avatar_url: null,
      uploads_playlist_id: UU_A,
      subscriber_count: 100,
      video_count: 500,
      is_active: true,
      fetched_at: nowIso(),
    },
    {
      youtube_channel_id: CHAN_B,
      title: 'AMRITVELA TRUST LIVE',
      handle: '@amritvelatrustlive',
      avatar_url: null,
      uploads_playlist_id: `UU${CHAN_B.slice(2)}`,
      subscriber_count: 50,
      video_count: 200,
      is_active: true,
      fetched_at: nowIso(),
    },
  ];
}

const TARGETS = [
  { id: CHAN_A, title: 'BHAI GURSHARAN SINGH JI (OFFICIAL CHANNEL)', handle: '@bhaigursharansinghjiofficial', aliases: [] },
  { id: CHAN_B, title: 'AMRITVELA TRUST LIVE', handle: '@amritvelatrustlive', aliases: [] },
];

// ═══ A. Tables absent → wholesale fallback ══════════════════
{
  const { yt, channelCache, dbSearch } = loadModules();
  reset();
  fakeState.mode = 'missing';
  const metas = await yt.fetchVideosMetadata(['apiVid00001', 'apiVid00002']);
  check('A1 metadata falls back to the API when tables are absent', metas.length === 2 && apiCalls.length >= 1, `metas=${metas.length} calls=${apiCalls.length}`);
  const page = await channelCache.getUploadsPageCached(UU_A);
  check('A2 uploads page falls back to the API path', page.videos.length === 1 && page.videos[0].youtubeVideoId === 'apiVid00001', JSON.stringify(page.videos.map((v) => v.youtubeVideoId)));
  const live = await channelCache.getLiveFresh(CHAN_A);
  check('A3 live discovery falls back to direct discovery', live.some((m) => m.youtubeVideoId === 'apiLive0001' && m.liveBroadcastContent === 'live'), JSON.stringify(live.map((m) => m.youtubeVideoId)));
  const outcome = await dbSearch.searchCatalogueDb('simran', TARGETS);
  check('A4 DB search leg reports cannot-serve (null)', outcome === null, JSON.stringify(outcome));
}

// ═══ B. Tables populated + fresh → zero API calls ═══════════
{
  const { yt, channelCache, dbSearch } = loadModules();
  reset();
  fakeState.mode = 'rows';
  seedPopulated();
  const metas = await yt.fetchVideosMetadata(['dbA00000001', 'dbA00000002']);
  check('B1 metadata served from the mirror', metas.length === 2 && metas[0].viewCount === 1000 && metas[1].title.includes('Session 02'), JSON.stringify(metas.map((m) => [m.youtubeVideoId, m.viewCount])));
  check('B1 zero YouTube API calls', apiCalls.length === 0, apiCalls.join(' | '));
  const mixed = await yt.fetchVideosMetadata(['dbLive00001']);
  check('B2 live metadata from the mirror carries the real watching count', mixed.length === 1 && mixed[0].concurrentViewers === 321 && apiCalls.length === 0, JSON.stringify(mixed));
  const miss = await yt.fetchVideosMetadata(['apiVid00001']);
  check('B3 an id the mirror lacks still falls through to the API', miss.length === 1 && miss[0].title === 'API Only Katha One' && apiCalls.length === 1, `calls=${apiCalls.length}`);
  apiCalls = [];
  const page1 = await channelCache.getUploadsPageCached(UU_A);
  check('B4 uploads page 1 from the mirror (25 rows, dbp token)', page1.videos.length === 25 && page1.nextPageToken === 'dbp:25', `n=${page1.videos.length} token=${page1.nextPageToken}`);
  const page2 = await channelCache.getUploadsPageCached(UU_A, page1.nextPageToken);
  check('B4 uploads page 2 from the mirror (rest, no token)', page2.videos.length === 6 && page2.nextPageToken === null, `n=${page2.videos.length} token=${page2.nextPageToken}`);
  check('B4 zero YouTube API calls across both pages', apiCalls.length === 0, apiCalls.join(' | '));
  const live = await channelCache.getLiveFresh(CHAN_A);
  check('B5 live discovery from the mirror', live.length === 1 && live[0].youtubeVideoId === 'dbLive00001' && live[0].concurrentViewers === 321, JSON.stringify(live.map((m) => m.youtubeVideoId)));
  const liveB = await channelCache.getLiveFresh(CHAN_B);
  check('B5 authoritative-empty live answer for a fresh channel with nothing live', Array.isArray(liveB) && liveB.length === 0, JSON.stringify(liveB));
  check('B5 zero YouTube API calls for live discovery', apiCalls.length === 0, apiCalls.join(' | '));
  const outcome = await dbSearch.searchCatalogueDb('simran', TARGETS);
  check('B6 DB search returns results', outcome !== null && outcome.results.length > 0, JSON.stringify(outcome?.results?.length));
  check(
    'B6 DB search results come ONLY from covered channels',
    outcome !== null && outcome.results.every((r) => r.channelId === CHAN_A || r.channelId === CHAN_B),
    JSON.stringify(outcome?.results?.map((r) => r.channelId)),
  );
  check(
    'B6 the foreign channel row in the same table is never returned',
    outcome !== null && !outcome.results.some((r) => r.youtubeVideoId === 'dbF00000001'),
    JSON.stringify(outcome?.results?.map((r) => r.youtubeVideoId)),
  );
  check('B6 zero YouTube API calls for search', apiCalls.length === 0, apiCalls.join(' | '));
}

// ═══ C. Tables present but empty → fallback ═════════════════
{
  const { yt, channelCache, dbSearch } = loadModules();
  reset();
  fakeState.mode = 'rows';
  fakeState.tables.catalogue_videos = [];
  fakeState.tables.catalogue_channels = [];
  const metas = await yt.fetchVideosMetadata(['apiVid00001']);
  check('C1 metadata falls back when the mirror is empty', metas.length === 1 && apiCalls.length >= 1, `calls=${apiCalls.length}`);
  const page = await channelCache.getUploadsPageCached(UU_A);
  check('C2 uploads fall back when the mirror is empty', page.videos.length === 1 && page.videos[0].youtubeVideoId === 'apiVid00001', JSON.stringify(page.videos.map((v) => v.youtubeVideoId)));
  const outcome = await dbSearch.searchCatalogueDb('simran', TARGETS);
  check('C3 DB search leg reports cannot-serve when the mirror is empty', outcome === null, JSON.stringify(outcome));
}

// ═══ D. Stale live row → API for that id only ═══════════════
{
  const { yt } = loadModules();
  reset();
  fakeState.mode = 'rows';
  seedPopulated();
  const stale = fakeState.tables.catalogue_videos.find((r) => r.youtube_video_id === 'dbLive00001');
  stale.fetched_at = isoMinutesAgo(45);
  const metas = await yt.fetchVideosMetadata(['dbLive00001', 'dbA00000004']);
  const liveMeta = metas.find((m) => m.youtubeVideoId === 'dbLive00001');
  const recMeta = metas.find((m) => m.youtubeVideoId === 'dbA00000004');
  check('D1 the stale live row is NOT served from the mirror (API truth wins)', liveMeta?.title === 'Live Simran Sadhna Now (API truth)', liveMeta?.title);
  check('D2 the fresh recorded row in the same batch still serves from the mirror', recMeta?.viewCount === 4000, JSON.stringify(recMeta?.viewCount));
  check(
    'D3 exactly one API call, for the stale id only',
    apiCalls.length === 1 && apiCalls[0].includes('dbLive00001') && !apiCalls[0].includes('dbA00000004'),
    apiCalls.join(' | '),
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
