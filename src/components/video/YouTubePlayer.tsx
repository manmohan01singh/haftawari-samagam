import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { layout, useTheme, type ThemeColors } from '../../theme';
import { useAspectHeight } from '../../lib/useAspectHeight';

export interface YouTubePlayerHandle {
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => void;
  /** Mute/unmute the embed (Shorts' muted-autoplay pattern). */
  setMuted: (muted: boolean) => void;
  /**
   * Last embed-reported position, or null before the embed's
   * first infoDelivery report. (F-13, SW v124: native carries
   * the same infoDelivery channel back as web — see the bridge
   * script in the wrapper page below. Before v124 this was
   * always null on native and the rescue hand-back seek was a
   * web-only path.)
   */
  getCurrentTime: () => number | null;
  /**
   * Mini-dock presentation (SW v128, defect 3a): the host calls
   * this on dock/expand with the scale that maps the frozen
   * stage onto the mini window. Native shrinks the iframe
   * INSIDE the wrapper page (see miniDockScaleScript below);
   * the web player implements it as a no-op — web dock geometry
   * is layout-driven (wide web resizes the stage, phone-width
   * web keeps the centre slice by the research ruling).
   */
  setDocked: (docked: boolean, scale: number) => void;
  /**
   * App-level fullscreen presentation (SW v130): while the
   * host's native fullscreen is active it passes the CURRENT
   * fullscreen fit box (re-passed on every window-size change,
   * e.g. the rotation the orientation lock triggers), or null
   * when fullscreen ends. Native sizes the wrapper page's
   * iframe + html + body to the box explicitly — on the user's
   * phone engine the page keeps its first-layout size when the
   * WebView's RN box resizes, so the embed would otherwise stay
   * at the frozen stage size inside the grown stage (the APK
   * v13 screenshot: portrait-era picture in the top-left of a
   * landscape stage). The web player implements it as a no-op —
   * there the embed is a DOM element in the host's tree and
   * follows the stage layout directly.
   */
  setFullscreenBox: (box: { w: number; h: number } | null) => void;
}

/**
 * SW v128 (player fix round, defect 3a) — the native mini dock's
 * full-frame presentation, isolated for one-step revert.
 *
 * The host keeps the stage (and therefore this WebView's
 * surface) at its frozen full size in every mode and clips a
 * 200×112.5 centre window for the dock — stall-proof, but the
 * window shows only the centre slice of the frame, which reads
 * as a zoomed picture. This script scales the iframe INSIDE the
 * wrapper page (transform on the page's own element, in the
 * page's own compositor) so the whole 16:9 frame shrinks into
 * the window. It is a different layer from the v83 attempt,
 * which transformed an RN ANCESTOR of the WebView and forced
 * the native surface to re-raster (the dock stall): here the
 * WebView surface, its layout box and the RN tree never change,
 * and the embed is never reloaded, remounted or re-sourced.
 * Idempotent; re-applied after any WebView reload from the
 * component's dock-state ref.
 *
 * REVERT: set MINI_DOCK_SCALE_INJECTION_ENABLED to false (the
 * reset branch runs everywhere and the dock returns to the
 * centre slice) if the user's phone shows any stall from it.
 */
const MINI_DOCK_SCALE_INJECTION_ENABLED = true;

function miniDockScaleScript(docked: boolean, scale: number): string {
  if (MINI_DOCK_SCALE_INJECTION_ENABLED && docked && scale > 0 && scale < 1) {
    const s = Math.round(scale * 10000) / 10000;
    return (
      "(function(){var f=document.querySelector('iframe');if(f){" +
      "f.style.transformOrigin='center center';" +
      `f.style.transform='scale(${s})';}})();true;`
    );
  }
  return "(function(){var f=document.querySelector('iframe');if(f){f.style.transform='';}})();true;";
}

/**
 * SW v130 — the fullscreen box inside the wrapper page (see
 * setFullscreenBox on the handle). The page's own boxes are
 * sized too, not just the iframe: html/body carry
 * overflow:hidden, so their boxes are clip boxes — sizing only
 * the iframe would leave it clipped to the page's first-layout
 * size. With all three at the target the embed's document (its
 * viewport IS the iframe's box) re-lays out at the fullscreen
 * fit, and the painted frame covers the WebView's box exactly —
 * the WebView box is the host's stage, already centred by the
 * RN geometry, so the page origin is the stage origin and no
 * offset is needed. Null clears every inline size, returning
 * the page to its stylesheet (100%×100% of the frozen stage)
 * for the full / dock / parked presentations, untouched.
 */
function fullscreenBoxScript(box: { w: number; h: number } | null): string {
  const w = box ? Math.max(0, Math.floor(box.w)) : 0;
  const h = box ? Math.max(0, Math.floor(box.h)) : 0;
  if (box) {
    return (
      '(function(){var d=document,f=d.querySelector(\'iframe\');' +
      `var W=${w},H=${h};` +
      "if(f){f.style.width=W+'px';f.style.height=H+'px';}" +
      "if(d.documentElement){d.documentElement.style.width=W+'px';d.documentElement.style.height=H+'px';}" +
      "if(d.body){d.body.style.width=W+'px';d.body.style.height=H+'px';}})();true;"
    );
  }
  return (
    '(function(){var d=document,f=d.querySelector(\'iframe\');' +
    "if(f){f.style.width='';f.style.height='';}" +
    "if(d.documentElement){d.documentElement.style.width='';d.documentElement.style.height='';}" +
    "if(d.body){d.body.style.width='';d.body.style.height='';}})();true;"
  );
}

interface YouTubePlayerProps {
  youtubeVideoId: string;
  /** The WebView finished its first load. */
  onReady?: () => void;
  /**
   * The embed's true playing state, reported via the IFrame
   * API's infoDelivery channel (mirrored into the WebView by
   * the wrapper page's bridge script) — the same protocol the
   * web player consumes.
   */
  onPlayingChange?: (playing: boolean) => void;
  /** Embed-reported position, via the same infoDelivery channel. */
  onTimeUpdate?: (seconds: number) => void;
  /** Fill the parent completely instead of holding a 16:9 box (Shorts). */
  fill?: boolean;
  /** Loop the video when it ends (Shorts behaviour). */
  loop?: boolean;
  /** Start playback as soon as the embed loads (Watch page). */
  autoplay?: boolean;
  /** Start muted (Shorts' first-play pattern). */
  muted?: boolean;
  /** Accepted for prop parity with the web player; the native
   *  WebView facade has no stuck deadline to tune. */
  facadeDeadlineMs?: number;
  /** The poster OUR surfaces show for this video (SW v153): a
   *  library/session video's own thumbnail (custom art) when one
   *  exists. The facade paints THIS, never the raw YouTube
   *  hqdefault, whenever the caller provides it — the raw art is
   *  the recording's original YouTube thumbnail and carries its
   *  old date; a play must open on the video's own poster only.
   *  Null/absent keeps the hqdefault fallback (plain YouTube
   *  videos and Shorts, where that IS the video's own poster). */
  posterUrl?: string | null;
  /**
   * Explicit frame size (SW v134): while the host's native
   * fullscreen mount is active it passes the fullscreen fit
   * and the wrap takes EXACTLY that box — no '100%' width, no
   * aspect-ratio, no measured-height state between the host's
   * geometry and the WebView's RN box. The fullscreen mount
   * is a separate element (the host keys it apart) whose
   * wrapper page is born inside this box. Null/absent keeps
   * the standing stage sizing untouched. The web player
   * accepts and ignores it (there the embed follows the
   * host's DOM layout directly).
   */
  frameSize?: { w: number; h: number } | null;
}

/**
 * Official YouTube embedded player (native): an iframe embed of
 * youtube.com/embed/<id> inside a WebView. The embed is YouTube's own
 * player — its branding, ads and controls are served by YouTube and
 * are never hidden, overlaid or modified.
 *
 * Phase E: the persistent mini player's bar drives the embed
 * through the documented IFrame API — commands are posted into the
 * iframe from the WebView (the embed URL already carries
 * enablejsapi=1). The visible player is unchanged.
 *
 * SW v124 (F-13): the bridge is two-way now — a small script in
 * the wrapper page registers as an IFrame-API listener and
 * forwards the embed's infoDelivery reports (position + player
 * state) into the WebView, mirroring the web player's protocol,
 * so native resume/state consumers read real values instead of
 * the null this file used to return by design.
 *
 * Picture-in-Picture (Route 1, see docs/PIP.md):
 * `allowsPictureInPictureMediaPlayback` enables the platform PiP
 * capability of the WebView itself. On iOS this is real: it sets
 * WKWebViewConfiguration.allowsPictureInPictureMediaPlayback, so a
 * playing video may move into the system PiP window. On Android the
 * prop is a no-op inside react-native-webview — Android PiP is an
 * Activity capability, enabled by the local config plugin
 * (plugins/withPictureInPicture.js). Whether the YouTube embed
 * actually enters PiP is decided by the OS and YouTube's player,
 * never by a custom button in this app, and background playback
 * outside PiP still pauses per YouTube policy.
 */
export const YouTubePlayer = forwardRef<YouTubePlayerHandle, YouTubePlayerProps>(
  function YouTubePlayer({ youtubeVideoId, onReady, onPlayingChange, onTimeUpdate, fill, loop, autoplay, muted, frameSize, posterUrl }, ref) {
    const { colors } = useTheme();
    const styles = useMemo(() => createStyles(colors), [colors]);
    // TV fix (SW v104): measured explicit height for the 16:9 wrap —
    // aspectRatio alone is ignored by old TV Chromium.
    const aspect = useAspectHeight();
    // Same loading facade as the web player (QA issues 5/6): the
    // video's own poster + spinner until the WebView finishes its
    // first load — never over the playing embed.
    const [loaded, setLoaded] = useState(false);
    // SW v153 (stale-poster fix): on an autoplay mount the facade
    // stays until the embed reports PLAYING, not merely until the
    // wrapper page's load ends — onLoadEnd fires for the local
    // wrapper document almost immediately, and lifting there
    // exposed the embed's own cued poster (the raw YouTube
    // thumbnail, old date and all) for the whole boot/buffering
    // window. Keyed by video id like the web player's signals, so
    // an id change on a live instance re-arms the cover instead
    // of inheriting the previous video's played state. A 12 s
    // watchdog per id bounds the cover: if playback never starts
    // (a blocked autoplay), the facade lifts to the embed's own
    // cued state, exactly the pre-v153 behaviour — the cover is
    // pointer-events-none throughout, so the embed's own play
    // tap is reachable even while it is up.
    const [playedFor, setPlayedFor] = useState<string | null>(null);
    const played = playedFor === youtubeVideoId;
    const [coverExpiredFor, setCoverExpiredFor] = useState<string | null>(null);
    const coverExpired = coverExpiredFor === youtubeVideoId;
    useEffect(() => {
      if (played) return;
      const t = setTimeout(() => setCoverExpiredFor(youtubeVideoId), 12000);
      return () => clearTimeout(t);
    }, [youtubeVideoId, played]);
    // Structural handle (same pattern as the session embed): the
    // react-native-webview class type does not survive this
    // project's React 19 JSX typing, but the one method we need is
    // stable.
    const webViewRef = useRef<{ injectJavaScript: (js: string) => void } | null>(null);
    const setWebViewRef = (instance: { injectJavaScript: (js: string) => void } | null): void => {
      webViewRef.current = instance;
    };
    // Latest callbacks, read at event time (updated in an effect
    // — never during render).
    const callbacks = useRef({ onReady, onPlayingChange, onTimeUpdate });
    useEffect(() => {
      callbacks.current = { onReady, onPlayingChange, onTimeUpdate };
    });
    // F-13 (SW v124): the embed's reported position, fed by the
    // infoDelivery channel the wrapper page's bridge script
    // forwards into this WebView — the exact protocol the web
    // player parses (YouTubePlayer.web.tsx).
    const currentTimeRef = useRef<number | null>(null);
    useEffect(() => {
      currentTimeRef.current = null;
    }, [youtubeVideoId]);

    // Mini-dock presentation state (SW v128, defect 3a): the
    // last dock state the host asked for. Kept in a ref so a
    // WebView reload (which rebuilds the wrapper page and wipes
    // the transform) can be healed by re-applying it in
    // onLoadEnd, and so setDocked never re-renders the player.
    const dockStateRef = useRef<{ docked: boolean; scale: number }>({
      docked: false,
      scale: 1,
    });
    const applyDockPresentation = () => {
      webViewRef.current?.injectJavaScript(
        miniDockScaleScript(dockStateRef.current.docked, dockStateRef.current.scale),
      );
    };
    // Fullscreen box state (SW v130): the last box the host
    // asked for, in a ref for the same reason as the dock state
    // — a WebView reload rebuilds the wrapper page (wiping the
    // inline sizes), so onLoadEnd re-applies it; and an
    // unchanged box never re-injects (the host effect re-fires
    // on any window resize, most of them outside fullscreen).
    const fsBoxRef = useRef<{ w: number; h: number } | null>(null);
    const applyFullscreenBox = () => {
      webViewRef.current?.injectJavaScript(fullscreenBoxScript(fsBoxRef.current));
    };

    useImperativeHandle(ref, () => ({
      play: () => postCommand('playVideo'),
      pause: () => postCommand('pauseVideo'),
      seekTo: (seconds: number) =>
        postCommand('seekTo', [Math.max(0, Math.floor(seconds)), true]),
      setMuted: (m: boolean) => {
        if (m) postCommand('mute');
        else {
          postCommand('unMute');
          postCommand('setVolume', [100]);
        }
      },
      getCurrentTime: () => currentTimeRef.current,
      setDocked: (docked: boolean, scale: number) => {
        dockStateRef.current = { docked, scale };
        applyDockPresentation();
      },
      setFullscreenBox: (box: { w: number; h: number } | null) => {
        const prev = fsBoxRef.current;
        const same =
          (prev == null && box == null) ||
          (prev != null && box != null && prev.w === box.w && prev.h === box.h);
        fsBoxRef.current = box;
        if (!same) applyFullscreenBox();
      },
    }));

    // The return half of the bridge: the wrapper page forwards
    // the embed's own postMessage traffic (JSON strings) verbatim;
    // only infoDelivery carries data this player consumes —
    // 'onReady' is already covered by the WebView's onLoadEnd.
    const onMessage = (event: WebViewMessageEvent): void => {
      const raw = event.nativeEvent.data;
      if (typeof raw !== 'string') return;
      // SW v134: the wrapper page reports its own resizes
      // (bridge script below) — the answer is to re-apply the
      // host's standing presentation instructions (the
      // fullscreen box, the dock scale) to the page as it is
      // NOW, so a page whose viewport does track its box
      // self-heals to the same sizes the host last pushed.
      if (raw === 'fsresize') {
        applyFullscreenBox();
        applyDockPresentation();
        return;
      }
      let parsed: { event?: string; info?: { playerState?: number; currentTime?: number } };
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        return;
      }
      if (parsed.event === 'infoDelivery' && parsed.info) {
        if (typeof parsed.info.currentTime === 'number') {
          currentTimeRef.current = parsed.info.currentTime;
          callbacks.current.onTimeUpdate?.(parsed.info.currentTime);
        }
        if (typeof parsed.info.playerState === 'number') {
          if (parsed.info.playerState === 1) {
            // SW v153: the facade's lift signal on autoplay
            // mounts (see the playedFor state above).
            setPlayedFor(youtubeVideoId);
          }
          callbacks.current.onPlayingChange?.(parsed.info.playerState === 1);
        }
      }
    };

    function postCommand(func: string, args: unknown[] = []) {
      const payload = JSON.stringify({ event: 'command', func, args });
      webViewRef.current?.injectJavaScript(
        `(function(){var f=document.querySelector('iframe');if(f&&f.contentWindow){f.contentWindow.postMessage(${JSON.stringify(payload)},'*');}})();true;`,
      );
    }

    // Error 153 fix (first-APK device report, 27 Nov 2026; form
    // corrected the same day per YouTube's Required Minimum
    // Functionality + IFrame API reference, deep-research verified):
    // loading the bare embed URL as the WebView's top-level document
    // gives the player an opaque origin and NO Referer, and error 153
    // is defined as exactly that — "the request does not include the
    // HTTP Referer header". For a locally loaded HTML page the
    // documented remedy is baseUrl (Android loadDataWithBaseURL),
    // which sets the Referer — and the Referer must identify THIS app
    // as `https://<app package id>`, never youtube.com (claiming
    // youtube.com misidentifies the API client; it is the documented
    // cause of error 152 in other players). `origin` and
    // `widget_referrer` carry the same app identity for the JS-API
    // channel. The player itself remains YouTube's own, untouched.
    const APP_ORIGIN = 'https://com.haftawarisamagam.app';
    // Mute is captured once at mount (it lives in the URL — a
    // change would reload the WebView); later changes use the
    // setMuted command. Same rule as the web player.
    const [initialMuted] = useState(() => muted);
    // Autoplay is mount-captured too (fix round 5, N-7): a live
    // preference change must never rebuild the WebView source and
    // restart a playing/paused video on its own.
    const [initialAutoplay] = useState(() => autoplay);
    const embedUrl = `https://www.youtube.com/embed/${encodeURIComponent(youtubeVideoId)}?rel=0&playsinline=1&enablejsapi=1&origin=${APP_ORIGIN}&widget_referrer=${APP_ORIGIN}` + (loop ? `&loop=1&playlist=${encodeURIComponent(youtubeVideoId)}` : '') + (initialAutoplay ? '&autoplay=1' : '') + (initialMuted ? '&mute=1' : '');
    // F-13 bridge script (SW v124): the embed reports its state
    // by posting messages to its parent window — on web the app
    // window hears them directly; here the parent is this
    // wrapper page, so the page (a) registers as a listener with
    // the embed (the same 'listening' handshake the web player
    // sends on iframe load) and (b) forwards the embed's string
    // messages verbatim into the WebView's message channel,
    // where the component parses infoDelivery exactly like the
    // web variant. Only messages FROM our iframe are forwarded.
    const bridgeScript = `<script>(function(){var f=document.querySelector('iframe');if(!f)return;f.addEventListener('load',function(){if(f.contentWindow){f.contentWindow.postMessage(JSON.stringify({event:'listening',id:'watch-player'}),'*');}});window.addEventListener('message',function(e){if(e.source!==f.contentWindow)return;if(typeof e.data!=='string')return;if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(e.data);}});var rszT=null;window.addEventListener('resize',function(){if(rszT)clearTimeout(rszT);rszT=setTimeout(function(){if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage('fsresize');}},150);});})();</script>`;
    const embedHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no"><style>html,body{margin:0;padding:0;background:#000;height:100%;overflow:hidden}iframe{position:absolute;top:0;left:0;width:100%;height:100%;border:0}</style></head><body><iframe src="${embedUrl}" allow="accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>${bridgeScript}</body></html>`;
    return (
      <View
        style={
          frameSize
            ? {
                width: frameSize.w,
                height: frameSize.h,
                backgroundColor: colors.playerBackground,
              }
            : [fill ? styles.wrapFill : styles.wrap, !fill && aspect.heightStyle]
        }
        onLayout={aspect.onLayout}
      >
        <WebView
          ref={setWebViewRef}
          source={{ html: embedHtml, baseUrl: APP_ORIGIN }}
          onLoadEnd={() => {
            setLoaded(true);
            callbacks.current.onReady?.();
            // SW v128: a (re)load rebuilt the wrapper page — if
            // the host currently wants the dock presentation,
            // re-apply it (the stored dock state is the truth).
            applyDockPresentation();
            // SW v130: same for the fullscreen box (a reload
            // during fullscreen — e.g. a network rebuffer — must
            // not drop the picture back to the frozen size).
            applyFullscreenBox();
          }}
          onMessage={onMessage}
          style={styles.webview}
          allowsFullscreenVideo
          allowsInlineMediaPlayback
          allowsPictureInPictureMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          javaScriptEnabled
          domStorageEnabled
          originWhitelist={['https://www.youtube.com', 'https://www.youtube-nocookie.com']}
        />
        {!loaded || (initialAutoplay && !played && !coverExpired) ? (
          <View style={styles.facade} pointerEvents="none">
            <Image
              source={{ uri: posterUrl ?? `https://i.ytimg.com/vi/${encodeURIComponent(youtubeVideoId)}/hqdefault.jpg` }}
              style={styles.poster}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
            <View style={styles.spinnerWrap}>
              <ActivityIndicator color="#FFFFFF" />
            </View>
          </View>
        ) : null}
      </View>
    );
  },
);

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  wrap: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.playerBackground,
  },
  wrapFill: { flex: 1, width: '100%', height: '100%', backgroundColor: colors.playerBackground },
  webview: { flex: 1, backgroundColor: colors.playerBackground },
  facade: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  poster: { width: '100%', height: '100%' },
  spinnerWrap: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
