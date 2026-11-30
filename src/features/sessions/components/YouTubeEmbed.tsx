import React, {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { layout, useTheme, type ThemeColors } from '../../../theme';
import { useAspectHeight } from '../../../lib/useAspectHeight';

/** Minimal structural handle for the WebView (only what sync needs). */
interface WebViewHandle {
  injectJavaScript: (js: string) => void;
}

export interface YouTubeEmbedHandle {
  /** Seek the official player to an absolute position (seconds). */
  seekTo: (seconds: number) => void;
  play: () => void;
  pause: () => void;
  /** Web only: fullscreen the embed element itself (the live-mode
   *  replacement for the fullscreen button controls=0 removes).
   *  Native uses the WebView's own fullscreen support instead. */
  goFullscreen?: () => void;
  /** Live-overlay transport (redesign v2): documented IFrame API
   *  volume/quality commands, driven by the overlay's volume
   *  cluster and settings sheet through playerBridge. */
  setVolume: (volume: number) => void;
  mute: () => void;
  unMute: () => void;
  setPlaybackQuality: (quality: string) => void;
}

/** The player's own volume read-back (IFrame API getVolume /
 *  isMuted): reported on ready and whenever it changes. */
export interface EmbedVolumeState {
  volume: number;
  muted: boolean;
}

/** The player's own quality read-back (getPlaybackQuality /
 *  getAvailableQualityLevels): reported on ready and on every
 *  playback-quality change. */
export interface EmbedQualityState {
  current: string | null;
  levels: string[];
}

interface YouTubeEmbedProps {
  youtubeVideoId: string;
  /** Position (seconds) the player starts at — the session offset. */
  startSeconds: number;
  autoplay?: boolean;
  /** Player-reported position, ~every 3s while the player exists. */
  onTimeUpdate?: (seconds: number) => void;
  onReady?: () => void;
  /**
   * Live-session mode (Phase 1, 29 Nov 2026): load the embed with
   * the documented `controls=0` player variable so no seek bar and
   * no total duration shows during NOW PLAYING; the app supplies
   * its own elapsed-only live transport. Completed sessions keep
   * the default controls.
   */
  hideControls?: boolean;
  /** The embed's reported transport state (YT playerState 1). */
  onPlayingChange?: (playing: boolean) => void;
  /** The embed's reported volume state (redesign v2). */
  onVolumeState?: (state: EmbedVolumeState) => void;
  /** The embed's reported quality state (redesign v2). */
  onQualityState?: (state: EmbedQualityState) => void;
}

/**
 * Official YouTube embedded player (IFrame API inside a WebView).
 *
 * The embed is loaded with its DEFAULT controls and branding — nothing
 * is hidden, covered or re-skinned, per YouTube's terms and the project
 * rules — EXCEPT in a session's NOW PLAYING window, where the caller
 * passes hideControls and the player loads with the documented
 * controls=0 variable for a live-broadcast presentation (the app
 * draws its own elapsed-only transport). Synchronization is achieved
 * only through the documented IFrame API: the `start` player variable
 * for late joiners, and `seekTo()` for drift correction / re-sync.
 *
 * Picture-in-Picture (Route 1, see docs/PIP.md):
 * `allowsPictureInPictureMediaPlayback` enables the WebView's own PiP
 * capability — real on iOS (WKWebViewConfiguration flag); on Android
 * the prop is a no-op in react-native-webview and PiP is an Activity
 * capability enabled by plugins/withPictureInPicture.js instead.
 * Actual PiP entry is decided by the OS and YouTube's player; this
 * app adds no PiP button, and playback outside PiP still pauses when
 * the app is left, per YouTube policy.
 */
export const YouTubeEmbed = memo(
  forwardRef<YouTubeEmbedHandle, YouTubeEmbedProps>(
  function YouTubeEmbed(
    { youtubeVideoId, startSeconds, autoplay = false, onTimeUpdate, onReady, hideControls = false, onPlayingChange, onVolumeState, onQualityState },
    ref,
  ) {
    const { colors } = useTheme();
    const styles = useMemo(() => createStyles(colors), [colors]);
    // TV fix (SW v104): measured explicit height for the 16:9 wrap —
    // aspectRatio alone is ignored by old TV Chromium.
    const aspect = useAspectHeight();
    // Freeze the start offset at mount (UX perf pass): the caller
    // passes a LIVE session offset that changes on every clock tick,
    // and the WebView source html is built from it — without freezing,
    // the source changed every tick and the WebView reloaded. The
    // parent remounts this component (key = video + playing/replay)
    // when a new start is needed; drift is corrected via seekTo.
    const [initialStartSeconds] = useState(() =>
      Math.max(0, Math.floor(startSeconds)),
    );
    // Autoplay + hideControls are baked into the WebView source
    // html, so they are captured once at mount like the start
    // offset (seamless-player fix, 29 Nov 2026 — parity with the
    // web variant): the host owns this embed across the session
    // surface AND the dock, and a live prop flip would rebuild
    // the source and reload the player mid-watch. Presentation
    // changes travel through the host's playerEpoch remount.
    const [initialAutoplay] = useState(() => autoplay);
    const [initialHideControls] = useState(() => hideControls);
    // Loading facade (same as the web embed): real thumbnail +
    // spinner until the player posts 'ready'; pointer-events-none
    // and removed on ready — never over the playing embed.
    const [readyVideoId, setReadyVideoId] = useState<string | null>(null);
    const webViewRef = useRef<WebViewHandle | null>(null);
    const setWebViewRef = (instance: WebViewHandle | null): void => {
      webViewRef.current = instance;
    };

    const run = useCallback((js: string) => {
      webViewRef.current?.injectJavaScript(`${js}; true;`);
    }, []);

    useImperativeHandle(ref, () => ({
      seekTo: (seconds: number) =>
        run(`window.__sessionPlayer && window.__sessionPlayer.seekTo(${Math.max(0, Math.floor(seconds))}, true)`),
      play: () => run('window.__sessionPlayer && window.__sessionPlayer.playVideo()'),
      pause: () => run('window.__sessionPlayer && window.__sessionPlayer.pauseVideo()'),
      setVolume: (volume: number) =>
        run(`window.__sessionPlayer && window.__sessionPlayer.setVolume(${Math.max(0, Math.min(100, Math.floor(volume)))})`),
      mute: () => run('window.__sessionPlayer && window.__sessionPlayer.mute()'),
      unMute: () => run('window.__sessionPlayer && window.__sessionPlayer.unMute()'),
      setPlaybackQuality: (quality: string) =>
        run(`window.__sessionPlayer && window.__sessionPlayer.setPlaybackQuality(${JSON.stringify(quality)})`),
    }));

    const html = buildEmbedHtml(youtubeVideoId, initialStartSeconds, initialAutoplay, initialHideControls);

    const onMessage = (event: WebViewMessageEvent): void => {
      const msg = event.nativeEvent.data;
      if (msg === 'ready') {
        setReadyVideoId(youtubeVideoId);
        onReady?.();
      } else if (msg.startsWith('time:')) {
        const seconds = Number.parseFloat(msg.slice(5));
        if (Number.isFinite(seconds)) onTimeUpdate?.(seconds);
      } else if (msg.startsWith('state:')) {
        onPlayingChange?.(msg.slice(6) === '1');
      } else if (msg.startsWith('volume:')) {
        // 'volume:<0-100>:<muted 0|1>' — the player's own read-back.
        const parts = msg.slice(7).split(':');
        const volume = Number.parseFloat(parts[0]);
        if (Number.isFinite(volume)) {
          onVolumeState?.({ volume, muted: parts[1] === '1' });
        }
      } else if (msg.startsWith('quality:')) {
        // 'quality:<current>:<level,level,…>' — current may be
        // empty until the player settles; levels are the player's
        // own available list for this video.
        const rest = msg.slice(8);
        const splitAt = rest.indexOf(':');
        if (splitAt >= 0) {
          const current = rest.slice(0, splitAt);
          const levels = rest.slice(splitAt + 1).split(',').filter(Boolean);
          onQualityState?.({ current: current || null, levels });
        }
      }
    };

    return (
      <View style={[styles.wrap, aspect.heightStyle]} onLayout={aspect.onLayout}>
        <WebView
          ref={setWebViewRef}
          source={{ html, baseUrl: 'https://com.haftawarisamagam.app' }}
          originWhitelist={['*']}
          javaScriptEnabled
          domStorageEnabled
          allowsFullscreenVideo
          allowsPictureInPictureMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          onMessage={onMessage}
          style={styles.webview}
        />
        {readyVideoId !== youtubeVideoId ? (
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
  }),
);

function buildEmbedHtml(videoId: string, startSeconds: number, autoplay: boolean, hideControls: boolean): string {
  const config = JSON.stringify({
    videoId,
    start: startSeconds,
    autoplay: autoplay ? 1 : 0,
    controls: hideControls ? 0 : 1,
  });
  return [
    '<!DOCTYPE html><html><head>',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />',
    '<style>html,body{margin:0;padding:0;background:#000;height:100%;overflow:hidden}',
    '#player{position:absolute;top:0;left:0;width:100%;height:100%}</style>',
    '<script src="https://www.youtube.com/iframe_api"></script>',
    '</head><body><div id="player"></div><script>',
    'var CFG = ' + config + ';',
    'function post(m){ if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(m); }',
    // Volume / quality read-back (live-controls redesign v2): the
    // in-page player is the full IFrame API, so these are the
    // player\'s OWN values — getVolume / isMuted /
    // getPlaybackQuality / getAvailableQualityLevels. There is no
    // volume-change event in the API, so volume is polled with
    // the time tick and posted only when it actually changed;
    // quality is posted on ready and on onPlaybackQualityChange.
    'var lastVolumePost = "";',
    'function reportVolume(){',
    '  var p = window.__sessionPlayer;',
    '  if (!p || !p.getVolume) return;',
    '  try {',
    '    var m = "volume:" + p.getVolume() + ":" + (p.isMuted() ? "1" : "0");',
    '    if (m !== lastVolumePost) { lastVolumePost = m; post(m); }',
    '  } catch (e) {}',
    '}',
    'function reportQuality(){',
    '  var p = window.__sessionPlayer;',
    '  if (!p || !p.getPlaybackQuality) return;',
    '  try {',
    '    var levels = p.getAvailableQualityLevels ? p.getAvailableQualityLevels() : [];',
    '    post("quality:" + (p.getPlaybackQuality() || "") + ":" + levels.join(","));',
    '  } catch (e) {}',
    '}',
    'function onYouTubeIframeAPIReady(){',
    '  window.__sessionPlayer = new YT.Player("player", {',
    '    videoId: CFG.videoId,',
    '    playerVars: { start: CFG.start, autoplay: CFG.autoplay, controls: CFG.controls, rel: 0, playsinline: 1, origin: "https://com.haftawarisamagam.app", widget_referrer: "https://com.haftawarisamagam.app" },',
    '    events: { onReady: function(){ post("ready"); reportVolume(); reportQuality(); },',
    '              onStateChange: function(e){ post("state:" + e.data); },',
    '              onPlaybackQualityChange: function(){ reportQuality(); } }',
    '  });',
    '  setInterval(function(){',
    '    var p = window.__sessionPlayer;',
    '    if (p && p.getCurrentTime) { try { post("time:" + p.getCurrentTime()); } catch (e) {} }',
    '    reportVolume();',
    '  }, 3000);',
    '}',
    '</script></body></html>',
  ].join('\n');
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  wrap: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.playerBackground,
  },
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
