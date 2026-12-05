import React, { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Animated,
  AppState,
  BackHandler,
  Easing,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import * as ScreenOrientation from 'expo-screen-orientation';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import type { NavigationContainerRef } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { YouTubePlayer, type YouTubePlayerHandle } from './YouTubePlayer';
import { HostedWatchPlayer, type HostedPlayerHandle } from './HostedWatchPlayer';
import {
  YouTubeEmbed,
  type YouTubeEmbedHandle,
} from '../../features/sessions/components/YouTubeEmbed';
import {
  emitHostedPlayerPlaying,
  emitHostedPlayerReady,
  emitHostedPlayerTime,
  emitHostedUserSeek,
  emitSessionPlayerPlaying,
  emitSessionPlayerReady,
  emitSessionPlayerTime,
  emitSessionQualityState,
  emitSessionResyncRequest,
  emitSessionUserSeek,
  emitSessionVolumeState,
  getSessionPlayer,
  onSessionQualityState,
  onSessionVolumeState,
  registerHostedPlayer,
  registerSessionPlayer,
  unregisterHostedPlayer,
  unregisterSessionPlayer,
  type SessionQualityState,
  type SessionVolumeState,
} from '../../features/playback/playerBridge';
import { ownerOf } from '../../features/playback/playerOwnership';
import { fullscreenFit } from '../../features/playback/fullscreenFit';
import {
  fsPresentation,
  fsResumeSeconds,
  type FsPresentation,
} from '../../features/playback/nativeFsMount';
import {
  createHistoryGateState,
  historyGateTick,
  type HistoryGateState,
} from '../../features/playback/historyGate';
import {
  recordHistoryForItem,
  writeHistoryProgressForItem,
} from '../../features/playback/historyWrite';
import { formatClock } from '../../features/library/format';
import {
  liveLineNextFloor,
  liveLineRenderFraction,
  liveLineSeekFloor,
} from '../../features/playback/liveLineStability';
import {
  persistDockPosition,
  usePlaybackStore,
  usePlaybackTelemetry,
  watchRouteParamsForItem,
  type PlaybackItem,
} from '../../features/playback/playbackStore';
import {
  OVERLAY_AUTOHIDE_MS,
  OVERLAY_AUTOHIDE_WIDE_MS,
  planOverlayHide,
} from '../../features/playback/overlayAutoHide';
import {
  armTransitionRecovery,
  nextRecoveryAction,
  noteRecoveryPauseCommand,
  RECOVERY_CHECK_DELAYS_MS,
  RECOVERY_WINDOW_MS,
  type TransitionRecovery,
} from '../../features/playback/transitionRecovery';
import { joinPresence, leavePresence } from '../../features/presence/presenceService';
import { getGuestPresenceId } from '../../features/presence/presenceIdentity';
import { isSupabaseConfigured } from '../../lib/supabase';
import { serverClock } from '../../features/sessions/serverClock';
import { FACADE_DEADLINE_MS } from '../../features/sessions/embedErrors';
import { deriveOffsetSeconds } from '../../features/sessions/stateMachine';
import { usePreferencesStore } from '../../features/settings/preferencesStore';
import { useAuth } from '../../features/auth';
// SW v116 (Item 1): all history writes go through
// features/playback/historyWrite — the direct store imports
// that used to live here moved there with them.
import { fetchVideoByRowId } from '../../lib/videos';
import { joinSession, leaveSession } from '../../features/sessions/sessionService';
import {
  isResumableSessionPosition,
  readSessionProgress,
  writeSessionProgress,
} from '../../features/sessions/sessionProgress';
import {
  isSessionRosterJoined,
  markSessionRosterLeft,
} from '../../features/sessions/sessionRoster';
import { fetchVideosMetadata } from '../../lib/youtube';
import { layout, typography, useTheme, type ThemeColors } from '../../theme';
import type { RootStackParamList } from '../../navigation/types';

// ── Mini BOX geometry (user order, 30 Nov 2026) ─────────────────
// The YouTube mini is a floating box at the bottom-right, like
// real YouTube's miniplayer: a 200-wide 16:9 video window over a
// 52-tall chrome row (title/channel + play/pause + close). It
// replaces the slim full-width strip (104×59 window in a 64-tall
// bar) the user rejected — "not a thin strip", a proper box.
const MINI_BOX_WIDTH = 200;
const MINI_BOX_VIDEO_HEIGHT = MINI_BOX_WIDTH / layout.thumbnailAspectRatio;
const MINI_BOX_CHROME_HEIGHT = 52;
const MINI_BOX_HEIGHT = MINI_BOX_VIDEO_HEIGHT + MINI_BOX_CHROME_HEIGHT;

/**
 * Phase E — the persistent player host. This component mounts ONCE
 * at the app root (inside NavigationContainer, above the navigator)
 * and owns the ONLY Watch player instance:
 *
 * - mode 'full': the player is positioned exactly over the Watch
 *   page's measured slot (store.slotRect), so it looks and behaves
 *   exactly as the in-screen player always did — but it is not
 *   inside the screen.
 * - mode 'mini', YouTube: the dock is a floating BOX at the
 *   bottom-right (user order, 30 Nov 2026 — it replaces the slim
 *   full-width strip): a 200-wide 16:9 video window over a 52-tall
 *   chrome row carrying the title/channel and the play/pause +
 *   close buttons; tap the picture or the title to expand back to
 *   Watch. The picture in the window is a LIVE CENTRE WINDOW of
 *   the full-size stage, shown through a clipping viewport — see
 *   CONSTANT STAGE / CLIPPED WINDOW below; the iframe's layout
 *   box never changes size and no transform ever touches it or
 *   its ancestors. (SW v106 exception, wide web only: at ≥1024px
 *   viewport width the docked stage adopts the mini box's own
 *   geometry and shows the WHOLE frame — desktop-class engines
 *   resize an iframe without reloading it; the frozen stage is
 *   an Android protection. See the dockStage note at the
 *   derivations.) The window shows the LIVE picture itself: the
 *   29 Nov thumbnail cover is GONE (user report, 30 Nov 2026 —
 *   the still read as the video being stuck: "video atke na te
 *   ruke na"). The centre-window crop is the honest price of the
 *   constant stage; the full frame returns on expand. The box is
 *   DRAGGABLE vertically on native AND web (the v83 web
 *   Back-only order was reversed by the user on 30 Nov 2026) —
 *   see the dockPan note below. On
 *   routes where the mini must not show (a session watch, admin,
 *   auth) the embed parks off-screen at that same stage size —
 *   and the park-pause effect pauses it there; a parked player
 *   never plays invisibly.
 * - mode 'mini', hosted: expo-video has no minimum size, so the
 *   real video shrinks into a small floating view (bottom-right)
 *   with expand/close — a true picture mini.
 *
 * Closing unmounts the player (playback stops, as YouTube's X
 * does).
 *
 * SessionWatch (YouTube source) comes here too since the
 * seamless-player fix (29 Nov 2026): its screen owns the session
 * logic (presence, chat, sync) and a measured slot, but the
 * PLAYER is this host's single instance — a YouTubeEmbed with
 * the session presentation (see the session branch in the render)
 * — positioned over the slot in full mode and shrunk into the
 * dock in mini mode. Leaving the session and returning to it are
 * therefore geometry changes of one element: no reload, no
 * position hand-off. The screen drives the instance through
 * playerBridge.ts.
 *
 * Hosted sessions joined the same arrangement in the
 * player-system fix (30 Nov 2026). Before it, SessionWatch
 * mounted its OWN HostedPlayer for a hosted session while this
 * host mounted a second one for the dock — and the two could
 * play the same item at once: the user's screenshot showed a
 * hosted LIVE session full-screen AND in the floating mini
 * simultaneously, each with its own red progress line (the
 * mini's visibility algebra counted the SessionWatch route as
 * "owned" for the item and un-hid the mini there). A hosted
 * session item is now opened in the store by SessionWatch
 * exactly like a YouTube one; this host's hosted player renders
 * it over the screen's slot in full mode and as the floating
 * mini in mini mode — ONE instance, geometry changes only. The
 * session presentation the in-screen player used to receive
 * directly (live-edge cap, admin pause hold, rate lock, drift
 * reports) travels on the item and over the bridge's hosted
 * side. The single-instance rule is additionally enforced by
 * the ownership registry (playerOwnership.ts): every item key
 * has at most one owner allowed to be audible/visible.
 */

// Routes where no mini may show. 'Shorts' joined the set on the
// user's order (29 Nov 2026): Shorts are full-screen only — the
// mini dock must not ride over them. Hiding via this set also
// engages the park-pause machinery below (immediate pause +
// 2.5 s re-assert while hidden), so entering Shorts pauses the
// main playback — YouTube's own behaviour — and nothing resumes
// on its own when the viewer leaves: the dock simply reappears
// in its paused state.
const BAR_HIDDEN_ROUTES = new Set(['SessionWatch', 'Admin', 'SignIn', 'SignUp', 'Shorts']);

/**
 * The live transport for a NOW PLAYING session, YouTube-live
 * style: an OVERLAY over the picture (live-controls redesign,
 * 29 Nov 2026 — the user rated the below-player strip 2/10,
 * "bahut hi mada lag reha hai", and ordered the controls into
 * the player). The session embed runs chromeless (controls=0:
 * no native seek bar, no total duration — a pre-recorded
 * Samagam played live must read as a broadcast), so this
 * overlay is the ONE control set; nothing sits below the
 * player for a live session any more.
 *
 * REDESIGN v2 (later the same day): v1's bottom row was right,
 * but the raised progress line floated 74px above the bottom
 * edge and the user sent it back — "boht uper" — with a
 * screenshot of the REAL YouTube live player as the spec
 * ("menu image 1 wala chahida"). The overlay now mirrors that
 * layout, with only real, working controls:
 * - Top-left chips while the controls are up: the red LIVE
 *   badge, and an eye chip with the session's REAL watching
 *   count (presence, patched onto the item by SessionWatch —
 *   an unknown count shows the badge alone, never a guess).
 * - Centre cluster: −10s · play/pause · +10s in dark
 *   translucent circles. The steps commit through the same
 *   bridge-reported seek as the scrub, capped at the live
 *   edge, so SessionWatch's behind/drift bookkeeping stays
 *   in charge.
 * - Bottom cluster hugging the picture's bottom edge: the
 *   red progress line (5px, vivid red, playhead dot) sits
 *   DIRECTLY above the control row — its bottom edge 50px
 *   above the picture's bottom (the 44px row plus a small
 *   gap) — and the row below it holds play/pause, the volume
 *   cluster (speaker toggle + slider, driving the embed
 *   through playerBridge), the "● Live" indicator (solid red
 *   and tappable — the resync — while behind), the ELAPSED
 *   time only, then the settings gear and fullscreen. The
 *   gear opens a sheet in the HostedPlayer pattern with ONE
 *   backed row: Quality, from the levels the player itself
 *   reported, plus Auto. No speed row (it fights the drift
 *   corrector), no Captions row (the wrapper cannot honestly
 *   report or set caption state), no CC/PiP buttons.
 * - With the controls HIDDEN, only the slim 3px line flush
 *   with the picture's VERY bottom edge stays up (YouTube
 *   keeps its live line) — unchanged from v1.
 *
 * Show/hide is ONE state for chips, centre cluster, scrim
 * row, scrub strip and sheet alike: while playing, everything
 * fades once 3 s of playing time have accumulated
 * (planOverlayHide — a deadline, not a restarted timer, so
 * embed state flapping cannot keep it up); while paused it
 * all stays, as the way back in. An active scrub, a volume
 * drag, or an open sheet holds the controls up; a deliberate
 * control press re-plans a fresh window through the same
 * module (its documented resume semantics).
 *
 * The ticking state (reported position 500 ms, live edge 1 s,
 * in-progress scrub) lives HERE, so those ticks re-render this
 * overlay only. Rendered ONLY on the expanded session surface
 * — the mini dock keeps its own chrome and never sees this.
 */
// Mirrors EMBED_BEHIND_THRESHOLD_SECONDS in SessionWatchScreen:
// the gap from the live edge past which the viewer counts as
// behind (the screen's edge lock latches the same threshold off
// the same position reports).
const LIVE_BEHIND_THRESHOLD_SECONDS = 3;
// The live red — the NOW PLAYING accent in every theme. The
// overlay lives on the picture, so it does not follow the theme.
const LIVE_RED = '#FF0000';
// SW v150 (audit P3): how long a player-reported "not playing"
// is held before it commits to the store — long enough to
// swallow a buffering flap (the embed reports state 3 as not
// playing), short enough that a real pause still lands
// promptly. See reportPlaying in PlaybackHost.
const PLAYING_FLAP_HOLD_MS = 700;

/**
 * Pressable style helper for the keyboard focus ring (SW v131):
 * react-native-web's Pressable passes `focused` in the style
 * state at runtime (it tracks focus explicitly), but the RN
 * core PressableStateCallbackType does not declare the field —
 * the widening cast lives here once instead of at every
 * control. On native the state never carries `focused`, so
 * the ring simply never paints there.
 */
type FocusablePressState = PressableStateCallbackType & { focused?: boolean };
const withFocusRing =
  (base: StyleProp<ViewStyle>, ring: StyleProp<ViewStyle>) =>
  (state: PressableStateCallbackType): StyleProp<ViewStyle> => [
    base,
    (state as FocusablePressState).focused ? ring : null,
  ];

/**
 * A deliberate seek's floor-reset signal (SW v150): the overlay
 * shell's seek paths (the ±10s steps, the ● Live resync) write
 * { target, edge, stamp } here; LiveLineLayer consumes a fresh
 * stamp on its next tick and re-bases its monotonic floor —
 * the one legitimate way the line may move back (see
 * liveLineStability.ts). A ref, not state: a seek must not
 * re-render the shell, and the layer reads it within 500 ms.
 */
interface SeekFloorSignal {
  target: number;
  edge: number;
  stamp: number;
}

/**
 * The live progress LINE layer (SW v150 — the 2026-12-05 audit,
 * P2). Until this round the position state (500 ms tick) and
 * the edge state (1 s tick) lived in SessionLiveOverlay itself,
 * so the whole overlay — badges, centre cluster, bottom row,
 * SVG scrim, settings sheet — re-rendered twice a second for
 * every live session, competing with the very taps it exists to
 * receive. The ticking state now lives in this narrow child:
 * it owns the reported position, the derived edge, the line's
 * monotonic floor and any in-progress scrub, and it renders
 * ONLY the line (the slim hidden-state line, or the raised
 * line + scrub strip while the controls are up). The shell
 * re-renders on real events (visibility, play state, volume,
 * sheet) and never on a tick.
 *
 * The layer is mounted once, after the shell's visible block:
 * every part is absolutely positioned against the stage, and
 * the variant prop reproduces the old paint order — 'slim'
 * while the controls are hidden; 'raised' while they are up
 * (and the bottom block is up and no sheet covers the stage —
 * the old tree painted the line under the sheet's opaque
 * panel, i.e. not at all); 'none' otherwise. Scrubbing is
 * reported up (onScrubbingChange) so the shell's auto-hide
 * stays suspended mid-gesture, exactly as before.
 */
const LiveLineLayer = memo(function LiveLineLayer({
  playerKey,
  timeRef,
  startedAt,
  durationSeconds,
  variant,
  onSeek,
  onScrubbingChange,
  seekFloorSignalRef,
}: {
  playerKey: string;
  timeRef: RefObject<number | null>;
  startedAt: string | null;
  durationSeconds: number | null;
  variant: 'slim' | 'raised' | 'none';
  onSeek: (seconds: number) => void;
  onScrubbingChange: (scrubbing: boolean) => void;
  seekFloorSignalRef: RefObject<SeekFloorSignal | null>;
}) {
  const [livePos, setLivePos] = useState(0);
  const [liveEdge, setLiveEdge] = useState(0);
  const [scrubPos, setScrubPos] = useState<number | null>(null);
  const trackWidth = useRef(0);
  const scrubTargetRef = useRef<number | null>(null);
  const appliedSeekStampRef = useRef(0);
  const scrubbing = scrubPos != null;
  // LINE STABILITY (player-system fix item D, 30 Nov 2026 —
  // see liveLineStability.ts): the rendered fraction is
  // MONOTONIC within the session; deliberate seeks (the scrub
  // commit below, or a signalled ±10s / resync seek) reset the
  // floor; the floor resets per player key. (This state and
  // its render-phase reset moved with the line from the shell
  // in SW v150 — the rule itself is unchanged. Declared above
  // the tick effect that consumes seek signals through it.)
  const [lineFloor, setLineFloor] = useState(0);
  const [lineFloorKey, setLineFloorKey] = useState(playerKey);
  if (lineFloorKey !== playerKey) {
    setLineFloorKey(playerKey);
    setLineFloor(0);
  }

  useEffect(() => {
    onScrubbingChange(scrubbing);
  }, [scrubbing, onScrubbingChange]);

  useEffect(() => {
    const update = () => {
      if (typeof timeRef.current === 'number') {
        setLivePos(timeRef.current);
      }
      // A deliberate seek committed elsewhere in the overlay
      // (±10s, the ● Live resync): re-base the floor to the
      // committed target — the one legitimate way back.
      const sig = seekFloorSignalRef.current;
      if (sig && sig.stamp !== appliedSeekStampRef.current) {
        appliedSeekStampRef.current = sig.stamp;
        setLineFloor(liveLineSeekFloor(sig.target, sig.edge));
      }
    };
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [timeRef, seekFloorSignalRef]);

  useEffect(() => {
    if (!startedAt) return;
    const update = () =>
      setLiveEdge(
        deriveOffsetSeconds({
          scheduledStartAt: startedAt,
          durationSeconds,
          nowMs: serverClock.nowMs(),
        }),
      );
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [startedAt, durationSeconds]);

  const seekFromTrackX = (locationX: number) => {
    const width = trackWidth.current;
    if (width <= 0 || liveEdge <= 0) return;
    const fraction = Math.max(0, Math.min(1, locationX / width));
    scrubTargetRef.current = fraction * liveEdge;
    setScrubPos(scrubTargetRef.current);
  };
  const commitScrub = () => {
    const target = scrubTargetRef.current;
    scrubTargetRef.current = null;
    setScrubPos(null);
    if (target == null || !startedAt) return;
    const edge = deriveOffsetSeconds({
      scheduledStartAt: startedAt,
      durationSeconds,
      nowMs: serverClock.nowMs(),
    });
    const clamped = Math.max(0, Math.min(target, edge));
    onSeek(clamped);
    setLivePos(clamped);
    // A deliberate scrub is the one legitimate way back: the
    // line's floor restarts from the committed target.
    setLineFloor(liveLineSeekFloor(clamped, edge));
  };
  const cancelScrub = () => {
    scrubTargetRef.current = null;
    setScrubPos(null);
  };

  const shownPos = scrubPos ?? livePos;
  const rawFraction = liveEdge > 0 ? shownPos / liveEdge : 0;
  const nextLineFloor = liveLineNextFloor(lineFloor, rawFraction, scrubbing);
  if (nextLineFloor !== lineFloor) setLineFloor(nextLineFloor);
  const fillPct = liveLineRenderFraction(lineFloor, rawFraction, scrubbing) * 100;

  if (variant === 'none') return null;
  if (variant === 'slim') {
    // The hidden-controls state: the slim 3px line flush with
    // the picture's bottom edge — the one thing that stays
    // when the controls hide. Track ends at the live edge;
    // the recording's total length appears nowhere.
    return (
      <View pointerEvents="none" style={stylesLiveOverlay.lineWrap}>
        <View style={stylesLiveOverlay.lineTrack} />
        <View style={[stylesLiveOverlay.lineFill, { width: `${fillPct}%` }]} />
      </View>
    );
  }
  return (
    <>
      {/* The raised line (visible-controls state): it hugs the
          control row — 5px of vivid full-opacity red with a
          round playhead dot, directly above the row. The
          styles were written for the bottom block (absolute,
          bottom: 50 against the stage); mounted here at the
          overlay root they land on the identical pixels. */}
      <View pointerEvents="none" style={stylesLiveOverlay.lineRaisedWrap}>
        <View style={stylesLiveOverlay.lineRaisedTrack} />
        <View style={[stylesLiveOverlay.lineRaisedFill, { width: `${fillPct}%` }]} />
        <View style={[stylesLiveOverlay.lineDot, { left: `${fillPct}%` }]} />
      </View>
      {/* The scrub hit area: an invisible strip straddling the
          raised line (the line itself is 5px — far under a
          touch target). Present only while the controls are
          up; with them hidden, a tap anywhere simply brings
          the controls back. */}
      <View
        style={stylesLiveOverlay.scrubZone}
        onLayout={(e) => {
          trackWidth.current = e.nativeEvent.layout.width;
        }}
        onStartShouldSetResponder={() => liveEdge > 0}
        onMoveShouldSetResponder={() => liveEdge > 0}
        onResponderGrant={(e: GestureResponderEvent) => seekFromTrackX(e.nativeEvent.locationX)}
        onResponderMove={(e: GestureResponderEvent) => seekFromTrackX(e.nativeEvent.locationX)}
        onResponderRelease={commitScrub}
        onResponderTerminate={cancelScrub}
      />
    </>
  );
});

/**
 * The live readout (SW v150, audit P2's other half): the ● Live
 * pill / inline Live marker and the elapsed (+ "N behind")
 * text in the overlay's bottom row — the only row elements
 * that consume the position. They tick HERE at 1 s (the text
 * shows whole seconds; the pill flips on the same threshold
 * the screen's edge lock uses) instead of re-rendering the
 * shell at the old 500 ms position cadence. The pill's press
 * is the shell's resync path (onGoLivePress), unchanged.
 */
const LiveReadout = memo(function LiveReadout({
  timeRef,
  startedAt,
  durationSeconds,
  onGoLivePress,
  bindWebClickEl,
  fireOnce,
}: {
  timeRef: RefObject<number | null>;
  startedAt: string | null;
  durationSeconds: number | null;
  onGoLivePress: () => void;
  bindWebClickEl: (key: string) => (node: unknown) => void;
  fireOnce: (key: string, fn: () => void) => void;
}) {
  const [pos, setPos] = useState(0);
  const [edge, setEdge] = useState(0);
  useEffect(() => {
    const update = () => {
      if (typeof timeRef.current === 'number') setPos(timeRef.current);
      if (startedAt) {
        setEdge(
          deriveOffsetSeconds({
            scheduledStartAt: startedAt,
            durationSeconds,
            nowMs: serverClock.nowMs(),
          }),
        );
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [timeRef, startedAt, durationSeconds]);

  const behindSeconds = Math.max(0, Math.floor(edge - pos));
  const behind = edge - pos > LIVE_BEHIND_THRESHOLD_SECONDS;
  return (
    <>
      {behind ? (
        <Pressable
          ref={bindWebClickEl('live')}
          onPress={() => fireOnce('live', onGoLivePress)}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Go to live"
          style={withFocusRing(
            [stylesLiveOverlay.livePill, stylesLiveOverlay.livePillBehind],
            stylesLiveOverlay.focusRing,
          )}
        >
          <View style={[stylesLiveOverlay.liveDot, stylesLiveOverlay.liveDotBehind]} />
          <Text style={stylesLiveOverlay.livePillText}>LIVE</Text>
        </Pressable>
      ) : (
        <View style={stylesLiveOverlay.liveInline}>
          <View style={stylesLiveOverlay.liveDot} />
          <Text style={stylesLiveOverlay.liveInlineText}>Live</Text>
        </View>
      )}
      <Text style={stylesLiveOverlay.time}>
        {formatClock(Math.max(0, Math.floor(pos)))}
        {behind ? ` · ${formatClock(behindSeconds)} behind` : ''}
      </Text>
    </>
  );
});

function SessionLiveOverlay({
  playing,
  startedAt,
  durationSeconds,
  playerKey,
  timeRef,
  onTogglePlay,
  onSeek,
  onGoLive,
  onFullscreen,
  isFullscreen,
  activityRef,
}: {
  playing: boolean;
  startedAt: string | null;
  durationSeconds: number | null;
  // (SW v150: no watchingCount prop — the overlay reads the
  // REAL presence count from the telemetry store itself; see
  // the subscription at the top of the component.)
  /** The bridge key of this session's player instance: the
   *  volume/quality wire (playerBridge) is keyed by it. */
  playerKey: string;
  timeRef: RefObject<number | null>;
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onGoLive: () => void;
  onFullscreen: () => void;
  /** True while the stage is fullscreen — the browser's
   *  fullscreen element on web, the host's app-level fullscreen
   *  state on native (SW v107): the persistent exit chip renders
   *  regardless of the auto-hiding controls. */
  isFullscreen: boolean;
  /** SW v109: the host writes this overlay's show + keep-alive
   *  into the ref while mounted, and feeds it pointer movement
   *  over the stage — aiming at a control now keeps the control
   *  row alive instead of racing its auto-hide (see the host's
   *  overlayActivityRef note). */
  activityRef: RefObject<(() => void) | null>;
}) {
  // SW v150 (audit P1): the REAL watching count arrives on the
  // telemetry store, not as a prop — SessionWatch's presence
  // callback patches it there, and only this overlay's eye chip
  // subscribes. (Patching it onto the item, as before, replaced
  // the item on every presence sync and re-rendered the whole
  // host.) The item's own field is the mount-time seed the
  // telemetry store was initialised from.
  const watchingCount = usePlaybackTelemetry((s) =>
    s.itemKey === playerKey ? s.sessionWatchingCount : null,
  );
  const [visible, setVisible] = useState(true);
  // "Watch on YouTube" overlap (SW v107): in its CUED pre-play
  // state the embed paints its own chrome — title at the top,
  // "Watch on YouTube" at the bottom-left — and this overlay's
  // bottom control row sits in that same bottom strip, partly
  // covering the branding text (browser-sweep sighting on the
  // session page, where autoplay was blocked and the embed sat
  // cued). The branding is YouTube's required attribution and is
  // never to be covered by app chrome, so the bottom row (scrim,
  // controls, raised line, scrub zone) holds back until playback
  // has started once; from the first play report on, the latch
  // keeps it for the rest of the mount (during playback the
  // embed does not paint that text). The top badges and the
  // centre cluster — including the big play toggle — render from
  // the start, so the cued state keeps its play affordance. The
  // latch is set from the position poll below (a guarded
  // functional set in the interval callback, the same shape the
  // volume-capability pickup already uses).
  const [hasPlayed, setHasPlayed] = useState(false);
  // The auto-hide deadline for the current showing, planned by
  // planOverlayHide (pure, unit-verified): set once per showing,
  // preserved across playing-state flaps, cleared on hide.
  const hideDeadlineRef = useRef<number | null>(null);
  // Bumped by every deliberate control interaction: the hide
  // effect re-runs and planOverlayHide — fed a cleared deadline —
  // grants the fresh window a user action earns (the module's
  // own resume semantics), without touching the module itself.
  const [aliveTick, setAliveTick] = useState(0);
  const keepAlive = useCallback(() => {
    hideDeadlineRef.current = null;
    setAliveTick((t) => t + 1);
  }, []);

  // ── TV / remote path (SW v131) ──────────────────────────────
  // The TV Test catalogue (2 Dec 2026, during a live session)
  // proved the pointer-less path broken end to end: the overlay
  // woke on pointer activity only, so a remote viewer sat with
  // no controls at all; once up, the 3 s phone budget hid them
  // mid-aim in windowed mode and fullscreen alike; and keyboard
  // focus was invisible and could not hold the controls up.
  // The wide-screen half of the repair lives here (the host's
  // keyboard wake feed is the other half):
  // - the auto-hide budget is OVERLAY_AUTOHIDE_WIDE_MS at
  //   TV-class widths (the app's own ≥1024 wide breakpoint);
  // - while keyboard focus is inside the controls the hide is
  //   suspended outright (focusWithin, fed by the focusin /
  //   focusout listener below) — a focused control can never
  //   unmount under the viewer's next keypress;
  // - a stage tap that SUMMONS the controls (the tap shield,
  //   hidden → visible) arms a short guard on wide screens: a
  //   play press landing within it only keeps the controls up
  //   — the first press shows, acting is a second, deliberate
  //   press (the catalogue's tap-to-summon-also-pauses item).
  const { width: overlayWindowWidth } = useWindowDimensions();
  const wideControls = overlayWindowWidth >= 1024;
  const hideBudgetMs = wideControls ? OVERLAY_AUTOHIDE_WIDE_MS : OVERLAY_AUTOHIDE_MS;
  const [focusWithin, setFocusWithin] = useState(false);
  const summonedAtRef = useRef(0);
  const toggleVisible = useCallback(() => {
    if (!visible) summonedAtRef.current = Date.now();
    setVisible(!visible);
  }, [visible]);
  const playPress = useCallback(() => {
    if (wideControls && Date.now() - summonedAtRef.current < 600) {
      // The summoning tap's own follow-through: show-only.
      keepAlive();
      return;
    }
    onTogglePlay();
    keepAlive();
  }, [wideControls, onTogglePlay, keepAlive]);

  // Pointer activity (SW v109): register show + keep-alive with
  // the host for as long as this overlay is mounted. A pointer
  // moving over the stage — a TV remote aiming, a mouse, an
  // automation locating the button before it clicks — re-shows
  // the controls if hidden and restarts the hide window, so a
  // control can never unmount in the middle of being aimed at.
  useEffect(() => {
    activityRef.current = () => {
      setVisible(true);
      keepAlive();
    };
    return () => {
      activityRef.current = null;
    };
  }, [activityRef, keepAlive]);

  // SW v150 (audit P2): the position/edge/scrub state and the
  // line's floor moved into LiveLineLayer; the readout's own
  // tick lives in LiveReadout. The shell keeps only what IT
  // renders or decides: the scrubbing flag the layer reports
  // up (it suspends the auto-hide below), and the seek-floor
  // signal ref the ±10s steps and the ● Live resync write for
  // the layer to consume.
  const [lineScrubbing, setLineScrubbing] = useState(false);
  const seekFloorSignalRef = useRef<SeekFloorSignal | null>(null);
  const signalSeekFloor = useCallback((target: number, edge: number) => {
    seekFloorSignalRef.current = {
      target,
      edge,
      stamp: (seekFloorSignalRef.current?.stamp ?? 0) + 1,
    };
  }, []);

  // ── Volume / quality (bridge-reported, command-driven) ──────
  // The wrapper reads the embed's real volume/quality back and
  // reports them over the bridge; until a report lands, the UI
  // follows the last command (initialised to the embed's own
  // default: unmuted at full volume). A report always wins over
  // the commanded echo of an earlier moment.
  const [volumeUi, setVolumeUi] = useState<SessionVolumeState | null>(null);
  const [qualityState, setQualityState] = useState<SessionQualityState | null>(null);
  const [volumeCapable, setVolumeCapable] = useState(false);
  const [volumeDragging, setVolumeDragging] = useState(false);
  const volumeWidth = useRef(0);
  const lastNonZeroVolumeRef = useRef(100);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetView, setSheetView] = useState<'menu' | 'quality'>('menu');

  useEffect(() => onSessionVolumeState(playerKey, (s) => setVolumeUi(s)), [playerKey]);
  useEffect(() => onSessionQualityState(playerKey, (s) => setQualityState(s)), [playerKey]);
  useEffect(() => {
    if (volumeUi && volumeUi.volume > 0) {
      lastNonZeroVolumeRef.current = volumeUi.volume;
    }
  }, [volumeUi]);

  const volumeState: SessionVolumeState = useMemo(
    () => volumeUi ?? { volume: 100, muted: false },
    [volumeUi],
  );
  const volumePct = volumeState.muted ? 0 : Math.max(0, Math.min(100, volumeState.volume));

  const applyVolume = useCallback(
    (volume: number) => {
      const vol = Math.max(0, Math.min(100, Math.round(volume)));
      const handle = getSessionPlayer(playerKey);
      handle?.setVolume?.(vol);
      if (vol > 0) handle?.unMute?.();
      setVolumeUi({ volume: vol, muted: vol === 0 ? volumeState.muted : false });
    },
    [playerKey, volumeState.muted],
  );
  const toggleMute = useCallback(() => {
    const handle = getSessionPlayer(playerKey);
    if (volumeState.muted || volumeState.volume === 0) {
      handle?.unMute?.();
      if (volumeState.volume === 0) {
        const restored = lastNonZeroVolumeRef.current;
        handle?.setVolume?.(restored);
        setVolumeUi({ volume: restored, muted: false });
      } else {
        setVolumeUi({ ...volumeState, muted: false });
      }
    } else {
      handle?.mute?.();
      setVolumeUi({ ...volumeState, muted: true });
    }
    keepAlive();
  }, [playerKey, volumeState, keepAlive]);
  const volumeFromTrackX = (locationX: number) => {
    const width = volumeWidth.current;
    if (width <= 0) return;
    const fraction = Math.max(0, Math.min(1, locationX / width));
    applyVolume(fraction * 100);
  };

  // An active scrub, a volume drag, an open settings sheet, or
  // keyboard focus inside the controls (SW v131) holds the
  // controls up: hiding mid-gesture would strand the
  // interaction, a sheet that vanishes mid-choice is a dead
  // end, and a focused control that unmounts takes the remote
  // viewer's place in the tab order with it. The stored
  // deadline re-plans when the hold ends.
  const hideSuspended = lineScrubbing || volumeDragging || sheetOpen || focusWithin;

  useEffect(() => {
    if (hideSuspended) return;
    const plan = planOverlayHide({
      visible,
      playing,
      deadline: hideDeadlineRef.current,
      now: Date.now(),
      budgetMs: hideBudgetMs,
    });
    hideDeadlineRef.current = plan.deadline;
    if (plan.delayMs == null) return;
    const timer = setTimeout(() => {
      hideDeadlineRef.current = null;
      setVisible(false);
    }, plan.delayMs);
    return () => clearTimeout(timer);
  }, [visible, playing, hideSuspended, aliveTick, hideBudgetMs]);

  // SW v150: this 500 ms poll now carries ONLY the two latched
  // pickups that must notice the world without an event — the
  // volume capability (the bridge registration can land after
  // first paint, cold deep-link) and the hasPlayed latch. Both
  // setState calls are self-guarding (a no-change write returns
  // the previous state), so once latched the poll re-renders
  // nothing. The position/edge polling that used to ride this
  // interval — and re-render the whole overlay twice a second
  // — moved into LiveLineLayer and LiveReadout (audit P2).
  useEffect(() => {
    const update = () => {
      const capable = getSessionPlayer(playerKey)?.setVolume != null;
      setVolumeCapable((prev) => (prev === capable ? prev : capable));
      // The "Watch on YouTube" latch (see hasPlayed above): the
      // first playing report releases the bottom control row.
      if (playing) setHasPlayed((prev) => (prev ? prev : true));
    };
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [timeRef, playerKey, playing]);

  // LINE STABILITY (player-system fix item D, 30 Nov 2026) now
  // lives with the line itself in LiveLineLayer (SW v150) —
  // the rule (monotonic floor, deliberate-seek resets, per-key
  // reset) is unchanged; the shell's seek paths below re-base
  // the floor through seekFloorSignalRef instead of setState.

  // The centre cluster's ±10s steps (the reference layout): back
  // floors at 0, forward caps at the live edge, and both commit
  // through the SAME onSeek the scrub uses — the host seeks the
  // embed and reports over the bridge, so SessionWatch's
  // behind/drift bookkeeping stays in charge of the result.
  // The base position is the freshest bridge report (timeRef),
  // read at press time — the shell no longer keeps a ticking
  // copy of it (SW v150).
  const seekBy = (deltaSeconds: number) => {
    if (!startedAt) return;
    const edge = deriveOffsetSeconds({
      scheduledStartAt: startedAt,
      durationSeconds,
      nowMs: serverClock.nowMs(),
    });
    const pos = typeof timeRef.current === 'number' ? timeRef.current : 0;
    const target = Math.max(0, Math.min(pos + deltaSeconds, edge));
    onSeek(target);
    signalSeekFloor(target, edge);
    keepAlive();
  };

  // The ● Live pill's press (rendered by LiveReadout): resync
  // to the edge through the host, and signal the line layer to
  // re-base its floor at the CURRENT position — the pre-seek
  // spot — so the line unsticks and follows the resync when it
  // lands (the shell-side half of the pill's old onPress).
  const goLivePress = useCallback(() => {
    if (startedAt) {
      const edge = deriveOffsetSeconds({
        scheduledStartAt: startedAt,
        durationSeconds,
        nowMs: serverClock.nowMs(),
      });
      const pos = typeof timeRef.current === 'number' ? timeRef.current : 0;
      signalSeekFloor(pos, edge);
    }
    onGoLive();
    keepAlive();
  }, [startedAt, durationSeconds, timeRef, onGoLive, keepAlive, signalSeekFloor]);

  // ── TV click path (SW v105) ─────────────────────────────────
  // On the user's LG TV the overlay never responded to remote
  // clicks (a remote is a MOUSE: plain click events) even though
  // the same Pressables work everywhere else on the TV — the
  // fault sits somewhere in React Native Web's press handling on
  // that old Chromium (webOS ships Chromium 53–87 depending on
  // model year; LG's own web-engine table). Belt-and-braces: on
  // web, every overlay control ALSO gets a raw DOM click
  // listener on its host element, bypassing RNW's responder
  // system entirely. Both paths funnel through fireOnce, which
  // collapses the double-fire (DOM click + RNW onPress for the
  // same physical click) inside a 250 ms window, so a working
  // engine behaves exactly as before and the TV gains a path
  // that cannot be swallowed by the responder system.
  // SW v131: the map is key → SET of elements: two controls
  // share the 'play' key (centre cluster + bottom row), and
  // until now only the last-mounted one's node was bound, so
  // the other had no raw path at all.
  const webClickElsRef = useRef(new Map<string, Set<unknown>>());
  const fireStampRef = useRef(new Map<string, number>());
  const fireOnce = useCallback((key: string, fn: () => void) => {
    const now = Date.now();
    if (now - (fireStampRef.current.get(key) ?? 0) < 250) return;
    fireStampRef.current.set(key, now);
    fn();
  }, []);
  const bindWebClickEl = useCallback(
    (key: string) =>
      (node: unknown): void => {
        if (node) {
          const existing = webClickElsRef.current.get(key);
          if (existing) existing.add(node);
          else webClickElsRef.current.set(key, new Set([node]));
        } else {
          // The ref callback cannot say WHICH node unmounted;
          // prune dead entries lazily — the binding effect
          // re-runs every render and skips nodes no longer in
          // the document.
          const existing = webClickElsRef.current.get(key);
          if (existing) {
            existing.forEach((n) => {
              const el = n as { isConnected?: boolean };
              if (el && el.isConnected === false) existing.delete(n);
            });
          }
        }
      },
    [],
  );
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const handlers: Record<string, () => void> = {
      toggle: () => toggleVisible(),
      play: () => playPress(),
      back10: () => seekBy(-10),
      fwd10: () => seekBy(10),
      mute: () => toggleMute(),
      live: () => goLivePress(),
      gear: () => {
        setSheetView('menu');
        setSheetOpen(true);
        keepAlive();
      },
      fs: () => {
        onFullscreen();
        keepAlive();
      },
      exitFs: () => {
        onFullscreen();
      },
      sheetClose: () => setSheetOpen(false),
      sheetQuality: () => {
        setSheetView('quality');
        keepAlive();
      },
      sheetBack: () => setSheetView('menu'),
    };
    // Quality rows bind under dynamic keys ('quality:<level>');
    // their handler is chooseQuality's body, inlined so this
    // effect needs no forward reference.
    webClickElsRef.current.forEach((nodes, key) => {
      if (key.startsWith('quality:')) {
        const level = key.slice('quality:'.length);
        handlers[key] = () => {
          getSessionPlayer(playerKey)?.setPlaybackQuality?.(level);
          setSheetOpen(false);
          keepAlive();
        };
      }
    });
    type BoundEl = {
      addEventListener?: (t: string, f: (e: Event) => void) => void;
      removeEventListener?: (t: string, f: (e: Event) => void) => void;
      isConnected?: boolean;
    };
    const bound: { el: BoundEl; click: (e: Event) => void; key: (e: Event) => void }[] = [];
    webClickElsRef.current.forEach((nodes, key) => {
      const handler = handlers[key];
      if (!handler) return;
      nodes.forEach((node) => {
        const el = node as BoundEl | null;
        if (!el?.addEventListener || el.isConnected === false) return;
        const click = () => fireOnce(key, handler);
        // Remote activation (SW v131): a TV remote's OK key is
        // a keyboard Enter, and Enter on these controls does
        // NOT reliably produce the native click RNW's onPress
        // waits for (proven in the v131 repro: Space produced
        // the button's click and engaged fullscreen; Enter
        // produced none, on the focused control, repeatedly —
        // the same dead Enter the TV Test catalogue hit). The
        // raw keydown path fires the SAME handler through
        // fireOnce and preventDefaults the keydown, which
        // cancels the native activation click on engines that
        // DO produce one — exactly one firing on every engine.
        const keydown = (e: Event) => {
          const ke = e as KeyboardEvent;
          if (ke.key !== 'Enter') return;
          ke.preventDefault();
          fireOnce(key, handler);
        };
        el.addEventListener('click', click);
        el.addEventListener('keydown', keydown);
        bound.push({ el, click, key: keydown });
      });
    });
    return () => {
      bound.forEach(({ el, click, key }) => {
        el.removeEventListener?.('click', click);
        el.removeEventListener?.('keydown', key);
      });
    };
  });

  // Focus-within tracking (SW v131): while keyboard focus sits
  // on any bound control (the tap shield included), the hide
  // plan is suspended via hideSuspended, and entering/leaving
  // the controls re-plans a fresh window — the remote viewer
  // can Tab through the row at reading pace without the floor
  // vanishing. Web only; native focus never reaches this.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    type WebDoc = {
      addEventListener?: (t: string, f: (e: { target?: unknown; relatedTarget?: unknown }) => void) => void;
      removeEventListener?: (t: string, f: (e: { target?: unknown; relatedTarget?: unknown }) => void) => void;
    };
    const doc = (globalThis as { document?: WebDoc }).document;
    if (!doc?.addEventListener) return;
    const isBoundEl = (target: unknown): boolean => {
      if (target == null) return false;
      let found = false;
      webClickElsRef.current.forEach((nodes) => {
        if (nodes.has(target)) found = true;
      });
      return found;
    };
    const onFocusIn = (e: { target?: unknown }) => {
      if (isBoundEl(e.target)) {
        setFocusWithin(true);
        keepAlive();
      }
    };
    const onFocusOut = (e: { relatedTarget?: unknown }) => {
      if (!isBoundEl(e.relatedTarget)) {
        setFocusWithin(false);
        keepAlive();
      }
    };
    doc.addEventListener('focusin', onFocusIn);
    doc.addEventListener('focusout', onFocusOut);
    return () => {
      doc.removeEventListener?.('focusin', onFocusIn);
      doc.removeEventListener?.('focusout', onFocusOut);
    };
  }, [keepAlive]);

  // Quality sheet data: ONLY the levels the player itself
  // reported, plus Auto ('default' — a real setPlaybackQuality
  // command). The check follows the player's reported current
  // level; an unreported or 'default' current reads as Auto.
  const qualityLevels = useMemo(() => {
    const reported = qualityState?.levels ?? [];
    const unique = [...new Set(reported)].filter((level) => level !== 'default');
    unique.sort((a, b) => (QUALITY_RANK[b] ?? -1) - (QUALITY_RANK[a] ?? -1));
    return unique;
  }, [qualityState]);
  const qualityCurrent =
    qualityState?.current && qualityState.current !== 'default'
      ? qualityState.current
      : 'default';
  const qualityLabel = (level: string) => QUALITY_LABELS[level] ?? level;
  const chooseQuality = (level: string) => {
    getSessionPlayer(playerKey)?.setPlaybackQuality?.(level);
    setSheetOpen(false);
    keepAlive();
  };

  const volumeIcon = volumeState.muted || volumeState.volume === 0
    ? 'volume-off'
    : volumeState.volume < 50
      ? 'volume-down'
      : 'volume-up';

  return (
    <>
      <Pressable
        ref={bindWebClickEl('toggle')}
        style={withFocusRing(StyleSheet.absoluteFill, stylesLiveOverlay.focusShield)}
        onPress={() => fireOnce('toggle', toggleVisible)}
        accessibilityRole="button"
        accessibilityLabel={visible ? 'Hide live controls' : 'Show live controls'}
      />
      {/* The live progress line paints in LiveLineLayer below
          (SW v150): the slim 3px line while the controls are
          hidden, the raised line + scrub strip while they are
          up — the two never paint together, and neither does
          the shell re-render to move them. */}
      {visible ? (
        <>
          {/* Top-left chips (the reference layout): the red
              LIVE badge, and the eye chip with the REAL watching
              count when presence has reported one — an unknown
              count shows the badge alone, never a guess. */}
          <View pointerEvents="none" style={stylesLiveOverlay.topRow}>
            <View style={stylesLiveOverlay.liveBadge}>
              <View style={stylesLiveOverlay.liveBadgeDot} />
              <Text style={stylesLiveOverlay.liveBadgeText}>LIVE</Text>
            </View>
            {watchingCount != null ? (
              <View style={stylesLiveOverlay.eyeChip}>
                <MaterialIcons name="visibility" size={14} color="#FFFFFF" />
                <Text style={stylesLiveOverlay.eyeChipText}>{watchingCount}</Text>
              </View>
            ) : null}
          </View>
          {/* Centre cluster (the reference layout): −10s, the
              play/pause, +10s — dark translucent circles over
              the picture. */}
          <View pointerEvents="box-none" style={stylesLiveOverlay.centreWrap}>
            <View style={stylesLiveOverlay.centreRow}>
              <Pressable
                ref={bindWebClickEl('back10')}
                style={withFocusRing(stylesLiveOverlay.centreSideButton, stylesLiveOverlay.focusRing)}
                onPress={() => fireOnce('back10', () => seekBy(-10))}
                accessibilityRole="button"
                accessibilityLabel="Back 10 seconds"
              >
                <MaterialIcons name="replay-10" size={26} color="#FFFFFF" />
              </Pressable>
              <Pressable
                ref={bindWebClickEl('play')}
                style={withFocusRing(stylesLiveOverlay.centreButton, stylesLiveOverlay.focusRing)}
                onPress={() => fireOnce('play', playPress)}
                accessibilityRole="button"
                accessibilityLabel={playing ? 'Pause' : 'Play'}
              >
                <MaterialIcons
                  name={playing ? 'pause' : 'play-arrow'}
                  size={40}
                  color="#FFFFFF"
                />
              </Pressable>
              <Pressable
                ref={bindWebClickEl('fwd10')}
                style={withFocusRing(stylesLiveOverlay.centreSideButton, stylesLiveOverlay.focusRing)}
                onPress={() => fireOnce('fwd10', () => seekBy(10))}
                accessibilityRole="button"
                accessibilityLabel="Forward 10 seconds"
              >
                <MaterialIcons name="forward-10" size={26} color="#FFFFFF" />
              </Pressable>
            </View>
          </View>
          {hasPlayed ? (
          <View pointerEvents="box-none" style={stylesLiveOverlay.bottomBlock}>
            <Svg
              style={stylesLiveOverlay.scrim}
              width="100%"
              height={112}
              viewBox="0 0 100 112"
              preserveAspectRatio="none"
              pointerEvents="none"
            >
              <Defs>
                <LinearGradient id="liveScrim" x1="0" y1="0" x2="0" y2="1">
                  <Stop offset="0" stopColor="#000000" stopOpacity="0" />
                  <Stop offset="1" stopColor="#000000" stopOpacity="0.55" />
                </LinearGradient>
              </Defs>
              <Rect x="0" y="0" width="100" height="112" fill="url(#liveScrim)" />
            </Svg>
            <View style={stylesLiveOverlay.row}>
              <Pressable
                ref={bindWebClickEl('play')}
                onPress={() => fireOnce('play', playPress)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={playing ? 'Pause' : 'Play'}
                style={withFocusRing(stylesLiveOverlay.rowButton, stylesLiveOverlay.focusRingRow)}
              >
                <MaterialIcons
                  name={playing ? 'pause' : 'play-arrow'}
                  size={26}
                  color="#FFFFFF"
                />
              </Pressable>
              {volumeCapable ? (
                <View style={stylesLiveOverlay.volumeCluster}>
                  <Pressable
                    ref={bindWebClickEl('mute')}
                    onPress={() => fireOnce('mute', toggleMute)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={volumeState.muted ? 'Unmute' : 'Mute'}
                    style={withFocusRing(stylesLiveOverlay.volumeButton, stylesLiveOverlay.focusRingRow)}
                  >
                    <MaterialIcons name={volumeIcon} size={24} color="#FFFFFF" />
                  </Pressable>
                  <View
                    style={stylesLiveOverlay.volumeZone}
                    onLayout={(e) => {
                      volumeWidth.current = e.nativeEvent.layout.width;
                    }}
                    onStartShouldSetResponder={() => true}
                    onMoveShouldSetResponder={() => true}
                    onResponderGrant={(e: GestureResponderEvent) => {
                      setVolumeDragging(true);
                      volumeFromTrackX(e.nativeEvent.locationX);
                    }}
                    onResponderMove={(e: GestureResponderEvent) =>
                      volumeFromTrackX(e.nativeEvent.locationX)
                    }
                    onResponderRelease={() => {
                      setVolumeDragging(false);
                      keepAlive();
                    }}
                    onResponderTerminate={() => {
                      setVolumeDragging(false);
                      keepAlive();
                    }}
                  >
                    <View style={stylesLiveOverlay.volumeTrack} />
                    <View
                      style={[stylesLiveOverlay.volumeFill, { width: `${volumePct}%` }]}
                    />
                    <View
                      style={[stylesLiveOverlay.volumeDot, { left: `${volumePct}%` }]}
                    />
                  </View>
                </View>
              ) : null}
              {/* The ● Live pill / inline Live marker and the
                  elapsed (+ behind) text — LiveReadout (SW
                  v150) ticks these itself at 1 s; the shell no
                  longer re-renders for the clock. The pill's
                  press is goLivePress (resync + floor signal),
                  the same handler the web-click map binds. */}
              <LiveReadout
                timeRef={timeRef}
                startedAt={startedAt}
                durationSeconds={durationSeconds}
                onGoLivePress={goLivePress}
                bindWebClickEl={bindWebClickEl}
                fireOnce={fireOnce}
              />
              <View style={stylesLiveOverlay.rowSpacer} />
              <Pressable
                ref={bindWebClickEl('gear')}
                onPress={() =>
                  fireOnce('gear', () => {
                    setSheetView('menu');
                    setSheetOpen(true);
                    keepAlive();
                  })
                }
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Player settings"
                style={withFocusRing(stylesLiveOverlay.rowButton, stylesLiveOverlay.focusRingRow)}
              >
                <MaterialIcons name="settings" size={24} color="#FFFFFF" />
              </Pressable>
              {/* Fullscreen (SW v107): rendered on EVERY platform.
                  Until v106 this Pressable was web-only, so in the
                  APK the live overlay had NO fullscreen control at
                  all — the user's phone ground truth ("fullscreen
                  option does not come in the APK"). The host's
                  toggle handles the platform split: web enters
                  browser fullscreen on the stage viewport; native
                  flips the host's app-level fullscreen state (the
                  native embed handle implements no goFullscreen —
                  its useImperativeHandle omits it by design). */}
              <Pressable
                ref={bindWebClickEl('fs')}
                onPress={() =>
                  fireOnce('fs', () => {
                    onFullscreen();
                    keepAlive();
                  })
                }
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Fullscreen"
                style={withFocusRing(stylesLiveOverlay.rowButton, stylesLiveOverlay.focusRingRow)}
              >
                <MaterialIcons name="fullscreen" size={24} color="#FFFFFF" />
              </Pressable>
            </View>
            {/* The raised line + scrub strip paint in
                LiveLineLayer (SW v150), mounted after the
                visible block below — same pixels (their styles
                are stage-absolute), no shell re-render. */}
          </View>
          ) : null}
          {/* Settings sheet (the HostedPlayer pattern): an
              absolute overlay INSIDE the player wrap, never a
              Modal — a Modal portals outside the element that
              goes fullscreen on web and the gear would open an
              invisible sheet there. Only backed rows exist:
              Quality, from the levels the player itself
              reported (plus Auto). No speed row (it fights the
              session's drift correction) and no Captions row
              (the wrapper cannot honestly report or set the
              caption state, so the row is omitted entirely). */}
          {sheetOpen ? (
            <View style={stylesLiveOverlay.sheetOverlay}>
              <Pressable
                ref={bindWebClickEl('sheetClose')}
                style={stylesLiveOverlay.sheetBackdrop}
                onPress={() => fireOnce('sheetClose', () => setSheetOpen(false))}
                accessibilityRole="button"
                accessibilityLabel="Close settings"
              />
              <View style={stylesLiveOverlay.sheet}>
                <View style={stylesLiveOverlay.sheetHandle} />
                {sheetView === 'menu' ? (
                  <Pressable
                    ref={bindWebClickEl('sheetQuality')}
                    style={withFocusRing(stylesLiveOverlay.sheetRow, stylesLiveOverlay.focusSheetRow)}
                    onPress={() =>
                      fireOnce('sheetQuality', () => {
                        setSheetView('quality');
                        keepAlive();
                      })
                    }
                    accessibilityRole="button"
                    accessibilityLabel="Quality"
                  >
                    <MaterialIcons name="tune" size={22} color="#FFFFFF" />
                    <Text style={stylesLiveOverlay.sheetRowLabel}>Quality</Text>
                    <Text style={stylesLiveOverlay.sheetRowValue}>
                      {qualityLabel(qualityCurrent)}
                    </Text>
                    <MaterialIcons name="chevron-right" size={20} color="#BDBDBD" />
                  </Pressable>
                ) : (
                  <>
                    <Pressable
                      ref={bindWebClickEl('sheetBack')}
                      style={withFocusRing(stylesLiveOverlay.sheetBackRow, stylesLiveOverlay.focusSheetRow)}
                      onPress={() => fireOnce('sheetBack', () => setSheetView('menu'))}
                      accessibilityRole="button"
                      accessibilityLabel="Back to settings"
                    >
                      <MaterialIcons name="arrow-back" size={20} color="#FFFFFF" />
                      <Text style={stylesLiveOverlay.sheetBackLabel}>Quality</Text>
                    </Pressable>
                    {['default', ...qualityLevels].map((level) => (
                      <Pressable
                        key={level}
                        ref={bindWebClickEl(`quality:${level}`)}
                        style={withFocusRing(stylesLiveOverlay.sheetRow, stylesLiveOverlay.focusSheetRow)}
                        onPress={() =>
                          fireOnce(`quality:${level}`, () => chooseQuality(level))
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`Quality ${qualityLabel(level)}`}
                      >
                        <View style={stylesLiveOverlay.sheetCheck}>
                          {qualityCurrent === level ? (
                            <MaterialIcons name="check" size={18} color="#FFFFFF" />
                          ) : null}
                        </View>
                        <Text style={stylesLiveOverlay.sheetRowLabel}>
                          {level === 'default' ? 'Auto (recommended)' : qualityLabel(level)}
                        </Text>
                      </Pressable>
                    ))}
                    {qualityLevels.length === 0 ? (
                      <Text style={stylesLiveOverlay.sheetNote}>
                        The player has not reported other qualities for this
                        stream, so only Auto can be offered.
                      </Text>
                    ) : null}
                  </>
                )}
              </View>
            </View>
          ) : null}
        </>
      ) : null}
      {/* The live line layer (SW v150): mounted once, after the
          visible block, so its absolutely-positioned parts land
          on the same pixels the in-block line/scrub zone used —
          slim while hidden, raised (+ scrub strip) while the
          controls are up and no sheet covers the stage, nothing
          in the pre-play window (the bottom block is held back
          then, and the old tree painted no raised line either;
          the slim line belongs to the hidden state only). */}
      <LiveLineLayer
        playerKey={playerKey}
        timeRef={timeRef}
        startedAt={startedAt}
        durationSeconds={durationSeconds}
        variant={!visible ? 'slim' : visible && hasPlayed && !sheetOpen ? 'raised' : 'none'}
        onSeek={onSeek}
        onScrubbingChange={setLineScrubbing}
        seekFloorSignalRef={seekFloorSignalRef}
      />
      {/* Fullscreen exit chip (SW v105): while the stage is in
          browser fullscreen this affordance NEVER hides — the
          auto-hide may take the control row, but a viewer on a
          TV (remote = mouse) must always see the way back out.
          It calls the same toggle the fullscreen button uses,
          which exits while fullscreen is active. Rendered
          OUTSIDE the `visible` block on purpose. */}
      {isFullscreen ? (
        <View style={stylesLiveOverlay.exitFsWrap}>
          <Pressable
            ref={bindWebClickEl('exitFs')}
            onPress={() => fireOnce('exitFs', onFullscreen)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Exit full screen"
            style={withFocusRing(stylesLiveOverlay.exitFsChip, stylesLiveOverlay.focusRing)}
          >
            <MaterialIcons name="fullscreen-exit" size={20} color="#FFFFFF" />
            <Text style={stylesLiveOverlay.exitFsText}>Exit full screen</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );
}

/**
 * App-level fullscreen chrome for the PLAIN YouTube players
 * (SW v110): the Watch page's player and a completed session's
 * replay in SessionWatch. Until v110 those surfaces carried NO
 * app chrome at all — the only fullscreen affordance was
 * YouTube's own in-iframe "Enter full screen" button, whose
 * request is exactly the path old-TV engines and gesture-less
 * clicks refuse (it failed every cloud-harness sweep from v105
 * to v109 while a clean-Chromium check passed it, and the
 * user's TV is the old-engine class). The live overlay's toggle
 * is the path that lands — real requestFullscreen on the stage
 * viewport first, the host's app-level fsFit state + Exit chip
 * behind it (the SW v128 two-leg chain) — so this chrome drives
 * the SAME host machinery
 * (toggleStageFullscreen / stageFsActive); there is no second
 * fullscreen implementation.
 *
 * Placement (SW v128, player fix round defect 1b): the row sits
 * 48px ABOVE the picture's bottom edge — clear of the embed's
 * own control bar — with the button at its right end. Until
 * v128 the row hugged the bottom edge and our disc painted over
 * the exact corner the embed's own fullscreen glyph occupies,
 * taking its taps: on TV the two control sets read as fighting,
 * and the embed's button could never be reached. The disc now
 * never covers any of the embed's controls — never the title
 * (top), never "Watch on YouTube" (bottom-left in the cued
 * state), never the channel branding, never the control bar —
 * and the player's own native button is untouched in the
 * embed's parameters and still works wherever it works. The disc behind the glyph (the live overlay's
 * centre-cluster treatment) keeps the option findable over any
 * picture: the user's standing demand is a fullscreen option
 * that WORKS, everywhere. (SW v132 gave this chrome the live
 * overlay's auto-hide discipline while playing — an earlier
 * version of this note claimed it never hides; that has not
 * been true since v132 — and SW v150 gives every surface the
 * summon shield below, so a hidden disc is always one stage
 * tap away, on native as well as web.) While
 * fullscreen is active the button gives way to the SAME
 * persistent Exit chip the live overlay renders (identical
 * styles), which never hides either — the way back out is
 * always on screen, and it calls the same toggle, whose exit is
 * state-driven and restores the exact prior geometry.
 */
function PlainPlayerFullscreenChrome({
  isFullscreen,
  onFullscreen,
  playing,
  activityRef,
  summonShield,
}: {
  isFullscreen: boolean;
  onFullscreen: () => void;
  /** The host's transport flag — the auto-hide runs only while playing. */
  playing: boolean;
  /**
   * The host's stage activity feed (the same ref the live
   * overlay registers into; the two chromes never mount
   * together): pointer/keyboard activity inside the stage
   * re-shows this chrome and restarts its hide window.
   */
  activityRef: RefObject<(() => void) | null>;
  /**
   * Summon-first tap discipline (SW v132): on the completed-
   * session REPLAY surface a bare stage tap used to land
   * straight on the embed — YouTube's controls appeared AND
   * the recording paused on the same press (TV Test
   * catalogue). While this chrome is hidden, a transparent
   * shield then covers the stage: the first press only
   * summons the chrome (exactly the live overlay's shield
   * discipline); the shield stands down while the chrome is
   * up, so a second, deliberate press reaches the embed and
   * acts. SW v150 (the 2026-12-05 audit, FS1): plain Watch now
   * takes the shield TOO — since v132 this chrome auto-hides
   * while playing, and the activity feed that re-shows it is
   * web-only, so on the APK the hidden disc was unreachable
   * (YouTube's in-embed glyph is a dead tap in
   * react-native-webview, which has no onShowCustomView): the
   * fullscreen button effectively did not exist on the phone.
   * The one mount point passes the shield unconditionally;
   * the prop stays so the discipline is explicit at the call.
   */
  summonShield: boolean;
}) {
  // TV click path (SW v105 pattern, the same belt-and-braces
  // SessionLiveOverlay carries): on web the control ALSO gets a
  // raw DOM click listener on its host element, bypassing React
  // Native Web's responder system — the layer that swallowed
  // remote clicks on the user's old webOS Chromium. Both paths
  // funnel through fireOnce, which collapses the double-fire
  // inside 250 ms, so a healthy engine behaves exactly as
  // before. The effect re-runs every render (no dep array, the
  // overlay's shape) so whichever control is mounted — the
  // fullscreen button, the exit chip, or the summon shield —
  // is the bound one, acting through actionRef (the toggle
  // while the chrome is up, the summon while it is hidden).
  const webElRef = useRef<unknown>(null);
  const fireStampRef = useRef(0);
  const fireOnce = useCallback(() => {
    const now = Date.now();
    if (now - fireStampRef.current < 250) return;
    fireStampRef.current = now;
    onFullscreen();
  }, [onFullscreen]);

  // ── Auto-hide (SW v132) ────────────────────────────────────
  // Until now this chrome NEVER hid: the fullscreen disc sat
  // on the picture for the whole playback and the Exit pill
  // lingered through fullscreen idle (TV Test catalogue). It
  // now runs the live overlay's discipline, same pure planner:
  // visible on activity, hidden after the budget while playing
  // (3 s phone / 8 s wide), suspended while keyboard focus is
  // inside it, and re-shown the moment playback pauses (a
  // paused player always carries its controls — also the
  // native recovery path, where no activity feed exists).
  // The hidden state renders NOTHING (no disc, no pill) — the
  // slim state is a clean picture.
  const [visible, setVisible] = useState(true);
  const [aliveTick, setAliveTick] = useState(0);
  const hideDeadlineRef = useRef<number | null>(null);
  const keepAlive = useCallback(() => {
    hideDeadlineRef.current = null;
    setAliveTick((t) => t + 1);
  }, []);
  const summon = useCallback(() => {
    setVisible(true);
    keepAlive();
  }, [keepAlive]);
  useEffect(() => {
    activityRef.current = summon;
    return () => {
      activityRef.current = null;
    };
  }, [activityRef, summon]);
  // A fullscreen flip is a fresh showing, and a paused player
  // always carries its controls: both reactions are state
  // adjustments made during render — the React-endorsed shape
  // for prop-change reactions (the set-state-in-effect lint
  // forbids the effect form of exactly this). The aliveTick
  // bump re-plans the hide window for the fresh showing; a
  // stale deadline in the past re-grants a full budget anyway.
  const [prevChromeGate, setPrevChromeGate] = useState({ fs: isFullscreen, playing });
  if (prevChromeGate.fs !== isFullscreen || prevChromeGate.playing !== playing) {
    const fsChanged = prevChromeGate.fs !== isFullscreen;
    setPrevChromeGate({ fs: isFullscreen, playing });
    if (fsChanged || !playing) {
      setVisible(true);
      setAliveTick((t) => t + 1);
    }
  }
  const { width: chromeWindowWidth } = useWindowDimensions();
  const hideBudgetMs =
    chromeWindowWidth >= 1024 ? OVERLAY_AUTOHIDE_WIDE_MS : OVERLAY_AUTOHIDE_MS;
  const [focusWithin, setFocusWithin] = useState(false);
  useEffect(() => {
    if (focusWithin) return;
    const plan = planOverlayHide({
      visible,
      playing,
      deadline: hideDeadlineRef.current,
      now: Date.now(),
      budgetMs: hideBudgetMs,
    });
    hideDeadlineRef.current = plan.deadline;
    if (plan.delayMs == null) return;
    const timer = setTimeout(() => setVisible(false), plan.delayMs);
    return () => clearTimeout(timer);
  }, [visible, playing, focusWithin, aliveTick, hideBudgetMs]);
  // Focus-within suspension (the v131 overlay pattern): while
  // keyboard focus sits on the mounted control, the hide is
  // suspended — a focused control never unmounts under the
  // remote viewer's next keypress.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    type WebDoc = {
      addEventListener?: (t: string, f: (e: { target?: unknown; relatedTarget?: unknown }) => void) => void;
      removeEventListener?: (t: string, f: (e: { target?: unknown; relatedTarget?: unknown }) => void) => void;
    };
    const doc = (globalThis as { document?: WebDoc }).document;
    if (!doc?.addEventListener) return;
    const onFocusIn = (e: { target?: unknown }) => {
      if (e.target != null && e.target === webElRef.current) {
        setFocusWithin(true);
        keepAlive();
      }
    };
    const onFocusOut = (e: { relatedTarget?: unknown }) => {
      if (e.relatedTarget !== webElRef.current) {
        setFocusWithin(false);
        keepAlive();
      }
    };
    doc.addEventListener('focusin', onFocusIn);
    doc.addEventListener('focusout', onFocusOut);
    return () => {
      doc.removeEventListener?.('focusin', onFocusIn);
      doc.removeEventListener?.('focusout', onFocusOut);
    };
  }, [keepAlive]);

  const actionRef = useRef<() => void>(() => {});
  useEffect(() => {
    actionRef.current = visible ? fireOnce : summon;
  });
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = webElRef.current as {
      addEventListener?: (t: string, f: (e: Event) => void) => void;
      removeEventListener?: (t: string, f: (e: Event) => void) => void;
    } | null;
    if (!el?.addEventListener) return;
    const fn = () => actionRef.current();
    // Remote activation (SW v131): the same raw Enter path the
    // live overlay carries — a TV remote's OK is a keydown, and
    // Enter does not reliably become the click onPress waits
    // for; preventDefault cancels the native click on engines
    // that do produce one, and fireOnce collapses any residue,
    // so the toggle fires exactly once on every engine.
    const key = (e: Event) => {
      const ke = e as KeyboardEvent;
      if (ke.key !== 'Enter') return;
      ke.preventDefault();
      actionRef.current();
    };
    el.addEventListener('click', fn);
    el.addEventListener('keydown', key);
    return () => {
      el.removeEventListener?.('click', fn);
      el.removeEventListener?.('keydown', key);
    };
  });
  const bindWebEl = useCallback((node: unknown): void => {
    webElRef.current = node;
  }, []);

  // The summon shield (see the prop note): mounted only while
  // the chrome is hidden, so a press that lands on it can only
  // ever show the controls; once they are up it is gone and
  // the next press reaches the embed itself.
  const shield = !visible && summonShield ? (
    <Pressable
      ref={bindWebEl}
      onPress={summon}
      style={withFocusRing(StyleSheet.absoluteFill, stylesLiveOverlay.focusShield)}
      accessibilityRole="button"
      accessibilityLabel="Show player controls"
    />
  ) : null;

  if (isFullscreen) {
    return (
      <>
        {shield}
        {visible ? (
          <View style={stylesLiveOverlay.exitFsWrap}>
            <Pressable
              ref={bindWebEl}
              onPress={fireOnce}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Exit full screen"
              style={withFocusRing(stylesLiveOverlay.exitFsChip, stylesLiveOverlay.focusRing)}
            >
              <MaterialIcons name="fullscreen-exit" size={20} color="#FFFFFF" />
              <Text style={stylesLiveOverlay.exitFsText}>Exit full screen</Text>
            </Pressable>
          </View>
        ) : null}
      </>
    );
  }
  return (
    <>
      {shield}
      {visible ? (
        <View pointerEvents="box-none" style={stylesPlainFs.row}>
          <Pressable
            ref={bindWebEl}
            onPress={fireOnce}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Fullscreen"
            style={withFocusRing(stylesPlainFs.button, stylesLiveOverlay.focusRingRow)}
          >
            <View style={stylesPlainFs.disc}>
              <MaterialIcons name="fullscreen" size={24} color="#FFFFFF" />
            </View>
          </Pressable>
        </View>
      ) : null}
    </>
  );
}

const stylesPlainFs = StyleSheet.create({
  // The live overlay's row geometry (stylesLiveOverlay.row: a
  // 44px row, 8px horizontal padding) with the single control at
  // the right end — but lifted 48px off the picture's bottom
  // edge (SW v128, defect 1b) so the disc floats ABOVE the
  // embed's own control bar instead of painting over its
  // fullscreen glyph in the bottom-right corner.
  row: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 48,
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingHorizontal: 8,
  },
  button: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The translucent dark disc (the live overlay's centre-cluster
  // treatment): the glyph stays readable over any picture,
  // bright broadcast frames included.
  disc: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});

// IFrame API quality levels → the labels the sheet shows, and
// the rank that orders them best-first. Levels outside the map
// still render (their raw string) and sort last.
const QUALITY_LABELS: Record<string, string> = {
  highres: '2160p+',
  hd2160: '2160p',
  hd1440: '1440p',
  hd1080: '1080p',
  hd720: '720p',
  large: '480p',
  medium: '360p',
  small: '240p',
  tiny: '144p',
  default: 'Auto',
};
const QUALITY_RANK: Record<string, number> = {
  highres: 8,
  hd2160: 7,
  hd1440: 6,
  hd1080: 5,
  hd720: 4,
  large: 3,
  medium: 2,
  small: 1,
  tiny: 0,
};

const stylesLiveOverlay = StyleSheet.create({
  exitFsWrap: {
    position: 'absolute',
    top: 10,
    right: 10,
    zIndex: 60,
  },
  exitFsChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(0,0,0,0.65)',
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  exitFsText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  // Keyboard focus indication (SW v131): a remote viewer
  // navigates by focus — focus that cannot be seen is focus
  // that does not exist (the TV Test catalogue found it
  // invisible on almost every stop). The plain ring follows
  // each control's own radius; the bare-glyph row buttons get
  // a ring with its own round shape; sheet rows take a wash;
  // the tap shield outlines the stage, so the viewer can see
  // the player itself is the focused stop.
  focusRing: { borderWidth: 2, borderColor: '#FFFFFF' },
  focusRingRow: { borderWidth: 2, borderColor: '#FFFFFF', borderRadius: 22 },
  focusSheetRow: { backgroundColor: 'rgba(255,255,255,0.16)' },
  focusShield: { borderWidth: 2, borderColor: 'rgba(255,255,255,0.85)' },
  centreWrap: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The centre cluster (redesign v2, the reference layout):
  // −10s · play/pause · +10s in one centred row.
  centreRow: { flexDirection: 'row', alignItems: 'center', gap: 28 },
  centreButton: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  centreSideButton: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Top-left chips (redesign v2): the red LIVE badge and the
  // eye chip with the real watching count, over the picture's
  // top-left corner, shown only while the controls are up.
  topRow: {
    position: 'absolute',
    top: 12,
    left: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  liveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: LIVE_RED,
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  liveBadgeDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#FFFFFF' },
  liveBadgeText: { color: '#FFFFFF', fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  eyeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  eyeChipText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  // The hidden-controls live line, flush with the picture's
  // bottom edge: a faint full-width track (its end IS the live
  // edge) and the red fill up to the viewer's position. No
  // thumb — the visible set stays YouTube-live minimal. While
  // the controls are up, lineRaisedWrap below replaces it.
  lineWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
  },
  lineTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
    backgroundColor: 'rgba(255,255,255,0.30)',
  },
  lineFill: {
    position: 'absolute',
    left: 0,
    bottom: 0,
    height: 3,
    backgroundColor: LIVE_RED,
  },
  // The controls block over the picture's bottom edge: every
  // child is absolutely placed against the picture's bottom
  // edge — the gradient scrim behind all, the control row at
  // the very bottom (0–44), the invisible scrub strip
  // straddling the raised line (39–65, centred on it), and the
  // raised line itself at 50–55, directly above the row (the
  // reference layout; v90's 74px float was sent back down by
  // the user). The block's own height covers the row + line;
  // the strip and scrim overflow above it by design (overflow
  // is visible, box-none keeps the gaps tap-transparent).
  bottomBlock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 55,
  },
  scrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
  },
  row: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    height: 44,
  },
  // The raised line (visible-controls state): 5px, vivid
  // full-opacity red over a faint track, plus the playhead dot
  // centred on the line at the viewer's position (left % is
  // nudged back by half the dot via marginLeft).
  lineRaisedWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 50,
    height: 5,
  },
  lineRaisedTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    height: 5,
    backgroundColor: 'rgba(255,255,255,0.30)',
  },
  lineRaisedFill: {
    position: 'absolute',
    left: 0,
    top: 0,
    height: 5,
    backgroundColor: LIVE_RED,
  },
  lineDot: {
    position: 'absolute',
    top: -3.5,
    width: 12,
    height: 12,
    borderRadius: 6,
    marginLeft: -6,
    backgroundColor: LIVE_RED,
  },
  rowButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The volume cluster (redesign v2): speaker button + a 64px
  // slider, drawn like the reference — a thin white track, a
  // filled portion and a round dot at the level.
  volumeCluster: { flexDirection: 'row', alignItems: 'center' },
  volumeButton: {
    width: 40,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  volumeZone: {
    width: 64,
    height: 44,
    justifyContent: 'center',
  },
  volumeTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 20.5,
    height: 3,
    backgroundColor: 'rgba(255,255,255,0.35)',
  },
  volumeFill: {
    position: 'absolute',
    left: 0,
    top: 20.5,
    height: 3,
    backgroundColor: '#FFFFFF',
  },
  volumeDot: {
    position: 'absolute',
    top: 16,
    width: 12,
    height: 12,
    borderRadius: 6,
    marginLeft: -6,
    backgroundColor: '#FFFFFF',
  },
  time: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  rowSpacer: { flex: 1 },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  livePillBehind: { backgroundColor: LIVE_RED },
  // At the live edge the indicator is the reference's plain
  // "● Live" text on the scrim; while behind it becomes the
  // solid-red tappable pill above (the resync target).
  liveInline: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 2 },
  liveInlineText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: LIVE_RED },
  liveDotBehind: { backgroundColor: '#FFFFFF' },
  livePillText: { color: '#FFFFFF', fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  // Straddles the raised line: 39–65 above the picture's
  // bottom edge, centred on the line's 50–55 span.
  scrubZone: { position: 'absolute', left: 0, right: 0, bottom: 39, height: 26 },
  // The settings sheet (redesign v2 — the HostedPlayer pattern
  // in the overlay's on-picture colours): an absolute overlay
  // inside the player wrap with a tappable backdrop and a
  // bottom-anchored dark panel. Never a Modal (see the
  // component note).
  sheetOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'flex-end',
  },
  sheetBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  sheet: {
    backgroundColor: 'rgba(18,18,18,0.97)',
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
    paddingTop: 8,
    paddingBottom: 16,
    paddingHorizontal: 16,
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.35)',
    marginBottom: 8,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
  },
  sheetRowLabel: { flex: 1, color: '#FFFFFF', fontSize: 15 },
  sheetRowValue: { color: '#BDBDBD', fontSize: 14 },
  sheetBackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
  },
  sheetBackLabel: { color: '#FFFFFF', fontSize: 15, fontWeight: '600' },
  sheetCheck: { width: 24, alignItems: 'center' },
  sheetNote: { color: '#BDBDBD', fontSize: 13, lineHeight: 18, paddingVertical: 8 },
});

/**
 * The hosted stage player, memoized (SW v150 — the 2026-12-05
 * audit, P1): a hosted LIVE session's live edge advances every
 * second, and that tick used to be patched onto the item —
 * replacing it and re-rendering this entire host (stage tree,
 * overlays, every derivation) once a second for the whole
 * session. The edge now lives on the telemetry store and is
 * read HERE, inside this narrow wrapper: the tick re-renders
 * this wrapper and the player under it (which consumes the
 * edge), and nothing else. Every other prop is either a
 * primitive, the item itself, or one of the host's
 * identity-stable handlers, so the memo holds across the
 * host's ordinary re-renders. The key (presentation epoch for
 * session items) is applied by the host at this wrapper, so a
 * live→replay flip remounts wrapper and player together,
 * exactly as the player's own key did before.
 */
const HostedStagePlayer = memo(function HostedStagePlayer({
  item,
  videoId,
  mini,
  startSeconds,
  autoplay,
  playerRef,
  onTimeUpdate,
  onUserSeek,
  onPlayingChange,
  onReady,
}: {
  item: PlaybackItem;
  videoId: string;
  mini: boolean;
  startSeconds: number | undefined;
  autoplay: boolean;
  playerRef: RefObject<HostedPlayerHandle | null>;
  onTimeUpdate: (seconds: number) => void;
  onUserSeek: (seconds: number) => void;
  onPlayingChange: (p: boolean) => void;
  onReady: () => void;
}) {
  // The live edge: telemetry for the held item, falling back to
  // the item's mount-time seed before the first writer tick
  // (and for a key the telemetry does not hold). Non-live and
  // non-session items get undefined, exactly as the host's
  // inline expression produced before.
  const liveEdgeSeconds = usePlaybackTelemetry((s) =>
    item.sessionId != null && item.sessionLive
      ? s.itemKey === item.key
        ? s.hostedLiveEdgeSeconds
        : (item.hostedLiveEdgeSeconds ?? null)
      : undefined,
  );
  return (
    <HostedWatchPlayer
      ref={playerRef}
      videoId={videoId}
      thumbnailUrl={item.thumbnailUrl}
      title={item.title}
      startSeconds={startSeconds}
      autoplay={autoplay}
      mini={mini}
      sessionPaused={
        item.sessionId != null ? (item.hostedSessionPaused ?? false) : undefined
      }
      liveEdgeSeconds={liveEdgeSeconds}
      lockRate={item.sessionId != null ? (item.sessionLive ?? false) : undefined}
      onTimeUpdate={onTimeUpdate}
      onUserSeek={onUserSeek}
      onPlayingChange={onPlayingChange}
      onReady={onReady}
    />
  );
});

export function PlaybackHost({
  navigationRef,
}: {
  navigationRef: RefObject<NavigationContainerRef<RootStackParamList> | null>;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const insets = useSafeAreaInsets();

  const autoplayEnabled = usePreferencesStore((s) => s.autoplay);
  const item = usePlaybackStore((s) => s.item);
  const mode = usePlaybackStore((s) => s.mode);
  const dockLeaveKey = usePlaybackStore((s) => s.dockLeaveKey);
  const dockLeaveFrom = usePlaybackStore((s) => s.dockLeaveFrom);
  const dockRestored = usePlaybackStore((s) => s.dockRestored);
  const playing = usePlaybackStore((s) => s.playing);
  const slotRect = usePlaybackStore((s) => s.slotRect);
  const routeName = usePlaybackStore((s) => s.routeName);
  const watchKind = usePlaybackStore((s) => s.watchKind);
  const activeSessionId = usePlaybackStore((s) => s.activeSessionId);
  const setPlaying = usePlaybackStore((s) => s.setPlaying);
  const expand = usePlaybackStore((s) => s.expand);
  const storeClose = usePlaybackStore((s) => s.close);
  const setCoveredKey = usePlaybackStore((s) => s.setCoveredKey);
  const ownerByKey = usePlaybackStore((s) => s.ownerByKey);
  const claimOwnership = usePlaybackStore((s) => s.claimOwnership);
  const releaseOwnership = usePlaybackStore((s) => s.releaseOwnership);
  const { user, profile } = useAuth();
  // The history writers/flushes below key account writes on the
  // user id alone; the primitive is captured by their closures
  // (SW v114 — declared here because several of those effects sit
  // above the history gate that also uses it).
  const historyUserId = user?.id ?? null;

  const ytRef = useRef<YouTubePlayerHandle>(null);
  const hostedRef = useRef<HostedPlayerHandle>(null);
  // The session surface's player (seamless-player fix): a session
  // item's instance is a YouTubeEmbed (the session presentation —
  // frozen ?start=, controls=0 while live), driven by
  // SessionWatch through playerBridge. sessionTimeRef mirrors its
  // last reported position (the embed reports via onTimeUpdate,
  // it has no getCurrentTime of its own).
  const sessionEmbedRef = useRef<YouTubeEmbedHandle>(null);
  const sessionTimeRef = useRef<number | null>(null);
  // SW v134 (deepest fullscreen fix): the plain player's last
  // reported position, mirrored continuously from its
  // infoDelivery feed — the resume source a fullscreen
  // remount seeks to at ready (the mount it replaces is gone
  // by then; the mirror is what survives it). Keyed to the
  // item it belongs to: a fresh item can never inherit the
  // previous item's position. Written only from the player's
  // own reports, never synthesised.
  const plainTimeRef = useRef<{ key: string; seconds: number } | null>(null);
  // SW v134: presentation-flip bookkeeping for the remount
  // hand-off (see nativeFsMount.ts). prevPresentationRef /
  // prevItemKeyRef remember the last committed render's
  // values; flipMountRef records a presentation flip FOR THE
  // SAME ITEM (stage→fs at rotation, fs→stage at exit) until
  // the new mount's ready handler consumes it. An item change
  // never records a flip — a new item's mount is a fresh
  // open, not a hand-off.
  const prevPresentationRef = useRef<FsPresentation>('stage');
  const prevItemKeyRef = useRef<string | null>(null);
  const flipMountRef = useRef<{ key: string; to: FsPresentation } | null>(null);
  // Stage fullscreen (SW v105, web): the live overlay's
  // fullscreen toggle fullscreens the stage VIEWPORT element —
  // embed, overlay and settings sheet together — never the bare
  // iframe. An iframe-only fullscreen isolates the video in the
  // browser's top layer, where no app control (including any
  // exit affordance) can ever paint; that stranded the user on
  // his TV with no visible way back. Mirrors HostedPlayer's
  // wrap pattern; native keeps the embed handle's fullscreen.
  const stageViewportRef = useRef<unknown>(null);
  const [stageFs, setStageFs] = useState(false);
  // Pointer-activity channel into the live overlay (SW v109):
  // the overlay registers its show + keep-alive here while it is
  // mounted; the document-level listener below feeds it every
  // mouse move that lands inside the stage viewport. Until v109
  // the overlay's visibility was toggled ONLY by clicks, so its
  // ~3 s auto-hide ran while the viewer was still AIMING at a
  // control — a TV remote crossing a 55″ screen, or any
  // automation that locates a button and then clicks it, takes
  // longer than the hide window; the row unmounted mid-aim and
  // the click landed on the toggle shield (which merely re-shows
  // the controls) or on the iframe. That race — not the
  // fullscreen machinery — is what the repeated "dead fullscreen
  // click" sweeps kept hitting: play/pause, clicked immediately
  // after a re-show, passed; fullscreen, attempted after slower
  // steps, lost the race every time. YouTube keeps controls alive
  // on pointer movement; now so do we.
  const overlayActivityRef = useRef<(() => void) | null>(null);
  // SW v150 (audit P3): the pending commit of a held "not
  // playing" player report — see reportPlaying below. A ref
  // (not state): the hold must never itself re-render.
  const playingHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    type WebDoc = {
      addEventListener?: (t: string, f: (e: { target?: unknown }) => void) => void;
      removeEventListener?: (t: string, f: (e: { target?: unknown }) => void) => void;
    };
    const doc = (globalThis as { document?: WebDoc }).document;
    if (!doc?.addEventListener) return;
    const onMove = (e: { target?: unknown }) => {
      const vp = stageViewportRef.current as { contains?: (n: unknown) => boolean } | null;
      if (!vp?.contains || e.target == null) return;
      if (vp.contains(e.target)) overlayActivityRef.current?.();
    };
    // Keyboard wake (SW v131): a TV remote produces keydowns,
    // not pointer movement — until now NOTHING on the keyboard
    // path fed this channel, so after the auto-hide a remote
    // viewer had no way to summon the controls at all (TV Test
    // catalogue: 32+ Tabs + 3 Enters, the overlay never
    // appeared). Any keydown now feeds the same activity
    // channel when the press belongs to the viewing context:
    // its target is inside the stage viewport, the focused
    // element is inside it, or nothing in particular is
    // focused (the cold-page state, where the remote's first
    // keypress lands). Typing in a field elsewhere (the chat
    // composer) satisfies none of these and never wakes the
    // overlay. A focusin landing inside the stage feeds it
    // too, so Tab travel that reaches the player wakes the
    // controls at the same moment.
    const onKey = (e: { target?: unknown }) => {
      const vp = stageViewportRef.current as { contains?: (n: unknown) => boolean } | null;
      if (!vp?.contains) return;
      const d = doc as { activeElement?: unknown; body?: unknown };
      const ae = d.activeElement;
      if (
        (e.target != null && vp.contains(e.target)) ||
        (ae != null && vp.contains(ae)) ||
        ae === d.body ||
        e.target === d.body
      ) {
        overlayActivityRef.current?.();
      }
    };
    const onFocusIn = (e: { target?: unknown }) => {
      const vp = stageViewportRef.current as { contains?: (n: unknown) => boolean } | null;
      if (!vp?.contains || e.target == null) return;
      if (vp.contains(e.target)) overlayActivityRef.current?.();
    };
    doc.addEventListener('mousemove', onMove);
    doc.addEventListener('pointermove', onMove);
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('focusin', onFocusIn);
    return () => {
      doc.removeEventListener?.('mousemove', onMove);
      doc.removeEventListener?.('pointermove', onMove);
      doc.removeEventListener?.('keydown', onKey);
      doc.removeEventListener?.('focusin', onFocusIn);
    };
  }, []);
  // Native fullscreen (SW v107): there is no browser fullscreen
  // on native and the session embed's handle implements no
  // goFullscreen there, so the host carries an app-level
  // fullscreen state instead — while it is set, the placement
  // machinery below renders the same full-window fsFit geometry
  // the web fullscreenchange path produces, and the overlay's
  // Exit chip (driven by stageFsActive) is the way back. The
  // state is keyed to the item it was engaged for and the
  // derivation also requires full mode, so a docked, closed or
  // replaced item can never inherit it — no reset effect needed
  // and none can strand the app covered.
  const [nativeFsKey, setNativeFsKey] = useState<string | null>(null);
  const nativeFs =
    nativeFsKey != null && item != null && item.key === nativeFsKey && mode === 'full';
  // ORIENTATION (SW v128, player fix round defect 2): the
  // manifest locks the activity portrait (app.json "orientation"
  // stays "portrait" — the app is portrait-first), so the
  // app-level fullscreen above rendered a 16:9 letterbox inside a
  // portrait screen forever: nothing in the app ever asked for
  // landscape. The ask now lives HERE, driven by the DERIVED
  // nativeFs state — not by the toggle — so every path that ends
  // fullscreen (the toggle, an item change, a close, a dock: all
  // of them flip this derivation) restores portrait through the
  // same door, and a stranded sideways lock is impossible by
  // construction. Runtime lockAsync overrides the manifest value
  // for the living activity (SDK 58 screen-orientation docs).
  // Native only: web fullscreen is real browser fullscreen with
  // its own geometry and never reaches this state.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    void ScreenOrientation.lockAsync(
      nativeFs
        ? ScreenOrientation.OrientationLock.LANDSCAPE
        : ScreenOrientation.OrientationLock.PORTRAIT_UP,
    ).catch(() => undefined);
  }, [nativeFs]);
  // Web app-level fullscreen (SW v109): the same app-level state
  // on WEB, as the second and last leg of the toggle's fallback
  // chain (viewport element → this state; SW v128 removed the
  // middle embed wrap/iframe leg — see toggleStageFullscreen).
  // Some
  // engines reject every requestFullscreen — no transient
  // activation on a synthetic/CDP-dispatched click, old webOS
  // policy quirks — and until v109 such a tap produced literally
  // nothing (the v105–v107 sweeps' dead clicks; the catalogue's
  // #15 three more). With this state the tap ALWAYS lands: the
  // stage renders the fsFit geometry and the Exit chip shows,
  // exactly as on native. Item-keyed + full-mode derived like
  // nativeFs, so it can never be inherited by a docked, closed
  // or replaced item.
  const [webFsKey, setWebFsKey] = useState<string | null>(null);
  const webAppFs =
    Platform.OS === 'web' &&
    webFsKey != null &&
    item != null &&
    item.key === webFsKey &&
    mode === 'full';
  const stageFsActive = stageFs || nativeFs || webAppFs;
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    type WebDoc = {
      fullscreenElement?: unknown;
      addEventListener?: (t: string, f: () => void) => void;
      removeEventListener?: (t: string, f: () => void) => void;
    };
    const doc = (globalThis as { document?: WebDoc }).document;
    if (!doc?.addEventListener) return;
    const onFsChange = () => {
      setStageFs(
        !!doc.fullscreenElement && doc.fullscreenElement === stageViewportRef.current,
      );
    };
    doc.addEventListener('fullscreenchange', onFsChange);
    return () => doc.removeEventListener?.('fullscreenchange', onFsChange);
  }, []);
  const toggleStageFullscreen = useCallback(() => {
    if (Platform.OS === 'web') {
      type WebDoc = {
        fullscreenElement?: unknown;
        exitFullscreen?: () => Promise<void>;
      };
      type WebEl = { requestFullscreen?: () => Promise<void> };
      const doc = (globalThis as { document?: WebDoc }).document;
      // Exit is state-driven: whatever element the browser put
      // in the top layer, exitFullscreen leaves it.
      if (doc?.fullscreenElement) {
        void doc.exitFullscreen?.().catch(() => undefined);
        return;
      }
      // The app-level fallback is up: this tap is its exit.
      if (webFsKey != null) {
        setWebFsKey(null);
        return;
      }
      const itemKey = usePlaybackStore.getState().item?.key ?? null;
      const el = stageViewportRef.current as WebEl | null;
      if (el?.requestFullscreen) {
        // Fallback chain (SW v128, player fix round defect 1 —
        // shortened from the v107/v109 three-leg chain): the
        // viewport request, then the host's app-level state
        // IMMEDIATELY on rejection. The middle leg the old chain
        // tried — the embed's own goFullscreen, which fullscreens
        // the embed WRAP or the BARE IFRAME — is REMOVED: when it
        // succeeded, the top layer held only the embed while the
        // overlay and the Exit chip (siblings of the embed inside
        // the stage, never inside its wrap) could not paint at
        // all — a live session (embed at controls=0) was left
        // with no controls and no visible way back, and a plain
        // player read as "our controls vanished, YouTube's took
        // over". Which leg a given TV engine landed on was the
        // reported fluctuation. Now a tap lands in exactly one of
        // two presentations, both with our chrome in the same
        // tree as the picture: the real viewport fullscreen
        // (state follows the fullscreenchange EVENT, the listener
        // above — never the call), or the app-level fsFit state
        // with the Exit chip. A rejection is final for that call,
        // so no grace timer is needed: a slow SUCCESS resolves
        // instead of rejecting and the event supersedes cleanly;
        // exit stays state-driven (real fullscreen first, the
        // app-level state on the next tap — see above), so no
        // ordering can strand either state.
        void el.requestFullscreen().catch(() => {
          if (itemKey != null) setWebFsKey(itemKey);
        });
        return;
      }
      // No requestFullscreen on the viewport at all (very old
      // engine): straight to the app-level state.
      if (itemKey != null) setWebFsKey(itemKey);
      return;
    }
    // Native (SW v107): no browser fullscreen exists and the
    // native embed handle has no goFullscreen to call — the old
    // code called it anyway and silently did nothing, which is
    // why the APK had no working fullscreen even behind the
    // (then web-only) button. The host's app-level state is the
    // native path: keyed to the current item, it renders the
    // stage full-window while set (see nativeFsKey above).
    const key = usePlaybackStore.getState().item?.key ?? null;
    setNativeFsKey((cur) => (key != null && cur === key ? null : key));
    // SW v150 (audit FS3): pre-rotate ON THE TAP. The
    // orientation ask used to wait for the derived-state
    // effect above (tap → setState → render → effect →
    // lockAsync), so the v134 born-at-size remount landed a
    // beat before the screen turned and the rotation read as
    // part of the lag. The tap now fires the same lock
    // immediately; the derived effect stays as the safety net
    // for every OTHER path that ends fullscreen (an item
    // change, a close, a dock — all flip the derivation), so
    // no stranded sideways lock is possible, exactly as its
    // own note promises.
    if (key != null) {
      void ScreenOrientation.lockAsync(
        nativeFsKey === key
          ? ScreenOrientation.OrientationLock.PORTRAIT_UP
          : ScreenOrientation.OrientationLock.LANDSCAPE,
      ).catch(() => undefined);
    }
  }, [webFsKey, nativeFsKey]);

  // HARDWARE BACK EXITS FULLSCREEN FIRST (SW v150 — the
  // 2026-12-05 audit, FS2): on native, Android's Back during
  // stage fullscreen used to fall through to the screens'
  // panel-closer listeners and pop the route out from under a
  // fullscreen the viewer only wanted to leave. YouTube exits
  // fullscreen on the first Back and pops on the second; now
  // so do we — this host owns the fullscreen state, so it owns
  // the first Back: while stageFsActive, Back toggles
  // fullscreen off and is consumed (returning true stops the
  // event reaching the screens' listeners). The listener
  // registers when fullscreen engages — after the screens'
  // own mount-time listeners — and BackHandler serves the
  // most recent registration first, so the priority holds.
  useEffect(() => {
    if (Platform.OS === 'web' || !stageFsActive) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      toggleStageFullscreen();
      return true;
    });
    return () => sub.remove();
  }, [stageFsActive, toggleStageFullscreen]);
  // The hosted instance's last reported position, mirrored from
  // its onTimeUpdate (the bridge handle's getCurrentTime reads
  // it — same pattern as sessionTimeRef for the embed).
  const hostedTimeRef = useRef<number | null>(null);

  // CLOSE WITH PROGRESS FLUSH (SW v113, TV-test re-check #31):
  // every dismiss path in this host — the mini chrome X (YouTube
  // and hosted), the swipe-down dismiss (through dockActionsRef),
  // any future caller — goes through this wrapper, never the raw
  // store close. A completed (non-live) session item being closed
  // first has its LAST reported position synchronously written to
  // the session resume store, read straight from the instance's
  // own time mirror (sessionTimeRef / hostedTimeRef — no bridge,
  // no interval, no playing-flag gate). The v112 chain relied on
  // interval writers whose cleanup flush carried only their own
  // last tick; a close landing between ticks, or after an effect
  // restart had zeroed the tick memory, lost the position
  // entirely — the re-check's exact "play → dock → close X →
  // reopen at 0:00" flow. Live items are never written: they
  // rejoin at the live offset, never at a stored place.
  const close = useCallback(() => {
    const it = usePlaybackStore.getState().item;
    if (it?.sessionId && !it.sessionLive) {
      const seconds =
        it.kind === 'hosted' ? hostedTimeRef.current : sessionTimeRef.current;
      if (seconds != null && seconds > 1) {
        void writeSessionProgress(it.sessionId, Math.floor(seconds)).catch(
          () => undefined,
        );
      }
    }
    // SW v116 (Item 1): the close ALSO lands the watch in
    // history for EVERY item kind, from the same mirrors. Until
    // now a plain/hosted X-close relied on the item-transition
    // flush effect running afterwards with a usable observed
    // position — one more link in the chain that failed the
    // v115 re-check's hosted watch (57 s + docked + more, X-close,
    // no record anywhere). The shared writer ensures the record
    // at ≥5 s and stays update-only below it; live sessions are
    // excluded inside it.
    if (it && !it.sessionLive) {
      const seconds =
        it.kind === 'hosted'
          ? hostedTimeRef.current
          : it.sessionId != null
            ? sessionTimeRef.current
            : (ytRef.current?.getCurrentTime() ?? null);
      if (seconds != null && seconds > 1) {
        void writeHistoryProgressForItem(
          it,
          Math.floor(seconds),
          historyUserId,
          it.sessionDurationSeconds ?? null,
        );
      }
    }
    storeClose();
  }, [storeClose, historyUserId]);

  // Transport dispatch for the CURRENT item's ONE player instance
  // (seamless-player fix): a session YouTube item's instance is
  // the session embed, a plain YouTube item's is the Watch player,
  // hosted is the hosted player. Every pause/play/seek the host
  // performs goes through here so no code path can address a
  // second, stale instance.
  const playActivePlayer = useCallback(() => {
    if (!item) return;
    if (item.kind === 'hosted') hostedRef.current?.play();
    else if (item.sessionId != null) sessionEmbedRef.current?.play();
    else ytRef.current?.play();
  }, [item]);
  const pauseActivePlayer = useCallback(() => {
    if (!item) return;
    if (item.kind === 'hosted') hostedRef.current?.pause();
    else if (item.sessionId != null) sessionEmbedRef.current?.pause();
    else ytRef.current?.pause();
  }, [item]);
  const seekActivePlayer = useCallback(
    (seconds: number) => {
      if (!item) return;
      if (item.kind === 'hosted') hostedRef.current?.seekTo(seconds);
      else if (item.sessionId != null) sessionEmbedRef.current?.seekTo(seconds);
      else ytRef.current?.seekTo(seconds);
    },
    [item],
  );
  const activePlayerTime = useCallback((): number | null => {
    if (!item || item.kind === 'hosted') return null;
    if (item.sessionId != null) return sessionTimeRef.current;
    return ytRef.current?.getCurrentTime() ?? null;
  }, [item]);

  // TRANSITION RECOVERY (mini-player phone-stall fix, 29 Nov
  // 2026 — see transitionRecovery.ts for the full rationale):
  // the embed can still pause ITSELF across a dock/expand on
  // Android even with the geometry fixed below, and the store's
  // `playing` is only the embed's last report — without a net,
  // that self-pause is permanent until the next tap. Every pause
  // THIS host issues goes through commandPause, which stamps the
  // armed recovery: a deliberate pause always disarms it.
  const recoveryRef = useRef<TransitionRecovery | null>(null);
  const recoveryTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  // Set when a muted-escalation play is in flight for an item:
  // the moment the embed reports playing again, the sound comes
  // back (the Shorts autoplay pattern, completed).
  const mutedRecoveryKeyRef = useRef<string | null>(null);
  // FRESH-OPEN PLAY (viewer fix, 30 Nov 2026): a tapped video
  // must START — not sit on the YouTube poster waiting for a
  // second tap. The embed URL's autoplay=1 alone does not
  // guarantee that: browsers block unmuted autoplay when the
  // iframe loads outside the tap's gesture chain (the open
  // always crosses an async resolve first), and the native
  // WebView's iframe can equally end up cued. So a fresh open
  // COMMANDS play the moment the player reports ready (the
  // plain player's onReady below) — on web the command queues
  // inside the player until the IFrame API registers, so it
  // cannot be dropped; on native two bounded retries cover a
  // postMessage that lands before the iframe's API listener
  // exists. A retry fires only while this mount has never
  // reported playing (a user who played and then deliberately
  // paused is never overridden), the intent was not cancelled
  // by a deliberate pause (every host pause funnels through
  // commandPause, which cancels), and the same item is still
  // open full-screen. Hand-back mounts (a rescue position on
  // file, incl. the restored dock) are NOT fresh opens: they
  // inherit the saved play state exactly as before — a paused
  // restore stays paused.
  const freshPlayRef = useRef<{ key: string } | null>(null);
  const freshPlayTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const playedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (playing && item) playedKeyRef.current = item.key;
  }, [playing, item]);
  const cancelFreshPlay = useCallback(() => {
    freshPlayRef.current = null;
    for (const t of freshPlayTimersRef.current) clearTimeout(t);
    freshPlayTimersRef.current = [];
  }, []);
  const commandFreshPlay = useCallback(
    (key: string) => {
      ytRef.current?.play();
      cancelFreshPlay();
      freshPlayRef.current = { key };
      for (const delay of [700, 1800]) {
        freshPlayTimersRef.current.push(
          setTimeout(() => {
            if (freshPlayRef.current?.key !== key) return;
            if (playedKeyRef.current === key) return;
            const st = usePlaybackStore.getState();
            if (st.item?.key !== key || st.mode !== 'full' || st.playing) return;
            ytRef.current?.play();
          }, delay),
        );
      }
    },
    [cancelFreshPlay],
  );
  const commandPause = useCallback(() => {
    noteRecoveryPauseCommand(recoveryRef.current, Date.now());
    cancelFreshPlay();
    pauseActivePlayer();
  }, [pauseActivePlayer, cancelFreshPlay]);
  const runRecoveryCheck = useCallback(
    (recovery: TransitionRecovery) => {
      const st = usePlaybackStore.getState();
      const current = st.item;
      const action = nextRecoveryAction(recovery, {
        currentKey: current?.key ?? null,
        reportedPlaying: st.playing,
        now: Date.now(),
        // The muted escalation needs setMuted — only the plain
        // Watch player's handle has it (session embeds and the
        // hosted player get plain replays).
        mutedEscalation:
          current != null && current.kind === 'youtube' && current.sessionId == null,
      });
      if (action === 'none' || !current) return;
      if (action === 'play-muted') {
        mutedRecoveryKeyRef.current = current.key;
        ytRef.current?.setMuted(true);
      }
      playActivePlayer();
    },
    [playActivePlayer],
  );
  // Arm on every full ↔ mini transition of a YouTube item that
  // was playing as the transition began (either direction — the
  // phone stalled both ways), and schedule the two checks. A
  // transition of a paused video arms nothing.
  const prevRecoveryModeRef = useRef(mode);
  useEffect(() => {
    const prev = prevRecoveryModeRef.current;
    prevRecoveryModeRef.current = mode;
    if (mode === 'closed' || !item) {
      recoveryRef.current = null;
      for (const t of recoveryTimersRef.current) clearTimeout(t);
      recoveryTimersRef.current = [];
      return;
    }
    const isTransition =
      (prev === 'full' && mode === 'mini') || (prev === 'mini' && mode === 'full');
    // Not a transition (a re-render, an item patch, a surface
    // re-open of the same item): leave any armed recovery and
    // its timers exactly as they are — a stale check neutralises
    // itself against the current key in nextRecoveryAction.
    if (!isTransition || item.kind !== 'youtube') return;
    for (const t of recoveryTimersRef.current) clearTimeout(t);
    recoveryTimersRef.current = [];
    const recovery = armTransitionRecovery(
      item.key,
      usePlaybackStore.getState().playing,
      Date.now(),
    );
    recoveryRef.current = recovery;
    if (!recovery) return;
    for (const delay of RECOVERY_CHECK_DELAYS_MS) {
      recoveryTimersRef.current.push(
        setTimeout(() => runRecoveryCheck(recovery), delay),
      );
    }
  }, [mode, item, runRecoveryCheck]);
  // Complete a muted escalation: playing again → sound back.
  // Any other key/close state drops the pending unmute.
  useEffect(() => {
    const key = mutedRecoveryKeyRef.current;
    if (!key) return;
    if (!item || item.key !== key) {
      mutedRecoveryKeyRef.current = null;
      return;
    }
    if (playing) {
      mutedRecoveryKeyRef.current = null;
      ytRef.current?.setMuted(false);
    }
  }, [playing, item]);
  // The last instant the mode (or the item) changed: the
  // park-pause effect below must never land a pause inside a
  // transition's landing window (see its comment).
  const lastTransitionAtRef = useRef(0);
  useEffect(() => {
    lastTransitionAtRef.current = Date.now();
  }, [mode, item?.key]);
  // Expand bridging window (same fix): expanding flips the store
  // to 'full' at once, but on a slow phone the route name and the
  // Watch slot can land noticeably later — until they do, the
  // player keeps the dock-window geometry (the bridging branch
  // below) instead of flashing to the parked style, which the
  // park-pause could then mistake for a hidden player.
  const [expandBridgeActive, setExpandBridgeActive] = useState(false);
  const prevBridgeModeRef = useRef(mode);
  useEffect(() => {
    const prev = prevBridgeModeRef.current;
    prevBridgeModeRef.current = mode;
    if (prev !== 'mini' || mode !== 'full') return;
    setExpandBridgeActive(true);
    const t = setTimeout(() => setExpandBridgeActive(false), 1600);
    return () => clearTimeout(t);
  }, [mode]);
  // Which hosted item has a loaded, controllable player. The
  // floating mini only offers play/pause once this matches — before
  // that (URL still minting, or the signed-out gate) a transport
  // button would promise control it cannot deliver.
  const [hostedReadyKey, setHostedReadyKey] = useState<string | null>(null);

  // Draggable hosted mini (Part D-B4, user order: "fad ke kithe vi
  // rakh sakde, upar thalle jidhar marzi"): the floating hosted mini
  // can be dragged anywhere on screen and parked there. The offset
  // is session-only (it may reset per item/session — the user asked
  // for no persistence) and clamps so the mini can never leave the
  // screen or slide under the status bar / bottom nav zone.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [miniDrag] = useState(() => new Animated.ValueXY({ x: 0, y: 0 }));
  const [miniOffset, setMiniOffset] = useState({ x: 0, y: 0 });
  const miniItemKey = item?.key ?? null;
  const [miniKeySeen, setMiniKeySeen] = useState(miniItemKey);
  if (miniItemKey !== miniKeySeen) {
    // New item: the mini returns to its home corner (render-phase
    // state adjustment, the pattern this repo's hooks lint accepts).
    setMiniKeySeen(miniItemKey);
    setMiniOffset({ x: 0, y: 0 });
    miniDrag.setValue({ x: 0, y: 0 });
  }
  const clampMiniOffset = (x: number, y: number) => {
    const minX = -(windowWidth - 168 - 20);
    const maxUp = -(windowHeight - (layout.bottomNavHeight + Math.max(insets.bottom, 12) + 8) - 8 - 95 - insets.top - 44);
    return {
      x: Math.min(0, Math.max(minX, x)),
      y: Math.min(0, Math.max(maxUp, y)),
    };
  };
  const miniPan = useMemo(
    () =>
      PanResponder.create({
        // Claim a drag only once the finger has actually travelled —
        // plain taps fall through to the expand Pressable inside.
        onMoveShouldSetPanResponderCapture: (_e, g) =>
          Math.abs(g.dx) + Math.abs(g.dy) > 6,
        onPanResponderGrant: () => {
          miniDrag.setOffset(miniOffset);
          miniDrag.setValue({ x: 0, y: 0 });
        },
        onPanResponderMove: Animated.event([null, { dx: miniDrag.x, dy: miniDrag.y }], {
          useNativeDriver: false,
        }),
        // Release AND forced termination settle identically
        // (artifact fix, 29 Nov 2026): termination used to be
        // unhandled, so a drag the system interrupted (a parent
        // scroll taking over, an OS gesture) left the Animated
        // value mid-drag — offset at the OLD base, value at the
        // raw delta, never clamped, never flattened — and the
        // floating mini stayed wherever the finger had left it:
        // dragged up the screen and slid partway off the RIGHT
        // edge (the clamp only ever runs here), a foreign video
        // card peeking onto whatever surface was showing. The
        // React offset state never learned the position either,
        // so the next grant double-applied it. Both endings now
        // run the same clamped settle.
        onPanResponderRelease: (_e, g) => {
          miniDrag.flattenOffset();
          const next = clampMiniOffset(miniOffset.x + g.dx, miniOffset.y + g.dy);
          setMiniOffset(next);
          miniDrag.setValue(next);
        },
        onPanResponderTerminate: (_e, g) => {
          miniDrag.flattenOffset();
          const next = clampMiniOffset(miniOffset.x + g.dx, miniOffset.y + g.dy);
          setMiniOffset(next);
          miniDrag.setValue(next);
        },
        onPanResponderTerminationRequest: () => false,
      }),
    // clampMiniOffset closes over the live dimensions/insets; the
    // responder is rebuilt when they or the base offset change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [miniDrag, miniOffset, windowWidth, windowHeight, insets.bottom, insets.top],
  );

  // ── YouTube dock gestures (APK v3 item 3a + drag-to-reposition,
  // player-system fix 30 Nov 2026; WEB ENABLED by the user's
  // reversal later the same day) ────────────────────────────────
  // The v83 removal took ALL gestures off the YouTube dock (a phone
  // stall traced to the old drag-transform dock) and left web-style
  // Back-only docking everywhere. The v3 order restored swipe on
  // the APK; the user then asked to also GRAB the mini and move it
  // up/down like real YouTube. The final gesture map:
  //  - TAP the picture/title → expand (the Pressables; the
  //    responder only claims after clear vertical travel, so taps
  //    are never stolen);
  //  - FLICK/drag UP past threshold (dy ≤ −56 or vy < −0.5) →
  //    expand;
  //  - FLICK/drag DOWN past threshold (dy ≥ 56 or vy > 0.5) →
  //    dismiss (close);
  //  - SLOW DRAG (below the flick thresholds) → the dock FOLLOWS
  //    the finger vertically and STAYS where it is dropped,
  //    clamped between its home above the bottom nav and a top
  //    stop below the status bar (dockHomeY). A short slow drag
  //    (< 10px) springs back home instead.
  //  - TERMINATE settles exactly like a slow release (stay at the
  //    clamped drop point, no threshold action) — the v92 rule:
  //    threshold actions fire only on a genuine release.
  // Web joins in (user reversal, 30 Nov 2026 — "ohnu apa drag kr
  // skiye"): the same responder runs on the PWA, where PanResponder
  // rides mouse/touch drags; the v83 web Back-only order is
  // superseded. The geometry below is the floating BOX's: bottom
  // edge at bottomOffset + 8, MINI_BOX_HEIGHT tall.
  // The gesture layer follows the house rules:
  //  - it claims a move ONLY after clear vertical travel (> 8px and
  //    dominantly vertical), so plain taps still reach the expand
  //    Pressable / transport buttons, and horizontal scrolls are
  //    never stolen;
  //  - it drives ONE Animated.Value (dockDragY) applied as a
  //    translateY to BOTH the dock chrome row and the dock window,
  //    so picture and bar travel together — the value carries the
  //    resting offset (dockHomeY) plus the live drag delta;
  //  - it never resizes or transforms the STAGE — the clipped-window
  //    dock's constant-stage rule (the actual v83 stall fix) is
  //    untouched; only the window/chrome containers translate.
  const [dockDragY] = useState(() => new Animated.Value(0));
  // The dock's resting translateY (≤ 0: it can rest anywhere from
  // its home above the bottom nav UP to the top stop). A ref, not
  // state: the responder reads/writes it inside gesture callbacks,
  // and the Animated value mirrors it — no re-render is needed for
  // a position the animation already shows.
  const dockHomeRef = useRef(0);
  const dockActionsRef = useRef<{ expand: () => void; close: () => void }>({
    expand: () => {},
    close: () => {},
  });
  // A new item docks at home; a closed item forgets its rest spot.
  const dockItemKey = item?.key ?? null;
  useEffect(() => {
    dockHomeRef.current = 0;
    dockDragY.setValue(0);
  }, [dockItemKey, dockDragY]);
  const dockPan = useMemo(() => {
    // The box's geometry, from the same formula as the render's
    // bottomOffset: bottom edge at bottomOffset + 8,
    // MINI_BOX_HEIGHT tall.
    const bottomOffset = layout.bottomNavHeight + Math.max(insets.bottom, 12) + 8;
    const maxUp = Math.max(
      0,
      windowHeight - insets.top - 8 - (bottomOffset + 8) - MINI_BOX_HEIGHT,
    );
    const clampDockY = (y: number) => Math.min(0, Math.max(-maxUp, y));
    const springHome = () => {
      Animated.spring(dockDragY, {
        toValue: dockHomeRef.current,
        useNativeDriver: false,
        friction: 8,
        tension: 60,
      }).start();
    };
    const settle = (dy: number) => {
      // A slow drag's ending (release or terminate): the dock
      // stays where it was dropped (clamped); a sub-10px drift
      // springs back to the resting spot instead.
      if (Math.abs(dy) > 10) {
        const next = clampDockY(dockHomeRef.current + dy);
        dockHomeRef.current = next;
        dockDragY.setValue(next);
      } else {
        springHome();
      }
    };
    // The handlers read dockHomeRef (filled long before any real
    // gesture lands) — that read happens only on a gesture event,
    // never during render, but the refs rule cannot prove a
    // PanResponder created in useMemo is never read during render,
    // so it is silenced for this one call (same pattern as
    // SwipeableRow / SessionChat in this codebase).
    // eslint-disable-next-line react-hooks/refs
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_e, g) =>
        Math.abs(g.dy) > 8 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderMove: (_e, g) => {
        dockDragY.setValue(clampDockY(dockHomeRef.current + g.dy));
      },
      onPanResponderRelease: (_e, g) => {
        if (g.dy <= -56 || g.vy < -0.5) {
          // Expand: the dock hands its resting offset back so a
          // later re-dock of the same item starts where it was.
          dockDragY.setValue(dockHomeRef.current);
          dockActionsRef.current.expand();
        } else if (g.dy >= 56 || g.vy > 0.5) {
          dockHomeRef.current = 0;
          dockDragY.setValue(0);
          dockActionsRef.current.close();
        } else {
          settle(g.dy);
        }
      },
      onPanResponderTerminate: (_e, g) => {
        settle(g.dy);
      },
      onPanResponderTerminationRequest: () => false,
    });
  }, [dockDragY, windowHeight, insets.bottom, insets.top]);

  // expandToWatch lives up here (not beside the other navigation
  // helpers below): the dock-gesture effect below must sit above
  // the component's early return (hooks-first), and it hands this
  // function to the responder through dockActionsRef.
  const expandToWatch = () => {
    // Moved above the early return (item is still nullable here —
    // the old site sat below the `if (!item ...) return null`).
    if (!item) return;
    expand();
    // A docked SESSION returns to its Session page, not the plain
    // Watch page (session docking, 29 Nov 2026): the session
    // screen re-derives the synced position from the schedule, so
    // the viewer lands back in the samagam at the live point,
    // with presence and chat, exactly where the dock took over.
    if (item.sessionId) {
      navigationRef.current?.navigate('SessionWatch', { sessionId: item.sessionId });
      return;
    }
    // ONLY the param form that produced this item's key
    // (watchRouteParamsForItem, Experiment B SW v111): passing
    // both ids always lands WatchScreen on the youtubeVideoId
    // key, so a docked item that was opened by catalogue row
    // (`row:<id>` key) expanded into a DIFFERENT item key — the
    // store treated the expand's own hand-off as a fresh open
    // and the player remounted instead of just changing
    // geometry. The session branch above is unaffected (its key
    // is the session id, not a Watch param form).
    navigationRef.current?.navigate('Watch', watchRouteParamsForItem(item));
  };

  // The native dock gesture (item 3a) acts through this ref. This
  // effect MUST sit above the component's early return (hooks-first)
  // — it runs every render so the ref always holds the current
  // expand/close pair.
  useEffect(() => {
    dockActionsRef.current = { expand: expandToWatch, close };
  });

  // CONSTANT STAGE (phone-stall fix, 29 Nov 2026): the YouTube
  // iframe fills its stage at 100%×100%, so every layout resize
  // of the stage is a resize of the player's own viewport — and
  // on the user's Android phone the YouTube player answers a
  // viewport resize with a quality switch + rebuffer: the
  // visible "ruk ke chaldi hai" stall on every dock and every
  // expand, even though the element never remounts (desktop
  // browsers ride the same resize out invisibly). The old dock
  // path resized the stage three times per round trip (slot size
  // → 200×113 mini stage → slot size, via the stageFill ↔
  // miniStage style swap and the wrapper's width/height change).
  // Now the stage size is captured from the item's measured slot
  // and then FROZEN for as long as the item lives. The size only
  // moves when a slot for the item is actually (re)measured in
  // full view, i.e. a genuine viewport change (rotation, a
  // different surface), never on a dock/expand.
  //
  // CLIPPED WINDOW (second phone-stall fix, later the same day):
  // the first fix docked by TRANSFORM-SCALING the frozen stage
  // into the 104×59 window. The phone still stalled: the layout
  // box never moved, but the player's RENDERED size fell to
  // 104×59 — under YouTube's documented 200×200 minimum embed
  // viewport — and a scale change on an ancestor makes Android
  // Chrome re-raster the cross-process iframe's surface, which
  // the mobile player stack answers by pausing. The stage now
  // sits inside a plain viewport View (see the placement note at
  // the render): full mode the viewport IS the slot and the
  // stage sits at 0,0; the dock makes the viewport the 104×59
  // window and centres the stage under its clip; parking moves
  // the viewport off-screen. Only positions change — no resize,
  // no transform, no remount, no re-parent, in either direction.
  // (The drag-down-to-minimize gesture that also lived here was
  // removed the same day on the user's order: Back is now the
  // only way to dock.)
  const [stageSize, setStageSize] = useState<{ w: number; h: number } | null>(null);

  // HOOKS FIRST, always (regression fix, 28 Nov 2026): the Batch A
  // parked-pause effect was placed after an early
  // `if (!item) return null`, so the first video open rendered MORE
  // hooks than the initial empty render — React threw, the host's
  // error boundary (fallback null, no auto-retry) swallowed it, and
  // the player was dead for the whole session: recorded videos sat
  // on the slot poster forever with no iframe in the DOM at all.
  // Every hook now runs unconditionally; the empty return lives
  // below them, and the derived values are null-safe.
  const isWatchRoute = routeName === 'Watch';
  // Session surface (seamless-player fix, 29 Nov 2026): the
  // SessionWatch screen for THIS item's session owns the screen.
  // Its player is this host's single instance over the screen's
  // measured slot — so on this route the player is neither hidden
  // nor parked, it is simply HOME. A docked item belonging to any
  // other session (or a plain video) does not match and keeps the
  // old treatment: hidden bar, parked + paused.
  const sessionRouteOwns =
    routeName === 'SessionWatch' &&
    item != null &&
    item.sessionId != null &&
    item.sessionId === activeSessionId;
  // Foreign-to-session guard (hosted-session fault, 29 Nov 2026):
  // the park/hide rules below key off routeName, which is fed by
  // the NavigationContainer's state callbacks — on a fresh load it
  // is null until onReady, and it can lag a navigation by a frame
  // or more. In those windows a restored or held item from ANOTHER
  // session (or a plain video) was briefly visible — and mounted
  // visible-first, latching shownKey — on a session surface that
  // never started it: a guest on a HOSTED live session saw a
  // foreign YouTube iframe in the player area under the hosted
  // gate's own poster. activeSessionId is the second signal: the
  // SessionWatch screen sets it synchronously on mount, before any
  // navigation callback lands. While a session surface is up, an
  // item that is not THAT session's is foreign — never full, never
  // a mini, parked + paused like any bar-hidden route — no matter
  // what routeName currently says. The session's own item
  // (sessionId === activeSessionId) is untouched by this guard.
  const foreignToActiveSession =
    activeSessionId != null && item != null && item.sessionId !== activeSessionId;
  // Foreign PAINT guard (artifact fix, 29 Nov 2026): the rules
  // below already park a foreign item on a session surface, but
  // parking is a POSITION — belt-and-braces, a foreign item on a
  // session surface also paints at opacity 0, so no geometry
  // path (a stale slot, a mid-transition bridge, a drag offset
  // the clamp never saw) can put any part of it on screen. The
  // guard covers the case the activeSessionId check cannot:
  // the SessionWatch route is known but the screen's mount
  // effect has not published activeSessionId yet, and the held
  // item is a PLAIN video (sessionId null) — a session surface's
  // own item always carries its sessionId, so a plain item
  // there is foreign by construction. A session item awaiting
  // its id is never touched: it parks by position alone for
  // the frame or two until the id lands, exactly as before.
  const foreignPaintGuard =
    foreignToActiveSession ||
    (routeName === 'SessionWatch' &&
      activeSessionId == null &&
      item != null &&
      item.sessionId == null);
  const fullVisible =
    mode === 'full' &&
    slotRect != null &&
    item != null &&
    !foreignToActiveSession &&
    slotRect.key === item.key &&
    ((isWatchRoute && watchKind === 'plain') || sessionRouteOwns);
  const barHidden =
    (routeName != null &&
      (BAR_HIDDEN_ROUTES.has(routeName) || routeName.startsWith('Admin')) &&
      !sessionRouteOwns) ||
    (isWatchRoute && watchKind === 'session') ||
    foreignToActiveSession;
  // A mini NEVER renders on the SessionWatch surface for the
  // surface's OWN session (player-system fix, 30 Nov 2026): that
  // session's player belongs in the slot — SessionWatch's focus
  // hand-off flips the mode to 'full' and the bridge below holds
  // the geometry until the slot lands. Before this guard, a
  // hosted item still in 'mini' mode counted the route as owned,
  // un-hid the bar, and the floating hosted mini rendered AND
  // PLAYED over the session screen while the screen's own
  // in-screen player played the same item full-screen — the
  // double-playback screenshot. A one-frame park while the mode
  // flips is the correct worst case; a duplicate mini never is.
  const miniCardVisible =
    mode === 'mini' && item?.kind === 'youtube' && !barHidden && !sessionRouteOwns;
  const hostedMiniVisible =
    mode === 'mini' && item?.kind === 'hosted' && !barHidden && !sessionRouteOwns;
  // Bridge (Part D-N4 smoothness): expanding the mini flips the
  // store to 'full' at once, but the Watch slot only measures a few
  // hundred ms later — until then fullVisible is false and the
  // player used to fall into the parked off-screen style, so the
  // picture vanished mid-transition (a black gap on every expand /
  // fresh open). While the Watch route owns the screen and the slot
  // is still coming, the player now stays at its mini geometry —
  // visible, playing, same single instance — and the slot takes
  // over the moment it measures. No remount, no restart.
  // Phone-stall fix (29 Nov 2026): the bridge ALSO holds for the
  // first 1.6 s after ANY mini → full flip (expandBridgeActive),
  // even before the route name has updated to Watch — on a slow
  // phone that update can lag the tap by most of a second, and
  // without the bridge the player flashed to the parked style
  // mid-expand, where the park-pause could catch it.
  const bridging =
    mode === 'full' &&
    item != null &&
    !barHidden &&
    !fullVisible &&
    ((isWatchRoute && watchKind === 'plain') || sessionRouteOwns || expandBridgeActive);
  const bridgeYouTubeVisible = bridging && item?.kind === 'youtube';
  const bridgeHostedVisible = bridging && item?.kind === 'hosted';
  // OWNERSHIP (player-system fix, 30 Nov 2026): the host claims
  // its item's key whenever no one else holds it — on open, and
  // again the moment a rescue/session/shorts claim is released
  // (the hand-back). It NEVER displaces another owner: a claim
  // that finds the key held leaves the registry untouched, and
  // the host's instance is then the standby (see `suppressed`
  // below). The claim is released when the item closes or
  // changes; close() in the store releases it too.
  const itemKeyForOwnership = item?.key ?? null;
  React.useEffect(() => {
    if (!itemKeyForOwnership || mode === 'closed') return;
    const current = ownerOf(usePlaybackStore.getState().ownerByKey, itemKeyForOwnership);
    if (current == null) claimOwnership(itemKeyForOwnership, 'host');
  }, [itemKeyForOwnership, mode, ownerByKey, claimOwnership]);
  React.useEffect(() => {
    return () => {
      if (itemKeyForOwnership) releaseOwnership(itemKeyForOwnership, 'host');
    };
  }, [itemKeyForOwnership, releaseOwnership]);

  // A non-host owner holds this item right now (the Watch
  // screen's rescue player, a Watch session watch, the active
  // Short): the host instance stays MOUNTED (seamless-player
  // fix — it used to unmount, which made every rescue hand-back
  // a cold reload) but it is not VISIBLE: it parks, and the
  // suppression effect below pauses it, until the hand-back
  // seek lands on it warm.
  const itemOwner = item ? ownerOf(ownerByKey, item.key) : null;
  const suppressed = item != null && itemOwner != null && itemOwner !== 'host';
  // DOCK-LEAVE FLIGHT (SW v150 — the 2026-12-05 audit, B1/B2):
  // the store marks the item whose viewer just backed out of
  // the Watch surface (dockLeaveKey). The pop is already
  // dispatched — the surface is leaving — but the mode is
  // still 'full': instead of the old sequence (mini geometry
  // snapping onto the still-open Watch page, then the pop's
  // heavy unmount reading as a stuck beat), the placement
  // below flies the stage from the slot box to the dock box
  // as ONE animated motion riding the navigation transition,
  // and the flight effect lands the mode flip (minimize) when
  // the motion completes — the mini chrome mounts on the
  // UNDERLYING screen, never settled on the Watch page. The
  // player counts as visible throughout the flight, so the
  // park-pause (900 ms at the earliest) never touches a
  // ~320 ms transition and playback never breaks.
  const dockLeaving =
    dockLeaveKey != null &&
    item != null &&
    dockLeaveKey === item.key &&
    mode === 'full' &&
    !stageFsActive &&
    !suppressed;
  const playerVisible =
    !suppressed &&
    (fullVisible ||
      miniCardVisible ||
      hostedMiniVisible ||
      bridgeYouTubeVisible ||
      bridgeHostedVisible ||
      dockLeaving);
  const [dockLeaveAnim] = useState(() => new Animated.Value(0));
  const dockLeaveItemKey = dockLeaving ? (item?.key ?? null) : null;
  React.useEffect(() => {
    if (!dockLeaveItemKey) return;
    // Wide web keeps the instant flip: the TV/wide surface is
    // not the phone complaint, and its full-frame dock is a
    // stage resize (v106), not this flight.
    if (Platform.OS === 'web' && windowWidth >= 1024) {
      usePlaybackStore.getState().minimize();
      return;
    }
    if (!usePlaybackStore.getState().dockLeaveFrom) {
      // Nothing to fly from (the slot was not this item's at
      // mark time): land the dock at once — the pre-v150
      // behaviour, never worse.
      usePlaybackStore.getState().minimize();
      return;
    }
    dockLeaveAnim.setValue(0);
    const anim = Animated.timing(dockLeaveAnim, {
      toValue: 1,
      duration: 320,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    anim.start(({ finished }) => {
      if (finished) usePlaybackStore.getState().minimize();
    });
    return () => {
      anim.stop();
    };
  }, [dockLeaveItemKey, dockLeaveAnim, windowWidth]);
  // The flight's from-geometry, captured by the store at mark
  // time (see dockLeaveFrom): the live slotRect would vanish
  // with the leaving screen's cleanup mid-flight.
  const dockLeaveFromRect = dockLeaving ? dockLeaveFrom : null;
  const dockLeaveActive = dockLeaving && dockLeaveFromRect != null;

  // Publish dock visibility for content insets (N-3): tab screens
  // pad their scroll content by the dock height while it shows.
  const setDockVisible = usePlaybackStore((s) => s.setDockVisible);
  const rescuePosition = usePlaybackStore((s) => s.rescuePosition);
  // Suppression hygiene (fix round 6, R5-2): a rescue claim is
  // only meaningful while a Watch screen is on top. Any other
  // route means the rescue is gone or buried — release its claim
  // so it can never mute the host's own pause logic elsewhere.
  React.useEffect(() => {
    if (routeName !== 'Watch' && item && itemOwner === 'watch-rescue') {
      releaseOwnership(item.key, 'watch-rescue');
    }
  }, [routeName, item, itemOwner, releaseOwnership]);

  // Session-claim hygiene (SW v107, MINOR 2): the same stale-
  // claim class for 'watch-session'. Landing on /watch?sessionId=
  // mounts the Watch screen, which claims the session's key for
  // its in-screen player while focused; the v106 convergence then
  // replaces the route with SessionWatch, whose surface owns the
  // item through THIS host instance. If the Watch screen's claim
  // outlives it (cleanup ordering across the replace), the host's
  // instance for the session's own item stays suppressed —
  // parked, unpainted, its slot a dead black stage — until a
  // reload clears the in-memory registry (the sweep's ~11 s
  // black stage with dead centre clicks). On the session surface
  // a 'watch-session' claim on the surface's own item has no
  // living owner by construction, so release it on sight; the
  // claim effect above then takes the key for the host and the
  // hand-back proceeds warm.
  React.useEffect(() => {
    if (sessionRouteOwns && item && itemOwner === 'watch-session') {
      releaseOwnership(item.key, 'watch-session');
    }
  }, [sessionRouteOwns, item, itemOwner, releaseOwnership]);

  // Bar-hidden enforcement (fix round 6.1, R5-2 remainder): the
  // one-shot pause on entering a session/admin/auth page can be
  // escaped by a pre-roll AD — the embed ignores pauseVideo while
  // an ad plays, then the recording starts audibly on a page
  // whose whole point is that nothing plays there (the sweep
  // heard the docked kirtan through the session sign-in wall).
  // While the bar is hidden, re-assert the pause every 2.5 s:
  // pausing an already-paused player is a no-op, and no ad or
  // autoplay chain gets more than a couple of seconds of sound.
  React.useEffect(() => {
    if (!barHidden || !item || mode === 'closed') return;
    const t = setInterval(() => {
      commandPause();
    }, 2500);
    return () => clearInterval(t);
  }, [barHidden, item, mode, commandPause]);

  // PRESENCE (SW v108 — the mini-player watching-count hole, the
  // user's direct report; ownership COMPLETED in SW v109):
  // session presence used to be joined ONLY by SessionWatchScreen
  // (and Watch-with-sessionId), so the moment the viewer docked
  // the session into the mini player the screen unmounted, its
  // cleanup left presence, and the viewer vanished from the live
  // "X watching" count on every surface — while still watching.
  // v108 added this host join alongside the screens'; v109 makes
  // it the ONLY join: the screens no longer join at all (they
  // observe for their on-page displays), so the count is owned
  // end-to-end by the thing that actually plays — this host, for
  // the live session item it holds, in 'full' and 'mini' alike,
  // under the key the screens used (member: auth user id; guest:
  // the shared presenceIdentity id). presenceService keys the
  // count by that identity, so expand/dock cycles can neither
  // double-count nor drop the viewer: there is exactly one join,
  // and it lives exactly as long as the item does.
  //
  // The item's sessionLive is a dock-time snapshot: when the
  // session's known end (start + real duration — the app's
  // known-end rule) passes while docked, the join leaves on
  // time instead of haunting a finished session. While the
  // SessionWatch surface is up it patches sessionLive on the
  // live→replay flip, which re-runs this effect the same way.
  const presenceSessionId = item?.sessionId ?? null;
  const presenceSessionLive = item?.sessionLive ?? false;
  const presenceStartedAt = item?.sessionStartedAt ?? null;
  const presenceDurationSeconds = item?.sessionDurationSeconds ?? null;
  const presenceUserId = user?.id ?? null;
  const presenceDisplayName = profile?.display_name ?? '';
  React.useEffect(() => {
    if (!presenceSessionId || !presenceSessionLive || !isSupabaseConfigured) return;
    let endMs: number | null = null;
    if (presenceStartedAt && presenceDurationSeconds) {
      const startMs = Date.parse(presenceStartedAt);
      if (!Number.isNaN(startMs)) endMs = startMs + presenceDurationSeconds * 1000;
    }
    // The snapshot says live but the session's window is already
    // over (it ended while docked and nobody patched the item):
    // do not join a finished session's room at all.
    if (endMs != null && Date.now() >= endMs) return;
    const handle = joinPresence(
      presenceSessionId,
      {
        userId: presenceUserId ?? getGuestPresenceId(),
        displayName: presenceDisplayName,
        onlineAt: new Date().toISOString(),
      },
      // SW v109: the host OWNS this count now — it publishes every
      // sync, which is what the overlay's top-left eye chip
      // renders (SessionWatch used to patch it in from its own
      // screen-owned join; that join is gone, so without this the
      // chip would freeze at its last patched value while
      // docked). Guarded by the item still being this session's,
      // and written only on change.
      // SW v150 (audit P1): the publish target is the telemetry
      // store, not the item — the presence CHANNEL OWNERSHIP is
      // untouched (the host remains the sole joiner; this is
      // still the same callback on the same join), only the
      // count's landing place moved, so a sync no longer
      // replaces the item and re-renders the whole host.
      (snapshot) => {
        const st = usePlaybackStore.getState();
        if (!st.item || st.item.sessionId !== presenceSessionId) return;
        const tel = usePlaybackTelemetry.getState();
        if (
          tel.itemKey === st.item.key &&
          tel.sessionWatchingCount === snapshot.participantCount
        ) {
          return;
        }
        tel.patchTelemetry(st.item.key, {
          sessionWatchingCount: snapshot.participantCount,
        });
      },
    );
    const endTimer =
      endMs != null
        ? setTimeout(() => void leavePresence(handle), endMs - Date.now())
        : null;
    return () => {
      if (endTimer) clearTimeout(endTimer);
      void leavePresence(handle);
    };
  }, [
    presenceSessionId,
    presenceSessionLive,
    presenceStartedAt,
    presenceDurationSeconds,
    presenceUserId,
    presenceDisplayName,
  ]);

  // ROSTER CONTINUITY (SW v109): the participants roster is the
  // other half of the count story. A signed-in viewer auto-joins
  // the roster on the session page; the page's unmount cleanup
  // used to leave it unconditionally, so docking dropped the
  // viewer from the "alive joined" count (state='joined' with a
  // fresh last_seen_at) while the mini kept playing, and nothing
  // refreshed the row again. The page now leaves on unmount ONLY
  // when the player no longer holds the session; while the host
  // holds the item and the sessionRoster marker says this client
  // joined, the host keeps the 60 s heartbeat alive and performs
  // the leave itself when the item closes or is replaced.
  // While the SessionWatch surface is up (activeSessionId ===
  // this session) the page's own heartbeat runs and the host
  // stands down — the two never beat at once for long, and a
  // doubled beat would be a harmless upsert anyway. The roster
  // TOTAL ("N joined") counts rows in any state, so the eventual
  // leave never shrinks history; only the alive window cares.
  const rosterUserId = user?.id ?? null;
  React.useEffect(() => {
    if (!presenceSessionId || !presenceSessionLive || !rosterUserId) return;
    if (activeSessionId === presenceSessionId) return;
    if (!isSessionRosterJoined(presenceSessionId)) return;
    let endMs: number | null = null;
    if (presenceStartedAt && presenceDurationSeconds) {
      const startMs = Date.parse(presenceStartedAt);
      if (!Number.isNaN(startMs)) endMs = startMs + presenceDurationSeconds * 1000;
    }
    if (endMs != null && Date.now() >= endMs) return;
    const beat = () => {
      void joinSession(presenceSessionId, rosterUserId).catch(() => undefined);
    };
    beat();
    const iv = setInterval(beat, 60_000);
    // Stop beating at the session's known end (same rule as the
    // presence join above): past the end the row is history, and
    // the alive window expires it on its own.
    const endTimer =
      endMs != null
        ? setTimeout(() => clearInterval(iv), endMs - Date.now())
        : null;
    return () => {
      clearInterval(iv);
      if (endTimer) clearTimeout(endTimer);
      // Leave ONLY when the player no longer holds this session
      // (closed or replaced). If the item is still held, the
      // cleanup fired because the surface took over
      // (activeSessionId changed) or the item flipped to replay —
      // either way the membership itself has not ended.
      if (usePlaybackStore.getState().item?.sessionId === presenceSessionId) return;
      markSessionRosterLeft(presenceSessionId);
      void leaveSession(presenceSessionId, rosterUserId).catch(() => undefined);
    };
  }, [
    presenceSessionId,
    presenceSessionLive,
    presenceStartedAt,
    presenceDurationSeconds,
    rosterUserId,
    activeSessionId,
  ]);

  // Dock position writer (fix round 6, R5-7): while the dock
  // plays, note the position every 5 s so a full page load can
  // restore the dock where the listener actually was.
  React.useEffect(() => {
    if (mode !== 'mini' || item?.kind !== 'youtube' || !playing) return;
    const t = setInterval(() => {
      const seconds = activePlayerTime();
      if (seconds != null && seconds > 1) persistDockPosition(seconds);
    }, 5000);
    return () => clearInterval(t);
  }, [mode, item?.kind, item?.key, playing, activePlayerTime]);

  // HISTORY POSITION WRITER (SW v109, catalogue #53): while a
  // plain (non-session) YouTube recording plays — full screen or
  // docked — write the REAL reported position every 5 s to the
  // history stores, so History/Library cards can show the
  // progress bar + "Left at m:ss" they already render from a
  // stored position. Until now nothing ever wrote a position:
  // the account row kept the 0 that recordWatchHistory seeds and
  // the device-local entry had no position field at all, so the
  // (working) resume had nothing to SHOW. SW v116 (Item 1): the
  // writers now ensure-create through the shared history writer
  // (they were update-only through v115, which is why a
  // first-time watch whose gate write failed never appeared
  // anywhere); neither touches watched_at. Session items are excluded:
  // a session's position is an offset into the broadcast window,
  // not a place in the viewer's history of the recording. The
  // duration rides along once per item (the local entry is
  // recorded with durationSeconds: null; the shared metadata
  // cache makes the lookup free after the first).
  const historyPositionUserId = user?.id ?? null;
  React.useEffect(() => {
    if (!item || item.kind !== 'youtube' || !item.youtubeVideoId) return;
    if (item.sessionId != null || !playing) return;
    // SUPPRESSED = the Watch rescue player owns this item (SW
    // v111, #53 remainder): this host instance is parked + paused,
    // so its reported time is FROZEN at wherever it stopped —
    // writing it would stamp a stale place, and the rescue's real
    // place is invisible from here. The rescue's position reaches
    // history through the hand-back flush below instead (it
    // publishes rescuePosition when it unmounts/blurs).
    if (suppressed) return;
    const ytId = item.youtubeVideoId;
    const progress: { duration: number | null } = { duration: null };
    void fetchVideosMetadata([ytId])
      .then((metas) => {
        progress.duration = metas[0]?.durationSeconds ?? null;
      })
      .catch(() => undefined);
    // Last REAL position this effect ticked for THIS item. The
    // cleanup flushes it: without that, a watch that ends (pause,
    // close, item change) inside the 5 s between ticks — the
    // common "watched part of a video, then left" case — never
    // landed a position at all, and the History card showed no
    // bar and no "Left at" despite the writer existing.
    let lastWhole = 0;
    const writePosition = (whole: number) => {
      // SW v116 (Item 1): the writer ENSURE-creates via the
      // shared history writer — it was update-only, so a
      // first-time watch (no gate-created record) ticked
      // no-ops forever. At ≥5 s the record now exists from the
      // writer's own ticks; below, the write stays update-only.
      void writeHistoryProgressForItem(item, whole, historyPositionUserId, progress.duration);
      // SW v114 (Exp B(c)): publish the position for the
      // Continue Watching rail's docked merge. SW v150 (audit
      // P1): the publish lands on the TELEMETRY store, not the
      // item — replacing the item every 5 s re-rendered the
      // whole host and restarted these very writer effects
      // (they depend on the item) for the whole playback.
      const tel = usePlaybackTelemetry.getState();
      if (tel.itemKey === item.key && tel.lastPositionSeconds !== whole) {
        tel.patchTelemetry(item.key, { lastPositionSeconds: whole });
      }
    };
    const t = setInterval(() => {
      const seconds = activePlayerTime();
      if (seconds == null || seconds <= 1) return;
      lastWhole = Math.floor(seconds);
      writePosition(lastWhole);
    }, 5000);
    return () => {
      clearInterval(t);
      if (lastWhole > 1) writePosition(lastWhole);
    };
  }, [item, playing, historyPositionUserId, activePlayerTime, suppressed]);

  // HOSTED POSITION WRITER (SW v113, #53c + #31 hosted half):
  // hosted items report their position through hostedTimeRef,
  // which activePlayerTime deliberately does not read — so until
  // now NO hosted watch ever landed a position anywhere: no
  // progress bar, no "Left at", and (with the record gate above)
  // no history entry at all for guests. This writer mirrors the
  // YouTube history writer for hosted items — device-local entry
  // (keyed `hosted:<rowId>`, matching the record gate) plus the
  // account row when signed in (ensure-create since SW v116) — and, for a
  // COMPLETED hosted session, the session resume store as well
  // (the dock-phase twin of SessionWatch's surface writer).
  // Live hosted sessions are excluded: a live offset is the
  // schedule's, not a place in the viewer's history. The duration
  // comes from the catalogue row itself (hosted rows carry their
  // real duration_seconds), fetched once per item.
  const hostedPositionUserId = user?.id ?? null;
  React.useEffect(() => {
    if (!item || item.kind !== 'hosted' || !item.videoRowId) return;
    if (item.sessionId != null && item.sessionLive) return;
    const rowId = item.videoRowId;
    const sessionId = item.sessionId ?? null;
    const progress: { duration: number | null } = {
      duration: item.sessionDurationSeconds ?? null,
    };
    if (progress.duration == null) {
      void fetchVideoByRowId(rowId)
        .then((row) => {
          progress.duration = row?.duration_seconds ?? null;
        })
        .catch(() => undefined);
    }
    let lastWhole = 0;
    const writePosition = (whole: number) => {
      // SW v116 (Item 1): ensure-create via the shared history
      // writer (was update-only — see the plain writer's note).
      // For a completed hosted SESSION the helper also lands
      // the history mirror; the session resume write stays here.
      void writeHistoryProgressForItem(item, whole, hostedPositionUserId, progress.duration);
      if (sessionId) {
        void writeSessionProgress(sessionId, whole).catch(() => undefined);
      }
      // SW v114 (Exp B(c)): publish the position for the
      // Continue Watching rail's docked merge — SW v150 (audit
      // P1): on the telemetry store, not the item (see the
      // plain writer's note). Guarded to this item's key and
      // to actual changes.
      const tel = usePlaybackTelemetry.getState();
      if (tel.itemKey === item.key && tel.lastPositionSeconds !== whole) {
        tel.patchTelemetry(item.key, { lastPositionSeconds: whole });
      }
    };
    const mountRefSeconds = hostedTimeRef.current;
    let refMoved = false;
    const t = setInterval(() => {
      // SW v114 (#53c): the old tick gated on the store's playing
      // flag alone — a flag that lags or never lands for a hosted
      // item starved every write below it. The position itself is
      // the ground truth now: a newly reported whole second (the
      // player advanced, or the viewer seeked) is written; a
      // position identical to the last written one is not (a
      // paused player reports a constant position, and the
      // cleanup flush + the host's flush triggers cover exits).
      // Until THIS item's player has reported (the mirror moved
      // since mount, or playback is flagged on), the mirror may
      // still hold the previous item's final time — never write
      // that into this item's stores.
      const seconds = hostedTimeRef.current;
      if (seconds == null || seconds <= 1) return;
      if (seconds !== mountRefSeconds) refMoved = true;
      if (!refMoved && !usePlaybackStore.getState().playing) return;
      const whole = Math.floor(seconds);
      if (whole === lastWhole) return;
      lastWhole = whole;
      writePosition(lastWhole);
    }, 5000);
    return () => {
      clearInterval(t);
      if (lastWhole > 1) writePosition(lastWhole);
    };
  }, [item, hostedPositionUserId]);

  // SESSION PROGRESS WRITER (SW v111, catalogue #31 → SW v112):
  // v111 split the writing: SessionWatch wrote while its surface
  // was up (from the bridge-fed playerTimeRef), this host wrote
  // only while the surface was NOT the active one, and neither
  // flushed on the way out. The TV Test re-check's exact flow —
  // play ~45 s on the surface, leave, CLOSE the mini, reopen —
  // still restarted at 0:00: whichever link in that chain dropped
  // the position (the bridge feed into the surface writer, or a
  // close inside the host writer's first 5 s tick with no flush),
  // no record survived. This writer is now the SINGLE writer for
  // a completed (non-live) YouTube session item, surface AND
  // dock: it ticks from the host's OWN reported time
  // (activePlayerTime reads sessionTimeRef, which this host's
  // onTimeUpdate sets directly — no bridge dependency), and its
  // cleanup flushes the last ticked position, the same pattern
  // the history position writer above uses. SessionWatch's own
  // writer remains as a harmless second source writing the same
  // store. Live items are excluded (a live session is joined at
  // its offset, never resumed); hosted items report no time
  // through activePlayerTime, so their time remains
  // surface-written only.
  const sessionProgressId =
    item?.sessionId != null && !item.sessionLive ? item.sessionId : null;
  React.useEffect(() => {
    if (!sessionProgressId || !item || item.kind !== 'youtube') return;
    // SW v113 (#31): the writer no longer GATES on the store's
    // playing flag in its deps. Every playing toggle (and every
    // item-object republish) used to tear the effect down and
    // zero lastWhole, so a close landing in a restarted instance
    // that had not ticked yet flushed nothing — one of the links
    // the v112 re-check's close/reopen flow fell through. The
    // interval now lives for the item's whole life and reads the
    // flag inside the tick; the cleanup flush below and the
    // close-wrapper flush in this host cover the exits.
    let lastWhole = 0;
    const writeAll = (whole: number) => {
      void writeSessionProgress(sessionProgressId, whole).catch(() => undefined);
      // SW v113 (#53b): a COMPLETED session's position is a place
      // in the recording, so it also lands in the history stores
      // and the session's History/Library entries show the same
      // progress bar + "Left at" a plain recording's do. Live
      // sessions never reach this writer (sessionProgressId is
      // null for them): a live offset is not a history position.
      // SW v116 (Item 1): via the shared writer, so the mirror
      // ENSURE-creates — the v115 re-check's completed-Diwan
      // watch (2m15s) updated nothing because its only history
      // entry was a pre-existing one the gate had made earlier;
      // a session watched without that luck created nothing.
      void writeHistoryProgressForItem(
        item,
        whole,
        historyPositionUserId,
        item.sessionDurationSeconds ?? null,
      );
      // SW v114 (Exp B(c)): publish the position for the
      // Continue Watching rail's docked merge — SW v150 (audit
      // P1): on the telemetry store, not the item (see the
      // plain writer's note).
      const tel = usePlaybackTelemetry.getState();
      if (tel.itemKey === item.key && tel.lastPositionSeconds !== whole) {
        tel.patchTelemetry(item.key, { lastPositionSeconds: whole });
      }
    };
    const t = setInterval(() => {
      // SW v114 (#31/#53b): the tick no longer gates on the
      // store's playing flag — the same flag dependence that
      // starved the hosted writer. A newly reported whole second
      // is written; an unchanged one is not (sessionTimeRef is
      // seeded per item by the dock seed effect, so the mirror
      // never carries a previous item's time into this writer).
      // The pause-edge / pagehide flushes and the cleanup flush
      // below cover the exits between ticks.
      const seconds = activePlayerTime();
      if (seconds == null || seconds <= 1) return;
      const whole = Math.floor(seconds);
      if (whole === lastWhole) return;
      lastWhole = whole;
      writeAll(lastWhole);
    }, 5000);
    return () => {
      clearInterval(t);
      if (lastWhole > 1) writeAll(lastWhole);
    };
  }, [item, sessionProgressId, activePlayerTime, historyPositionUserId]);

  // SESSION TRANSITION FLUSH (SW v113, #31 catch-all): when the
  // held item STOPS being a given completed session — replaced by
  // another video, or closed through any path that bypassed the
  // writers above — flush that session's last mirrored position
  // once, straight from the time refs. Declared before the
  // registration effect below on purpose: on the commit where a
  // new session item registers (and resets sessionTimeRef), this
  // effect still reads the PREVIOUS session's last position.
  // SW v116 (Item 1): the ref holds the FULL previous item so
  // the transition flush can ensure-create through the shared
  // history writer (a title-less snapshot would poison the
  // entry it created).
  const prevSessionItemRef = useRef<PlaybackItem | null>(null);
  React.useEffect(() => {
    const prev = prevSessionItemRef.current;
    const cur =
      item?.sessionId != null && !item.sessionLive ? item : null;
    if (prev?.sessionId != null && (!cur || cur.sessionId !== prev.sessionId)) {
      const seconds =
        prev.kind === 'hosted' ? hostedTimeRef.current : sessionTimeRef.current;
      if (seconds != null && seconds > 1) {
        const whole = Math.floor(seconds);
        void writeSessionProgress(prev.sessionId, whole).catch(() => undefined);
        // SW v114 (#53b): the same position also lands in the
        // history mirrors — a transition that bypassed the
        // writers must not leave the History card without its
        // bar. SW v116: through the shared writer, so the flush
        // ensure-creates like every other path.
        void writeHistoryProgressForItem(
          prev,
          whole,
          historyUserId,
          prev.sessionDurationSeconds ?? null,
        );
      }
    }
    prevSessionItemRef.current = cur;
  }, [item, historyUserId]);

  // Live-edge discipline for a DOCKED session (session docking,
  // 29 Nov 2026): a session that was NOW PLAYING when it docked
  // keeps its edge in the mini player. The dock's embed has its
  // own seek bar (unlike the session screen's chromeless one), so
  // the position is policed exactly as on the session screen:
  // every second it is compared with the derived live edge, and
  // anything past edge + tolerance is seeked straight back. The
  // embed reports its position on web; native reports none (the
  // handle returns null), so there the guarantee is the synced
  // start offset — the dock player itself starts at the edge and
  // plays at 1×, so it cannot drift past it on its own.
  const sessionLiveKey =
    item?.sessionId && item.sessionLive && item.sessionStartedAt ? item.key : null;
  React.useEffect(() => {
    if (mode !== 'mini' || !item || item.kind !== 'youtube' || !sessionLiveKey) return;
    const startedAt = item.sessionStartedAt;
    if (!startedAt) return;
    const t = setInterval(() => {
      const reported = activePlayerTime();
      if (reported == null) return;
      const edge = deriveOffsetSeconds({
        scheduledStartAt: startedAt,
        durationSeconds: null,
        nowMs: serverClock.nowMs(),
      });
      if (reported > edge + 1.5) seekActivePlayer(edge);
    }, 1000);
    return () => clearInterval(t);
  }, [mode, item, sessionLiveKey, activePlayerTime, seekActivePlayer]);

  // Re-dock position correction (session docking): when a session
  // item flips INTO mini — freshly docked, or re-docked after an
  // expand trip to the Session page — an already-mounted player
  // may be sitting at an older position (it sat parked and paused
  // while the session screen's own player advanced the samagam).
  // Seek it to the hand-off position: the derived live offset for
  // a live session, the viewer's handed-off place for a completed
  // one. Fresh mounts reach the same values through onReady /
  // startSeconds; a not-yet-ready player drops the command and
  // its ready path applies them instead.
  const prevModeRef = useRef(mode);
  React.useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = mode;
    if (mode !== 'mini' || prev === 'mini' || !item?.sessionId || !item.sessionStartedAt) return;
    const target = item.sessionLive
      ? deriveOffsetSeconds({
          scheduledStartAt: item.sessionStartedAt,
          durationSeconds: null,
          nowMs: serverClock.nowMs(),
        })
      : rescuePosition?.key === item.key
        ? rescuePosition.seconds
        : null;
    if (target == null) return;
    seekActivePlayer(target);
  }, [mode, item, rescuePosition, seekActivePlayer]);

  // PLAIN START-SECONDS ENFORCEMENT (SW v115): the plain player's
  // onReady seek covers a fresh mount, but a mount that never
  // re-fires onReady — the player element already mounted for the
  // same key when a buried Watch route pops back with merged
  // params — applied NOTHING, and the deliberate resume the
  // opener passed (History / rail "Left at") was silently lost.
  // This effect applies a plain item's startSeconds exactly once
  // per (key, startSeconds) open, through the player's queueing
  // seek (the web player queues commands until its API registers
  // and flushes them before the host's onReady runs, so mount
  // order cannot lose it). Two guards keep it honest: a mini →
  // full EXPAND never enforces (the dock IS the position — the
  // v114 rule), and while the Watch rescue owns the item the
  // rescue's own ready path owns the seek.
  const startSecondsEnforcedRef = useRef<{ key: string; seconds: number } | null>(null);
  const prevModeForStartRef = useRef(mode);
  React.useEffect(() => {
    const prevMode = prevModeForStartRef.current;
    prevModeForStartRef.current = mode;
    if (!item || item.kind !== 'youtube' || item.sessionId != null) return;
    const target = item.startSeconds ?? 0;
    if (target <= 1 || mode !== 'full' || suppressed) return;
    const marker = startSecondsEnforcedRef.current;
    if (marker && marker.key === item.key && marker.seconds === target) return;
    // Record the decision BEFORE the expand guard: an expand
    // marks this (key, startSeconds) as deliberately NOT enforced
    // (the dock's live position wins), so a later item patch —
    // which re-runs this effect with prevMode already 'full' —
    // cannot enforce it after the fact.
    startSecondsEnforcedRef.current = { key: item.key, seconds: target };
    if (prevMode === 'mini') return;
    seekActivePlayer(target);
  }, [mode, item, suppressed, seekActivePlayer]);

  // Suppression pause + warm hand-back (seamless-player fix): when
  // the Watch screen's rescue player takes this item over, this
  // instance parks — and must not keep sounding underneath the
  // rescue — so it pauses (the store's `playing` flag belongs to
  // the rescue's own reports while suppressed; it is NOT touched
  // here). When the rescue hands back (blur/unmount clears the
  // suppression), the position it left in rescuePosition is seeked
  // on THIS warm instance and playback resumes if the rescue was
  // playing — the old flow unmounted this player at suppression
  // and cold-mounted a fresh one at hand-back, which reloaded the
  // embed on every rescue round-trip (the "mini discontinuity").
  React.useEffect(() => {
    if (suppressed) commandPause();
  }, [suppressed, commandPause]);
  const prevSuppressedRef = useRef(false);
  React.useEffect(() => {
    const was = prevSuppressedRef.current;
    prevSuppressedRef.current = suppressed;
    if (!was || suppressed || !item) return;
    const st = usePlaybackStore.getState();
    const rp = st.rescuePosition;
    if (!rp || rp.key !== item.key) return;
    // SW v121: a hand-back that contradicts the item's deliberate
    // resume point is not a place in this viewing. The rescue's
    // clock starts at ~0 and its onReady seek can fail to land in
    // a slow environment, so a rescue that never reached the
    // resume point publishes ~0:01 on its way out — trusting it
    // rewound the warm host instance to ~0 (the viewer then
    // "continued" from there) and the flush below stamped that
    // into history over the real place (TV Test v120 re-check:
    // resumed 3:31, persisted 0:06). A bogus hand-back converges
    // the host to the resume point instead, and its history
    // flush is skipped (the shared writer's resume floor would
    // drop it anyway — this keeps the PLAYBACK honest too).
    const resumeTarget = (item.startSeconds ?? 0) > 1 ? (item.startSeconds as number) : null;
    const rpBogus = resumeTarget != null && rp.seconds < resumeTarget - 2;
    if (item.sessionId && item.sessionLive && item.sessionStartedAt) {
      // A live session's place is a function of the schedule, not
      // of where the rescue happened to stop.
      seekActivePlayer(
        deriveOffsetSeconds({
          scheduledStartAt: item.sessionStartedAt,
          durationSeconds: null,
          nowMs: serverClock.nowMs(),
        }),
      );
    } else if (rpBogus) {
      seekActivePlayer(resumeTarget as number);
    } else if (rp.seconds > 1) {
      seekActivePlayer(rp.seconds);
    }
    // HISTORY HAND-BACK FLUSH (SW v111, #53 remainder): while the
    // rescue owned this item, the history position writer above
    // could not see a moving position at all (the host instance
    // sat parked + paused) — a whole watch could play in the
    // rescue and leave NO position in history. The rescue's
    // published hand-back position IS its real reported place,
    // so land it in both history stores now (the local entry's
    // duration backfills from the shared metadata cache/API —
    // the bar needs it; "Left at" does not wait for it). Plain
    // (non-session) recordings only, exactly like the writer.
    if (
      item.kind === 'youtube' &&
      item.youtubeVideoId &&
      !item.sessionId &&
      rp.seconds > 1 &&
      !rpBogus
    ) {
      const ytId = item.youtubeVideoId;
      const whole = Math.floor(rp.seconds);
      // SW v116 (Item 1): ensure-create through the shared
      // writer — a watch that played ENTIRELY in the rescue
      // (the host writer stood down the whole time) previously
      // landed only an update against a record that might not
      // exist; the hand-back is now a create path too. The
      // duration backfill re-writes through the same helper
      // when the funnel answers.
      void writeHistoryProgressForItem(item, whole, historyPositionUserId, null);
      void fetchVideosMetadata([ytId])
        .then((metas) => {
          const d = metas[0]?.durationSeconds ?? null;
          if (d != null) {
            void writeHistoryProgressForItem(item, whole, historyPositionUserId, d);
          }
        })
        .catch(() => undefined);
    }
    st.setRescuePosition(null);
    if (st.playing) playActivePlayer();
  }, [suppressed, item, seekActivePlayer, playActivePlayer, historyPositionUserId]);

  // Session bridge registration (seamless-player fix): while a
  // session item's embed is mounted here, SessionWatch drives it
  // through playerBridge (seek/play/pause/fullscreen + ready,
  // time and playing reports). Registration follows the item AND
  // its presentation epoch: an epoch remount unregisters first,
  // so the bridge's last-known ready/playing never describe a
  // dead instance.
  const sessionItemKey =
    item?.sessionId != null && item?.kind === 'youtube' ? item.key : null;
  const sessionEpoch = item?.playerEpoch ?? 0;
  React.useEffect(() => {
    if (!sessionItemKey) return;
    const key = sessionItemKey;
    sessionTimeRef.current = null;
    registerSessionPlayer(key, {
      play: () => sessionEmbedRef.current?.play(),
      pause: () => sessionEmbedRef.current?.pause(),
      seekTo: (seconds) => sessionEmbedRef.current?.seekTo(seconds),
      goFullscreen: () => sessionEmbedRef.current?.goFullscreen?.(),
      getCurrentTime: () => sessionTimeRef.current,
      // Live-overlay transport (redesign v2): the overlay's
      // volume cluster and settings sheet drive the instance
      // through the same bridge SessionWatch uses.
      setVolume: (volume) => sessionEmbedRef.current?.setVolume(volume),
      mute: () => sessionEmbedRef.current?.mute(),
      unMute: () => sessionEmbedRef.current?.unMute(),
      setPlaybackQuality: (quality) =>
        sessionEmbedRef.current?.setPlaybackQuality(quality),
    });
    return () => unregisterSessionPlayer(key);
  }, [sessionItemKey, sessionEpoch]);

  // Hosted bridge registration (player-system fix): while a
  // hosted item's player is mounted here, SessionWatch drives it
  // through the bridge's hosted side (seek/play/pause/rate +
  // ready, time and playing reports) — the same wire the session
  // embed uses, so the screen's drift correction and sync logic
  // address exactly one instance. Registration follows the item
  // AND its presentation epoch, like the embed side: an epoch
  // remount (the live→replay flip) unregisters first.
  const hostedItemKey = item?.kind === 'hosted' ? item.key : null;
  React.useEffect(() => {
    if (!hostedItemKey) return;
    const key = hostedItemKey;
    hostedTimeRef.current = null;
    registerHostedPlayer(key, {
      play: () => hostedRef.current?.play(),
      pause: () => hostedRef.current?.pause(),
      seekTo: (seconds) => hostedRef.current?.seekTo(seconds),
      setRate: (rate) => hostedRef.current?.setRate(rate),
      getCurrentTime: () => hostedTimeRef.current,
    });
    return () => unregisterHostedPlayer(key);
  }, [hostedItemKey, sessionEpoch]);
  useEffect(() => {
    if (usePlaybackStore.getState().dockVisible !== miniCardVisible) {
      setDockVisible(miniCardVisible);
    }
  }, [miniCardVisible, setDockVisible]);

  // VISIBLE-FIRST MOUNT (blueprint round 2, A2): a brand-new item's
  // player is not mounted at all until it can appear in its slot (or
  // mini). An embed that first loads parked at left:-2000 tries to
  // autoplay off-screen, where browsers and YouTube's own visibility
  // rules can block it permanently; an embed that first loads inside
  // its visible slot, inside the user's tap chain, plays. Once an
  // item HAS been visible, its player stays mounted (parking then
  // only hides an already-loaded player, which is safe).
  const [shownKey, setShownKey] = useState<string | null>(null);
  // React's adjust-state-during-render pattern: remember that this
  // item has been visible at least once (see A2 above).
  if (playerVisible && item && shownKey !== item.key) {
    setShownKey(item.key);
  }
  // CONSTANT STAGE capture (see the note at the state above): the
  // same adjust-during-render pattern — whenever the current
  // YouTube item's slot is measured, that becomes the frozen
  // stage size. While docked/parked no slot measures, so the size
  // cannot move mid-transition. Before the first measurement
  // (e.g. a dock restored after a page load) the stage falls back
  // to the window's own 16:9 box, which is what the phone slots
  // measure; the first real slot measurement corrects it if a
  // surface ever differs.
  if (slotRect && item && item.kind === 'youtube' && slotRect.key === item.key) {
    if (!stageSize || stageSize.w !== slotRect.width || stageSize.h !== slotRect.height) {
      setStageSize({ w: slotRect.width, h: slotRect.height });
    }
  }
  const stageW = stageSize?.w ?? windowWidth;
  const stageH = stageSize?.h ?? (windowWidth * 9) / 16;
  // FULLSCREEN GEOMETRY (SW v106, browser-sweep defect 1): the
  // v105 fullscreen put the stage VIEWPORT into the browser's top
  // layer, but the stage inside kept its frozen in-page size —
  // the video sat at ~1060×595 in the top-left of a 1920×1080
  // screen with the rest black. Fullscreen is now a HANDLED
  // geometry state of the same machinery: while stageFs is true
  // the stage adopts the largest 16:9 box that fits the screen
  // (derived from the window dimensions, which the browser sets
  // to the screen size in fullscreen and reports through
  // useWindowDimensions' resize listener), centred in a
  // screen-filling black viewport. Exiting fullscreen restores
  // the exact frozen stage geometry — the values are derived
  // from state on every render, nothing is stored, and the
  // embed element/src never change: no reload, and the
  // transition-recovery net covers a self-pause exactly as it
  // does for dock/expand.
  // SW v130: the fit derivation lives in features/playback/
  // fullscreenFit (pure, harness-verified) — same arithmetic as
  // the v106 inline lines it replaces, now shared by the stage
  // style below and the size pushed into the native players'
  // wrapper pages (see the fullscreen-box effect further down).
  const fsFit = fullscreenFit(windowWidth, windowHeight);
  const fsFitW = fsFit.w;
  const fsFitH = fsFit.h;
  // SW v134 (deepest fullscreen fix — see nativeFsMount.ts):
  // WHICH mount of the active embed player this render is —
  // the standing stage mount, or the fullscreen mount that
  // replaces it once the window has actually rotated. The
  // player elements below key on this (stage keeps the exact
  // v133 key; the fs mount gets its own) and the fs mount
  // takes the explicit fsFit frame. On web this is 'stage'
  // in every render, so nothing web-side changes.
  const presentation = fsPresentation({
    isWeb: Platform.OS === 'web',
    nativeFs,
    windowWidth,
    windowHeight,
  });
  // FULL-FRAME MINI ON WIDE WEB (SW v106, browser-sweep defect
  // 4): the dock's centre-slice window is the price of the
  // constant stage on ANDROID (an iframe resize there rebuffers
  // and pauses — see the CONSTANT STAGE note). Desktop-class
  // engines resize an iframe's layout box without reloading it
  // (the embed's own fullscreen does the same thing), so on web
  // at TV/desktop widths (≥1024) the docked stage adopts the
  // mini box's own geometry and the window shows the WHOLE
  // frame instead of a centre slice with a giant cropped play
  // arrow. Native and phone-width web keep the frozen stage +
  // centre slice exactly as before. The element, its parent and
  // its src never change in either path — the no-reload dock
  // guarantee is untouched; only the stage's layout box moves,
  // once per dock/expand, on engines that ride it invisibly.
  // SW v107: the wide test ALSO accepts the frozen stage's own
  // captured size — a stage that measured ≥1024 wide was
  // captured on a wide surface by definition, so a momentarily
  // narrow useWindowDimensions snapshot (a tab restored small
  // then maximised, an engine that reports the window late)
  // can no longer flip a wide dock back to the centre slice,
  // which is what the v106 re-sweep photographed at 1919 wide.
  // Phone/native are untouched: their stages never reach 1024
  // wide in portrait use, and the platform gate stands.
  const wideFullFrameMini =
    Platform.OS === 'web' && (windowWidth >= 1024 || stageW >= 1024);
  const dockStageW = wideFullFrameMini ? MINI_BOX_WIDTH : stageW;
  const dockStageH = wideFullFrameMini ? MINI_BOX_VIDEO_HEIGHT : stageH;
  // NATIVE MINI FULL-FRAME (SW v128, player fix round defect
  // 3a): on native the dock window shows the centre slice of the
  // frozen stage (the stall-proof constant-stage design), which
  // reads as a zoomed picture. The player is told the dock state
  // through its imperative handle and scales the iframe INSIDE
  // its own WebView wrapper page — the WebView surface, its
  // layout box and this tree never change (the v83 stall came
  // from transforming an RN ancestor, a different layer). The
  // scale maps the frozen stage onto the mini window exactly:
  // MINI_BOX_WIDTH / stageW (the heights share the ratio, both
  // boxes are 16:9). Native only — phone-width web keeps the
  // centre slice by the research ruling (both web alternatives
  // are device-disproven there), and wide web already resizes
  // the stage itself. One call site, one handle method: if the
  // user's phone shows any stall from the in-page scale, this
  // effect is the single step to revert. (Placed after the
  // stage derivations it reads; unconditional, like the
  // coverage effect below.)
  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (item?.kind !== 'youtube') return;
    const docked = mode === 'mini';
    const scale = docked && stageW > 0 ? MINI_BOX_WIDTH / stageW : 1;
    ytRef.current?.setDocked(docked, scale);
  }, [mode, item?.kind, item?.key, stageW]);
  // FULLSCREEN BOX INTO THE NATIVE PLAYERS (SW v130 — the
  // user's APK v13 phone proof): the v128 orientation lock DID
  // rotate the activity and this host's stage DID track it —
  // the stage, viewport and Exit chip all rendered at the
  // landscape fit — but the PICTURE stayed at its portrait-era
  // size in the stage's top-left (his screenshot; controls
  // rated 3/10). The stale layer is inside the WebView: on the
  // phone's engine the wrapper page keeps the layout size it
  // first laid out at (the frozen stage size at mount) when its
  // RN box resizes — the same device behaviour the constant-
  // stage design and the v128 dock scale have always worked
  // around — so the iframe, sized 100%×100% of that page, never
  // follows the stage on its own. The fix carries the SAME
  // render-derived fit across the WebView boundary: while the
  // app-level fullscreen is active, the active player is told
  // the current fsFit box through its handle and sizes its page
  // (iframe + html + body) to it explicitly; any rotation while
  // engaged re-fires this effect with the new fit, and leaving
  // fullscreen (toggle, dock, item change, close — every path
  // flips the nativeFs derivation) clears the box, returning
  // the page to its CSS size inside the frozen stage exactly as
  // before. Native only: on web the embed is a DOM element in
  // this same tree and follows the stage layout directly.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const box =
      nativeFs && item?.kind === 'youtube' ? { w: fsFitW, h: fsFitH } : null;
    if (box != null && item?.sessionId) {
      sessionEmbedRef.current?.setFullscreenBox?.(box);
    } else if (box != null) {
      ytRef.current?.setFullscreenBox?.(box);
    } else {
      sessionEmbedRef.current?.setFullscreenBox?.(null);
      ytRef.current?.setFullscreenBox?.(null);
    }
  }, [nativeFs, fsFitW, fsFitH, item?.kind, item?.key, item?.sessionId]);
  // SW v134: record a presentation flip for the SAME item so
  // the incoming mount's ready handler can resume it from
  // the position mirrors (the flip mounts are fresh WebViews
  // — without the hand-off they would start at the item's
  // beginning). Runs after commit, when the refs describe
  // the render just painted; the ready handlers consume and
  // clear the record. An item change records nothing.
  useEffect(() => {
    const key = item?.key ?? null;
    if (
      key != null &&
      prevItemKeyRef.current === key &&
      prevPresentationRef.current !== presentation
    ) {
      flipMountRef.current = { key, to: presentation };
    }
    prevPresentationRef.current = presentation;
    prevItemKeyRef.current = key;
  }, [presentation, item?.key]);
  // A rescue player on the Watch screen has taken this item over.
  // Suppression no longer unmounts (seamless-player fix): the
  // instance stays mounted — parked and paused by the suppression
  // effect — so the rescue's hand-back is a seek on a warm player
  // instead of a fresh mount that reloads the embed.
  const mountPlayer = item != null && (playerVisible || shownKey === item.key);

  // Report coverage: the Watch screen's rescue timer reads this —
  // if the host is visibly rendering the item in the slot, the
  // hand-off worked and no rescue is needed.
  useEffect(() => {
    if (item && fullVisible && mountPlayer) setCoveredKey(item.key);
  }, [item, fullVisible, mountPlayer, setCoveredKey]);

  // HISTORY (fix round 4, Chat 2 N3): the play-time accumulator
  // lives HERE, not on the Watch screen — it keeps counting while
  // the mini player plays after the Watch screen is gone, which is
  // exactly the time the old screen-owned gate never saw. 5 s of
  // real playing (buffering pauses the count, never resets it)
  // writes the local history once, and the account history once
  // when signed in and the video has a catalogue row.
  //
  // SW v114 (#53c): the gate is now driven by ONE always-on
  // observer interval reading the store and the players' own time
  // mirrors, with the timing decision in the pure accumulator
  // (features/playback/historyGate.ts). The old shape — an effect
  // keyed on [item, playing, user] owning an interval — tore the
  // interval down on every item republish / playing flicker /
  // auth identity change, and for HOSTED items the chain never
  // completed in the live flow at all: the v113 re-check's guest
  // watched a hosted samagam ~55 s (surface + mini, with a seek)
  // and it landed in NO history surface, even though every module
  // the write passes through tested fine in isolation. An item
  // now counts as active when its reported position ADVANCED
  // since the last tick (ground truth: a player whose position
  // moves is playing, whatever any flag claims) or the store's
  // playing flag is set. RE-WATCH RESTAMP (user, 29 Nov 2026) is
  // preserved by the accumulator itself: a different item key (or
  // a close) starts a fresh viewing, so a re-watch earns a fresh
  // record and a fresh watched_at in both stores.
  const historyGateRef = useRef<HistoryGateState | null>(null);
  const historyObservedRef = useRef<{ key: string; seconds: number } | null>(null);
  // The current item's reported position, from the mirror its own
  // player feeds — the same sources the writers below read.
  const observedItemSeconds = useCallback((it: PlaybackItem): number | null => {
    if (it.kind === 'hosted') return hostedTimeRef.current;
    if (it.sessionId != null) return sessionTimeRef.current;
    return ytRef.current?.getCurrentTime() ?? null;
  }, []);
  useEffect(() => {
    if (historyGateRef.current === null) {
      historyGateRef.current = createHistoryGateState();
    }
    const gate = historyGateRef.current;
    const iv = setInterval(() => {
      const st = usePlaybackStore.getState();
      const it = st.item;
      let advanced = false;
      if (it) {
        const seconds = observedItemSeconds(it);
        const prev = historyObservedRef.current;
        if (seconds != null && prev && prev.key === it.key && seconds > prev.seconds + 0.25) {
          advanced = true;
        }
        if (seconds != null) historyObservedRef.current = { key: it.key, seconds };
        else if (prev && prev.key !== it.key) historyObservedRef.current = null;
      } else {
        historyObservedRef.current = null;
      }
      const { record } = historyGateTick(
        gate,
        { key: it?.key ?? null, active: it != null && (st.playing || advanced) },
        Date.now(),
      );
      if (!record || !it) return;
      // The write itself lives in historyWrite (SW v116): the
      // gate, the event-driven feed below and the writers all
      // create through the same entry points.
      void recordHistoryForItem(it, historyUserId);
    }, 500);
    return () => clearInterval(iv);
  }, [observedItemSeconds, historyUserId]);

  // EVENT-DRIVEN GATE FEED (SW v116, Item 1): the players' own
  // time reports drive the SAME gate accumulator the interval
  // above polls. The interval is a timer, and timers are exactly
  // what a backgrounded/occluded web tab throttles — the v115
  // re-check environment (an automation-driven tab) starved
  // every interval-fed create path while event-driven writes
  // (flushes, hand-backs) landed fine. Player time reports are
  // message events, not timers: each report whose position
  // advanced marks the item active for the wall-clock delta
  // since the last tick, whichever driver delivered it. Both
  // drivers share the gate state and the observed-position ref,
  // so they can never double-count a viewing.
  const noteHistoryTime = useCallback(
    (it: PlaybackItem, seconds: number) => {
      if (historyGateRef.current === null) {
        historyGateRef.current = createHistoryGateState();
      }
      const gate = historyGateRef.current;
      const prev = historyObservedRef.current;
      const advanced =
        prev != null && prev.key === it.key && seconds > prev.seconds + 0.25;
      historyObservedRef.current = { key: it.key, seconds };
      const { record } = historyGateTick(
        gate,
        {
          key: it.key,
          active: advanced || usePlaybackStore.getState().playing,
        },
        Date.now(),
      );
      if (record) void recordHistoryForItem(it, historyUserId);
    },
    [historyUserId],
  );

  // RECORD-ON-OPEN (SW v117, Item 1): the history record is
  // written when a watch OPENS, the way YouTube itself records a
  // view — not only after 5 s of gate-observed activity. Three
  // rounds (v114–v116) of re-checks in the TV Test browser showed
  // first-time watches creating NO record on any surface while
  // position updates to older records landed: every create path
  // (the 500 ms gate observer, the event-driven feed, the writer
  // ensures, the exit flushes) ultimately depends on the players'
  // time mirrors advancing, on the store's playing flag, or on a
  // timer surviving — links that silently failed in that
  // environment for whole watches, whatever the module harnesses
  // proved. An open is a deliberate act that always reaches this
  // host (the dock, the mini and every position update in those
  // same re-checks prove the item arrived here), so the record
  // is created here, once per continuous viewing: a new item key
  // arriving in 'full' presentation records (or restamps, on a
  // re-watch — the user's restamp rule) immediately; the gate,
  // the writers and the flushes then only attach positions to a
  // record that already exists. The boot-restored dock never
  // passes through here as a fresh 'full' arrival (it restores
  // in 'mini' with its key unchanged), so a restored dock does
  // not restamp a watch nobody re-opened. Shorts never set the
  // store item, so they are never recorded by this path.
  const openRecordedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!item) {
      openRecordedKeyRef.current = null;
      return;
    }
    if (mode !== 'full') return;
    if (openRecordedKeyRef.current === item.key) return;
    // SW v119 (Item 1b): do NOT stamp a provisional bare-id
    // snapshot. The v116 Watch resolution can open an item whose
    // title/thumbnail have not converged yet (title ''), and the
    // v117 record stamped exactly that — blanking a stored
    // entry's display fields on a re-watch and creating
    // title-less entries on a first watch, which the timer-fed
    // repair paths then never fixed in starved environments.
    // The record waits for the title: this effect re-runs when
    // updateItem lands the resolved metadata (the item object
    // changes), and the record fires then — still at open for
    // every practical purpose, still independent of playback,
    // timers and time mirrors. recordLocalWatch's preservation
    // is the second line of defence for every other caller.
    if (!item.title || item.title.trim().length === 0) return;
    openRecordedKeyRef.current = item.key;
    void recordHistoryForItem(item, historyUserId);
  }, [item, mode, historyUserId]);

  // POSITION FLUSH (SW v114, #31 + #53b): one helper that lands an
  // item's current position in EVERY store that tracks it — the
  // session resume store (completed sessions only; a live offset
  // is the schedule's, never a stored place) and the history
  // mirrors (device-local + account, update-only). The interval
  // writers below cover steady watching; this helper covers the
  // EXITS they can miss — the pause edge and the page/app going
  // away — where the v113 re-check's run 1 lost ~40 s: the viewer
  // watched to ~6:10–6:30, closed, and the reopen resumed at the
  // 5:35 an earlier run had left, because no write from the last
  // stretch ever landed.
  const flushPositionsForItem = useCallback(
    (it: PlaybackItem, seconds: number) => {
      if (!Number.isFinite(seconds) || seconds <= 1) return;
      const whole = Math.floor(seconds);
      if (it.sessionId && !it.sessionLive) {
        void writeSessionProgress(it.sessionId, whole).catch(() => undefined);
      }
      // A LIVE session's offset is not a history position.
      if (it.sessionId && it.sessionLive) return;
      // SW v116 (Item 1): the history half delegates to the
      // shared writer (features/playback/historyWrite) — the
      // same ensure-create the position writers and the gate
      // use. The v115 inline version already ensured at ≥5 s;
      // what it could not do is fire at all when the exits it
      // serves were the only writes a starved environment let
      // through AND the record's create had been entrusted to
      // the gate alone. Now every path creates.
      void writeHistoryProgressForItem(
        it,
        whole,
        historyUserId,
        it.sessionDurationSeconds ?? null,
      );
    },
    [historyUserId],
  );
  const flushCurrentItem = useCallback(() => {
    const it = usePlaybackStore.getState().item;
    if (!it) return;
    const seconds = observedItemSeconds(it);
    if (seconds != null) flushPositionsForItem(it, seconds);
  }, [observedItemSeconds, flushPositionsForItem]);
  // ITEM-TRANSITION FLUSH (SW v115, history convergence): when
  // the held item is REPLACED or CLOSED, the outgoing item gets
  // one final flush at the last position the gate observer saw
  // for it (historyObservedRef — updated every 500 ms from the
  // players' own mirrors). The close path in particular had no
  // flush at all for plain/hosted items: X-closing the mini
  // cleared the item, the writers' cleanups carried only their
  // own last tick, and a watch whose record-gate write had been
  // the failed link vanished from every history surface while
  // the rail's docked synthesis had shown it moments earlier.
  // The flush helper's ≥5 s ensure rule decides whether the
  // outgoing watch earns its record; live sessions are excluded
  // inside the helper, as everywhere.
  const prevFlushItemRef = useRef<PlaybackItem | null>(null);
  useEffect(() => {
    const prev = prevFlushItemRef.current;
    prevFlushItemRef.current = item;
    if (!prev || prev.key === item?.key) return;
    const observed = historyObservedRef.current;
    const seconds =
      observed && observed.key === prev.key
        ? observed.seconds
        : prev.kind === 'hosted'
          ? hostedTimeRef.current
          : prev.sessionId != null
            ? sessionTimeRef.current
            : // SW v116 (Item 1): plain items fell back to NULL
              // here — when the gate observer had never ticked
              // for the outgoing item (a starved-timer tab), its
              // close/replace flush read nothing and the watch
              // left no record. The player's own time mirror is
              // the same source the observer reads.
              (ytRef.current?.getCurrentTime() ?? null);
    if (seconds != null) flushPositionsForItem(prev, seconds);
  }, [item, flushPositionsForItem]);
  // Pause edge: the moment playback stops — deliberate pause,
  // transition self-pause, park-pause — the position reached is
  // final for this stretch; land it now instead of waiting for a
  // writer tick or an unmount cleanup that may never run.
  const prevPlayingForFlushRef = useRef(false);
  useEffect(() => {
    const was = prevPlayingForFlushRef.current;
    prevPlayingForFlushRef.current = playing;
    if (was && !playing) flushCurrentItem();
  }, [playing, flushCurrentItem]);
  // Page/app going away (SW v114, #31): on web a tab close or a
  // backgrounded PWA may never run an effect cleanup — pagehide /
  // visibility-hidden are the last reliable moments; on native the
  // AppState background transition is. The flush is the same one
  // the pause edge uses, read against the then-current item.
  const flushCurrentItemRef = useRef(flushCurrentItem);
  useEffect(() => {
    flushCurrentItemRef.current = flushCurrentItem;
  }, [flushCurrentItem]);
  useEffect(() => {
    if (Platform.OS === 'web') {
      type WebWin = {
        addEventListener?: (t: string, f: () => void) => void;
        removeEventListener?: (t: string, f: () => void) => void;
      };
      type WebDoc = {
        visibilityState?: string;
        addEventListener?: (t: string, f: () => void) => void;
        removeEventListener?: (t: string, f: () => void) => void;
      };
      const win = (globalThis as { window?: WebWin }).window;
      const doc = (globalThis as { document?: WebDoc }).document;
      const onPageHide = () => flushCurrentItemRef.current();
      const onVisibility = () => {
        if (doc?.visibilityState === 'hidden') flushCurrentItemRef.current();
      };
      win?.addEventListener?.('pagehide', onPageHide);
      doc?.addEventListener?.('visibilitychange', onVisibility);
      return () => {
        win?.removeEventListener?.('pagehide', onPageHide);
        doc?.removeEventListener?.('visibilitychange', onVisibility);
      };
    }
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background') flushCurrentItemRef.current();
    });
    return () => sub.remove();
  }, []);

  // NEVER hidden-but-playing (Chat 2 fault 19, 28 Nov 2026 — the
  // worst-five): when the player is parked off-screen (a route
  // where no mini may show, or a Back that left the store in 'full'
  // with no slot), it must be PAUSED. A YouTube iframe playing
  // invisibly is both a user trap (sound with no stop control) and
  // a YouTube policy violation (background players, III.I.9).
  //
  // TIMING (user report, 28 Nov 2026: "kuch vi play nahi ho
  // reha"): the first version paused INSTANTLY — but opening a
  // video passes through a brief not-visible window (the store
  // opens the item while the route is still Home and the Watch
  // slot has not measured yet), so the pause landed on every
  // legitimate open and killed autoplay. Now: bar-hidden routes
  // (SessionWatch/Admin/auth — the player can NEVER be visible
  // there) pause immediately; any other invisibility must persist
  // for 900 ms before the pause lands, which no real transition
  // takes.
  const visibleRef = useRef(playerVisible);
  const itemKind = item?.kind ?? null;
  React.useEffect(() => {
    // Keep the ref at the latest visibility inside the effect —
    // writing a ref during render is both a lint error and, in
    // concurrent rendering, a correctness smell. The 900 ms timer
    // below reads it when it fires, long after this sync ran.
    visibleRef.current = playerVisible;
    if (!item || playerVisible) return;
    const pauseNow = () => {
      // A command supersedes any held report (SW v150).
      if (playingHoldTimerRef.current) {
        clearTimeout(playingHoldTimerRef.current);
        playingHoldTimerRef.current = null;
      }
      commandPause();
      setPlaying(false);
    };
    // Bar-hidden routes FIRST (fix round 6, R5-2): on a session,
    // admin or auth page the player can never be visible, so the
    // pause is unconditional — a leaked rescue suppression (a
    // rescue whose screen vanished without its cleanup) must not
    // be able to keep audio playing invisibly on the one page
    // that says nothing can play.
    if (barHidden) {
      pauseNow();
      return;
    }
    // A rescue player owns this item on the Watch screen. This
    // instance is parked + already paused by the suppression
    // effect, and the rescue's own playback (a different element)
    // must never be paused from here — so this path stands down.
    if (suppressed) return;
    // On the Watch route the player belongs to that screen — its
    // slot may still be measuring, and the screen's own unmount
    // changes the route (which re-runs this effect). Never pause
    // while Watch owns the screen.
    if (isWatchRoute) return;
    // Transition guard (phone-stall fix, 29 Nov 2026): a dock or
    // expand passes through a brief not-visible window while the
    // route name and the slot land — on the desktop that window
    // is far under 900 ms, but on the user's phone it can run
    // longer, and the pause then landed on a legitimate expand:
    // the app itself stopped the video it was supposed to carry
    // across. The delay now stretches so the pause can never
    // fire within 1.7 s of the last mode/item change; a player
    // that is STILL invisible after that is genuinely parked
    // (fault 19) and is paused exactly as before.
    //
    // SW v108 (TV-class stall, the user's mini↔page report): the
    // 1.7 s deadline was still inside the transition-recovery
    // window (2.8 s) yet AFTER its last scheduled check (then
    // 1400 ms) — on a slow TV the slot can land later than
    // 1.7 s, so the sequence ran: recovery checks saw a healthy
    // playing video and stood down → this pause landed on the
    // carried video → the pause stamps the recovery disarmed,
    // and no check remained to resume it. The video sat paused
    // in the now-visible player: "expand karke atak gaya". The
    // deadline is now the recovery window + margin: transition
    // recovery owns the landing window outright (it re-plays
    // self-pauses, including the new late check at 2400 ms),
    // and this enforcement only judges a player still invisible
    // after it — genuinely parked, exactly as before, just
    // measured against the slower device class.
    const sinceTransition = Date.now() - lastTransitionAtRef.current;
    const delay = Math.max(900, RECOVERY_WINDOW_MS + 400 - sinceTransition);
    const t = setTimeout(() => {
      if (!visibleRef.current) pauseNow();
    }, delay);
    return () => clearTimeout(t);
  }, [playerVisible, mode, item, itemKind, setPlaying, barHidden, isWatchRoute, suppressed, commandPause]);

  // PLAYER-REPORT COALESCER (SW v150 — the 2026-12-05 audit,
  // P3): the players derive their `playing` reports from the
  // embed's raw state, in which BUFFERING (state 3) reads as
  // NOT playing — so through every stall the store's flag
  // flapped true→false→true, each flap re-rendering the stage
  // tree and flipping the control icons mid-gesture: part of
  // why the controls felt laggy exactly when the network
  // hiccuped. Player REPORTS now pass through here: a "playing"
  // report commits at once (and cancels any held pause); a
  // "not playing" report while the store says playing is HELD
  // for PLAYING_FLAP_HOLD_MS and dropped if playing resumes
  // inside the window — a stall shorter than the window never
  // reaches the store at all. A held pause that expires
  // commits, and pokes the live overlay's activity channel: a
  // player that really stopped (a stall that ended paused, the
  // embed's own end) must get its controls back rather than
  // sit hidden behind a stale "playing" the chrome trusted.
  // COMMAND paths (togglePlay, the park-pause above, the
  // hand-backs) keep writing setPlaying directly — a
  // deliberate pause is never held, and both command paths
  // clear a pending hold so it cannot land on top of the tap.
  // The bridge emits at the call sites stay RAW:
  // SessionWatch's drift/pause bookkeeping consumes the true
  // state stream, flap and all, exactly as before.
  const reportPlaying = useCallback(
    (p: boolean) => {
      if (p) {
        if (playingHoldTimerRef.current) {
          clearTimeout(playingHoldTimerRef.current);
          playingHoldTimerRef.current = null;
        }
        setPlaying(true);
        return;
      }
      if (!usePlaybackStore.getState().playing) {
        setPlaying(false);
        return;
      }
      if (playingHoldTimerRef.current) return;
      playingHoldTimerRef.current = setTimeout(() => {
        playingHoldTimerRef.current = null;
        setPlaying(false);
        overlayActivityRef.current?.();
      }, PLAYING_FLAP_HOLD_MS);
    },
    [setPlaying],
  );

  // The hosted player's report handlers, identity-stable per
  // item (SW v150): HostedStagePlayer is memoized on these, so
  // the 1 s live-edge telemetry tick re-renders only that
  // wrapper — never this host. (The session embed's and the
  // plain player's handlers stay inline: their players are
  // internally ref-guarded and no cadence patches their props.)
  // Keyed on hostedItemKey (the bridge-registration key above).
  const hostedOnTimeUpdate = useCallback(
    (seconds: number) => {
      if (!item || item.key !== hostedItemKey) return;
      hostedTimeRef.current = seconds;
      emitHostedPlayerTime(item.key, seconds);
      // SW v116 (Item 1): event-driven history gate feed.
      noteHistoryTime(item, seconds);
    },
    [item, hostedItemKey, noteHistoryTime],
  );
  const hostedOnUserSeek = useCallback(
    (seconds: number) => {
      if (hostedItemKey) emitHostedUserSeek(hostedItemKey, seconds);
    },
    [hostedItemKey],
  );
  const hostedOnPlayingChange = useCallback(
    (p: boolean) => {
      if (!hostedItemKey) return;
      // SW v150: store write coalesced; bridge emit raw.
      reportPlaying(p);
      emitHostedPlayerPlaying(hostedItemKey, p);
    },
    [hostedItemKey, reportPlaying],
  );
  const hostedOnReady = useCallback(() => {
    if (!hostedItemKey) return;
    setHostedReadyKey(hostedItemKey);
    emitHostedPlayerReady(hostedItemKey);
  }, [hostedItemKey]);

  const bottomOffset = layout.bottomNavHeight + Math.max(insets.bottom, 12) + 8;

  // The empty return — AFTER every hook above (see the hooks-first
  // note at the top of this component).
  if (!item || mode === 'closed') return null;

  const togglePlay = () => {
    // A command supersedes any held report (SW v150): the
    // pending commit must never land on top of the tap.
    if (playingHoldTimerRef.current) {
      clearTimeout(playingHoldTimerRef.current);
      playingHoldTimerRef.current = null;
    }
    if (playing) commandPause();
    else playActivePlayer();
    // Native YouTube reports no state back; follow the command so
    // the icon stays truthful to what the bar last asked for. Web
    // corrects this immediately with the embed's real state.
    setPlaying(!playing);
  };

  // Chromeless is a property of being LIVE, not only of the flag
  // SessionWatch set when it opened the item (user screenshot,
  // 29 Nov 2026: a NOW PLAYING session showed the embed's native
  // seek bar and total duration). An item restored from a
  // persisted dock — possibly written by an older build — or held
  // across a status flip can carry hideControls=false while the
  // session is live, and the embed freezes the flag at mount, so
  // trusting the flag alone leaks the recording's total length.
  // sessionLive is the truth; the stored flag is only a cache.
  // The effective value also rides the embed's React key below:
  // if it ever flips on a mounted instance, the instance remounts
  // with the right presentation instead of keeping the wrong src.
  const sessionHideControls =
    item.sessionId != null && ((item.hideControls ?? false) || (item.sessionLive ?? false));

  // Player placement ------------------------------------------------
  // YouTube items are placed by the CONSTANT STAGE rules (see the
  // stageSize note above) PLUS the clipped-window dock (phone-stall
  // fix, 29 Nov 2026 — this replaces the v83 transform-scale dock):
  //
  // - A plain VIEWPORT View, always in the tree at the same place
  //   whenever a YouTube item exists, is the box the screen sees:
  //   the Watch slot in full mode, the 104×59 dock window (clipped,
  //   rounded) in mini/bridge mode, off-screen when parked.
  // - The stage (the Animated.View holding the player) lives INSIDE
  //   the viewport at stageW×stageH in EVERY mode — at 0,0 in full
  //   and parked, centred on the window in the dock (left/top
  //   negative offsets). Only positions ever change.
  //
  // The v83 dock TRANSFORM-SCALED the stage to 0.267: the layout
  // box never moved, but the player's RENDERED size fell to
  // 104×59 — far under YouTube's documented 200×200 minimum embed
  // viewport — and Android Chrome re-rasters a cross-process
  // iframe's surface when an ancestor's scale changes, which the
  // mobile player stack answers by pausing. Desktop Chrome rides
  // the same scale out invisibly, which is why every cloud
  // regression passed while the user's phone kept stalling
  // ("rukdi video", reported twice). A whole-frame shrunk picture
  // inside an iframe embed can only be made by resizing the
  // iframe (the pre-v83 rebuffer) or by scaling it (v83) — both
  // are dead ends on Android — so the dock window now shows a
  // LIVE CENTRE WINDOW of the full-size frame: the player renders
  // at exactly its full-mode size and conditions, a real slice of
  // it is painted in the window, and nothing about the embed's
  // own rendering ever changes across dock/expand. The full frame
  // returns untouched on expand. (Since the 30 Nov 2026 box
  // rework the centre slice IS what the viewer sees in the
  // window: the thumbnail cover that used to hide it is gone —
  // the still read as a stuck video; see the header note.)
  let viewportStyle: ViewStyle = {};
  let stageStyle: ViewStyle = {};
  // The size the stage's CONTENT box (the View wrapping the
  // player element) takes in the active placement — the frozen
  // stage size normally, the fullscreen fit while stageFs, the
  // mini box size in a wide-web dock. It must always equal the
  // stageStyle's box: the embed fills its wrapper at 100%×100%.
  let contentW = stageW;
  let contentH = stageH;
  // The dock-leave flight's animated geometry (SW v150): kept
  // OUT of the ViewStyle-typed locals above — RN's style types
  // do not admit AnimatedInterpolation values, so the animated
  // entries ride the Animated.View style arrays at the JSX
  // sites as their own untyped objects (the HomeScreen header
  // pattern), layered over the static parts the branch below
  // assigns. The viewport box flies from the slot box to the
  // dock window while the stage inside it stays at the frozen
  // stage size and re-centres — the constant-stage rule is
  // untouched (the stage's box never resizes; only the window
  // onto it moves, exactly the geometry change a dock/expand
  // already makes, now interpolated over ~320 ms instead of
  // snapped). The content box stays stageW×stageH.
  const flightFromRect =
    dockLeaveActive && !wideFullFrameMini && dockLeaveFromRect ? dockLeaveFromRect : null;
  const flightViewportStyle =
    item.kind === 'youtube' && flightFromRect
      ? {
          left: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [flightFromRect.x, windowWidth - 12 - MINI_BOX_WIDTH],
          }),
          top: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [
              flightFromRect.y,
              windowHeight - (bottomOffset + 8 + MINI_BOX_CHROME_HEIGHT) - MINI_BOX_VIDEO_HEIGHT,
            ],
          }),
          width: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [stageW, MINI_BOX_WIDTH],
          }),
          height: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [stageH, MINI_BOX_VIDEO_HEIGHT],
          }),
          borderTopLeftRadius: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 10],
          }),
          borderTopRightRadius: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 10],
          }),
        }
      : null;
  const flightStageStyle =
    item.kind === 'youtube' && flightFromRect
      ? {
          left: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, (MINI_BOX_WIDTH - stageW) / 2],
          }),
          top: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, (MINI_BOX_VIDEO_HEIGHT - stageH) / 2],
          }),
        }
      : null;
  if (item.kind === 'youtube' && flightViewportStyle) {
    // The flight's static parts (the animated geometry layers
    // over these at the JSX site): the dock window's border and
    // clip, present from the first frame so the landing frame
    // is continuous with the mini branch's own style.
    viewportStyle = {
      position: 'absolute',
      borderWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: 0,
      borderColor: colors.border,
      overflow: 'hidden',
      backgroundColor: '#000000',
    };
    stageStyle = {
      position: 'absolute',
      width: stageW,
      height: stageH,
    };
  } else if (item.kind === 'youtube' && fullVisible && slotRect) {
    if (stageFsActive) {
      // Fullscreen (SW v106 web; SW v107 native app-level state):
      // the viewport fills the screen and the stage is the
      // largest centred 16:9 fit inside it — see the fsFit note
      // at the derivations above.
      viewportStyle = {
        position: 'absolute',
        left: 0,
        top: 0,
        width: windowWidth,
        height: windowHeight,
        overflow: 'hidden',
        backgroundColor: '#000000',
      };
      stageStyle = {
        position: 'absolute',
        left: fsFit.left,
        top: fsFit.top,
        width: fsFitW,
        height: fsFitH,
      };
      contentW = fsFitW;
      contentH = fsFitH;
    } else {
      viewportStyle = {
        position: 'absolute',
        left: slotRect.x,
        top: slotRect.y,
        width: stageW,
        height: stageH,
        // Belt-and-braces clip at the slot itself: nothing the player
        // renders may ever paint over the sheet below it.
        overflow: 'hidden',
      };
      stageStyle = {
        position: 'absolute',
        left: 0,
        top: 0,
        width: stageW,
        height: stageH,
      };
    }
  } else if (item.kind === 'youtube' && (miniCardVisible || bridgeYouTubeVisible)) {
    // The dock window: the floating BOX's video pane — 200 wide,
    // 16:9, at the bottom-right, its bottom edge resting on the
    // chrome row (bottomOffset + 8 + the chrome height). The
    // stage centres on the window — its middle slice shows
    // through the clip; the rest is simply not painted. The
    // hairline border (no bottom edge — the chrome row carries
    // that side) plus the rounded top corners make the pane read
    // as one box with the row beneath it.
    viewportStyle = {
      position: 'absolute',
      right: 12,
      bottom: bottomOffset + 8 + MINI_BOX_CHROME_HEIGHT,
      width: MINI_BOX_WIDTH,
      height: MINI_BOX_VIDEO_HEIGHT,
      borderTopLeftRadius: 10,
      borderTopRightRadius: 10,
      borderWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: 0,
      borderColor: colors.border,
      overflow: 'hidden',
      backgroundColor: '#000000',
    };
    stageStyle = {
      position: 'absolute',
      // Wide web (SW v106): the stage IS the window's size, so it
      // sits at 0,0 and the whole frame shows. Everywhere else
      // the frozen stage centres on the window — its middle slice
      // shows through the clip; the rest is simply not painted.
      left: wideFullFrameMini ? 0 : (MINI_BOX_WIDTH - stageW) / 2,
      top: wideFullFrameMini ? 0 : (MINI_BOX_VIDEO_HEIGHT - stageH) / 2,
      width: dockStageW,
      height: dockStageH,
    };
    contentW = dockStageW;
    contentH = dockStageH;
  } else if (item.kind === 'youtube') {
    // Parked (a route where no mini may show, or 'full' before
    // the slot has measured): off-screen at the SAME stage size —
    // mounted, and paused by the park-pause effect. A foreign
    // item on a session surface additionally paints at opacity
    // 0 (foreignPaintGuard above): position alone is not the
    // only line of defence.
    viewportStyle = {
      position: 'absolute',
      left: -2000,
      top: 0,
      width: stageW,
      height: stageH,
      overflow: 'hidden',
      ...(foreignPaintGuard ? { opacity: 0 } : null),
    };
    stageStyle = {
      position: 'absolute',
      left: 0,
      top: 0,
      width: stageW,
      height: stageH,
    };
  }
  // Hosted items keep their single-element placement (native
  // player — no iframe, no viewport rules to respect).
  let playerStyle: ViewStyle;
  // The dock-leave flight, hosted (SW v150): the single element
  // interpolates from the slot box to the 168-wide mini box —
  // the hosted player resizes freely (no iframe rules), so its
  // box itself flies, landing on the exact geometry the mini
  // branch below would snap to. Untyped + JSX-layered like the
  // YouTube flight above.
  const flightPlayerStyle =
    item.kind === 'hosted' && flightFromRect
      ? {
          left: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [flightFromRect.x, windowWidth - 12 - 168],
          }),
          top: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [
              flightFromRect.y,
              windowHeight - (bottomOffset + 8) - 168 / layout.thumbnailAspectRatio,
            ],
          }),
          width: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [flightFromRect.width, 168],
          }),
          height: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [
              flightFromRect.height,
              168 / layout.thumbnailAspectRatio,
            ],
          }),
          borderRadius: dockLeaveAnim.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 8],
          }),
        }
      : null;
  if (flightPlayerStyle) {
    playerStyle = {
      position: 'absolute',
      overflow: 'hidden',
    };
  } else if (fullVisible && slotRect) {
    // Hosted, full: the native player's view takes the slot
    // exactly (it has no viewport-resize cost, so it never needed
    // the constant-stage treatment).
    playerStyle = {
      position: 'absolute',
      left: slotRect.x,
      top: slotRect.y,
      width: slotRect.width,
      height: slotRect.height,
      overflow: 'hidden',
    };
  } else if (hostedMiniVisible || bridgeHostedVisible) {
    // Floating mini: 168 wide, 16:9 → ~94.5 tall. Draggable in mini
    // mode (Part D-B4): the transform carries the parked offset;
    // the same geometry bridges an expand until the slot lands.
    playerStyle = {
      position: 'absolute',
      right: 12,
      bottom: bottomOffset + 8,
      width: 168,
      height: 168 / layout.thumbnailAspectRatio,
      borderRadius: 8,
      overflow: 'hidden',
      transform: miniDrag.getTranslateTransform(),
    };
  } else {
    // Hosted, parked: mounted far off-screen (the park-pause
    // effect keeps it silent there). YouTube items never reach
    // this branch — their parked style above keeps the stage size.
    // Opacity 0 for a foreign item on a session surface, as with
    // the YouTube viewport above (foreignPaintGuard).
    playerStyle = {
      position: 'absolute',
      left: -2000,
      top: 0,
      width: 356,
      height: 200,
      overflow: 'hidden',
      ...(foreignPaintGuard ? { opacity: 0 } : null),
    };
  }

  return (
    <>
      {miniCardVisible ? (
        <Animated.View
          style={[
            styles.miniDock,
            { bottom: bottomOffset + 8, transform: [{ translateY: dockDragY }] },
          ]}
          {...(dockPan ? dockPan.panHandlers : {})}
        >
          <Pressable
            style={styles.miniDockText}
            onPress={expandToWatch}
            accessibilityRole="button"
            accessibilityLabel="Expand player"
          >
            <Text style={styles.miniDockTitle} numberOfLines={1}>
              {item.title}
            </Text>
            <Text style={styles.miniDockChannel} numberOfLines={1}>
              {/* SW v109 (#2): a dock restored from the persisted
                  store at launch says so — an unlabelled player
                  already sitting in the corner on first load read
                  as a bug. The label clears on the first
                  deliberate open/expand (store.dockRestored). */}
              {dockRestored ? `Resumed · ${item.channelLine}` : item.channelLine}
            </Text>
          </Pressable>
          <Pressable
            style={styles.miniDockBtn}
            onPress={togglePlay}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={playing ? 'Pause' : 'Play'}
          >
            <MaterialIcons name={playing ? 'pause' : 'play-arrow'} size={28} color={colors.text} />
          </Pressable>
          <Pressable
            style={styles.miniDockBtn}
            onPress={close}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close player"
          >
            <MaterialIcons name="close" size={24} color={colors.text} />
          </Pressable>
        </Animated.View>
      ) : null}
      {item.kind === 'youtube' ? (
        // The CLIPPED-WINDOW structure (phone-stall fix — see the
        // placement note above): a plain viewport View that is
        // ALWAYS in the tree at this place for a YouTube item,
        // and the stage inside it. Neither element ever unmounts
        // or changes parent across full / mini / parked — only
        // their style props move, so the iframe's DOM node,
        // parent chain and layout box are untouchable by
        // transitions. box-none: the viewport box itself never
        // eats a tap; its children (the player, the expand layer)
        // stay hittable exactly as before.
        <Animated.View
          ref={(node) => {
            stageViewportRef.current = node;
          }}
          style={[
            viewportStyle,
            // SW v150: the dock-leave flight's animated geometry
            // (null outside the flight).
            flightViewportStyle,
            miniCardVisible || bridgeYouTubeVisible
              ? { transform: [{ translateY: dockDragY }] }
              : null,
          ]}
          pointerEvents="box-none"
          {...(dockPan && (miniCardVisible || bridgeYouTubeVisible)
            ? dockPan.panHandlers
            : {})}
        >
          <Animated.View
            style={[stageStyle, flightStageStyle]}
            pointerEvents={playerVisible ? 'auto' : 'none'}
          >
            <View style={{ width: contentW, height: contentH }}>
              {mountPlayer && item.sessionId && item.youtubeVideoId ? (
            // Session item (seamless-player fix): the instance is
            // the SESSION embed — frozen ?start=, controls=0 while
            // live — and it is the same element on the SessionWatch
            // surface, in the dock, and parked. SessionWatch drives
            // it through playerBridge (registration effect above);
            // its reports feed the bridge and the store's playing
            // flag (the dock's icon) alike.
            <YouTubeEmbed
              key={`${item.key}:${item.playerEpoch ?? 0}:${sessionHideControls ? 'c0' : 'c1'}${presentation === 'fs' ? ':fs' : ''}`}
              ref={sessionEmbedRef}
              youtubeVideoId={item.youtubeVideoId}
              posterUrl={item.thumbnailUrl}
              title={item.title}
              startSeconds={item.startSeconds ?? 0}
              frameSize={presentation === 'fs' ? { w: fsFitW, h: fsFitH } : null}
              hideControls={sessionHideControls}
              autoplay={
                // Live sessions autoplay (the samagam is playing
                // NOW); a completed-session replay follows the
                // autoplay preference like any other video
                // (viewer fix, 30 Nov 2026 — it used to load
                // cued and wait for a second tap). A mount
                // inheriting a saved position (dock restore
                // after a page load) starts PAUSED at that
                // position, like every restored dock. The embed
                // captures this once at mount.
                ((item.sessionLive ?? false) || autoplayEnabled) &&
                !(rescuePosition && rescuePosition.key === item.key)
              }
              onPlayingChange={(p) => {
                // SW v150: the store write is coalesced
                // (reportPlaying); the bridge emit stays raw.
                reportPlaying(p);
                emitSessionPlayerPlaying(item.key, p);
              }}
              onVolumeState={(s) => emitSessionVolumeState(item.key, s)}
              onQualityState={(s) => emitSessionQualityState(item.key, s)}
              onTimeUpdate={(seconds) => {
                sessionTimeRef.current = seconds;
                emitSessionPlayerTime(item.key, seconds);
                // SW v116 (Item 1): feed the history gate from
                // the player's own reports (event-driven — see
                // noteHistoryTime).
                noteHistoryTime(item, seconds);
              }}
              onReady={() => {
                emitSessionPlayerReady(item.key);
                const st = usePlaybackStore.getState();
                const rp = st.rescuePosition;
                // The ?start= was frozen when SessionWatch opened
                // the item — right for a fresh join. A mount that
                // inherits a saved position (dock restore) is
                // stale by however long the app was gone: a live
                // session re-derives from the schedule, a completed
                // one takes the saved position.
                if (item.sessionLive && item.sessionStartedAt) {
                  sessionEmbedRef.current?.seekTo(
                    deriveOffsetSeconds({
                      scheduledStartAt: item.sessionStartedAt,
                      durationSeconds: null,
                      nowMs: serverClock.nowMs(),
                    }),
                  );
                  if (rp?.key === item.key) st.setRescuePosition(null);
                  // SW v134: a live flip mount is fully handled
                  // by this branch — consume its record so it
                  // can never fire on a later remount.
                  if (flipMountRef.current?.key === item.key) {
                    flipMountRef.current = null;
                  }
                } else if (
                  flipMountRef.current != null &&
                  flipMountRef.current.key === item.key &&
                  !item.sessionLive
                ) {
                  // SW v134: a fullscreen flip remounted this
                  // embed (engage at rotation, or the return to
                  // the stage at exit) — resume at the mirrored
                  // position, which is fresher than anything
                  // the stored-progress branch below can offer.
                  // (A LIVE flip mount takes the first branch
                  // instead: its offset is re-derived from the
                  // schedule, as on every ready.)
                  const resume = fsResumeSeconds({
                    live: false,
                    mirrored: sessionTimeRef.current,
                    fallback: item.startSeconds ?? null,
                  });
                  flipMountRef.current = null;
                  if (resume != null) {
                    sessionEmbedRef.current?.seekTo(resume);
                    sessionTimeRef.current = resume;
                  }
                  // Re-assert the play state exactly: the
                  // mount's autoplay follows the preference,
                  // but a flip is a continuation — a viewer
                  // who had paused stays paused.
                  if (st.playing) sessionEmbedRef.current?.play();
                  else sessionEmbedRef.current?.pause();
                } else if (rp && rp.key === item.key && rp.seconds > 1) {
                  sessionEmbedRef.current?.seekTo(rp.seconds);
                  st.setRescuePosition(null);
                } else if (
                  item.sessionId &&
                  !item.sessionLive &&
                  (item.startSeconds ?? 0) <= 1
                ) {
                  // SW v112 (#31): host-side resume enforcement.
                  // SessionWatch's fresh open normally carries
                  // the stored position in the mount-frozen
                  // startSeconds (then this branch is skipped —
                  // startSeconds > 1). When an open nevertheless
                  // arrives at 0 despite a stored record — the
                  // v111 chain's read/open link failing is what
                  // the TV Test re-check proved — the host seeks
                  // to the stored place itself at ready, so the
                  // resume no longer depends on that chain. The
                  // gate is the store's own: only a position
                  // meaningfully inside the recording resumes.
                  // "Watch again from the start" is a seek on the
                  // already-mounted player, never a remount, so
                  // this ready-time seek can never undo it. Live
                  // sessions never reach here (handled above).
                  const sid = item.sessionId;
                  void readSessionProgress(sid)
                    .then((stored) => {
                      if (
                        stored &&
                        isResumableSessionPosition(
                          stored.seconds,
                          item.sessionDurationSeconds ?? null,
                        )
                      ) {
                        sessionEmbedRef.current?.seekTo(stored.seconds);
                      }
                    })
                    .catch(() => undefined);
                }
              }}
            />
          ) : mountPlayer && item.kind === 'youtube' && item.youtubeVideoId ? (
            <YouTubePlayer
              key={presentation === 'fs' ? `${item.key}:fs` : item.key}
              ref={ytRef}
              youtubeVideoId={item.youtubeVideoId}
              posterUrl={item.thumbnailUrl}
              frameSize={presentation === 'fs' ? { w: fsFitW, h: fsFitH } : null}
              // SW v108: the audited facade deadline — the
              // Watch rescue player has always passed the same
              // value ("a healthy-but-slow player declared stuck"
              // is worse than a slow recovery), but the PRIMARY
              // player here silently used the component's 4 s
              // default, so on a slow phone/TV a healthy player
              // flipped to the tap-to-play facade mid-load: one
              // more "video sticks on play" face. SW v122: the
              // value is the embedErrors module constant
              // (FACADE_DEADLINE_MS) everywhere, no literals.
              facadeDeadlineMs={FACADE_DEADLINE_MS}
              autoplay={
                // SW v134: the fullscreen mount inherits the
                // CURRENT play state exactly — it is the same
                // viewing, continued in a born-at-size player;
                // the flip branch in onReady below re-asserts
                // it (play or pause) at ready.
                presentation === 'fs'
                  ? playing
                  : // Rescue hand-back (fix round 6, R5-1): when this
                    // mount inherits a rescue player's position, it
                    // also inherits its play state — a video the user
                    // had PAUSED in the rescue must not auto-start in
                    // the dock just because the autoplay preference is
                    // on. The player captures this once at mount, so
                    // later state changes do not rebuild the embed.
                    rescuePosition && rescuePosition.key === item.key
                    ? playing
                    : autoplayEnabled
              }
              onPlayingChange={reportPlaying}
              onTimeUpdate={(seconds) => {
                // SW v116 (Item 1): event-driven history gate feed
                // (web reports positions; native never calls this).
                noteHistoryTime(item, seconds);
                // SW v134: the continuous position mirror the
                // fullscreen flip hand-off resumes from.
                plainTimeRef.current = { key: item.key, seconds };
              }}
              onReady={() => {
                const st = usePlaybackStore.getState();
                // Fresh-open play intent (viewer fix, 30 Nov
                // 2026): capture the hand-back state BEFORE the
                // seeks below clear it — a mount inheriting a
                // rescue position is a hand-back (it inherits
                // the saved play state), anything else is a
                // fresh open the viewer tapped into and must
                // start playing (see commandFreshPlay above).
                const handBack =
                  st.rescuePosition?.key === item.key ? st.rescuePosition : null;
                const handBackPlaying = st.playing;
                // Docked LIVE session: the synced position is a
                // function of the schedule, so derive it fresh at
                // mount — a saved position from dock time would
                // already be stale by the seconds the mount took.
                if (item.sessionId && item.sessionLive && item.sessionStartedAt) {
                  ytRef.current?.seekTo(
                    deriveOffsetSeconds({
                      scheduledStartAt: item.sessionStartedAt,
                      durationSeconds: null,
                      nowMs: serverClock.nowMs(),
                    }),
                  );
                  if (st.rescuePosition?.key === item.key) st.setRescuePosition(null);
                  return;
                }
                // SW v134: a fullscreen flip remounted this
                // player (engage at rotation, or the return to
                // the stage at exit) — resume from the position
                // mirror and re-assert the play state exactly.
                // The mirror is fresher than the rescue
                // hand-back and the startSeconds enforcement
                // below, and a flip is neither a fresh open nor
                // a hand-back, so both of those stand down.
                if (flipMountRef.current != null && flipMountRef.current.key === item.key) {
                  flipMountRef.current = null;
                  const resume = fsResumeSeconds({
                    live: false,
                    mirrored:
                      plainTimeRef.current?.key === item.key
                        ? plainTimeRef.current.seconds
                        : null,
                    fallback: item.startSeconds ?? null,
                  });
                  if (resume != null) ytRef.current?.seekTo(resume);
                  if (st.playing) ytRef.current?.play();
                  else ytRef.current?.pause();
                  return;
                }
                // Rescue hand-back: if the Watch screen's rescue
                // player left a position for this item, continue
                // from there instead of restarting (fix round 4
                // follow-up — the fresh instance otherwise begins
                // at 0 / jumps a live stream to the edge).
                const rp = st.rescuePosition;
                // SW v121: a hand-back BELOW the item's deliberate
                // resume point is bogus (the rescue's clock never
                // reached the resume — see the hand-back effect):
                // it must not outrank startSeconds here either, or
                // the fresh instance starts at ~0:01 and its early
                // reports become the watch's positions.
                const rpForItem =
                  rp &&
                  rp.key === item.key &&
                  rp.seconds > 1 &&
                  !(
                    (item.startSeconds ?? 0) > 1 &&
                    rp.seconds < (item.startSeconds as number) - 2
                  )
                    ? rp
                    : null;
                if (rpForItem) {
                  ytRef.current?.seekTo(rpForItem.seconds);
                }
                // SW v115: only THIS item's hand-back is cleared
                // here — the old line cleared ANY rescuePosition
                // on file, and the startSeconds gate below read
                // the mere EXISTENCE of an rp (another item's, or
                // a restored dock's `seconds: 0` seed) as a reason
                // to skip the deliberate resume, so a rail open
                // carrying startSeconds started at ~0:00 whenever
                // a stale hand-back was lying around.
                if (rp && rp.key === item.key) st.setRescuePosition(null);
                // SW v114 (Exp B(b)): a deliberate resume position
                // the opener passed on the item (History / the
                // Continue Watching rail's "Left at m:ss") — the
                // v113 re-check watched a rail open ignore the
                // saved 0:58 and start at 0:02, because the
                // position lived only in the history stores and
                // nothing carried it into the open. Only when no
                // rescue hand-back already placed the playhead;
                // the play command below treats the open as a
                // fresh one (the viewer tapped to continue).
                if (!rpForItem && (item.startSeconds ?? 0) > 1) {
                  ytRef.current?.seekTo(item.startSeconds as number);
                }
                // The play command itself: a fresh open plays
                // (when the autoplay preference is on); a
                // hand-back plays only if what it hands back
                // was playing — a deliberately paused video
                // (incl. the restored dock) never auto-starts.
                if (autoplayEnabled && (!handBack || handBackPlaying)) {
                  commandFreshPlay(item.key);
                }
              }}
            />
          ) : null}
            </View>
            {miniCardVisible ? (
              // The picture expands (the chrome row under it
              // carries the title and the transport/close
              // controls — nothing rides on the picture any more,
              // fix round 4 #20).
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={expandToWatch}
                accessibilityRole="button"
                accessibilityLabel="Expand player"
              />
            ) : null}
            {fullVisible && sessionRouteOwns && item.sessionLive && item.youtubeVideoId ? (
              // The live transport (see SessionLiveOverlay): ONLY
              // on the expanded session surface — fullVisible is
              // false in the dock and while parked/bridging, so the
              // mini keeps its own chrome and nothing overlays a
              // hidden player. The embed underneath is chromeless
              // (controls=0); the overlay over the picture is the
              // ONE control set — nothing sits below the player
              // for a live session. A committed scrub seeks the
              // embed here AND reports over the bridge, so
              // SessionWatch's behind bookkeeping (which gates
              // its drift correction) stays in charge; the LIVE
              // pill's resync likewise routes through the screen's
              // forced-sync path.
              <SessionLiveOverlay
                playing={playing}
                startedAt={item.sessionStartedAt ?? null}
                durationSeconds={item.sessionDurationSeconds ?? null}
                playerKey={item.key}
                timeRef={sessionTimeRef}
                onTogglePlay={togglePlay}
                onSeek={(seconds) => {
                  sessionEmbedRef.current?.seekTo(seconds);
                  sessionTimeRef.current = seconds;
                  emitSessionUserSeek(item.key, seconds);
                }}
                onGoLive={() => emitSessionResyncRequest(item.key)}
                onFullscreen={toggleStageFullscreen}
                isFullscreen={stageFsActive}
                activityRef={overlayActivityRef}
              />
            ) : null}
            {fullVisible &&
            !suppressed &&
            item.youtubeVideoId &&
            !(sessionRouteOwns && item.sessionLive) ? (
              // App-level fullscreen for the PLAIN players
              // (SW v110 — see PlainPlayerFullscreenChrome): the
              // Watch page's player and a completed session's
              // replay. The live case above is excluded (the
              // live overlay carries its own control in the same
              // spot); a suppressed instance is the rescue's
              // standby and paints nothing of its own. The
              // chrome drives the host's ONE fullscreen toggle,
              // so the plain surfaces inherit the whole v109
              // fallback chain and the fsFit geometry — and a
              // completed replay keeps YouTube's normal controls
              // and duration exactly as before: this adds the
              // app's button beside them, it changes nothing
              // about the embed.
              <PlainPlayerFullscreenChrome
                isFullscreen={stageFsActive}
                onFullscreen={toggleStageFullscreen}
                playing={playing}
                activityRef={overlayActivityRef}
                // SW v150 (audit FS1): the summon shield on
                // EVERY plain surface, plain Watch included —
                // this mount point already excludes the live
                // case (the live overlay carries its own
                // shield), so the shield is unconditional here.
                summonShield
              />
            ) : null}
          </Animated.View>
        </Animated.View>
      ) : (
        <Animated.View
          style={[playerStyle, flightPlayerStyle]}
          pointerEvents={playerVisible ? 'auto' : 'none'}
          {...(hostedMiniVisible ? miniPan.panHandlers : {})}
        >
          <View style={styles.stageFill}>
            {mountPlayer && item.videoRowId ? (
            // SW v150: the memoized wrapper (see HostedStagePlayer
            // above) — session items key by presentation epoch
            // like the session embed (the live→replay flip
            // remounts with the new presentation), plain hosted
            // items by the plain item key; the live edge is read
            // inside the wrapper from the telemetry store, and
            // the report handlers are the host's stable
            // callbacks, so the 1 s edge tick re-renders the
            // wrapper only, never this host.
            <HostedStagePlayer
              key={
                item.sessionId != null
                  ? `${item.key}:${item.playerEpoch ?? 0}`
                  : item.key
              }
              item={item}
              videoId={item.videoRowId}
              playerRef={hostedRef}
              // Session item: SessionWatch froze the join offset
              // on the item when it opened it (the live offset for
              // a NOW PLAYING join, 0 for a replay) — that value
              // wins. The derivations below remain only for an
              // item that reached the host without one (a dock
              // race): continue at the session's position — the
              // derived live offset for a still-live session, the
              // handed-off position for a completed one — never a
              // restart from 0.
              startSeconds={
                item.startSeconds ??
                (item.sessionId && item.sessionStartedAt
                  ? item.sessionLive
                    ? deriveOffsetSeconds({
                        scheduledStartAt: item.sessionStartedAt,
                        durationSeconds: null,
                        nowMs: serverClock.nowMs(),
                      })
                    : rescuePosition?.key === item.key
                      ? rescuePosition.seconds
                      : undefined
                  : undefined)
              }
              autoplay={
                // Session presentation (player-system fix): a
                // live session starts (the samagam is playing
                // NOW) unless an admin pause already holds it;
                // a completed-session replay follows the autoplay
                // preference like any other video. Plain hosted
                // items keep the preference exactly as before.
                item.sessionId != null
                  ? item.sessionLive
                    ? !(item.hostedSessionPaused ?? false)
                    : autoplayEnabled
                  : autoplayEnabled
              }
              mini={mode === 'mini'}
              onTimeUpdate={hostedOnTimeUpdate}
              onUserSeek={hostedOnUserSeek}
              onPlayingChange={hostedOnPlayingChange}
              onReady={hostedOnReady}
            />
          ) : null}
        </View>
        {hostedMiniVisible ? (
          // The floating mini itself is the expand target; touches
          // pass through the player surface to this layer.
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={expandToWatch}
            accessibilityRole="button"
            accessibilityLabel="Expand player"
          />
        ) : null}
        </Animated.View>
      )}

      {hostedMiniVisible ? (
        // The mini's buttons ride the SAME drag transform in an
        // overlay box anchored exactly over the mini, so a drag
        // carries picture and controls together (Part D-B4).
        <Animated.View
          pointerEvents="box-none"
          style={[
            styles.miniButtonBox,
            { bottom: bottomOffset + 8, transform: miniDrag.getTranslateTransform() },
          ]}
        >
          <Pressable
            style={[styles.miniClose, styles.miniCloseTop]}
            onPress={close}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel="Close player"
          >
            <MaterialIcons name="close" size={16} color="#FFFFFF" />
          </Pressable>
          {hostedReadyKey === item.key ? (
            <Pressable
              style={[styles.miniClose, styles.miniCloseBottom]}
              onPress={togglePlay}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel={playing ? 'Pause' : 'Play'}
            >
              <MaterialIcons name={playing ? 'pause' : 'play-arrow'} size={16} color="#FFFFFF" />
            </Pressable>
          ) : null}
        </Animated.View>
      ) : null}

    </>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    stageFill: { flex: 1 },
    // The mini box's chrome row (user order, 30 Nov 2026): a
    // 200-wide, 52-tall floating bar docked at the bottom-right
    // directly under the 16:9 video pane — title/channel, then
    // real buttons. Rounded bottom corners + a hairline border
    // (no top edge — the pane carries that side) make row and
    // pane read as ONE box. No shadow/elevation (the user's
    // "black shadow" complaint).
    miniDock: {
      position: 'absolute',
      right: 12,
      width: MINI_BOX_WIDTH,
      height: MINI_BOX_CHROME_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 8,
      gap: 4,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderTopWidth: 0,
      borderColor: colors.border,
      borderBottomLeftRadius: 10,
      borderBottomRightRadius: 10,
    },
    miniDockText: { flex: 1, justifyContent: 'center' },
    miniDockTitle: { ...typography.cardTitle, color: colors.text },
    miniDockChannel: { ...typography.metadata, color: colors.textSecondary, marginTop: 2 },
    miniDockBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    miniClose: {
      position: 'absolute',
      width: 24,
      height: 24,
      borderRadius: 12,
      backgroundColor: 'rgba(0,0,0,0.65)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    // Overlay box exactly covering the floating hosted mini; the
    // buttons anchor to its corners (same visual spots as the old
    // bottom/right-computed styles).
    miniButtonBox: {
      position: 'absolute',
      right: 12,
      width: 168,
      height: 168 / layout.thumbnailAspectRatio,
    },
    miniCloseTop: { top: 6, right: 6 },
    miniCloseBottom: { bottom: 6, right: 6 },
  });
