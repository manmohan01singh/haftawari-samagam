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
import { useAspectHeight } from '../../../lib/useAspectHeight';
import type {
  EmbedQualityState,
  EmbedVolumeState,
  YouTubeEmbedHandle,
} from './YouTubeEmbed';

export type { EmbedQualityState, EmbedVolumeState, YouTubeEmbedHandle };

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
  /** The embed's reported volume state (redesign v2): forwarded
   *  only when an infoDelivery payload actually carries the
   *  fields — never synthesised here. */
  onVolumeState?: (state: EmbedVolumeState) => void;
  /** The embed's reported quality state (redesign v2): same
   *  rule — forwarded only when the player reports it. */
  onQualityState?: (state: EmbedQualityState) => void;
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
    // The wrap element: the fallback fullscreen target (below).
    const wrapElRef = useRef<unknown>(null);
    const callbacks = useRef({ onTimeUpdate, onReady, onPlayingChange, onVolumeState, onQualityState });
    callbacks.current = { onTimeUpdate, onReady, onPlayingChange, onVolumeState, onQualityState };
    // Last quality levels the player reported (infoDelivery can
    // carry the current quality without re-listing the levels;
    // the two halves are merged here so a levels-only or
    // current-only report never wipes the other half).
    const lastLevelsRef = useRef<string[]>([]);
    const lastQualityRef = useRef<string | null>(null);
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
      // Live-overlay transport (redesign v2): documented IFrame
      // API functions through the same command protocol.
      setVolume: (volume: number) =>
        command('setVolume', [Math.max(0, Math.min(100, Math.floor(volume)))]),
      mute: () => command('mute'),
      unMute: () => command('unMute'),
      setPlaybackQuality: (quality: string) => command('setPlaybackQuality', [quality]),
      // With controls=0 the embed has no fullscreen button of its
      // own. Fullscreen the WRAP element, never the bare iframe
      // (SW v105): an iframe-only fullscreen isolates the video
      // in the browser's top layer where no app control — above
      // all, no exit affordance — can ever paint. The primary
      // path fullscreens PlaybackHost's whole stage viewport
      // (embed + overlay together); this handle is the fallback
      // for callers without a stage, and the wrap is the largest
      // element this component owns.
      goFullscreen: () => {
        const wrap = wrapElRef.current as HTMLElement | null;
        if (wrap && typeof wrap.requestFullscreen === 'function') {
          void wrap.requestFullscreen().catch(() => undefined);
          return;
        }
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
        let parsed: {
          event?: string;
          info?: {
            currentTime?: number;
            playerState?: number;
            volume?: number;
            muted?: boolean;
            playbackQuality?: string;
            availableQualityLevels?: string[];
          };
        };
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
          // Volume / quality read-back (redesign v2): forwarded
          // ONLY when this payload actually carries the fields —
          // the postMessage protocol has no getter round-trip, so
          // an absent field means "not reported", and the overlay
          // keeps its last-commanded state instead of a guess.
          if (
            typeof parsed.info.volume === 'number' &&
            typeof parsed.info.muted === 'boolean'
          ) {
            callbacks.current.onVolumeState?.({
              volume: parsed.info.volume,
              muted: parsed.info.muted,
            });
          }
          if (
            typeof parsed.info.playbackQuality === 'string' ||
            Array.isArray(parsed.info.availableQualityLevels)
          ) {
            if (typeof parsed.info.playbackQuality === 'string') {
              lastQualityRef.current = parsed.info.playbackQuality;
            }
            if (Array.isArray(parsed.info.availableQualityLevels)) {
              lastLevelsRef.current = parsed.info.availableQualityLevels.filter(
                (level): level is string => typeof level === 'string',
              );
            }
            callbacks.current.onQualityState?.({
              current: lastQualityRef.current,
              levels: lastLevelsRef.current,
            });
          }
        }
        if (parsed.event === 'onPlaybackQualityChange') {
          // Some player builds send the quality-change event with
          // the level as a bare string payload (the declared info
          // shape above is the object form; read this one raw).
          const rawInfo: unknown = (parsed as { info?: unknown }).info;
          if (typeof rawInfo === 'string') {
            lastQualityRef.current = rawInfo;
            callbacks.current.onQualityState?.({
              current: lastQualityRef.current,
              levels: lastLevelsRef.current,
            });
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
      <View
        ref={(node) => {
          wrapElRef.current = node;
        }}
        style={[styles.wrap, aspect.heightStyle]}
        onLayout={aspect.onLayout}
      >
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
