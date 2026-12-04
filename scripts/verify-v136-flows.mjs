#!/usr/bin/env node
/**
 * verify-v136-flows.mjs — APK↔PWA DATA PARITY (user, 3 Dec 2026).
 *
 * The complaint: an admin change (his example: adding a channel)
 * appears on everyone's PWA but NOT in the APK. Proven live
 * before the fix (2026-12-03): the channels-table insert through
 * the app's own admin path was in the ANON read-back instantly,
 * and in a fresh PWA load's Subscriptions rail instantly — but
 * an already-open app (SPA navigation only) kept showing a
 * DELETED channel until a reload. The panel list was a
 * mount-lifetime snapshot: useActiveChannels fetched once from
 * its mount effect, the 5-minute module TTL never got a second
 * caller, and nothing revalidated on focus or foreground. The
 * PWA's document lifecycle (SW ships, tab discards, browser
 * restarts) re-mounts constantly and masked it; the APK's
 * resident process + always-mounted tab screens exposed it.
 * The same process-lifetime trap existed in the custom
 * thumbnail store (videoThumbnails: answers held "for the life
 * of the app session").
 *
 * What is asserted here (the REAL modules, transpiled and driven
 * against a fake Supabase table + a controllable clock — one
 * module instance stays alive across the "admin add", which IS
 * the resident-APK condition; AsyncStorage is stubbed because
 * the layers under test hold their panel state in module memory,
 * exactly as on device):
 *   C1  cold fetch = registry ∪ table (a table-only channel shows)
 *   C2  an admin ADD after mount is invisible to a plain refetch
 *       inside the TTL (documents the in-window cache honestly)
 *   C3  revalidateActiveChannels inside the 30 s floor is a no-op
 *   C4  past the floor, revalidation publishes the added channel
 *       to subscribers and to the next fetch — the round trip
 *   C5  AppState 'active' (foreground return) drives the same
 *       revalidation with no screen code involved
 *   C6  an admin REMOVE converges too (invalidate + publish)
 *   C7  an unchanged revalidation does NOT re-publish
 *   T1  thumbnail store: first fetch caches; a server-side change
 *       is not served inside the revalidate window…
 *   T2  …past the window the stale value is served AND a deduped
 *       background re-read lands the new value for the next list
 *   T3  primeVideoThumbnail still wins instantly with no query
 *   W1  wiring: TTL 60 s; the hook subscribes; Home + Subs focus
 *       effects call revalidateActiveChannels; sw/buildInfo v136
 *
 * Run:  node scripts/verify-v136-flows.mjs   (exit 1 on any FAIL)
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

// ── Controllable clock (patched BEFORE the modules load) ────
let nowMs = Date.parse('2026-12-03T12:00:00Z');
const realNow = Date.now;
Date.now = () => nowMs;
const advance = (ms) => { nowMs += ms; };

// ── Transpile the real modules ───────────────────────────────
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-verify-v136-'));
function transpile(rel, outName) {
  const { outputText } = ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const p = path.join(outDir, outName);
  fs.writeFileSync(p, outputText);
  return p;
}
const suggestedPath = transpile('src/features/channels/suggested.ts', 'suggested.cjs');
const configPath = transpile('src/features/search/config.ts', 'config.cjs');
const channelsPath = transpile('src/features/channels/channelsService.ts', 'channelsService.cjs');
const thumbsPath = transpile('src/lib/videoThumbnails.ts', 'videoThumbnails.cjs');
// SW v146: videoThumbnails merges the HQ store — its modules must
// sit beside it in the out dir so the relative requires resolve.
transpile('src/lib/thumbnailHqLogic.ts', 'thumbnailHqLogic.js');
transpile('src/lib/thumbnailHq.ts', 'thumbnailHq.js');

// ── Fake Supabase: a mutable channels table + videos table ───
const channelsTable = [
  { id: 'row-official', youtube_channel_id: 'UCu7xpk9fOQRs4AvYEOakBfg', handle: '@bhaigursharansinghjiofficial', title: 'BHAI GURSHARAN SINGH JI (OFFICIAL CHANNEL)', avatar_url: null, aliases: [], sort_order: 0, is_active: true },
  { id: 'row-t1', youtube_channel_id: 'UCTESTCHANNEL00000000001', handle: '@testone', title: 'Test One', avatar_url: null, aliases: [], sort_order: 50, is_active: true },
];
let channelsQueryCount = 0;
function channelsQuery() {
  const chain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    then: (resolve) => {
      channelsQueryCount += 1;
      resolve({ data: channelsTable.filter((r) => r.is_active), error: null });
    },
  };
  return chain;
}
const videosTable = new Map([['V1', 'https://img.example/old.jpg']]);
let videosQueryCount = 0;
function videosQuery() {
  const chain = {
    select: () => chain,
    in: (_col, ids) => {
      videosQueryCount += 1;
      const data = ids.filter((id) => videosTable.has(id)).map((id) => ({ id, thumbnail_url: videosTable.get(id) }));
      return Promise.resolve({ data, error: null });
    },
  };
  return chain;
}
const fakeSupabase = {
  from: (table) => (table === 'channels' ? channelsQuery() : videosQuery()),
};

// ── Module stubs via Module._load interception ───────────────
let appStateListener = null;
const stubs = new Map([
  ['react', { useState: (init) => [typeof init === 'function' ? init() : init, () => {}], useEffect: () => {} }],
  ['react-native', { AppState: { addEventListener: (_ev, cb) => { appStateListener = cb; return { remove: () => {} }; } } }],
  ['@react-native-async-storage/async-storage', { __esModule: true, default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } }],
]);
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (stubs.has(request)) return stubs.get(request);
  if (request === '../../lib/supabase' || request === './supabase') {
    return { supabase: fakeSupabase, isSupabaseConfigured: true, requireSupabase: () => fakeSupabase };
  }
  if (request === '../../lib/youtube') return { fetchChannelByHandle: async () => null };
  if (request === './channelCache') {
    return { getChannelAvatarsCached: async (ids) => new Map(ids.map((id) => [id, null])) };
  }
  if (request === './suggested') return originalLoad.call(this, suggestedPath, parent, isMain);
  if (request === '../search/config') return originalLoad.call(this, configPath, parent, isMain);
  return originalLoad.call(this, request, parent, isMain);
};

const svc = require(channelsPath);
const thumbs = require(thumbsPath);
// NOTE: the interception stays installed for the whole run —
// channelsService lazily require()s react-native (AppState) at
// first-fetch time, long after its own module load.

const ids = (list) => list.map((c) => c.youtubeChannelId);
const TEST2 = 'UCTESTCHANNEL00000000002';
const TEST3 = 'UCTESTCHANNEL00000000003';

// ── C1: cold fetch unions registry + table ───────────────────
const first = await svc.fetchActiveChannels();
check('C1 cold fetch includes the table-only channel', ids(first).includes('UCTESTCHANNEL00000000001'));
check('C1 cold fetch includes the registry', ids(first).includes('UC1wecYlMxn33DPHrhHHUyVw'));

// Subscribe (a mounted screen).
const published = [];
svc.subscribeToActiveChannels((list) => published.push(ids(list)));

// ── C2: admin ADD after mount; plain refetch inside TTL ──────
channelsTable.push({ id: 'row-t2', youtube_channel_id: TEST2, handle: '@testtwo', title: 'Test Two', avatar_url: null, aliases: [], sort_order: 51, is_active: true });
const again = await svc.fetchActiveChannels();
check('C2 refetch inside the TTL still serves the cached panel', !ids(again).includes(TEST2) && published.length === 0);

// ── C3: revalidate inside the floor is a no-op ───────────────
const queriesBeforeFloor = channelsQueryCount;
await svc.revalidateActiveChannels();
check('C3 revalidate inside the 30 s floor does not publish', published.length === 0 && !ids(await svc.fetchActiveChannels()).includes(TEST2));
check('C3 floor revalidation issued no table query', channelsQueryCount === queriesBeforeFloor, `queries=${channelsQueryCount}`);

// ── C4: past the floor, revalidation publishes the ADD ───────
advance(31_000);
await svc.revalidateActiveChannels();
check('C4 revalidation published the added channel', published.length === 1 && published[0].includes(TEST2), `published=${JSON.stringify(published)}`);
check('C4 next fetch serves the added channel', ids(await svc.fetchActiveChannels()).includes(TEST2));

// ── C5: AppState foreground drives revalidation ──────────────
check('C5 AppState listener was wired by the first fetch', typeof appStateListener === 'function');
channelsTable.push({ id: 'row-t3', youtube_channel_id: TEST3, handle: '@testthree', title: 'Test Three', avatar_url: null, aliases: [], sort_order: 52, is_active: true });
advance(31_000);
appStateListener('active');
await new Promise((r) => setTimeout(r, 50));
check('C5 foreground return published the second add', published.length === 2 && published[1].includes(TEST3));

// ── C6: REMOVE converges via invalidate ──────────────────────
channelsTable.splice(channelsTable.findIndex((r) => r.youtube_channel_id === TEST2), 1);
svc.invalidateChannelsCache();
await new Promise((r) => setTimeout(r, 50));
check('C6 removal published without the removed channel', published.length === 3 && !published[2].includes(TEST2) && published[2].includes(TEST3));

// ── C7: unchanged revalidation stays silent ──────────────────
advance(31_000);
await svc.revalidateActiveChannels();
check('C7 unchanged panel is not re-published', published.length === 3, `published=${published.length}`);

// ── T1/T2: thumbnail store bounded staleness ─────────────────
const t1 = await thumbs.fetchVideoThumbnails(['V1']);
check('T1 first thumbnail fetch caches the value', t1.get('V1') === 'https://img.example/old.jpg' && videosQueryCount === 1);
videosTable.set('V1', 'data:image/jpeg;base64,NEWTHUMB');
const t2 = await thumbs.fetchVideoThumbnails(['V1']);
check('T1 inside the window the cached value is served, no re-query', t2.get('V1') === 'https://img.example/old.jpg' && videosQueryCount === 1);
advance(thumbs.THUMBNAIL_REVALIDATE_MS + 1000);
const t3 = await thumbs.fetchVideoThumbnails(['V1']);
check('T2 past the window the stale value is still served instantly', t3.get('V1') === 'https://img.example/old.jpg');
await new Promise((r) => setTimeout(r, 50));
const t4 = await thumbs.fetchVideoThumbnails(['V1']);
check('T2 background re-read landed the new thumbnail', t4.get('V1') === 'data:image/jpeg;base64,NEWTHUMB' && videosQueryCount === 2, `queries=${videosQueryCount}`);

// ── T3: prime still wins instantly ───────────────────────────
thumbs.primeVideoThumbnail('V1', 'data:image/jpeg;base64,PRIMED');
const t5 = await thumbs.fetchVideoThumbnails(['V1']);
check('T3 primed thumbnail served with no new query', t5.get('V1') === 'data:image/jpeg;base64,PRIMED' && videosQueryCount === 2);

// ── W1: wiring ───────────────────────────────────────────────
const svcSrc = read('src/features/channels/channelsService.ts');
check('W1 panel TTL is 60 s', /const CACHE_TTL_MS = 60 \* 1000;/.test(svcSrc));
check('W1 hook subscribes to panel publications', svcSrc.includes('subscribeToActiveChannels((next)'));
check('W1 Home focus revalidates the panel', read('src/screens/home/HomeScreen.tsx').includes('revalidateActiveChannels()'));
check('W1 Subscriptions focus revalidates the panel', read('src/screens/subscriptions/SubscriptionsScreen.tsx').includes('revalidateActiveChannels()'));
check('W1 sw.js at v136', read('public/sw.js').includes('haftawari-shell-v136'));
check('W1 buildInfo at v136', read('src/config/buildInfo.ts').includes('haftawari-shell-v136'));

Date.now = realNow;
Module._load = originalLoad;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
