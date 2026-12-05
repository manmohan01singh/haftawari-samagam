import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { layout, useTheme, type ThemeColors } from '../../theme';
import { useAspectHeight } from '../../lib/useAspectHeight';

export interface YouTubePlayerHandle {
  play: () => void;
  pause: () => void;
  seekTo: (seconds: number) => void;
  /** Mute/unmute the embed (Shorts' muted-autoplay pattern). */
  setMuted: (muted: boolean) => void;
  /** The last playback position the embed itself reported (via
   *  infoDelivery), or null when it has reported none yet. Used
   *  for the rescue-player hand-back: when the in-screen rescue
   *  player unmounts, the persistent host seeks its fresh player
   *  to this position instead of restarting the recording. */
  getCurrentTime: () => number | null;
  /** Mini-dock presentation (SW v128, defect 3a): a deliberate
   *  no-op on web — the host only calls it on native. Web dock
   *  geometry is layout-driven: wide web resizes the stage to
   *  the mini box (full frame), phone-width web keeps the
   *  centre slice by the research ruling. Present only so the
   *  shared handle type matches the native player's. */
  setDocked: (docked: boolean, scale: number) => void;
  /** App-level fullscreen presentation (SW v130): a deliberate
   *  no-op on web — the host only calls it on native. On web
   *  the embed is a DOM element in the host's own tree and
   *  follows the stage layout (including the fullscreen fit)
   *  directly. Present only so the shared handle type matches
   *  the native player's. */
  setFullscreenBox: (box: { w: number; h: number } | null) => void;
}

interface YouTubePlayerProps {
  youtubeVideoId: string;
  /** Fill the parent completely instead of holding a 16:9 box
   *  (Shorts: the player IS the full screen). */
  fill?: boolean;
  /** Loop the video when it ends (Shorts behaviour). */
  loop?: boolean;
  /** Start playback as soon as the embed loads (Watch page). The
   * browser may still block sound-on autoplay; then the embed's own
   * play button shows, exactly as before — never worse. */
  autoplay?: boolean;
  /** Start muted (the only autoplay browsers allow without a user
   *  gesture — Shorts' first-play pattern). */
  muted?: boolean;
  /** How long the loading facade waits for the embed's first
   *  ready/playing signal before offering the recovery Play
   *  button. Shorts pass a longer deadline: their off-screen
   *  players mount early and a throttled background iframe must
   *  not be declared "stuck" before it was ever visible (fault
   *  53's big red Play over a healthy paused Short). */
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
  /** SW v134: accepted for prop parity with the native
   *  player (its fullscreen mount's explicit frame box).
   *  Ignored here — on web the embed is a DOM element in
   *  the host's tree and follows the stage layout directly. */
  frameSize?: { w: number; h: number } | null;
  /** The embed's own API reported 'ready'. */
  onReady?: () => void;
  /**
   * The embed's own reported transport state (IFrame API
   * playerState: 1 playing, 2 paused, 0 ended, 3 buffering). The
   * mini player's bar icon reads this — it is YouTube's truth,
   * never a guess.
   */
  onPlayingChange?: (playing: boolean) => void;
  /**
   * The embed's reported position, from the same infoDelivery
   * messages that feed getCurrentTime (SW v116: PlaybackHost's
   * event-driven history gate consumes these — player reports
   * are message events, immune to the timer throttling that
   * starves interval observers in backgrounded tabs).
   */
  onTimeUpdate?: (seconds: number) => void;
}

const Iframe = 'iframe' as unknown as React.ElementType;

/**
 * Official YouTube embedded player (web / PWA): an iframe embed.
 * Same rule as native — YouTube's own player, branding, ads and
 * controls, untouched. (Metro resolves this .web variant on web.)
 *
 * Phase E: the embed runs with the IFrame API enabled so the
 * persistent mini player's bar can drive it (play/pause/seek via
 * postMessage — the documented API, the same bridge the session
 * player uses). Nothing about the visible player changes: same
 * embed, same controls, same ads.
 *
 * Loading facade (QA issues 5/6): until the iframe reports its first
 * load, the black player area shows the video's own poster with a
 * spinner, instead of a bare black rectangle for several seconds.
 * The facade is pointer-events-none; it never covers the player,
 * its controls or its ads once playback is possible.
 *
 * SW v153 (stale-poster fix): the poster is the caller's own
 * thumbnail for the video (posterUrl) when one exists — the raw
 * YouTube hqdefault is only the fallback. And on an autoplay
 * mount the facade now stays until the embed reports PLAYING,
 * not merely loaded: lifting it at load exposed the embed's own
 * cued poster (the raw YouTube thumbnail, old date and all) for
 * the whole buffering window — the "previous/old thumbnail first"
 * flash the user reported. The deadline escape is unchanged in
 * spirit: a mount that has not played by the deadline offers the
 * recovery Play button over the same own-poster facade.
 */
export const YouTubePlayer = forwardRef<YouTubePlayerHandle, YouTubePlayerProps>(
  function YouTubePlayer({ youtubeVideoId, onReady, onPlayingChange, onTimeUpdate, fill, loop, autoplay, muted, facadeDeadlineMs, posterUrl }, ref) {
    const { colors } = useTheme();
    const styles = useMemo(() => createStyles(colors), [colors]);
    // TV fix (SW v104): measured explicit height for the 16:9 wrap —
    // aspectRatio alone is ignored by old TV Chromium.
    const aspect = useAspectHeight();
    // Load signals are tagged with the load key (video + mount
    // nonce): a new video or a recovery remount changes the key and
    // every signal resets by construction — no reset effect needed.
    const [mountNonce, setMountNonce] = useState(0);
    const loadKey = `${youtubeVideoId}:${mountNonce}`;
    const loadKeyRef = useRef(loadKey);
    loadKeyRef.current = loadKey;
    // The mount-captured autoplay flag (declared below with the
    // other mount captures), mirrored into a ref at that point so
    // the deadline effect above the captures can read it.
    const initialAutoplayRef = useRef(false);
    const [loadedKey, setLoadedKey] = useState<string | null>(null);
    const loaded = loadedKey === loadKey;
    // SW v153: the embed has reported PLAYING for this load (the
    // same keyed-signal pattern as loaded/stuck): an autoplay
    // mount's facade stays up until this lands, so the embed's
    // own cued poster is never the first thing a play shows.
    const [playedKey, setPlayedKey] = useState<string | null>(null);
    const played = playedKey === loadKey;
    // Facade deadline (blueprint round 2, A4): if the embed has not
    // reported ready/playing within a few seconds, the facade stops
    // being an infinite spinner and becomes a real Play button; one
    // tap remounts the iframe inside the user's own gesture, which
    // is the most reliable recovery there is. A user is never more
    // than one tap from a working player.
    const [stuckKey, setStuckKey] = useState<string | null>(null);
    const stuck = stuckKey === loadKey;
    const frameRef = useRef<{ contentWindow: Window | null } | null>(null);
    const callbacks = useRef({ onReady, onPlayingChange, onTimeUpdate });
    callbacks.current = { onReady, onPlayingChange, onTimeUpdate };
    const videoIdRef = useRef(youtubeVideoId);
    videoIdRef.current = youtubeVideoId;
    // Command queue + ready gate (blueprint round 2, A3):
    // postMessage commands sent before the player registers its
    // listener / reports onReady are dropped by YouTube. Commands
    // now queue until onReady, then flush in order.
    const readyRef = useRef(false);
    const playingRef = useRef(false);
    const currentTimeRef = useRef<number | null>(null);
    const queueRef = useRef<string[]>([]);

    const post = (payload: string) => {
      frameRef.current?.contentWindow?.postMessage(payload, '*');
    };

    const command = (func: string, args: unknown[] = []) => {
      const payload = JSON.stringify({ event: 'command', func, args });
      if (!readyRef.current) {
        queueRef.current.push(payload);
        return;
      }
      post(payload);
    };

    useImperativeHandle(ref, () => ({
      play: () => command('playVideo'),
      pause: () => command('pauseVideo'),
      seekTo: (seconds: number) => command('seekTo', [Math.max(0, Math.floor(seconds)), true]),
      setMuted: (m: boolean) => {
        if (m) command('mute');
        else {
          command('unMute');
          command('setVolume', [100]);
        }
      },
      getCurrentTime: () => currentTimeRef.current,
      // SW v128: no-op by design (see the interface note).
      setDocked: () => undefined,
      // SW v130: no-op by design (see the interface note) — on
      // web the embed follows the host stage's layout directly.
      setFullscreenBox: () => undefined,
    }));

    // A new video (or a recovery remount) resets the command queue
    // and the ready/playing refs (state signals reset via loadKey).
    useEffect(() => {
      readyRef.current = false;
      playingRef.current = false;
      currentTimeRef.current = null;
      queueRef.current = [];
    }, [loadKey]);

    // The deadline: after (re)mount, if the embed has not started
    // playing, surface the Play button. SW v153: an autoplay mount
    // that reported ready but never played (autoplay blocked
    // outside the gesture chain) now reaches the same recovery —
    // before, its facade lifted at load and the viewer was left
    // on the embed's own raw poster with no app-side way out.
    // A non-autoplay mount that is ready stays exempt: cued and
    // paused is its intended state.
    useEffect(() => {
      const t = setTimeout(() => {
        if (!playingRef.current && (!readyRef.current || initialAutoplayRef.current)) {
          setStuckKey(loadKey);
        }
      }, facadeDeadlineMs ?? 4000);
      return () => clearTimeout(t);
    }, [loadKey, facadeDeadlineMs]);

    useEffect(() => {
      const onMessage = (event: MessageEvent) => {
        // Only OUR iframe may drive this player (audit P1, 28 Nov
        // 2026): every embed on the page hears every other embed's
        // messages otherwise — the parked mini-player's clock was
        // feeding the session drift checker, and any embed's
        // onReady lifted every player's facade.
        if (!frameRef.current?.contentWindow || event.source !== frameRef.current.contentWindow) return;
        if (typeof event.data !== 'string') return;
        let parsed: { event?: string; info?: { playerState?: number; currentTime?: number } };
        try {
          parsed = JSON.parse(event.data) as typeof parsed;
        } catch {
          return;
        }
        if (parsed.event === 'onReady') {
          readyRef.current = true;
          setStuckKey(null);
          const queued = queueRef.current;
          queueRef.current = [];
          for (const payload of queued) post(payload);
          callbacks.current.onReady?.();
        }
        if (parsed.event === 'infoDelivery' && parsed.info) {
          if (typeof parsed.info.currentTime === 'number') {
            currentTimeRef.current = parsed.info.currentTime;
            callbacks.current.onTimeUpdate?.(parsed.info.currentTime);
          }
          if (typeof parsed.info.playerState === 'number') {
            if (parsed.info.playerState === 1) {
              playingRef.current = true;
              setStuckKey(null);
              // SW v153: the facade's lift signal on autoplay
              // mounts (see the playedKey state above).
              setPlayedKey(loadKeyRef.current);
            }
            callbacks.current.onPlayingChange?.(parsed.info.playerState === 1);
          }
        }
      };
      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, []);

    const recover = () => {
      // Remount the iframe fresh under this tap: the new embed
      // loads with autoplay=1 inside a real user-gesture chain,
      // which is what the blocked first attempt never had.
      // key change resets the stuck signal by construction
      setMountNonce((n) => n + 1);
    };

    // The mute flag is part of the embed URL, so it is captured
    // ONCE at mount: if it changed with the prop, the iframe src
    // would change and the video would restart. Later mute changes
    // travel through the setMuted command instead. (Callers key
    // the player per video, so each video gets its own mount.)
    const [initialMuted] = useState(() => muted);
    // The autoplay flag is captured ONCE at mount for the same
    // reason (fix round 5, N-7): when the Settings Autoplay switch
    // flipped, the live prop changed the embed URL of the DOCKED
    // player, the iframe reloaded — and a paused video restarted
    // BY ITSELF, sound and all, with no tap. A preference change
    // must never reload a live player; it applies to the NEXT
    // player that mounts.
    const [initialAutoplay] = useState(() => autoplay);
    initialAutoplayRef.current = initialAutoplay === true;
    const embedUrl =
      `https://www.youtube.com/embed/${encodeURIComponent(youtubeVideoId)}` +
      `?rel=0&playsinline=1&enablejsapi=1` +
      (loop ? `&loop=1&playlist=${encodeURIComponent(youtubeVideoId)}` : '') +
      (initialAutoplay ? '&autoplay=1' : '') +
      (initialMuted ? '&mute=1' : '');

    // SW v153: an autoplay mount keeps its facade (the video's
    // OWN poster) until the embed reports playing — the window
    // between load and first frame belongs to the facade, never
    // to the embed's own raw poster. Non-autoplay mounts keep
    // the standing rule (facade lifts at load; the cued embed is
    // the intended state).
    const showFacade = !loaded || stuck || (initialAutoplay === true && !played);
    return (
      <View style={[fill ? styles.wrapFill : styles.wrap, !fill && aspect.heightStyle]} onLayout={aspect.onLayout}>
        <Iframe
          key={mountNonce}
          ref={frameRef}
          src={embedUrl}
          style={{ width: '100%', height: '100%', border: 0 }}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
          allowFullScreen
          title="YouTube video player"
          onLoad={() => {
            setLoadedKey(loadKey);
            frameRef.current?.contentWindow?.postMessage(
              JSON.stringify({ event: 'listening', id: 'watch-player' }),
              '*',
            );
          }}
        />
        {showFacade ? (
          <View style={styles.facade} pointerEvents="none">
            <Image
              source={{ uri: posterUrl ?? `https://i.ytimg.com/vi/${encodeURIComponent(youtubeVideoId)}/hqdefault.jpg` }}
              style={styles.poster}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
            {!stuck ? (
              <View style={styles.spinnerWrap}>
                <ActivityIndicator color="#FFFFFF" />
              </View>
            ) : null}
          </View>
        ) : null}
        {stuck ? (
          <Pressable
            style={styles.playButton}
            onPress={recover}
            accessibilityRole="button"
            accessibilityLabel="Play video"
          >
            <MaterialIcons name="play-arrow" size={34} color="#FFFFFF" />
          </Pressable>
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
  playButton: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    width: 64,
    height: 64,
    marginTop: -32,
    marginLeft: -32,
    borderRadius: 32,
    backgroundColor: 'rgba(0,0,0,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
