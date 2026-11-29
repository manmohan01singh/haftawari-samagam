import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useIsFocused } from '@react-navigation/native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
} from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { EmptyState } from '../../components/common/EmptyState';
import { LinkedText } from '../../components/common/LinkedText';
import { Toast, useToast } from '../../components/common/Toast';
import { shareContent, shareFeedback } from '../../lib/share';
import { sessionShareUrl } from '../../navigation/linking';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader, BackButton } from '../../components/layout/StackHeader';
import { ChatPreviewCard, SessionChat } from '../../features/chat/components';
import {
  joinPresence,
  leavePresence,
  type PresenceHandle,
} from '../../features/presence/presenceService';
import { useOfficialChannel } from '../../features/channel';
import { formatCount } from '../../lib/format';
import { formatClock } from '../../features/library/format';
import { SessionStatusBadge } from '../../features/sessions/components/SessionStatusBadge';
import {
  HostedPlayer,
  type HostedPlayerHandle,
} from '../../components/video/HostedPlayer';
import {
  getSessionPlayer,
  onSessionPlayerPlaying,
  onSessionPlayerReady,
  onSessionPlayerTime,
} from '../../features/playback/playerBridge';
import {
  fetchHostedPlaybackUrl,
  HostedNotConfiguredError,
  reportVideoDurationIfMissing,
} from '../../features/hosted/hostedService';
import {
  formatCountdown,
  formatSessionDateTime,
  formatStartedAgo,
  formatStreamedAgo,
} from '../../features/sessions/format';
import { updateSessionTitle } from '../../features/admin/adminService';
import { useServerClock } from '../../features/sessions/hooks/useServerClock';
import { serverClock } from '../../features/sessions/serverClock';
import {
  getCurrentSessionUser,
  getJoinedParticipantCount,
  getMyParticipantState,
  getSessionWithVideo,
  joinSession,
  leaveSession,
  subscribeToParticipants,
  subscribeToSession,
  unsubscribe,
  type SessionWithVideo,
} from '../../features/sessions/sessionService';
import {
  deriveOffsetSeconds,
  deriveStatus,
  isControlPaused,
  sessionControlOf,
} from '../../features/sessions/stateMachine';
import { usePlaybackStore, type PlaybackItem } from '../../features/playback/playbackStore';
import { isSupabaseConfigured } from '../../lib/supabase';
import {
  layout,
  nativeApp,
  radii,
  spacing,
  typography,
  useTheme,
  type ThemeColors,
} from '../../theme';
import type { RootStackParamList } from '../../navigation/types';

type Props = NativeStackScreenProps<RootStackParamList, 'SessionWatch'>;

/** Drift (seconds) tolerated before the player is re-seeked to the session position. */
const DRIFT_TOLERANCE_SECONDS = 5;
/**
 * Hosted (native) players seek precisely, so hosted sessions use the
 * tighter rule from the dual-source plan: check every 10 s, correct
 * at > 1.5 s. The YouTube embed keeps the looser rule above — its
 * seeks and time reports are not precise enough for 1.5 s.
 */
const HOSTED_DRIFT_TOLERANCE_SECONDS = 1.5;
const HOSTED_DRIFT_CHECK_MS = 2_000;
/**
 * Live-edge lock for the YouTube embed (user finding, 28 Nov 2026:
 * in a session the viewer could seek PAST the live edge, which a
 * real live player never allows). The embed's own seek bar cannot
 * be capped from outside, so the app enforces the cap itself: every
 * second the reported position is compared with the session's live
 * edge, and anything beyond edge + tolerance is seeked straight
 * back to the edge — one check, no strikes, it is a hard cap, not
 * drift. Seeking BEHIND the edge stays allowed (live DVR): once the
 * viewer is further behind than the threshold they count as
 * intentionally behind, drift correction leaves them alone, and the
 * Sync pill is how they return to the edge.
 */
const EMBED_EDGE_CHECK_MS = 1_000;
const EMBED_EDGE_TOLERANCE_SECONDS = 1.5;
const EMBED_BEHIND_THRESHOLD_SECONDS = 3;

/**
 * Synchronized Samagam watch screen.
 *
 * Everyone watches the same prerecorded recording at the same position:
 * the position is DERIVED from the scheduled start + server clock, the
 * official YouTube embed starts at that offset (late joiners included),
 * the player's reported time is drift-checked against the derived
 * offset, and foreground/reconnect re-syncs the clock and re-seeks.
 *
 * The session is labelled UPCOMING / NOW PLAYING / COMPLETED — never
 * "LIVE": it is a scheduled group playback of a recording, not a newly
 * originated live broadcast.
 */
export function SessionWatchScreen({ route, navigation }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { sessionId } = route.params;
  // 5s tick (not the 1s default): this screen's labels are
  // minute-granularity and drift correction reads serverClock
  // directly, so a 1s tick only bought 5x whole-screen re-renders.
  const { nowMs } = useServerClock(5_000);

  const [item, setItem] = useState<SessionWithVideo | null>(null);
  // When the backend is not configured there is nothing to load.
  const [loading, setLoading] = useState(isSupabaseConfigured);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<{
    userId: string;
    displayName: string | null;
    isAdmin: boolean;
  } | null>(null);
  // Admin title edit (user, 29 Nov 2026): the title under the player
  // must be changeable by the admin's own hand, right where it is
  // read — not only buried in Admin → Sessions. Writes sessions.title
  // via the same service the admin screen uses.
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleSaving, setTitleSaving] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [joined, setJoined] = useState(false);
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinedCount, setJoinedCount] = useState<number | null>(null);
  // Channel identity for the sheet's channel row (YouTube-live
  // parity, user request 27 Nov): catalogue sessions belong to the
  // official channel — the same source Watch uses for archive rows.
  const officialChannel = useOfficialChannel();
  const [presenceCount, setPresenceCount] = useState<number | null>(null);
  const [playerReady, setPlayerReady] = useState(false);
  // Join gate (live-join repair, 29 Nov 2026): the embed's ONLY
  // reliable start position is the ?start= baked into its src at
  // mount — postMessage seekTo proved unreliable in the field
  // (the Sync button itself failed to move the player). So a NOW
  // PLAYING player opens only once the session is loaded and the
  // server clock has settled (joinReady), and a forced sync far
  // from the target remounts the player (the store item's
  // playerEpoch, see seekToSessionPosition) with a fresh ?start=.
  // Since the seamless-player fix the player itself is the root
  // PlaybackHost's single instance — this screen owns the slot it
  // covers and drives it through playerBridge.
  const [joinReady, setJoinReady] = useState(false);
  // NOTE (UX perf pass): this screen passes the live offsetSeconds as
  // the embed's startSeconds, which changes on every clock tick. The
  // embed components freeze that value at mount (see YouTubeEmbed),
  // so the iframe/WebView source never changes after first render —
  // ongoing sync is the drift-correction seek's job, not the src's.
  const [chatOpen, setChatOpen] = useState(false);
  // The description is NOT always open (user, 28 Nov 2026): it
  // opens only when the title is tapped; otherwise the live chat
  // owns the space below the player.
  const [descOpen, setDescOpen] = useState(false);
  const { toast, showToast } = useToast();

  // Share (Phase 13): the link is THIS app's deep link for this
  // session (…/session/<id>), so sangat who tap it land in the app
  // on this Samagam — never a youtube.com URL. The shared title is
  // the session's own title (admin-set, else the recording's).
  const onShareSession = useCallback(() => {
    const shareTitle = item?.session.title ?? item?.video?.title ?? 'Samagam';
    void shareContent(shareTitle, sessionShareUrl(sessionId)).then((outcome) => {
      const feedback = shareFeedback(outcome);
      if (feedback) showToast(feedback);
    });
  }, [item, sessionId, showToast]);

  const hostedRef = useRef<HostedPlayerHandle>(null);
  // The YouTube surface's player lives in PlaybackHost now; this
  // screen reaches it through playerBridge under the item key
  // (the video's YouTube id — the same key dockSession always
  // used). itemKeyRef keeps the current key available to the
  // stable callbacks below.
  const itemKeyRef = useRef<string | null>(null);
  // Hosted sessions mint their signed playback URL per video (member
  // session required — the r2-playback function rejects anonymous
  // callers, unlike the public YouTube embed).
  const [hostedPlayback, setHostedPlayback] = useState<
    | { videoId: string; kind: 'ready'; url: string }
    | { videoId: string; kind: 'error'; message: string }
    | null
  >(null);
  const playerTimeRef = useRef<number | null>(null);
  // Which session the one-time initial join sync (below) has run for.
  const initialSyncForRef = useRef<string | null>(null);
  const presenceChannelRef = useRef<PresenceHandle | null>(null);

  const session = item?.session ?? null;
  const video = item?.video ?? null;
  const durationSeconds = video?.duration_seconds ?? null;
  const isHosted = (video?.source ?? 'youtube') === 'hosted';
  // Unified seek/play dispatch: session sync talks to whichever
  // player is mounted for this video's source.
  const activeSeekTo = (seconds: number) => {
    // Whichever player is actually mounted wins — this also covers
    // the completed-session guest fallback, where a hosted video's
    // YouTube embed is what is on screen. The hosted player is
    // still in-screen; the YouTube player is PlaybackHost's single
    // instance, reached through the bridge.
    if (hostedRef.current) hostedRef.current.seekTo(seconds);
    else if (itemKeyRef.current) getSessionPlayer(itemKeyRef.current)?.seekTo(seconds);
  };
  const activePlay = () => {
    if (hostedRef.current) hostedRef.current.play();
    else if (itemKeyRef.current) getSessionPlayer(itemKeyRef.current)?.play();
  };
  const activePause = () => {
    if (hostedRef.current) hostedRef.current.pause();
    else if (itemKeyRef.current) getSessionPlayer(itemKeyRef.current)?.pause();
  };
  // Ref-stable transport for the live bar's scrub handlers: the
  // scrub handlers are plain responder props, and the dispatcher
  // they call is re-created per render — the ref (kept current by
  // an effect) lets the handlers always reach the latest one.
  const transportRef = useRef({ seek: activeSeekTo });
  useEffect(() => {
    transportRef.current = { seek: activeSeekTo };
  });

  // Admin live control (Phase 6 §C, migration 0015): the control
  // columns are consumed ONLY for hosted sessions — the YouTube
  // embed path ignores them entirely, by design, so an embed
  // session's derivation stays byte-for-byte what it was. Null
  // until an admin first pauses/seeks (and on every row fetched
  // before 0015 is applied).
  const control = useMemo(
    () => (isHosted && session ? sessionControlOf(session) : null),
    [isHosted, session],
  );

  const status = useMemo(() => {
    if (!session) return null;
    return deriveStatus({
      storedStatus: session.status,
      scheduledStartAt: session.scheduled_start_at,
      scheduledEndAt: session.scheduled_end_at,
      durationSeconds,
      nowMs,
      control,
    });
  }, [session, durationSeconds, nowMs, control]);

  const offsetSeconds = useMemo(() => {
    if (!session) return 0;
    return deriveOffsetSeconds({
      scheduledStartAt: session.scheduled_start_at,
      durationSeconds,
      nowMs,
      control,
    });
  }, [session, durationSeconds, nowMs, control]);

  // Paused is a derived flag BESIDE the status, never a status of
  // its own: the session is still NOW PLAYING (its broadcast window
  // is honestly extended by the pause), only the recording is held.
  const sessionPaused = status === 'now_playing' && isControlPaused(control);

  // ── Dock on leave (user fault report, 29 Nov 2026: "Sessions da
  // mini player v nhi a") ────────────────────────────────────────
  // While WATCHING, this screen keeps the session logic (presence,
  // chat, group sync). On LEAVE the playback continues in the
  // persistent dock as a session item, and the dock's expand
  // returns here, to the session, not to the plain Watch page.
  //
  // YouTube source (seamless-player fix): the player NEVER changes
  // hands — the surface effect below already opened this session
  // in the host, so docking is only a minimize: the same instance
  // shrinks into the dock at whatever position it holds (a live
  // session's edge is policed by the host from the schedule; a
  // completed session simply keeps playing from where the viewer
  // is). Only a leave that raced ahead of the surface open (still
  // loading / join gate) opens the item here, as the old hand-off
  // did. Hosted source keeps the position hand-off: its in-screen
  // player is a different component from the host's (see the fix
  // report), so a COMPLETED session hands over where this viewer
  // actually is, and a NOW PLAYING one lets the host re-derive
  // the synced offset from the schedule at mount.
  const dockSession = useCallback(() => {
    if (!session || !video) return;
    const live = status === 'now_playing';
    const done = status === 'completed';
    if (!live && !done) return;
    const guestFallback = done && isHosted && !user && video.youtube_video_id != null;
    const useHostedPlayer = isHosted && !guestFallback;
    const playerMounted = useHostedPlayer
      ? hostedPlayback?.videoId === video.id && hostedPlayback.kind === 'ready'
      : video.youtube_video_id != null;
    if (!playerMounted) return;
    const key = video.youtube_video_id ?? `row:${video.id}`;
    const st = usePlaybackStore.getState();
    if (!useHostedPlayer) {
      if (st.item?.sessionId === sessionId && st.item?.key === key) {
        // The one instance is already this session's player: a
        // stale hand-back for the same key must not linger (a
        // future fresh mount would read it as a position/autoplay
        // source), then simply shrink to the dock.
        if (st.rescuePosition?.key === key) st.setRescuePosition(null);
        st.minimize();
        return;
      }
      const item: PlaybackItem = {
        key,
        kind: 'youtube',
        youtubeVideoId: video.youtube_video_id ?? null,
        videoRowId: video.id,
        title: session.title?.trim() || video.title?.trim() || 'Samagam',
        channelLine: officialChannel?.title ?? '',
        thumbnailUrl:
          video.thumbnail_url ??
          (video.youtube_video_id
            ? `https://i.ytimg.com/vi/${video.youtube_video_id}/hqdefault.jpg`
            : null),
        sessionId,
        sessionStartedAt: session.scheduled_start_at,
        sessionLive: live,
        startSeconds: live ? offsetSeconds : (playerTimeRef.current ?? 0),
        hideControls: live,
        playerEpoch: 0,
      };
      st.open(item);
      st.minimize();
      return;
    }
    const item: PlaybackItem = {
      key,
      kind: 'hosted',
      youtubeVideoId: video.youtube_video_id ?? null,
      videoRowId: video.id,
      title: session.title?.trim() || video.title?.trim() || 'Samagam',
      channelLine: officialChannel?.title ?? '',
      thumbnailUrl:
        video.thumbnail_url ??
        (video.youtube_video_id
          ? `https://i.ytimg.com/vi/${video.youtube_video_id}/hqdefault.jpg`
          : null),
      sessionId,
      sessionStartedAt: session.scheduled_start_at,
      sessionLive: live,
    };
    if (!live) {
      const pos = playerTimeRef.current;
      if (pos != null && pos > 1) st.setRescuePosition({ key, seconds: pos });
      else if (st.rescuePosition?.key === key) st.setRescuePosition(null);
    } else if (st.rescuePosition?.key === key) {
      // A live dock derives its position from the schedule; a
      // stale hand-back for the same video must not linger (it
      // would also flip the dock mount's autoplay source).
      st.setRescuePosition(null);
    }
    st.open(item);
    st.minimize();
  }, [session, video, status, isHosted, user, hostedPlayback, officialChannel, sessionId, offsetSeconds]);

  // ── Seamless surface (seamless-player fix, 29 Nov 2026) ───────
  // A YouTube session's player is PlaybackHost's single instance:
  // this screen owns the session logic and a measured slot, and
  // drives the instance through playerBridge. Docking/expanding
  // are then geometry changes of one element — the reload
  // hand-off between an in-screen embed and the host's player is
  // gone. (Hosted sessions keep their in-screen player; see
  // dockSession.)
  const itemKey = video ? (video.youtube_video_id ?? `row:${video.id}`) : null;
  useEffect(() => {
    itemKeyRef.current = itemKey;
  }, [itemKey]);
  // The completed-session guest fallback plays the video's YouTube
  // copy — that surface is YouTube-driven too (same predicate the
  // render uses for its player branch).
  const guestFallbackNow =
    status === 'completed' && isHosted && !user && video?.youtube_video_id != null;
  const youtubeDriven = !isHosted || guestFallbackNow;
  const offsetRef = useRef(0);
  useEffect(() => {
    offsetRef.current = offsetSeconds;
  }, [offsetSeconds]);
  const isFocused = useIsFocused();
  const slotRef = useRef<React.ElementRef<typeof View>>(null);

  // This screen's session is the host's active session surface
  // while it exists (the host matches it against the item's
  // sessionId before rendering full over the slot).
  useEffect(() => {
    usePlaybackStore.getState().setActiveSessionId(sessionId);
    return () => usePlaybackStore.getState().setActiveSessionId(null);
  }, [sessionId]);

  // The live bar's transport state for the embed surface: driven
  // by the embed's own reported state through the bridge below,
  // never a guess. (Declared here, ahead of the subscription —
  // the live-bar section further down only consumes it.)
  const [embedPlaying, setEmbedPlaying] = useState(true);
  // Bridge subscriptions: the host instance's reports become this
  // screen's player state — the ready gate, the position ref the
  // live bar and drift checks read, and the live bar's transport
  // state. Subscribing catches up instantly when returning from
  // the dock: the instance never unmounted, so the bridge replays
  // its last ready/playing from memory.
  useEffect(() => {
    if (!itemKey || !youtubeDriven) return;
    const offTime = onSessionPlayerTime(itemKey, (seconds) => {
      playerTimeRef.current = seconds;
    });
    const offReady = onSessionPlayerReady(itemKey, () => setPlayerReady(true));
    const offPlaying = onSessionPlayerPlaying(itemKey, (playing) =>
      setEmbedPlaying(playing),
    );
    return () => {
      offTime();
      offReady();
      offPlaying();
    };
  }, [itemKey, youtubeDriven]);

  // Surface open: hand the session to the host in full mode. The
  // gate is exactly where the in-screen embed's mount used to be:
  // NOW PLAYING waits for joinReady so the frozen ?start= is the
  // true live offset; COMPLETED opens at once, from 0, with the
  // default controls. While the store already holds THIS session's
  // item the effect is a no-op — returning from the dock
  // re-attaches to the warm instance, no open and no remount.
  useEffect(() => {
    if (!session || !video || !itemKey || !youtubeDriven) return;
    if (status !== 'now_playing' && status !== 'completed') return;
    if (status === 'now_playing' && !joinReady) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key === itemKey && st.item?.sessionId === sessionId) {
      if (st.mode === 'mini') st.expand();
      return;
    }
    const live = status === 'now_playing';
    st.open({
      key: itemKey,
      kind: 'youtube',
      youtubeVideoId: video.youtube_video_id ?? null,
      videoRowId: video.id,
      title: session.title?.trim() || video.title?.trim() || 'Samagam',
      channelLine: officialChannel?.title ?? '',
      thumbnailUrl:
        video.thumbnail_url ??
        (video.youtube_video_id
          ? `https://i.ytimg.com/vi/${video.youtube_video_id}/hqdefault.jpg`
          : null),
      sessionId,
      sessionStartedAt: session.scheduled_start_at,
      sessionLive: live,
      startSeconds: live ? offsetRef.current : 0,
      hideControls: live,
      playerEpoch: 0,
    });
  }, [session, video, itemKey, youtubeDriven, status, joinReady, sessionId, officialChannel]);

  // Live → completed while watching: the presentation flips with
  // the Samagam (chromeless live → replay with controls, from 0).
  // This is the ONE deliberate remount left in the model — it
  // mirrors the old in-screen key change ('playing' → 'replay')
  // and happens when the live event itself ends, never on a
  // dock/expand.
  useEffect(() => {
    if (!itemKey) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key !== itemKey || st.item?.sessionId !== sessionId) return;
    if (status === 'completed' && st.item.sessionLive) {
      st.updateItem({
        sessionLive: false,
        hideControls: false,
        startSeconds: 0,
        playerEpoch: (st.item.playerEpoch ?? 0) + 1,
      });
      playerTimeRef.current = 0;
    }
  }, [status, itemKey, sessionId]);

  // → LIVE presentation repair (user screenshot, 29 Nov 2026: a
  // NOW PLAYING session showed the embed's native seek bar and
  // its total duration, "1:45:36 / 3:00:35"). The surface-open
  // effect above TRUSTS an already-held item for this session —
  // a dock return, or a dock restored from storage on a fresh
  // page load — and never re-opens it, so an item whose
  // presentation flags are stale (a persisted dock written by an
  // older build, an item opened before the status settled) kept
  // controls=1 for the whole watch: the embed freezes
  // hideControls into its src at mount and nothing remounted it.
  // When the session IS live and the held item does not say so,
  // patch the presentation and bump the epoch — the same one
  // deliberate remount the flip above uses — landing at the
  // current live offset. This also covers a page held open across
  // the upcoming→live flip whenever an item already exists; a
  // fresh open needs no repair (the open effect sets the flags
  // itself) and a correctly-flagged item is left untouched, so
  // dock/expand stay remount-free exactly as before.
  useEffect(() => {
    if (!itemKey) return;
    if (status !== 'now_playing') return;
    const st = usePlaybackStore.getState();
    if (st.item?.key !== itemKey || st.item?.sessionId !== sessionId) return;
    if (st.item.sessionLive && st.item.hideControls) return;
    st.updateItem({
      sessionLive: true,
      hideControls: true,
      startSeconds: offsetRef.current,
      playerEpoch: (st.item.playerEpoch ?? 0) + 1,
    });
  }, [status, itemKey, sessionId]);

  // Slot measurement (mirrors WatchScreen): the host positions
  // its player exactly over this screen's player box.
  const measureSlot = useCallback(() => {
    const key = itemKeyRef.current;
    if (!key) return;
    slotRef.current?.measureInWindow((x, y, width, height) => {
      if (width > 0) usePlaybackStore.getState().setSlotRect({ key, x, y, width, height });
    });
  }, []);
  useEffect(() => {
    if (!isFocused) return;
    measureSlot();
    const t = setTimeout(measureSlot, 400);
    return () => clearTimeout(t);
  }, [isFocused, measureSlot]);
  // Re-measure when the store's open() lands without a rect for
  // this item (the slow-phone order WatchScreen's fix round 6
  // documented) so the host covers the slot promptly.
  const storeItemKey = usePlaybackStore((s) => s.item?.key ?? null);
  const storeRectKey = usePlaybackStore((s) => s.slotRect?.key ?? null);
  useEffect(() => {
    if (!isFocused) return;
    if (!itemKey || storeItemKey !== itemKey || storeRectKey === itemKey) return;
    measureSlot();
    const t = setTimeout(measureSlot, 300);
    return () => clearTimeout(t);
  }, [isFocused, itemKey, storeItemKey, storeRectKey, measureSlot]);

  // Forced-sync remount (field-proven path, kept): when a forced
  // sync is far from the target, a postMessage seek is not trusted
  // — the host remounts its instance under a bumped epoch with
  // ?start= set to the target.
  const remountEmbedAt = useCallback((target: number) => {
    const key = itemKeyRef.current;
    if (!key) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key !== key) return;
    st.updateItem({
      startSeconds: target,
      playerEpoch: (st.item.playerEpoch ?? 0) + 1,
    });
  }, []);

  const refreshJoinedCount = useCallback(async () => {
    try {
      setJoinedCount(await getJoinedParticipantCount(sessionId));
    } catch {
      // Count is informational; a failed refresh must not break playback.
    }
  }, [sessionId]);

  // ── Load session + subscribe to its row and roster ──────────────────
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let cancelled = false;
    (async () => {
      try {
        const [loaded, me] = await Promise.all([
          getSessionWithVideo(sessionId),
          getCurrentSessionUser().catch(() => null),
        ]);
        if (cancelled) return;
        setItem(loaded);
        setUser(me);
        if (!loaded) setError('This Samagam could not be found.');
        if (me) {
          // Open in the user's REAL roster state, not always "not joined".
          const myState = await getMyParticipantState(sessionId, me.userId).catch(() => null);
          if (!cancelled && myState) setJoined(myState === 'joined');
        }
        void refreshJoinedCount();
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Could not load this Samagam.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    const sessionChannel = subscribeToSession(sessionId, (updated) => {
      setItem((prev) =>
        prev ? { ...prev, session: updated } : { session: updated, video: null },
      );
    });
    const rosterChannel = subscribeToParticipants(sessionId, () => {
      void refreshJoinedCount();
    });
    return () => {
      cancelled = true;
      void unsubscribe(sessionChannel);
      void unsubscribe(rosterChannel);
    };
  }, [sessionId, refreshJoinedCount]);

  // ── Presence: REAL count of EVERYONE in this session room ──────
  // Deps are the stable userId/displayName, NOT the user object
  // (perf3): AuthContext rebuilds that object on profile sync/retry,
  // and depending on it tore down + re-created the realtime channel
  // (websocket churn + count flicker) on every rebuild.
  // Guests count too (user, 28 Nov 2026): opening the Samagam is
  // what puts you in the watching count — nobody should have to tap
  // Join first. A guest tracks under an ephemeral per-visit id; a
  // member under their real user id (the effect re-runs and swaps
  // the key if they sign in mid-visit, so the count never doubles).
  const presenceUserId = user?.userId;
  const presenceDisplayName = user?.displayName;
  const [guestPresenceId] = useState(
    () => `guest-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`,
  );
  useEffect(() => {
    // A finished or cancelled session has no live room (N8): do
    // not join presence for it at all — the viewer themselves
    // would otherwise become a phantom "1 here now" on a recording
    // that ended hours ago. Status is null until the session
    // loads; the effect re-runs when it resolves.
    if (status === 'completed' || status === 'cancelled') {
      // Via a promise callback, matching the codebase's
      // no-sync-setState-in-effect pattern.
      void Promise.resolve().then(() => setPresenceCount(null));
      return;
    }
    const handle = joinPresence(
      sessionId,
      {
        userId: presenceUserId ?? guestPresenceId,
        displayName: presenceDisplayName ?? '',
        onlineAt: new Date().toISOString(),
      },
      (snapshot) => setPresenceCount(snapshot.participantCount),
    );
    presenceChannelRef.current = handle;
    return () => {
      presenceChannelRef.current = null;
      void leavePresence(handle);
    };
  }, [sessionId, presenceUserId, presenceDisplayName, guestPresenceId, status]);

  // ── Keep my participant row fresh while joined ──────────────────────
  useEffect(() => {
    if (!joined || !user) return;
    const heartbeat = setInterval(() => {
      void joinSession(sessionId, user.userId).catch(() => undefined);
    }, 60_000);
    return () => clearInterval(heartbeat);
  }, [joined, sessionId, user]);

  // ── Auto-join (user, 28 Nov 2026) ────────────────────────────────
  // Opening the Samagam IS joining it: a signed-in viewer is added
  // to the roster automatically, so the joined count moves and the
  // chat composer is simply THERE — no Join tap standing between
  // the sangat and the chat. The chat sheet keeps its own Join
  // button purely as a fallback if this call ever fails.
  const autoJoinTriedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user || joined || status == null || status === 'completed' || status === 'cancelled') return;
    const key = `${sessionId}:${user.userId}`;
    if (autoJoinTriedRef.current === key) return;
    autoJoinTriedRef.current = key;
    let active = true;
    void (async () => {
      try {
        await joinSession(sessionId, user.userId);
        if (active) {
          setJoined(true);
          void refreshJoinedCount();
        }
      } catch {
        // Silent by design: presence still counts the viewer, and
        // the chat sheet's Join button remains as the manual path.
        autoJoinTriedRef.current = null;
      }
    })();
    return () => {
      active = false;
    };
  }, [user, joined, status, sessionId, refreshJoinedCount]);

  // Viewer-scrubbed-back state (hosted live sessions): the viewer
  // may scrub back over the part already played; while they are
  // intentionally behind, drift correction and reconnect re-seeks
  // must NOT yank them forward — the LIVE pill in the player or the
  // Sync pill below is how they return to the group position.
  const [behindLive, setBehindLive] = useState(false);
  const behindLiveRef = useRef(false);
  useEffect(() => {
    behindLiveRef.current = behindLive;
  }, [behindLive]);
  // The live edge (seconds of the Samagam played so far), ticking
  // every 1 s while NOW PLAYING — the hosted player's seek cap and
  // the embed live bar's track end.
  const [liveEdge, setLiveEdge] = useState(0);
  // ── Live bar state (Phase 1, embed NOW PLAYING) ──────────────────
  // The embed now loads with controls=0, so the app draws the live
  // transport itself: play/pause (driven by the embed's own reported
  // state, never a guess — embedPlaying is declared with the bridge
  // subscriptions above and fed from there), an elapsed-only
  // position, and a scrubber whose track ENDS at the live edge —
  // the recording's total length exists nowhere on this screen
  // while the session is live.
  // The drag-down-on-the-video minimize gesture that lived here
  // was removed on the user's order (29 Nov 2026): docking now
  // happens ONLY via Back — the beforeRemove listener
  // (dock-on-leave, below) performs the dock, so the header back
  // and hardware back are the one path.
  // The live bar's ticking state (position, scrub, its own edge)
  // lives inside EmbedLiveBar below (deepest-audit fix): the
  // 500 ms position ticker and the 1 s edge ticker used to
  // re-render this ENTIRE screen — sheet, chat card, meta — twice
  // a second for the whole live session. The screen now re-renders
  // on real events only; the bar ticks itself.
  // Leaving NOW PLAYING (the Samagam ended) clears the behind state —
  // replay seeks the whole recording freely. Render-phase reset, the
  // React pattern for state that tracks another value.
  const [prevStatus, setPrevStatus] = useState(status);
  if (status !== prevStatus) {
    setPrevStatus(status);
    if (status !== 'now_playing') setBehindLive(false);
  }

  const seekToSessionPosition = useCallback((force = false) => {
    if (status !== 'now_playing') return;
    if (behindLiveRef.current && !force) return;
    const target = deriveOffsetSeconds({
      scheduledStartAt: session?.scheduled_start_at ?? '',
      durationSeconds,
      nowMs: serverClock.nowMs(),
      control,
    });
    if (force && !isHosted) {
      // Forced sync on the embed: if the player is far from the live
      // position, do not trust a postMessage seekTo (field-proven
      // unreliable) — remount the host's instance so its ?start= IS
      // the target.
      const reported = playerTimeRef.current;
      if (reported != null && Math.abs(target - reported) > 30) {
        remountEmbedAt(target);
        playerTimeRef.current = target;
        return;
      }
    }
    activeSeekTo(target);
    playerTimeRef.current = target;
    // activeSeekTo is re-created per render and dispatches on isHosted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, session, durationSeconds, isHosted, remountEmbedAt, control]);

  // ── Admin control changes are force-sync events (Phase 6 §C) ─────
  // The session row arrives over the realtime subscription the
  // screen already holds (sessions is in the realtime publication),
  // so a pause / resume / seek lands here as a control change. It is
  // applied IMMEDIATELY — one seek to the newly derived position —
  // not left for the drift corrector's two-strike cycle: a +120 s
  // admin seek must land now, and a pause must freeze every viewer
  // at the same frame. The same path covers the late joiner: a
  // session already paused when this screen mounted is paused here
  // as soon as its player is ready, at the frozen offset the
  // derivation already produced (startSeconds) — never at the
  // un-paused wall-clock position.
  const controlKey = control
    ? `${control.pausedAt ?? ''}|${control.accumulatedPauseSeconds}|${control.seekOffsetSeconds}`
    : '';
  const prevControlKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isHosted || status !== 'now_playing') return;
    const firstSighting = prevControlKeyRef.current === null;
    const changed = !firstSighting && prevControlKeyRef.current !== controlKey;
    prevControlKeyRef.current = controlKey;
    if (isControlPaused(control)) {
      if (playerReady) activePause();
      if (changed) seekToSessionPosition(true);
      return;
    }
    if (changed) {
      seekToSessionPosition(true);
      activePlay();
    }
    // activePause/activePlay/seekToSessionPosition dispatch on the
    // mounted player (isHosted) — the codebase pattern for these
    // transport closures.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlKey, control, status, isHosted, playerReady]);

  // ── Reconnect / foreground: re-sync clock (hook) + re-seek ──────────
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void serverClock.sync().then(() => seekToSessionPosition());
      }
    });
    // Web reconnect path: AppState does not fire for a network drop /
    // restore in the PWA, so the browser 'online' event re-syncs the
    // clock and re-seeks as well. Native reconnects surface through
    // AppState + the Realtime channels' own resubscription.
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const onOnline = () => {
        void serverClock.sync().then(() => seekToSessionPosition());
      };
      window.addEventListener('online', onOnline);
      return () => {
        sub.remove();
        window.removeEventListener('online', onOnline);
      };
    }
    return () => sub.remove();
  }, [seekToSessionPosition]);

  // ── Initial join sync ─────────────────────────────────────────────
  // The embed freezes startSeconds at mount; if it mounted before the
  // session/clock data landed it starts at 0:00 — and the live-edge
  // lock below reads that as "intentionally behind" within a second,
  // latching behindLive, which disables drift correction and blocks
  // the non-forced re-seek. The viewer is then stranded at the start
  // with the LIVE pill showing (field report, 29 Nov 2026: a phone
  // join played from 0:00 with "2:13:18 behind" while the session was
  // 2 h 13 min in). So: the moment the player is ready in a NOW
  // PLAYING session, force ONE seek to the derived live position —
  // before the lock can latch, regardless of the behind flag. Runs
  // once per session; a viewer who later scrubs back on purpose is
  // still treated as intentionally behind, exactly as before.
  useEffect(() => {
    if (status !== 'now_playing' || !playerReady) return;
    if (initialSyncForRef.current === sessionId) return;
    initialSyncForRef.current = sessionId;
    // Seek at once on the best clock already held — a failed or slow
    // clock sync must never strand the join — then seek once more
    // when the fresh sync settles, whichever way it settles.
    seekToSessionPosition(true);
    void serverClock.sync().then(
      () => seekToSessionPosition(true),
      () => seekToSessionPosition(true),
    );
  }, [status, playerReady, sessionId, seekToSessionPosition]);

  // ── Join gate ─────────────────────────────────────────────────────
  // Open once the first server-clock sync settles (either way), with
  // a hard 2.5 s cap so a slow network can never hold the player
  // hostage. Until it opens, a NOW PLAYING embed stays unmounted and
  // the poster shows — when it mounts, its ?start= is the true live
  // offset instead of whatever the clock said in the first paint.
  useEffect(() => {
    let cancelled = false;
    const open = () => {
      if (!cancelled) setJoinReady(true);
    };
    const timer = setTimeout(open, 2500);
    void serverClock.sync().then(open, open);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  // ── Live edge ticker (NOW PLAYING, hosted source) ────────────────
  // The hosted scrubber cap reads this state. The embed's live bar
  // derives its OWN edge inside EmbedLiveBar (deepest-audit fix),
  // so this ticker runs for hosted sessions only — embed sessions
  // no longer re-render the screen once a second for the edge.
  useEffect(() => {
    if (status !== 'now_playing' || !isHosted) return;
    const update = () =>
      setLiveEdge(
        deriveOffsetSeconds({
          scheduledStartAt: session?.scheduled_start_at ?? '',
          durationSeconds,
          nowMs: serverClock.nowMs(),
          control,
        }),
      );
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [status, session, durationSeconds, isHosted, control]);

  // ── Drift correction while playing ──────────────────────────────────
  useEffect(() => {
    // Suspended while an admin pause is open (Phase 6 §C): the group
    // position is frozen by derivation, and "correcting" a viewer
    // toward it would fight the hold — the force-sync effect above
    // owns every transition into and out of the pause.
    if (status !== 'now_playing' || !playerReady || behindLive || sessionPaused) return;
    const tolerance = isHosted ? HOSTED_DRIFT_TOLERANCE_SECONDS : DRIFT_TOLERANCE_SECONDS;
    const checkMs = isHosted ? HOSTED_DRIFT_CHECK_MS : 5000;
    // Seek only on SUSTAINED drift (deep-research finding, 28 Nov
    // 2026): a seek costs 200-800 ms of disruption, and a single
    // noisy time report must not trigger one — two consecutive
    // out-of-tolerance checks (2 s apart for hosted) confirm the
    // drift is real before correcting.
    let strikes = 0;
    const timer = setInterval(() => {
      const reported = playerTimeRef.current;
      if (reported == null) return;
      const target = deriveOffsetSeconds({
        scheduledStartAt: session?.scheduled_start_at ?? '',
        durationSeconds,
        nowMs: serverClock.nowMs(),
        control,
      });
      if (Math.abs(target - reported) > tolerance) {
        strikes += 1;
        if (strikes >= 2) {
          strikes = 0;
          activeSeekTo(target);
          playerTimeRef.current = target;
        }
      } else {
        strikes = 0;
      }
    }, checkMs);
    return () => clearInterval(timer);
    // activeSeekTo dispatches on isHosted (in deps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, playerReady, session, durationSeconds, isHosted, behindLive, sessionPaused, control]);

  // ── Live-edge lock (YouTube embed, NOW PLAYING) ────────────────────
  // The hosted player caps its own scrubber at the live edge; the
  // embed's cannot be capped, so the position is policed instead.
  // NOW PLAYING only — the plain Watch screen never runs this.
  useEffect(() => {
    if (status !== 'now_playing' || !playerReady || isHosted) return;
    const timer = setInterval(() => {
      // Do not judge "behind" before the initial join sync has run —
      // a cold-mounted player sits at 0 through no choice of the viewer.
      if (initialSyncForRef.current !== sessionId) return;
      const reported = playerTimeRef.current;
      if (reported == null) return;
      const edge = deriveOffsetSeconds({
        scheduledStartAt: session?.scheduled_start_at ?? '',
        durationSeconds,
        nowMs: serverClock.nowMs(),
      });
      if (reported > edge + EMBED_EDGE_TOLERANCE_SECONDS) {
        // Past the live edge — impossible in a real live player.
        // Snap straight back to the edge.
        activeSeekTo(edge);
        playerTimeRef.current = edge;
        return;
      }
      // Intentionally behind (DVR): mark it so the drift correction
      // above does not yank the viewer forward; the Sync pill (which
      // force-seeks) is the way back. Back near the edge clears it.
      if (!behindLiveRef.current && reported < edge - EMBED_BEHIND_THRESHOLD_SECONDS) {
        setBehindLive(true);
      } else if (behindLiveRef.current && reported >= edge - EMBED_BEHIND_THRESHOLD_SECONDS) {
        setBehindLive(false);
      }
    }, EMBED_EDGE_CHECK_MS);
    return () => clearInterval(timer);
    // activeSeekTo dispatches on isHosted (in deps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, playerReady, session, durationSeconds, isHosted]);

  // ── Hosted playback URL (signed, short-lived, members only) ───────
  useEffect(() => {
    if (!isHosted || !video) return;
    const videoId = video.id;
    let active = true;
    fetchHostedPlaybackUrl(videoId)
      .then((url) => {
        if (active) setHostedPlayback({ videoId, kind: 'ready', url });
      })
      .catch((e: unknown) => {
        if (!active) return;
        setHostedPlayback({
          videoId,
          kind: 'error',
          message:
            e instanceof HostedNotConfiguredError
              ? 'Hosted playback is not configured yet, so this Samagam cannot be played yet.'
              : e instanceof Error
                ? e.message
                : 'This Samagam is not available right now.',
        });
      });
    return () => {
      active = false;
    };
  }, [isHosted, video]);

  const handlePlayerReady = useCallback(() => setPlayerReady(true), []);
  const handleTimeUpdate = useCallback((seconds: number) => {
    playerTimeRef.current = seconds;
  }, []);

  const onToggleJoin = useCallback(async () => {
    if (!user || joinBusy) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      if (joined) {
        await leaveSession(sessionId, user.userId);
        setJoined(false);
      } else {
        await joinSession(sessionId, user.userId);
        setJoined(true);
      }
      void refreshJoinedCount();
    } catch (e) {
      // Failure keeps the previous state — and now SAYS so. Before this
      // the error was swallowed and the button silently did nothing,
      // which read as "the app is stuck".
      setJoinError(
        e instanceof Error
          ? e.message
          : joined
            ? 'Could not leave this Samagam. Please try again.'
            : 'Could not join this Samagam. Please try again.',
      );
    } finally {
      setJoinBusy(false);
    }
  }, [joined, joinBusy, sessionId, user, refreshJoinedCount]);

  // Android back while the chat panel is open closes the PANEL,
  // not the screen. The panel used to be a Modal whose
  // onRequestClose provided this contract; it is now hosted
  // inline under the player (see the render), so the contract
  // is kept explicitly here.
  useEffect(() => {
    if (!chatOpen) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setChatOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [chatOpen]);

  // Leave the participants roster on unmount if still joined.
  const joinedRef = useRef(joined);
  const userRef = useRef(user);
  useEffect(() => {
    joinedRef.current = joined;
    userRef.current = user;
  }, [joined, user]);
  useEffect(() => {
    return () => {
      if (joinedRef.current && userRef.current) {
        void leaveSession(sessionId, userRef.current.userId).catch(() => undefined);
      }
    };
  }, [sessionId]);

  // Dock on ANY removal of this screen — header back, hardware
  // back, the swipe-down gesture's navigation, a deep link away.
  // dockSession is gated (loaded session + a mounted player), so
  // the loading/error states' exits stay plain backs.
  useEffect(() => {
    const unsub = navigation.addListener('beforeRemove', () => {
      dockSession();
    });
    return unsub;
  }, [navigation, dockSession]);

  // Web tab close / navigation away: React unmount cleanup does not
  // reliably run when the page itself is being torn down, so without
  // this a closed tab left its Presence entry (and a stale 'joined'
  // roster row) behind until the Realtime socket timed out — inflating
  // the "here now" count for everyone else. pagehide is the reliable
  // teardown signal on web (beforeunload as the older-browser
  // fallback); both fire the same best-effort deregistration.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onPageHide = () => {
      if (presenceChannelRef.current) {
        void leavePresence(presenceChannelRef.current).catch(() => undefined);
        presenceChannelRef.current = null;
      }
      if (joinedRef.current && userRef.current) {
        void leaveSession(sessionId, userRef.current.userId).catch(() => undefined);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
    };
  }, [sessionId]);

  // Loading / error / unavailable states get the same back bar as the
  // loaded screen — before this they were bare full-screen messages
  // with no on-screen way out.
  const backBar = (
    <StackHeader title="Samagam Session" onBack={() => goBackOrTab(navigation, 'Home')} />
  );

  if (!isSupabaseConfigured) {
    return (
      <View style={styles.stateScreen}>
        {backBar}
        <EmptyState
          title="Samagams are not available yet"
          message="The backend is not configured in this build, so this session cannot be shown."
        />
      </View>
    );
  }
  if (loading) {
    // Skeleton in the real watch geometry (player block + sheet lines),
    // not a lone spinner — the layout must not jump when data arrives.
    return (
      <View style={styles.root}>
        {/* The skeleton mirrors the loaded layout (loading-state
            audit, 28 Nov 2026): the player block sits in the same
            black, centred, max-width playerArea as the real player
            — uncapped, its 16:9 block outgrew wide viewports and
            the label read as floating in a pale void. */}
        <View style={styles.playerArea}>
          <View style={styles.playerSkeleton}>
            <ActivityIndicator color="#FFFFFF" />
            <Text style={styles.playerSkeletonLabel}>Loading Samagam…</Text>
          </View>
        </View>
        <View style={[styles.sheetSkeleton, styles.sheetSkeletonCapped]}>
          <View style={[styles.skelLine, { width: '85%' }]} />
          <View style={[styles.skelLine, { width: '52%', marginTop: 8 }]} />
          <View style={[styles.skelPill, { marginTop: spacing.lg }]} />
          <View style={[styles.skelLine, { width: '92%', height: 14, marginTop: spacing.lg }]} />
          <View style={[styles.skelLine, { width: '78%', height: 14, marginTop: 6 }]} />
        </View>
      </View>
    );
  }
  if (error || !session) {
    return (
      <View style={styles.stateScreen}>
        {backBar}
        <EmptyState
          title="Samagam unavailable"
          message={error ?? undefined}
          actionLabel="Back to Sessions"
          onAction={() => navigation.navigate('Sessions')}
        />
      </View>
    );
  }

  const onSaveTitle = async () => {
    if (!user?.isAdmin || titleSaving) return;
    setTitleSaving(true);
    setTitleError(null);
    try {
      const next = titleDraft.trim() ? titleDraft.trim() : null;
      await updateSessionTitle(session, next, user.userId);
      setItem((prev) => (prev ? { ...prev, session: { ...prev.session, title: next } } : prev));
      setTitleEditing(false);
    } catch {
      setTitleError('Title could not be saved. Try again.');
    } finally {
      setTitleSaving(false);
    }
  };

  const title = session.title?.trim() || video?.title?.trim() || 'Samagam';
  const thumbnailUrl =
    video?.thumbnail_url ??
    (video?.youtube_video_id
      ? `https://i.ytimg.com/vi/${video.youtube_video_id}/hqdefault.jpg`
      : null);
  const isPlaying = status === 'now_playing';
  const isCompleted = status === 'completed';
  const showEmbed = (isPlaying || isCompleted) && video;
  const hostedForThisVideo =
    hostedPlayback && video && hostedPlayback.videoId === video.id ? hostedPlayback : null;
  const hostedUrl = hostedForThisVideo?.kind === 'ready' ? hostedForThisVideo.url : null;
  const hostedError = hostedForThisVideo?.kind === 'error' ? hostedForThisVideo.message : null;
  // Player actions only work when a player is actually mounted: hosted
  // recordings mint a member-only signed URL, so for a signed-out guest
  // there is no player to seek/play — "Watch again" / "Sync" would
  // silently do nothing (hostedRef is null). YouTube embeds play for
  // everyone, so the gate is the embed's video id there. (Sweep round 4:
  // a guest saw "Watch again from the start" above the "Sign in to
  // watch" note; the note below already carries the sign-in message,
  // so the dead button is hidden instead of retargeted.)
  const canControlPlayer = isHosted ? hostedUrl != null : video?.youtube_video_id != null;
  // Dual-use fallback (Chat 2 fault 31, 28 Nov 2026): a COMPLETED
  // hosted session whose recording also lives on YouTube plays the
  // YouTube copy for a guest — the hosted mint is members-only, and
  // a dead thumbnail with a sign-in note reads as a trap when the
  // same recording plays freely elsewhere in the app.
  const guestYoutubeFallback =
    isCompleted && isHosted && !user && video?.youtube_video_id != null;
  return (
    <View style={styles.root}>
      {/* Player area (pinned at top, per reference) */}
      <View style={styles.playerArea}>
        {/* Phase 9: NOTHING of ours overlays the player (same rule as
            Watch, round-3). The back control lives in the sheet's
            header zone below — previously it was a dark circle over
            the player, the third back placement in the app. */}
        <View>
          <View>
        {showEmbed && isHosted && !guestYoutubeFallback ? (
          hostedUrl ? (
            <HostedPlayer
              key={`hosted-${video.id}-${isPlaying ? 'playing' : 'replay'}`}
              ref={hostedRef}
              uri={hostedUrl}
              title={title}
              startSeconds={isPlaying ? offsetSeconds : 0}
              autoplay={isPlaying && !sessionPaused}
              sessionPaused={sessionPaused}
              onReady={handlePlayerReady}
              onTimeUpdate={handleTimeUpdate}
              onDuration={(seconds) => void reportVideoDurationIfMissing(video.id, seconds)}
              onRefreshUri={async () => {
                try {
                  return await fetchHostedPlaybackUrl(video.id);
                } catch {
                  return null;
                }
              }}
              showScrubber
              liveEdgeSeconds={isPlaying ? liveEdge : null}
              lockRate={isPlaying}
              onUserSeek={(target) => {
                if (!isPlaying) return;
                const edge = deriveOffsetSeconds({
                  scheduledStartAt: session?.scheduled_start_at ?? '',
                  durationSeconds,
                  nowMs: serverClock.nowMs(),
                  control,
                });
                setBehindLive(target < edge - 2);
              }}
            />
          ) : (
            <View style={styles.thumbnailWrap}>
              {thumbnailUrl ? (
                <Image source={{ uri: thumbnailUrl }} style={styles.thumbnail} contentFit="cover" cachePolicy="memory-disk" />
              ) : (
                <View style={[styles.thumbnail, styles.thumbnailEmpty]}>
                  <Image source={require('../../../assets/icon.png')} style={styles.thumbnailFallbackMark} contentFit="contain" />
                </View>
              )}
              {hostedError ? (
                <View style={styles.thumbnailBadge}>
                  <Text style={styles.hostedErrorText}>{hostedError}</Text>
                </View>
              ) : null}
            </View>
          )
        ) : showEmbed && video.youtube_video_id && (!isPlaying || joinReady) ? (
          // Seamless surface (seamless-player fix): a measured
          // SLOT, not a player — PlaybackHost's single instance
          // covers it, and keeps covering it (shrunk) when this
          // screen docks. The poster + spinner inside are the
          // loading face until the host lands, exactly like the
          // plain Watch slot. The surface-open effect above hands
          // the session to the host under the same gate this
          // branch renders by.
          <View ref={slotRef} onLayout={measureSlot} style={styles.slotBox}>
            {thumbnailUrl ? (
              <Image source={{ uri: thumbnailUrl }} style={styles.thumbnail} contentFit="cover" cachePolicy="memory-disk" />
            ) : (
              <View style={[styles.thumbnail, styles.thumbnailEmpty]}>
                <Image source={require('../../../assets/icon.png')} style={styles.thumbnailFallbackMark} contentFit="contain" />
              </View>
            )}
            <View style={styles.slotSpinner}>
              <ActivityIndicator color="#FFFFFF" />
            </View>
          </View>
        ) : (
          <View style={styles.thumbnailWrap}>
            {thumbnailUrl ? (
              <Image source={{ uri: thumbnailUrl }} style={styles.thumbnail} contentFit="cover" cachePolicy="memory-disk" />
            ) : (
              <View style={[styles.thumbnail, styles.thumbnailEmpty]}>
                <Image source={require('../../../assets/icon.png')} style={styles.thumbnailFallbackMark} contentFit="contain" />
              </View>
            )}
            {status !== 'cancelled' ? (
              <View style={styles.thumbnailBadge}>
                <SessionStatusBadge status={status ?? 'upcoming'} />
              </View>
            ) : null}
          </View>
        )}
          </View>
        </View>
        {/* ── Live bar (Phase 1, embed NOW PLAYING) ─────────────────
            The embed runs chromeless (controls=0), so this is the
            transport: play/pause from the embed's own state, the
            ELAPSED position only, a red line whose track ends at
            the live edge (scrubbing can never pass it, and the
            recording's total length appears nowhere), a LIVE pill
            that lights up and re-syncs when the viewer is behind,
            and fullscreen. Hosted sessions keep the HostedPlayer's
            own equivalent bar. The bar is theme-styled (page
            surface + ink, never the player's black) — see
            EmbedLiveBar's note. */}
        {isPlaying && !isHosted && video?.youtube_video_id ? (
          <EmbedLiveBar
            styles={styles}
            colors={colors}
            playerTimeRef={playerTimeRef}
            scheduledStartAt={session?.scheduled_start_at ?? ''}
            durationSeconds={durationSeconds}
            embedPlaying={embedPlaying}
            behindLive={behindLive}
            onTogglePlay={() => (embedPlaying ? activePause() : activePlay())}
            onSeek={(seconds) => transportRef.current.seek(seconds)}
            onBehindChange={setBehindLive}
            onGoLive={() => {
              setBehindLive(false);
              seekToSessionPosition(true);
            }}
            onFullscreen={() => {
              if (itemKeyRef.current) {
                getSessionPlayer(itemKeyRef.current)?.goFullscreen?.();
              }
            }}
          />
        ) : null}
      </View>

      {/* Below the player: EITHER the info sheet (title, meta,
          channel band, chat preview card) OR — while chat is
          open — the live-chat PANEL itself, flush under the
          player and filling the rest of the screen (user order,
          29 Nov 2026, with his YouTube reference screenshots:
          "jithe video khatam hundi, otho hi comment wala part
          shuru hove" — the chat part begins exactly where the
          video ends). No modal, no dim over the player, no card
          floating below other content: the panel's header is the
          first thing under the player and its composer is pinned
          at the screen's bottom edge. Closing returns the sheet. */}
      {chatOpen ? (
        <View style={styles.chatPanelHost}>
          <SessionChat
            variant="panel"
            sessionId={sessionId}
            participantCount={presenceCount ?? undefined}
            hasJoined={joined}
            onJoinPress={() => void onToggleJoin()}
            onSignInPress={() => {
              setChatOpen(false);
              navigation.navigate('SignIn');
            }}
            onClose={() => setChatOpen(false)}
          />
        </View>
      ) : (
      <ScrollView style={styles.sheet} contentContainerStyle={styles.sheetContent}>
        <View style={styles.backRow}>
          <BackButton onPress={() => goBackOrTab(navigation, 'Home')} />
        </View>
        {/* Tapping the title opens/closes the DESCRIPTION (user,
            28 Nov 2026): the description is not always open — the
            live chat owns the space below unless the viewer asks
            for the description. The title itself stays clamped. */}
        <Pressable
          onPress={() => setDescOpen((v) => !v)}
          accessibilityRole="button"
          accessibilityLabel={descOpen ? 'Hide description' : 'Show description'}
          style={styles.titleRow}
        >
          <Text style={[styles.title, styles.titleText]} numberOfLines={2}>
            {title}
          </Text>
          {/* Affordance glyph (deepest-audit fix): the title tap was
              invisible — nothing on screen hinted the title opens
              the description. */}
          <MaterialIcons
            name={descOpen ? 'expand-less' : 'expand-more'}
            size={22}
            color={colors.textSecondary}
          />
        </Pressable>

        {/* Admin-only: rename the session right here (user, 29 Nov
            2026). Only the app's own title changes — the YouTube
            overlay inside the player is YouTube's and cannot change. */}
        {user?.isAdmin ? (
          titleEditing ? (
            <View style={styles.titleEditor}>
              <TextInput
                style={styles.titleInput}
                value={titleDraft}
                onChangeText={setTitleDraft}
                placeholder="Session title (blank = recording title)"
                placeholderTextColor={colors.textSecondary}
                accessibilityLabel="Session title (blank = recording title)"
              />
              {titleError ? <Text style={styles.titleError}>{titleError}</Text> : null}
              <View style={styles.titleEditorActions}>
                <Pressable
                  onPress={() => void onSaveTitle()}
                  disabled={titleSaving}
                  accessibilityRole="button"
                  accessibilityLabel="Save title"
                  style={styles.titleSaveBtn}
                >
                  <Text style={styles.titleSaveText}>{titleSaving ? 'Saving…' : 'Save title'}</Text>
                </Pressable>
                <Pressable
                  onPress={() => setTitleEditing(false)}
                  disabled={titleSaving}
                  accessibilityRole="button"
                  accessibilityLabel="Discard title edit"
                  style={styles.titleDiscardBtn}
                >
                  <Text style={styles.titleDiscardText}>Discard</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <Pressable
              onPress={() => {
                setTitleDraft(session.title ?? '');
                setTitleError(null);
                setTitleEditing(true);
              }}
              accessibilityRole="button"
              accessibilityLabel="Edit title"
              style={styles.editTitleRow}
            >
              <MaterialIcons name="edit" size={14} color={colors.textSecondary} />
              <Text style={styles.editTitleText}>Edit title</Text>
            </Pressable>
          )
        ) : null}

        {/* YouTube-live meta line: the red NOW PLAYING badge chip
            (SessionStatusBadge — red like YouTube's LIVE chip, words
            stay truthful) with the REAL presence count as
            "N watching" beside it, exactly where YouTube puts it. */}
        <View style={styles.metaRow}>
          {status && status !== 'cancelled' ? (
            <SessionStatusBadge status={status} />
          ) : (
            <Text style={styles.statusText}>CANCELLED</Text>
          )}
          {isPlaying ? (
            <Text style={styles.watchingText}>
              {presenceCount != null
                ? `${presenceCount} watching · ${formatStartedAgo(session.scheduled_start_at, nowMs)}`
                : formatStartedAgo(session.scheduled_start_at, nowMs)}
            </Text>
          ) : null}
        </View>

        {/* Presence vs roster, honestly side by side: "here now" is the
            REAL Realtime presence count (people in this room right
            now); "joined" is the REAL session_participants roster
            count (people who tapped Join). They measure different
            things and are never merged into one number. While NOW
            PLAYING the presence count already reads as "N watching"
            in the meta line, so its chip is not repeated here. */}
        {/* State discipline (blueprint round 2, N8): EVERYTHING on
            this page derives from the session's own state. The
            presence chip ("N here now" + green dot) must never
            render for a COMPLETED session — presence is a live-room
            concept, and while NOW PLAYING it already reads as
            "N watching" in the meta line above. Outside the live
            window the only honest count is the roster: joined. */}
        {!isPlaying && joinedCount != null ? (
          <View style={styles.countsRow}>
            <View style={styles.countChip}>
              <MaterialIcons name="group" size={15} color={colors.textSecondary} />
              <Text style={styles.countChipText}>{`${joinedCount} joined`}</Text>
            </View>
          </View>
        ) : null}

        {/* UPCOMING countdown, promoted (deepest-audit fix): the
            wait for a samagam is this app's core ritual, and the
            countdown used to sit in a 14px secondary schedule
            line. It now leads at section-title size; the full
            date stays in the schedule line below. */}
        {status === 'upcoming' ? (
          <Text style={styles.countdownLine}>
            {`Starts ${formatCountdown(session.scheduled_start_at, nowMs)}`}
          </Text>
        ) : null}

        {!isPlaying ? (
        <Text style={styles.scheduleLine}>
          {status === 'upcoming'
              ? formatSessionDateTime(session.scheduled_start_at)
              : isCompleted
                ? // YouTube's post-live wording: once the recording's
                  // own end has passed, it reads "Streamed … ago",
                  // measured from the effective end (start + the
                  // recording duration, else the scheduled end).
                  formatStreamedAgo(
                    new Date(
                      Date.parse(session.scheduled_start_at) +
                        (durationSeconds != null
                          ? durationSeconds * 1000
                          : session.scheduled_end_at
                            ? Date.parse(session.scheduled_end_at) -
                              Date.parse(session.scheduled_start_at)
                            : 0),
                    ).toISOString(),
                    nowMs,
                  )
                : formatSessionDateTime(session.scheduled_start_at)}
        </Text>
        ) : null}

        {/* Channel row (YouTube-live parity): round-clipped avatar,
            channel name, real subscriber count; the whole row opens
            the Channel page — the live feels like it comes from this
            channel because in this app's catalogue it does (same
            official-channel source as the Watch screen). */}
        {/* The channel band — YouTube's live page lays this out as
            ONE row (user's reference screenshots, 28 Nov 2026):
            channel avatar + name at the left, the bare action icons,
            and the primary pill (Subscribe there, Join here) at the
            right end. Share sends THIS app's session deep link —
            sangat opening it land in this same live Samagam. There
            are deliberately no Like/Dislike icons: this app has no
            real like counts for its own sessions, and dead icons
            would be theatre. */}
        <View style={styles.channelBand}>
          {officialChannel ? (
            <Pressable
              style={({ pressed }) => [styles.channelPress, pressed && styles.pressed]}
              onPress={() => navigation.navigate('Channel', { channelId: officialChannel.channelId })}
              accessibilityRole="button"
              accessibilityLabel={`View channel ${officialChannel.title}`}
            >
              <View style={styles.channelAvatarClip}>
                {officialChannel.avatarUrl ? (
                  <Image
                    source={{ uri: officialChannel.avatarUrl }}
                    style={styles.channelAvatar}
                    contentFit="cover"
                    cachePolicy="memory-disk"
                  />
                ) : (
                  <View style={[styles.channelAvatar, styles.avatarFallback]}>
                    <Text style={styles.avatarInitial}>
                      {officialChannel.title.charAt(0).toUpperCase()}
                    </Text>
                  </View>
                )}
              </View>
              <View style={styles.channelLines}>
                <Text style={styles.channelNameText} numberOfLines={1} ellipsizeMode="tail">
                  {officialChannel.title}
                </Text>
                {officialChannel.subscriberCount != null ? (
                  <Text style={styles.channelMeta} numberOfLines={1}>
                    {`${formatCount(officialChannel.subscriberCount)} subscribers`}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          ) : (
            <View style={styles.channelPress} />
          )}
          <View style={styles.bandActions}>
            <Pressable
              onPress={onShareSession}
              hitSlop={4}
                style={({ pressed }) => [styles.bandIcon, pressed && styles.bandIconPressed]}
              accessibilityRole="button"
              accessibilityLabel="Share this Samagam"
            >
              <MaterialIcons name="share" size={22} color={colors.text} />
            </Pressable>
            {isPlaying && canControlPlayer ? (
              <Pressable
                onPress={() => {
                  setBehindLive(false);
                  seekToSessionPosition(true);
                }}
                hitSlop={4}
                style={({ pressed }) => [styles.bandIcon, pressed && styles.bandIconPressed]}
                accessibilityRole="button"
                accessibilityLabel="Sync to the Samagam's live position"
              >
                <MaterialIcons name="sync" size={22} color={colors.text} />
              </Pressable>
            ) : null}
            {isCompleted && canControlPlayer ? (
              <Pressable
                onPress={() => {
                  activeSeekTo(0);
                  playerTimeRef.current = 0;
                  activePlay();
                }}
                hitSlop={4}
                style={({ pressed }) => [styles.bandIcon, pressed && styles.bandIconPressed]}
                accessibilityRole="button"
                accessibilityLabel="Watch again from the start"
              >
                <MaterialIcons name="replay" size={22} color={colors.text} />
              </Pressable>
            ) : null}
            {/* No Join pill in the band anymore (user, 28 Nov
                2026): opening the Samagam auto-joins a signed-in
                viewer, so there is no separate step to put here.
                The band carries the actions that DO something —
                Share / Sync / Watch again — like YouTube's row. */}
          </View>
        </View>

        {/* No sign-in block here anymore either: watching needs no
            account, presence counts guests automatically, and the
            one thing that does need an account — chatting — carries
            its own sign-in prompt inside the chat card/sheet. */}
        {joinError ? <Text style={styles.joinError}>{joinError}</Text> : null}

        {status === 'upcoming' ? (
          <Text style={styles.note}>
            This Samagam plays a recording together at the scheduled time. When it
            starts, playback begins for everyone at the same position.
          </Text>
        ) : null}
        {isCompleted ? (
          <Text style={styles.note}>
            {/* Round-3 sweep (27 Nov 2026): a signed-out guest on a
                HOSTED recording sees "Sign in to watch this
                recording." in the player area, so "watch the full
                recording above" contradicted it. Hosted playback is
                members-only; YouTube recordings play for guests. */}
            {isHosted && !user && !guestYoutubeFallback
              ? 'This Samagam has ended. Its recording is hosted by the sangat for members, so sign in to watch it here. Samagams that are also on YouTube play above for everyone.'
              : 'This Samagam has ended. You can watch the full recording above.'}
          </Text>
        ) : null}
        {status === 'cancelled' ? (
          <Text style={styles.note}>This Samagam was cancelled.</Text>
        ) : null}

        {/* Live chat (chat stream): preview card on the sheet; tapping
            it opens the full SessionChat bottom sheet. The count is
            the REAL presence count only (deepest-audit fix: presence
            "here now" and the joined roster are different metrics
            and no longer substitute for each other in this slot;
            the roster count has its own chip above). SessionChat self-resolves the
            current user (incl. admin role) from Supabase Auth. */}
        <View style={styles.chatCardWrap}>
          <ChatPreviewCard
            sessionId={sessionId}
            participantCount={presenceCount ?? undefined}
            onPress={() => setChatOpen(true)}
            // Signed-out taps open the SHEET (which shows its own
            // "Sign in to chat" state with the button) instead of
            // bouncing straight to the sign-in page — YouTube opens
            // the chat panel and prompts inside it (mobile sweep,
            // 27 Nov 2026). The sheet's button still navigates.
            onSignInPress={() => setChatOpen(true)}
            prominent={isPlaying}
          />
        </View>

        {/* Description BELOW the chat (user's standing preference:
            comments/chat first, description after — same as Watch),
            and only when the title was tapped open (descOpen). */}
        {descOpen && video?.description ? (
          <View style={styles.descriptionBox}>
            {/* LinkedText, same as Watch (audit B7): links in the
                description are tappable here too. */}
            <LinkedText text={video.description} style={styles.descriptionText} />
          </View>
        ) : null}
      </ScrollView>
      )}
      <Toast message={toast} />
    </View>
  );
}

/**
 * The embed live transport bar, extracted from SessionWatchScreen
 * (deepest-audit fix, 29 Nov 2026). It owns the ticking state —
 * the reported position (500 ms), the live edge (1 s) and the
 * in-progress scrub — so those ticks re-render THIS bar only, not
 * the whole watch screen. Behaviour is unchanged from the inline
 * version: elapsed-only time, track ends at the live edge (the
 * recording's total length appears nowhere), scrubbing can never
 * pass the edge, and the LIVE pill re-syncs a behind viewer.
 *
 * This bar is the ONE persistent control set for a live session:
 * the on-picture overlay (PlaybackHost's SessionLiveOverlay) is
 * only a transient centre play/pause button, so nothing is
 * duplicated. It is styled entirely from the active theme
 * ("black ptti" fix, 29 Nov 2026): it used to sit on
 * colors.playerBackground — pure black in EVERY palette — with
 * white text/icons, so in the Advanced cream UI it read as a
 * black strip glued under the picture, duplicating the player's
 * own options. Now it takes the page surface and ink of the
 * theme in use (cream page in Advanced UI; YouTube-live dark in
 * the default theme), flush with the sheet below it.
 */
function EmbedLiveBar({
  styles,
  colors,
  playerTimeRef,
  scheduledStartAt,
  durationSeconds,
  embedPlaying,
  behindLive,
  onTogglePlay,
  onSeek,
  onBehindChange,
  onGoLive,
  onFullscreen,
}: {
  styles: ReturnType<typeof createStyles>;
  colors: ThemeColors;
  playerTimeRef: React.RefObject<number | null>;
  scheduledStartAt: string;
  durationSeconds: number | null;
  embedPlaying: boolean;
  behindLive: boolean;
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onBehindChange: (behind: boolean) => void;
  onGoLive: () => void;
  onFullscreen: () => void;
}) {
  const [livePos, setLivePos] = useState(0);
  const [scrubPos, setScrubPos] = useState<number | null>(null);
  const [liveEdge, setLiveEdge] = useState(0);
  const trackWidth = useRef(0);
  const scrubTargetRef = useRef<number | null>(null);

  useEffect(() => {
    const update = () => {
      if (typeof playerTimeRef.current === 'number') {
        setLivePos(playerTimeRef.current);
      }
    };
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [playerTimeRef]);

  useEffect(() => {
    const update = () =>
      setLiveEdge(
        deriveOffsetSeconds({
          scheduledStartAt,
          durationSeconds,
          nowMs: serverClock.nowMs(),
        }),
      );
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [scheduledStartAt, durationSeconds]);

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
    if (target == null) return;
    const edge = deriveOffsetSeconds({
      scheduledStartAt,
      durationSeconds,
      nowMs: serverClock.nowMs(),
    });
    const clamped = Math.max(0, Math.min(target, edge));
    onSeek(clamped);
    playerTimeRef.current = clamped;
    setLivePos(clamped);
    onBehindChange(clamped < edge - EMBED_BEHIND_THRESHOLD_SECONDS);
  };
  const cancelScrub = () => {
    scrubTargetRef.current = null;
    setScrubPos(null);
  };

  const shownPos = scrubPos ?? livePos;
  const fillPct =
    liveEdge > 0 ? Math.max(0, Math.min(100, (shownPos / liveEdge) * 100)) : 0;

  return (
    <View style={styles.liveBar}>
      <View style={styles.liveBarRow}>
        <Pressable
          onPress={onTogglePlay}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={embedPlaying ? 'Pause' : 'Play'}
          style={styles.liveBarButton}
        >
          <MaterialIcons
            name={embedPlaying ? 'pause' : 'play-arrow'}
            size={26}
            color={colors.text}
          />
        </Pressable>
        <Text style={styles.liveBarTime}>
          {formatClock(Math.max(0, Math.floor(shownPos)))}
        </Text>
        <View style={styles.liveBarSpacer} />
        {behindLive ? (
          <Text style={styles.liveBarBehind}>
            {formatClock(Math.max(0, Math.floor(liveEdge - shownPos)))} behind
          </Text>
        ) : null}
        <Pressable
          onPress={() => {
            if (!behindLive) return;
            onGoLive();
          }}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={behindLive ? 'Go to live' : 'Live'}
          style={[styles.livePill, behindLive ? styles.livePillBehind : styles.livePillAtEdge]}
        >
          <View style={[styles.liveDot, behindLive && styles.liveDotBehind]} />
          <Text style={[styles.livePillText, behindLive && styles.livePillTextBehind]}>LIVE</Text>
        </Pressable>
        {Platform.OS === 'web' ? (
          <Pressable
            onPress={onFullscreen}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Fullscreen"
            style={styles.liveBarButton}
          >
            <MaterialIcons name="fullscreen" size={24} color={colors.text} />
          </Pressable>
        ) : null}
      </View>
      <View
        style={styles.liveTrack}
        onLayout={(e) => {
          trackWidth.current = e.nativeEvent.layout.width;
        }}
        onStartShouldSetResponder={() => liveEdge > 0}
        onMoveShouldSetResponder={() => liveEdge > 0}
        onResponderGrant={(e: GestureResponderEvent) =>
          seekFromTrackX(e.nativeEvent.locationX)
        }
        onResponderMove={(e: GestureResponderEvent) =>
          seekFromTrackX(e.nativeEvent.locationX)
        }
        onResponderRelease={commitScrub}
        onResponderTerminate={cancelScrub}
      >
        <View style={styles.liveTrackBackground} />
        <View style={[styles.liveTrackFill, { width: `${fillPct}%` }]} />
        <View style={[styles.liveTrackThumb, { left: `${fillPct}%` }]} />
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.playerBackground },
  playerSkeleton: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.playerBackground,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  playerSkeletonLabel: { ...typography.metadata, color: '#FFFFFF' },
  sheetSkeletonCapped: { width: '100%', maxWidth: 1060, alignSelf: 'center' },
  sheetSkeleton: {
    flex: 1,
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    marginTop: 0,
    padding: spacing.lg,
  },
  skelLine: { height: 18, borderRadius: 4, backgroundColor: colors.surfaceVariant },
  skelPill: {
    width: 150,
    height: 40,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceVariant,
  },
  countsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.sm,
    flexWrap: 'wrap',
  },
  countChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
  },
  countChipText: { fontSize: 13, fontWeight: '600', color: colors.text },
  playerArea: {
    backgroundColor: colors.playerBackground,
    width: '100%',
    maxWidth: 1060,
    alignSelf: 'center',
  },
  thumbnailWrap: { position: 'relative' },
  // The seamless surface's measured slot (PlaybackHost's player
  // covers it): the same 16:9 box the embed used to occupy.
  slotBox: {
    position: 'relative',
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.playerBackground,
  },
  slotSpinner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbnail: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.playerBackground,
  },
  thumbnailEmpty: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbnailFallbackMark: { width: 72, height: 72, opacity: 0.9 },
  thumbnailBadge: { position: 'absolute', left: spacing.sm, bottom: spacing.sm },
  hostedErrorText: { ...typography.body, color: '#FFFFFF', backgroundColor: 'rgba(0,0,0,0.65)', paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, borderRadius: radii.badge, overflow: 'hidden' },
  sheet: {
    flex: 1,
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    marginTop: 0,
  },
  sheetContent: { padding: spacing.lg, paddingBottom: spacing.xxl },
  backRow: { flexDirection: 'row', alignItems: 'center' },
  // Matches WatchScreen's title exactly (audit B11): 20/26, w600 —
  // the watchTitle token says 20/28 w700 and neither screen used it.
  // Token type, matching Watch (deepest-audit fix).
  title: { ...typography.watchTitle, color: colors.text },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  titleText: { flex: 1 },
  editTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    alignSelf: 'flex-start',
    minHeight: 32,
    paddingVertical: spacing.xs,
  },
  editTitleText: { ...typography.metadata, color: colors.textSecondary, fontWeight: '600' },
  titleEditor: { gap: spacing.sm, paddingVertical: spacing.sm },
  titleInput: {
    ...typography.body,
    color: colors.text,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  titleError: { ...typography.metadata, color: colors.danger },
  titleEditorActions: { flexDirection: 'row', gap: spacing.sm },
  titleSaveBtn: {
    backgroundColor: colors.accent,
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  titleSaveText: { ...typography.metadata, color: colors.onAccent, fontWeight: '700' },
  titleDiscardBtn: {
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  titleDiscardText: { ...typography.metadata, color: colors.text, fontWeight: '600' },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing.sm,
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  statusText: {
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.4,
    color: colors.textSecondary,
  },
  watchingText: { fontSize: 13, fontWeight: '600', color: colors.text },
  channelAvatarClip: {
    width: 40,
    height: 40,
    borderRadius: 20,
    overflow: 'hidden',
  },
  channelAvatar: { width: 40, height: 40 },
  avatarFallback: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: { fontSize: 16, fontWeight: '600', color: colors.textSecondary },
  channelLines: { flex: 1, minWidth: 0 },
  channelNameText: { fontSize: 15, fontWeight: '600', color: colors.text },
  channelMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 1 },
  channelBand: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing.lg,
    gap: spacing.sm,
  },
  channelPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minWidth: 0,
  },
  bandActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  bandIcon: {
    width: 40,
    height: 40,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bandIconPressed: { backgroundColor: colors.surfaceVariant },
  scheduleLine: {
    ...typography.channelName,
    color: colors.textSecondary,
    marginTop: spacing.xs,
  },
  countdownLine: {
    ...typography.sectionTitle,
    color: colors.text,
    marginTop: spacing.md,
  },
  // Dead styles removed (deepest-audit fix): actionRow, the join /
  // joined pills (no Join step exists — opening a Samagam auto-joins),
  // disabled, signInNote and the hard-coded-green presenceDot were
  // defined but never rendered.
  pressed: { opacity: 0.8 },
  stateScreen: { flex: 1, backgroundColor: colors.background },
  joinError: { fontSize: 13, color: colors.danger, marginTop: spacing.sm },
  note: {
    ...typography.body,
    color: colors.textSecondary,
    marginTop: spacing.lg,
  },
  descriptionBox: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.card,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  descriptionText: { ...typography.body, color: colors.text },
  chatCardWrap: { marginTop: spacing.lg },
  // The open chat panel's host: directly under the player in the
  // root column (which has no gaps), flex:1 to the screen bottom.
  // Its surface colour matches the panel's own so no seam can
  // show between the player and the panel.
  chatPanelHost: { flex: 1, backgroundColor: colors.surface },
  // ── Live bar (Phase 1; theme-styled by the "black ptti" fix —
  // the surface/ink all come from the active palette, never the
  // player's black, so the bar belongs to the page below the
  // picture instead of reading as part of the player) ─────────────
  liveBar: {
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xs,
  },
  liveBarRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  liveBarButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  liveBarTime: { color: colors.text, fontSize: 13, fontWeight: '600' },
  liveBarSpacer: { flex: 1 },
  liveBarBehind: { color: colors.textSecondary, fontSize: 12, fontWeight: '500' },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: radii.badge,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  livePillAtEdge: { backgroundColor: colors.surfaceVariant },
  livePillBehind: { backgroundColor: colors.accent },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent },
  liveDotBehind: { backgroundColor: '#FFFFFF' },
  livePillText: { color: colors.text, fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  livePillTextBehind: { color: colors.onAccent },
  // 44px hit area (deepest-audit fix): the scrub track was 24 tall —
  // half the tap floor for the primary seek control. The visible
  // line stays the same centred 3px track/fill/thumb.
  liveTrack: { height: 44, justifyContent: 'center', marginTop: 0 },
  liveTrackBackground: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.surfaceVariant,
  },
  liveTrackFill: {
    position: 'absolute',
    left: 0,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.accent,
  },
  liveTrackThumb: {
    position: 'absolute',
    width: 12,
    height: 12,
    borderRadius: 6,
    marginLeft: -6,
    backgroundColor: colors.accent,
  },
});
