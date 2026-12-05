import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { greetingAssetUrl, greetingBaseOrigin } from '../../config/greeting';
import type { GreetingPlayerProps } from './greetingPlayerTypes';
import { ensureGreetingCached, getCachedGreetingDir } from './greetingCache';

/**
 * Sign-in greeting player — NATIVE (SW v141).
 *
 * expo-video / Media3 alpha rendering was NOT assumed: the
 * player reuses the app's established WebView route (the
 * YouTube player precedent) and runs the SAME canvas
 * difference-matte keyer as the iOS web route — deterministic
 * on every Android WebView, no reliance on VP9-alpha
 * compositing quirks. The page background and the WebView are
 * transparent, so the sevadar stands over the app behind.
 *
 * Sources: streamed from the app's canonical web origin on
 * first play (the WebView's HTTP cache serves repeats), and
 * from the on-device cache directory once greetingCache has
 * warmed it (relative file names + a file:// base). The page
 * posts back 'playing' | 'ended' | 'error'; policy lives in
 * SignInGreetingOverlay.
 *
 * SW v149 — why the greeting never played in the APK (user
 * report, 5 Dec 2026) and the fix. The keyer page was exercised
 * in a real Chromium with the exact shipped v1 media under the
 * three origin configurations this player can produce:
 *   - streamed, same-origin https  → 'playing', frames land
 *   - streamed, cross-origin with Access-Control-Allow-Origin: *
 *     (what the canonical origin sends) → 'playing', frames land
 *   - on-device cache, file:// base + relative names, under
 *     default Chromium file-origin rules → the page posts
 *     'error' IMMEDIATELY and no frame ever lands: the keyer's
 *     media carries crossOrigin='anonymous', and a CORS-mode
 *     fetch from an opaque file origin has no ACAO to satisfy
 *     it. Whether a given Android WebView build rescues that
 *     fetch via the file-access settings below is a device
 *     quirk — and the cache warms during the FIRST greeting,
 *     so from the second sign-in on, the player preferred
 *     exactly this fragile route, with no fallback: one
 *     'error' post dismissed the overlay silently, forever.
 * The fix is structural, not a settings bet: the player now
 * treats the cache as an ATTEMPT, not a commitment. Any
 * 'error' — or a start watchdog expiring with no 'playing'
 * (5 s for the local attempt, 10 s streamed) — retries ONCE
 * with the streamed source before the failure is reported to
 * the overlay. Only a streamed failure dismisses, so the
 * overlay can never sit frozen/invisible over the app.
 */
function buildHtml(mp4Src: string, plateSrc: string): string {
  const script = `
(function () {
  function post(type) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(type);
  }
  var W = 540, H = 960;
  var canvas = document.getElementById('stage');
  var ctx = canvas.getContext('2d');
  var video = document.createElement('video');
  video.src = ${JSON.stringify(mp4Src)};
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  var plate = new Image();
  plate.crossOrigin = 'anonymous';
  plate.src = ${JSON.stringify(plateSrc)};
  var work = document.createElement('canvas');
  work.width = W; work.height = H;
  var wctx = work.getContext('2d', { willReadFrequently: true });
  var plateData = null, out = null, notified = false, dead = false;
  function fail() { if (!dead) { dead = true; post('error'); } }
  video.addEventListener('error', fail);
  video.addEventListener('ended', function () { post('ended'); });
  plate.addEventListener('error', fail);
  plate.addEventListener('load', function () {
    var pc = document.createElement('canvas');
    pc.width = W; pc.height = H;
    var pctx = pc.getContext('2d', { willReadFrequently: true });
    if (!wctx || !pctx) { fail(); return; }
    pctx.drawImage(plate, 0, 0, W, H);
    plateData = pctx.getImageData(0, 0, W, H).data;
    out = wctx.createImageData(W, H);
    video.muted = false;
    var p = video.play();
    if (p && p.catch) p.catch(function () {
      video.muted = true;
      video.play().catch(fail);
    });
    requestAnimationFrame(tick);
  });
  function tick() {
    if (dead) return;
    requestAnimationFrame(tick);
    if (!plateData || !out || video.readyState < 2 || video.paused || video.ended) return;
    wctx.drawImage(video, 0, 0, W, H);
    var frame = wctx.getImageData(0, 0, W, H);
    var src = frame.data, dst = out.data, pp = plateData;
    for (var i = 0; i < src.length; i += 4) {
      var dr = src[i] - pp[i]; if (dr < 0) dr = -dr;
      var dg = src[i + 1] - pp[i + 1]; if (dg < 0) dg = -dg;
      var db = src[i + 2] - pp[i + 2]; if (db < 0) db = -db;
      var d = Math.max(dr, dg, db);
      // SW v142 fringe fix — identical math to the web
      // canvas keyer: higher floor, a remap that zeroes the
      // low-alpha rim band, the un-blend, then a despill on
      // not-fully-opaque pixels (no green in the sevadar's
      // clothes, so green above max(r, b) is plate spill).
      var a = (d - 16) / 24;
      if (a <= 0) { dst[i + 3] = 0; continue; }
      if (a > 1) a = 1;
      a = a <= 0.22 ? 0 : (a - 0.22) / 0.78;
      if (a <= 0) { dst[i + 3] = 0; continue; }
      var inv = 1 - a;
      var r = (src[i] - inv * pp[i]) / a;
      var g = (src[i + 1] - inv * pp[i + 1]) / a;
      var b = (src[i + 2] - inv * pp[i + 2]) / a;
      r = Math.min(255, Math.max(0, r));
      g = Math.min(255, Math.max(0, g));
      b = Math.min(255, Math.max(0, b));
      if (a < 1) {
        var gCap = Math.max(r, b) + 8;
        if (g > gCap) g = gCap;
      }
      dst[i] = r;
      dst[i + 1] = g;
      dst[i + 2] = b;
      dst[i + 3] = a * 255;
    }
    ctx.putImageData(out, 0, 0);
    if (!notified) { notified = true; post('playing'); }
  }
})();
`;
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">' +
    '<style>html,body{margin:0;padding:0;background:transparent;height:100%;overflow:hidden}' +
    'canvas{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:contain;object-position:50% 50%}</style>' +
    '</head><body><canvas id="stage" width="540" height="960"></canvas><script>' +
    script +
    '</script></body></html>'
  );
}

/** Start budgets for one playback attempt (SW v149): the local
 *  cache attempt must produce a first keyed frame fast — if it
 *  has not, the file route is broken on this WebView (origin
 *  rules) and waiting only delays the fallback. The streamed
 *  attempt gets longer for a slow first fetch. Either budget
 *  expiring falls back / dismisses — never a frozen overlay. */
const CACHE_START_BUDGET_MS = 5000;
const STREAM_START_BUDGET_MS = 10000;

type GreetingRoute = 'cache' | 'stream';

export function GreetingPlayer({ onEnded, onError, onPlaying }: GreetingPlayerProps) {
  const cbRef = useRef({ onEnded, onError, onPlaying });
  useEffect(() => {
    cbRef.current = { onEnded, onError, onPlaying };
  });
  const [localDir, setLocalDir] = useState<string | null | undefined>(undefined);
  // Which source the current WebView attempt uses. Starts null
  // (nothing mounted) until the cache lookup resolves; the
  // cache is preferred when present, the stream otherwise.
  const [route, setRoute] = useState<GreetingRoute | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    let alive = true;
    void getCachedGreetingDir().then((dir) => {
      if (!alive) return;
      setLocalDir(dir);
      setRoute(dir ? 'cache' : 'stream');
    });
    // Warm the device cache for the NEXT sign-in regardless of
    // which source this play uses.
    ensureGreetingCached();
    return () => {
      alive = false;
    };
  }, []);

  // One attempt has failed (page 'error', WebView error, or
  // the start watchdog below): a failed CACHE attempt retries
  // once with the streamed source; a failed STREAM attempt is
  // the real failure and is reported to the overlay, which
  // dismisses cleanly.
  const failAttempt = useCallback(() => {
    if (route === 'cache') {
      startedRef.current = false;
      setRoute('stream');
    } else {
      cbRef.current.onError();
    }
  }, [route]);

  // Start watchdog for the current attempt.
  useEffect(() => {
    if (!route) return undefined;
    startedRef.current = false;
    const budget = route === 'cache' ? CACHE_START_BUDGET_MS : STREAM_START_BUDGET_MS;
    const timer = setTimeout(() => {
      if (!startedRef.current) failAttempt();
    }, budget);
    return () => clearTimeout(timer);
  }, [route, failAttempt]);

  const source = useMemo(() => {
    if (!route) return null;
    if (route === 'cache' && localDir) {
      return {
        html: buildHtml('signin-greeting.mp4', 'greeting-bg.jpg'),
        baseUrl: localDir,
      };
    }
    return {
      html: buildHtml(greetingAssetUrl('mp4'), greetingAssetUrl('plate')),
      baseUrl: greetingBaseOrigin(),
    };
  }, [route, localDir]);

  if (!source || !route) return <View style={styles.fill} />;

  return (
    <WebView
      // One WebView per attempt: a route switch remounts, so a
      // poisoned page (errored media, tainted canvas loop) is
      // discarded whole, never reused.
      key={route}
      originWhitelist={['*']}
      source={source}
      style={styles.webview}
      containerStyle={styles.fill}
      javaScriptEnabled
      domStorageEnabled={false}
      mediaPlaybackRequiresUserAction={false}
      allowsInlineMediaPlayback
      allowFileAccess
      allowFileAccessFromFileURLs
      allowUniversalAccessFromFileURLs
      onMessage={(event) => {
        const type = event.nativeEvent.data;
        if (type === 'playing') {
          startedRef.current = true;
          cbRef.current.onPlaying();
        } else if (type === 'ended') cbRef.current.onEnded();
        else if (type === 'error') failAttempt();
      }}
      onError={failAttempt}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: 'transparent' },
  webview: { flex: 1, backgroundColor: 'transparent' },
});
