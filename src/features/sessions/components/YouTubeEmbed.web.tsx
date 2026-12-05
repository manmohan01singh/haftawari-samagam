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
  /** SW v134: accepted for prop parity with the native
   *  embed (its fullscreen mount's explicit frame box).
   *  Ignored here — on web the embed is a DOM element in
   *  the host's tree and follows the stage layout directly. */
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
    { youtubeVideoId, startSeconds, autoplay = false, onTimeUpdate, onReady, hideControls = false, onPlayingChange, onVolumeState, onQualityState, title, onEmbedError, posterUrl },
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
    //
    // F-15/F-16 (SW v122): the facade is driven by the embedErrors
    // deadline machine, not by 'ready' alone. A blocked embed load
    // posts NO event of any kind, so 'ready'-only logic spun
    // forever; now a silent facade expires at FACADE_DEADLINE_MS,
    // earns ONE fresh-player retry, and then lands on an honest
    // per-code card. Player onError codes drive the same machine.
    const [facade, setFacade] = useState<EmbedFacadeState>(initialEmbedFacadeState);
    const facadeRef = useRef(facade);
    const retriesUsedRef = useRef(0);
    // Bumped on every (re)try: keying the iframe with it mounts a
    // genuinely fresh player instead of re-pointing the dead one.
    const [playerEpoch, setPlayerEpoch] = useState(0);
    // SW v153 (stale-poster fix): the until-playing cover. The
    // facade machine above settles at 'ready' — after which the
    // embed's own cued poster (the RAW YouTube thumbnail, old
    // date and all) was exposed for the whole buffering window.
    // On an autoplay mount a separate cover — the video's OWN
    // poster — now stays over the embed until it reports
    // PLAYING. It is deliberately independent of the facade
    // machine (whose retry/error states are untouched): the
    // cover drops when playing lands, when the machine reaches
    // 'failed' (the honest card must show), or at a 12 s
    // watchdog (a blocked autoplay falls back to the embed's
    // own cued state, as before v153). Signals are keyed by
    // playerEpoch so a retry re-arms the cover for the fresh
    // player. Pointer-events-none throughout: the embed's own
    // play tap stays reachable under the cover.
    const [playedEpoch, setPlayedEpoch] = useState(-1);
    const [coverExpiredEpoch, setCoverExpiredEpoch] = useState(-1);
    const playerEpochRef = useRef(playerEpoch);
    useEffect(() => {
      playerEpochRef.current = playerEpoch;
    }, [playerEpoch]);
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
    // The latest onEmbedError prop, read through a ref so
    // handlePlayerError stays identity-stable (see the handlers
    // ref below). Updated in an effect, never during render.
    const onEmbedErrorRef = useRef(onEmbedError);
    useEffect(() => {
      onEmbedErrorRef.current = onEmbedError;
    }, [onEmbedError]);
    const handlePlayerError = useCallback(
      (code: number) => {
        // 153 is an app-side identity fault (missing Referer):
        // leave a trace even though the bounded retry usually
        // recovers it — a silent 153 would mask a config break.
        if (code === 153) {
          console.warn('[embed] IFrame error 153 (no Referer / API-client identity)');
        }
        onEmbedErrorRef.current?.(code, embedErrorAction(code));
        settleFailure(embedFacadeOnError(facadeRef.current, code));
      },
      [settleFailure],
    );
    // The message listener (registered once) reaches the facade
    // handlers through this ref. Both handlers are identity-stable
    // (useCallback over stable deps), so the ref is written once
    // at creation and never reassigned during render.
    const facadeHandlersRef = useRef({ handlePlayerReady, handlePlayerError });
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
    const frameRef = useRef<{ contentWindow: Window | null } | null>(null);
    // The wrap element: the fallback fullscreen target (below).
    const wrapElRef = useRef<unknown>(null);
    const callbacks = useRef({ onTimeUpdate, onReady, onPlayingChange, onVolumeState, onQualityState });
    // Latest-props update in an effect, not during render
    // (SW v122: the react-hooks/refs rule began analysing this
    // component once the facade handlers landed; the listener
    // reads the ref at event time, which is always after the
    // mount/render effects flush, so nothing is lost).
    useEffect(() => {
      callbacks.current = { onTimeUpdate, onReady, onPlayingChange, onVolumeState, onQualityState };
    });
    // Last quality levels the player reported (infoDelivery can
    // carry the current quality without re-listing the levels;
    // the two halves are merged here so a levels-only or
    // current-only report never wipes the other half).
    const lastLevelsRef = useRef<string[]>([]);
    const lastQualityRef = useRef<string | null>(null);
    // (videoIdRef is gone, SW v122: its only reader was the old
    // 'ready' branch, which the facade machine replaced.)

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
          info?:
            | number
            | {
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
          facadeHandlersRef.current.handlePlayerReady();
          callbacks.current.onReady?.();
        }
        if (parsed.event === 'onError') {
          // IFrame onError (F-15/F-16, SW v122): the postMessage
          // protocol carries the numeric code as the bare info
          // payload. A non-numeric payload maps to the bounded
          // unknown-code policy inside the machine.
          facadeHandlersRef.current.handlePlayerError(
            typeof parsed.info === 'number' ? parsed.info : NaN,
          );
        }
        if (parsed.event === 'infoDelivery' && parsed.info && typeof parsed.info === 'object') {
          if (typeof parsed.info.currentTime === 'number') {
            callbacks.current.onTimeUpdate?.(parsed.info.currentTime);
          }
          if (typeof parsed.info.playerState === 'number') {
            if (parsed.info.playerState === 1) {
              // SW v153: the until-playing cover's lift signal.
              setPlayedEpoch(playerEpochRef.current);
            }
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
          key={playerEpoch}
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
        {facade.kind === 'awaiting-ready' || facade.kind === 'retrying' ? (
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
 * (Twin of the native variant's card — the two embed files keep
 * parallel implementations, as they always have.)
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
