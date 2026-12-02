/**
 * SW v123 flow verification — F-40 cache caps/tiered prune +
 * server_now() clock wiring.
 *
 * F-40 (Phase 2 report §B(ii)): v119's quota rescue was purely
 * reactive — caches were TTL'd on read but never deleted and
 * never capped, so aged profiles grew back to the quota wall.
 * v123 adds per-family write-time caps, an app-start TTL sweep,
 * and a TIERED rescue prune (least-valuable first, stop when
 * enough room is freed). Exercised here against the REAL
 * quotaPrune module over a quota-simulating AsyncStorage stub.
 *
 * Clock (Phase 2 workstream E): getServerNow returned Date.now()
 * on ANY failure, and in serverClock's min-RTT burst a
 * fast-failing fetch could win with that disguised local
 * timestamp and silently zero the offset. v123: the
 * `server_now()` RPC is the primary sample (ms precision), the
 * Date header is the degraded fallback, a failed sample is null
 * and SKIPPED, and a sampleless round keeps the last good offset
 * and marks the clock degraded. Exercised against the REAL
 * sessionService + serverClock with a stubbed supabase client
 * and fetch — including the pre-paste world, where the RPC does
 * not exist yet (404) and everything must degrade gracefully.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ── AsyncStorage stub with a hard quota (the v119 failure) ──────
const QUOTA_BYTES = 120_000;
const storageData = new Map();
function totalBytes() {
  let n = 0;
  for (const [k, v] of storageData) n += k.length + v.length;
  return n;
}
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: async (k, v) => {
      const next = totalBytes() - (storageData.has(k) ? k.length + storageData.get(k).length : 0) + k.length + String(v).length;
      if (next > QUOTA_BYTES) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      storageData.set(k, String(v));
    },
    removeItem: async (k) => void storageData.delete(k),
    getAllKeys: async () => [...storageData.keys()],
    multiGet: async (keys) => keys.map((k) => [k, storageData.has(k) ? storageData.get(k) : null]),
    multiRemove: async (keys) => {
      for (const k of keys) storageData.delete(k);
    },
  },
};

// ── Supabase stub: rpc behaviour is set per test ────────────────
let rpcImpl = async () => ({ data: null, error: { code: 'PGRST202', message: 'not found' } });
const supabaseStub = {
  requireSupabase: () => ({ rpc: (...args) => rpcImpl(...args) }),
  isSupabaseConfigured: true,
  supabase: null,
};

// ── Module loading with stubs ───────────────────────────────────
let sessionServiceModule = null;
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
Module._load = function (request, ...rest) {
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (/(^|\/)lib\/supabase$/.test(request)) return supabaseStub;
  if (/(^|\/)lib\/uuid$/.test(request)) return { isUuid: () => true };
  if (/(^|\/)videoThumbnails$/.test(request)) return videoThumbnailsStub;
  if (/(^|\/)sessions\/sessionService$/.test(request) && sessionServiceModule) return sessionServiceModule;
  if (/(^|\/)stateMachine$/.test(request)) {
    return { deriveOffsetSeconds: () => 0, deriveStatus: () => 'upcoming' };
  }
  return origLoad.call(this, request, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v123-'));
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

const QP = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
sessionServiceModule = loadTs('src/features/sessions/sessionService.ts', 'sessionService.js');
const SC = loadTs('src/features/sessions/serverClock.ts', 'serverClock.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const entry = (key, ageMs, sizeBytes = 1000) => ({
  key,
  fetchedAt: ageMs === null ? null : NOW - ageMs,
  sizeBytes,
});

// ── Part 1: planners ────────────────────────────────────────────
{
  const entries = [
    entry('@haftawari/channels:v1:info:UC1', 8 * DAY), // expired (7d age)
    entry('@haftawari/channels:v1:info:UC2', 6 * DAY), // fresh enough
    entry('@haftawari/channels:v1:page:UU1:tok99', 3 * DAY), // expired (2d age)
    entry('@haftawari/yt-search:v2:q=abc', 1 * DAY), // fresh
  ];
  const swept = QP.planSweepEvictions(entries, NOW);
  check('sweep: 8d-old channel info is expired', swept.includes('@haftawari/channels:v1:info:UC1'));
  check('sweep: 6d-old channel info survives (stale-serve week)', !swept.includes('@haftawari/channels:v1:info:UC2'));
  check('sweep: 3d-old uploads page is expired', swept.includes('@haftawari/channels:v1:page:UU1:tok99'));
  check('sweep: 1d-old search entry survives', !swept.includes('@haftawari/yt-search:v2:q=abc'));
}
{
  // yt-search cap is 50: 60 entries → the 10 OLDEST die.
  const entries = [];
  for (let i = 0; i < 60; i++) entries.push(entry(`@haftawari/yt-search:v2:q=${i}`, (60 - i) * 60_000));
  const doomed = QP.planCapEvictions(entries, NOW);
  check('caps: yt-search excess is exactly 10', doomed.length === 10, `got ${doomed.length}`);
  check(
    'caps: yt-search victims are the oldest',
    doomed.includes('@haftawari/yt-search:v2:q=0') && !doomed.includes('@haftawari/yt-search:v2:q=59'),
  );
}
{
  // channels cap 200: 202 entries — 2 victims; a deep page dies
  // before channel info even when the info is older.
  const entries = [entry('@haftawari/channels:v1:info:UC1', 3 * DAY)];
  entries.push(entry('@haftawari/channels:v1:page:UU1:tokDeep', 1 * 60_000));
  for (let i = 0; i < 200; i++) entries.push(entry(`@haftawari/channels:v1:live:v2:UCx${i}`, 2 * 60_000));
  const doomed = QP.planCapEvictions(entries, NOW);
  check('caps: channels excess is exactly 2', doomed.length === 2, `got ${doomed.length}`);
  check(
    'caps: deep page dies before channel info',
    doomed.includes('@haftawari/channels:v1:page:UU1:tokDeep') &&
      !doomed.includes('@haftawari/channels:v1:info:UC1'),
  );
}
{
  // Tiered prune order + early stop.
  const entries = [
    entry('@haftawari/channels:v1:info:UC1', 60_000, 5000), // tier 5 — last
    entry('@haftawari/yt-uploads:v1:UC1', 60_000, 5000), // tier 3
    entry('@haftawari/yt-search:v2:q=x', 60_000, 5000), // tier 2
    entry('@haftawari/channels:v1:page:UU1:tok9', 60_000, 5000), // tier 1
    entry('@haftawari/yt-search:v2:q=old', 3 * DAY, 5000), // tier 0 (expired)
  ];
  const all = QP.planTieredPrune(entries, NOW, 0);
  check(
    'tiered prune: full order expired → deep page → search → uploads → info',
    JSON.stringify(all) ===
      JSON.stringify([
        '@haftawari/yt-search:v2:q=old',
        '@haftawari/channels:v1:page:UU1:tok9',
        '@haftawari/yt-search:v2:q=x',
        '@haftawari/yt-uploads:v1:UC1',
        '@haftawari/channels:v1:info:UC1',
      ]),
    JSON.stringify(all),
  );
  const some = QP.planTieredPrune(entries, NOW, 6000);
  check(
    'tiered prune: rebuildable tiers freed in full, identity spared while they suffice',
    some.length === 4 && !some.includes('@haftawari/channels:v1:info:UC1'),
    JSON.stringify(some),
  );
  const desperate = QP.planTieredPrune(entries, NOW, 26_000);
  check(
    'tiered prune: identity tier is taken when the write truly needs the room',
    desperate.length === 5 && desperate[4] === '@haftawari/channels:v1:info:UC1',
    JSON.stringify(desperate),
  );
}

// ── Part 2: storage behaviour over the quota stub ───────────────
const envelope = (ageMs, payloadChars = 4000) =>
  JSON.stringify({ fetchedAt: Date.now() - ageMs, value: 'x'.repeat(payloadChars) });
async function seed(key, ageMs, payloadChars) {
  storageData.set(key, envelope(ageMs, payloadChars));
}
{
  storageData.clear();
  // Fill the store to the quota wall with disposable caches:
  // expired deep pages (cheap victims) + FRESH channel info
  // (must survive a small rescue) + a protected key.
  for (let i = 0; i < 10; i++) await seed(`@haftawari/channels:v1:page:UU1:tok${i}`, 3 * DAY, 8000);
  for (let i = 0; i < 9; i++) await seed(`@haftawari/channels:v1:info:UC${i}`, 60_000, 5000);
  storageData.set('hs.localHistory.v1', JSON.stringify([{ youtubeVideoId: 'keepme' }]));
  check('seed: store starts over quota for new writes', totalBytes() > QUOTA_BYTES, `${totalBytes()}B`);

  const ok = await QP.setItemWithQuotaRescue('hs.viewCountPins.v1', JSON.stringify({ a: 1 }));
  check('rescue: protected write lands after tiered prune', ok === true);
  check('rescue: protected history untouched', storageData.has('hs.localHistory.v1'));
  const survivingInfo = [...storageData.keys()].filter((k) => k.includes(':info:')).length;
  check(
    'rescue: fresh channel info survives when lower tiers freed enough',
    survivingInfo === 9,
    `${survivingInfo}/9 info entries remain`,
  );
  const survivingPages = [...storageData.keys()].filter((k) => k.includes(':page:')).length;
  check('rescue: expired deep pages were the victims', survivingPages < 10, `${survivingPages}/10 pages remain`);
}
{
  storageData.clear();
  for (let i = 0; i < 12; i++) storageData.set(`@haftawari/yt-search:v2:q=${i}`, envelope(60_000, 100));
  storageData.set('hs.localHistory.v1', '[]');
  const removed = await QP.pruneDisposableCaches();
  check(
    'prune (default): removes all disposable, keeps protected',
    removed === 12 && storageData.has('hs.localHistory.v1'),
    `removed ${removed}`,
  );
}
{
  storageData.clear();
  for (let i = 0; i < 60; i++) storageData.set(`@haftawari/yt-search:v2:q=${i}`, envelope(60_000, 100));
  const removed = await QP.enforceCacheCaps();
  const remaining = [...storageData.keys()].filter((k) => k.startsWith('@haftawari/yt-search:')).length;
  check('enforceCacheCaps: yt-search brought to its cap of 50', remaining === 50, `removed ${removed}, ${remaining} remain`);
}
{
  storageData.clear();
  storageData.set('@haftawari/channels:v1:info:UCold', envelope(8 * DAY, 100));
  storageData.set('@haftawari/channels:v1:info:UCfresh', envelope(6 * DAY, 100));
  const removed = await QP.sweepExpiredCaches();
  check(
    'app-start sweep: only the past-age entry goes',
    removed === 1 && !storageData.has('@haftawari/channels:v1:info:UCold') && storageData.has('@haftawari/channels:v1:info:UCfresh'),
  );
}

// ── Part 3: server clock ────────────────────────────────────────
process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
const realFetch = globalThis.fetch;
function headFetch(serverMs) {
  return async () => ({
    headers: {
      get: (h) => (h.toLowerCase() === 'date' ? new Date(serverMs).toUTCString() : null),
    },
  });
}
{
  // (a) RPC present: ms-precision sample, clean sync.
  const serverAhead = Date.now() + 60_000;
  rpcImpl = async () => ({ data: new Date(serverAhead).toISOString(), error: null });
  const sample = await sessionServiceModule.getServerNowSample(async () => {
    throw new Error('fetch must not be needed when the RPC answers');
  });
  check('clock: RPC sample is precise', sample !== null && sample.precise === true);
  check('clock: RPC sample carries server ms', sample !== null && Math.abs(sample.ms - serverAhead) < 5);
  const clock = new SC.ServerClock();
  globalThis.fetch = async () => {
    throw new Error('unused');
  };
  await clock.sync();
  check(
    'clock: offset follows the RPC sample',
    clock.isSynced && Math.abs(clock.offsetMilliseconds - 60_000) < 300,
    `offset ${Math.round(clock.offsetMilliseconds)}`,
  );
  check('clock: RPC-backed offset is not degraded', clock.isDegraded === false);
}
{
  // (b) Pre-paste world: RPC 404 → Date-header fallback, degraded.
  rpcImpl = async () => ({ data: null, error: { code: 'PGRST202', message: 'not found' } });
  const serverAhead = Date.now() + 30_000;
  const sample = await sessionServiceModule.getServerNowSample(headFetch(serverAhead));
  check('clock: pre-paste sample falls back to the Date header', sample !== null && sample.precise === false);
  check(
    'clock: Date-header sample within its 1 s resolution',
    sample !== null && Math.abs(sample.ms - serverAhead) < 1100,
  );
  const clock = new SC.ServerClock();
  globalThis.fetch = headFetch(serverAhead);
  await clock.sync();
  check('clock: header-backed offset is marked degraded', clock.isSynced && clock.isDegraded === true);
  check(
    'clock: header-backed offset is sane',
    Math.abs(clock.offsetMilliseconds - 30_000) < 1600,
    `offset ${Math.round(clock.offsetMilliseconds)}`,
  );
}
{
  // (c) Total failure: null samples; a good offset is NEVER zeroed.
  rpcImpl = async () => ({ data: null, error: { code: 'PGRST202', message: 'not found' } });
  const failingFetch = async () => {
    throw new Error('network down');
  };
  const sample = await sessionServiceModule.getServerNowSample(failingFetch);
  check('clock: total failure yields a null sample (not Date.now())', sample === null);
  const oneShot = await sessionServiceModule.getServerNow(failingFetch);
  check(
    'clock: one-shot wrapper keeps its local fallback',
    Math.abs(oneShot - Date.now()) < 1000,
  );
  const clock = new SC.ServerClock();
  rpcImpl = async () => ({ data: new Date(Date.now() + 45_000).toISOString(), error: null });
  globalThis.fetch = failingFetch;
  await clock.sync();
  const goodOffset = clock.offsetMilliseconds;
  check('clock: baseline sync sets the offset', Math.abs(goodOffset - 45_000) < 300, `offset ${Math.round(goodOffset)}`);
  rpcImpl = async () => {
    throw new Error('rpc unreachable');
  };
  await clock.sync();
  check(
    'clock: a sampleless round keeps the last good offset (never zeroes it)',
    clock.offsetMilliseconds === goodOffset,
    `offset ${Math.round(clock.offsetMilliseconds)}`,
  );
  check('clock: a sampleless round marks the clock degraded', clock.isDegraded === true);
}
globalThis.fetch = realFetch;

// ── Part 4: wiring assertions ───────────────────────────────────
{
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  check(
    'wiring: both writeCache helpers enforce caps',
    read('src/features/channels/channelCache.ts').includes('void enforceCacheCaps()') &&
      read('src/features/search/youtubeSearch.ts').includes('void enforceCacheCaps()'),
  );
  check('wiring: App runs the TTL sweep at start', read('App.tsx').includes('void sweepExpiredCaches()'));
  check(
    'wiring: serverClock samples via getServerNowSample only',
    read('src/features/sessions/serverClock.ts').includes('getServerNowSample') &&
      !read('src/features/sessions/serverClock.ts').includes('getServerNow()'),
  );
  check(
    'wiring: sw.js and buildInfo in lockstep at v123',
    read('public/sw.js').includes('haftawari-shell-v123') &&
      read('src/config/buildInfo.ts').includes('haftawari-shell-v123'),
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
