#!/usr/bin/env node
/**
 * verify-presence-ownership.mjs — SW v109 wiring gates.
 *
 * The TV-test catalogue proved the watching-count root cause in
 * code: presence was joined by SCREENS (SessionWatchScreen,
 * WatchScreen), whose unmount cleanups left the room exactly when
 * the viewer docked into the mini player. v109 moves the join to
 * PlaybackHost — the component that actually plays the item, in
 * 'full' and 'mini' alike — and these static checks lock the
 * wiring so a future refactor cannot quietly hand the count back
 * to a screen:
 *
 *  1. No screen calls joinPresence any more.
 *  2. PlaybackHost joins presence for its live session item and
 *     PUBLISHES the synced count into the store item (the
 *     overlay's eye chip reads item.sessionWatchingCount).
 *  3. SessionWatch observes (useWatchingCount) instead of
 *     joining, and no longer patches the count into the item.
 *  4. The roster half: SessionWatch's unmount leave is skipped
 *     while the store holds the session, joins are marked in
 *     sessionRoster, and PlaybackHost heartbeats + leaves the
 *     roster for a marked, docked session.
 *  5. Fullscreen (catalogue #15): the plain Watch player's iframe
 *     carries the `fullscreen` token in its `allow` list (the
 *     session embed already did); the host's toggle ends in the
 *     app-level webFs fallback; pointer activity over the stage
 *     keeps the overlay's controls alive (overlayActivityRef).
 *  6. The shared metadata cache lives in the fetch funnels
 *     (lib/youtube.ts) and admin validation bypasses it.
 *  7. Build label lockstep: src/config/buildInfo.ts ===
 *     public/sw.js CACHE_VERSION (catalogue #56).
 *
 * Static source assertions, the verify-player-ownership.mjs
 * pattern. Run: node scripts/verify-presence-ownership.mjs
 * (exit 1 on any FAIL)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const hostSrc = read('src/components/video/PlaybackHost.tsx');
const sessionWatchSrc = read('src/screens/sessions/SessionWatchScreen.tsx');
const watchSrc = read('src/screens/watch/WatchScreen.tsx');
const plainPlayerSrc = read('src/components/video/YouTubePlayer.web.tsx');
const sessionEmbedSrc = read('src/features/sessions/components/YouTubeEmbed.web.tsx');
const youtubeLibSrc = read('src/lib/youtube.ts');
const buildInfoSrc = read('src/config/buildInfo.ts');
const swSrc = read('public/sw.js');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  → ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// 1 — screens no longer join presence.
check(
  'SessionWatchScreen never calls joinPresence',
  sessionWatchSrc.includes('joinPresence('),
  false,
);
check('WatchScreen never calls joinPresence', watchSrc.includes('joinPresence('), false);
check(
  'SessionWatchScreen holds no presence handle ref',
  sessionWatchSrc.includes('presenceChannelRef'),
  false,
);

// 2 — the host owns the join and publishes the count.
check(
  'PlaybackHost joins presence for its live session item',
  hostSrc.includes('const handle = joinPresence('),
  true,
);
check(
  // SW v150 (2026-12-05 audit, P1): the publish LANDING moved
  // from the item (updateItem — every sync replaced the item
  // and re-rendered the whole host) to the telemetry store.
  // The ownership contract this gate exists for is unchanged:
  // the host's join callback still publishes every sync,
  // guarded to the item still being this session's, written
  // only on change.
  'PlaybackHost publishes the synced count (telemetry since SW v150)',
  hostSrc.includes('tel.patchTelemetry(st.item.key, {') &&
    hostSrc.includes('sessionWatchingCount: snapshot.participantCount'),
  true,
);
check(
  'the host join is keyed like the screens were (member id / shared guest id)',
  hostSrc.includes('userId: presenceUserId ?? getGuestPresenceId()'),
  true,
);

// 3 — screens observe only.
check(
  'SessionWatch observes the count via useWatchingCount',
  sessionWatchSrc.includes('useWatchingCount('),
  true,
);
check('WatchScreen observes the count via useWatchingCount', watchSrc.includes('useWatchingCount('), true);
check(
  'SessionWatch no longer patches the count into the item',
  sessionWatchSrc.includes('sessionWatchingCount: presenceCount'),
  false,
);

// 4 — roster continuity.
check(
  'SessionWatch unmount leave is skipped while the player holds the session',
  sessionWatchSrc.includes("if (usePlaybackStore.getState().item?.sessionId === sessionId) return;"),
  true,
);
check(
  'SessionWatch marks roster joins',
  sessionWatchSrc.includes('markSessionRosterJoined(sessionId)'),
  true,
);
check(
  'PlaybackHost heartbeats the roster for a marked docked session',
  hostSrc.includes('isSessionRosterJoined(presenceSessionId)') &&
    hostSrc.includes('void joinSession(presenceSessionId, rosterUserId)'),
  true,
);
check(
  'PlaybackHost leaves the roster when the item is gone',
  hostSrc.includes('markSessionRosterLeft(presenceSessionId)') &&
    hostSrc.includes('void leaveSession(presenceSessionId, rosterUserId)'),
  true,
);

// 5 — fullscreen wiring.
check(
  'plain Watch iframe allow list carries the fullscreen token',
  /allow="[^"]*fullscreen/.test(plainPlayerSrc),
  true,
);
check(
  'session embed iframe allow list carries the fullscreen token',
  /allow="[^"]*fullscreen/.test(sessionEmbedSrc),
  true,
);
check(
  'stageFsActive includes the web app-level fallback',
  hostSrc.includes('const stageFsActive = stageFs || nativeFs || webAppFs'),
  true,
);
check(
  'a rejected fullscreen chain ends in the app-level webFs state',
  // SW v128: the landing is the toggle catch's immediate
  // setWebFsKey (the v109 350 ms timer + embed leg were removed
  // in the player fix round — the chain still ends in exactly
  // this state, now without the wait).
  hostSrc.includes('if (itemKey != null) setWebFsKey(itemKey);'),
  true,
);
check(
  'pointer activity over the stage feeds the overlay keep-alive',
  hostSrc.includes('overlayActivityRef') &&
    hostSrc.includes("doc.addEventListener('mousemove', onMove)") &&
    hostSrc.includes('activityRef={overlayActivityRef}'),
  true,
);
check(
  'the overlay registers its show + keep-alive into the activity ref',
  hostSrc.includes('activityRef.current = () => {'),
  true,
);

// 6 — shared metadata cache.
check(
  'lib/youtube fetch funnels consult the shared cache',
  youtubeLibSrc.includes('freshCachedMetadata(youtubeVideoId)') &&
    youtubeLibSrc.includes('noteVideosMetadata(fetched)'),
  true,
);
check(
  'admin validation bypasses the cache',
  youtubeLibSrc.includes("fetchVideoMetadata(id, fetchImpl, { bypassCache: true })"),
  true,
);

// 7 — build label lockstep.
const buildMatch = buildInfoSrc.match(/WEB_BUILD_VERSION = '([^']+)'/);
const swMatch = swSrc.match(/CACHE_VERSION = '([^']+)'/);
check(
  'buildInfo WEB_BUILD_VERSION matches public/sw.js CACHE_VERSION',
  buildMatch?.[1] === swMatch?.[1] && buildMatch != null,
  true,
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
