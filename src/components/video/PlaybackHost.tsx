import React, { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Animated,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { NavigationContainerRef } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { YouTubePlayer, type YouTubePlayerHandle } from './YouTubePlayer';
import { HostedWatchPlayer, type HostedPlayerHandle } from './HostedWatchPlayer';
import { persistDockPosition, usePlaybackStore } from '../../features/playback/playbackStore';
import {
  minimizeDragScale,
  minimizeDragTranslateY,
  useMinimizeDragResponder,
} from '../../features/playback/minimizeDrag';
import { serverClock } from '../../features/sessions/serverClock';
import { deriveOffsetSeconds } from '../../features/sessions/stateMachine';
import { usePreferencesStore } from '../../features/settings/preferencesStore';
import { useAuth } from '../../features/auth';
import { recordLocalWatch } from '../../features/library/localHistory';
import { recordWatchHistory } from '../../lib/videos';
import { layout, typography, useTheme, type ThemeColors } from '../../theme';
import type { RootStackParamList } from '../../navigation/types';

/**
 * Phase E — the persistent player host. This component mounts ONCE
 * at the app root (inside NavigationContainer, above the navigator)
 * and owns the ONLY Watch player instance:
 *
 * - mode 'full': the player is positioned exactly over the Watch
 *   page's measured slot (store.slotRect), so it looks and behaves
 *   exactly as the in-screen player always did — but it is not
 *   inside the screen.
 * - mode 'mini', YouTube: the embed keeps a 200×113 stage (its
 *   player UI needs the viewport, and the stage is the exact 16:9
 *   picture box), scaled into a slim 104×59 window in a 64-tall
 *   DOCK strip above the bottom nav — YouTube-miniplayer
 *   proportions, picture edge-to-edge, title + channel beside the
 *   picture, play/pause and close as real buttons in the strip,
 *   tap the picture or the title to expand back to Watch. (The
 *   earlier 200-wide window in a 129 strip, with a black shade
 *   over the picture, was the user's "boht broad, black shadow
 *   and lines" complaint, 28 Nov 2026.) On routes where the mini
 *   must not show (a session watch, admin, auth) the embed parks
 *   at 356×200 off-screen instead — and the park-pause effect
 *   pauses it there; a parked player never plays invisibly.
 * - mode 'mini', hosted: expo-video has no minimum size, so the
 *   real video shrinks into a small floating view (bottom-right)
 *   with expand/close — a true picture mini.
 *
 * Closing unmounts the player (playback stops, as YouTube's X
 * does). Session watches never come here — they keep their own
 * in-screen player with presence/chat/sync.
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
  const playing = usePlaybackStore((s) => s.playing);
  const slotRect = usePlaybackStore((s) => s.slotRect);
  const routeName = usePlaybackStore((s) => s.routeName);
  const watchKind = usePlaybackStore((s) => s.watchKind);
  const setPlaying = usePlaybackStore((s) => s.setPlaying);
  const expand = usePlaybackStore((s) => s.expand);
  const close = usePlaybackStore((s) => s.close);
  const setCoveredKey = usePlaybackStore((s) => s.setCoveredKey);
  const suppressedKey = usePlaybackStore((s) => s.suppressedKey);
  const { user } = useAuth();

  const ytRef = useRef<YouTubePlayerHandle>(null);
  const hostedRef = useRef<HostedPlayerHandle>(null);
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
        onPanResponderRelease: (_e, g) => {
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

  // Drag-down-to-minimize on the FULL player (user order, 29 Nov
  // 2026): a downward drag on the video follows the finger (the
  // shared minimizeDrag value also transforms the Watch screen's
  // slot, so poster/rescue travel with the real player) and past
  // the threshold it hands off to the dock — the same minimize +
  // leave the Watch screen's own affordances perform. Native
  // claims the drag in the move-capture phase from this container
  // (the player's ancestor), so taps keep reaching the player;
  // web cannot hear anything over an iframe, so a capture layer
  // (rendered below, top zone only — the embed's bottom control
  // strip stays directly tappable) takes the touch from the
  // start and forwards taps to the play/pause toggle. The layer
  // only mounts once the player has reported ready, so the
  // loading facade and the stuck-recovery button are never
  // covered.
  const [fullDragging, setFullDragging] = useState(false);
  const [fullReadyKey, setFullReadyKey] = useState<string | null>(null);
  const leaveWatchToMini = useCallback(() => {
    usePlaybackStore.getState().minimize();
    const nav = navigationRef.current;
    if (!nav) return;
    if (nav.canGoBack()) nav.goBack();
    else nav.navigate('MainTabs', { screen: 'Home' });
  }, [navigationRef]);
  const fullDragPan = useMinimizeDragResponder({
    onDragStart: () => setFullDragging(true),
    onDragEnd: () => setFullDragging(false),
    onMinimize: leaveWatchToMini,
  });
  const fullDragWebPan = useMinimizeDragResponder(
    {
      onDragStart: () => setFullDragging(true),
      onDragEnd: () => setFullDragging(false),
      onMinimize: leaveWatchToMini,
      // A tap on the covered zone toggles play/pause — what a tap
      // there does inside the embed. Reads the store live (like
      // togglePlay below) so it never goes stale.
      onTap: () => {
        const st = usePlaybackStore.getState();
        if (!st.item) return;
        if (st.item.kind === 'youtube') {
          if (st.playing) ytRef.current?.pause();
          else ytRef.current?.play();
        } else {
          if (st.playing) hostedRef.current?.pause();
          else hostedRef.current?.play();
        }
        st.setPlaying(!st.playing);
      },
    },
    { claimOnStart: true },
  );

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
  const fullVisible =
    mode === 'full' &&
    isWatchRoute &&
    watchKind === 'plain' &&
    slotRect != null &&
    item != null &&
    slotRect.key === item.key;
  const barHidden =
    (routeName != null && (BAR_HIDDEN_ROUTES.has(routeName) || routeName.startsWith('Admin'))) ||
    (isWatchRoute && watchKind === 'session');
  const miniCardVisible = mode === 'mini' && item?.kind === 'youtube' && !barHidden;
  const hostedMiniVisible = mode === 'mini' && item?.kind === 'hosted' && !barHidden;
  // Bridge (Part D-N4 smoothness): expanding the mini flips the
  // store to 'full' at once, but the Watch slot only measures a few
  // hundred ms later — until then fullVisible is false and the
  // player used to fall into the parked off-screen style, so the
  // picture vanished mid-transition (a black gap on every expand /
  // fresh open). While the Watch route owns the screen and the slot
  // is still coming, the player now stays at its mini geometry —
  // visible, playing, same single instance — and the slot takes
  // over the moment it measures. No remount, no restart.
  const bridging =
    mode === 'full' && isWatchRoute && watchKind === 'plain' && item != null && !barHidden && !fullVisible;
  const bridgeYouTubeVisible = bridging && item?.kind === 'youtube';
  const bridgeHostedVisible = bridging && item?.kind === 'hosted';
  const playerVisible =
    fullVisible || miniCardVisible || hostedMiniVisible || bridgeYouTubeVisible || bridgeHostedVisible;

  // Publish dock visibility for content insets (N-3): tab screens
  // pad their scroll content by the dock height while it shows.
  const setDockVisible = usePlaybackStore((s) => s.setDockVisible);
  const rescuePosition = usePlaybackStore((s) => s.rescuePosition);
  const setSuppressedKey = usePlaybackStore((s) => s.setSuppressedKey);
  // Suppression hygiene (fix round 6, R5-2): a rescue suppression
  // is only meaningful while a Watch screen is on top. Any other
  // route means the rescue is gone or buried — clear the flag so
  // it can never mute the host's own pause logic elsewhere.
  React.useEffect(() => {
    if (routeName !== 'Watch' && suppressedKey) setSuppressedKey(null);
  }, [routeName, suppressedKey, setSuppressedKey]);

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
      if (item.kind === 'youtube') ytRef.current?.pause();
      else hostedRef.current?.pause();
    }, 2500);
    return () => clearInterval(t);
  }, [barHidden, item, mode]);

  // Dock position writer (fix round 6, R5-7): while the dock
  // plays, note the position every 5 s so a full page load can
  // restore the dock where the listener actually was.
  React.useEffect(() => {
    if (mode !== 'mini' || item?.kind !== 'youtube' || !playing) return;
    const t = setInterval(() => {
      const seconds = ytRef.current?.getCurrentTime();
      if (seconds != null && seconds > 1) persistDockPosition(seconds);
    }, 5000);
    return () => clearInterval(t);
  }, [mode, item?.kind, item?.key, playing]);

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
      const reported = ytRef.current?.getCurrentTime();
      if (reported == null) return;
      const edge = deriveOffsetSeconds({
        scheduledStartAt: startedAt,
        durationSeconds: null,
        nowMs: serverClock.nowMs(),
      });
      if (reported > edge + 1.5) ytRef.current?.seekTo(edge);
    }, 1000);
    return () => clearInterval(t);
  }, [mode, item, sessionLiveKey]);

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
    if (item.kind === 'youtube') ytRef.current?.seekTo(target);
    else hostedRef.current?.seekTo(target);
  }, [mode, item, rescuePosition]);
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
  // A rescue player on the Watch screen has taken this item over:
  // the host mounts nothing for it and never park-pauses it.
  const suppressed = item != null && suppressedKey === item.key;
  const mountPlayer = item != null && !suppressed && (playerVisible || shownKey === item.key);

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
  const accumRef = useRef<{ key: string; ms: number }>({ key: '', ms: 0 });
  const localDoneRef = useRef<string | null>(null);
  const serverDoneRef = useRef<string | null>(null);
  useEffect(() => {
    if (!item || !playing) return;
    const key = item.key;
    if (accumRef.current.key !== key) accumRef.current = { key, ms: 0 };
    const ytId = item.youtubeVideoId;
    const rowId = item.videoRowId;
    const localPending = ytId != null && localDoneRef.current !== key;
    const serverPending = rowId != null && user != null && serverDoneRef.current !== key;
    if (!localPending && !serverPending) return;
    let last = Date.now();
    const iv = setInterval(() => {
      const now = Date.now();
      accumRef.current.ms += now - last;
      last = now;
      if (accumRef.current.ms < 5000) return;
      clearInterval(iv);
      if (ytId && localDoneRef.current !== key) {
        localDoneRef.current = key;
        void recordLocalWatch({
          youtubeVideoId: ytId,
          videoRowId: rowId,
          channelTitle: item.channelLine || null,
          title: item.title,
          thumbnailUrl: item.thumbnailUrl,
          durationSeconds: null,
        }).catch(() => undefined);
      }
      if (rowId && user && serverDoneRef.current !== key) {
        serverDoneRef.current = key;
        void recordWatchHistory(user.id, rowId, item.channelLine || null).catch(() => undefined);
      }
    }, 500);
    return () => clearInterval(iv);
  }, [item, playing, user]);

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
      if (item.kind === 'youtube') ytRef.current?.pause();
      else hostedRef.current?.pause();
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
    // A rescue player owns this item on the Watch screen — visible
    // there, so nothing here may pause it.
    if (suppressed) return;
    // On the Watch route the player belongs to that screen — its
    // slot may still be measuring, and the screen's own unmount
    // changes the route (which re-runs this effect). Never pause
    // while Watch owns the screen.
    if (isWatchRoute) return;
    const t = setTimeout(() => {
      if (!visibleRef.current) pauseNow();
    }, 900);
    return () => clearTimeout(t);
  }, [playerVisible, mode, item, itemKind, setPlaying, barHidden, isWatchRoute, suppressed]);
  const bottomOffset = layout.bottomNavHeight + Math.max(insets.bottom, 12) + 8;

  // The empty return — AFTER every hook above (see the hooks-first
  // note at the top of this component).
  if (!item || mode === 'closed') return null;

  const togglePlay = () => {
    if (item.kind === 'youtube') {
      if (playing) ytRef.current?.pause();
      else ytRef.current?.play();
    } else {
      if (playing) hostedRef.current?.pause();
      else hostedRef.current?.play();
    }
    // Native YouTube reports no state back; follow the command so
    // the icon stays truthful to what the bar last asked for. Web
    // corrects this immediately with the embed's real state.
    setPlaying(!playing);
  };

  const expandToWatch = () => {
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
    navigationRef.current?.navigate('Watch', {
      videoRowId: item.videoRowId ?? undefined,
      youtubeVideoId: item.youtubeVideoId ?? undefined,
    });
  };

  // Player placement ------------------------------------------------
  let playerStyle: ViewStyle;
  if (fullVisible && slotRect) {
    playerStyle = {
      position: 'absolute',
      left: slotRect.x,
      top: slotRect.y,
      width: slotRect.width,
      height: slotRect.height,
      // Belt-and-braces clip at the slot itself: nothing the player
      // renders may ever paint over the sheet below it.
      overflow: 'hidden',
      // Drag-down-to-minimize: the shared drag value moves (and
      // shrinks) the player with the finger. At rest it is the
      // identity transform, so the slot geometry is untouched.
      transform: [{ translateY: minimizeDragTranslateY }, { scale: minimizeDragScale }],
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
  } else if (miniCardVisible || bridgeYouTubeVisible) {
    // The YouTube mini sits in the left of the mini DOCK, rebuilt
    // slim like YouTube's own miniplayer (user's phone finding,
    // 28 Nov 2026: the 200-wide window in a 129-tall strip read as
    // a big chunky box with black bars and a heavy shadow). The
    // window is now a compact 104×59; the embed stage inside keeps
    // its 200×113 layout and is scaled to fill the window exactly
    // (see miniStage), so the picture is edge-to-edge 16:9 with
    // nothing laid over it. The dock beside it carries the title
    // and the play/pause + close controls.
    playerStyle = {
      position: 'absolute',
      left: 8,
      // The strip spans [bottomOffset - 8, +64]; centre the
      // 59-tall window inside it.
      bottom: bottomOffset - 5,
      width: 104,
      height: 59,
      borderRadius: 6,
      overflow: 'hidden',
      backgroundColor: '#000000',
    };
  } else {
    // Parked: YouTube embed keeps its ≥200-tall viewport (356×200
    // at 16:9), mounted and playing, far off-screen. Also used for
    // 'full' before the Watch slot has measured.
    playerStyle = {
      position: 'absolute',
      left: -2000,
      top: 0,
      width: 356,
      height: 200,
      overflow: 'hidden',
    };
  }

  return (
    <>
      {miniCardVisible ? (
        <View style={[styles.miniDock, { bottom: bottomOffset - 8 }]}>
          <View style={styles.miniDockSpacer} />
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
              {item.channelLine}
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
        </View>
      ) : null}
      <Animated.View
        style={playerStyle}
        pointerEvents={playerVisible ? 'auto' : 'none'}
        {...(hostedMiniVisible ? miniPan.panHandlers : {})}
        {...(fullVisible && Platform.OS !== 'web' ? fullDragPan.panHandlers : {})}
      >
        <View
          style={miniCardVisible ? styles.miniStage : styles.stageFill}
          pointerEvents={fullVisible && fullDragging ? 'none' : 'auto'}
        >
          {mountPlayer && item.kind === 'youtube' && item.youtubeVideoId ? (
            <YouTubePlayer
              key={item.key}
              ref={ytRef}
              youtubeVideoId={item.youtubeVideoId}
              autoplay={
                // Rescue hand-back (fix round 6, R5-1): when this
                // mount inherits a rescue player's position, it
                // also inherits its play state — a video the user
                // had PAUSED in the rescue must not auto-start in
                // the dock just because the autoplay preference is
                // on. The player captures this once at mount, so
                // later state changes do not rebuild the embed.
                rescuePosition && rescuePosition.key === item.key ? playing : autoplayEnabled
              }
              onPlayingChange={setPlaying}
              onReady={() => {
                setFullReadyKey(item.key);
                const st = usePlaybackStore.getState();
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
                // Rescue hand-back: if the Watch screen's rescue
                // player left a position for this item, continue
                // from there instead of restarting (fix round 4
                // follow-up — the fresh instance otherwise begins
                // at 0 / jumps a live stream to the edge).
                const rp = st.rescuePosition;
                if (rp && rp.key === item.key && rp.seconds > 1) {
                  ytRef.current?.seekTo(rp.seconds);
                }
                if (rp) st.setRescuePosition(null);
              }}
            />
          ) : mountPlayer && item.kind === 'hosted' && item.videoRowId ? (
            <HostedWatchPlayer
              key={item.key}
              ref={hostedRef}
              videoId={item.videoRowId}
              thumbnailUrl={item.thumbnailUrl}
              // Docked session (29 Nov 2026): continue at the
              // session's position — the derived live offset for a
              // still-live session, the handed-off position for a
              // completed one — never a restart from 0.
              startSeconds={
                item.sessionId && item.sessionStartedAt
                  ? item.sessionLive
                    ? deriveOffsetSeconds({
                        scheduledStartAt: item.sessionStartedAt,
                        durationSeconds: null,
                        nowMs: serverClock.nowMs(),
                      })
                    : rescuePosition?.key === item.key
                      ? rescuePosition.seconds
                      : undefined
                  : undefined
              }
              autoplay={autoplayEnabled}
              mini={mode === 'mini'}
              onPlayingChange={setPlaying}
              onReady={() => {
                setHostedReadyKey(item.key);
                setFullReadyKey(item.key);
              }}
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
        {miniCardVisible ? (
          // The card body expands (the dock beside it carries the
          // title and the transport/close controls — nothing rides
          // on the picture any more, fix round 4 #20).
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={expandToWatch}
            accessibilityRole="button"
            accessibilityLabel="Expand player"
          />
        ) : null}
        {fullVisible && Platform.OS === 'web' && fullReadyKey === item.key ? (
          // Web drag-capture layer (see the responder note at the
          // top of this component): covers the player's top zone;
          // the embed's bottom control strip stays directly
          // tappable, and a tap on the layer toggles play/pause.
          <View style={styles.dragLayer} {...fullDragWebPan.panHandlers} />
        ) : null}
      </Animated.View>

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
    // Mini stage (dock rebuild, 28 Nov 2026): the embed keeps its
    // 200×113 layout — its player UI needs that viewport — and the
    // stage is scaled by 104/200 about its centre so the rendered
    // picture fills the slim 104×59 dock window edge-to-edge. The
    // negative margins centre the unscaled stage on the window, so
    // the centre-scale lands exactly on the window's box. (Fix
    // round 6's square-stage lesson stands: the stage itself is
    // still the 16:9 box, never a square.)
    miniStage: {
      width: 200,
      height: 113,
      marginLeft: -48,
      marginTop: -27,
      transform: [{ scale: 0.52 }],
    },
    stageFill: { flex: 1 },
    // Web drag-capture layer over the full player: top zone only,
    // so the embed's bottom control strip (seek, play/pause,
    // fullscreen) keeps receiving its own taps.
    dragLayer: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: '72%',
    },
    // The mini dock: a slim 64-tall strip docked above the bottom
    // nav, YouTube-miniplayer style — spacer where the player
    // window sits, then the title/channel, then real buttons
    // beside the picture. No shadow/elevation (the user's "black
    // shadow" complaint); a hairline top border is the only edge.
    miniDock: {
      position: 'absolute',
      left: 0,
      right: 0,
      height: 64,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 8,
      gap: 8,
      backgroundColor: colors.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    miniDockSpacer: { width: 104, height: 59 },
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
