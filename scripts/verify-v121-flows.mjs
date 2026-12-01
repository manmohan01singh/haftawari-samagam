/**
 * SW v121 flow verification — resumed-video progress, third act.
 *
 * The defect (TV Test re-check of v120, aged profile): a video
 * resumed at "Left at 3:31" (startSeconds=211) and watched to
 * ≈4:06 persisted "Left at 0:06" after X-close; mid-dock, /you
 * already showed 0:01 while /history still showed 4:01. The
 * writers of the ~0 values are the paths that read a DIFFERENT,
 * not-yet-seeked player instance: the Watch rescue player whose
 * own seek never landed in the slow environment (its clock sits
 * at ~0 — its history feed and its blur hand-back both report
 * ~0–6), trusted by the host's hand-back seek/flush and by the
 * plain position writers. Every one of those writes funnels
 * through writeHistoryProgressForItem, and the local store's
 * read-modify-write cycles could additionally interleave.
 *
 * The v121 fix set, exercised here against the REAL modules:
 *   A. the funnel's RESUME FLOOR — a write below
 *      startSeconds − 2 for a deliberately resumed item is
 *      dropped at the funnel, for BOTH stores;
 *   B. recordLocalWatch's merge takes the fresh store's
 *      position when it is further along (a restamp never
 *      moves progress backwards);
 *   C. all local-history RMW cycles are serialized, so writes
 *      land in issue order even when a write is slow (quota
 *      prune + retry on a full store);
 *   D. the v120 healing-fill behaviour is unchanged.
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

const HISTORY_KEY = 'hs.localHistory.v1';
const storageData = new Map();
// One-shot slow write: the next history setItem pends until
// released — the aged profile's prune+retry write latency.
let slowSet = null;
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: async (k, v) => {
      if (k === HISTORY_KEY && slowSet) {
        const gate = slowSet;
        slowSet = null;
        await gate;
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

// Account-store stub (lib/videos): records every call and keeps
// an in-memory position map, mirroring the real module's
// update semantics (ensure creates, update overwrites).
const accountPositions = new Map();
const accountCalls = [];
const libVideosStub = {
  // Real signatures: recordWatchHistory(userId, videoRowId,
  // channelLine) carries no position (the real upsert preserves
  // the stored one); ensureWatchHistory(userId, videoRowId,
  // channelLine, position); updateWatchHistoryPosition(userId,
  // videoRowId, position).
  recordWatchHistory: async (userId, videoRowId) => {
    accountCalls.push(['record', videoRowId, null]);
    if (!accountPositions.has(videoRowId)) accountPositions.set(videoRowId, null);
  },
  updateWatchHistoryPosition: async (userId, videoRowId, pos) => {
    accountCalls.push(['update', videoRowId, pos]);
    accountPositions.set(videoRowId, pos);
  },
  ensureWatchHistory: async (userId, videoRowId, _channelLine, pos) => {
    accountCalls.push(['ensure', videoRowId, pos]);
    accountPositions.set(videoRowId, pos);
  },
  fetchVideoByRowId: async () => null,
};
let metaDeferred = null;
const youtubeStub = {
  fetchVideosMetadata: (ids) =>
    new Promise((resolve) => {
      metaDeferred = { ids, resolve };
    }),
  subscribeToMetadataUpdates: () => () => undefined,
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

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v121-'));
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
const HW = loadTs('src/features/playback/historyWrite.ts', 'historyWrite.js');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}
const stored = () => JSON.parse(storageData.get(HISTORY_KEY) || '[]');
const entry = (id) => stored().find((e) => e.youtubeVideoId === id);
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const BABA = 'FPJBqxG8Djw';
const seedBaba = (pos) =>
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: BABA, videoRowId: 'row-baba', channelTitle: 'Bhai Gursharan Singh Ji',
        title: 'Baba Budha Ji Katha', thumbnailUrl: 'https://i.ytimg.com/vi/FPJBqxG8Djw/mqdefault.jpg',
        durationSeconds: 3600, lastPositionSeconds: pos, watchedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
const resumedItem = {
  key: 'k-baba', kind: 'youtube', youtubeVideoId: BABA, videoRowId: 'row-baba',
  title: 'Baba Budha Ji Katha', thumbnailUrl: 'https://i.ytimg.com/vi/FPJBqxG8Djw/mqdefault.jpg',
  channelTitle: 'Bhai Gursharan Singh Ji', durationSeconds: 3600,
  sessionId: null, sessionLive: false, startSeconds: 211,
};

// ═══ A. The funnel resume floor (local store) ═══════════════════
{
  storageData.clear();
  seedBaba(211);
  // The rescue feed's first ensure (its clock at ~6 s, its seek
  // never landed) — pre-fix this overwrote 211 with 6.
  await HW.writeHistoryProgressForItem(resumedItem, 6, null);
  check('A below-floor ensure dropped (211 kept)', entry(BABA)?.lastPositionSeconds, 211);
  // The hand-back flush shape (~1 s).
  await HW.writeHistoryProgressForItem(resumedItem, 1, null);
  check('A below-floor hand-back dropped (211 kept)', entry(BABA)?.lastPositionSeconds, 211);
  // Just under the floor (startSeconds − 2 = 209).
  await HW.writeHistoryProgressForItem(resumedItem, 205, null);
  check('A write at 205 (< floor 209) dropped', entry(BABA)?.lastPositionSeconds, 211);
  // A real advance past the resume point lands.
  await HW.writeHistoryProgressForItem(resumedItem, 246, null);
  check('A genuine advance lands (246)', entry(BABA)?.lastPositionSeconds, 246);
}

// ═══ B. The funnel resume floor (account store) ═════════════════
{
  accountCalls.length = 0;
  accountPositions.clear();
  accountPositions.set('row-baba', 211);
  await HW.writeHistoryProgressForItem(resumedItem, 6, 'user-1');
  check('B below-floor write makes NO account call', accountCalls.length, 0);
  check('B account position untouched', accountPositions.get('row-baba'), 211);
  await HW.writeHistoryProgressForItem(resumedItem, 250, 'user-1');
  check('B genuine advance reaches the account store', accountPositions.get('row-baba'), 250);
}

// ═══ C. No resume point → behaviour unchanged ═══════════════════
{
  storageData.clear();
  const freshItem = { ...resumedItem, youtubeVideoId: 'freshVid001', videoRowId: null, startSeconds: undefined };
  await HW.writeHistoryProgressForItem(freshItem, 6, null);
  check('C fresh from-0 create still lands at 6', entry('freshVid001')?.lastPositionSeconds, 6);
  await HW.writeHistoryProgressForItem(freshItem, 3, null);
  check('C below-5 update path still works (3)', entry('freshVid001')?.lastPositionSeconds, 3);
}

// ═══ D. Restamp never moves progress backwards (Fix C) ══════════
{
  storageData.clear();
  seedBaba(211);
  await LH.recordLocalWatch({
    youtubeVideoId: BABA, videoRowId: 'row-baba', title: 'Baba Budha Ji Katha',
    thumbnailUrl: null, channelTitle: null, durationSeconds: null, lastPositionSeconds: 100,
  });
  check('D restamp with a stale 100 keeps 211', entry(BABA)?.lastPositionSeconds, 211);
  // Concurrent restamp + writer: the writer's 244 must survive
  // whichever order the cycles resolve in.
  const p1 = LH.recordLocalWatch({
    youtubeVideoId: BABA, videoRowId: 'row-baba', title: 'Baba Budha Ji Katha',
    thumbnailUrl: null, channelTitle: null, durationSeconds: null, lastPositionSeconds: null,
  });
  const p2 = LH.updateLocalWatchProgress(BABA, 244, 3600);
  await Promise.all([p1, p2]);
  check('D concurrent restamp + writer keeps 244', entry(BABA)?.lastPositionSeconds, 244);
}

// ═══ E. Serialization under a slow write (Fix D) ════════════════
{
  storageData.clear();
  seedBaba(211);
  let release;
  slowSet = new Promise((r) => {
    release = r;
  });
  const w = LH.updateLocalWatchProgress(BABA, 244, 3600); // its write pends
  await tick(30);
  const r = LH.recordLocalWatch({
    youtubeVideoId: BABA, videoRowId: 'row-baba', title: 'Baba Budha Ji Katha',
    thumbnailUrl: null, channelTitle: null, durationSeconds: null, lastPositionSeconds: null,
  });
  await tick(30);
  release();
  await Promise.all([w, r]);
  check('E restamp issued during a slow write still ends at 244', entry(BABA)?.lastPositionSeconds, 244);
}

// ═══ F. v120 healing fill unchanged ═════════════════════════════
{
  storageData.clear();
  storageData.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: BABA, videoRowId: null, channelTitle: 'Bhai Gursharan Singh Ji',
        title: 'Baba Budha Ji Katha', thumbnailUrl: 'https://i.ytimg.com/vi/FPJBqxG8Djw/mqdefault.jpg',
        durationSeconds: null, lastPositionSeconds: 211, watchedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
  const snapshot = await LH.fetchLocalHistory();
  const fillPromise = LH.fillLocalEntryGaps(snapshot);
  await tick();
  check('F fill is in flight (meta fetch pending)', metaDeferred != null, true);
  await LH.updateLocalWatchProgress(BABA, 246, null);
  metaDeferred.resolve([
    { youtubeVideoId: BABA, title: 'Baba Budha Ji Katha', thumbnailUrl: 'https://i.ytimg.com/vi/FPJBqxG8Djw/mqdefault.jpg', channelTitle: 'Bhai Gursharan Singh Ji', durationSeconds: 3600 },
  ]);
  await fillPromise;
  check('F position survives the late fill write', entry(BABA)?.lastPositionSeconds, 246);
  check('F duration still healed by the fill', entry(BABA)?.durationSeconds, 3600);
}

// ═══ G. Live-session exclusion unchanged ════════════════════════
{
  storageData.clear();
  accountCalls.length = 0;
  const liveItem = { ...resumedItem, sessionId: 'sess-1', sessionLive: true, startSeconds: undefined };
  await HW.writeHistoryProgressForItem(liveItem, 300, 'user-1');
  check('G live session writes nothing locally', stored().length, 0);
  check('G live session writes nothing to the account', accountCalls.length, 0);
}

// ═══ H. Record-on-open preserves the stored position ════════════
{
  storageData.clear();
  seedBaba(211);
  await HW.recordHistoryForItem(resumedItem, null);
  check('H record-on-open keeps 211', entry(BABA)?.lastPositionSeconds, 211);
  check('H record-on-open moves the entry to the front', stored()[0]?.youtubeVideoId, BABA);
}

console.log(`\nverify-v121-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
