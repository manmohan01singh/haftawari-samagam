/**
 * SW v122 flow verification — F-15/F-16 session-embed error
 * channel + facade deadline wiring.
 *
 * The defect (forensic audit F-15/F-16): a session embed could
 * fail SILENTLY forever. If the iframe_api script (native) or the
 * embed document (web) never loaded, NO event of any kind arrived
 * and the thumbnail + spinner facade — keyed only on 'ready' —
 * never lifted. Player onError codes (101/150 owner-forbids-
 * embedding, 100 gone, 153 missing-Referer) were wired NOWHERE:
 * neither variant's player even subscribed to onError.
 *
 * The v122 fix, asserted here at the wiring level (the policy
 * machine itself is exercised by verify-embed-errors.mjs):
 *   A. both YouTubeEmbed variants import the embedErrors policy
 *      module and drive their facade from its state machine;
 *   B. both subscribe to the player's onError (native: in-page
 *      events → 'error:<code>' posts; web: the postMessage
 *      protocol's onError event) and log 153;
 *   C. both arm the deadline with FACADE_DEADLINE_MS while a
 *      fresh player loads, and remount a genuinely fresh player
 *      (epoch key) for the bounded retry / manual retry;
 *   D. both render the per-code failure card on 'failed'
 *      (terminal → title + Watch-on-YouTube link-out, unavailable,
 *      retries-exhausted → manual Retry);
 *   E. PlaybackHost passes the item title into the session embed;
 *   F. every facadeDeadlineMs literal is unified on the module
 *      constant — no hard-coded 8000 remains;
 *   G. sw.js and buildInfo stay in lockstep at v122.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}`);
  }
}

const policy = read('src/features/sessions/embedErrors.ts');
const nativeEmbed = read('src/features/sessions/components/YouTubeEmbed.tsx');
const webEmbed = read('src/features/sessions/components/YouTubeEmbed.web.tsx');
const host = read('src/components/video/PlaybackHost.tsx');
const watch = read('src/screens/watch/WatchScreen.tsx');

// A — policy module + machine wiring in both variants.
check('policy: FACADE_DEADLINE_MS is 9000', /FACADE_DEADLINE_MS = 9000/.test(policy));
for (const [label, src] of [['native', nativeEmbed], ['web', webEmbed]]) {
  check(`${label}: imports the embedErrors policy module`, src.includes("from '../embedErrors'"));
  check(
    `${label}: facade driven by the deadline machine`,
    src.includes('initialEmbedFacadeState') &&
      src.includes('embedFacadeOnReady') &&
      src.includes('embedFacadeOnError') &&
      src.includes('embedFacadeOnDeadline') &&
      src.includes('embedFacadeBeginRetry'),
  );
  check(
    `${label}: deadline armed with FACADE_DEADLINE_MS`,
    src.includes('FACADE_DEADLINE_MS') && src.includes('setTimeout'),
  );
  check(
    `${label}: fresh player remount via epoch key`,
    src.includes('key={playerEpoch}') && src.includes('setPlayerEpoch'),
  );
  check(
    `${label}: manual retry resets the automatic budget`,
    src.includes('retriesUsedRef.current = 0'),
  );
  check(
    `${label}: 153 is logged, not silent`,
    src.includes('code === 153') && src.includes('console.warn'),
  );
  // D — the failure card.
  check(
    `${label}: failed state renders the failure card`,
    src.includes("facade.kind === 'failed'") && src.includes('EmbedFailureCard'),
  );
  check(
    `${label}: terminal card links out to YouTube`,
    src.includes('https://www.youtube.com/watch?v=') && src.includes('Watch on YouTube'),
  );
  check(
    `${label}: unavailable + retry card copy present`,
    src.includes('no longer available') && src.includes('couldn’t be loaded'),
  );
  check(
    `${label}: spinner facade only while loading/retrying`,
    src.includes("facade.kind === 'awaiting-ready' || facade.kind === 'retrying'") ||
      src.includes("facade.kind === 'awaiting-ready' ||\n      facade.kind === 'retrying'") ||
      src.includes('facadeLoading'),
  );
}

// B — onError subscriptions.
check(
  'native: in-page player subscribes onError and posts error:<code>',
  nativeEmbed.includes('onError: function(e){ post("error:"'),
);
check(
  'native: message channel routes error: into the machine',
  nativeEmbed.includes("msg.startsWith('error:')") && nativeEmbed.includes('handlePlayerError'),
);
check(
  'web: postMessage handler routes onError into the machine',
  webEmbed.includes("parsed.event === 'onError'") && webEmbed.includes('handlePlayerError'),
);

// E — host passes the title for the terminal card.
check(
  'PlaybackHost: session embed receives the item title',
  host.includes('title={item.title}'),
);

// F — deadline literals unified.
check(
  'PlaybackHost: facade deadline is the module constant',
  host.includes('facadeDeadlineMs={FACADE_DEADLINE_MS}'),
);
check(
  'WatchScreen: both facade deadlines are the module constant',
  (watch.match(/facadeDeadlineMs=\{FACADE_DEADLINE_MS\}/g) || []).length === 2,
);
{
  const srcTree = ['src/components/video/PlaybackHost.tsx', 'src/screens/watch/WatchScreen.tsx']
    .map(read)
    .join('\n');
  check('no facadeDeadlineMs={8000} literal remains', !srcTree.includes('facadeDeadlineMs={8000}'));
}

// G — SW lockstep.
const sw = read('public/sw.js');
const buildInfo = read('src/config/buildInfo.ts');
check(
  'sw.js and buildInfo in lockstep at v122',
  sw.includes("haftawari-shell-v122") && buildInfo.includes("haftawari-shell-v122"),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
