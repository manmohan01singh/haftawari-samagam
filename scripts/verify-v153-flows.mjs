/**
 * SW v153 — stale-poster fix pins.
 * The defect: on play, the first poster shown was the RAW YouTube
 * thumbnail (the recording's original art, old date burned in) —
 * every player facade painted hqdefault regardless of the video's
 * own thumbnail, and each facade lifted at 'ready'/load, exposing
 * the embed's own cued poster (the same raw art) for the whole
 * buffering window. The fix: (1) a posterUrl prop carries the
 * item's OWN thumbnail into all four player components and wins
 * over the hqdefault fallback; (2) on autoplay mounts the poster
 * cover stays until the player reports PLAYING, with the standing
 * escapes intact (facade deadline / recovery on the plain player,
 * the embed facade machine's retry + failed card, a 12 s watchdog
 * on the native players).
 */
import fs from 'node:fs';
let pass = 0, fail = 0;
const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); ok ? pass++ : fail++; };
const read = (p) => fs.readFileSync(p, 'utf8');

const wp = read('src/components/video/YouTubePlayer.web.tsx');
const np = read('src/components/video/YouTubePlayer.tsx');
const we = read('src/features/sessions/components/YouTubeEmbed.web.tsx');
const ne = read('src/features/sessions/components/YouTubeEmbed.tsx');
const host = read('src/components/video/PlaybackHost.tsx');
const watch = read('src/screens/watch/WatchScreen.tsx');

for (const [label, src] of [['web player', wp], ['native player', np], ['web embed', we], ['native embed', ne]]) {
  check(`${label}: accepts posterUrl`, src.includes('posterUrl?: string | null'));
  check(`${label}: facade poster prefers posterUrl over hqdefault`,
    src.includes('posterUrl ?? `https://i.ytimg.com/vi/${encodeURIComponent(youtubeVideoId)}/hqdefault.jpg`'));
}
check('web player: facade holds until playing on autoplay mounts',
  wp.includes('const showFacade = !loaded || stuck || (initialAutoplay === true && !played);'));
check('web player: played signal set on playerState 1',
  wp.includes("setPlayedKey(loadKeyRef.current)"));
check('web player: deadline covers ready-but-never-played autoplay',
  wp.includes('(!readyRef.current || initialAutoplayRef.current)'));
check('native player: facade holds until playing on autoplay mounts',
  np.includes('!loaded || (initialAutoplay && !played && !coverExpired)'));
check('native player: 12 s cover watchdog', np.includes('setCoverExpiredFor(youtubeVideoId), 12000'));
check('web embed: cover until playing, epoch-keyed',
  we.includes('playedEpoch !== playerEpoch') && we.includes('setPlayedEpoch(playerEpochRef.current)'));
check('web embed: cover yields to the failed card', we.includes("facade.kind !== 'failed'"));
check('web embed: facade machine untouched',
  we.includes("facade.kind === 'awaiting-ready' || facade.kind === 'retrying'") && we.includes("facade.kind === 'failed'"));
check('native embed: cover until playing, epoch-keyed',
  ne.includes('playedEpoch !== playerEpoch') && ne.includes('setPlayedEpoch(playerEpoch)'));
check('native embed: 12 s cover watchdog', ne.includes('setCoverExpiredEpoch(playerEpoch), 12000'));
check('host: plain player receives the item poster', host.includes('posterUrl={item.thumbnailUrl}'));
check('host: session embed receives the item poster', host.includes('posterUrl={item.thumbnailUrl}'));
check('watch: rescue + session players receive the resolved poster',
  (watch.match(/posterUrl=\{resolved\.thumbnailUrl\}/g) || []).length === 2);
const sw = read('public/sw.js');
const bi = read('src/config/buildInfo.ts');
check('V1 sw.js + buildInfo agree on haftawari-shell-v153',
  sw.includes("haftawari-shell-v153") && bi.includes("haftawari-shell-v153"));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
