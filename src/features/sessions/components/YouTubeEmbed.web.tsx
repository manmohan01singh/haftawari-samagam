import React, {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { layout, useTheme, type ThemeColors } from '../../../theme';
import type { YouTubeEmbedHandle } from './YouTubeEmbed';

export type { YouTubeEmbedHandle };

interface YouTubeEmbedProps {
  youtubeVideoId: string;
  startSeconds: number;
  autoplay?: boolean;
  onTimeUpdate?: (seconds: number) => void;
  onReady?: () => void;
  /**
   * Live-session mode (Phase 1, 29 Nov 2026): load the embed with
   * the documented `controls=0` player variable so the embed shows
   * NO seek bar and NO total duration — a NOW PLAYING session must
   * read as a live broadcast, not a recording with a visible end.
   * The app supplies its own live transport (elapsed-only scrubber,
   * play/pause, sync) in exchange. Ads, playback and the pause-time
   * title are unaffected; completed sessions keep default controls.
   */
  hideControls?: boolean;
  /** The embed's reported transport state (IFrame API playerState). */
  onPlayingChange?: (playing: boolean) => void;
}

// react-native-web has no WebView; on web the official embed is a plain
// iframe. It is rendered with YouTube's DEFAULT controls and branding —
// nothing hidden or re-skinned — EXCEPT in a session's NOW PLAYING
// window, where the caller passes hideControls and the embed loads
// with the documented controls=0 variable (live-broadcast
// presentation; the app draws its own elapsed-only transport). Sync
// uses the documented IFrame API postMessage protocol
// (enablejsapi=1): 'listening' handshake, infoDelivery currentTime
// reports, seekTo/playVideo/pauseVideo commands.
const Iframe = 'iframe' as unknown as React.ElementType;

export const YouTubeEmbed = memo(
  forwardRef<YouTubeEmbedHandle, YouTubeEmbedProps>(
  function YouTubeEmbed(
    { youtubeVideoId, startSeconds, autoplay = false, onTimeUpdate, onReady, hideControls = false, onPlayingChange },
    ref,
  ) {
    const { colors } = useTheme();
    const styles = useMemo(() => createStyles(colors), [colors]);
    // Freeze the start offset at mount (UX perf pass): the caller
    // passes a LIVE session offset that changes on every clock tick,
    // and the iframe src is built from it — without freezing, the src
    // changed every tick and the iframe reloaded, restarting playback.
    // The parent remounts this component (key = video + playing/
    // replay) whenever a genuinely new start is needed; drift after
    // mount is corrected through the seekTo handle, not the src.
    const [initialStartSeconds] = useState(() =>
      Math.max(0, Math.floor(startSeconds)),
    );
    // hideControls lives in the iframe src too, so it is captured
    // once at mount like the start offset (the parent keys this
    // component per session window, so each window mounts fresh
    // with the right value).
    const [initialHideControls] = useState(() => hideControls);
    // Autoplay is part of the src as well — captured once for the
    // same reason (seamless-player fix, 29 Nov 2026): the host now
    // owns this embed across the session surface AND the dock, and
    // its autoplay input legitimately changes over the item's life
    // (a dock restored from storage must not autoplay; a live
    // session must). A live prop flip would rebuild the src and
    // reload the player mid-watch; presentation changes travel
    // through the host's playerEpoch remount instead.
    const [initialAutoplay] = useState(() => autoplay);
    // Loading facade (QA round 2 follow-through): until the player
    // inside the iframe reports 'ready', the embed area is bare
    // black. Show the video's real thumbnail + spinner instead —
    // pointer-events-none, removed the moment 'ready' arrives; it
    // never covers the player, controls or ads once playing.
    const [readyVideoId, setReadyVideoId] = useState<string | null>(null);
    const frameRef = useRef<{ contentWindow: Window | null } | null>(null);
    const callbacks = useRef({ onTimeUpdate, onReady, onPlayingChange });
    callbacks.current = { onTimeUpdate, onReady, onPlayingChange };
    const videoIdRef = useRef(youtubeVideoId);
    videoIdRef.current = youtubeVideoId;

    const command = (func: string, args: unknown[] = []) => {
      frameRef.current?.contentWindow?.postMessage(
        JSON.stringify({ event: 'command', func, args }),
        '*',
      );
    };

    useImperativeHandle(ref, () => ({
      seekTo: (seconds: number) => command('seekTo', [Math.max(0, Math.floor(seconds)), true]),
      play: () => command('playVideo'),
      pause: () => command('pauseVideo'),
      // With controls=0 the embed has no fullscreen button of its
      // own; fullscreen the iframe element itself instead (the
      // video fills the screen, still chromeless).
      goFullscreen: () => {
        const el = frameRef.current as unknown as HTMLElement | null;
        if (el && typeof el.requestFullscreen === 'function') {
          void el.requestFullscreen().catch(() => undefined);
        }
      },
    }));

    useEffect(() => {
      const onMessage = (event: MessageEvent) => {
        // Only OUR iframe may drive this player (audit P1, 28 Nov
        // 2026): every embed on the page hears every other embed's
        // messages otherwise — the parked mini-player's clock was
        // feeding the session drift checker, and any embed's
        // onReady lifted every player's facade.
        if (!frameRef.current?.contentWindow || event.source !== frameRef.current.contentWindow) return;
        if (typeof event.data !== 'string') return;
        let parsed: { event?: string; info?: { currentTime?: number; playerState?: number } };
        try {
          parsed = JSON.parse(event.data) as typeof parsed;
        } catch {
          return;
        }
        if (parsed.event === 'onReady') {
          setReadyVideoId(videoIdRef.current);
          callbacks.current.onReady?.();
        }
        if (parsed.event === 'infoDelivery' && parsed.info) {
          if (typeof parsed.info.currentTime === 'number') {
            callbacks.current.onTimeUpdate?.(parsed.info.currentTime);
          }
          if (typeof parsed.info.playerState === 'number') {
            callbacks.current.onPlayingChange?.(parsed.info.playerState === 1);
          }
        }
      };
      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, []);

    const src =
      `https://www.youtube.com/embed/${encodeURIComponent(youtubeVideoId)}` +
      `?start=${initialStartSeconds}` +
      `&autoplay=${initialAutoplay ? 1 : 0}&rel=0&enablejsapi=1&playsinline=1` +
      (initialHideControls ? '&controls=0' : '');

    return (
      <View style={styles.wrap}>
        <Iframe
          ref={frameRef}
          src={src}
          title="YouTube video player"
          style={{ width: '100%', height: '100%', border: 0 }}
          allow="accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          onLoad={() => {
            frameRef.current?.contentWindow?.postMessage(
              JSON.stringify({ event: 'listening', id: 'session-player' }),
              '*',
            );
          }}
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

const createStyles = (colors: ThemeColors) => StyleSheet.create({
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
  wrap: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.playerBackground,
  },
});
