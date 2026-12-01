/**
 * SW v120 flow verification — resumed-video progress rollback.
 *
 * The defect (TV Test re-check of v119): a video resumed at
 * "Left at 3:29" (startSeconds=209) and watched ~35 s to ~4:04
 * persisted only 3:31 after X-close. Fresh from-0 watches saved
 * correctly. The stale writer is the local-history HEALING FILL
 * (fillLocalEntryGaps, SW v112/v119): it computes from a store
 * snapshot, then AWAITS network fetches (the metadata funnel;
 * one Supabase round-trip per hosted gap entry, sequentially),
 * then writes the WHOLE array back — with the snapshot's
 * positions. Any position the playback writers advanced during
 * that span is rolled back when the fill's write lands, and in
 * a slow environment the span covers the whole watch, so the
 * fill's early snapshot (resume + ~2 s) is the LAST write.
 *
 * These checks drive the REAL localHistory module with an
 * in-memory AsyncStorage and DEFERRED metadata/row stubs, so
 * the exact interleaving is deterministic:
 *   fill(snapshot @209) starts -> writer lands 244 -> fill's
 *   fetch resolves -> fill writes.
 * Pre-fix the stored position rolls back to 209; the fix merges
 * the fill onto a FRESH read at write time (the fill owns only
 * blank display fields + missing durations — never positions
 * or watchedAt), so 244 survives and the heal still lands.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');
const reactModule = require('react');

const storageData = new Map();
let historyWriteCount = 0;
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: async (k, v) => {
      if (k === 'hs.localHistory.v1') historyWriteCount += 1;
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

// Deferred metadata + row stubs: the harness decides when the
// fill's network answers land.
let metaDeferred = null;
let rowDeferred = null;
const youtubeStub = {
  fetchVideosMetadata: (ids) =>
    new Promise((resolve) => {
      metaDeferred = { ids, resolve };
    }),
  subscribeToMetadataUpdates: () => () => undefined,
};
const libVideosStub = {
  fetchVideoByRowId: (rowId) =>
    new Promise((resolve) => {
      rowDeferred = { rowId, resolve };
    }),
};

let quotaPruneModule = null;
let localHistoryModule = null;
let historyJournalModule = null;
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (request === 'react') return reactModule;
  if (quotaPruneModule && /(^|\/)lib\/quotaPrune$/.test(request)) return quotaPruneModule;
  if (localHistoryModule && /(^|\/)library\/localHistory$/.test(request)) return localHistoryModule;
  if (historyJournalModule && /historyJournal$/.test(request)) return historyJournalModule;
  if (/(^|\/)lib\/youtube$/.test(request)) return youtubeStub;
  if (/(^|\/)lib\/videos$/.test(request)) return libVideosStub;
  return origLoad.call(this, request, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v120-'));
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
quotaPruneModule = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
historyJournalModule = loadTs('src/features/library/historyJournal.ts', 'historyJournal.js');
localHistoryModule = loadTs('src/features/library/localHistory.ts', 'localHistory.js');
const LH = localHistoryModule;

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}
const HISTORY_KEY = 'hs.localHistory.v1';
const stored = () => JSON.parse(storageData.get(HISTORY_KEY) || '[]');
const entry = (id) => stored().find((e) => e.youtubeVideoId === id);
const tick = () => new Promise((r) => setTimeout(r, 10));

// ═══ A. The rollback interleaving (YouTube gap: duration) ═══════
{
  storageData.clear();
  const VID = 'VHoEai6ZsaI';
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: VID, videoRowId: null, channelTitle: 'Amritvela Trust',
        title: 'Shri Rehras Sahib Ji Path',
        thumbnailUrl: 'https://i.ytimg.com/vi/VHoEai6ZsaI/mqdefault.jpg',
        durationSeconds: null, lastPositionSeconds: 209,
        watchedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
  const snapshot = await LH.fetchLocalHistory();
  const fillPromise = LH.fillLocalEntryGaps(snapshot); // awaits the deferred meta fetch
  await tick();
  check('A fill is in flight (meta fetch pending)', metaDeferred != null, true);
  // The playback writer advances the position while the fill waits.
  await LH.updateLocalWatchProgress(VID, 244, 3720);
  check('A writer landed 244 mid-fill', entry(VID)?.lastPositionSeconds, 244);
  metaDeferred.resolve([
    { youtubeVideoId: VID, title: 'Shri Rehras Sahib Ji Path', thumbnailUrl: 'https://i.ytimg.com/vi/VHoEai6ZsaI/mqdefault.jpg', channelTitle: 'Amritvela Trust', durationSeconds: 3720 },
  ]);
  await fillPromise;
  check('A position SURVIVES the late fill write (no rollback)', entry(VID)?.lastPositionSeconds, 244);
  check('A duration still healed by the fill', entry(VID)?.durationSeconds, 3720);
}

// ═══ B. Hosted gap: sequential row fetch span ═══════════════════
{
  storageData.clear();
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: 'hosted:row-gap-1', videoRowId: 'row-gap-1', channelTitle: null,
        title: '', thumbnailUrl: null, durationSeconds: null, lastPositionSeconds: 30,
        watchedAt: '2026-11-30T08:00:00.000Z',
      },
      {
        youtubeVideoId: 'plainVid0001', videoRowId: null, channelTitle: 'Chan',
        title: 'Plain Video', thumbnailUrl: 'https://i.ytimg.com/vi/plainVid0001/mqdefault.jpg',
        durationSeconds: 500, lastPositionSeconds: 100,
        watchedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
  const snapshot = await LH.fetchLocalHistory();
  const fillPromise = LH.fillLocalEntryGaps(snapshot);
  await tick();
  check('B fill is in flight (row fetch pending)', rowDeferred?.rowId, 'row-gap-1');
  await LH.updateLocalWatchProgress('plainVid0001', 160, 500);
  rowDeferred.resolve({
    id: 'row-gap-1', title: 'Healed Hosted Title', thumbnail_url: null,
    youtube_video_id: null, duration_seconds: 708,
  });
  await fillPromise;
  check('B other entry position SURVIVES the hosted fill', entry('plainVid0001')?.lastPositionSeconds, 160);
  check('B hosted entry healed (title)', entry('hosted:row-gap-1')?.title, 'Healed Hosted Title');
  check('B hosted entry healed (duration)', entry('hosted:row-gap-1')?.durationSeconds, 708);
  check('B hosted entry position untouched', entry('hosted:row-gap-1')?.lastPositionSeconds, 30);
}

// ═══ C. Deletion during the fill span stays deleted ═════════════
{
  storageData.clear();
  const VID = 'VHoEai6ZsaI';
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: VID, videoRowId: null, channelTitle: 'Amritvela Trust',
        title: 'Shri Rehras Sahib Ji Path', thumbnailUrl: 'https://i.ytimg.com/vi/VHoEai6ZsaI/mqdefault.jpg',
        durationSeconds: null, lastPositionSeconds: 209, watchedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        youtubeVideoId: 'doomedVid001', videoRowId: null, channelTitle: 'Chan',
        title: 'Doomed', thumbnailUrl: null, durationSeconds: 300, lastPositionSeconds: 10,
        watchedAt: '2026-11-30T07:00:00.000Z',
      },
    ]),
  );
  const snapshot = await LH.fetchLocalHistory();
  const fillPromise = LH.fillLocalEntryGaps(snapshot);
  await tick();
  await LH.removeLocalHistoryEntry('doomedVid001');
  metaDeferred.resolve([
    { youtubeVideoId: VID, title: 'Shri Rehras Sahib Ji Path', thumbnailUrl: 'https://i.ytimg.com/vi/VHoEai6ZsaI/mqdefault.jpg', channelTitle: 'Amritvela Trust', durationSeconds: 3720 },
  ]);
  await fillPromise;
  check('C deleted entry stays deleted after the fill lands', entry('doomedVid001') === undefined, true);
  check('C surviving entry position preserved', entry(VID)?.lastPositionSeconds, 209);
  check('C surviving entry duration healed', entry(VID)?.durationSeconds, 3720);
}

// ═══ D. v119 healing behaviour unchanged (no concurrency) ═══════
{
  storageData.clear();
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: 'joex4bRlx-w', videoRowId: null, channelTitle: null,
        title: '', thumbnailUrl: null, durationSeconds: 1212, lastPositionSeconds: 549,
        watchedAt: '2026-11-30T12:00:00.000Z',
      },
    ]),
  );
  const snapshot = await LH.fetchLocalHistory();
  const fillPromise = LH.fillLocalEntryGaps(snapshot);
  await tick();
  metaDeferred.resolve([
    { youtubeVideoId: 'joex4bRlx-w', title: 'Shri Kirtan Sohila | Amritvela Trust', thumbnailUrl: 'https://i.ytimg.com/vi/joex4bRlx-w/maxresdefault.jpg', channelTitle: 'Amritvela Trust', durationSeconds: 1212 },
  ]);
  const filled = await fillPromise;
  check('D blank title healed', entry('joex4bRlx-w')?.title, 'Shri Kirtan Sohila | Amritvela Trust');
  check('D blank thumbnail healed', entry('joex4bRlx-w')?.thumbnailUrl, 'https://i.ytimg.com/vi/joex4bRlx-w/maxresdefault.jpg');
  check('D position preserved by the heal', entry('joex4bRlx-w')?.lastPositionSeconds, 549);
  check('D returned array carries the heal', filled.find((e) => e.youtubeVideoId === 'joex4bRlx-w')?.title, 'Shri Kirtan Sohila | Amritvela Trust');
}

// ═══ E. A fill with nothing to heal writes nothing ══════════════
{
  storageData.clear();
  historyWriteCount = 0;
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: 'completeVid1', videoRowId: null, channelTitle: 'Chan',
        title: 'Complete', thumbnailUrl: 'https://i.ytimg.com/vi/completeVid1/mqdefault.jpg',
        durationSeconds: 600, lastPositionSeconds: 42, watchedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
  const snapshot = await LH.fetchLocalHistory();
  await LH.fillLocalEntryGaps(snapshot);
  check('E no-gap fill performs no store write', historyWriteCount, 0);
}

console.log(`\nverify-v120-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
