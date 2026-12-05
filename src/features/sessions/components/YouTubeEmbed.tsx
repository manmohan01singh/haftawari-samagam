import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActivityIndicator, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { layout, useTheme, type ThemeColors } from '../../../theme';
import { useAspectHeight } from '../../../lib/useAspectHeight';
import {
  FACADE_DEADLINE_MS,
  embedErrorAction,
  embedFacadeBeginRetry,
  embedFacadeOnDeadline,
  embedFacadeOnError,
  embedFacadeOnReady,
  initialEmbedFacadeState,
  type EmbedErrorAction,
  type EmbedFacadeState,
} from '../embedErrors';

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
  /** App-level fullscreen presentation (SW v130): while the
   *  host's native fullscreen is active it passes the CURRENT
   *  fullscreen fit box (re-passed on every window-size change),
   *  or null when fullscreen ends. Native sizes the page's
   *  player element + html + body to the box explicitly — on
   *  the user's phone engine the wrapper page keeps its
   *  first-layout size when the WebView's RN box resizes, so
   *  the embed would otherwise stay at the frozen stage size
   *  inside the grown stage (the APK v13 fullscreen
   *  screenshot). Optional: the web embed does not implement
   *  it — there the embed is a DOM element in the host's tree
   *  and follows the stage layout directly. */
  setFullscreenBox?: (box: { w: number; h: number } | null) => void;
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
  /** The video's title, shown on the terminal error card
   *  (F-15/F-16, SW v122): when the owner forbids embedding
   *  (101/150) the card names the video and links out to it on
   *  YouTube. Optional — the card works without it. */
  title?: string;
  /** Every IFrame onError the player reports, with its policy
   *  action (F-15/F-16, SW v122) — an observability hook for the
   *  host (logging; the 100/'unavailable' prune flag rides here
   *  until the catalogue sync has somewhere to record it). The
   *  embed's own recovery (deadline, one bounded retry, card)
   *  does not depend on this callback. */
  onEmbedError?: (code: number, action: EmbedErrorAction) => void;
  /**
   * Explicit frame size (SW v134): while the host's native
   * fullscreen mount is active it passes the fullscreen fit
   * and the wrap takes EXACTLY that box — no '100%' width, no
   * aspect-ratio, no measured-height state between the host's
   * geometry and the WebView's RN box. The fullscreen mount
   * is a separate element (the host keys it apart) whose
   * page is born inside this box. Null/absent keeps the
   * standing stage sizing untouched. The web embed accepts
   * and ignores it (there the embed follows the host's DOM
   * layout directly).
   */
  frameSize?: { w: number; h: number } | null;
  /** The poster OUR surfaces show for this video (SW v153): the
   *  session video's own thumbnail (custom art) when one exists.
   *  The facade and the until-playing cover paint THIS, never
   *  the raw YouTube hqdefault — the raw art is the recording's
   *  original YouTube thumbnail and carries its old date; a play
   *  must open on the video's own poster only. Null/absent keeps
   *  the hqdefault fallback. */
  posterUrl?: string | null;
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
    { youtubeVideoId, startSeconds, autoplay = false, onTimeUpdate, onReady, hideControls = false, onPlayingChange, onVolumeState, onQualityState, title, onEmbedError, frameSize, posterUrl },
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
    //
    // F-15/F-16 (SW v122): the facade is driven by the embedErrors
    // deadline machine, not by 'ready' alone. A blocked iframe_api
    // load posts NO event of any kind, so 'ready'-only logic spun
    // forever; now a silent facade expires at FACADE_DEADLINE_MS,
    // earns ONE fresh-player retry, and then lands on an honest
    // per-code card. Player onError codes drive the same machine.
    const [facade, setFacade] = useState<EmbedFacadeState>(initialEmbedFacadeState);
    const facadeRef = useRef(facade);
    const retriesUsedRef = useRef(0);
    // Bumped on every (re)try: keying the WebView with it mounts a
    // genuinely fresh player instead of re-pointing the dead one.
    const [playerEpoch, setPlayerEpoch] = useState(0);
    // SW v153 (stale-poster fix): the until-playing cover — twin
    // of the web embed's. The facade machine settles at 'ready',
    // after which the embed's own cued poster (the RAW YouTube
    // thumbnail, old date and all) was exposed for the whole
    // boot/buffering window — on native that window is the long
    // one (the WebView's page boots well after 'ready'). On an
    // autoplay mount a separate cover — the video's OWN poster —
    // stays over the embed until it reports PLAYING; it drops
    // when the machine reaches 'failed' (the honest card must
    // show) or at a 12 s watchdog (blocked autoplay falls back
    // to the embed's own cued state, as before v153). Signals
    // are keyed by playerEpoch so a retry re-arms the cover.
    // Pointer-events-none throughout: the embed's own play tap
    // stays reachable under the cover.
    const [playedEpoch, setPlayedEpoch] = useState(-1);
    const [coverExpiredEpoch, setCoverExpiredEpoch] = useState(-1);
    useEffect(() => {
      if (!initialAutoplay || playedEpoch === playerEpoch) return;
      const t = setTimeout(() => setCoverExpiredEpoch(playerEpoch), 12000);
      return () => clearTimeout(t);
    }, [playerEpoch, playedEpoch, initialAutoplay]);
    const applyFacade = useCallback((next: EmbedFacadeState) => {
      facadeRef.current = next;
      setFacade(next);
    }, []);
    // A failure (error code or deadline expiry) settles here: when
    // the policy allows the one bounded retry, spend it on a fresh
    // player; otherwise the machine's failed state renders the card.
    const settleFailure = useCallback(
      (next: EmbedFacadeState) => {
        if (next.kind === 'errored' || next.kind === 'deadline-expired') {
          const attempt = embedFacadeBeginRetry(next, retriesUsedRef.current);
          if (attempt.kind === 'retrying') {
            retriesUsedRef.current += 1;
            applyFacade(attempt);
            setPlayerEpoch((e) => e + 1);
            return;
          }
          applyFacade(attempt);
          return;
        }
        applyFacade(next);
      },
      [applyFacade],
    );
    const handlePlayerReady = useCallback(() => {
      applyFacade(embedFacadeOnReady(facadeRef.current));
    }, [applyFacade]);
    const handlePlayerError = useCallback(
      (code: number) => {
        // 153 is an app-side identity fault (missing Referer):
        // leave a trace even though the bounded retry usually
        // recovers it — a silent 153 would mask a config break.
        if (code === 153) {
          console.warn('[embed] IFrame error 153 (no Referer / API-client identity)');
        }
        onEmbedError?.(code, embedErrorAction(code));
        settleFailure(embedFacadeOnError(facadeRef.current, code));
      },
      [onEmbedError, settleFailure],
    );
    // The deadline: armed whenever a fresh player is loading
    // (initial mount or the bounded retry), disarmed the moment
    // any signal settles the facade.
    useEffect(() => {
      if (facade.kind !== 'awaiting-ready' && facade.kind !== 'retrying') return;
      const t = setTimeout(() => {
        settleFailure(embedFacadeOnDeadline(facadeRef.current));
      }, FACADE_DEADLINE_MS);
      return () => clearTimeout(t);
    }, [facade.kind, playerEpoch, settleFailure]);
    // Manual retry from the failed card: a fresh budget under the
    // user's own tap (the machine's budget bounds AUTOMATIC
    // retries only — a person asking again is a new attempt).
    const manualRetry = useCallback(() => {
      retriesUsedRef.current = 0;
      applyFacade(initialEmbedFacadeState());
      setPlayerEpoch((e) => e + 1);
    }, [applyFacade]);
    const webViewRef = useRef<WebViewHandle | null>(null);
    const setWebViewRef = (instance: WebViewHandle | null): void => {
      webViewRef.current = instance;
    };

    const run = useCallback((js: string) => {
      webViewRef.current?.injectJavaScript(`${js}; true;`);
    }, []);
    // Fullscreen box state (SW v130): the last box the host
    // asked for. Kept in a ref so a fresh player (the bounded
    // retry / a manual retry remounts the WebView with a new
    // epoch, rebuilding the page and wiping the inline sizes)
    // can be re-sized from the 'ready' message below, and so an
    // unchanged box never re-injects.
    const fsBoxRef = useRef<{ w: number; h: number } | null>(null);
    const applyFullscreenBox = useCallback(() => {
      run(fullscreenBoxScript(fsBoxRef.current));
    }, [run]);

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
      setFullscreenBox: (box: { w: number; h: number } | null) => {
        const prev = fsBoxRef.current;
        const same =
          (prev == null && box == null) ||
          (prev != null && box != null && prev.w === box.w && prev.h === box.h);
        fsBoxRef.current = box;
        if (!same) applyFullscreenBox();
      },
    }));

    const html = buildEmbedHtml(youtubeVideoId, initialStartSeconds, initialAutoplay, initialHideControls);

    const onMessage = (event: WebViewMessageEvent): void => {
      const msg = event.nativeEvent.data;
      if (msg === 'fsresize') {
        // SW v134: the page reports its own resizes (see
        // buildEmbedHtml) — re-apply the host's standing
        // fullscreen box to the page as it is now, so a page
        // whose viewport tracks its box self-heals to the
        // pushed size.
        applyFullscreenBox();
        return;
      }
      if (msg === 'ready') {
        handlePlayerReady();
        // SW v130: a fresh player rebuilt the page (retry
        // remount) — if the host's fullscreen box is active,
        // re-apply it to the new page.
        if (fsBoxRef.current != null) applyFullscreenBox();
        onReady?.();
      } else if (msg.startsWith('error:')) {
        // IFrame onError (F-15/F-16, SW v122): 'error:<code>'.
        const code = Number.parseFloat(msg.slice(6));
        handlePlayerError(Number.isFinite(code) ? code : NaN);
      } else if (msg.startsWith('time:')) {
        const seconds = Number.parseFloat(msg.slice(5));
        if (Number.isFinite(seconds)) onTimeUpdate?.(seconds);
      } else if (msg.startsWith('state:')) {
        if (msg.slice(6) === '1') {
          // SW v153: the until-playing cover's lift signal.
          setPlayedEpoch(playerEpoch);
        }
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

    const facadeLoading = facade.kind === 'awaiting-ready' || facade.kind === 'retrying';
    return (
      <View
        style={
          frameSize
            ? {
                width: frameSize.w,
                height: frameSize.h,
                backgroundColor: colors.playerBackground,
              }
            : [styles.wrap, aspect.heightStyle]
        }
        onLayout={aspect.onLayout}
      >
        <WebView
          key={playerEpoch}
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
        {facadeLoading ? (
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
        {initialAutoplay &&
        playedEpoch !== playerEpoch &&
        coverExpiredEpoch !== playerEpoch &&
        facade.kind !== 'failed' ? (
          // SW v153: the until-playing cover (see the state note
          // above) — the video's OWN poster over the embed's
          // ready-to-first-frame window.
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
        {facade.kind === 'failed' ? (
          <EmbedFailureCard
            reason={facade.reason}
            title={title}
            youtubeVideoId={youtubeVideoId}
            onRetry={manualRetry}
            styles={styles}
          />
        ) : null}
      </View>
    );
  }),
);

/**
 * The honest end of a dead embed (F-15/F-16, SW v122): rendered
 * only when the deadline machine reaches 'failed'. Per policy
 * reason — 101/150 names the video and links out to YouTube (the
 * owner's embedding choice cannot be retried away), 100 says the
 * video is gone, and an exhausted retry budget offers one manual
 * Retry under the viewer's own tap. Text is white on the black
 * player box, like YouTube's own error cards, in both themes.
 */
function EmbedFailureCard({
  reason,
  title,
  youtubeVideoId,
  onRetry,
  styles,
}: {
  reason: 'terminal-not-embeddable' | 'unavailable' | 'retries-exhausted' | 'deadline-retries-exhausted';
  title?: string;
  youtubeVideoId: string;
  onRetry: () => void;
  styles: ReturnType<typeof createStyles>;
}) {
  if (reason === 'terminal-not-embeddable') {
    return (
      <View style={styles.card}>
        <Text style={styles.cardMessage}>This video can’t be played in the app</Text>
        {title ? <Text style={styles.cardTitle} numberOfLines={2}>{title}</Text> : null}
        <Text style={styles.cardDetail}>
          The video’s owner has turned off playback on other sites. You can watch it on YouTube:
        </Text>
        <Pressable
          style={styles.cardButton}
          accessibilityRole="link"
          accessibilityLabel="Watch on YouTube"
          onPress={() => {
            void Linking.openURL(
              `https://www.youtube.com/watch?v=${encodeURIComponent(youtubeVideoId)}`,
            ).catch(() => undefined);
          }}
        >
          <Text style={styles.cardButtonText}>Watch on YouTube</Text>
        </Pressable>
      </View>
    );
  }
  if (reason === 'unavailable') {
    return (
      <View style={styles.card}>
        <Text style={styles.cardMessage}>This video is no longer available</Text>
        {title ? <Text style={styles.cardTitle} numberOfLines={2}>{title}</Text> : null}
        <Text style={styles.cardDetail}>
          It may have been removed or made private on YouTube.
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.card}>
      <Text style={styles.cardMessage}>This video couldn’t be loaded</Text>
      {title ? <Text style={styles.cardTitle} numberOfLines={2}>{title}</Text> : null}
      <Text style={styles.cardDetail}>
        The player didn’t respond. Check your connection and try again.
      </Text>
      <Pressable
        style={styles.cardButton}
        accessibilityRole="button"
        accessibilityLabel="Retry"
        onPress={onRetry}
      >
        <Text style={styles.cardButtonText}>Retry</Text>
      </Pressable>
    </View>
  );
}

/**
 * SW v130 — the fullscreen box inside the embed page (see
 * setFullscreenBox on the handle). Sizes the page's own boxes
 * too, not just the player element: html/body carry
 * overflow:hidden, so their boxes are clip boxes — sizing only
 * the player would leave it clipped to the page's first-layout
 * size. The player element is addressed twice over because the
 * IFrame API REPLACES the #player div with an iframe that
 * keeps the id — before the API runs #player is the div
 * (sizing it makes the API build the iframe at the right
 * size); after, #player and the iframe are the same node. Null
 * clears every inline size, returning the page to its
 * stylesheet (100%×100% of the frozen stage).
 */
function fullscreenBoxScript(box: { w: number; h: number } | null): string {
  if (box) {
    const w = Math.max(0, Math.floor(box.w));
    const h = Math.max(0, Math.floor(box.h));
    return (
      '(function(){var d=document;' +
      `var W=${w},H=${h};` +
      "var els=[d.documentElement,d.body,d.querySelector('#player'),d.querySelector('iframe')];" +
      'for(var i=0;i<els.length;i++){var e=els[i];if(e){e.style.width=W+\'px\';e.style.height=H+\'px\';}}' +
      '})()'
    );
  }
  return (
    '(function(){var d=document;' +
    "var els=[d.documentElement,d.body,d.querySelector('#player'),d.querySelector('iframe')];" +
    'for(var i=0;i<els.length;i++){var e=els[i];if(e){e.style.width=\'\';e.style.height=\'\';}}' +
    '})()'
  );
}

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
    // SW v134: report the page's own resizes (debounced) so
    // the host can re-apply its standing fullscreen box — a
    // page whose viewport tracks its WebView box self-heals
    // to the pushed size instead of sitting on a stale one.
    'var rszT=null;',
    'window.addEventListener("resize",function(){ if(rszT)clearTimeout(rszT); rszT=setTimeout(function(){ post("fsresize"); },150); });',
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
    '              onError: function(e){ post("error:" + (e && e.data)); },',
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
  // F-15/F-16 failure card (SW v122): interactive (NOT
  // pointer-events-none) — its buttons are the whole point.
  card: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.playerBackground,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  cardMessage: { color: '#FFFFFF', fontSize: 16, fontWeight: '600', textAlign: 'center' },
  cardTitle: { color: '#AAAAAA', fontSize: 13, textAlign: 'center', marginTop: 6 },
  cardDetail: { color: '#AAAAAA', fontSize: 13, textAlign: 'center', marginTop: 8, lineHeight: 18 },
  cardButton: {
    marginTop: 16,
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#FFFFFF',
  },
  cardButtonText: { color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
});
