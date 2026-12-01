/**
 * History round 3 flow verification — the flaky durable
 * close-save (TV Test re-check of SW v121, aged profile).
 *
 * The defect: flow 1 — resumed at 0:37, watched to ≈1:25 (both
 * surfaces showed 1:25 while the mini was alive), X-close,
 * reload → both surfaces show 0:40. Flow 2, minutes later in
 * the same profile, kept everything. An early write lands;
 * later writes SOMETIMES never reach the store before the
 * page context is torn down. Real-browser aged-condition runs
 * (7 completed: quota-edge storage, CPU 4x, ~1000 ms latency,
 * backgrounded-tab variant, prompt reload) did NOT reproduce
 * the loss on v121 — in a healthy renderer every chain link
 * is microtask-fast and the close flush lands within ~0.5 s.
 * The loss needs the renderer's final moments cut short
 * (freeze/kill at teardown, the automation stack's lifecycle),
 * which is exactly what these deterministic failure-injection
 * scenarios model against the REAL modules:
 *
 *   S1 teardown drop — writes are slow (600 ms each, the aged
 *      prune-latency analogue); the host fires its ticks and
 *      its close flush fire-and-forget, then the page DIES
 *      (pending storage promises never settle). On next boot
 *      the final position must still be recoverable.
 *   S2 failed write treated as persisted — every durable
 *      write throws (quota, nothing disposable left to
 *      prune). v121's impls ignore writeAll's boolean, so no
 *      retry is ever scheduled and the value is silently
 *      lost. The fix must surface the truth on read and land
 *      it durably once storage heals.
 *   S3 backlog bound — 10 ticks + a close flush burst-fired
 *      against 250 ms writes: v121 enqueues one serialized
 *      link per call (11 slow links between the close value
 *      and the store). The fix coalesces queued position
 *      writes so the close value is never more than a couple
 *      of links from the head.
 *   S4 regression spot-checks (must pass on BOTH): resume
 *      floor, fresh from-0 create, live-session exclusion.
 *
 * This gate (SW v126) runs against this repo's src/. The
 * same scenarios run against the PRISTINE v121 modules (the
 * round-3 scratch harness, ~/workspace/h3) fail S1, S2 (x2)
 * and S3 — 7 passed, 4 failed — proving each mechanism
 * against the code v121 shipped; they pass 11/11 here.
 *
 * Run: node scripts/verify-v126-flows.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = process.env.REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const ts = require('typescript');
const reactModule = require('react');

const HISTORY_KEY = 'hs.localHistory.v1';
const JOURNAL_KEY = 'hs.localHistory.journal.v1';

// ── One shared backing store, two faces ──────────────────────
// On web, AsyncStorage IS window.localStorage (same data), so
// the harness models exactly that: a synchronous localStorage
// face (with a hard quota) and the AsyncStorage promise face
// over it, with injectable latency / hang / failure.
const backing = new Map();
let quotaChars = Infinity;
const totalChars = () => {
  let n = 0;
  for (const [k, v] of backing) n += k.length + v.length;
  return n;
};
const syncStorage = {
  getItem: (k) => (backing.has(k) ? backing.get(k) : null),
  setItem: (k, v) => {
    const val = String(v);
    const prev = backing.has(k) ? k.length + backing.get(k).length : 0;
    if (totalChars() - prev + k.length + val.length > quotaChars) {
      const err = new Error('quota exceeded');
      err.name = 'QuotaExceededError';
      throw err;
    }
    backing.set(k, val);
  },
  removeItem: (k) => void backing.delete(k),
  key: (i) => [...backing.keys()][i] ?? null,
  get length() {
    return backing.size;
  },
};
globalThis.window = { localStorage: syncStorage };

let writeLatencyMs = 0;
let hangWrites = false;
let failWrites = false;
let historySetCalls = 0;
const asyncStorageStub = {
  __esModule: true,
  default: {
    getItem: async (k) => syncStorage.getItem(k),
    setItem: async (k, v) => {
      if (k === HISTORY_KEY) historySetCalls += 1;
      if (hangWrites) return new Promise(() => undefined);
      if (writeLatencyMs > 0) await new Promise((r) => setTimeout(r, writeLatencyMs));
      if (failWrites) {
        const err = new Error('quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      syncStorage.setItem(k, v);
    },
    removeItem: async (k) => syncStorage.removeItem(k),
    getAllKeys: async () => [...backing.keys()],
    multiRemove: async (keys) => {
      for (const k of keys) backing.delete(k);
    },
  },
};
const rnStub = { Platform: { OS: 'web' } };
const libVideosStub = {
  recordWatchHistory: async () => undefined,
  updateWatchHistoryPosition: async () => undefined,
  ensureWatchHistory: async () => undefined,
  fetchVideoByRowId: async () => null,
};
const youtubeStub = {
  fetchVideosMetadata: async () => [],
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
  if (historyJournalModule && /(^|\/)library\/historyJournal$/.test(request)) return historyJournalModule;
  if (/(^|\/)lib\/youtube$/.test(request)) return youtubeStub;
  if (/(^|\/)lib\/videos$/.test(request)) return libVideosStub;
  return origLoad.call(this, request, ...rest);
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v126-'));
function loadTs(absPath, outName) {
  const source = fs.readFileSync(absPath, 'utf8');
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
const srcPath = (rel) => path.join(repoRoot, rel);
quotaPruneModule = loadTs(srcPath('src/lib/quotaPrune.ts'), 'quotaPrune.js');
try {
  historyJournalModule = loadTs(srcPath('src/features/library/historyJournal.ts'), 'historyJournal.js');
} catch {
  historyJournalModule = null; // pristine v121 has no journal module
}
// Fresh module instances per scenario: a page death + reboot
// (S1) means a NEW module registry over the SAME storage —
// the serialized write chain is module state and must reset
// with the "page", or S1's hung link would poison every
// later scenario in this process.
function loadModules() {
  for (const f of ['localHistory.js', 'historyWrite.js']) {
    delete require.cache[path.join(outDir, f)];
  }
  localHistoryModule = loadTs(srcPath('src/features/library/localHistory.ts'), 'localHistory.js');
  const HW = loadTs(srcPath('src/features/playback/historyWrite.ts'), 'historyWrite.js');
  return { LH: localHistoryModule, HW };
}

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}
const stored = () => JSON.parse(backing.get(HISTORY_KEY) || '[]');
const entry = (id) => stored().find((e) => e.youtubeVideoId === id);
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const BABA = 'FPJBqxG8Djw';
const seedBaba = (pos) =>
  backing.set(
    HISTORY_KEY,
    JSON.stringify([
      {
        youtubeVideoId: BABA, videoRowId: null, channelTitle: 'Bhai Gursharan Singh Ji',
        title: 'Baba Budha Ji Katha', thumbnailUrl: 'https://i.ytimg.com/vi/FPJBqxG8Djw/mqdefault.jpg',
        durationSeconds: 3600, lastPositionSeconds: pos, watchedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
const resumedItem = {
  key: 'k-baba', kind: 'youtube', youtubeVideoId: BABA, videoRowId: null,
  title: 'Baba Budha Ji Katha', thumbnailUrl: 'https://i.ytimg.com/vi/FPJBqxG8Djw/mqdefault.jpg',
  channelLine: 'Bhai Gursharan Singh Ji', sessionId: null, sessionLive: false, startSeconds: 37,
};
function reset() {
  backing.clear();
  quotaChars = Infinity;
  writeLatencyMs = 0;
  hangWrites = false;
  failWrites = false;
  historySetCalls = 0;
}

// ═══ S1. Teardown drop: slow writes, page dies mid-drain ════
{
  const { LH, HW } = loadModules();
  reset();
  seedBaba(37);
  writeLatencyMs = 600;
  // The host's shape: interval ticks + the close flush, all
  // fire-and-forget.
  for (const p of [47, 57, 67, 77]) void HW.writeHistoryProgressForItem(resumedItem, p, null);
  void HW.writeHistoryProgressForItem(resumedItem, 85, null); // the close flush
  // The page dies NOW: pending storage writes never settle.
  hangWrites = true;
  writeLatencyMs = 0;
  // Next boot: the read path must surface the truth.
  const boot = await LH.fetchLocalHistory();
  check('S1 boot read recovers the close value (85)', boot.find((e) => e.youtubeVideoId === BABA)?.lastPositionSeconds, 85);
  hangWrites = false;
}

// ═══ S2. Failed writes: no silent loss, heal lands it ═══════
{
  const { LH, HW } = loadModules();
  reset();
  seedBaba(37);
  failWrites = true; // every setItem throws; nothing disposable to prune
  for (const p of [47, 57, 67, 77]) await HW.writeHistoryProgressForItem(resumedItem, p, null);
  await HW.writeHistoryProgressForItem(resumedItem, 85, null);
  check('S2 durable store honestly still holds 37 while writes fail', entry(BABA)?.lastPositionSeconds, 37);
  const during = await LH.fetchLocalHistory();
  check('S2 read path surfaces the true position (85) despite failed writes', during.find((e) => e.youtubeVideoId === BABA)?.lastPositionSeconds, 85);
  failWrites = false; // storage heals
  await LH.fetchLocalHistory();
  await tick(300);
  check('S2 after heal, the value lands durably (85)', entry(BABA)?.lastPositionSeconds, 85);
  check('S2 journal consumed once durable', backing.has(JOURNAL_KEY) ? JSON.parse(backing.get(JOURNAL_KEY) || '{}')[BABA] : undefined, undefined);
}

// ═══ S3. Backlog bound under a burst ════════════════════════
{
  const { HW } = loadModules();
  reset();
  seedBaba(37);
  writeLatencyMs = 250;
  historySetCalls = 0;
  const burst = [];
  for (const p of [47, 51, 55, 59, 63, 67, 71, 75, 79, 83]) {
    burst.push(HW.writeHistoryProgressForItem(resumedItem, p, null));
  }
  burst.push(HW.writeHistoryProgressForItem(resumedItem, 86, null)); // close flush
  await Promise.all(burst);
  // Wait for the chain to fully drain.
  for (let i = 0; i < 40 && entry(BABA)?.lastPositionSeconds !== 86; i++) await tick(250);
  check('S3 final value lands after drain (86)', entry(BABA)?.lastPositionSeconds, 86);
  check('S3 history setItem calls stay coalesced (<= 4)', historySetCalls <= 4, true);
  console.log(`      (history setItem calls: ${historySetCalls})`);
  writeLatencyMs = 0;
}

// ═══ S4. Regression spot-checks (both builds) ═══════════════
{
  const { HW } = loadModules();
  reset();
  seedBaba(211);
  const item211 = { ...resumedItem, startSeconds: 211 };
  await HW.writeHistoryProgressForItem(item211, 6, null);
  check('S4 below-floor write dropped (211 kept)', entry(BABA)?.lastPositionSeconds, 211);
  await HW.writeHistoryProgressForItem(item211, 246, null);
  check('S4 genuine advance lands (246)', entry(BABA)?.lastPositionSeconds, 246);

  reset();
  const freshItem = { ...resumedItem, youtubeVideoId: 'freshVid001', startSeconds: undefined };
  await HW.writeHistoryProgressForItem(freshItem, 6, null);
  check('S4 fresh from-0 create lands at 6', entry('freshVid001')?.lastPositionSeconds, 6);

  reset();
  const liveItem = { ...resumedItem, sessionId: 'sess-1', sessionLive: true, startSeconds: undefined };
  await HW.writeHistoryProgressForItem(liveItem, 300, null);
  check('S4 live session writes nothing', stored().length, 0);
}

console.log(`\nverify-v126-flows: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
