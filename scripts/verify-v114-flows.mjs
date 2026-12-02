#!/usr/bin/env node
/**
 * verify-v114-flows.mjs — SW v114's mechanisms, exercised against
 * the REAL modules (the verify-v112/v113 harness pattern:
 * transpiled with the project's TypeScript; react-native /
 * AsyncStorage / Supabase stubbed):
 *
 * 1. #53c — features/playback/historyGate.ts: the pure record
 *    accumulator the host's observer now drives. A hosted item
 *    whose position ADVANCES (the playing flag never consulted)
 *    earns its record at 5 s of accrued active time, exactly
 *    once; pauses don't accrue and don't reset; a close + reopen
 *    of the same video earns a FRESH record (re-watch restamp).
 *    The record consequence is then driven through the REAL
 *    localHistory: the hosted entry lands under its sentinel key
 *    and takes a position + duration.
 * 2. #31/#53b — the re-check's exact event order against the
 *    REAL sessionProgress + localHistory stores: a previous
 *    run's leftover (335) sits in the store; the new run's
 *    pause-edge flush writes 370 to BOTH stores; the reopen
 *    reads 370, never the stale 335.
 * 3. Count monotonicity — the REAL metadata funnel
 *    (lib/youtube.ts, fetch stubbed): a later-stamped copy
 *    carrying a SMALLER recorded viewCount (the API serving an
 *    older statistics snapshot) must not displace the fresher
 *    figure; growth still lands; concurrentViewers (a live
 *    watching count) is exempt and may fall.
 * 4. Exp B(a)/(b) — the REAL openVideo choke point + store +
 *    catalogue bridge (lib/videos.fetchVideoByRowId against a
 *    stubbed Supabase): a rail target carrying only the ROW id
 *    expands a dock keyed by YouTube id alone (one navigation,
 *    the docked item's own params); a true non-match navigates
 *    plainly, once; a plain open carries startSeconds; a docked
 *    match never does.
 * 5. Hero gate — the REAL deriveStatus (stateMachine.ts) fed
 *    the exact payload HomeScreen persists with each live entry:
 *    an entry whose row has since completed (stored status
 *    flipped, window end still in the future — the case the old
 *    persisted-window seed painted as LIVE) derives 'completed'
 *    and is dropped by the gate; a genuinely live payload still
 *    derives 'now_playing'.
 *
 * Run: node scripts/verify-v114-flows.mjs (exit 1 on any FAIL)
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

// Catalogue rows the stubbed Supabase serves to fetchVideoByRowId.
const rowFixtures = new Map();
function makeChain() {
  const chain = {
    _id: null,
    select: () => chain,
    eq: (col, val) => {
      if (col === 'id') chain._id = val;
      return chain;
    },
    maybeSingle: async () => ({ data: rowFixtures.get(chain._id) ?? null, error: null }),
  };
  return chain;
}
const fakeSupabaseClient = { from: () => makeChain() };
const supabaseStub = {
  supabase: fakeSupabaseClient,
  requireSupabase: () => fakeSupabaseClient,
  isSupabaseConfigured: () => true,
};

let ytModule = null;
let videosModule = null;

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
let quotaPruneModule = null;
Module._load = function (request, ...rest) {
  if (/(^|\/)catalogueDb$/.test(request)) return catalogueDbStub;
  if (/(^|\/)videoThumbnails$/.test(request)) return videoThumbnailsStub;
  if (request === 'react-native') return rnStub;
  if (request === '@react-native-async-storage/async-storage') return asyncStorageStub;
  if (quotaPruneModule && /(^|\/)quotaPrune$/.test(request)) return quotaPruneModule;
  if (request === 'zustand') return zustandModule;
  if (request === 'react') return reactModule;
  if (request === './supabase') return supabaseStub;
  if (ytModule && /(^|\/)lib\/youtube$/.test(request)) return ytModule;
  if (videosModule && /(^|\/)lib\/videos$/.test(request)) return videosModule;
  return origLoad.call(this, request, ...rest);
};
globalThis.window = {
  localStorage: {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => void storageData.set(k, String(v)),
    removeItem: (k) => void storageData.delete(k),
  },
};

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v114-'));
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
loadTs('src/features/playback/playerOwnership.ts', 'playerOwnership.js');
loadTs('src/lib/format.ts', 'format.js');
loadTs('src/lib/youtubeKeys.ts', 'youtubeKeys.js');
loadTs('src/lib/uuid.ts', 'uuid.js');
quotaPruneModule = loadTs('src/lib/quotaPrune.ts', 'quotaPrune.js');
ytModule = loadTs('src/lib/youtube.ts', 'youtube.js');
videosModule = loadTs('src/lib/videos.ts', 'videos.js');
const store = loadTs('src/features/playback/playbackStore.ts', 'playbackStore.js');
const openVideo = loadTs('src/features/playback/openVideo.ts', 'openVideo.js');
const gate = loadTs('src/features/playback/historyGate.ts', 'historyGate.js');
const progress = loadTs('src/features/sessions/sessionProgress.ts', 'sessionProgress.js');
loadTs('src/features/library/historyJournal.ts', 'historyJournal.js');
const localHistory = loadTs('src/features/library/localHistory.ts', 'localHistory.js');
const stateMachine = loadTs('src/features/sessions/stateMachine.ts', 'stateMachine.js');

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
};

// ── 1. #53c: the history gate accumulator (observer-driven) ──────
{
  const s = gate.createHistoryGateState();
  const HOSTED_KEY = 'row:hosted-row-1';
  let records = 0;
  // 500 ms ticks, position advancing every tick (active). The
  // first tick for a new key only establishes the delta baseline
  // (the host's interval runs from mount; an item opening
  // mid-stream gets its baseline on its first tick), so 5 s of
  // ACCRUED active time completes on tick 11 — never earlier.
  let firedAtTick = null;
  for (let i = 1; i <= 14; i++) {
    const { record } = gate.historyGateTick(s, { key: HOSTED_KEY, active: true }, i * 500);
    if (record) {
      records += 1;
      firedAtTick = i;
    }
  }
  check('#53c gate: record fires once 5000 ms have accrued (tick 11)', firedAtTick, 11);
  check('#53c gate: record fires exactly once per viewing', records, 1);
  // A paused stretch neither accrues nor resets: 3 s active,
  // 10 s paused, 2 s active → record at the end of the last tick.
  const s2 = gate.createHistoryGateState();
  let t = 0;
  let rec2 = false;
  const tick = (active, n) => {
    for (let i = 0; i < n; i++) {
      t += 500;
      if (gate.historyGateTick(s2, { key: 'k', active }, t).record) rec2 = true;
    }
  };
  tick(true, 7); // baseline + 3 s accrued
  tick(false, 20); // 10 s paused
  check('#53c gate: no record at 3 s active + long pause', rec2, false);
  tick(true, 4); // +2 s → 5 s accrued total
  check('#53c gate: record after pause + resume reaches 5 s', rec2, true);
  // Close (key → null) then reopen the SAME video: fresh record.
  const s3 = gate.createHistoryGateState();
  let recs3 = 0;
  let t3 = 0;
  const tick3 = (key, active, n) => {
    for (let i = 0; i < n; i++) {
      t3 += 500;
      if (gate.historyGateTick(s3, { key, active }, t3).record) recs3 += 1;
    }
  };
  tick3('row:x', true, 11);
  tick3(null, false, 2);
  tick3('row:x', true, 11);
  check('#53c gate: re-watch after close earns a fresh record', recs3, 2);
  // The record consequence through the REAL local store, keyed
  // exactly as the host keys it (hosted sentinel).
  const HOSTED_ROW = 'c3928a57-212d-4e5e-bb8c-4653469fd9ab';
  await localHistory.recordLocalWatch({
    youtubeVideoId: `hosted:${HOSTED_ROW}`,
    videoRowId: HOSTED_ROW,
    channelTitle: 'Uploaded by Admin',
    title: 'Tera Eko Naam',
    thumbnailUrl: null,
    durationSeconds: null,
  });
  await localHistory.updateLocalWatchProgress(`hosted:${HOSTED_ROW}`, 55, 309);
  const entries = await localHistory.fetchLocalHistory();
  const hosted = entries.find((e) => e.youtubeVideoId === `hosted:${HOSTED_ROW}`);
  check('#53c: hosted guest entry lands in local history', hosted != null, true);
  check('#53c: hosted entry position lands', hosted?.lastPositionSeconds, 55);
  check('#53c: hosted entry duration lands', hosted?.durationSeconds, 309);
}

// ── 2. #31/#53b: the re-check's event order, real stores ─────────
{
  const SID = 'sess-diwan';
  const YT = 'diwanYtId01';
  // Previous run's leftover.
  await progress.writeSessionProgress(SID, 335);
  await localHistory.recordLocalWatch({
    youtubeVideoId: YT,
    videoRowId: 'd82f7f0a-af58-455b-9965-e8a2953840b7',
    channelTitle: 'Amritvela Trust Live',
    title: 'Evening Diwan',
    thumbnailUrl: null,
    durationSeconds: null,
  });
  await localHistory.updateLocalWatchProgress(YT, 335, 7470);
  // New run watches to ~370; the pause-edge flush (the trigger
  // v114 adds) writes BOTH stores at the moment playback stops —
  // before any close/unmount path runs.
  await progress.writeSessionProgress(SID, 370);
  await localHistory.updateLocalWatchProgress(YT, 370, 7470);
  // Reopen: the resume read and the history card read the new run.
  const read = await progress.readSessionProgress(SID);
  check('#31: reopen resumes at the flushed 370, not the stale 335', read?.seconds, 370);
  check('#31: gate accepts the flushed position', progress.isResumableSessionPosition(read?.seconds, 7470), true);
  const entries = await localHistory.fetchLocalHistory();
  const diwan = entries.find((e) => e.youtubeVideoId === YT);
  check('#53b: history mirror carries the flushed position', diwan?.lastPositionSeconds, 370);
  check('#53b: history mirror carries the duration (bar ratio possible)', diwan?.durationSeconds, 7470);
}

// ── 3. Count monotonicity: the real funnel, stubbed fetch ────────
{
  const stats = new Map(); // id -> { viewCount, concurrentViewers }
  const stubFetch = async (url) => {
    const id = new URL(url).searchParams.get('id');
    const s = stats.get(id);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: s
          ? [
              {
                id,
                snippet: {
                  title: 'Nanded Kirtan',
                  description: '',
                  channelId: 'chan',
                  channelTitle: 'Chan',
                  publishedAt: '2026-11-01T00:00:00Z',
                  liveBroadcastContent: 'none',
                  thumbnails: {},
                },
                contentDetails: { duration: 'PT10M' },
                statistics: { viewCount: String(s.viewCount), likeCount: '10' },
                ...(s.concurrentViewers != null
                  ? { liveStreamingDetails: { concurrentViewers: String(s.concurrentViewers) } }
                  : {}),
              },
            ]
          : [],
      }),
      text: async () => '',
    };
  };
  stats.set('nandedVid01', { viewCount: 71900, concurrentViewers: null });
  await ytModule.fetchVideosMetadata(['nandedVid01'], stubFetch);
  check('monotonicity: first serve lands', ytModule.peekCachedMetadata('nandedVid01')?.meta.viewCount, 71900);
  // A later-stamped copy carrying an OLDER snapshot (71.9K → 68.9K
  // in the re-check) must not move the served figure backwards.
  const older = { ...ytModule.peekCachedMetadata('nandedVid01').meta, viewCount: 68900 };
  ytModule.noteVideosMetadataAt([older], Date.now() + 60_000);
  check('monotonicity: older snapshot cannot displace the fresher figure', ytModule.peekCachedMetadata('nandedVid01')?.meta.viewCount, 71900);
  // Growth still lands (73.7K in the re-check).
  const grown = { ...ytModule.peekCachedMetadata('nandedVid01').meta, viewCount: 73700 };
  ytModule.noteVideosMetadataAt([grown], Date.now() + 120_000);
  check('monotonicity: genuine growth lands', ytModule.peekCachedMetadata('nandedVid01')?.meta.viewCount, 73700);
  // concurrentViewers is EXEMPT: a live watching count may fall.
  const live1 = { ...grown, concurrentViewers: 100 };
  ytModule.noteVideosMetadataAt([live1], Date.now() + 180_000);
  const live2 = { ...ytModule.peekCachedMetadata('nandedVid01').meta, concurrentViewers: 40 };
  ytModule.noteVideosMetadataAt([live2], Date.now() + 240_000);
  check('monotonicity: watching count may fall (exempt)', ytModule.peekCachedMetadata('nandedVid01')?.meta.concurrentViewers, 40);
}

// ── 4. Exp B: openVideo bridge + startSeconds ────────────────────
{
  const { usePlaybackStore } = store;
  const ZIRA_ROW = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const ZIRA_YT = 'ziraYtId001';
  rowFixtures.set(ZIRA_ROW, { id: ZIRA_ROW, youtube_video_id: ZIRA_YT });
  const navCalls = [];
  const nav = (route, params) => navCalls.push([route, params]);

  // Dock the video keyed by YouTube id ALONE (feed-card open:
  // no catalogue row id on the item), minimised.
  usePlaybackStore.getState().open({
    key: `yt:${ZIRA_YT}`,
    kind: 'youtube',
    youtubeVideoId: ZIRA_YT,
    videoRowId: null,
    title: 'Zira',
    channelLine: 'Chan',
    thumbnailUrl: null,
  });
  usePlaybackStore.getState().minimize();
  navCalls.length = 0;
  // The rail tap: carries ONLY the row id (+ its saved position).
  openVideo.openVideoWithDockAwareness(nav, {
    videoRowId: ZIRA_ROW,
    youtubeVideoId: null,
    startSeconds: 58,
  });
  await settle();
  check('Exp B(a): bridged tap expands the dock', usePlaybackStore.getState().mode, 'full');
  check('Exp B(a): exactly one navigation', navCalls.length, 1);
  check('Exp B(a): navigation is the docked item’s own params', navCalls[0]?.[1]?.youtubeVideoId, ZIRA_YT);
  check('Exp B(a): docked match carries no startSeconds', navCalls[0]?.[1]?.startSeconds, undefined);
  usePlaybackStore.getState().close();

  // True non-match: the dock holds another video; the bridged
  // row names a different one → plain navigation, once.
  usePlaybackStore.getState().open({
    key: 'yt:otherVid001',
    kind: 'youtube',
    youtubeVideoId: 'otherVid001',
    videoRowId: null,
    title: 'Other',
    channelLine: 'Chan',
    thumbnailUrl: null,
  });
  usePlaybackStore.getState().minimize();
  navCalls.length = 0;
  openVideo.openVideoWithDockAwareness(nav, { videoRowId: ZIRA_ROW, youtubeVideoId: null });
  await settle();
  check('Exp B(a): non-match navigates plainly by row id', navCalls[0]?.[1]?.videoRowId, ZIRA_ROW);
  check('Exp B(a): non-match navigates exactly once', navCalls.length, 1);
  check('Exp B(a): non-match leaves the dock mini', usePlaybackStore.getState().mode, 'mini');
  usePlaybackStore.getState().close();

  // Plain open (nothing docked) carries the deliberate resume.
  navCalls.length = 0;
  openVideo.openVideoWithDockAwareness(nav, {
    videoRowId: ZIRA_ROW,
    youtubeVideoId: ZIRA_YT,
    startSeconds: 58,
  });
  await settle();
  check('Exp B(b): plain open carries startSeconds', navCalls[0]?.[1]?.startSeconds, 58);
}

// ── 5. Hero gate: deriveStatus on the persisted payload ────────
{
  // The re-check's Diwan: the row has COMPLETED (stored status
  // flipped) while its scheduled window end is still ahead —
  // the old seed's window check painted LIVE; the derivation
  // says completed, so the gate drops the badge.
  const stalePayload = {
    storedStatus: 'completed',
    scheduledStartAt: '2026-11-30T16:00:00+05:30',
    scheduledEndAt: '2026-11-30T22:00:00+05:30',
    durationSeconds: 7200,
  };
  const at2110 = Date.parse('2026-11-30T21:10:00+05:30');
  check(
    'hero: completed row inside its old window derives completed',
    stateMachine.deriveStatus({ ...stalePayload, nowMs: at2110 }),
    'completed',
  );
  // A genuinely live payload still derives now_playing.
  const livePayload = {
    storedStatus: 'now_playing',
    scheduledStartAt: '2026-11-30T19:00:00+05:30',
    scheduledEndAt: '2026-11-30T22:00:00+05:30',
    durationSeconds: 10800,
  };
  check(
    'hero: genuinely live payload derives now_playing',
    stateMachine.deriveStatus({ ...livePayload, nowMs: Date.parse('2026-11-30T20:00:00+05:30') }),
    'now_playing',
  );
  // A payload whose recording ended before its window closed
  // (duration known at persist time only via the payload, not
  // via the old endAtMs the seed trusted) also derives completed.
  const shortRecording = {
    storedStatus: 'now_playing',
    scheduledStartAt: '2026-11-30T16:00:00+05:30',
    scheduledEndAt: '2026-11-30T22:00:00+05:30',
    durationSeconds: 3600,
  };
  check(
    'hero: recording-end before window-end derives completed',
    stateMachine.deriveStatus({ ...shortRecording, nowMs: at2110 }),
    'completed',
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
