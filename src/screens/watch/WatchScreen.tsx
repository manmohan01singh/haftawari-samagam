import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useIsFocused } from '@react-navigation/native';
import { CardActionSheet } from '../../components/common/CardActionSheet';
import { AdminAvatarRing } from '../../components/common/AdminAvatarRing';
import { RequireAuthSheet } from '../../components/common/RequireAuthSheet';
import { EmptyState } from '../../components/common/EmptyState';
import { LinkedText } from '../../components/common/LinkedText';
import { Toast, useToast } from '../../components/common/Toast';
import { shareContent, shareFeedback } from '../../lib/share';
import { FeedCard } from '../../components/video/FeedCard';
import { YouTubePlayer, type YouTubePlayerHandle } from '../../components/video/YouTubePlayer';
import { HostedWatchPlayer, type HostedPlayerHandle } from '../../components/video/HostedWatchPlayer';
import {
  apiCardData,
  supabaseCardData,
  formatDateLine,
  type CardVideoData,
} from '../../components/video/cardData';
import { useAuth } from '../../features/auth';
import { ChatPreviewCard, SessionChat } from '../../features/chat/components';
import {
  CommentsPreviewRow,
  VideoCommentsSheet,
  useVideoEngagement,
} from '../../features/watch';
import { sessionShareUrl, watchShareUrl } from '../../navigation/linking';
import { useCurrentChatUser } from '../../features/chat/useSessionChat';
import { useWatchingCount } from '../../features/presence/useWatchingCount';
import { ensureDefaultFollowsSeeded, useChannelFollow, useOfficialChannel } from '../../features/channel';
import {
  ADMIN_PRESENTER_TITLE,
  fetchPresenterProfile,
  isAdminPresenter,
  type PresenterProfile,
} from '../../features/channel/presenter';
import { avatarById } from '../../config/avatars';
import { uploadsPlaylistIdFor } from '../../features/channels/channelsService';
import { getChannelInfoCached, getLiveCached, getUploadsPageCached } from '../../features/channels/channelCache';
import {
  playbackItemMatchesVideo,
  usePlaybackStore,
  type PlaybackItem,
} from '../../features/playback/playbackStore';
import { writeHistoryProgressForItem } from '../../features/playback/historyWrite';
import { FACADE_DEADLINE_MS } from '../../features/sessions/embedErrors';
import { usePreferencesStore } from '../../features/settings/preferencesStore';
import { AddToPlaylistSheet } from '../../features/library';
import { formatCount } from '../../lib/format';
import { contentKeyFor, dedupeByTitleHard } from '../../lib/contentDedupe';
import { FEED_LIST_PERF } from '../../lib/listPerf';
import { isSupabaseConfigured } from '../../lib/supabase';
import { useAspectHeight } from '../../lib/useAspectHeight';
import {
  OFFICIAL_CHANNEL_HANDLE,
  OFFICIAL_CHANNEL_ID,
  fetchVideoMetadata,
  freshCachedMetadata,
  isShortVideo,
  peekCachedMetadata,
  type YouTubeChannelInfo,
  type YouTubeVideoMetadata,
} from '../../lib/youtube';
import {
  fetchSavedVideoIds,
  fetchUpNext,
  fetchVideoByRowId,
  fetchVideoByYoutubeId,
  recordWatchHistory,
  resolvePublishedRowId,
  setVideoSaved,
} from '../../lib/videos';
import { layout, nativeApp, radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import { goBackOrTab } from '../../navigation/safeBack';
import { BackButton } from '../../components/layout/StackHeader';
import { recordLocalWatch } from '../../features/library/localHistory';
import { ICON_HIT_SLOP } from '../../lib/touch';
import type { Video, VideoSource } from '../../types/database';
import type { RootStackParamList } from '../../navigation/types';

type Props = NativeStackScreenProps<RootStackParamList, 'Watch'>;

interface ResolvedWatch {
  /** NULL for hosted rows — they have no YouTube id (migration 0005). */
  youtubeVideoId: string | null;
  /** Media source; rows fetched before migration 0005 default to 'youtube'. */
  source: VideoSource;
  title: string;
  description: string;
  channelId: string | null;
  channelTitle: string;
  metaLine: string;
  thumbnailUrl: string | null;
  /** Real duration (API contentDetails or the catalogue row). */
  durationSeconds: number | null;
  row: Video | null;
  /** True only when the YouTube API itself reports this video live. */
  isLive: boolean;
  /** YouTube's own like count for the video (API statistics), when
   *  known — the Like button displays THIS number (fix round 6,
   *  #13), with the sangat member's own like added on top when
   *  they have tapped it. */
  ytLikeCount?: number | null;
  /** SW v115: true only for the docked-item paint seed — never
   *  cached, always replaced by the real resolve in the same
   *  mount. */
  provisional?: boolean;
}

/**
 * Resolved-watch cache (SW v115, rail-tap load UX).
 *
 * A tap on the Continue Watching rail / History card of the video
 * CURRENTLY DOCKED expands the dock and navigates here — but this
 * screen used to re-resolve from scratch on every mount: its
 * state was keyed by the exact param form (`row:<id>` vs the
 * YouTube id), so a form the buried/fresh route hadn't used
 * missed everything and the screen paid the full resolve (row
 * fetch + metadata, ~10 s on a cold TV) behind "Loading
 * recording…" skeletons — while the host player underneath had
 * bridged correctly the whole time. Resolutions are now cached
 * module-level under BOTH id forms (10 min): a hit seeds the
 * screen's very first state, so a docked-match landing paints
 * instantly with no loading state at all, and the resolve effect
 * still runs behind it and merges fresh data in. A cold cache
 * with a matching docked item seeds a provisional resolution from
 * the item itself (the title/channel/thumbnail the dock already
 * shows); the real resolve replaces it within the same mount.
 */
const RESOLVED_WATCH_CACHE_TTL_MS = 10 * 60_000;
const resolvedWatchCache = new Map<
  string,
  { resolved: ResolvedWatch; at: number }
>();

function readResolvedWatchCache(
  videoRowId: string | null,
  youtubeVideoId: string | null,
): ResolvedWatch | null {
  const keys = [
    videoRowId ? `row:${videoRowId}` : null,
    youtubeVideoId ? `yt:${youtubeVideoId}` : null,
  ];
  for (const key of keys) {
    if (!key) continue;
    const hit = resolvedWatchCache.get(key);
    if (hit && Date.now() - hit.at < RESOLVED_WATCH_CACHE_TTL_MS) return hit.resolved;
  }
  return null;
}

function writeResolvedWatchCache(resolved: ResolvedWatch): void {
  const entry = { resolved, at: Date.now() };
  if (resolved.row?.id) resolvedWatchCache.set(`row:${resolved.row.id}`, entry);
  if (resolved.youtubeVideoId) {
    resolvedWatchCache.set(`yt:${resolved.youtubeVideoId}`, entry);
  }
  // The cache is a paint accelerator, not a store: keep it small.
  while (resolvedWatchCache.size > 60) {
    const oldest = resolvedWatchCache.keys().next().value;
    if (oldest === undefined) break;
    resolvedWatchCache.delete(oldest);
  }
}

function provisionalResolvedFromItem(item: PlaybackItem): ResolvedWatch {
  return {
    youtubeVideoId: item.youtubeVideoId,
    source: item.kind === 'hosted' ? 'hosted' : 'youtube',
    title: item.title,
    description: '',
    channelId: null,
    channelTitle: item.channelLine,
    metaLine: '',
    thumbnailUrl: item.thumbnailUrl,
    durationSeconds: item.sessionDurationSeconds ?? null,
    row: null,
    isLive: false,
    provisional: true,
  };
}

/**
 * Watch screen (reference §5 geometry): player pinned at the top, then
 * a white sheet with 20px rounded top corners overlapping the player's
 * bottom edge holding title, metadata, channel row, action row and
 * description; Up Next continues below as full feed cards.
 *
 * Playback is the OFFICIAL YouTube embed only, mounted lazily after
 * the navigation transition settles so the screen opens smoothly.
 * Session (Samagam) playback + live chat arrive in Phase 3; this
 * screen plays archive recordings.
 */
export function WatchScreen({ route, navigation }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // Expanded player must clear the status bar on edge-to-edge
  // Android (first-APK fix); the mini bar is a bottom bar, exempt.
  const insets = useSafeAreaInsets();
  const { videoRowId, youtubeVideoId, sessionId, startSeconds: routeStartSeconds } = route.params;
  // Session convergence (SW v106, browser-sweep defect 5): a
  // session opened on THIS route (an old /watch?sessionId= share
  // link — nothing in the app navigates here with a sessionId;
  // session cards and shares all use /session/:id) used to play
  // on this screen's legacy in-screen player: the plain Watch
  // embed with FULL native YouTube controls — seek bar, total
  // duration and all — even while the session was LIVE. That is
  // a second, wrong player instance for a session (the v85
  // chromeless rule: a live session's ONE player is
  // PlaybackHost's session embed on the SessionWatch surface,
  // which owns presence, chat, sync and the live overlay), and a
  // seek on the native bar threw the viewer out of the live
  // window with no sync path back. Sessions now converge on
  // their own surface: replace this route with SessionWatch
  // before anything here mounts a player. Plain watches (no
  // sessionId) are untouched.
  useEffect(() => {
    if (sessionId) {
      navigation.replace('SessionWatch', { sessionId });
    }
  }, [sessionId, navigation]);
  const { user, isAdmin } = useAuth();
  const autoplayEnabled = usePreferencesStore((s) => s.autoplay);
  // Desktop theatre (fix round 4, Chat 2 #12): on wide screens a
  // plain watch becomes two columns — player + details on the
  // left (capped at 1280 so the 16:9 box stays inside the
  // viewport), Up Next as a rail on the right — instead of one
  // narrow centred column with empty margins. Phones, session
  // watches and the mini state keep the single column untouched.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const wideTheatre = windowWidth >= 1280 && !route.params.sessionId;
  // TV fit (SW v105): cap the watch column by viewport HEIGHT as
  // well as width (same rule as SessionWatchScreen): the 16:9
  // stage may use at most ~62% of the window height, so on a very
  // wide/short TV viewport the stage shrinks to fit instead of
  // reading as zoomed. Portrait phones never reach the cap.
  // Catalogue #21 (TV test, 30 Nov 2026): in the WIDE theatre the
  // 62% reserve was the binding constraint at 1919×998 — it held
  // the player to ~1100px inside a 1280px column and left a dead
  // band beside/under it. SessionWatch's wide layout already
  // uses an 80% reserve for exactly this reason (its SW v106
  // note); the wide theatre now takes the same 80% so the player
  // fills its column. The phone/non-wide formula is unchanged.
  const stageHeightCapW = Math.floor(
    ((windowHeight * (wideTheatre ? 0.8 : 0.62)) * 16) / 9,
  );
  const officialChannel = useOfficialChannel();
  // The resolved video is stored keyed by its route params; loading and
  // error are derived from whether the stored entry matches the current
  // params (no synchronous setState in the fetch effect).
  const watchKey = `${videoRowId ?? ''}|${youtubeVideoId ?? ''}`;
  const [watchState, setWatchState] = useState<{
    key: string;
    resolved: ResolvedWatch | null;
    error: string | null;
  }>(() => {
    // SW v115: seed from the resolved-watch cache (either id
    // form), else from the currently docked item when this open
    // IS that item — a docked-match landing then has a resolved
    // watch from its first render: no "Loading recording…", no
    // skeletons. The resolve effect below still runs and merges
    // the authoritative data in.
    const cached = readResolvedWatchCache(videoRowId ?? null, youtubeVideoId ?? null);
    if (cached) return { key: watchKey, resolved: cached, error: null };
    const docked = usePlaybackStore.getState().item;
    if (
      docked &&
      !sessionId &&
      playbackItemMatchesVideo(docked, videoRowId ?? null, youtubeVideoId ?? null)
    ) {
      return { key: watchKey, resolved: provisionalResolvedFromItem(docked), error: null };
    }
    // SW v116 (Item 5): a cold open by YouTube id seeds a
    // provisional from the metadata funnel's newest copy (any
    // age — the card the viewer tapped just painted from this
    // data), or from the bare id when the funnel holds nothing:
    // the embed needs ONLY the id, so the player mounts and
    // starts loading on the first frame instead of waiting out
    // the catalogue-row round-trip behind ~10 s of skeleton
    // (the v115 re-check's cold Watch). The resolve effect
    // merges the authoritative row/metadata over the
    // provisional — same playerKey, so the host item updates
    // in place and the player never restarts.
    if (youtubeVideoId && !sessionId) {
      const peek = peekCachedMetadata(youtubeVideoId)?.meta ?? null;
      return {
        key: watchKey,
        resolved: {
          youtubeVideoId,
          source: 'youtube',
          title: peek?.title ?? '',
          description: '',
          channelId: null,
          channelTitle: peek?.channelTitle ?? '',
          metaLine: '',
          thumbnailUrl: peek?.thumbnailUrl ?? null,
          durationSeconds: peek?.durationSeconds ?? null,
          row: null,
          isLive: peek?.liveBroadcastContent === 'live',
          provisional: true,
        },
        error: null,
      };
    }
    return { key: '', resolved: null, error: null };
  });
  const resolved = watchState.key === watchKey ? watchState.resolved : null;
  const error = watchState.key === watchKey ? watchState.error : null;
  const loading = watchState.key !== watchKey;
  // SW v115: every authoritative resolution feeds the cache
  // (provisional seeds carry no row and are skipped — they are
  // paint, not data).
  useEffect(() => {
    if (resolved && !resolved.provisional && (resolved.row || resolved.youtubeVideoId)) {
      writeResolvedWatchCache(resolved);
    }
  }, [resolved]);
  const [channel, setChannel] = useState<YouTubeChannelInfo | null>(null);
  // Admin presenter (APK v3 item 10, user 30 Nov 2026): a catalogue
  // row whose channel_id is the 'admin' sentinel is presented by
  // the uploading admin — the channel row shows their real DP when
  // readable (profiles RLS: self/admins only, else the initial
  // fallback) with "Uploaded by Admin", and the Follow pill is
  // hidden (there is no channel to follow).
  const presenterAdmin = isAdminPresenter(resolved?.row?.channel_id);
  const presenterUserId = presenterAdmin ? (resolved?.row?.created_by ?? null) : null;
  // Presenter channel (viewer fix, 30 Nov 2026): a catalogue /
  // hosted row presented under a PICKED channel (row.channel_id,
  // written by the presenter flows) heads its Watch page with
  // THAT channel — logo, name, handle, follow pill. The old
  // build resolved EVERY row's channel as the official channel,
  // so a picked presenter's logo never appeared here either.
  const rowPresenterChannelId =
    resolved?.row?.channel_id && !isAdminPresenter(resolved.row.channel_id)
      ? resolved.row.channel_id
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
  // Bell pill (reference §5): the Subscribed pill's geometry — bell +
  // chevron in a light-grey pill. There is no subscriptions backend,
  // so this drives the honest DEVICE-LOCAL follow state shared with
  // the Channel/Search screens (useChannelFollow): it never claims a
  // YouTube subscription and never changes any subscriber count.
  // The pill follows the WATCHED video's channel (fix round 5,
  // #18): resolved.channelId wins over the fetched channel info,
  // which wins over the official default — and the seed-then-reload
  // below matches the Channel screen, so both pages always agree.
  const { following, toggleFollow, reload: reloadFollow } = useChannelFollow(
    rowPresenterChannelId ?? resolved?.channelId ?? channel?.channelId ?? OFFICIAL_CHANNEL_ID,
  );
  useEffect(() => {
    void ensureDefaultFollowsSeeded().then(() => reloadFollow());
    // Once per mount: seeding is idempotent and reload reads the
    // post-seed value for whichever channel the pill then shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  // Mini player (round-4, user's direct ask): collapsing the watch
  // view into a bottom mini bar WITHOUT unmounting the player — the
  // YouTubePlayer element never leaves the tree (see the player
  // element below), only its container's style changes, so playback
  // continues across collapse/expand with no restart.
  const [mini, setMini] = useState(false);
  // Phase E: a PLAIN watch (no sessionId) plays through the root
  // persistent player (see the Phase E block below); a SESSION
  // watch keeps its in-screen player + mini bar.
  const persistent = !sessionId;
  // THE minimize path (user order, 29 Nov 2026): Back — and only
  // Back — docks the player. A plain watch minimizes to the
  // persistent bar and leaves the screen; a session watch
  // collapses to the in-screen mini bar. The header drag-down
  // gesture and the chevron "Minimise player" button that also
  // lived here were removed on the same order: no gesture, no
  // separate mini button — Back does it.
  const minimizeAndLeave = useCallback(() => {
    if (persistent) {
      const st = usePlaybackStore.getState();
      // This screen's frozen player key (the same expression
      // playerKey freezes below — declared later in the file).
      const myKey = youtubeVideoId ?? (videoRowId ? `row:${videoRowId}` : null);
      if (st.item && myKey != null && st.item.key === myKey && st.mode === 'full') {
        // SW v150 (audit B1): begin the dock-leave flight and
        // pop FIRST — PlaybackHost animates the stage from the
        // slot to the dock as one motion with the navigation
        // transition and flips the mode when the flight lands,
        // so the mini settles on the UNDERLYING screen. (The
        // old order flipped the mode synchronously, before the
        // pop: the mini settled on this still-open page, and
        // the pop's heavy unmount then read as a stuck beat.)
        st.beginDockLeave();
        goBackOrTab(navigation, 'Home');
      } else {
        st.minimize();
        goBackOrTab(navigation, 'Home');
      }
    } else {
      setMini(true);
    }
  }, [persistent, navigation, youtubeVideoId, videoRowId]);
  // The drag-down-on-the-video minimize gesture that lived here
  // was removed on the user's order (29 Nov 2026): docking now
  // happens ONLY via Back (minimizeAndLeave / the beforeRemove
  // path). The in-screen session player's refs remain — they are
  // its transport handles.
  const sessionYtRef = useRef<YouTubePlayerHandle>(null);
  const sessionHostedRef = useRef<HostedPlayerHandle>(null);
  // Real sangat count for a session watch, for the chat card /
  // sheet headers. SW v109 (presence ownership): this screen no
  // longer JOINS presence — a /watch?sessionId= landing converges
  // to SessionWatch within a mount, and PlaybackHost owns the one
  // join for as long as the item plays (full screen or docked).
  // The old screen-owned join was vestigial at best and a
  // dock-drop at worst. Observation never tracks, so it is safe
  // for guests too: the count shows whenever the room reports
  // one — hidden until then, never invented.
  const { user: chatUser } = useCurrentChatUser();
  const presenceCount = useWatchingCount(sessionId ?? null, chatUser?.id ?? null);
  // Comments + like engagement for THIS video (Phase 13): keyed by
  // the resolved YouTube id, so catalogue rows and API-only videos
  // behave identically. Identity comes from the chat user resolution
  // already running on this screen (real profile name + own avatar).
  const engagementUser = useMemo(
    () => (chatUser ? { id: chatUser.id, displayName: chatUser.displayName } : null),
    [chatUser],
  );
  const engagement = useVideoEngagement(
    resolved?.youtubeVideoId ?? null,
    resolved?.row?.id ?? null,
    engagementUser,
  );
  const {
    commentsStatus,
    comments,
    commentCount,
    likeStatus,
    likeCount,
    likedByMe,
    toggleLike,
  } = engagement;

  // Up Next items: local catalogue rows first; when the catalogue is
  // thin, real channel uploads from the YouTube API fill the list
  // (QA issue 58) — same compact-row rendering either way.
  type UpNextItem =
    | { kind: 'row'; video: Video }
    | { kind: 'api'; meta: YouTubeVideoMetadata };
  const [upNextItems, setUpNextItems] = useState<UpNextItem[]>([]);
  // Up Next pagination (P10 leftover fix): the uploads page token
  // from the last fetchChannelUploads page, whether uploads paging
  // has started at all, and the in-flight flag for the footer button.
  // Previously the token was discarded and the list was sliced to 15
  // with no way to load more.
  const [upNextToken, setUpNextToken] = useState<string | null>(null);
  const [upNextStarted, setUpNextStarted] = useState(false);
  const [upNextLoadingMore, setUpNextLoadingMore] = useState(false);
  // Saved state for Up Next CATALOGUE rows (their ⋮ menu carries the
  // same Save action as the main menu — it needs the row's real
  // saved state, loaded with the current video's in the effect below).
  const [upNextSavedIds, setUpNextSavedIds] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const [readyFor, setReadyFor] = useState<string | null>(null);
  // Player identity is FROZEN from the route params for the whole
  // mount (blueprint round 2, A1): it must never be derived from
  // `resolved`, whose YouTube ID arrives a step after the catalogue
  // row — a key that flips mid-open resets the PlaybackHost hand-off
  // (slotRect discarded, player re-parked) and was one of the two
  // roots of the recorded-videos freeze. The playable YouTube ID
  // travels separately on the item; this key is identity only.
  const playerKey = youtubeVideoId ?? (videoRowId ? `row:${videoRowId}` : null);
  const playerReady = resolved != null && playerKey != null && readyFor === playerKey;

  // Phase E — persistent player. A PLAIN watch (no sessionId) hands
  // its video to the root PlaybackHost: this screen renders only a
  // measured slot, the host positions the single never-unmounted
  // player over it, and leaving the screen minimizes instead of
  // stopping (YouTube's behaviour). A SESSION watch keeps the
  // in-screen player exactly as before — presence, chat and group
  // sync belong to this screen, so its playback stays here too.
  const isFocused = useIsFocused();
  const slotRef = useRef<React.ElementRef<typeof View>>(null);
  // Live-panel keyboard offset (APK v3 item 4): the inline live
  // chat panel sits below the player; its KeyboardAvoidingView
  // needs the host's window-Y or the composer hides under the
  // keyboard. Measured on layout; 0 until measured.
  const livePanelRef = useRef<React.ElementRef<typeof View>>(null);
  const [livePanelTopY, setLivePanelTopY] = useState<number | null>(null);
  const measureLivePanel = useCallback(() => {
    livePanelRef.current?.measureInWindow((_x, y) => {
      if (Number.isFinite(y) && y >= 0) setLivePanelTopY(y);
    });
  }, []);

  const buildItem = useCallback((): PlaybackItem | null => {
    if (!resolved || !playerKey) return null;
    return {
      key: playerKey,
      kind: resolved.source === 'hosted' && resolved.row ? 'hosted' : 'youtube',
      youtubeVideoId: resolved.youtubeVideoId ?? null,
      videoRowId: resolved.row?.id ?? null,
      title: resolved.title,
      // Admin presenter (presenter everywhere): the mini dock line
      // names the presenter, not the recording's channel — same
      // rule as the header row above.
      channelLine: presenterAdmin
        ? ADMIN_PRESENTER_TITLE
        : (channel?.title ?? resolved.channelTitle),
      thumbnailUrl: resolved.thumbnailUrl ?? null,
      // SW v114 (Exp B(b)): the deliberate resume the opener
      // passed (History / rail "Left at") rides the item so the
      // host's plain player can seek at ready. Plain items only —
      // a session item converges to SessionWatch (above) and
      // resumes from sessionProgress; a hosted item's own
      // resume is the hosted writer's stores.
      ...(sessionId == null && resolved.source !== 'hosted' && (routeStartSeconds ?? 0) > 1
        ? { startSeconds: routeStartSeconds }
        : {}),
    };
  }, [resolved, playerKey, channel, presenterAdmin, sessionId, routeStartSeconds]);

  // Hand the video to the host once this screen is focused and the
  // navigation transition has settled (same 60 ms lazy-mount delay
  // the in-screen player used). Re-runs on refocus, which is what
  // restores THIS screen's video after a stacked Watch above it is
  // popped.
  useEffect(() => {
    if (!persistent || !isFocused) return;
    const item = buildItem();
    if (!item) return;
    const t = setTimeout(() => usePlaybackStore.getState().open(item), 60);
    return () => clearTimeout(t);
  }, [persistent, isFocused, buildItem]);

  // A SESSION watch pushed over a plain watch: this screen has its
  // own in-screen player at the same position, so park the
  // persistent one (minimize + flag the focused Watch as a session
  // watch) — otherwise the host would draw the previous video over
  // this screen's player and float its mini bar over the session.
  useEffect(() => {
    if (!sessionId || !isFocused) return;
    const st = usePlaybackStore.getState();
    st.setWatchKind('session');
    st.minimize();
  }, [sessionId, isFocused]);

  // OWNERSHIP (player-system fix, 30 Nov 2026): while this session
  // watch is focused, its in-screen player CLAIMS the item key —
  // the registry then names it the one owner allowed to be
  // audible/visible, and the host's instance for the same key (a
  // plain watch of the same video underneath) stands by parked +
  // paused instead of relying on the watchKind flag alone. The
  // claim is released on blur/unmount, handing the key back.
  useEffect(() => {
    if (!sessionId || !isFocused || !playerKey) return;
    const key = playerKey;
    usePlaybackStore.getState().claimOwnership(key, 'watch-session');
    return () => {
      usePlaybackStore.getState().releaseOwnership(key, 'watch-session');
    };
  }, [sessionId, isFocused, playerKey]);

  // RESCUE PLAYER (fix round 4, Chat 2 #44/#10): if the root host
  // has not visibly covered this slot within 3 s of the hand-off —
  // whatever the cause — mount a plain in-screen player here
  // instead of leaving a dead poster that ignores taps. The rescue
  // CLAIMS the item in the ownership registry (player-system fix,
  // 30 Nov 2026 — this claim is what the old bare suppressedKey
  // flag recorded): the host keeps its instance mounted as a
  // parked, paused standby; leaving the screen releases the claim
  // and the host takes over (mini) warm — SEE the hand-back below:
  // the rescue leaves its reached position in the store and the
  // host seeks to it, so minimising never restarts a recording
  // from 0 (and a live stream keeps its place as far as the embed
  // allows).
  const [rescueKey, setRescueKey] = useState<string | null>(null);
  const rescueRef = useRef<YouTubePlayerHandle>(null);
  // Whether the current rescue mount has EVER reported playing:
  // the fresh-open retry (in the rescue's onReady below) must
  // never override a viewer who already played and deliberately
  // paused inside the retry window.
  const rescuePlayedRef = useRef(false);
  // SW v117 (Item 1): the last position the RESCUE's own history
  // feed wrote, per item key — the feed below throttles itself to
  // one ensure-write per 5 s of new position.
  const rescueHistRef = useRef<{ key: string; whole: number }>({ key: '', whole: 0 });
  const rescueActive = rescueKey != null && rescueKey === playerKey;
  useEffect(() => {
    if (!persistent || !isFocused || !resolved || !playerKey) return;
    if (resolved.source !== 'youtube' || !resolved.youtubeVideoId) return;
    const t = setTimeout(() => {
      const st = usePlaybackStore.getState();
      if (st.item?.key === playerKey && st.coveredKey !== playerKey) {
        st.claimOwnership(playerKey, 'watch-rescue');
        setRescueKey(playerKey);
      }
    }, 4500);
    return () => clearTimeout(t);
  }, [persistent, isFocused, resolved, playerKey]);
  useEffect(() => {
    return () => {
      if (rescueKey) {
        const seconds = rescueRef.current?.getCurrentTime() ?? null;
        if (seconds !== null && seconds > 1) {
          usePlaybackStore.getState().setRescuePosition({ key: rescueKey, seconds });
        }
        usePlaybackStore.getState().releaseOwnership(rescueKey, 'watch-rescue');
      }
    };
  }, [rescueKey]);

  // The rescue must also die the moment this screen loses focus
  // (fix round 5, N-1 GHOST AUDIO): a fresh-boot deep link PUSHES
  // the tabs over this screen instead of popping it, so unmount
  // never comes — the rescue kept playing invisibly under the
  // tabs, its audio followed the user, and the dock's Close (which
  // only stops the HOST's player) could not silence it. On blur:
  // hand the position back, release the suppression, unmount the
  // rescue — from then on the host's player is the ONLY player.
  useEffect(() => {
    if (isFocused || !rescueKey) return;
    const seconds = rescueRef.current?.getCurrentTime() ?? null;
    if (seconds !== null && seconds > 1) {
      usePlaybackStore.getState().setRescuePosition({ key: rescueKey, seconds });
    }
    usePlaybackStore.getState().releaseOwnership(rescueKey, 'watch-rescue');
    setRescueKey(null);
  }, [isFocused, rescueKey]);

  // Leaving a plain watch (back, tab switch, deep link) minimizes
  // the persistent player instead of killing it. The bar's X is the
  // only full stop.
  //
  // SW v115 (dock gate): the old listener minimized ONLY when the
  // store already held this screen's item. The item reaches the
  // store through the focus hand-off above — a 60 ms timer behind
  // `resolved` landing and buildItem stabilising — so a Back that
  // arrived while that chain had not completed (the TV Test
  // re-check: Back at 25–30 s of play did NOT dock, on a hosted
  // video twice and a plain video once, while 55–65 s attempts
  // did) found no item, minimized nothing, and the video was
  // simply gone. The leave path now falls back to building the
  // item from the resolved watch itself and opening it straight
  // into the dock: Back docks whenever a video is playing or
  // paused on this screen, at ANY watch length. When nothing has
  // resolved there is no player on screen and nothing to dock —
  // the plain leave stands.
  useEffect(() => {
    if (!persistent) return;
    const unsub = navigation.addListener('beforeRemove', () => {
      const st = usePlaybackStore.getState();
      if (st.item && st.item.key === playerKey) {
        // SW v150 (audit B1): the pop is ALREADY dispatching —
        // begin the dock-leave flight and let PlaybackHost land
        // the mode flip when the motion completes. (Was a
        // synchronous minimize(): the mini settled on this
        // still-open page for the length of the unmount.)
        st.beginDockLeave();
        return;
      }
      const item = buildItem();
      if (item) {
        // SW v150 (audit B3): ONE store transition straight
        // into the dock (openDocked) — the old open()+minimize()
        // pair ran a full 'full'-mode landing (coveredKey /
        // expand / slot churn) and undid it again inside this
        // remove handler.
        st.openDocked(item);
      }
    });
    return unsub;
  }, [navigation, persistent, playerKey, buildItem]);

  const measureSlot = useCallback(() => {
    if (!persistent || !playerKey) return;
    const key = playerKey;
    slotRef.current?.measureInWindow((x, y, width, height) => {
      if (width > 0) usePlaybackStore.getState().setSlotRect({ key, x, y, width, height });
    });
  }, [persistent, playerKey]);
  // TV fix (SW v104): the player box and skeleton historically took
  // their height from aspectRatio alone, which old TV Chromium
  // ignores — measured explicit heights keep the identical boxes.
  const boxAspect = useAspectHeight();
  const skeletonAspect = useAspectHeight();
  const handlePlayerBoxLayout = useCallback(
    (e: LayoutChangeEvent) => {
      boxAspect.onLayout(e);
      measureSlot();
    },
    [boxAspect, measureSlot],
  );

  // Re-measure once the focus transition settles: measureInWindow
  // during an animated transition can catch a mid-flight position.
  useEffect(() => {
    if (!isFocused || !persistent) return;
    measureSlot();
    const t = setTimeout(measureSlot, 400);
    return () => clearTimeout(t);
  }, [isFocused, persistent, measureSlot]);

  // Re-measure when the store's open() lands (fix round 6, mini
  // restart): if the hand-off opens this item while no rect for it
  // is on file — the slow-phone order where layout and the 400 ms
  // retry both fired before the resolve finished — measure again
  // immediately and once more as the layout settles, so the host
  // covers the slot itself instead of the rescue player taking
  // over (whose hand-back on minimise reads as a restart).
  const storeItemKey = usePlaybackStore((s) => s.item?.key ?? null);
  const storeRectKey = usePlaybackStore((s) => s.slotRect?.key ?? null);
  // Expand settle (APK v3 item 3b): while this item's mini → full
  // expand is still settling (the host has not yet covered the
  // slot), the slot stays an EMPTY black box and the header/meta
  // below holds back — player geometry first, meta after — so the
  // title/thumbnail no longer pop in ahead of the player.
  const expandKey = usePlaybackStore((s) => s.expandKey);
  const settling = persistent && expandKey != null && expandKey === playerKey;
  useEffect(() => {
    if (!isFocused || !persistent) return;
    if (storeItemKey !== playerKey || storeRectKey === playerKey) return;
    measureSlot();
    const t = setTimeout(measureSlot, 300);
    return () => clearTimeout(t);
  }, [isFocused, persistent, storeItemKey, storeRectKey, playerKey, measureSlot]);

  // Catalogue #14 (TV test, 30 Nov 2026): with the description
  // open, the title's first line was sliced in half by the
  // player's bottom edge. Code inspection found the expand path
  // reflows everything under the player — the title unclamps
  // (numberOfLines 2 → undefined), the meta line unwraps, the
  // description box grows — but NOTHING re-measured the player
  // slot after that reflow, while PlaybackHost covers the slot
  // from the last measurement on file and freezes its stage size
  // from it: a measurement taken before the reflow settled left
  // the host's stage painting over the sheet's top, and the
  // title — the first full line under the back row — is what it
  // cut. Re-measure on the toggle, immediately and once the
  // reflow has settled, the same two-beat pattern as the
  // store-open re-measure above. (The sheet's own clearance fix
  // is in styles.sheet / the title element below.)
  useEffect(() => {
    if (!persistent) return;
    measureSlot();
    const t = setTimeout(measureSlot, 300);
    return () => clearTimeout(t);
  }, [expanded, persistent, measureSlot]);

  const [savedState, setSavedState] = useState<{ rowId: string; saved: boolean } | null>(null);
  // Like (Phase 13): REAL state now — migration 0005's video_likes
  // table (one row per member per video, keyed by youtube_video_id).
  // The toggle is optimistic, persisted, and rolled back on failure;
  // the count beside the thumb is the app's own real like-row count
  // (the meta line separately carries YouTube's count from the API).
  // Until 0005 is applied the hook reports 'unavailable' and a tap
  // answers honestly via toast that nothing was recorded — the
  // round-3 rule (no filled-thumb claim without a backend) still
  // holds. Dislike remains that honest toast: there is no dislike
  // backend and YouTube shows no dislike count either.
  const [authAction, setAuthAction] = useState<string | null>(null);
  // Ad note (Part D8, user order): a ONE-TIME toast, not the old
  // permanent box — the first time a YouTube-source video opens on
  // this device the note toasts once, the seen flag is written
  // immediately, and it never appears again. Devices that already
  // dismissed the old box carry the same flag and are not re-nagged.
  const adNoteCheckedRef = useRef(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  // LIVE comments panel (user order, 29 Nov 2026): for a video
  // that is LIVE on YouTube, the Sangat comments ARE the live
  // chat — they open as a panel inline under the player (filling
  // player-bottom → screen-bottom, no 50% cap, no modal dim),
  // replacing the Up Next list while open. Android back then
  // closes the PANEL, not the screen (the modal's onRequestClose
  // contract, kept explicitly for the inline hosting).
  const livePanelInline =
    commentsOpen && Boolean(resolved?.isLive) && !wideTheatre && !mini;
  useEffect(() => {
    if (!livePanelInline) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setCommentsOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [livePanelInline]);
  // SHEET GEOMETRY LOCK (stability pass, 29 Nov 2026): while the
  // comments MODAL is open, this page and the modal's backdrop
  // are pinned to the window height captured at open. Chrome
  // mutates the live window height during scrolls (URL bar) and
  // when the keyboard opens; both used to reflow the page behind
  // the sheet and re-anchor the sheet mid-gesture — the comments
  // list lost scroll range ("mid tk ruk janda") and the whole
  // page moved with the keyboard. With the height pinned, the
  // page behind is pixel-still and the sheet's own locked frame
  // (VideoCommentsSheet) keeps its bottom anchor; the keyboard's
  // room is taken inside the sheet, never from this page. The
  // live panel is inline page flow, not a modal — no lock there.
  const [commentsSheetLockH, setCommentsSheetLockH] = useState<number | null>(null);
  const [commentsLockKey, setCommentsLockKey] = useState(false);
  const commentsModalPresented = commentsOpen && !livePanelInline;
  if (commentsModalPresented !== commentsLockKey) {
    // Render-phase adjustment (the PlaybackHost pattern this
    // repo's hooks lint accepts): capture the height in the same
    // render that presents the modal — before any keyboard or
    // URL-bar change can be observed — and release it on close.
    // While presented, later windowHeight changes (keyboard)
    // re-render but never re-capture: the key does not change.
    setCommentsLockKey(commentsModalPresented);
    setCommentsSheetLockH(commentsModalPresented ? windowHeight : null);
  }
  // "Save to playlist" target row id (P10): the main ⋮ menu targets
  // the current video's row; an Up Next row's ⋮ menu targets THAT
  // row. One sheet, whichever id is set.
  const [playlistTargetId, setPlaylistTargetId] = useState<string | null>(null);
  // SW v137: a save target that exists only as a YouTube upload
  // (no library row) opens the sheet in its not-in-library state.
  const [playlistMissing, setPlaylistMissing] = useState(false);
  // SW v137: resolve a YouTube id to its library row for the save
  // sheet — the row when the admin has added the recording, the
  // not-in-library state when nobody has.
  const openPlaylistForYoutubeId = useCallback((youtubeVideoId: string) => {
    void resolvePublishedRowId(youtubeVideoId).then((rowId) => {
      if (rowId) setPlaylistTargetId(rowId);
      else setPlaylistMissing(true);
    });
  }, []);
  const { toast, showToast } = useToast();
  useEffect(() => {
    if (adNoteCheckedRef.current || resolved?.source !== 'youtube') return;
    adNoteCheckedRef.current = true;
    void AsyncStorage.getItem('haftawari.adNoteSeen').then((v) => {
      if (v !== '1') {
        showToast('Videos play via YouTube, which may show an ad first.');
        void AsyncStorage.setItem('haftawari.adNoteSeen', '1');
      }
    });
  }, [resolved?.source, showToast]);
  const saved =
    resolved?.row && savedState?.rowId === resolved.row.id ? savedState.saved : false;
  const localHistoryRecordedFor = useRef<string | null>(null);
  const serverHistoryRecordedFor = useRef<string | null>(null);

  // Resolve the video from Supabase (archive row) or the YouTube API.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        let row: Video | null = null;
        let meta: YouTubeVideoMetadata | null = null;
        // FALLBACK CHAIN (fix round 4, Chat 2 #44/#10): a failed
        // lookup must never kill playback. Row by id first (a
        // network failure is NOT "not found"), then the catalogue
        // by YouTube id (our own database — no API quota involved),
        // then the YouTube API, then a bare-id resolution: the
        // embed needs ONLY the id, metadata is decoration.
        // SW v112 (#6 cold load): when the open carries the
        // YouTube id up front, the metadata fetch starts NOW, in
        // parallel with the catalogue row lookup below — the two
        // used to run strictly serially (row, THEN metadata), so
        // a cold Watch paid both round-trips end to end before
        // its meta line could paint. The promise is consumed
        // where `meta` is assigned; a row that resolves to a
        // DIFFERENT id discards it and fetches for that id.
        const metaPromise = youtubeVideoId
          ? fetchVideoMetadata(youtubeVideoId).catch(() => null)
          : null;
        if (videoRowId && isSupabaseConfigured) {
          row = await fetchVideoByRowId(videoRowId).catch(() => null);
        }
        if (!row && youtubeVideoId && isSupabaseConfigured) {
          row = await fetchVideoByYoutubeId(youtubeVideoId).catch(() => null);
        }
        // Hosted rows (migration 0005) have no YouTube id and never
        // touch the YouTube API: everything shown comes from the row
        // itself, and playback is minted later by HostedWatchPlayer.
        if (row && (row.source ?? 'youtube') === 'hosted') {
          if (!active) return;
          setWatchState({
            key: watchKey,
            resolved: {
              youtubeVideoId: null,
              source: 'hosted',
              title: row.title,
              description: row.description ?? '',
              channelId: null,
              channelTitle: '',
              metaLine: formatDateLine(row.published_at ?? row.created_at),
              thumbnailUrl: row.thumbnail_url,
              durationSeconds: row.duration_seconds,
              row,
              isLive: false,
            },
            error: null,
          });
          return;
        }
        const ytId = row?.youtube_video_id ?? youtubeVideoId;
        if (!ytId) throw new Error('This recording could not be found.');
        // SW v113 (Watch warm load): a catalogue row is EVERYTHING
        // playback needs — the embed wants only the YouTube id,
        // and the sheet's first paint wants the title, thumbnail
        // and duration, all of which the row carries. The old flow
        // still AWAITED the YouTube metadata before painting
        // anything, so a warm open whose funnel copy had expired
        // (5 min TTL) paid a full API round-trip — up to the
        // pool's 12 s per-key abort when the first key stalled —
        // before the player even mounted ("Watch ~12 s, metadata
        // ~10 s" in the v112 re-check). Now: when the row exists,
        // paint from it immediately and merge the metadata in
        // when it lands (full description, views, like count,
        // live state). The one exception: when the funnel already
        // holds a FRESH copy calling this video live, the awaited
        // path below runs — it reads that same cache copy, so it
        // costs nothing, and a live stream never paints a frame
        // as a recording.
        if (row && freshCachedMetadata(ytId)?.liveBroadcastContent !== 'live') {
          if (!active) return;
          setWatchState({
            key: watchKey,
            resolved: {
              youtubeVideoId: ytId,
              source: 'youtube',
              title: row.title,
              description: row.description ?? '',
              channelId: null,
              channelTitle: officialChannel?.title ?? '',
              metaLine: formatDateLine(row.published_at ?? row.created_at),
              thumbnailUrl: row.thumbnail_url,
              durationSeconds: row.duration_seconds,
              ytLikeCount: null,
              row,
              isLive: false,
            },
            error: null,
          });
          const pendingMeta =
            metaPromise && ytId === youtubeVideoId
              ? metaPromise
              : fetchVideoMetadata(ytId).catch(() => null);
          void pendingMeta.then(async (m) => {
            if (!active || !m) return;
            // Same one-snapshot rule as the awaited path: for a
            // live video the shared live cache's watching count
            // wins over this fetch's own snapshot.
            let watching = m.concurrentViewers;
            if (m.liveBroadcastContent === 'live' && m.channelId) {
              const cachedLive = await getLiveCached(m.channelId).catch(() => null);
              const snap = cachedLive?.find((v) => v.youtubeVideoId === ytId);
              if (snap?.concurrentViewers != null) watching = snap.concurrentViewers;
            }
            if (!active) return;
            const parts: string[] = [];
            if (m.liveBroadcastContent === 'live') {
              if (watching != null) parts.push(`${formatCount(watching)} watching`);
            } else if (m.viewCount != null) {
              parts.push(`▷ ${formatCount(m.viewCount)} views`);
            }
            parts.push(formatDateLine(m.publishedAt));
            const tags = [...new Set((m.description.match(/#[\p{L}\p{N}_]+/gu) ?? []).slice(0, 2))];
            parts.push(...tags);
            setWatchState((prev) => {
              if (prev.key !== watchKey || !prev.resolved || prev.resolved.youtubeVideoId !== ytId) return prev;
              return {
                key: watchKey,
                error: null,
                resolved: {
                  ...prev.resolved,
                  // The row's title is the catalogue truth; the
                  // API's full description replaces the row's
                  // possibly-truncated excerpt (fix round 5, B10).
                  title: prev.resolved.title || m.title,
                  description: m.description,
                  channelId: m.channelId ?? prev.resolved.channelId,
                  channelTitle: prev.resolved.channelTitle || m.channelTitle,
                  thumbnailUrl: prev.resolved.thumbnailUrl ?? m.thumbnailUrl,
                  durationSeconds: prev.resolved.durationSeconds ?? m.durationSeconds,
                  ytLikeCount: m.likeCount ?? prev.resolved.ytLikeCount ?? null,
                  isLive: m.liveBroadcastContent === 'live',
                  metaLine: parts.filter(Boolean).join(' · '),
                },
              };
            });
          });
          return;
        }
        // QA issue 55: ALWAYS enrich from the YouTube API when it is
        // reachable — even for archive rows — so the sheet's meta
        // line carries the real views / watching / hashtags instead
        // of a bare date. Failure to enrich is not fatal — not for
        // archive rows (the row itself is the data) and not for
        // bare-id opens either (fix round 4: quota exhaustion made
        // shared-link watches unplayable — a static poster with no
        // controls and no error that helped anyone).
        meta =
          metaPromise && ytId === youtubeVideoId
            ? await metaPromise
            : await fetchVideoMetadata(ytId).catch(() => null);
        if (!row && !meta) {
          if (!active) return;
          setWatchState({
            key: watchKey,
            resolved: {
              youtubeVideoId: ytId,
              source: 'youtube',
              title: '',
              description: '',
              channelId: null,
              channelTitle: '',
              metaLine: '',
              thumbnailUrl: null,
              durationSeconds: null,
              row: null,
              isLive: false,
            },
            error: null,
          });
          // One quiet retry a few seconds later fills in the title
          // and details if the API answers then.
          setTimeout(() => {
            void (async () => {
              const m2 = await fetchVideoMetadata(ytId).catch(() => null);
              if (!active || !m2) return;
              setWatchState((prev) => {
                if (prev.key !== watchKey || !prev.resolved || prev.resolved.youtubeVideoId !== ytId) return prev;
                const parts: string[] = [];
                if (m2.liveBroadcastContent === 'live') {
                  if (m2.concurrentViewers != null) parts.push(`${formatCount(m2.concurrentViewers)} watching`);
                } else if (m2.viewCount != null) {
                  parts.push(`▷ ${formatCount(m2.viewCount)} views`);
                }
                parts.push(formatDateLine(m2.publishedAt));
                return {
                  key: watchKey,
                  error: null,
                  resolved: {
                    ...prev.resolved,
                    title: m2.title,
                    description: m2.description,
                    channelId: m2.channelId,
                    channelTitle: m2.channelTitle,
                    thumbnailUrl: m2.thumbnailUrl,
                    durationSeconds: m2.durationSeconds,
                    isLive: m2.liveBroadcastContent === 'live',
                    ytLikeCount: m2.likeCount ?? prev.resolved.ytLikeCount ?? null,
                    metaLine: parts.filter(Boolean).join(' · '),
                  },
                };
              });
            })();
          }, 6000);
          return;
        }
        if (!active) return;
        const isLive = meta?.liveBroadcastContent === 'live';
        const metaParts: string[] = [];
        if (meta) {
          // Reference §5 meta line, ONE line, in this order:
          // @handle · N likes · N watching (live) or ▷ N views
          // (recorded) · date · #hashtag · more. The previous build
          // pushed "watching" TWICE for live videos and put it before
          // likes — screenshot order is likes first, watching second,
          // each exactly once.
          // Attributed (Chat 2 fault 13, 28 Nov 2026): this is
          // YouTube's count for the video; the Like BUTTON's count
          // is the sangat's own in this app. Unlabelled, the two
          // numbers contradicted each other on the same screen.
          // One-number rule (blueprint round 2, fault 13):
          // YouTube's like count is NOT shown on Watch — beside the
          // app's own Like button it always read as a contradiction
          // ("1" vs "361 likes"), however it was labelled. The only
          // like number on this screen is the sangat's own count on
          // the button. Views + date stay (no second views number
          // exists on the screen to contradict them).
          if (isLive) {
            // One snapshot, one number (fix round 4, Chat 2 #5):
            // Home and the Channel page read the watching count
            // from the shared 10-minute live cache, so the Watch
            // page prefers that same snapshot for this video when
            // it has one — two pages open at the same moment must
            // not show two different counts. The fresh API value is
            // only the fallback when the cache has never seen it.
            let watching = meta.concurrentViewers;
            if (meta.channelId) {
              const cachedLive = await getLiveCached(meta.channelId).catch(() => null);
              const snap = cachedLive?.find((v) => v.youtubeVideoId === ytId);
              if (snap?.concurrentViewers != null) watching = snap.concurrentViewers;
            }
            if (watching != null) {
              metaParts.push(`${formatCount(watching)} watching`);
            }
          } else if (meta.viewCount != null) {
            // Reference: view counts in metadata lines carry the ▷
            // prefix ("▷ 3.3 lakh", "▷332 watching").
            metaParts.push(`▷ ${formatCount(meta.viewCount)} views`);
          }
          // YouTube's like count is NOT printed in the meta line
          // (fix round 6, #13): round 5 put it there labelled
          // "likes on YouTube" while the button showed the sangat's
          // 0 — Chat 2 read the side-by-side pair as one broken
          // number, twice. The count now lives ONLY on the button,
          // as on YouTube itself (see ytLikeCount on the resolved
          // object + the display rule at the button).
          // ONE date format everywhere: formatDateLine (en-IN,
          // "30 Nov 2020") — the same helper the cards use.
          metaParts.push(formatDateLine(meta.publishedAt));
          // Hashtags come from the video's OWN description text
          // (real API data), first two, as in the reference meta line.
          const tags = [...new Set((meta.description.match(/#[\p{L}\p{N}_]+/gu) ?? []).slice(0, 2))];
          metaParts.push(...tags);
        } else if (row) {
          metaParts.push(formatDateLine(row.published_at ?? row.created_at));
        }
        setWatchState({
          key: watchKey,
          resolved: {
            youtubeVideoId: ytId,
            source: 'youtube',
            title: row?.title ?? meta?.title ?? '',
            // The API's description wins over the catalogue row's
            // (fix round 5, B10): several seeded rows carry
            // TRUNCATED excerpts that end mid-sentence ("…BANK
            // ACCOUNT DETAILS : I") with no way to read the rest —
            // YouTube serves the full text, and the row stays as
            // the quota-dead fallback. Nothing is rewritten; the
            // channel's own full text replaces its own excerpt.
            description: meta?.description ?? row?.description ?? '',
            channelId: meta?.channelId ?? null,
            channelTitle: meta?.channelTitle ?? officialChannel?.title ?? '',
            metaLine: metaParts.filter(Boolean).join(' · '),
            thumbnailUrl: row?.thumbnail_url ?? meta?.thumbnailUrl ?? null,
            durationSeconds: meta?.durationSeconds ?? row?.duration_seconds ?? null,
            ytLikeCount: meta?.likeCount ?? null,
            row,
            isLive,
          },
          error: null,
        });
        // Full-text recovery (fix round 6, B10 remainder): when
        // the API was unreachable at resolve time, the catalogue
        // row's TRUNCATED excerpt is what the description box
        // shows — ending mid-word, with nothing more to expand.
        // One quiet retry a few seconds later replaces the excerpt
        // with the channel's full text (and the real like count)
        // when the API answers.
        if (!meta && ytId) {
          setTimeout(() => {
            void (async () => {
              const m3 = await fetchVideoMetadata(ytId).catch(() => null);
              if (!active || !m3) return;
              setWatchState((prev) => {
                if (prev.key !== watchKey || !prev.resolved || prev.resolved.youtubeVideoId !== ytId) return prev;
                const parts: string[] = [];
                if (m3.liveBroadcastContent === 'live') {
                  if (m3.concurrentViewers != null) parts.push(`${formatCount(m3.concurrentViewers)} watching`);
                } else if (m3.viewCount != null) {
                  parts.push(`▷ ${formatCount(m3.viewCount)} views`);
                }
                parts.push(formatDateLine(m3.publishedAt));
                const tags = [...new Set((m3.description.match(/#[\p{L}\p{N}_]+/gu) ?? []).slice(0, 2))];
                parts.push(...tags);
                return {
                  key: watchKey,
                  error: null,
                  resolved: {
                    ...prev.resolved,
                    title: prev.resolved.title || m3.title,
                    description: m3.description,
                    channelId: m3.channelId ?? prev.resolved.channelId,
                    channelTitle: prev.resolved.channelTitle || m3.channelTitle,
                    thumbnailUrl: prev.resolved.thumbnailUrl ?? m3.thumbnailUrl,
                    durationSeconds: prev.resolved.durationSeconds ?? m3.durationSeconds,
                    ytLikeCount: m3.likeCount ?? prev.resolved.ytLikeCount ?? null,
                    isLive: m3.liveBroadcastContent === 'live',
                    metaLine: parts.filter(Boolean).join(' · '),
                  },
                };
              });
            })();
          }, 8000);
        }
      } catch (e) {
        if (active) {
          setWatchState({
            key: watchKey,
            resolved: null,
            error: e instanceof Error ? e.message : 'Could not load this recording.',
          });
        }
      }
    })();
    return () => {
      active = false;
    };
    // officialChannel intentionally not a dependency: it only fills a
    // fallback title; the channel fetch below provides the real row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRowId, youtubeVideoId, watchKey]);

  // Channel info for the channel row (official channel for
  // archive rows; the row's PRESENTER channel when one was
  // picked — viewer fix, 30 Nov 2026).
  useEffect(() => {
    if (!resolved) return;
    if (!resolved.row && !resolved.channelId) return;
    let active = true;
    const target = resolved.row ? rowPresenterChannelId : resolved.channelId;
    const promise = target ? getChannelInfoCached(target) : Promise.resolve(officialChannel);
    void promise
      .then((info) => {
        if (active) setChannel(info);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [resolved, officialChannel, rowPresenterChannelId]);

  // Up Next: other published archive recordings first; if the local
  // catalogue is thin (< 4), fall back to the channel's real uploads
  // via the YouTube API (QA issue 58 — the channel has far more
  // videos than the seeded catalogue).
  const currentYtId = resolved?.youtubeVideoId ?? youtubeVideoId ?? null;
  useEffect(() => {
    let active = true;
    (async () => {
      const rows = isSupabaseConfigured
        ? await fetchUpNext(resolved?.row?.id ?? videoRowId ?? null).catch(() => [] as Video[])
        : [];
      let token: string | null = null;
      let started = false;
      // Same-channel uploads LEAD (fix round 4, Chat 2 #16): the
      // old order put the catalogue first and consulted uploads
      // only when the catalogue had < 4 rows — but the catalogue
      // is a fixed Dec 2020 archive, so Up Next was the same old
      // recordings on every watch, related or not. Now the watched
      // video's own channel's recent uploads lead (up to 8), and
      // catalogue rows fill the rest.
      // The official channel's uploads lead ONLY when the watched
      // video is one of its own (a catalogue row / its channel) —
      // never as a substitute for an unknown channel (fix round 5,
      // #16: an SGPC live was "led" entirely by another channel).
      const upNextPlaylistId =
        (resolved?.channelId ? uploadsPlaylistIdFor(resolved.channelId) : null) ??
        (resolved?.row ? (officialChannel?.uploadsPlaylistId ?? null) : null);
      const items: UpNextItem[] = [];
      if (upNextPlaylistId) {
        const page = await getUploadsPageCached(upNextPlaylistId).catch(() => null);
        if (page) {
          started = true;
          // P10: KEEP the page token — "Load more" (footer below)
          // continues from exactly here instead of the list ending.
          token = page.nextPageToken;
          const seen = new Set<string>();
          if (currentYtId) seen.add(currentYtId);
          for (const meta of page.videos) {
            if (items.length >= 8) break;
            // NO Shorts in Up Next (locked rule) — uploads pages
            // are filtered with the app's established isShortVideo
            // rule. Validity gate: a card with no title never
            // renders; live broadcasts don't belong in Up Next.
            if (
              !seen.has(meta.youtubeVideoId) &&
              !isShortVideo(meta) &&
              meta.liveBroadcastContent !== 'live' &&
              meta.title.trim().length > 0
            ) {
              seen.add(meta.youtubeVideoId);
              items.push({ kind: 'api' as const, meta });
            }
          }
        }
      }
      const uploadIds = new Set(
        items.flatMap((i) => (i.kind === 'api' ? [i.meta.youtubeVideoId] : [])),
      );
      // One validity + dedupe contract for EVERY source (fix
      // round 5, #16): catalogue rows used to bypass the gates the
      // uploads pass through, so Up Next could carry an untitled
      // "Live now" row and the same "Waheguru Simran" twice (a row
      // and its twin). Rows are also never the current video.
      const contentSeen = new Set<string>();
      for (const item of items) {
        if (item.kind === 'api') {
          const k = contentKeyFor(item.meta.channelId, item.meta.title, item.meta.durationSeconds);
          if (k) contentSeen.add(k);
        }
      }
      for (const video of rows) {
        if (!video.title || video.title.trim().length === 0) continue;
        if (resolved?.row?.id && video.id === resolved.row.id) continue;
        if (video.youtube_video_id && video.youtube_video_id === currentYtId) continue;
        if (video.youtube_video_id && uploadIds.has(video.youtube_video_id)) continue;
        const k = contentKeyFor('catalogue', video.title, video.duration_seconds);
        if (k && contentSeen.has(k)) continue;
        if (k) contentSeen.add(k);
        items.push({ kind: 'row' as const, video });
      }
      if (active) {
        // Title dedupe (fix round 6, #16): the same programme
        // title must never repeat in Up Next, whatever its ids or
        // durations — Chat 2 counted one SGPC live title 5×.
        setUpNextItems(
          dedupeByTitleHard(items, (it) => (it.kind === 'row' ? it.video.title : it.meta.title)).slice(0, 15),
        );
        setUpNextToken(token);
        setUpNextStarted(started);
      }
    })();
    return () => {
      active = false;
    };
    // resolved.channelId IS a dep (fix round 5, #16): when the
    // background metadata retry fills it in seconds after a bare-ID
    // resolve, Up Next must rebuild around the watched video's OWN
    // channel — without it, the list stayed led by the official
    // channel's uploads on an SGPC watch.
  }, [videoRowId, officialChannel, currentYtId, resolved?.channelId, resolved?.row?.id]);

  // "Load more" (P10): fetch the NEXT page of channel uploads —
  // page 1 when the catalogue alone filled the list and uploads
  // paging has not started, otherwise the stored next page — and
  // append only videos not already shown and not the current one.
  const upNextHasMore =
    (!!resolved?.channelId || !!resolved?.row) && (!upNextStarted || upNextToken != null);
  const loadMoreUpNext = useCallback(() => {
    const playlistId =
      (resolved?.channelId ? uploadsPlaylistIdFor(resolved.channelId) : null) ??
      (resolved?.row ? officialChannel?.uploadsPlaylistId : null);
    if (!playlistId || upNextLoadingMore || !upNextHasMore) return;
    setUpNextLoadingMore(true);
    getUploadsPageCached(playlistId, upNextStarted ? (upNextToken ?? undefined) : undefined)
      .then((page) => {
        const seen = new Set<string>();
        if (currentYtId) seen.add(currentYtId);
        for (const item of upNextItems) {
          seen.add(item.kind === 'row' ? (item.video.youtube_video_id ?? `row:${item.video.id}`) : item.meta.youtubeVideoId);
        }
        const contentSeen = new Set<string>();
        for (const item of upNextItems) {
          const k =
            item.kind === 'api'
              ? contentKeyFor(item.meta.channelId, item.meta.title, item.meta.durationSeconds)
              : contentKeyFor('catalogue', item.video.title, item.video.duration_seconds);
          if (k) contentSeen.add(k);
        }
        const fresh = page.videos.filter((meta) => {
          if (seen.has(meta.youtubeVideoId) || isShortVideo(meta)) return false;
          if (meta.liveBroadcastContent === 'live' || meta.title.trim().length === 0) return false;
          const k = contentKeyFor(meta.channelId, meta.title, meta.durationSeconds);
          if (k && contentSeen.has(k)) return false;
          if (k) contentSeen.add(k);
          return true;
        });
        if (fresh.length > 0) {
          setUpNextItems((prev) =>
            dedupeByTitleHard(
              [...prev, ...fresh.map((meta) => ({ kind: 'api' as const, meta }))],
              (it) => (it.kind === 'row' ? it.video.title : it.meta.title),
            ),
          );
        }
        setUpNextStarted(true);
        setUpNextToken(page.nextPageToken);
      })
      .catch(() => {
        // A failed page must not loop the button forever on the
        // same token: mark paging started with no token (footer
        // hides) — the already-shown list stays fully usable.
        setUpNextStarted(true);
        setUpNextToken(null);
      })
      .finally(() => setUpNextLoadingMore(false));
  }, [officialChannel, upNextLoadingMore, upNextHasMore, upNextStarted, upNextToken, currentYtId, upNextItems]);

  // Save toggle for an Up Next catalogue row (its ⋮ menu's Save) —
  // same optimistic pattern as the current video's onToggleSave,
  // rolled back when the saved_videos write fails.
  const onToggleSaveUpNext = useCallback(
    (video: Video) => {
      if (!user) return;
      const next = !upNextSavedIds.has(video.id);
      setUpNextSavedIds((prev) => {
        const copy = new Set(prev);
        if (next) copy.add(video.id);
        else copy.delete(video.id);
        return copy;
      });
      void setVideoSaved(user.id, video.id, next).catch(() =>
        setUpNextSavedIds((prev) => {
          const copy = new Set(prev);
          if (next) copy.delete(video.id);
          else copy.add(video.id);
          return copy;
        }),
      );
    },
    [user, upNextSavedIds],
  );

  // Saved state for archive rows (stored keyed by row id). The same
  // fetch also seeds the Up Next rows' saved set (P10) — one
  // saved_videos read serves both menus.
  useEffect(() => {
    if (!user || !resolved?.row) return;
    const rowId = resolved.row.id;
    let active = true;
    fetchSavedVideoIds(user.id)
      .then((ids) => {
        if (active) {
          setSavedState({ rowId, saved: ids.has(rowId) });
          setUpNextSavedIds(ids);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user, resolved]);

  // ── History write path (round-3 audit — the user, signed in,
  // watched live videos all morning and History stayed empty) ──
  // The old single effect had THREE holes:
  //  1. Signed-in + API-only video (every live/upload opened from
  //     Home/Search/Subscriptions/Channel/Up Next, which pass only a
  //     youtubeVideoId and have NO catalogue row): neither branch
  //     fired — no server row (watch_history.video_id is an FK to
  //     videos, so none can exist) and no local entry either.
  //  2. Auth race: one shared "recorded" guard was set by whichever
  //     branch ran first. On the PWA the session restores async, so
  //     the effect usually ran signed-OUT (local write, guard set);
  //     when the user arrived a moment later the guard blocked the
  //     server write for catalogue rows too.
  //  3. API-only entries lost their duration (only row durations
  //     were stored).
  // Now the two stores are written by separate effects with separate
  // guards:
  //  - LOCAL: every watch, signed in or out, row or API-only, once
  //    per video per mount, with youtube_video_id + title +
  //    thumbnail + duration — everything the History screen needs
  //    to render the entry.
  //  - SERVER: catalogue rows only, fired when the signed-in user
  //    is known (whenever auth resolves), once per row per mount.
  //
  // BOTH stores now record only after 5 seconds of REAL playing
  // state (Chat 2 fault 19, 28 Nov 2026): previously a row was
  // written on mount, so merely opening a Watch page — or an
  // autoplay chain passing through — put videos in the user's
  // History that they never actually watched.
  const storePlaying = usePlaybackStore((st) => st.playing);
  // ACCUMULATOR, not a single timer (blueprint round 2, N3): the
  // first version of this gate ran one 5 s timeout that the effect
  // cleanup cleared on EVERY playing-state flicker — and live
  // streams buffer constantly, so the timeout never survived and
  // History recorded nothing at all. Now playing time accumulates
  // in a ref while the player reports playing; buffering pauses
  // the accumulation, it does not reset it. At 5 s of real playing,
  // both stores are written once.
  const playAccumRef = useRef<{ key: string; ms: number }>({ key: '', ms: 0 });
  useEffect(() => {
    // PLAIN watches are recorded by PlaybackHost's accumulator (fix
    // round 4): it keeps counting while the mini player plays after
    // this screen is gone — this screen's copy only serves SESSION
    // watches, whose player lives here.
    if (persistent) return;
    if (!resolved || !storePlaying) return;
    const ytId = resolved.youtubeVideoId;
    const rowId = resolved.row?.id ?? null;
    const accKey = ytId ?? rowId ?? '';
    if (!accKey) return;
    if (playAccumRef.current.key !== accKey) playAccumRef.current = { key: accKey, ms: 0 };
    const localDone = ytId != null && localHistoryRecordedFor.current === ytId;
    const serverDone = rowId != null && serverHistoryRecordedFor.current === rowId;
    if (localDone && (serverDone || !user || !rowId)) return;
    let last = Date.now();
    const iv = setInterval(() => {
      const now = Date.now();
      playAccumRef.current.ms += now - last;
      last = now;
      if (playAccumRef.current.ms < 5000) return;
      clearInterval(iv);
      if (ytId && localHistoryRecordedFor.current !== ytId) {
        localHistoryRecordedFor.current = ytId;
        void recordLocalWatch({
          youtubeVideoId: ytId,
          videoRowId: rowId,
          channelTitle: resolved.channelTitle || null,
          title: resolved.title,
          thumbnailUrl: resolved.thumbnailUrl,
          durationSeconds: resolved.durationSeconds,
        }).catch(() => undefined);
      }
      if (rowId && user && serverHistoryRecordedFor.current !== rowId) {
        serverHistoryRecordedFor.current = rowId;
        void recordWatchHistory(user.id, rowId, resolved.channelTitle || null).catch(() => undefined);
      }
    }, 500);
    return () => clearInterval(iv);
  }, [resolved, user, storePlaying]);

  // Lazy player mount: mark this video ready only after the navigation
  // transition settles (timer callback), so the screen opens smoothly
  // and the embed never loads on any other screen. Keyed by the
  // FROZEN playerKey so it agrees with the slot/host identity.
  useEffect(() => {
    if (!resolved || !playerKey) return;
    const t = setTimeout(() => setReadyFor(playerKey), 60);
    return () => clearTimeout(t);
  }, [resolved, playerKey]);

  // Share (Phase 13): the link opens THIS app, not youtube.com — a
  // session watch shares the session's own deep link (the tapped
  // link lands on that Samagam in the app), a plain recording shares
  // its Watch deep link. Playback inside still uses the official
  // embed; only the doorway is ours.
  const onShare = useCallback(() => {
    if (!resolved) return;
    const url = sessionId
      ? sessionShareUrl(sessionId)
      : watchShareUrl({
          videoRowId: resolved.row?.id ?? videoRowId,
          youtubeVideoId: resolved.youtubeVideoId,
        });
    void shareContent(resolved.title, url).then((outcome) => {
      const feedback = shareFeedback(outcome);
      if (feedback) showToast(feedback);
    });
  }, [resolved, sessionId, videoRowId, showToast]);

  // Like tap: signed-out goes to SignIn (same gating as Save); the
  // unavailable backend (migration 0005 pending) answers honestly;
  // otherwise the hook's optimistic persisted toggle runs and only a
  // failure speaks.
  const onToggleLike = useCallback(() => {
    if (!resolved) return;
    if (!user) {
      setAuthAction('like this samagam');
      return;
    }
    if (likeStatus === 'unavailable') {
      showToast('Likes are not available yet — nothing was recorded');
      return;
    }
    void toggleLike().then((outcome) => {
      if (outcome === 'unavailable') {
        showToast('Likes are not available yet — nothing was recorded');
      } else if (outcome === 'failed') {
        showToast('Could not save your like — please try again');
      }
    });
  }, [resolved, user, likeStatus, toggleLike, navigation, showToast]);

  const onToggleSave = useCallback(() => {
    if (!user || !resolved?.row) return;
    const rowId = resolved.row.id;
    const next = !saved;
    setSavedState({ rowId, saved: next });
    void setVideoSaved(user.id, rowId, next).catch(() =>
      setSavedState({ rowId, saved: !next }),
    );
  }, [user, resolved, saved]);

  const renderUpNext = useCallback(
    ({ item }: { item: UpNextItem }) => {
      const shareItem = (
        title: string,
        params: { videoRowId?: string; youtubeVideoId?: string },
      ) => {
        void shareContent(title, watchShareUrl(params)).then((outcome) => {
          const feedback = shareFeedback(outcome);
          if (feedback) showToast(feedback);
        });
      };
      // Mini mode: an Up Next tap loads the video IN PLACE and
      // re-expands — pushing a second Watch screen would stack two
      // mounted embeds and both would play. Expanded mode keeps the
      // normal push.
      const openItem = (params: { videoRowId?: string; youtubeVideoId?: string }) => {
        if (mini) {
          // Pass BOTH keys so the other one is cleared — setParams
          // merges, and a stale youtubeVideoId would shadow the new
          // videoRowId (watchKey prefers neither; resolution reads
          // both).
          navigation.setParams({
            videoRowId: params.videoRowId,
            youtubeVideoId: params.youtubeVideoId,
            // A session Watch opened with a sessionId must not keep
            // that session's chat bound to a different video.
            sessionId: undefined,
          });
          setMini(false);
        } else if (params.videoRowId) {
          navigation.push('Watch', { videoRowId: params.videoRowId });
        } else if (params.youtubeVideoId) {
          navigation.push('Watch', { youtubeVideoId: params.youtubeVideoId });
        }
      };
      // Row ⋮ menu (P10 leftover fix): the SAME items as the main
      // ⋮ menu wherever they make sense for another video — Share,
      // Save, Save to playlist, View Channel (CardActionSheet adds
      // Cancel itself). Save exists only for catalogue rows
      // (saved_videos is an FK to videos rows); Save to playlist
      // shows for API-only videos too since SW v137 (it resolves
      // the row at tap time); signed-out taps go to SignIn,
      // mirroring the main menu's gating.
      if (item.kind === 'api') {
        const data: CardVideoData = apiCardData(item.meta, officialChannel?.avatarUrl ?? null);
        return (
          <FeedCard
            variant="upNext"
            data={data}
            onPress={() => openItem({ youtubeVideoId: item.meta.youtubeVideoId })}
            onShare={() => shareItem(item.meta.title, { youtubeVideoId: item.meta.youtubeVideoId })}
            onChannelPress={() =>
              navigation.navigate('Channel', { channelId: officialChannel?.channelId })
            }
            menuActions={[
              {
                key: 'share',
                label: 'Share',
                icon: 'share',
                onPress: () => shareItem(item.meta.title, { youtubeVideoId: item.meta.youtubeVideoId }),
              },
              {
                // SW v137: Save to playlist on Up Next uploads too
                // (user order — the option lives on every video);
                // the row resolves at tap time.
                key: 'playlist',
                label: 'Save to playlist',
                icon: 'playlist-add',
                onPress: user
                  ? () => openPlaylistForYoutubeId(item.meta.youtubeVideoId)
                  : () => setAuthAction('save this samagam to a playlist'),
              },
              {
                key: 'channel',
                label: 'View Channel',
                icon: 'account-circle',
                onPress: () =>
                  navigation.navigate('Channel', { channelId: item.meta.channelId }),
              },
            ]}
          />
        );
      }
      const rowSaved = upNextSavedIds.has(item.video.id);
      const data: CardVideoData = supabaseCardData(item.video, officialChannel?.avatarUrl ?? null);
      return (
        <FeedCard
          variant="upNext"
          data={data}
          onPress={() => openItem({ videoRowId: item.video.id })}
          onShare={() => shareItem(item.video.title, { videoRowId: item.video.id })}
          onChannelPress={() =>
            navigation.navigate('Channel', { channelId: officialChannel?.channelId })
          }
          menuActions={[
            {
              key: 'share',
              label: 'Share',
              icon: 'share',
              onPress: () => shareItem(item.video.title, { videoRowId: item.video.id }),
            },
            {
              key: 'save',
              label: rowSaved ? 'Remove from saved' : 'Save',
              icon: rowSaved ? 'bookmark' : 'bookmark-border',
              onPress: user
                ? () => onToggleSaveUpNext(item.video)
                : () => setAuthAction('save this samagam'),
            },
            {
              key: 'playlist',
              label: 'Save to playlist',
              icon: 'playlist-add',
              onPress: user
                ? () => setPlaylistTargetId(item.video.id)
                : () => setAuthAction('save this samagam to a playlist'),
            },
            {
              key: 'channel',
              label: 'View Channel',
              icon: 'account-circle',
              onPress: () =>
                navigation.navigate('Channel', { channelId: officialChannel?.channelId }),
            },
          ]}
        />
      );
    },
    [navigation, officialChannel, showToast, mini, user, upNextSavedIds, onToggleSaveUpNext, openPlaylistForYoutubeId],
  );

  const keyExtractor = useCallback(
    (item: UpNextItem) => (item.kind === 'row' ? `sb-${item.video.id}` : `yt-${item.meta.youtubeVideoId}`),
    [],
  );

  // Player element — rendered OUTSIDE the FlatList (see the return
  // below) so it stays pinned at the top while Up Next scrolls, as in
  // screenshot 06. Previously it lived inside ListHeaderComponent and
  // scrolled away with the sheet.
  const player = resolved ? (
    <Animated.View
      style={[
        styles.playerWrap,
        mini && styles.playerWrapMini,
        !mini && { marginTop: insets.top },
        wideTheatre && !mini ? styles.playerWrapWide : null,
        // Catalogue #21: the wide cap is 1440 (was 1280) so the
        // player can use the widened theatre column; the height
        // cap above still binds first on a 1080p TV (~1419px), so
        // the stage grows to fill the column instead of floating
        // in it with dead space on either side.
        !mini ? { maxWidth: Math.min(wideTheatre ? 1440 : 1100, stageHeightCapW) } : null,
      ]}
    >
      {/* The player box is in the SAME tree position in both modes —
          only its style changes (full 16:9 ↔ 106px mini thumb). The
          YouTubePlayer element therefore never unmounts/remounts on
          collapse/expand, and playback does not restart.
          Phase E: for a PLAIN watch this box is only a measured
          SLOT — the player itself lives in the root PlaybackHost,
          positioned exactly over this box, so it survives leaving
          the screen (mini player). Session watches keep the
          in-screen player below. */}
      <View
        ref={persistent ? slotRef : undefined}
        onLayout={handlePlayerBoxLayout}
        style={[styles.playerBox, boxAspect.heightStyle, mini && styles.playerBoxMini]}
      >
        {persistent ? (
          rescueActive && resolved.youtubeVideoId ? (
            // facadeDeadlineMs (deepest-audit fix): the 4 s
            // default could declare a healthy-but-slow player
            // "stuck" and flash the error state on slow networks.
            // SW v122: the value is the embedErrors module
            // constant (FACADE_DEADLINE_MS) everywhere.
            <YouTubePlayer
              ref={rescueRef}
              youtubeVideoId={resolved.youtubeVideoId}
              posterUrl={resolved.thumbnailUrl}
              autoplay={autoplayEnabled}
              facadeDeadlineMs={FACADE_DEADLINE_MS}
              onPlayingChange={(p) => {
                if (p) rescuePlayedRef.current = true;
                usePlaybackStore.getState().setPlaying(p);
              }}
              onTimeUpdate={(seconds) => {
                // SW v117 (Item 1): while the rescue owns the
                // item, the host's position writers stand down
                // (suppressed) and its gate mirrors never move —
                // a rescue-owned watch landed no position until
                // the hand-back, and in the TV Test environment
                // not even then. The rescue's own time reports
                // now feed the shared ensure-create writer
                // directly (throttled to one write per 5 s of
                // new position), so a rescue-owned watch records
                // and progresses exactly like a host-owned one.
                const whole = Math.floor(seconds);
                if (whole < 5) return;
                const last = rescueHistRef.current;
                if (last.key === playerKey && whole - last.whole < 5) return;
                rescueHistRef.current = { key: playerKey, whole };
                const it = buildItem();
                if (it) {
                  void writeHistoryProgressForItem(
                    it,
                    whole,
                    user?.id ?? null,
                    resolved.durationSeconds,
                  );
                }
              }}
              onReady={() => {
                // SW v115 (startSeconds): a deliberate resume the
                // opener passed (History / rail "Left at") must
                // land on the RESCUE too — on slow devices the
                // rescue is the player that actually plays, and
                // its old ready path never sought at all: the
                // video started at ~0:00, and the hand-back then
                // published the rescue's own ~0 position as
                // rescuePosition, which outranked startSeconds
                // in the host. The web player queues the seek
                // until its API registers, so firing it here at
                // ready cannot be lost.
                if ((routeStartSeconds ?? 0) > 1) {
                  rescueRef.current?.seekTo(routeStartSeconds as number);
                }
                // Fresh-open play (viewer fix, 30 Nov 2026):
                // the rescue IS the open the viewer tapped —
                // command play at ready instead of trusting the
                // embed URL's autoplay alone (blocked outside
                // the gesture chain on web; racy in the native
                // WebView). The web player queues the command
                // until its IFrame API registers; one delayed
                // retry covers the native command race, firing
                // only while this rescue still owns the item
                // (its registry claim is its ownership proof) and
                // the mount has never reported playing.
                if (!autoplayEnabled) return;
                rescuePlayedRef.current = false;
                rescueRef.current?.play();
                const key = playerKey;
                setTimeout(() => {
                  if (rescuePlayedRef.current) return;
                  if (usePlaybackStore.getState().ownerByKey[key] === 'watch-rescue') {
                    rescueRef.current?.play();
                  }
                }, 900);
              }}
            />
          ) : settling ? (
            // Expand settle: NO poster, NO spinner — a competing
            // still picture is exactly what read as "thumbnail
            // pehla a janda". The host's player lands in this box
            // within the bridge window; black until it does.
            <View style={styles.playerThumb} />
          ) : (
            <>
              {resolved.thumbnailUrl ? (
                <Image
                  source={{ uri: resolved.thumbnailUrl }}
                  style={styles.playerThumb}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />
              ) : (
                <View style={styles.playerThumb} />
              )}
              <View style={styles.playerSpinner}>
                <ActivityIndicator color="#FFFFFF" />
              </View>
            </>
          )
        ) : playerReady ? (
          resolved.source === 'hosted' && resolved.row ? (
            <HostedWatchPlayer
              ref={sessionHostedRef}
              videoId={resolved.row.id}
              thumbnailUrl={resolved.thumbnailUrl}
              title={resolved.title}
            />
          ) : resolved.youtubeVideoId ? (
            <YouTubePlayer
              ref={sessionYtRef}
              youtubeVideoId={resolved.youtubeVideoId}
              posterUrl={resolved.thumbnailUrl}
              autoplay={autoplayEnabled}
              facadeDeadlineMs={FACADE_DEADLINE_MS}
              onReady={() => {
                // A session watch the viewer tapped into starts
                // playing (viewer fix, 30 Nov 2026): this
                // in-screen player used to mount with NO
                // autoplay at all and sit on the YouTube poster
                // until a second tap on the embed.
                if (autoplayEnabled) sessionYtRef.current?.play();
              }}
            />
          ) : (
            <View style={styles.playerThumb} />
          )
        ) : (
          <>
            {resolved.thumbnailUrl ? (
              <Image
                source={{ uri: resolved.thumbnailUrl }}
                style={styles.playerThumb}
                contentFit="cover"
                cachePolicy="memory-disk"
              />
            ) : (
              <View style={styles.playerThumb} />
            )}
            <View style={styles.playerSpinner}>
              <ActivityIndicator color="#FFFFFF" />
            </View>
          </>
        )}
      </View>
      {mini ? (
        <>
          <Pressable
            style={styles.miniTitleZone}
            onPress={() => setMini(false)}
            accessibilityRole="button"
            accessibilityLabel="Expand player"
          >
            <Text style={styles.miniTitle} numberOfLines={2} ellipsizeMode="tail">
              {resolved.title}
            </Text>
            <Text style={styles.miniChannel} numberOfLines={1} ellipsizeMode="tail">
              {channel?.title ?? resolved.channelTitle}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setMini(false)}
            hitSlop={ICON_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel="Expand player"
          >
            <MaterialIcons name="expand-less" size={24} color={colors.text} />
          </Pressable>
          <Pressable
            onPress={() => goBackOrTab(navigation, 'Home')}
            hitSlop={ICON_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel="Close player"
          >
            <MaterialIcons name="close" size={24} color={colors.text} />
          </Pressable>
        </>
      ) : null}
      {/* Round-3 (user's phone, 27 Nov): NOTHING of ours overlays the
          player rectangle — no back arrow, no LIVE pill. The old
          back overlay sat on top of the embed's own title/channel
          icon ("LIVE | Dhan Guru…" was cut), and our LIVE pill
          duplicated the embed's own LIVE badge. The embed's own
          branding/badges stay exactly as YouTube serves them; the
          back control lives in the sheet's header zone (below). The
          only thing inside this rectangle besides the embed is its
          own loading poster (thumbnail + spinner, pointer-events
          none), removed the moment the embed mounts. */}
    </Animated.View>
  ) : null;

  // Back control (round-3): a plain dark arrow in the SHEET's header
  // zone, above the title — never on the video. Shared by the loaded,
  // loading and error states so the exit is always in the same place.
  const backRow = useMemo(
    () => (
      <View style={styles.backRow}>
        {/* A plain watch's Back minimizes FIRST (28 Nov 2026, round-3
            verification): beforeRemove only fires when the screen is
            actually removed, but a fresh deep-link boot has no
            MainTabs under Watch, so goBackOrTab PUSHES the tabs over
            this screen — it is never removed, the listener never
            fires, and the player ends up parked and paused with no
            mini card. minimizeAndLeave is idempotent for the normal
            pop path (the listener minimizes again, a no-op). */}
        <BackButton
          onPress={persistent ? minimizeAndLeave : () => goBackOrTab(navigation, 'Home')}
        />
      </View>
    ),
    [navigation, styles, persistent, minimizeAndLeave],
  );

  const header = useMemo(() => {
    if (!resolved) return null;
    // Mini mode: the sheet is gone (the mini bar at the bottom is the
    // watch surface now); the list shows only the Up Next heading,
    // rendered by the FlatList header wrapper below.
    if (mini) return null;
    if (settling) {
      // Expand settle (APK v3 item 3b): the title/meta must NOT pop
      // in ahead of the player landing in its slot. Only the back
      // row renders — the exit stays available; everything else
      // arrives when the host covers the slot (expandKey clears).
      return (
        <View style={styles.headerWrap}>
          <View style={styles.sheet}>
            {/* Catalogue #22: in the wide layout the back control
                lives above the player (theatreBackRow), not here —
                exactly one Back per page. */}
            {wideTheatre ? null : (
              <View style={styles.backRowLine}>{backRow}</View>
            )}
          </View>
        </View>
      );
    }
    // Admin presenter (APK v3 item 10): the row shows the admin's
    // real DP when readable (else the standard initial fallback)
    // with "Uploaded by Admin" — never the official channel's name,
    // avatar or handle.
    const channelName = presenterAdmin
      ? ADMIN_PRESENTER_TITLE
      : (channel?.title ??
        (rowPresenterChannelId ? resolved.row?.channel_title : null) ??
        resolved.channelTitle);
    const channelAvatar = presenterAdmin
      ? (presenterProfile?.avatarUrl ?? null)
      : (channel?.avatarUrl ?? null);
    // Admin presenter (item E): the presenter's built-in avatar
    // pick outranks the photo — the DP here must equal the DP
    // their app header shows, never the Gmail photo when a pick
    // exists. Only the presenterAdmin row uses it (a channel's
    // logo is a photo by definition).
    const channelBuiltInSource = presenterAdmin
      ? (avatarById(presenterProfile?.avatarId)?.image ?? null)
      : null;
    // Screenshot 06 metadata line: "@handle · N likes · ▷ N views ·
    // date · #tag · more" — ONE single line, parts joined only when
    // present. Archive rows belong to the official channel, so its
    // real handle fills in until the channel fetch lands (the old
    // build left the handle out entirely in that window).
    const handle = presenterAdmin
      ? null
      : (channel?.handle ?? (resolved.row ? OFFICIAL_CHANNEL_HANDLE : null));
    const metaText = [handle, resolved.metaLine].filter(Boolean).join(' · ');
    return (
      <View style={styles.headerWrap}>
        <View style={styles.sheet}>
          {/* Back is the ONLY way to the mini player (user order,
              29 Nov 2026) — no header drag, no minimise chevron.
              Catalogue #22: in the wide layout that one Back sits
              above the player (theatreBackRow in the render below)
              and this sheet row is suppressed, so the page never
              carries two Back buttons. */}
          <View>
            {wideTheatre ? null : (
              <View style={styles.backRowLine}>{backRow}</View>
            )}
            {/* Catalogue #14: the title is KEYED by the expanded
                state so toggling the description remounts the
                text instead of flipping its line clamp in place —
                an in-place clamp toggle can keep the previously
                clipped text box on web, which is exactly what a
                half-sliced first line is. A fresh mount lays the
                title out at its true height, open or closed. */}
            <Text
              key={expanded ? 'watch-title-open' : 'watch-title-shut'}
              style={styles.title}
              numberOfLines={expanded ? undefined : 2}
            >
              {resolved.title}
            </Text>
          </View>
          {/* P10 leftover fix: collapsed keeps the single truncated
              line, but EXPANDED must wrap the meta text fully — it
              previously stayed numberOfLines={1}, so expanding still
              showed "…17.2K vie…" cut off mid-word. */}
          <Pressable
            onPress={() => setExpanded((v) => !v)}
            hitSlop={{ top: 10, bottom: 10, left: 0, right: 0 }}
            accessibilityRole="button"
            accessibilityLabel={expanded ? 'Show less' : 'Show more'}
          >
            <Text style={styles.metaLine} numberOfLines={expanded ? undefined : 1}>
              {metaText}
              {/* Round-3 sweep (27 Nov 2026): plain '  ' collapses to
                  nothing in the web render, so the toggle read
                  "2020less". Non-breaking spaces survive on web and
                  native alike. */}
              {metaText ? '\u00A0\u00A0' : ''}
              <Text style={styles.moreText}>{expanded ? 'less' : 'more'}</Text>
            </Text>
          </Pressable>

          {/* QA issue 62: the whole channel row is the tap target to
              the Channel page; the name is one line, tail-ellipsis.
              Admin presenter (item 10): a plain View, not a tap
              target — there is no channel page for the admin. */}
          {presenterAdmin ? (
            <View style={styles.channelRow}>
              {/* The admin's DP wears the red-and-white ring
                  (user order, 30 Nov 2026 — AdminAvatarRing). */}
              <AdminAvatarRing size={40}>
                {(inner) => {
                  const avatarSize = { width: inner, height: inner, borderRadius: inner / 2 };
                  return channelBuiltInSource ? (
                    <View style={[avatarSize, styles.avatarBuiltInDisc]}>
                      <Image
                        source={channelBuiltInSource}
                        style={avatarSize}
                        contentFit="cover"
                        contentPosition="top"
                      />
                    </View>
                  ) : channelAvatar ? (
                    <Image
                      source={{ uri: channelAvatar }}
                      style={avatarSize}
                      contentFit="cover"
                      cachePolicy="memory-disk"
                    />
                  ) : (
                    <View style={[avatarSize, styles.avatarFallback]}>
                      <Text style={styles.avatarInitial}>
                        {channelName.charAt(0).toUpperCase()}
                      </Text>
                    </View>
                  );
                }}
              </AdminAvatarRing>
              <View style={styles.channelLines}>
                <Text style={styles.channelName} numberOfLines={1} ellipsizeMode="tail">
                  {channelName}
                </Text>
              </View>
            </View>
          ) : (
            <Pressable
              style={({ pressed }) => [styles.channelRow, pressed && styles.actionPressed]}
              onPress={() => navigation.navigate('Channel', { channelId: channel?.channelId })}
              accessibilityRole="button"
              accessibilityLabel={`View channel ${channelName}`}
            >
              {channelAvatar ? (
                <Image
                  source={{ uri: channelAvatar }}
                  style={styles.channelAvatar}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />
              ) : (
                <View style={[styles.channelAvatar, styles.avatarFallback]}>
                  <Text style={styles.avatarInitial}>{channelName.charAt(0).toUpperCase()}</Text>
                </View>
              )}
              <View style={styles.channelLines}>
                <Text style={styles.channelName} numberOfLines={1} ellipsizeMode="tail">
                  {channelName}
                </Text>
                {channel?.subscriberCount != null ? (
                  <Text style={styles.channelMeta} numberOfLines={1}>
                    {`${formatCount(channel.subscriberCount)} subscribers`}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          )}

          {/* Action row (screenshot 06): at left the light-grey bell
              pill in the Subscribed pill's exact geometry (bell +
              chevron-down). It toggles the device-local follow state
              (see useChannelFollow above) — it is NOT labelled
              "Subscribed" because there is no subscription backend.
              Right-aligned icon group: Like / Dislike / Share /
              Save / ⋮, 24px. The reference's sparkle (Ask) slot is
              NOT rendered: this app has no Ask backend, and a dead
              sparkle would be a fake action — flagged in the QA
              report. Like is REAL since Phase 13 (video_likes,
              migration 0005): filled thumb when the member's like
              row exists, the app's real like count beside it when
              non-zero; while the migration is pending it falls back
              to the round-3 honest toast. Dislike still holds no
              state — no backend, honest toast only. */}
          <View style={styles.actionRow}>
            {/* Follow control — fixed anatomy in BOTH states
                (blueprint round 2, faults 18/N11): bell + TEXT,
                minWidth reserved, never icon-only. The old icon-only
                bell pill (the reference's post-subscribe geometry)
                left first-time users unable to tell what the button
                was or what it did. The toast carries the one-line
                explanation: following here is in-app only. */}
            {/* Admin presenter (item 10): no Follow pill — there is
                no channel to follow on an admin-presented recording. */}
            {presenterAdmin ? null : (
              <Pressable
                style={styles.channelPill}
                onPress={() => {
                  toggleFollow();
                  showToast(
                    following
                      ? 'Unfollowed — tap Follow again to undo'
                      : "Following in this app — this doesn't subscribe you on YouTube",
                  );
                }}
                accessibilityRole="button"
                accessibilityLabel={following ? 'Following this channel in this app' : 'Follow this channel in this app'}
                accessibilityState={{ selected: following }}
              >
                <MaterialIcons
                  name={following ? 'notifications' : 'notifications-none'}
                  size={18}
                  color={colors.text}
                />
                <Text style={styles.channelPillText}>{following ? 'Following' : 'Follow'}</Text>
              </Pressable>
            )}
            <View style={styles.actions}>
              {/* YouTube's segmented Like|Dislike pill (audit B2):
                  one surfaceVariant capsule, real like count inside,
                  a divider, then Dislike. */}
              <View style={styles.likePill}>
                <Pressable
                  onPress={onToggleLike}
                  hitSlop={ICON_HIT_SLOP}
                  accessibilityLabel="Like"
                  accessibilityRole="button"
                  accessibilityState={{ selected: likedByMe }}
                  style={({ pressed }) => [styles.likeButton, pressed && styles.actionPressed]}
                >
                  <MaterialIcons
                    name={likedByMe ? 'thumb-up' : 'thumb-up-off-alt'}
                    size={22}
                    color={colors.text}
                  />
                  {likeStatus === 'ready' ? (
                    <Text style={styles.likeCount}>
                      {formatCount(
                        // One number, YouTube's own (fix round 6,
                        // #13): the button shows the video's real
                        // YouTube like count when the API gave one,
                        // plus 1 while the sangat member's own like
                        // stands (their tap is recorded in the app
                        // and fills the thumb — the +1 is their own
                        // action made visible, exactly as a like
                        // behaves). Without API data the button
                        // falls back to the sangat's own count.
                        resolved?.ytLikeCount != null
                          ? resolved.ytLikeCount + (likedByMe ? 1 : 0)
                          : likeCount,
                      )}
                    </Text>
                  ) : null}
                </Pressable>
                <View style={styles.likeDivider} />
                <Pressable
                  onPress={() => showToast('Dislikes are not available in this app yet — nothing was recorded')}
                  hitSlop={ICON_HIT_SLOP}
                  accessibilityLabel="Dislike"
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.likeButton, pressed && styles.actionPressed]}
                >
                  <MaterialIcons name="thumb-down-off-alt" size={22} color={colors.text} />
                </Pressable>
              </View>
              <Pressable
                onPress={onShare}
                hitSlop={ICON_HIT_SLOP}
                accessibilityLabel="Share"
                accessibilityRole="button"
                style={({ pressed }) => pressed && styles.actionPressed}
              >
                <MaterialIcons name="share" size={24} color={colors.text} />
              </Pressable>
              {resolved.row ? (
                <Pressable
                  onPress={user ? onToggleSave : () => setAuthAction('save this samagam')}
                  hitSlop={ICON_HIT_SLOP}
                  accessibilityLabel={saved ? 'Remove from saved' : 'Save'}
                  accessibilityRole="button"
                  accessibilityState={{ selected: saved }}
                  style={({ pressed }) => pressed && styles.actionPressed}
                >
                  <MaterialIcons name={saved ? 'bookmark' : 'bookmark-border'} size={24} color={colors.text} />
                </Pressable>
              ) : null}
              {/* ⋮ (screenshot 06's horizontal •••): opens the real
                  action menu (Share / Save / Save to playlist / View
                  Channel) — always present, for API-only videos too.
                  Previously this icon was hidden for non-archive
                  videos and, when shown, opened the playlist sheet
                  directly under a misleading "more" glyph. */}
              <Pressable
                onPress={() => setMenuOpen(true)}
                hitSlop={ICON_HIT_SLOP}
                accessibilityLabel="More actions"
                accessibilityRole="button"
                style={({ pressed }) => pressed && styles.actionPressed}
              >
                <MaterialIcons name="more-horiz" size={24} color={colors.text} />
              </Pressable>
            </View>
          </View>

          {/* Live chat preview (reference §5 + round-3): rendered
              ONLY when this watch was opened for a real Samagam
              session (route carries a sessionId) — the grey box,
              "Live chat" label and the signed-in user's own
              "Chat publicly as …" pill, in ChatPreviewCard's ref
              geometry (radius 16, padding 12, avatar 36). Tapping it
              opens the real SessionChat sheet (rendered at the root
              below). A plain recording has no session and gets NO
              chat box — a "Live chat" label under a prerecorded
              video would mislabel it. The participant count is the
              REAL Realtime Presence count for this session's room
              (joined above when signed in); signed-out, it stays
              hidden rather than invented. */}
          {sessionId ? (
            <View style={styles.chatWrap}>
              <ChatPreviewCard
                sessionId={sessionId}
                participantCount={presenceCount ?? undefined}
                onPress={() => setChatOpen(true)}
                // Same rule as the session page: the sheet opens and
                // shows its own sign-in state; its button navigates.
                onSignInPress={() => setChatOpen(true)}
              />
            </View>
          ) : null}

          {/* ONE chat only on a live broadcast (user order, 29 Nov
              2026, SW v67): the separate LiveChatCard
              (video_chat_messages) that used to render here is
              REMOVED — his phone showed TWO stacked chats (the
              card above, the comments-as-"Live Chat" below). The
              surviving surface is the Sangat comments presented as
              "Live Chat" (CommentsPreviewRow + the live panel
              below), which inherited the card's UI language —
              header, composer, tail-following flow. Hosted/session
              surfaces are untouched: sessions keep SessionChat on
              SessionWatch, and this block only ever rendered for
              YouTube-source lives anyway (hosted rows resolve
              isLive=false on Watch). */}

          {/* Comments (Phase 13) sit ABOVE the description (user
              change request, 27 Nov, verified on his phone on build
              5e3ed9ae: "description nu comments de upro remove karke
              thale rehn de"). The row is the YouTube-pattern entry —
              real count + newest-comment preview, opening the
              VideoCommentsSheet (root-level modal below). This is
              the RECORDING's comments (public, video_comments); a
              session watch ALSO keeps its Live chat card above —
              the two are different data and are never merged. */}
          <CommentsPreviewRow
            live={Boolean(resolved.isLive)}
            status={commentsStatus}
            count={commentCount}
            topComment={comments[0] ?? null}
            ownUserId={chatUser?.id ?? null}
            ownAvatarUrl={chatUser?.avatarUrl ?? null}
            signedIn={!!user}
            onPress={() => setCommentsOpen(true)}
          />

          {/* QA issues 55/65: a description PREVIEW box is visible in
              the collapsed state (2 lines, tap to expand); in the
              expanded state the box carries its own visible
              "Show less" collapse affordance — previously "less" was
              hidden inside the meta line only. Links inside the
              expanded description are tappable (LinkedText, QA 40).
              Position: BELOW the Comments row (see above). */}
          {resolved.description ? (
            expanded ? (
              <View style={styles.descriptionBox}>
                <LinkedText text={resolved.description} style={styles.descriptionText} />
                <Pressable
                  onPress={() => setExpanded(false)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Show less"
                >
                  <Text style={styles.descriptionToggle}>Show less</Text>
                </Pressable>
              </View>
            ) : (
              <Pressable
                style={styles.descriptionBox}
                onPress={() => setExpanded(true)}
                accessibilityRole="button"
                accessibilityLabel="Show description"
              >
                <Text style={styles.descriptionText} numberOfLines={2} ellipsizeMode="tail">
                  {/* Newlines collapse to spaces in the 2-line preview
                      so words never run together ("SahibSahibJi");
                      the expanded view keeps the real line breaks. */}
                  {resolved.description.replace(/\s*\n\s*/g, ' ')}
                </Text>
                {/* Visible expand control, mirroring the expanded
                    state's "Show less" — the collapsed box previously
                    gave no sign it could be opened. */}
                <Text style={styles.descriptionToggle}>Show more</Text>
              </Pressable>
            )
          ) : null}

        </View>
      </View>
    );
  }, [
    resolved,
    channel,
    presenterAdmin,
    presenterProfile,
    expanded,
    settling,
    user,
    saved,
    onToggleSave,
    onShare,
    navigation,
    following,
    toggleFollow,
    showToast,
    backRow,
    sessionId,
    presenceCount,
    mini,
    wideTheatre,
    minimizeAndLeave,
    colors,
    styles,
    onToggleLike,
    commentsStatus,
    commentCount,
    comments,
    chatUser,
    likeStatus,
    likeCount,
    likedByMe,
  ]);

  if (loading) {
    return (
      <View style={styles.container}>
        {/* Player loading state: the video's REAL thumbnail (derived
            from the route's YouTube id when we have one) + spinner —
            never a long black box, and (round-3) NOTHING overlaid on
            it: the back control sits in the sheet skeleton below,
            exactly where it sits in the loaded sheet. */}
        <View style={[styles.playerSkeleton, skeletonAspect.heightStyle]} onLayout={skeletonAspect.onLayout}>
          {youtubeVideoId ? (
            <Image
              source={{ uri: `https://i.ytimg.com/vi/${encodeURIComponent(youtubeVideoId)}/hqdefault.jpg` }}
              style={styles.playerThumb}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          ) : null}
          <View style={styles.playerSpinner}>
            <ActivityIndicator color={youtubeVideoId ? '#FFFFFF' : colors.textSecondary} />
            {!youtubeVideoId ? (
              <Text style={styles.playerSkeletonLabel}>Loading recording…</Text>
            ) : null}
          </View>
        </View>
        <View style={styles.sheetSkeleton}>
          {backRow}
          <View style={[styles.skelLine, { width: '85%' }]} />
          <View style={[styles.skelLine, { width: '55%', marginTop: 8 }]} />
          <View style={styles.skelRow}>
            <View style={styles.skelAvatar} />
            <View style={{ flex: 1 }}>
              <View style={[styles.skelLine, { width: '40%', height: 14 }]} />
              <View style={[styles.skelLine, { width: '28%', height: 12, marginTop: 6 }]} />
            </View>
          </View>
          {/* Full-sheet mirror (deepest-audit fix): the skeleton
              used to stop at the channel row, so the page visibly
              GREW when the real sheet landed. It now carries the
              meta line, the action-pill row, the comments box and
              the Up Next heading in their real geometry. */}
          <View style={[styles.skelLine, { width: '48%', height: 13, marginTop: spacing.lg }]} />
          <View style={styles.skelPillsRow}>
            <View style={[styles.skelPill, { width: 108 }]} />
            <View style={[styles.skelPill, { width: 84 }]} />
            <View style={[styles.skelPill, { width: 84 }]} />
          </View>
          <View style={styles.skelCommentsBox}>
            <View style={[styles.skelLine, { width: '34%', height: 15 }]} />
            <View style={[styles.skelLine, { width: '72%', height: 13, marginTop: 10 }]} />
          </View>
          <View style={[styles.skelLine, { width: '26%', height: 17, marginTop: spacing.xl }]} />
        </View>
      </View>
    );
  }

  if (error || !resolved) {
    return (
      <View style={styles.container}>
        <View style={[styles.playerSkeleton, skeletonAspect.heightStyle]} onLayout={skeletonAspect.onLayout} />
        <View style={styles.sheetSkeleton}>{backRow}</View>
        <EmptyState
          title="Recording unavailable"
          message={error ?? 'This recording could not be loaded.'}
          actionLabel="Go back"
          onAction={() => goBackOrTab(navigation, 'Home')}
        />
      </View>
    );
  }

  return (
    <View
      style={[
        styles.container,
        // Geometry lock while the comments sheet is open (see
        // commentsSheetLockH above): an explicit height wins over
        // flex, so a keyboard/URL-bar window change cannot reflow
        // the page behind the sheet.
        commentsSheetLockH ? { height: commentsSheetLockH } : null,
      ]}
    >
      {wideTheatre && !mini ? (
        <View style={styles.theatreRow}>
          <View style={styles.theatreMain}>
            {/* Catalogue #22: top-left back above the player in
                the wide layout (see styles.theatreBackRow). */}
            <View style={styles.theatreBackRow}>{backRow}</View>
            {player}
            <ScrollView style={styles.theatreScroll} contentContainerStyle={styles.theatreScrollContent}>
              {header}
            </ScrollView>
          </View>
          <View style={styles.theatreRail}>
            {upNextItems.length > 0 ? <Text style={styles.upNextHeading}>Up Next</Text> : null}
            <FlatList
              style={styles.list}
              data={upNextItems}
              renderItem={renderUpNext}
              keyExtractor={keyExtractor}
              ListEmptyComponent={
                <View>
                  <Text style={styles.upNextEmpty}>No other published recordings yet.</Text>
                  {/* Way out (deepest-audit fix): the empty state was
                      dead text — now it offers the catalogue. */}
                  <Pressable
                    onPress={() => goBackOrTab(navigation, 'Home')}
                    style={styles.upNextBrowse}
                    accessibilityRole="button"
                    accessibilityLabel="Browse recordings on Home"
                  >
                    <Text style={styles.upNextBrowseText}>Browse recordings</Text>
                  </Pressable>
                </View>
              }
              ListFooterComponent={
                upNextItems.length > 0 && upNextLoadingMore ? (
                  <View style={styles.loadMoreRow}>
                    <ActivityIndicator color={colors.textSecondary} />
                  </View>
                ) : undefined
              }
              onEndReached={loadMoreUpNext}
              onEndReachedThreshold={0.5}
              {...FEED_LIST_PERF}
            />
          </View>
        </View>
      ) : (
        <>
          {player}
          {livePanelInline ? (
            // The live-chat panel sits directly under the player
            // (which is rendered above, untouched) and fills the
            // rest of the screen — the Up Next list returns when
            // it closes. Same sheet component, panel presentation.
            <View style={styles.livePanelHost} ref={livePanelRef} onLayout={measureLivePanel}>
              <VideoCommentsSheet
                variant="livePanel"
                live
                keyboardVerticalOffset={livePanelTopY ?? 0}
                viewerIsAdmin={isAdmin}
                engagement={engagement}
                user={
                  chatUser
                    ? {
                        id: chatUser.id,
                        displayName: chatUser.displayName,
                        avatarUrl: chatUser.avatarUrl ?? null,
                      }
                    : null
                }
                onClose={() => setCommentsOpen(false)}
                onSignInPress={() => {
                  setCommentsOpen(false);
                  navigation.navigate('SignIn');
                }}
              />
            </View>
          ) : (
          <FlatList
            style={[styles.list, mini && styles.listMini]}
            contentContainerStyle={[styles.listContent, mini && styles.listContentMini]}
            data={upNextItems}
            renderItem={renderUpNext}
            keyExtractor={keyExtractor}
            ListHeaderComponent={
              <View>
                {header}
                {/* QA issue 56: an explicit "Up Next" heading above the
                compact rows (shown only when there are items). */}
                {upNextItems.length > 0 ? <Text style={styles.upNextHeading}>Up Next</Text> : null}
              </View>
            }
            ListEmptyComponent={
              <View>
                <Text style={styles.upNextEmpty}>No other published recordings yet.</Text>
                {/* Way out (deepest-audit fix): the empty state was
                    dead text — now it offers the catalogue. */}
                <Pressable
                  onPress={() => goBackOrTab(navigation, 'Home')}
                  style={styles.upNextBrowse}
                  accessibilityRole="button"
                  accessibilityLabel="Browse recordings on Home"
                >
                  <Text style={styles.upNextBrowseText}>Browse recordings</Text>
                </Pressable>
              </View>
            }
            ListFooterComponent={
              // Paging continues automatically via onEndReached (audit
              // B5 — YouTube's Up Next never asks for a tap); the footer
              // is just a spinner while the next page is in flight.
              upNextItems.length > 0 && upNextLoadingMore ? (
                <View style={styles.loadMoreRow}>
                  <ActivityIndicator color={colors.textSecondary} />
                </View>
              ) : undefined
            }
            onEndReached={loadMoreUpNext}
            onEndReachedThreshold={0.5}
            {...FEED_LIST_PERF}
          />
          )}
        </>
      )}
      {/* ⋮ action menu (screenshot 06 •••): only actions that really
          work here — Share (system sheet), Save (saved_videos
          backend, archive rows), Save to playlist (every video
          since SW v137; uploads resolve their library row at tap
          time), and View Channel. Signed-out taps go to SignIn, as
          the Save icon does. */}
      <CardActionSheet
        visible={menuOpen}
        onClose={() => setMenuOpen(false)}
        actions={[
          { key: 'share', label: 'Share', icon: 'share', onPress: onShare },
          ...(resolved.row
            ? [
                {
                  key: 'save',
                  label: saved ? 'Remove from saved' : 'Save',
                  icon: saved ? 'bookmark' : 'bookmark-border',
                  onPress: user ? onToggleSave : () => setAuthAction('save this samagam'),
                },
              ]
            : []),
          // SW v137: Save to playlist is on the main menu for EVERY
          // video now (user order) — a row-backed video targets its
          // row; an upload-only video resolves at tap time and the
          // sheet reports plainly when it has no library row yet.
          // (Save above stays row-gated: saved_videos is the same FK,
          // but it is not this round's ask.)
          ...(resolved.row || resolved.youtubeVideoId
            ? [
                {
                  key: 'playlist',
                  label: 'Save to playlist',
                  icon: 'playlist-add',
                  onPress: user
                    ? () =>
                        resolved.row
                          ? setPlaylistTargetId(resolved.row.id)
                          : openPlaylistForYoutubeId(resolved.youtubeVideoId as string)
                    : () => setAuthAction('save this samagam to a playlist'),
                },
              ]
            : []),
          {
            key: 'channel',
            label: 'View Channel',
            icon: 'account-circle',
            onPress: () =>
              navigation.navigate('Channel', { channelId: channel?.channelId }),
          },
        ]}
      />
      {/* Live chat sheet — only reachable when a real sessionId
          opened this watch (the preview card above is its only
          doorway). Same host pattern as SessionWatchScreen:
          SessionChat owns its own height so the player stays
          visible above the sheet. */}
      {sessionId ? (
        <Modal
          visible={chatOpen}
          animationType="slide"
          transparent
          onRequestClose={() => setChatOpen(false)}
        >
          <View style={styles.chatBackdrop}>
            <Pressable
              style={styles.chatBackdropTap}
              onPress={() => setChatOpen(false)}
              accessibilityLabel="Close chat"
              accessibilityRole="button"
            />
            <View style={styles.chatSheetHost}>
              <SessionChat
                sessionId={sessionId}
                participantCount={presenceCount ?? undefined}
                onClose={() => setChatOpen(false)}
              />
            </View>
          </View>
        </Modal>
      ) : null}
      {/* Comments sheet (Phase 13) — the recording's own comments,
          reachable from the CommentsPreviewRow in the sheet above.
          Same Modal host pattern as the chat sheet. Signed-out
          posting is impossible by design: the sheet shows a sign-in
          prompt instead of a composer. */}
      <Modal
        visible={commentsOpen && !livePanelInline}
        animationType="slide"
        transparent
        onRequestClose={() => setCommentsOpen(false)}
      >
        <View
          style={[
            styles.chatBackdrop,
            // Geometry lock (see commentsSheetLockH above): the
            // backdrop keeps the height captured at open, so the
            // sheet's bottom anchor cannot ride the live window
            // when the keyboard opens or the URL bar moves.
            commentsSheetLockH ? { height: commentsSheetLockH } : null,
          ]}
        >
          <Pressable
            style={styles.chatBackdropTap}
            onPress={() => setCommentsOpen(false)}
            // Unlabelled on purpose (SW v111, catalogue #18): the
            // sheet's own header ✕ is the ONE "Close comments"
            // control in the a11y tree — this invisible backdrop
            // carried the same label/role, so the DOM held two
            // identical close buttons. The tap still dismisses.
            accessibilityElementsHidden
            importantForAccessibility="no"
          />
          <View style={styles.chatSheetHost}>
            <VideoCommentsSheet
              live={Boolean(resolved.isLive)}
              viewerIsAdmin={isAdmin}
              engagement={engagement}
              user={
                chatUser
                  ? {
                      id: chatUser.id,
                      displayName: chatUser.displayName,
                      avatarUrl: chatUser.avatarUrl ?? null,
                    }
                  : null
              }
              onClose={() => setCommentsOpen(false)}
              onSignInPress={() => {
                setCommentsOpen(false);
                navigation.navigate('SignIn');
              }}
            />
          </View>
        </View>
      </Modal>
      {/* "Save to playlist" sheet (library stream). The target is
          whichever video opened it: the current video (main ⋮
          menu) or an Up Next row (its ⋮ menu) — a library row when
          one exists, the not-in-library state when the target is
          an upload nobody has added yet. */}
      <AddToPlaylistSheet
        visible={playlistTargetId != null || playlistMissing}
        userId={user?.id ?? null}
        videoId={playlistTargetId}
        notInLibrary={playlistMissing}
        onClose={() => {
          setPlaylistTargetId(null);
          setPlaylistMissing(false);
        }}
      />
      {/* Guest auth sheet at the SCREEN ROOT (blueprint round 2,
          fault 14): it used to render inside the comments Modal, so
          with comments closed a guest's Like tap set state that
          nothing displayed — a perfectly dead button. Rule for the
          codebase: a sheet whose trigger lives outside a Modal is
          never rendered inside one. */}
      <RequireAuthSheet
        action={authAction}
        onDismiss={() => setAuthAction(null)}
        onSignIn={() => {
          setAuthAction(null);
          navigation.navigate('SignIn');
        }}
      />
      <Toast message={toast} />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  playerWrap: {
    width: '100%',
    // Wide screens (round-3 live check, desktop 1919px): an uncapped
    // full-width 16:9 player is ~1080px tall — taller than the
    // viewport — and the sheet/Up Next below it became unreachable
    // (wheel events land on the iframe). Cap the watch column at
    // 1100px, centred, like YouTube's desktop watch column; phone
    // widths (≤1100) are completely unaffected.
    maxWidth: 1100,
    alignSelf: 'center',
    backgroundColor: colors.playerBackground,
  },
  // The 16:9 box lives one level in (round-4) so the mini bar can
  // restyle the WRAP into a bottom bar while the box — and the
  // player inside it — only changes size, never remounts.
  playerBox: { width: '100%', aspectRatio: layout.thumbnailAspectRatio },
  // Desktop theatre (fix round 4 #12).
  // Catalogue #21: the wide caps grow from 1280/1720 to 1440/1920.
  // At 1919px the old row cap centred a 1720px row and left
  // ~100px of dead margin on each side — ~250px of unused space
  // past the Up Next rail once the player's own shortfall (see
  // stageHeightCapW) was counted. The row now spans the full
  // viewport width up to 1920 and the main column up to 1440, so
  // player + gap + 380px rail + gutters ≈ the whole width; on
  // narrower wide screens (1280–1720) the flex layout is exactly
  // as before, and phones never enter this branch at all.
  playerWrapWide: { maxWidth: 1440 },
  theatreRow: {
    flex: 1,
    flexDirection: 'row',
    alignSelf: 'center',
    width: '100%',
    maxWidth: 1920,
    gap: spacing.lg,
    paddingHorizontal: spacing.lg,
  },
  theatreMain: { flex: 1, maxWidth: 1440 },
  // Catalogue #22: the wide layout's ONE back control sits in
  // this in-flow row ABOVE the player, top-left — the StackHeader
  // placement pattern SessionWatch's states use — instead of
  // only below the player inside the sheet. Nothing overlays the
  // player rectangle (round-3 rule stands); the row is in normal
  // flow, and its left padding puts the BackButton glyph at the
  // same 16dp inset the sheet's title text uses below. The sheet
  // suppresses its own back row in the wide layout (see the
  // header memo), so there is exactly one Back on the page.
  theatreBackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: spacing.lg,
    paddingBottom: spacing.xs,
  },
  theatreScroll: { flex: 1 },
  theatreScrollContent: { paddingBottom: spacing.xl },
  theatreRail: { width: 380, paddingTop: spacing.md },
  playerBoxMini: { width: 106, aspectRatio: layout.thumbnailAspectRatio, borderRadius: 6, overflow: 'hidden' },
  playerWrapMini: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxWidth: '100%',
    alignSelf: 'auto',
    height: 64,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.sm,
    gap: spacing.md,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    // No shadow/elevation (deepest-audit fix): the dock mini was
    // rebuilt shadowless after the user's "black shadow" complaint,
    // but this in-screen mini kept its shadow — the hairline top
    // border above is the only edge, exactly like the dock.
    zIndex: 20,
  },
  miniTitleZone: { flex: 1, justifyContent: 'center' },
  miniTitle: { fontSize: 13, lineHeight: 17, fontWeight: '500', color: colors.text },
  miniChannel: { fontSize: 11, lineHeight: 14, color: colors.textSecondary, marginTop: 1 },
  listMini: { marginTop: 0 },
  listContentMini: { paddingBottom: 80 },
  backRowLine: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  // The list itself is pulled 20px UP over the player's bottom edge
  // (round-3 device check: the sheet's old -20 margin was clipped
  // inside the scroll view, so the rounded corners never actually
  // overlapped the video — the seam rendered as a straight edge).
  // With the list overlapping, the sheet's corner notches reveal the
  // video behind them, exactly as in ref-watch-live.
  list: { flex: 1, marginTop: 0, zIndex: 1 },
  listContent: { width: '100%', maxWidth: 1100, alignSelf: 'center' },
  headerWrap: { position: 'relative' },
  playerThumb: { width: '100%', height: '100%', backgroundColor: colors.playerBackground },
  // Back control: the shared BackButton (Phase 9) in the sheet's
  // header zone, above the title — a plain dark arrow on white, 48dp
  // target; its -12 margin + centred glyph put the icon's left edge
  // at the sheet's 16dp content inset, aligned with the title text.
  backRow: { flexDirection: 'row', alignItems: 'center' },
  backButton: {
    width: 36,
    height: 36,
    marginLeft: -6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chatWrap: { marginTop: spacing.lg },
  chatBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  chatBackdropTap: { flex: 1 },
  chatSheetHost: { justifyContent: 'flex-end' },
  // The live comments panel's host: in the column directly under
  // the pinned player, flex:1 to the screen bottom. Surface colour
  // matches the panel's own so no seam shows under the player.
  livePanelHost: { flex: 1, backgroundColor: colors.surface },
  playerSpinner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheet: {
    backgroundColor: colors.surface,
    // Screenshot 06 / token: exactly 20px rounded top corners. The
    // OVERLAP itself now comes from the list's -20 margin (see
    // styles.list) — the sheet's own margin is 0, because a negative
    // margin inside the scroll view was clipped at its top edge and
    // the corners never showed over the video (device check).
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    paddingHorizontal: spacing.lg,
    // The back row occupies the sheet's header zone. Phase 9: the
    // shared BackButton is 48dp tall (was a hand-rolled 36dp), so top
    // padding drops to 0 — the title lands ≈4dp below the round-3
    // measured offset, the accepted cost of the standard 48dp target.
    // Catalogue #14: top padding is spacing.sm again — with 0 the
    // sheet's content box began flush at the player's bottom edge,
    // so any sub-pixel rounding in the player box (or a host stage
    // a pixel tall) shaved the first line under it. The 8dp is the
    // sheet's own clearance: the title block can no longer touch
    // the player's edge, description open or closed.
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    zIndex: 1,
  },
  // Token type (deepest-audit fix): typography.watchTitle —
  // the style had drifted to 20/26/600 against the token's
  // 20/28/700.
  title: { ...typography.watchTitle, color: colors.text },
  metaLine: { fontSize: 14, color: colors.textSecondary, marginTop: spacing.md },
  moreText: { color: colors.text, fontWeight: '600' },
  channelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing.lg,
    gap: spacing.md,
  },
  channelAvatar: { width: 40, height: 40, borderRadius: 20 },
  // Built-in avatar disc (item E): transparent busts sit on the
  // surface-variant disc, framed from the top (UserAvatar's
  // builtInDisc treatment).
  avatarBuiltInDisc: {
    backgroundColor: colors.surfaceVariant,
    overflow: 'hidden',
  },
  avatarFallback: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: { fontSize: 16, fontWeight: '600', color: colors.textSecondary },
  channelLines: { flex: 1, minWidth: 0 },
  channelName: { fontSize: 15, fontWeight: '600', color: colors.text },
  channelMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 1 },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.md,
    gap: spacing.md,
  },
  channelPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    // Fixed anatomy (faults 18/N11): room for bell + the longest
    // label ("Following") in both states, so the control never
    // changes shape or collapses to an unexplained icon.
    minWidth: 108,
    justifyContent: 'center',
    paddingHorizontal: spacing.md + 2,
    paddingVertical: 9,
    // 44px tap floor (deepest-audit fix): the pill was ≈37px tall.
    minHeight: 44,
  },
  channelPillText: { fontSize: 13, fontWeight: '600', color: colors.text },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 20, flexShrink: 0 },
  // Like (Phase 13): thumb + the app's real like count on one tap
  // target; the count text inherits the row's 24px icon rhythm.
  likeButton: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  likeCount: { fontSize: 13, fontWeight: '600', color: colors.text },
  // Segmented Like|Dislike capsule (YouTube's current watch row).
  likePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    // 44px tap floor (deepest-audit fix): was minHeight 40.
    minHeight: 44,
  },
  likeDivider: { width: 1, height: 20, backgroundColor: colors.border, marginHorizontal: spacing.sm },
  actionPressed: { opacity: 0.6 },
  descriptionBox: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.card,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  descriptionText: { fontSize: 14, lineHeight: 20, color: colors.text },
  descriptionToggle: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
    marginTop: spacing.sm,
  },
  upNextHeading: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '700',
    color: colors.text,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.sm,
  },
  upNextBrowse: {
    alignSelf: 'center',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  upNextBrowseText: { fontSize: 14, fontWeight: '600', color: colors.accent },
  upNextEmpty: {
    fontSize: 14,
    color: colors.textSecondary,
    textAlign: 'center',
    paddingVertical: spacing.xl,
  },
  loadMoreRow: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
    marginHorizontal: spacing.lg,
    marginVertical: spacing.md,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceVariant,
  },
  loadMoreText: { fontSize: 14, fontWeight: '600', color: colors.text },
  playerSkeleton: {
    width: '100%',
    maxWidth: 1100,
    alignSelf: 'center',
    aspectRatio: layout.thumbnailAspectRatio,
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  playerSkeletonLabel: { ...typography.metadata, color: colors.textSecondary },
  // The loading sheet keeps the real sheet's geometry (white surface,
  // 20px rounded top overlapping the player) so the layout does not
  // jump when the real sheet replaces it.
  sheetSkeleton: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    marginTop: 0,
    padding: spacing.lg,
    zIndex: 1,
  },
  skelLine: { height: 18, borderRadius: 4, backgroundColor: colors.surfaceVariant },
  skelRow: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.lg, gap: spacing.md },
  skelAvatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surfaceVariant,
  },
  skelPillsRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.lg },
  skelPill: { height: 40, borderRadius: radii.pill, backgroundColor: colors.surfaceVariant },
  skelCommentsBox: {
    marginTop: spacing.lg,
    backgroundColor: colors.surfaceVariant,
    borderRadius: nativeApp.chatCard.radius,
    padding: spacing.md,
  },
});
