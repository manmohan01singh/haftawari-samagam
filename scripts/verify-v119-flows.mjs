/**
 * SW v119 flow verification — TV Test re-check v117 remainders.
 *
 *   1. Item 1  — History CREATE in an aged (quota-full) profile:
 *      a create write that GROWS hs.localHistory.v1 throws
 *      QuotaExceededError in the browser while same-size update
 *      rewrites still land. The write path must prune the
 *      disposable caches and retry (setItemWithQuotaRescue).
 *   2. Item 1b — a re-record with a provisional blank snapshot
 *      (title '', thumbnail null) must NOT strip a stored
 *      entry's display fields; the create paths must not
 *      manufacture blank entries at all.
 *   3. Item 2  — view-count pins: synchronous web seed, cap 5000
 *      with LRU touch (a displayed video's floor survives the
 *      learning storm), and the load completion notifies every
 *      merged pin id (not only funnel-raised ones).
 *
 * Real project modules, in-memory AsyncStorage with a browser-
 * faithful quota model (a write throws when the RESULTING total
 * exceeds the budget — same-size rewrites pass, grows fail),
 * stubbed fetch. Zero live calls.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.EXPO_PUBLIC_YOUTUBE_API_KEYS = 'test-key-1,test-key-2';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');
const reactModule = require('react');
const zustandModule = require('zustand');

const storageData = new Map();
let storageBudget = Number.POSITIVE_INFINITY;
function storageTotal() {
  let n = 0;
  for (const [k, v] of storageData) n += k.length + String(v).length;
  return n;
}
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: async (k, v) => {
      const next =
        storageTotal() -
        (storageData.has(k) ? k.length + String(storageData.get(k)).length : 0) +
        k.length +
        String(v).length;
      if (next > storageBudget) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      storageData.set(k, String(v));
    },
    removeItem: async (k) => void storageData.delete(k),
    getAllKeys: async () => [...storageData.keys()],
    multiRemove: async (keys) => {
      for (const k of keys) storageData.delete(k);
    },
  },
};
const rnStub = { Platform: { OS: 'web' } };

// A synchronous localStorage holding the pin seed — set BEFORE
// lib/youtube loads so its module-init sync seed is exercised.
const syncPinsSeed = JSON.stringify({ syncSeededId1: 424242 });
globalThis.localStorage = {
  getItem: (k) => (k === 'hs.viewCountPins.v1' ? syncPinsSeed : null),
  setItem: () => undefined,
  removeItem: () => undefined,
};

const accountCalls = [];
const libVideosStub = {
  recordWatchHistory: async (...a) => void accountCalls.push(['record', ...a]),
  ensureWatchHistory: async (...a) => void accountCalls.push(['ensure', ...a]),
  updateWatchHistoryPosition: async (...a) => void accountCalls.push(['pos', ...a]),
  fetchVideoByRowId: async (rowId) =>
    rowId === 'row-blank-hosted'
      ? {
          id: rowId,
          title: 'Healed Hosted Title',
          thumbnail_url: null,
          youtube_video_id: null,
          duration_seconds: 708,
        }
      : null,
};
const presenterStub = { presenterKeyForVideo: () => 'presenter' };

let formatModule = null;
let ytKeysModule = null;
let ytModule = null;
let quotaPruneModule = null;
let localHistoryModule = null;
let historyJournalModule = null;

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
Module._load = function (request, ...rest) {
  if (/(^|\/)catalogueDb$/.test(request)) return catalogueDbStub;
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (request === 'zustand') return zustandModule;
  if (request === 'react') return reactModule;
  if (formatModule && /(^|\/)lib\/format$/.test(request)) return formatModule;
  if (ytModule && /(^|\/)lib\/youtube$/.test(request)) return ytModule;
  if (ytKeysModule && /(^|\/)lib\/youtubeKeys$/.test(request)) return ytKeysModule;
  if (quotaPruneModule && /(^|\/)lib\/quotaPrune$/.test(request)) return quotaPruneModule;
  if (localHistoryModule && /(^|\/)library\/localHistory$/.test(request)) return localHistoryModule;
  if (historyJournalModule && /historyJournal$/.test(request)) return historyJournalModule;
  if (/(^|\/)lib\/videos$/.test(request)) return libVideosStub;
  if (/(^|\/)channel\/presenter$/.test(request)) return presenterStub;
  return origLoad.call(this, request, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v119-'));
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
// Item 2 setup: lib/youtube kicks its pin load AT MODULE INIT, so
// the persisted pin store must be seeded before the module loads
// (the watched video + 4998 fillers = a store at the old cap's
// edge), and the metadata subscriber must be registered before
// the load's completion notification fires.
const seededPins = { watchedVid001: 999999 };
for (let i = 0; i < 4998; i += 1) seededPins[`filler${String(i).padStart(4, '0')}`] = 100 + i;
storageData.set('hs.viewCountPins.v1', JSON.stringify(seededPins));
ytModule = loadTs('src/lib/youtube.ts', 'youtube.js');
const pinNotified = [];
ytModule.subscribeToMetadataUpdates((ids) => pinNotified.push(...ids));
historyJournalModule = loadTs('src/features/library/historyJournal.ts', 'historyJournal.js');
localHistoryModule = loadTs('src/features/library/localHistory.ts', 'localHistory.js');
const historyWrite = loadTs('src/features/playback/historyWrite.ts', 'historyWrite.js');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HISTORY_KEY = 'hs.localHistory.v1';

// ═══ 1. Item 1 — quota-full create lands via the rescue ══════════
{
  storageData.clear();
  storageBudget = Number.POSITIVE_INFINITY;
  // An aged profile: a small legacy history store + big caches.
  const legacy = [
    {
      youtubeVideoId: 'VHoEai6ZsaI',
      videoRowId: null,
      channelTitle: 'Amritvela Trust',
      title: 'Shri Rehras Saheb Ji Path by Mata Ji | Amritvela Trust',
      thumbnailUrl: 'https://i.ytimg.com/vi/VHoEai6ZsaI/maxresdefault.jpg',
      durationSeconds: 1268,
      lastPositionSeconds: 124,
      watchedAt: '2026-11-30T10:00:00.000Z',
    },
  ];
  storageData.set(HISTORY_KEY, JSON.stringify(legacy));
  storageData.set('@haftawari/yt-uploads:v1:UCbigchannel', 'x'.repeat(4000));
  storageData.set('@haftawari/channels:v1:uploads:UCbigchannel:0', 'y'.repeat(4000));
  storageData.set('@haftawari/yt-search:v2:sukhmani', 'z'.repeat(2000));
  // Budget: exactly the current total — any GROWING write fails,
  // same-size rewrites pass (the browser semantics observed).
  storageBudget = storageTotal();

  // The plain setItem path (pre-v119 behaviour) must fail here:
  let plainFailed = false;
  try {
    await asyncStorageStub.default.setItem(
      HISTORY_KEY,
      JSON.stringify([...legacy, { youtubeVideoId: 'newVideo0001' }]),
    );
  } catch {
    plainFailed = true;
  }
  check('1 growing write throws at quota (pre-fix failure reproduced)', plainFailed, true);

  // The v119 create path: recordLocalWatch for a NEW video.
  await localHistoryModule.recordLocalWatch({
    youtubeVideoId: 'joex4bRlx-w',
    videoRowId: null,
    channelTitle: 'Amritvela TV',
    title: 'Shri Kirtan Sohila | Amritvela Trust',
    thumbnailUrl: 'https://i.ytimg.com/vi/joex4bRlx-w/maxresdefault.jpg',
    durationSeconds: 1212,
  });
  const raw = storageData.get(HISTORY_KEY);
  const stored = raw ? JSON.parse(raw) : [];
  check('1 create lands in the quota-full store', stored.some((e) => e.youtubeVideoId === 'joex4bRlx-w'), true);
  check('1 legacy entry preserved by the rescue write', stored.some((e) => e.youtubeVideoId === 'VHoEai6ZsaI'), true);
  check('1 disposable uploads cache was pruned', storageData.has('@haftawari/yt-uploads:v1:UCbigchannel'), false);
  check('1 disposable channel cache was pruned', storageData.has('@haftawari/channels:v1:uploads:UCbigchannel:0'), false);
  check('1 disposable search cache was pruned', storageData.has('@haftawari/yt-search:v2:sukhmani'), false);

  // The rescue reports failure honestly when nothing is prunable
  // and the store stays over budget.
  storageBudget = 10;
  const rescued = await quotaPruneModule.setItemWithQuotaRescue('some.key', 'x'.repeat(100));
  check('1 rescue returns false when the write truly cannot land', rescued, false);
  storageBudget = Number.POSITIVE_INFINITY;
}

// ═══ 2. Item 1b — blank snapshots never strip display fields ═════
{
  storageData.clear();
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: 'babaBudha001',
        videoRowId: null,
        channelTitle: 'Bhai Gursharan Singh Ji',
        title: 'Baba Budha Ji — full title',
        thumbnailUrl: 'https://i.ytimg.com/vi/babaBudha001/maxresdefault.jpg',
        durationSeconds: 3600,
        lastPositionSeconds: 156,
        watchedAt: '2026-11-30T09:00:00.000Z',
      },
    ]),
  );
  // The provisional bare-id restamp that blanked the card in the
  // v117 re-check (title '', thumbnail/channel null).
  await localHistoryModule.recordLocalWatch({
    youtubeVideoId: 'babaBudha001',
    videoRowId: null,
    channelTitle: null,
    title: '',
    thumbnailUrl: null,
    durationSeconds: null,
    lastPositionSeconds: 209,
  });
  let entries = await localHistoryModule.fetchLocalHistory();
  const baba = entries.find((e) => e.youtubeVideoId === 'babaBudha001');
  check('2 blank restamp preserves the stored title', baba?.title, 'Baba Budha Ji — full title');
  check('2 blank restamp preserves the thumbnail', baba?.thumbnailUrl, 'https://i.ytimg.com/vi/babaBudha001/maxresdefault.jpg');
  check('2 blank restamp preserves the channel', baba?.channelTitle, 'Bhai Gursharan Singh Ji');
  check('2 blank restamp still advances the position', baba?.lastPositionSeconds, 209);
  check('2 blank restamp still preserves the duration', baba?.durationSeconds, 3600);

  // A REAL restamp still wins over the stored fields.
  await localHistoryModule.recordLocalWatch({
    youtubeVideoId: 'babaBudha001',
    videoRowId: null,
    channelTitle: 'New Channel',
    title: 'New Real Title',
    thumbnailUrl: 'https://i.ytimg.com/vi/babaBudha001/hqdefault.jpg',
    durationSeconds: 3600,
  });
  entries = await localHistoryModule.fetchLocalHistory();
  const baba2 = entries.find((e) => e.youtubeVideoId === 'babaBudha001');
  check('2 real restamp replaces the title', baba2?.title, 'New Real Title');
  check('2 real restamp replaces the thumbnail', baba2?.thumbnailUrl, 'https://i.ytimg.com/vi/babaBudha001/hqdefault.jpg');

  // The create paths refuse to manufacture blank entries.
  const untitled = {
    key: 'blankVideo001',
    kind: 'youtube',
    youtubeVideoId: 'blankVideo001',
    videoRowId: null,
    title: '',
    channelLine: '',
    thumbnailUrl: null,
  };
  await historyWrite.recordHistoryForItem(untitled, null);
  entries = await localHistoryModule.fetchLocalHistory();
  check('2 recordHistoryForItem(untitled) creates nothing', entries.some((e) => e.youtubeVideoId === 'blankVideo001'), false);
  await historyWrite.writeHistoryProgressForItem(untitled, 30, null, 600);
  entries = await localHistoryModule.fetchLocalHistory();
  check('2 progress ensure(untitled, 30s) creates nothing', entries.some((e) => e.youtubeVideoId === 'blankVideo001'), false);
  const titled = { ...untitled, title: 'Now Titled', channelLine: 'Some Channel', thumbnailUrl: 'https://example.com/t.jpg' };
  await historyWrite.writeHistoryProgressForItem(titled, 30, null, 600);
  entries = await localHistoryModule.fetchLocalHistory();
  check('2 progress ensure(titled, 30s) creates the entry', entries.some((e) => e.youtubeVideoId === 'blankVideo001'), true);

  // Source wiring: the host defers untitled opens; the fill heals.
  const hostSrc = fs.readFileSync(path.join(repoRoot, 'src/components/video/PlaybackHost.tsx'), 'utf8');
  check('2 PlaybackHost defers the open record until the title lands',
    /item\.title\.trim\(\)\.length === 0\) return;/.test(hostSrc), true);
  const lhSrc = fs.readFileSync(path.join(repoRoot, 'src/features/library/localHistory.ts'), 'utf8');
  check('2 localHistory writes route through the quota rescue', /setItemWithQuotaRescue\(STORAGE_KEY/.test(lhSrc), true);
  check('2 healing fill covers blank display fields', /fillLocalEntryGaps/.test(lhSrc) && /needsDisplayFill/.test(lhSrc), true);
}

// ═══ 3. Item 2 — sync seed, pin cap, LRU touch, load notify ═════
{
  // The synchronous web seed (globalThis.localStorage, set before
  // the module loaded) must be readable with no await at all.
  check('3 pin floor readable synchronously after module load (web seed)',
    ytModule.pinnedViewCount('syncSeededId1'), 424242);
  // The module-init load has completed by now (sections 1–2
  // awaited plenty): its completion must have notified the
  // watched pin's id even though the funnel holds no copy of it
  // (the subscriber was registered right after the module load).
  await sleep(20);
  check('3 load completion notifies a pin id with no funnel copy', pinNotified.includes('watchedVid001'), true);
  check('3 seeded pin floor reads back', ytModule.pinnedViewCount('watchedVid001'), 999999);

  // LRU: reading the watched pin makes it newest; two fresh
  // learns then evict the OLDEST fillers, never the watched one.
  ytModule.noteVideosMetadataAt(
    [
      { youtubeVideoId: 'freshLearn001', viewCount: 5 },
      { youtubeVideoId: 'freshLearn002', viewCount: 6 },
    ],
    Date.now(),
  );
  await sleep(20);
  check('3 watched pin survives fresh learns (LRU touch)', ytModule.pinnedViewCount('watchedVid001'), 999999);
  const rawPins = JSON.parse(storageData.get('hs.viewCountPins.v1') ?? '{}');
  check('3 persisted pin store stays within the cap', Object.keys(rawPins).length <= 5000, true);
  check('3 persisted store still holds the watched pin', rawPins.watchedVid001, 999999);

  const ytSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/youtube.ts'), 'utf8');
  check('3 pin cap is 5000', /VIEW_COUNT_PINS_MAX = 5000/.test(ytSrc), true);
  check('3 pin persistence routes through the quota rescue', /setItemWithQuotaRescue\(VIEW_COUNT_PINS_KEY/.test(ytSrc), true);
}

console.log(`\nverify-v119-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
