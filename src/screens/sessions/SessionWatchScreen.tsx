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
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { EmptyState } from '../../components/common/EmptyState';
import { AdminAvatarRing } from '../../components/common/AdminAvatarRing';
import { LinkedText } from '../../components/common/LinkedText';
import { Toast, useToast } from '../../components/common/Toast';
import { shareContent, shareFeedback } from '../../lib/share';
import { useAspectHeight } from '../../lib/useAspectHeight';
import { sessionShareUrl } from '../../navigation/linking';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader, BackButton } from '../../components/layout/StackHeader';
import { ChatPreviewCard, SessionChat } from '../../features/chat/components';
import { useWatchingCount } from '../../features/presence/useWatchingCount';
import {
  markSessionRosterJoined,
  markSessionRosterLeft,
} from '../../features/sessions/sessionRoster';
import { useOfficialChannel } from '../../features/channel';
import { getChannelInfoCached } from '../../features/channels/channelCache';
import { fetchHostedAsset } from '../../features/hosted';
import {
  OFFICIAL_CHANNEL_ID,
  fetchVideoMetadata,
  type YouTubeChannelInfo,
} from '../../lib/youtube';
import { StackTabBar } from '../../components/layout/StackTabBar';
import {
  ADMIN_PRESENTER_TITLE,
  fetchPresenterProfile,
  isAdminPresenter,
  type PresenterProfile,
} from '../../features/channel/presenter';
import { avatarById } from '../../config/avatars';
import {
  fetchVideoLikeState,
  setVideoLiked,
} from '../../features/watch/videoEngagementService';
import { formatCount } from '../../lib/format';
import { SessionStatusBadge } from '../../features/sessions/components/SessionStatusBadge';
import {
  getHostedPlayer,
  getSessionPlayer,
  onHostedPlayerPlaying,
  onHostedPlayerReady,
  onHostedPlayerTime,
  onHostedUserSeek,
  onSessionPlayerReady,
  onSessionPlayerTime,
  onSessionResyncRequest,
  onSessionUserSeek,
} from '../../features/playback/playerBridge';
import {
  formatCountdown,
  formatSessionDateTime,
  formatStartedAgo,
  formatStreamedAgo,
} from '../../features/sessions/format';
import { updateSessionTitle } from '../../features/admin/adminService';
import {
  decideHostedDrift,
  initialHostedDriftState,
  type HostedDriftState,
} from '../../features/sessions/hostedDriftPolicy';
import { useServerClock } from '../../features/sessions/hooks/useServerClock';
import { serverClock } from '../../features/sessions/serverClock';
import {
  getCurrentSessionUser,
  getJoinedParticipantCount,
  getMyParticipantState,
  getSessionTotalJoined,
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
import {
  isResumableSessionPosition,
  readSessionProgress,
  writeSessionProgress,
} from '../../features/sessions/sessionProgress';
import { usePlaybackStore, usePlaybackTelemetry, type PlaybackItem } from '../../features/playback/playbackStore';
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
 * Hosted drift correction runs on the policy in
 * features/sessions/hostedDriftPolicy.ts (checked every 2 s here).
 * The old hosted rule — correct at > 1.5 s — seeked on NETWORK
 * STALLS as if they were drift (a stalled player's position
 * freezes while the derived target advances), and every seek
 * discarded the buffer and restarted loading at the edge: the
 * ruk-ruk "reloads again and again" failure of 30 Nov 2026. The
 * policy never seeks a stalled or paused player, closes moderate
 * gaps by playback rate instead of seeking, and seeks rarely,
 * with a cooldown, landing a cushion behind the edge. The
 * YouTube embed keeps the looser rule above — its seeks and time
 * reports are not precise enough for fine correction, and its
 * ABR ladder steps quality down instead of stalling.
 */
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
  const insets = useSafeAreaInsets();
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
  // Completed-session TOTAL (APK v3 item 5): joinedCount above is
  // the ALIVE-window roster (decays to ~0 minutes after a session
  // ends — the user saw no viewership figure on completed sessions).
  // totalJoined counts every participant row ever recorded. It is
  // SET only from a number this viewer may honestly see: a verified
  // total from the 0017 definer RPC (a true total, for everyone), or
  // the direct-read fallback when RLS lets them read the full roster
  // (admin, or a participant of this session — amParticipant);
  // guests/non-participants get no number rather than a false one.
  const [totalJoined, setTotalJoined] = useState<number | null>(null);
  const [amParticipant, setAmParticipant] = useState(false);
  // Steer #26 (SW v112): the recording's OWN YouTube view count
  // for a COMPLETED session — shown as its own labelled chip
  // beside "N joined", never merged with it and never presented
  // as session views. Null (chip hidden) when the session is not
  // completed, the video is hosted, or the count is unavailable.
  // (The fetch effect sits after the surface-open effect below,
  // where `video` and `status` are in scope.)
  const [recordingViews, setRecordingViews] = useState<number | null>(null);
  // Chat-panel keyboard offset (APK v3 item 4): the panel sits BELOW
  // the player, and KeyboardAvoidingView's padding math assumes its
  // frame fills the window — without the host's window-Y as the
  // offset it under-pads by the player height and the composer stays
  // under the keyboard (user screenshots, 30 Nov 2026). Measured
  // from the host's own layout; 0 until the first layout lands
  // (which precedes any keyboard opening in practice).
  const chatPanelRef = useRef<React.ElementRef<typeof View>>(null);
  const [chatPanelTopY, setChatPanelTopY] = useState<number | null>(null);
  const measureChatPanel = useCallback(() => {
    chatPanelRef.current?.measureInWindow((_x, y) => {
      if (Number.isFinite(y) && y >= 0) setChatPanelTopY(y);
    });
  }, []);
  // Channel identity for the sheet's channel row (YouTube-live
  // parity, user request 27 Nov): catalogue sessions belong to the
  // official channel — the same source Watch uses for archive rows.
  // A session presented under a PICKED channel overrides this with
  // that channel (the presenter resolution beside the presenter
  // profile below); this hook remains the no-pick fallback.
  const officialChannel = useOfficialChannel();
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

  // ── Like (user report, 30 Nov 2026: the Like option did not
  // appear on this screen at all — "chat ch like di option v nhi
  // hai"). The band carried Share/Sync/Replay only, on the
  // strength of an old note claiming the app had no real like
  // counts for its own sessions. That stopped being true when
  // video_likes landed (migration 0005): the Watch page's pill
  // reads/writes rows keyed by the SAME engagement key derived
  // here (the video's YouTube id, else `hosted:<row id>` — the
  // useVideoEngagement rule), so a like placed on this screen is
  // the same like on the Watch page and vice versa: real rows,
  // real count, no second system. A guest tapping Like is asked
  // to sign in (a like-type interaction); playback is never
  // blocked. No Dislike: no dislike backend exists anywhere in
  // the app, and a dead button is worse than none.
  const likeVideo = item?.video ?? null;
  const likeKey = likeVideo
    ? (likeVideo.youtube_video_id ?? `hosted:${likeVideo.id}`)
    : null;
  const [likeState, setLikeState] = useState<{
    key: string;
    status: 'ready' | 'unavailable';
    count: number;
    likedByMe: boolean;
  } | null>(null);
  useEffect(() => {
    if (!likeKey || !isSupabaseConfigured) return;
    let active = true;
    void fetchVideoLikeState(likeKey, user?.userId ?? null)
      .then((state) => {
        if (active) {
          setLikeState({
            key: likeKey,
            status: 'ready',
            count: state.count,
            likedByMe: state.likedByMe,
          });
        }
      })
      .catch(() => {
        // The likes backend is unreachable (table/policy not in
        // place): the button renders but reports honestly on tap
        // instead of inventing a count.
        if (active) {
          setLikeState({ key: likeKey, status: 'unavailable', count: 0, likedByMe: false });
        }
      });
    return () => {
      active = false;
    };
  }, [likeKey, user?.userId]);
  const likeView = likeState && likeState.key === likeKey ? likeState : null;
  const onToggleSessionLike = useCallback(() => {
    if (!user) {
      navigation.navigate('SignIn');
      return;
    }
    if (!likeKey || !likeVideo) return;
    const current = likeState && likeState.key === likeKey ? likeState : null;
    if (!current) return; // still loading — nothing to toggle from
    if (current.status === 'unavailable') {
      showToast('Likes are not available yet — nothing was recorded');
      return;
    }
    const nextLiked = !current.likedByMe;
    setLikeState({
      ...current,
      likedByMe: nextLiked,
      count: Math.max(0, current.count + (nextLiked ? 1 : -1)),
    });
    void setVideoLiked(user.userId, likeKey, likeVideo.id, nextLiked).catch(() => {
      setLikeState((c) =>
        c && c.key === likeKey
          ? { ...c, likedByMe: current.likedByMe, count: current.count }
          : c,
      );
      showToast('Could not save your like — please try again');
    });
  }, [user, likeKey, likeVideo, likeState, navigation, showToast]);

  // BOTH surfaces' players live in PlaybackHost now (YouTube
  // since the seamless-player fix; hosted since the
  // player-system fix, 30 Nov 2026 — the in-screen hosted player
  // that used to sit here was the second owner in the
  // double-playback fault). This screen reaches the one instance
  // through playerBridge under the item key (the video's YouTube
  // id, else the row key — the same key dockSession always used).
  // itemKeyRef keeps the current key available to the stable
  // callbacks below.
  const itemKeyRef = useRef<string | null>(null);
  const playerTimeRef = useRef<number | null>(null);
  // Current-value mirrors for the once-registered hosted bridge
  // subscriptions (player-system fix): the committed-seek handler
  // must judge "behind live" against the session as it is NOW,
  // not as it was when the subscription was registered. Synced
  // by the effects beside offsetRef below.
  const statusRef = useRef<string | null>(null);
  const sessionRef = useRef<SessionWithVideo['session'] | null>(null);
  const durationRef = useRef<number | null>(null);
  const controlRef = useRef<ReturnType<typeof sessionControlOf> | null>(null);
  // Which session the one-time initial join sync (below) has run for.
  const initialSyncForRef = useRef<string | null>(null);

  const session = item?.session ?? null;
  const video = item?.video ?? null;
  // Admin presenter (APK v3 item 10, user 30 Nov 2026): a session
  // whose channel_id is the 'admin' sentinel is presented by the
  // uploading admin, not a channel — the band shows their DP (when
  // the viewer may read it; profiles RLS otherwise falls back to
  // the initial) with "Uploaded by Admin", and never navigates to a
  // channel page.
  const presenterIsAdmin = isAdminPresenter(session?.channel_id ?? video?.channel_id);
  const presenterUserId = presenterIsAdmin
    ? (session?.created_by ?? video?.created_by ?? null)
    : null;
  const [presenterProfile, setPresenterProfile] = useState<PresenterProfile | null>(null);
  useEffect(() => {
    // State is set only in the async callback (never synchronously
    // in the effect body — the set-state-in-effect rule); the
    // no-uploader case resolves to null through the same path.
    let active = true;
    void (presenterUserId
      ? fetchPresenterProfile(presenterUserId)
      : Promise.resolve(null)
    ).then((profile) => {
      if (active) setPresenterProfile(profile);
    });
    return () => {
      active = false;
    };
  }, [presenterUserId]);
  // The presenter's built-in avatar image (item E): when the
  // presenter has picked one, the band renders IT — the same DP
  // their app header shows — ahead of the photo URL.
  const presenterBuiltInSource = avatarById(presenterProfile?.avatarId)?.image ?? null;
  // Presenter channel (viewer fix, 30 Nov 2026): a session
  // presented under a PICKED channel (the session/video rows'
  // channel_id, set by the create / Go-LIVE flows) must show THAT
  // channel's logo, name and subscriber count in the band and
  // name it in the dock — the old build always rendered the
  // OFFICIAL channel here, so the presenting channel's logo
  // never appeared (user report). Info comes from the same
  // cached channels.list path the rest of the app uses
  // (getChannelInfoCached — one unit, 6h cache, never
  // search.list); while it is in flight (or genuinely
  // unresolvable) the band falls back to the session's stored
  // channel_title + the initial-letter avatar — never a fake
  // logo. No pick (or the official channel itself) keeps the
  // official channel exactly as before.
  const presenterChannelId = presenterIsAdmin
    ? null
    : (session?.channel_id ?? video?.channel_id ?? null);
  const [presenterChannelState, setPresenterChannelState] = useState<{
    id: string;
    info: YouTubeChannelInfo | null;
  } | null>(null);
  useEffect(() => {
    if (!presenterChannelId || presenterChannelId === OFFICIAL_CHANNEL_ID) return;
    let active = true;
    void getChannelInfoCached(presenterChannelId)
      .then((info) => {
        if (active) setPresenterChannelState({ id: presenterChannelId, info });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [presenterChannelId]);
  const presenterChannel =
    presenterChannelState?.id === presenterChannelId ? presenterChannelState.info : null;
  const bandChannel =
    presenterChannelId && presenterChannelId !== OFFICIAL_CHANNEL_ID
      ? presenterChannel
      : officialChannel;
  const bandChannelId = presenterChannelId ?? bandChannel?.channelId ?? OFFICIAL_CHANNEL_ID;
  const bandTitle =
    bandChannel?.title ??
    session?.channel_title ??
    video?.channel_title ??
    officialChannel?.title ??
    '';
  const durationSeconds = video?.duration_seconds ?? null;
  // ── SessionWatch → hosted-asset merge (SW v155, user decision
  // 2026-12-09) ─────────────────────────────────────────────────
  // A session plays the HOSTED copy whenever a READY hosted asset
  // exists for the session's video row — even when the video row
  // itself is a YouTube-catalogue row (the daily-series case: the
  // recording lives on YouTube, and the rights-holder's own file
  // is uploaded in advance as a hosted asset). The hosted player
  // is what gives a session background play (staysActiveInBackground
  // + now-playing notification), the drift-policy catch-up and
  // exact-position resume; the YouTube embed can never do the
  // first of those (YouTube Developer Policies §III.I.9). Plain
  // Watch is untouched: it keeps the YouTube embed always — only
  // sessions consult the asset. No asset (or a failed read) falls
  // back to the embed exactly as before.
  // The read is keyed by video row id in state (the resumeState
  // pattern) so a late result can never leak into another video's
  // session, and the item-open effects below WAIT for it: opening
  // as 'youtube' first and switching kind afterwards would strand
  // the already-mounted embed (kind is mount-frozen in the item).
  const [hostedAssetState, setHostedAssetState] = useState<{
    videoId: string;
    ready: boolean;
  } | null>(null);
  const videoRowId = video?.id ?? null;
  const videoSource = video?.source ?? 'youtube';
  useEffect(() => {
    if (!videoRowId || videoSource === 'hosted') return;
    let active = true;
    fetchHostedAsset(videoRowId)
      .then((asset) => {
        if (active) {
          setHostedAssetState({ videoId: videoRowId, ready: asset?.status === 'ready' });
        }
      })
      .catch(() => {
        // A failed asset read must never block or break playback:
        // resolve as "no asset" and the embed path runs as today.
        if (active) setHostedAssetState({ videoId: videoRowId, ready: false });
      });
    return () => {
      active = false;
    };
  }, [videoRowId, videoSource]);
  const hostedAssetReady =
    !!videoRowId &&
    hostedAssetState?.videoId === videoRowId &&
    hostedAssetState.ready;
  // True while the asset read for a YouTube-source video is still
  // in flight — the open effects hold off until it lands.
  const hostedAssetPending =
    !!videoRowId &&
    videoSource !== 'hosted' &&
    hostedAssetState?.videoId !== videoRowId;
  const isHosted = videoSource === 'hosted' || hostedAssetReady;
  // Unified seek/play dispatch: session sync talks to the ONE
  // host instance for this session's source, through the bridge
  // side that instance registered under (hosted vs session
  // embed). A missing handle reads as "no player mounted yet",
  // exactly like a null ref did when a player lived in-screen.
  const activeSeekTo = (seconds: number) => {
    if (!itemKeyRef.current) return;
    if (isHosted) getHostedPlayer(itemKeyRef.current)?.seekTo(seconds);
    else getSessionPlayer(itemKeyRef.current)?.seekTo(seconds);
  };
  const activePlay = () => {
    if (!itemKeyRef.current) return;
    if (isHosted) getHostedPlayer(itemKeyRef.current)?.play();
    else getSessionPlayer(itemKeyRef.current)?.play();
  };
  const activePause = () => {
    if (!itemKeyRef.current) return;
    if (isHosted) getHostedPlayer(itemKeyRef.current)?.pause();
    else getSessionPlayer(itemKeyRef.current)?.pause();
  };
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

  // SW v109 (presence ownership): this screen no longer JOINS
  // presence. PlaybackHost owns the join for as long as the item
  // plays — full screen OR docked — so the viewer can no longer
  // fall out of the watching count the moment they dock into the
  // mini player (the TV-test catalogue's proven root cause: the
  // join lived in this screen's effect and its unmount cleanup
  // left the room exactly when the mini started playing). The
  // screen only OBSERVES the room for its "N watching" line and
  // the chat headers, and only while the session is live — a
  // completed session has no live room (its total is the roster's
  // "N joined", a different number by design).
  const presenceCount = useWatchingCount(
    status === 'now_playing' ? sessionId : null,
    user?.userId ?? null,
  );

  // ── Dock on leave (user fault report, 29 Nov 2026: "Sessions da
  // mini player v nhi a") ────────────────────────────────────────
  // While WATCHING, this screen keeps the session logic (presence,
  // chat, group sync). On LEAVE the playback continues in the
  // persistent dock as a session item, and the dock's expand
  // returns here, to the session, not to the plain Watch page.
  //
  // BOTH sources (player-system fix, 30 Nov 2026): the player
  // NEVER changes hands — the surface effect below already opened
  // this session in the host, so docking is only a minimize: the
  // same instance shrinks into the dock at whatever position it
  // holds (a live session's edge is policed by the host from the
  // schedule; a completed session simply keeps playing from where
  // the viewer is). Only a leave that raced ahead of the surface
  // open (still loading / join gate) opens the item here, with
  // the position frozen the same way the surface open freezes it.
  // (Hosted used to hand its position over to a SECOND player
  // here — its in-screen player was a different component from
  // the host's — which is the split that produced the
  // double-playback screenshot. That split is gone.)
  const dockSession = useCallback(() => {
    if (!session || !video) return;
    const live = status === 'now_playing';
    const done = status === 'completed';
    if (!live && !done) return;
    // SW v155: never dock-open an item before the hosted-asset
    // read lands — its kind would be frozen wrong (see isHosted).
    if (hostedAssetPending) return;
    // Catalogue #31: a COMPLETED session leaving for the dock
    // freezes the position its player actually reported into the
    // resume store, so a later FRESH open (after the dock has
    // been closed) can resume where this viewing stopped instead
    // of restarting at 0:01. Live sessions never write — they
    // rejoin at the derived live offset, never at a stored place.
    if (done) {
      // SW v113 (#31): take the MAX of the bridge-fed ref and a
      // direct pull from the player handle. playerTimeRef is fed
      // by the bridge's time subscription — if that one link is
      // late or dropped for a mount, the ref sits at null (or an
      // early value) while the instance itself holds the real
      // position, and the dock wrote nothing. The handle's
      // getCurrentTime reads the host's own time mirror directly,
      // so the dock-time write no longer depends on the bridge.
      const direct = isHosted
        ? getHostedPlayer(itemKeyRef.current ?? '')?.getCurrentTime()
        : getSessionPlayer(itemKeyRef.current ?? '')?.getCurrentTime();
      const seconds = Math.max(playerTimeRef.current ?? 0, direct ?? 0);
      if (seconds > 0) void writeSessionProgress(sessionId, seconds);
    }
    // Watching is never gated on sign-in (standing rule, user
    // 30 Nov 2026): a hosted session docks as a HOSTED item for
    // guests and members alike. (The pre-rule guest YouTube-copy
    // fallback for completed hosted sessions is gone — guests now
    // play the hosted copy itself, like everyone else.)
    const playerMounted = isHosted ? true : video.youtube_video_id != null;
    if (!playerMounted) return;
    const key = video.youtube_video_id ?? `row:${video.id}`;
    const st = usePlaybackStore.getState();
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
      kind: isHosted ? 'hosted' : 'youtube',
      youtubeVideoId: video.youtube_video_id ?? null,
      videoRowId: video.id,
      title: session.title?.trim() || video.title?.trim() || 'Samagam',
      channelLine: presenterIsAdmin
        ? ADMIN_PRESENTER_TITLE
        : (session?.channel_title ?? video?.channel_title ?? officialChannel?.title ?? ''),
      thumbnailUrl:
        video.thumbnail_url ??
        (video.youtube_video_id
          ? `https://i.ytimg.com/vi/${video.youtube_video_id}/hqdefault.jpg`
          : null),
      sessionId,
      sessionStartedAt: session.scheduled_start_at,
      sessionDurationSeconds: durationSeconds,
      sessionLive: live,
      startSeconds: live ? offsetSeconds : (playerTimeRef.current ?? 0),
      hideControls: live,
      playerEpoch: 0,
      hostedLiveEdgeSeconds: live ? offsetSeconds : null,
      hostedSessionPaused: live ? sessionPaused : false,
    };
    st.open(item);
    st.minimize();
  }, [session, video, status, isHosted, hostedAssetPending, officialChannel, presenterIsAdmin, sessionId, offsetSeconds, durationSeconds, sessionPaused]);

  // ── Seamless surface (seamless-player fix, 29 Nov 2026;
  // player-system fix, 30 Nov 2026) ─────────────────────────────
  // A session's player is PlaybackHost's single instance, for
  // BOTH sources now: this screen owns the session logic and a
  // measured slot, and drives the instance through playerBridge
  // (the session-embed side for YouTube, the hosted side for
  // hosted). Docking/expanding are then geometry changes of one
  // element — the reload hand-off between an in-screen player
  // and the host's player is gone for hosted too. (The old
  // completed-session guest fallback, which opened a YouTube
  // item for guests while the screen showed the hosted player,
  // is gone with the split: a hosted session is hosted-driven
  // for every viewer, per the never-gated watching rule.)
  const itemKey = video ? (video.youtube_video_id ?? `row:${video.id}`) : null;
  useEffect(() => {
    itemKeyRef.current = itemKey;
  }, [itemKey]);
  const offsetRef = useRef(0);
  useEffect(() => {
    offsetRef.current = offsetSeconds;
  }, [offsetSeconds]);
  useEffect(() => {
    statusRef.current = status;
    sessionRef.current = session;
    durationRef.current = durationSeconds;
    controlRef.current = control;
  }, [status, session, durationSeconds, control]);
  const isFocused = useIsFocused();
  const slotRef = useRef<React.ElementRef<typeof View>>(null);

  // This screen's session is the host's active session surface
  // while it exists (the host matches it against the item's
  // sessionId before rendering full over the slot).
  useEffect(() => {
    usePlaybackStore.getState().setActiveSessionId(sessionId);
    return () => usePlaybackStore.getState().setActiveSessionId(null);
  }, [sessionId]);

  // Viewer-scrubbed-back state (hosted live sessions): the viewer
  // may scrub back over the part already played; while they are
  // intentionally behind, drift correction and reconnect re-seeks
  // must NOT yank them forward — the LIVE pill in the player or the
  // Sync pill below is how they return to the group position.
  // Declared ABOVE the bridge subscriptions (player-system fix):
  // the hosted seek subscription writes this state, and the
  // hooks compiler requires declaration before that access.
  const [behindLive, setBehindLive] = useState(false);
  const behindLiveRef = useRef(false);
  useEffect(() => {
    behindLiveRef.current = behindLive;
  }, [behindLive]);
  // Hosted drift-policy wiring (features/sessions/
  // hostedDriftPolicy.ts): the hosted player's own transport
  // report (a network stall must never read as drift), the
  // policy's state between checks, and the previous reported
  // position the advancing test compares against. A manual seek
  // (scrub / LIVE pill) re-baselines the policy — see the hosted
  // user-seek subscription below and the drift effect further
  // down. (The in-screen player's onPlayingChange handler is gone
  // with that player: the bridge's hosted playing subscription
  // writes hostedPlayingRef directly.)
  const hostedPlayingRef = useRef(false);
  const hostedDriftStateRef = useRef<HostedDriftState>({ ...initialHostedDriftState });
  const hostedLastReportedRef = useRef<number | null>(null);

  // Bridge subscriptions: the host instance's reports become this
  // screen's player state — the ready gate and the position ref
  // the drift checks read. (The overlay's transport state is the
  // host's own store flag; it needs no wire back.) Subscribing
  // catches up instantly when returning from the dock: the
  // instance never unmounted, so the bridge replays its last
  // ready report from memory. Each source subscribes on its own
  // bridge side — the hosted side additionally carries the
  // transport state the drift policy reads and the committed
  // scrubs from the hosted chrome, which re-baseline the policy
  // exactly as the in-screen player's onUserSeek used to.
  useEffect(() => {
    if (!itemKey) return;
    if (isHosted) {
      const offTime = onHostedPlayerTime(itemKey, (seconds) => {
        playerTimeRef.current = seconds;
      });
      const offReady = onHostedPlayerReady(itemKey, () => setPlayerReady(true));
      const offPlaying = onHostedPlayerPlaying(itemKey, (playing) => {
        hostedPlayingRef.current = playing;
      });
      const offSeek = onHostedUserSeek(itemKey, (target) => {
        // A manual seek re-baselines the drift policy: any
        // catch-up nudge comes off and the strike/cooldown state
        // starts fresh from the position the viewer chose — the
        // policy must never "correct" on top of a deliberate
        // scrub with stale state.
        hostedDriftStateRef.current = { ...initialHostedDriftState };
        hostedLastReportedRef.current = null;
        getHostedPlayer(itemKey)?.setRate(1);
        if (statusRef.current !== 'now_playing') return;
        const edge = deriveOffsetSeconds({
          scheduledStartAt: sessionRef.current?.scheduled_start_at ?? '',
          durationSeconds: durationRef.current,
          nowMs: serverClock.nowMs(),
          control: controlRef.current,
        });
        setBehindLive(target < edge - 2);
      });
      return () => {
        offTime();
        offReady();
        offPlaying();
        offSeek();
      };
    }
    const offTime = onSessionPlayerTime(itemKey, (seconds) => {
      playerTimeRef.current = seconds;
    });
    const offReady = onSessionPlayerReady(itemKey, () => setPlayerReady(true));
    return () => {
      offTime();
      offReady();
    };
  }, [itemKey, isHosted]);

  // Catalogue #31: the stored resume position for a COMPLETED
  // session (features/sessions/sessionProgress.ts), read once the
  // session's status is known. The record is keyed by sessionId
  // in state too, so a read that lands after the viewer has moved
  // to another session can never leak into that session's open.
  // `seconds: null` means the read finished and there is no
  // resumable record — the open then starts at 0, as before.
  const [resumeState, setResumeState] = useState<{
    sessionId: string;
    seconds: number | null;
  } | null>(null);
  useEffect(() => {
    if (status !== 'completed') return;
    let active = true;
    void readSessionProgress(sessionId).then((progress) => {
      if (active) setResumeState({ sessionId, seconds: progress?.seconds ?? null });
    });
    return () => {
      active = false;
    };
  }, [status, sessionId]);

  // Catalogue #31: while a COMPLETED session plays on this
  // surface, persist the bridge-reported position every 5 s and
  // once more as the surface goes away (the effect cleanup —
  // dockSession writes the same value on its own way out). The
  // bridge subscriptions above keep playerTimeRef current for
  // both sources. A LIVE session writes nothing: its place is
  // the schedule's, not the viewer's.
  useEffect(() => {
    if (status !== 'completed') return;
    const write = () => {
      const seconds = playerTimeRef.current;
      if (seconds != null) void writeSessionProgress(sessionId, seconds);
    };
    const t = setInterval(write, 5_000);
    return () => {
      write();
      clearInterval(t);
    };
  }, [status, sessionId]);

  // Surface open: hand the session to the host in full mode. The
  // gate is exactly where the in-screen player's mount used to be:
  // NOW PLAYING waits for joinReady so the frozen start offset is
  // the true live offset; COMPLETED opens at once with the default
  // controls, from its stored resume position when one honestly
  // exists (catalogue #31, below). While the store already holds
  // THIS session's item the effect is a no-op — returning from
  // the dock re-attaches to the warm instance, no open and no
  // remount.
  useEffect(() => {
    if (!session || !video || !itemKey) return;
    if (status !== 'now_playing' && status !== 'completed') return;
    if (status === 'now_playing' && !joinReady) return;
    // SW v155: hold the open until the hosted-asset read lands —
    // the item's kind is mount-frozen, so opening as 'youtube'
    // first would strand the embed even when a ready hosted
    // asset exists (the same reasoning as the resumeState wait
    // below; the read is one REST lookup).
    if (hostedAssetPending) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key === itemKey && st.item?.sessionId === sessionId) {
      if (st.mode === 'mini') st.expand();
      return;
    }
    // Catalogue #31: a FRESH open of a completed session waits
    // for the resume read above before opening. Opening first at
    // 0 and patching the position in afterwards would need an
    // epoch remount — startSeconds is mount-frozen — which is
    // exactly the restart this fix exists to avoid; the read is
    // one AsyncStorage lookup, and the already-held return above
    // means dock returns never wait for it.
    if (status === 'completed' && resumeState?.sessionId !== sessionId) return;
    const live = status === 'now_playing';
    // Catalogue #31: the resume rides the SAME mount-frozen
    // startSeconds the live offset uses, so the player starts at
    // the stored place with no post-mount seek and no epoch bump.
    // The gate is honest: only a position meaningfully inside
    // the recording resumes; anything else opens at 0. Live
    // sessions never reach this value — theirs is the live
    // offset, full stop.
    const resumeSeconds =
      status === 'completed' &&
      isResumableSessionPosition(resumeState?.seconds, durationSeconds)
        ? (resumeState?.seconds as number)
        : 0;
    st.open({
      key: itemKey,
      kind: isHosted ? 'hosted' : 'youtube',
      youtubeVideoId: video.youtube_video_id ?? null,
      videoRowId: video.id,
      title: session.title?.trim() || video.title?.trim() || 'Samagam',
      channelLine: presenterIsAdmin
          ? ADMIN_PRESENTER_TITLE
          : (session?.channel_title ?? video?.channel_title ?? officialChannel?.title ?? ''),
      thumbnailUrl:
        video.thumbnail_url ??
        (video.youtube_video_id
          ? `https://i.ytimg.com/vi/${video.youtube_video_id}/hqdefault.jpg`
          : null),
      sessionId,
      sessionStartedAt: session.scheduled_start_at,
      sessionDurationSeconds: durationSeconds,
      sessionLive: live,
      startSeconds: live ? offsetRef.current : resumeSeconds,
      hideControls: live,
      playerEpoch: 0,
      hostedLiveEdgeSeconds: live ? offsetRef.current : null,
      hostedSessionPaused: live ? sessionPaused : false,
    });
  }, [session, video, itemKey, isHosted, hostedAssetPending, status, joinReady, sessionId, officialChannel, presenterIsAdmin, durationSeconds, sessionPaused, resumeState]);

  // Steer #26 (SW v112): fetch the recording's own view count
  // once the session is known completed (see recordingViews).
  // State is set only inside the async callback (the
  // set-state-in-effect rule): the not-completed case clears
  // through the same path.
  useEffect(() => {
    let active = true;
    const ytId = video?.youtube_video_id ?? null;
    void (async () => {
      const next =
        status === 'completed' && ytId
          ? ((await fetchVideoMetadata(ytId).catch(() => null))?.viewCount ?? null)
          : null;
      if (active) setRecordingViews(next);
    })();
    return () => {
      active = false;
    };
  }, [status, video?.youtube_video_id]);

  // Live → completed while watching: the presentation flips with
  // the Samagam (chromeless live → replay with controls). This is
  // the ONE deliberate remount left in the model — it mirrors the
  // old in-screen key change ('playing' → 'replay') and happens
  // when the live event itself ends, never on a dock/expand.
  //
  // The remount hands the replay the VIEWER'S OWN position, never
  // 0 (SW v154 — user report, 9 Dec 2026: watching ~30 min behind
  // the edge in the intentional-DVR state above, the flip used to
  // restart the recording from the beginning the moment the
  // session's scheduled end passed, throwing away the half hour
  // he had still to hear). A behind viewer keeps playing through
  // his own delayed timeline to the recording's natural end; a
  // viewer AT the edge hands over a position at (or within a
  // report's width of) the duration, so the replay mounts at the
  // end and finishes at once — the clean end he had before. The
  // position sources, freshest first: this screen's bridge-fed
  // mirror; the host's telemetry mirror (the one that survives
  // when this screen remounted fresh on a dock return and its
  // own mirror has not been fed yet); the item's mount-frozen
  // start (the floor the instance began from — still never a
  // restart). playerTimeRef keeps the handed position too, so
  // the completed-session progress writer below keeps saving the
  // viewer's true place instead of the 0 the old flip forced.
  useEffect(() => {
    if (!itemKey) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key !== itemKey || st.item?.sessionId !== sessionId) return;
    if (status === 'completed' && st.item.sessionLive) {
      const telemetry = usePlaybackTelemetry.getState();
      const reported =
        playerTimeRef.current ??
        (telemetry.itemKey === itemKey ? telemetry.lastPositionSeconds : null) ??
        st.item.startSeconds ??
        0;
      const atSeconds = Math.max(
        0,
        Math.floor(
          durationSeconds != null ? Math.min(reported, durationSeconds) : reported,
        ),
      );
      st.updateItem({
        sessionLive: false,
        hideControls: false,
        startSeconds: atSeconds,
        playerEpoch: (st.item.playerEpoch ?? 0) + 1,
      });
      playerTimeRef.current = atSeconds;
    }
  }, [status, itemKey, sessionId, durationSeconds]);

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

  // Keep the held item's duration current for the host overlay's
  // edge derivation (live-controls redesign): the duration is
  // NOT mount-captured by the embed, so this patches WITHOUT an
  // epoch bump — no remount — whenever the loaded row's value
  // differs from the item's (a dock return opened before the
  // duration landed, a backfill arriving late).
  useEffect(() => {
    if (!itemKey) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key !== itemKey || st.item?.sessionId !== sessionId) return;
    if ((st.item.sessionDurationSeconds ?? null) === durationSeconds) return;
    st.updateItem({ sessionDurationSeconds: durationSeconds });
  }, [itemKey, sessionId, durationSeconds]);

  // (The host overlay's eye-chip count is no longer patched from
  // here — since SW v109 PlaybackHost owns the presence join and
  // publishes the count into the item itself; see the presence
  // ownership note beside the status derivation above.)

  // Slot measurement (mirrors WatchScreen): the host positions
  // its player exactly over this screen's player box.
  const measureSlot = useCallback(() => {
    const key = itemKeyRef.current;
    if (!key) return;
    slotRef.current?.measureInWindow((x, y, width, height) => {
      if (width > 0) usePlaybackStore.getState().setSlotRect({ key, x, y, width, height });
    });
  }, []);
  // TV fix (SW v104): the slot, poster and skeleton boxes historically
  // took their height from aspectRatio alone, which old TV Chromium
  // ignores — the player area collapsed to nothing. Measured explicit
  // heights (useAspectHeight) give the identical 16:9 boxes everywhere.
  const slotAspect = useAspectHeight();
  const posterAspect = useAspectHeight();
  const skeletonAspect = useAspectHeight();
  const handleSlotLayout = useCallback(
    (e: LayoutChangeEvent) => {
      slotAspect.onLayout(e);
      measureSlot();
    },
    [slotAspect, measureSlot],
  );
  // TV fit (SW v105): the stage is sized by BOTH viewport axes.
  // Width-only sizing made a wide TV's 16:9 stage taller than the
  // usable screen — the picture read as zoomed and pushed the
  // sheet down (user's TV verdict on v104). The stage may use at
  // most ~62% of the window height; when that binds, the width is
  // derived from the height cap and the box centres. Portrait
  // phones never reach the cap (it exceeds their width), so the
  // phone layout is byte-identical.
  //
  // SW v106 (browser-sweep defect 2): on wide screens the 62%
  // reserve was still too small — the stage measured ~1060 wide
  // on a 1920×1080 TV while the chat sat below the player. Wide
  // screens now get the YouTube-style layout (player left, live
  // chat in a right-hand rail — see the render) and a taller
  // reserve: the stage may use up to 80% of the window height,
  // which at 1080p with the 380px rail yields a ~1290×726 stage
  // instead of a ~1060×596 one floating in a black slab. The
  // phone formula is untouched.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const wideSession = windowWidth >= 1024;
  const [areaWidth, setAreaWidth] = useState(0);
  const onPlayerAreaLayout = useCallback((e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    setAreaWidth((prev) => (Math.abs(prev - w) > 1 ? w : prev));
  }, []);
  const stageHeightCapW = Math.floor(
    ((windowHeight * (wideSession ? 0.8 : 0.62)) * 16) / 9,
  );
  const stageBoxWidth = Math.max(
    0,
    Math.min(areaWidth > 0 ? areaWidth : Math.min(windowWidth, 1060), stageHeightCapW),
  );
  const stageBoxStyle = { width: stageBoxWidth, alignSelf: 'center' as const };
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
  // Expand settle (APK v3 item 3b): while a mini → full expand of
  // THIS session's item is settling, the slot shows no poster and
  // no spinner — the player lands first (same rule as Watch).
  const expandKey = usePlaybackStore((s) => s.expandKey);
  const settling = expandKey != null && itemKey != null && expandKey === itemKey;
  // SW v132 (blocks-watching fix): this re-measure must RETRY
  // until the rect lands — it used to fire one attempt plus a
  // 300 ms retry, the same one-shot shape as the focus effect
  // above. Every one of those attempts can be spent before the
  // slot exists: this screen's slot renders only once the
  // session data AND the join gate land (seconds after mount),
  // and the slot's own onLayout → handleSlotLayout path does
  // not reliably deliver for a branch-swap mount (proven by
  // instrumented CDP repro, 2 Dec 2026: the slot mounted at
  // 1292×727 with its ref live and measurable, its onLayout
  // never fired, and no measure attempt remained — slotRect
  // stayed null, the host bridged forever at mini geometry,
  // and the stage stayed black for as long as anyone waited;
  // the deep-link order won the same race by timing luck, the
  // dock-expand and Home-card orders lost it). The interval
  // keeps measuring every 500 ms while this screen holds the
  // item without a rect for it; the effect's own deps end it
  // the moment the rect lands (storeRectKey flips to itemKey),
  // on blur, and on unmount. measureSlot is a no-op until the
  // slot ref exists, so the early ticks cost nothing.
  useEffect(() => {
    if (!isFocused) return;
    if (!itemKey || storeItemKey !== itemKey || storeRectKey === itemKey) return;
    measureSlot();
    const t = setInterval(measureSlot, 500);
    return () => clearInterval(t);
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
          if (!cancelled && myState) {
            setJoined(myState === 'joined');
            setAmParticipant(true);
            // SW v109: a row already joined is this client's live
            // roster membership — mark it so PlaybackHost keeps the
            // heartbeat (and the eventual leave) if the viewer docks.
            if (myState === 'joined') markSessionRosterJoined(sessionId);
          }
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

  // ── Presence ────────────────────────────────────────────────────
  // SW v109: the JOIN is owned by PlaybackHost now (see the note
  // beside the status derivation) — this screen only observes via
  // useWatchingCount. Guests still count: the host tracks a guest
  // under the shared presenceIdentity id, a member under their
  // real user id, and presenceService's per-key settle keeps
  // screen-observation + host-join at ONE viewer per person.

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
          setAmParticipant(true);
          markSessionRosterJoined(sessionId);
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

  // Completed-total fetch (APK v3 item 5): runs for every viewer of
  // a COMPLETED session — the getter is RPC-first (migration 0017),
  // and a verified RPC total is a true total anyone may see. The
  // direct-read fallback is only taken into state when this viewer
  // may read the full roster (admin or a participant). Runs when the
  // status flips to completed too, so a viewer who sat through the
  // end sees the total appear.
  useEffect(() => {
    if (status !== 'completed') return;
    let active = true;
    void getSessionTotalJoined(sessionId).then((res) => {
      if (!active || !res) return;
      if (res.verified || user?.isAdmin || amParticipant) {
        setTotalJoined(res.total);
      }
    });
    return () => {
      active = false;
    };
  }, [status, user, amParticipant, sessionId]);

  // ── Live transport state (embed NOW PLAYING) ─────────────────────
  // The embed loads with controls=0, so the app draws the live
  // transport itself — in PlaybackHost's on-picture overlay
  // (live-controls redesign): play/pause from the embed's own
  // reported state, an elapsed-only position, and a scrub line
  // whose track ENDS at the live edge — the recording's total
  // length exists nowhere on this screen while the session is
  // live. This screen keeps only the session-side bookkeeping
  // the overlay reports back over the bridge: behindLive (which
  // gates drift correction) and the position ref.
  // The drag-down-on-the-video minimize gesture that lived here
  // was removed on the user's order (29 Nov 2026): docking now
  // happens ONLY via Back — the beforeRemove listener
  // (dock-on-leave, below) performs the dock, so the header back
  // and hardware back are the one path.
  // The overlay's ticking state (position, scrub, its own edge)
  // lives inside the overlay: the 500 ms position ticker and the
  // 1 s edge ticker used to re-render this ENTIRE screen — sheet,
  // chat card, meta — twice a second for the whole live session.
  // The screen now re-renders on real events only.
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
    // A deliberate sync seek (join, admin control, reconnect)
    // re-baselines the hosted drift policy just like a manual
    // scrub does — the policy resumes judging from the position
    // this seek establishes, at 1.0×.
    hostedDriftStateRef.current = { ...initialHostedDriftState };
    hostedLastReportedRef.current = null;
    if (isHosted && itemKeyRef.current) getHostedPlayer(itemKeyRef.current)?.setRate(1);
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

  // ── Hosted session presentation patches (player-system fix) ─────
  // The hosted player's live-edge cap and admin pause hold used to
  // be props on this screen's own player; now they travel on the
  // store item to PlaybackHost's instance, patched WITHOUT an epoch
  // bump (neither is mount-captured) — the edge at the same 1 s
  // cadence the in-screen ticker used, the pause flag whenever it
  // flips. (The embed overlay derives its OWN edge inside
  // PlaybackHost, so these patches run for hosted sessions only.)
  useEffect(() => {
    if (!isHosted || !itemKey) return;
    const patch = (edge: number | null) => {
      const st = usePlaybackStore.getState();
      if (st.item?.key !== itemKey || st.item?.sessionId !== sessionId) return;
      // SW v150 (audit P1): the 1 s edge tick publishes to the
      // telemetry store, not the item — patching the item here
      // replaced it every second and re-rendered the whole
      // PlaybackHost (stage tree included) for the entire live
      // session. The guard reads the telemetry value (seeded
      // from the item at open), so the tick still writes only
      // on change.
      const tel = usePlaybackTelemetry.getState();
      if (tel.itemKey === itemKey && tel.hostedLiveEdgeSeconds === edge) return;
      tel.patchTelemetry(itemKey, { hostedLiveEdgeSeconds: edge });
    };
    if (status !== 'now_playing') {
      patch(null);
      return;
    }
    const update = () =>
      patch(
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
  }, [status, session, durationSeconds, isHosted, control, itemKey, sessionId]);
  useEffect(() => {
    if (!isHosted || !itemKey) return;
    const st = usePlaybackStore.getState();
    if (st.item?.key !== itemKey || st.item?.sessionId !== sessionId) return;
    if ((st.item.hostedSessionPaused ?? false) === sessionPaused) return;
    st.updateItem({ hostedSessionPaused: sessionPaused });
  }, [isHosted, itemKey, sessionId, sessionPaused]);

  // ── Drift correction while playing ──────────────────────────────────
  useEffect(() => {
    // Suspended while an admin pause is open (Phase 6 §C): the group
    // position is frozen by derivation, and "correcting" a viewer
    // toward it would fight the hold — the force-sync effect above
    // owns every transition into and out of the pause.
    if (status !== 'now_playing' || !playerReady || behindLive || sessionPaused) return;
    if (isHosted) {
      // Hosted: the drift POLICY decides (hostedDriftPolicy.ts,
      // unit-verified). It reads the player's transport state and
      // whether its position is actually advancing, so a network
      // stall — position frozen while the derived target runs on —
      // is never mistaken for drift and never answered with a
      // buffer-discarding seek. Moderate gaps close by playback
      // rate; seeks are rare, cooldown-limited, and land a cushion
      // behind the edge.
      const timer = setInterval(() => {
        const reported = playerTimeRef.current;
        const last = hostedLastReportedRef.current;
        const advancing =
          reported != null && last != null && reported > last + 0.02;
        hostedLastReportedRef.current = reported;
        const target = deriveOffsetSeconds({
          scheduledStartAt: session?.scheduled_start_at ?? '',
          durationSeconds,
          nowMs: serverClock.nowMs(),
          control,
        });
        const decision = decideHostedDrift({
          targetSeconds: target,
          reportedSeconds: reported,
          advancing,
          playerPlaying: hostedPlayingRef.current,
          nowMs: Date.now(),
          state: hostedDriftStateRef.current,
        });
        hostedDriftStateRef.current = decision.state;
        if (decision.action === 'set-rate') {
          if (itemKeyRef.current) getHostedPlayer(itemKeyRef.current)?.setRate(decision.rate);
        } else if (decision.action === 'seek') {
          activeSeekTo(decision.toSeconds);
          // Every policy seek restores 1.0× alongside it, and the
          // advancing baseline resets: the player re-buffers at
          // the new position, and its frozen reports during that
          // window must read as a stall, not as fresh drift. The
          // position ref is deliberately NOT optimistically
          // overwritten — the player's own next report is the
          // truth about where it is.
          if (itemKeyRef.current) getHostedPlayer(itemKeyRef.current)?.setRate(1);
          hostedLastReportedRef.current = null;
        }
      }, HOSTED_DRIFT_CHECK_MS);
      return () => clearInterval(timer);
    }
    // Seek only on SUSTAINED drift (deep-research finding, 28 Nov
    // 2026): a seek costs 200-800 ms of disruption, and a single
    // noisy time report must not trigger one — two consecutive
    // out-of-tolerance checks (5 s apart for the embed) confirm the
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
      if (Math.abs(target - reported) > DRIFT_TOLERANCE_SECONDS) {
        strikes += 1;
        if (strikes >= 2) {
          strikes = 0;
          activeSeekTo(target);
          playerTimeRef.current = target;
        }
      } else {
        strikes = 0;
      }
    }, 5000);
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

  // ── Overlay transport reports (live-controls redesign) ────────────
  // The live transport lives in PlaybackHost's on-picture overlay
  // now; its committed scrubs and LIVE-pill resyncs arrive over
  // the bridge. A scrub lands the position ref immediately (the
  // embed's own next time report can be seconds away, and the
  // edge lock above reads this ref) and updates the intentionally-
  // behind flag with the same threshold the lock latches — the
  // lock keeps reconciling from the position reports as before.
  // A resync is exactly the sheet's Sync button: clear behind,
  // force-seek through the path that remounts when far.
  useEffect(() => {
    if (!itemKey || isHosted) return;
    const offSeek = onSessionUserSeek(itemKey, (seconds) => {
      playerTimeRef.current = seconds;
      const edge = deriveOffsetSeconds({
        scheduledStartAt: session?.scheduled_start_at ?? '',
        durationSeconds,
        nowMs: serverClock.nowMs(),
      });
      setBehindLive(seconds < edge - EMBED_BEHIND_THRESHOLD_SECONDS);
    });
    const offResync = onSessionResyncRequest(itemKey, () => {
      setBehindLive(false);
      seekToSessionPosition(true);
    });
    return () => {
      offSeek();
      offResync();
    };
  }, [itemKey, isHosted, session, durationSeconds, seekToSessionPosition]);

  // (The hosted playback URL is minted by PlaybackHost's
  // HostedWatchPlayer now — player-system fix: this screen no
  // longer mints or mounts anything. Its error + Retry surface
  // renders over this screen's slot in the host's player, and
  // the ready/time reports arrive over the hosted bridge.)

  const onToggleJoin = useCallback(async () => {
    if (!user || joinBusy) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      if (joined) {
        await leaveSession(sessionId, user.userId);
        setJoined(false);
        markSessionRosterLeft(sessionId);
      } else {
        await joinSession(sessionId, user.userId);
        setJoined(true);
        setAmParticipant(true);
        markSessionRosterJoined(sessionId);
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

  // Wide screens (SW v106): YouTube's live layout keeps the chat
  // beside the player, open — on a TV/desktop-width session the
  // chat rail therefore opens itself the first time the session
  // reads as NOW PLAYING. Seeded ONCE per screen mount: a viewer
  // who closes the rail is never fought, and phone widths never
  // seed (their panel still opens only from the chat card). The
  // seed uses React's adjust-state-during-render pattern (the
  // same one PlaybackHost's stage capture uses) — an effect
  // would trip the set-state-in-effect lint rule.
  const [wideChatSeeded, setWideChatSeeded] = useState(false);
  if (wideSession && !wideChatSeeded && status === 'now_playing') {
    setWideChatSeeded(true);
    setChatOpen(true);
  }

  // Leave the participants roster on unmount if still joined —
  // UNLESS the player still holds this session (SW v109): an
  // unmount here is almost always a dock into the mini player or
  // a hand-off, and the viewer is still watching. Leaving at that
  // moment was the roster half of the dock-drop (the alive joined
  // count fell while the mini played). While the store holds the
  // item, PlaybackHost owns the roster heartbeat and the eventual
  // leave (sessionRoster markers); the row is left for real only
  // when nothing plays the session anymore.
  const joinedRef = useRef(joined);
  const userRef = useRef(user);
  useEffect(() => {
    joinedRef.current = joined;
    userRef.current = user;
  }, [joined, user]);
  useEffect(() => {
    return () => {
      if (!joinedRef.current || !userRef.current) return;
      if (usePlaybackStore.getState().item?.sessionId === sessionId) return;
      markSessionRosterLeft(sessionId);
      void leaveSession(sessionId, userRef.current.userId).catch(() => undefined);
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

  // Dock on BLUR too (SW v113, TV-test re-check #30): removal is
  // not the only way to leave this screen. The bottom bar this
  // screen grew in v112 (StackTabBar) NAVIGATES to MainTabs —
  // this screen stays in the stack, blurred, never removed, so
  // beforeRemove never fired and the session stayed in 'full'
  // mode on a hidden screen: PlaybackHost's park-pause paused it
  // in a hidden iframe, no mini appeared on the destination tab,
  // and there was no resume/expand/close from there — the exact
  // strand the re-check found. Blur is the universal leave
  // signal (tab bar, a pushed screen, a navigate away): docking
  // on blur makes every leave behave like Back. dockSession is
  // idempotent for an already-held item (it re-writes the same
  // progress value and minimize() is a mode flip), so the
  // beforeRemove that follows a Back costs nothing extra.
  // Presence does not regress: the host owns the join and a
  // docked item keeps it (the v111 live-verified behaviour).
  const dockSessionRef = useRef(dockSession);
  useEffect(() => {
    dockSessionRef.current = dockSession;
  }, [dockSession]);
  const wasFocusedRef = useRef(false);
  useEffect(() => {
    if (isFocused) {
      wasFocusedRef.current = true;
      return;
    }
    if (!wasFocusedRef.current) return;
    wasFocusedRef.current = false;
    dockSessionRef.current();
  }, [isFocused]);

  // Re-expand on focus return (SW v113, #30 twin): if the store
  // still holds THIS session's item in the dock (the viewer went
  // to a pushed screen — Channel, SignIn — and came back), the
  // surface takes it back full-size instead of leaving a mini
  // floating over the session page. The surface-open effect's
  // already-held branch does this when its deps change; focus is
  // the moment it must happen regardless of deps.
  useEffect(() => {
    if (!isFocused) return;
    const st = usePlaybackStore.getState();
    if (st.item?.sessionId === sessionId && st.mode === 'mini') st.expand();
  }, [isFocused, sessionId]);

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
      // Presence needs no explicit leave here any more (SW v109):
      // the host owns the join, and presenceService's own lifecycle
      // untracks on pagehide. The ROSTER row is still left for real
      // — the page itself is going away, docked or not.
      if (joinedRef.current && userRef.current) {
        markSessionRosterLeft(sessionId);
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
      <View style={[styles.root, wideSession && styles.rootWide]}>
        {/* The skeleton mirrors the loaded layout (loading-state
            audit, 28 Nov 2026): the player block sits in the same
            black, centred, max-width playerArea as the real player
            — uncapped, its 16:9 block outgrew wide viewports and
            the label read as floating in a pale void. */}
        <View style={[styles.playerArea, wideSession && styles.playerAreaWide, { marginTop: insets.top }]} onLayout={onPlayerAreaLayout}>
          <View style={[styles.playerSkeleton, skeletonAspect.heightStyle, stageBoxStyle]} onLayout={skeletonAspect.onLayout}>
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
  // Player actions only work once the host's instance is mounted:
  // for hosted sessions that is when this screen has handed the
  // item over (the surface-open effect) — the bridge handle is
  // null until then and the transport calls no-op, exactly like a
  // null ref did. YouTube embeds mount from the video id directly.
  const canControlPlayer = isHosted ? video != null : video?.youtube_video_id != null;
  return (
    <View style={[styles.root, wideSession && styles.rootWide]}>
      {/* Wide layout (SW v106): at ≥1024px the content sits in a
          centred row — player + sheet in the main column, the
          live-chat panel in a 380px right rail when open (the
          YouTube live layout; the wide seed above opens it for
          a live session). The two wrapper Views collapse to a
          plain flex:1 column at phone widths, so the phone tree
          lays out exactly as before. */}
      <View style={wideSession ? styles.wideRow : styles.stackWrap}>
        <View style={wideSession ? styles.wideMain : styles.stackWrap}>
      {/* Player area (pinned at top, per reference). The marginTop
          is the status-bar inset (APK v3 item 2, user screenshots
          30 Nov 2026): this screen has NO header above the player —
          the back control lives in the sheet below — so without it
          the player frame sat flush against the status bar on
          native. Same pattern as WatchScreen's playerWrap. On web
          insets.top is 0 and the layout is unchanged. */}
      <View style={[styles.playerArea, wideSession && styles.playerAreaWide, { marginTop: insets.top }]} onLayout={onPlayerAreaLayout}>
        {/* Phase 9: NOTHING of ours overlays the player (same rule as
            Watch, round-3). The back control lives in the sheet's
            header zone below — previously it was a dark circle over
            the player, the third back placement in the app. */}
        <View>
          <View>
        {showEmbed && (isHosted || video.youtube_video_id) && (!isPlaying || joinReady) ? (
          // Seamless surface (seamless-player fix; hosted joined
          // in the player-system fix): a measured SLOT, not a
          // player — PlaybackHost's single instance covers it, and
          // keeps covering it (shrunk) when this screen docks. The
          // poster + spinner inside are the loading face until the
          // host lands, exactly like the plain Watch slot. The
          // surface-open effect above hands the session to the
          // host under the same gate this branch renders by. For a
          // hosted session the host's player also carries the
          // mint error + Retry face over this slot — no error
          // state of this screen's own is needed here any more.
          <View ref={slotRef} onLayout={handleSlotLayout} style={[styles.slotBox, slotAspect.heightStyle, stageBoxStyle]}>
            {settling ? null : thumbnailUrl ? (
              <Image source={{ uri: thumbnailUrl }} style={[styles.thumbnail, slotAspect.heightStyle]} contentFit="cover" cachePolicy="memory-disk" />
            ) : (
              <View style={[styles.thumbnail, styles.thumbnailEmpty, slotAspect.heightStyle]}>
                <Image source={require('../../../assets/icon.png')} style={styles.thumbnailFallbackMark} contentFit="contain" />
              </View>
            )}
            {settling ? null : (
              <View style={styles.slotSpinner}>
                <ActivityIndicator color="#FFFFFF" />
              </View>
            )}
          </View>
        ) : (
          <View style={[styles.thumbnailWrap, stageBoxStyle]} onLayout={posterAspect.onLayout}>
            {thumbnailUrl ? (
              <Image source={{ uri: thumbnailUrl }} style={[styles.thumbnail, posterAspect.heightStyle]} contentFit="cover" cachePolicy="memory-disk" />
            ) : (
              <View style={[styles.thumbnail, styles.thumbnailEmpty, posterAspect.heightStyle]}>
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
        {/* ── Live transport (live-controls redesign) ───────────────
            NOTHING renders below the player for a live session:
            the embed runs chromeless (controls=0) and its ONE
            control set is PlaybackHost's on-picture overlay —
            centre play/pause, a gradient-scrim bottom row
            (play/pause, ELAPSED only, LIVE pill resync,
            fullscreen) and the red live line flush with the
            picture's bottom edge, scrub capped at the live edge.
            The overlay's scrubs/resyncs report back over the
            bridge (see the overlay-transport subscription
            above). Hosted sessions keep the hosted player's own
            in-player controls — rendered by PlaybackHost's single
            instance over the slot above, like everything else on
            this surface since the player-system fix. The sheet
            below therefore starts directly under the player. */}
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
          at the screen's bottom edge. Closing returns the sheet.
          SW v106: on wide screens the panel instead docks into
          the right rail (rendered after the sheet below) and the
          sheet stays in the main column — this below-player swap
          is therefore phone-width only. */}
      {!wideSession && chatOpen ? (
        <View
          style={styles.chatPanelHost}
          ref={chatPanelRef}
          onLayout={measureChatPanel}
        >
          <SessionChat
            variant="panel"
            sessionId={sessionId}
            participantCount={presenceCount ?? undefined}
            keyboardVerticalOffset={chatPanelTopY ?? 0}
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
        {!isPlaying && (isCompleted ? totalJoined : joinedCount) != null ? (
          <View style={styles.countsRow}>
            <View style={styles.countChip}>
              <MaterialIcons name="group" size={15} color={colors.textSecondary} />
              <Text style={styles.countChipText}>{`${
                isCompleted ? totalJoined : joinedCount
              } joined`}</Text>
            </View>
            {/* Steer #26 (SW v112): the recording's own YouTube
                views as a SEPARATE chip in the same row — labelled
                as the recording's views, alongside "N joined",
                never merged with it. Hidden when unavailable. */}
            {isCompleted && recordingViews != null ? (
              <View style={styles.countChip}>
                <MaterialIcons name="play-arrow" size={15} color={colors.textSecondary} />
                <Text style={styles.countChipText}>
                  {`▷ ${formatCount(recordingViews)} views on YouTube`}
                </Text>
              </View>
            ) : null}
          </View>
        ) : isCompleted && recordingViews != null ? (
          // The views chip must not depend on the joined chip's
          // visibility gate: a guest who may not see a joined
          // total still sees the recording's public views.
          <View style={styles.countsRow}>
            <View style={styles.countChip}>
              <MaterialIcons name="play-arrow" size={15} color={colors.textSecondary} />
              <Text style={styles.countChipText}>
                {`▷ ${formatCount(recordingViews)} views on YouTube`}
              </Text>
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
            sangat opening it land in this same live Samagam. Like
            joined the row on 30 Nov 2026 (user report: it was
            missing here) wired to the real video_likes rows — see
            onToggleSessionLike. Dislike stays absent: no dislike
            backend exists, and a dead icon would be theatre. */}
        <View style={styles.channelBand}>
          {presenterIsAdmin ? (
            // Admin presenter (item 10): the uploader's in-app DP
            // when readable — their BUILT-IN AVATAR PICK first
            // (item E: the same avatar their app header shows,
            // never the Gmail photo when a pick exists), then the
            // photo, else the standard initial fallback — never a
            // channel avatar, and not a tap target (no channel page).
            <View style={styles.channelPress}>
              {/* The admin's DP wears the red-and-white ring
                  (user order, 30 Nov 2026 — AdminAvatarRing): this
                  branch IS the admin presenter, so the ring is
                  unconditional here. The picture renders at the
                  ring's inner size; the band layout never moves. */}
              <AdminAvatarRing size={40}>
                {(inner) => {
                  const avatarSize = { width: inner, height: inner, borderRadius: inner / 2 };
                  return (
                    <View style={[styles.channelAvatarClip, avatarSize]}>
                      {presenterBuiltInSource ? (
                        <View style={[avatarSize, styles.avatarBuiltInDisc]}>
                          <Image
                            source={presenterBuiltInSource}
                            style={avatarSize}
                            contentFit="cover"
                            contentPosition="top"
                          />
                        </View>
                      ) : presenterProfile?.avatarUrl ? (
                        <Image
                          source={{ uri: presenterProfile.avatarUrl }}
                          style={avatarSize}
                          contentFit="cover"
                          cachePolicy="memory-disk"
                        />
                      ) : (
                        <View style={[avatarSize, styles.avatarFallback]}>
                          <Text style={styles.avatarInitial}>A</Text>
                        </View>
                      )}
                    </View>
                  );
                }}
              </AdminAvatarRing>
              <View style={styles.channelLines}>
                <Text style={styles.channelNameText} numberOfLines={1} ellipsizeMode="tail">
                  {ADMIN_PRESENTER_TITLE}
                </Text>
              </View>
            </View>
          ) : bandChannel || bandTitle ? (
            <Pressable
              style={({ pressed }) => [styles.channelPress, pressed && styles.pressed]}
              onPress={() => navigation.navigate('Channel', { channelId: bandChannelId })}
              accessibilityRole="button"
              accessibilityLabel={`View channel ${bandTitle}`}
            >
              <View style={styles.channelAvatarClip}>
                {bandChannel?.avatarUrl ? (
                  <Image
                    source={{ uri: bandChannel.avatarUrl }}
                    style={styles.channelAvatar}
                    contentFit="cover"
                    cachePolicy="memory-disk"
                  />
                ) : (
                  <View style={[styles.channelAvatar, styles.avatarFallback]}>
                    <Text style={styles.avatarInitial}>
                      {bandTitle.charAt(0).toUpperCase()}
                    </Text>
                  </View>
                )}
              </View>
              <View style={styles.channelLines}>
                <Text style={styles.channelNameText} numberOfLines={1} ellipsizeMode="tail">
                  {bandTitle}
                </Text>
                {bandChannel?.subscriberCount != null ? (
                  <Text style={styles.channelMeta} numberOfLines={1}>
                    {`${formatCount(bandChannel.subscriberCount)} subscribers`}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          ) : (
            <View style={styles.channelPress} />
          )}
          <View style={styles.bandActions}>
            <Pressable
              onPress={onToggleSessionLike}
              hitSlop={4}
              style={({ pressed }) => [styles.likeBandButton, pressed && styles.bandIconPressed]}
              accessibilityRole="button"
              accessibilityLabel="Like this Samagam"
              accessibilityState={{ selected: likeView?.likedByMe ?? false }}
            >
              <MaterialIcons
                name={likeView?.likedByMe ? 'thumb-up' : 'thumb-up-off-alt'}
                size={22}
                color={colors.text}
              />
              {likeView?.status === 'ready' && likeView.count > 0 ? (
                <Text style={styles.likeBandCount}>{formatCount(likeView.count)}</Text>
              ) : null}
            </Pressable>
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
            {/* Watching needs no account for anyone (standing rule,
                user 30 Nov 2026) — hosted recordings included; the
                old members-only wording here is gone with the gate. */}
            {'This Samagam has ended. You can watch the full recording above.'}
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
        {/* SW v107: on the wide layout the mounted chat RAIL is
            the one chat surface — while it is up, this collapsed
            preview strip below the title is suppressed (the
            sweep photographed both at once: rail on the right,
            a second "Live chat · NOW PLAYING" strip in the
            sheet). With the rail closed the strip stays — it is
            how the rail is opened on wide, and it remains the
            phone layout's only chat entry. */}
        {wideSession && chatOpen ? null : (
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
        )}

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
        </View>
        {wideSession && chatOpen ? (
          // The wide chat rail (SW v106): the SAME panel instance
          // contract as the phone's below-player host — same ref,
          // same window-Y measurement for the keyboard offset —
          // only its parent changes. It renders beside the player
          // instead of replacing the sheet.
          <View style={styles.wideRail}>
            <View
              style={styles.chatPanelHost}
              ref={chatPanelRef}
              onLayout={measureChatPanel}
            >
              <SessionChat
                variant="panel"
                sessionId={sessionId}
                participantCount={presenceCount ?? undefined}
                keyboardVerticalOffset={chatPanelTopY ?? 0}
                hasJoined={joined}
                onJoinPress={() => void onToggleJoin()}
                onSignInPress={() => {
                  setChatOpen(false);
                  navigation.navigate('SignIn');
                }}
                onClose={() => setChatOpen(false)}
              />
            </View>
          </View>
        ) : null}
      </View>
      {/* Steer #30 (SW v112, direct user order "All fixed krr"):
          the standard bottom bar, like every other stack screen
          (History, Sessions list, Channel… render StackTabBar) —
          SessionWatch was the odd one out, a dead end whose only
          exits were Back or the dock. In-flow at the root's foot:
          it takes layout space, so it cannot overlap the player,
          the sheet or the chat panel (the panel's composer now
          pins above the bar instead of the screen edge). The
          mini dock needs no adjustment — PlaybackHost already
          reserves a full bottom-bar height above EVERY route,
          so a docked other item floats above this bar exactly as
          it does over the tab bar. No tab is highlighted: this
          screen belongs to no tab. */}
      <StackTabBar navigation={navigation} />
      <Toast message={toast} />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.playerBackground },
  // Wide layout (SW v106): the root behind the stage stops being
  // black edge-to-edge — with the stage shrink-wrapped in its
  // column, a black root read as a full-width black slab with
  // the picture centred in it (browser-sweep defect 2). The
  // page background takes over; the stage box itself
  // (slotBox / thumbnailWrap) keeps the player black.
  rootWide: { backgroundColor: colors.background },
  stackWrap: { flex: 1 },
  wideRow: {
    flex: 1,
    flexDirection: 'row',
    alignSelf: 'center',
    width: '100%',
    maxWidth: 1720,
    gap: spacing.lg,
    paddingHorizontal: spacing.lg,
  },
  // SW v109 (#30): the main column is capped at the width it has
  // when the chat rail is OPEN (row 1720 − row padding 32 − rail
  // 380 − gap 16 = 1292). The rail seeds open only for a LIVE
  // session, so a completed replay used to take the whole row —
  // the catalogue measured its stage at ~1570×800 against the
  // live path's ~1292×727 on the same TV. With the cap, live and
  // completed share one geometry; the rail's zone simply stays
  // empty when the rail is closed, as on YouTube's watch page.
  wideMain: { flex: 1, minWidth: 0, maxWidth: 1292 },
  wideRail: { width: 380, flexShrink: 0 },
  // 1292 to match wideMain's cap: inside the loaded layout the
  // area is bounded by the column anyway; the loading skeleton
  // renders this area at root level, where the same cap keeps
  // the skeleton in the loaded geometry (no jump on load).
  playerAreaWide: { maxWidth: 1292 },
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
  // Built-in avatar disc (item E): the picked avatars are
  // transparent busts, not square photos — they sit on the
  // surface-variant disc, framed from the top (UserAvatar's
  // builtInDisc treatment, mirrored for this band's clip).
  avatarBuiltInDisc: { backgroundColor: colors.surfaceVariant },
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
  // The band's Like control: a bandIcon-height pill that grows
  // sideways for the real count (30 Nov 2026).
  likeBandButton: {
    height: 40,
    minWidth: 40,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  likeBandCount: { fontSize: 13, fontWeight: '600', color: colors.text },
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
  // The live transport's styles live with the overlay itself
  // (PlaybackHost's SessionLiveOverlay — live-controls redesign):
  // nothing is styled for a below-player bar any more.
});
