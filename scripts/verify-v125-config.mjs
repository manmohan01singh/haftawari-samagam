/**
 * SW v125 verification — the standalone piece of v125: the
 * expo-video config-plugin props in app.json.
 *
 * v125's other two pieces (DB-first catalogue read-path and
 * the eas.json/.env.example key-pool reduction) are HELD until
 * the catalogue sync is live — they depend on the user's 0020
 * paste + the external review's verdict, neither of which has
 * landed. What ships here is only the config half of F-19:
 * with these props, the next native build grants expo-video
 * the Android mediaPlayback foreground service + PiP support
 * that v124's runtime flags (staysActiveInBackground /
 * showNowPlayingNotification in HostedPlayer) need in order
 * to take effect. The props change nothing on web and nothing
 * in the current APK — they are evaluated at prebuild time.
 *
 * Prop names are asserted against the INSTALLED plugin's own
 * type declarations, not documentation memory.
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

const appJson = JSON.parse(read('app.json'));
const plugins = appJson.expo.plugins;
const videoEntry = plugins.find(
  (p) => p === 'expo-video' || (Array.isArray(p) && p[0] === 'expo-video'),
);
check('expo-video plugin entry present', videoEntry != null);
check(
  'expo-video entry carries both F-19 props = true',
  Array.isArray(videoEntry) &&
    videoEntry[1]?.supportsBackgroundPlayback === true &&
    videoEntry[1]?.supportsPictureInPicture === true,
  JSON.stringify(videoEntry),
);

const pluginTypes = read('node_modules/expo-video/plugin/build/withExpoVideo.d.ts');
check(
  'prop names exist in the installed plugin’s types',
  pluginTypes.includes('supportsBackgroundPlayback?: boolean') &&
    pluginTypes.includes('supportsPictureInPicture?: boolean'),
);

const hosted = read('src/components/video/HostedPlayer.tsx');
check(
  'runtime half already in place (v124 flags the props activate)',
  hosted.includes('p.staysActiveInBackground = true') &&
    hosted.includes('p.showNowPlayingNotification = true'),
);

check(
  'held pieces untouched: eas.json still carries the key pool',
  read('eas.json').includes('EXPO_PUBLIC_YOUTUBE_API_KEYS'),
);
check(
  'sw.js and buildInfo in lockstep at v125',
  read('public/sw.js').includes('haftawari-shell-v125') &&
    read('src/config/buildInfo.ts').includes('haftawari-shell-v125'),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
