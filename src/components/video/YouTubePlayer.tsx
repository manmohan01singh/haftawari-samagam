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
  function YouTubePlayer({ youtubeVideoId, onReady, onPlayingChange, onTimeUpdate, fill, loop, autoplay, muted }, ref) {
    const { colors } = useTheme();
    const styles = useMemo(() => createStyles(colors), [colors]);
    // TV fix (SW v104): measured explicit height for the 16:9 wrap —
    // aspectRatio alone is ignored by old TV Chromium.
    const aspect = useAspectHeight();
    // Same loading facade as the web player (QA issues 5/6): the real
    // thumbnail + spinner until the WebView finishes its first load,
    // removed immediately afterwards — never over the playing embed.
    const [loaded, setLoaded] = useState(false);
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
    }));

    // The return half of the bridge: the wrapper page forwards
    // the embed's own postMessage traffic (JSON strings) verbatim;
    // only infoDelivery carries data this player consumes —
    // 'onReady' is already covered by the WebView's onLoadEnd.
    const onMessage = (event: WebViewMessageEvent): void => {
      const raw = event.nativeEvent.data;
      if (typeof raw !== 'string') return;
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
    const bridgeScript = `<script>(function(){var f=document.querySelector('iframe');if(!f)return;f.addEventListener('load',function(){if(f.contentWindow){f.contentWindow.postMessage(JSON.stringify({event:'listening',id:'watch-player'}),'*');}});window.addEventListener('message',function(e){if(e.source!==f.contentWindow)return;if(typeof e.data!=='string')return;if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(e.data);}});})();</script>`;
    const embedHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no"><style>html,body{margin:0;padding:0;background:#000;height:100%;overflow:hidden}iframe{position:absolute;top:0;left:0;width:100%;height:100%;border:0}</style></head><body><iframe src="${embedUrl}" allow="accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>${bridgeScript}</body></html>`;
    return (
      <View style={[fill ? styles.wrapFill : styles.wrap, !fill && aspect.heightStyle]} onLayout={aspect.onLayout}>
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
        {!loaded ? (
          <View style={styles.facade} pointerEvents="none">
            <Image
              source={{ uri: `https://i.ytimg.com/vi/${encodeURIComponent(youtubeVideoId)}/hqdefault.jpg` }}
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
