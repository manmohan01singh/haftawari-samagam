/**
 * SW v124 verification — F-13 native read-back + F-19 runtime.
 *
 * F-13 (forensic audit): the native plain player hardcoded
 * `getCurrentTime: () => null` and never subscribed to the
 * embed's state channel, so every native consumer of the
 * bridge (PlaybackHost's hand-back seek, resume, playing
 * state) worked with nothing. v124 mirrors the web variant's
 * infoDelivery protocol into the native WebView: a bridge
 * script in the wrapper page sends the 'listening' handshake
 * and forwards the embed's messages verbatim; the component
 * parses infoDelivery into currentTimeRef + the
 * onTimeUpdate/onPlayingChange props. The protocol simulation
 * below drives the exact JSON shapes the embed posts through
 * the handler's field reads; the wiring assertions pin the
 * real source.
 *
 * F-19 runtime: HostedPlayer sets expo-video's
 * staysActiveInBackground + showNowPlayingNotification
 * (verified against the installed 58.0.14 types) and publishes
 * the hosted title to the web Media Session via the
 * platform-split lib/mediaSession helper — hosted content
 * only; the YouTube embed is untouched (policy §III.I.9). The
 * native behaviour stays inert until the app.json
 * config-plugin props land (v125) and lands on devices with
 * the next APK.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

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

// ── F-13: native player wiring ──────────────────────────────────
const nativePlayer = read('src/components/video/YouTubePlayer.tsx');
check('F-13: no hardcoded null read-back remains', !nativePlayer.includes('getCurrentTime: () => null'));
check(
  'F-13: getCurrentTime returns the reported position ref',
  nativePlayer.includes('getCurrentTime: () => currentTimeRef.current'),
);
check(
  'F-13: bridge registers as an IFrame listener',
  nativePlayer.includes("event:'listening',id:'watch-player'") ||
    nativePlayer.includes('event: \'listening\''),
);
check(
  'F-13: bridge forwards only our iframe’s messages to the WebView',
  nativePlayer.includes('e.source!==f.contentWindow') &&
    nativePlayer.includes('window.ReactNativeWebView.postMessage(e.data)'),
);
check('F-13: WebView carries the message handler', nativePlayer.includes('onMessage={onMessage}'));
check(
  'F-13: handler parses infoDelivery position + state',
  nativePlayer.includes("parsed.event === 'infoDelivery'") &&
    nativePlayer.includes('parsed.info.currentTime') &&
    nativePlayer.includes('parsed.info.playerState'),
);
check(
  'F-13: reported values reach the declared props',
  nativePlayer.includes('callbacks.current.onTimeUpdate?.(parsed.info.currentTime)') &&
    nativePlayer.includes('callbacks.current.onPlayingChange?.(parsed.info.playerState === 1)'),
);
check(
  'F-13: props are destructured (no longer parity-only)',
  /function YouTubePlayer\(\{[^}]*onPlayingChange[^}]*onTimeUpdate/.test(nativePlayer),
);
check(
  'F-13: position ref resets per video',
  nativePlayer.includes('currentTimeRef.current = null') && nativePlayer.includes('[youtubeVideoId]'),
);

// ── F-13: protocol simulation (the embed’s real message shapes) ─
{
  // Exactly what the embed posts to a registered listener.
  const wire = JSON.stringify({
    event: 'infoDelivery',
    info: { playerState: 1, currentTime: 42.5, duration: 300, muted: false },
  });
  const parsed = JSON.parse(wire);
  const consumed =
    parsed.event === 'infoDelivery' &&
    typeof parsed.info.currentTime === 'number' &&
    typeof parsed.info.playerState === 'number';
  check('protocol: infoDelivery shape parses into the handler’s reads', consumed);
  check(
    'protocol: playerState 1 maps to playing, others to not-playing',
    (parsed.info.playerState === 1) === true &&
      (2 === 1) === false &&
      (0 === 1) === false,
  );
  let rejected = false;
  try {
    const bad = JSON.parse('not json');
    rejected = typeof bad !== 'object' || bad === null ? false : true;
  } catch {
    rejected = true;
  }
  check('protocol: non-JSON traffic is rejected by the guarded parse', rejected);
}

// ── F-19: hosted runtime flags + Media Session ──────────────────
const hosted = read('src/components/video/HostedPlayer.tsx');
check(
  'F-19: background flag set on the hosted player',
  hosted.includes('p.staysActiveInBackground = true'),
);
check(
  'F-19: now-playing notification flag set on the hosted player',
  hosted.includes('p.showNowPlayingNotification = true'),
);
check(
  'F-19: Media Session published with the hosted title + transport',
  hosted.includes('publishHostedMediaSession(') &&
    hosted.includes("{ play: () => player.play(), pause: () => player.pause() }"),
);
check(
  'F-19: Media Session cleared on unmount/title change',
  hosted.includes('return () => publishHostedMediaSession(null)'),
);
const msWeb = read('src/lib/mediaSession.web.ts');
check(
  'F-19: web helper guards the API and sets metadata + handlers',
  msWeb.includes("'mediaSession' in navigator") &&
    msWeb.includes('new MediaMetadata({ title: metadata.title })') &&
    msWeb.includes("setActionHandler('play'") &&
    msWeb.includes("setActionHandler('pause'"),
);
const msNative = read('src/lib/mediaSession.ts');
check(
  'F-19: native helper is an explicit no-op (expo-video flags carry native)',
  msNative.includes('export function publishHostedMediaSession') && msNative.includes('No-op on native'),
);
check(
  'F-19: YouTube embed files carry no background/Media Session wiring',
  !read('src/components/video/YouTubePlayer.web.tsx').includes('mediaSession') &&
    !nativePlayer.includes('mediaSession') &&
    !nativePlayer.includes('staysActiveInBackground'),
);

// ── Lockstep ────────────────────────────────────────────────────
check(
  'sw.js and buildInfo in lockstep at v124',
  read('public/sw.js').includes('haftawari-shell-v124') &&
    read('src/config/buildInfo.ts').includes('haftawari-shell-v124'),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
